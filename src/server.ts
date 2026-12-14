/**
 * Production-ready HTTP + WebSocket entrypoint for Telnyx <-> Gemini Live Bridge.
 *
 * Exposes:
 *   - GET  /                        -> Interactive telemetry & architecture console (docs/index.html)
 *   - GET  /health                  -> Service liveness & guardrail config
 *   - GET  /api/admin/sessions      -> Active calls + 72h PII-masked history + billing summary
 *   - POST /api/webhooks/telnyx     -> Telnyx Call Control webhook (returns `streaming_start` RTP payload)
 *   - POST /api/webhooks/stripe     -> Stripe Checkout webhook (WeChat Pay / Apple Pay / Card)
 *   - POST /api/notifications/wechat -> WeChat template message payload preview/dispatch
 *   - WS   /ws/telnyx               -> Telnyx Media Streams bidirectional WebSocket endpoint
 *   - WS   /ws/telemetry            -> Live sanitized telemetry broadcast for browser console
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { TelnyxBridgeManager, type TelemetryEvent } from "./bridge/telnyxBridge.js";
import { MockGeminiLiveServer } from "./gemini/mockLiveServer.js";
import { DEFAULT_RETENTION_MS, SessionMetadataStore } from "./guards/privacyVault.js";
import {
  InMemoryBillingLedger,
  buildTelnyxStreamingStartCommand,
  buildWeChatTemplatePayload,
  verifyStripeSignature
} from "./integrations/webhooks.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = path.resolve(__dirname, "../../docs");

export interface BridgeServerOptions {
  port?: number;
  host?: string;
  mockGemini?: boolean;
  geminiApiKey?: string;
  geminiWsUrl?: string;
  geminiModel?: string;
  geminiVoiceName?: string;
  echoHangoverMs?: number;
  echoMaxLockMs?: number;
  watchdogTimeoutMs?: number;
  retentionMs?: number;
  stripeWebhookSecret?: string;
  telnyxPublicStreamUrl?: string;
  wechatTemplateId?: string;
}

export interface RunningBridgeServer {
  httpServer: http.Server;
  port: number;
  baseUrl: string;
  telnyxWsUrl: string;
  telemetryWsUrl: string;
  mockGeminiServer: MockGeminiLiveServer | null;
  bridgeManager: TelnyxBridgeManager;
  metadataStore: SessionMetadataStore;
  billingLedger: InMemoryBillingLedger;
  stop: () => Promise<void>;
}

function readJsonBody(req: http.IncomingMessage): Promise<{ raw: string; json: unknown }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) {
        resolve({ raw: "", json: {} });
        return;
      }
      try {
        resolve({ raw, json: JSON.parse(raw) });
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(payload);
}

function contentTypeForFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".js") return "application/javascript; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".json") return "application/json; charset=utf-8";
  return "application/octet-stream";
}

export async function startBridgeServer(
  options: BridgeServerOptions = {}
): Promise<RunningBridgeServer> {
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  const requestedPort = options.port ?? Number(process.env.PORT ?? 8080);
  const useMockGemini =
    options.mockGemini ??
    (process.env.MOCK_GEMINI ? process.env.MOCK_GEMINI === "true" : !process.env.GEMINI_API_KEY);

  let mockGeminiServer: MockGeminiLiveServer | null = null;
  let geminiWsUrl = options.geminiWsUrl ?? process.env.GEMINI_WS_URL ?? "";

  if (useMockGemini && !geminiWsUrl) {
    mockGeminiServer = new MockGeminiLiveServer({ host: "127.0.0.1", port: 0 });
    geminiWsUrl = await mockGeminiServer.start();
  }

  const retentionMs =
    options.retentionMs ??
    (process.env.METADATA_RETENTION_HOURS
      ? Number(process.env.METADATA_RETENTION_HOURS) * 60 * 60 * 1000
      : DEFAULT_RETENTION_MS);

  const watchdogTimeoutMs =
    options.watchdogTimeoutMs ?? Number(process.env.WATCHDOG_TIMEOUT_MS ?? 12_000);
  const echoHangoverMs =
    options.echoHangoverMs ?? Number(process.env.ECHO_HANGOVER_MS ?? 350);
  const echoMaxLockMs =
    options.echoMaxLockMs ?? Number(process.env.ECHO_MAX_LOCK_MS ?? 15_000);
  const stripeWebhookSecret = options.stripeWebhookSecret ?? process.env.STRIPE_WEBHOOK_SECRET ?? "";
  const telnyxPublicStreamUrl =
    options.telnyxPublicStreamUrl ??
    process.env.TELNYX_PUBLIC_STREAM_URL ??
    `ws://${host}:${requestedPort}/ws/telnyx`;
  const wechatTemplateId = options.wechatTemplateId ?? process.env.WECHAT_TEMPLATE_ID ?? "tmpl_voice_summary_v1";

  const metadataStore = new SessionMetadataStore({ retentionMs });
  const billingLedger = new InMemoryBillingLedger();
  const telemetryClients = new Set<WebSocket>();

  const broadcastTelemetry = (ev: TelemetryEvent) => {
    const serialized = JSON.stringify(ev);
    for (const client of telemetryClients) {
      if (client.readyState === client.OPEN) {
        client.send(serialized);
      }
    }
  };

  const bridgeManager = new TelnyxBridgeManager(
    {
      geminiApiKey: options.geminiApiKey ?? process.env.GEMINI_API_KEY,
      geminiWsUrl: geminiWsUrl || undefined,
      geminiModel: options.geminiModel ?? process.env.GEMINI_LIVE_MODEL,
      geminiVoiceName: options.geminiVoiceName ?? process.env.GEMINI_VOICE_NAME,
      echoHangoverMs,
      echoMaxLockMs,
      watchdogTimeoutMs
    },
    metadataStore,
    broadcastTelemetry
  );

  const telnyxWss = new WebSocketServer({ noServer: true });
  const telemetryWss = new WebSocketServer({ noServer: true });

  telnyxWss.on("connection", (ws) => {
    bridgeManager.attachTelnyxSocket(ws);
  });

  telemetryWss.on("connection", (ws) => {
    telemetryClients.add(ws);
    ws.on("close", () => telemetryClients.delete(ws));
  });

  const httpServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (req.method === "GET" && reqUrl.pathname === "/health") {
      sendJson(res, 200, {
        status: "ok",
        mode: useMockGemini ? "mock" : "live",
        activeCalls: bridgeManager.getActiveCalls().length,
        metadata: metadataStore.getStats(),
        guardrails: {
          echoHangoverMs,
          echoMaxLockMs,
          watchdogTimeoutMs,
          zeroDiskAudio: true
        }
      });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/api/admin/sessions") {
      sendJson(res, 200, {
        activeCalls: bridgeManager.getActiveCalls(),
        recentSessions: metadataStore.list(),
        metadataStats: metadataStore.getStats(),
        billingCredits: billingLedger.listEntries()
      });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/webhooks/telnyx") {
      try {
        const { json } = await readJsonBody(req);
        const cmd = buildTelnyxStreamingStartCommand(
          json as Parameters<typeof buildTelnyxStreamingStartCommand>[0],
          telnyxPublicStreamUrl
        );
        sendJson(res, 200, { ok: true, command: cmd });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/webhooks/stripe") {
      try {
        const { raw, json } = await readJsonBody(req);
        if (stripeWebhookSecret) {
          const sig = req.headers["stripe-signature"];
          const check = verifyStripeSignature(
            raw,
            typeof sig === "string" ? sig : undefined,
            stripeWebhookSecret
          );
          if (!check.valid) {
            sendJson(res, 400, { ok: false, error: check.reason });
            return;
          }
        }
        const outcome = billingLedger.processStripeCheckoutEvent(
          json as Parameters<InMemoryBillingLedger["processStripeCheckoutEvent"]>[0]
        );
        sendJson(res, 200, { ok: true, ...outcome });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/notifications/wechat") {
      try {
        const { json } = await readJsonBody(req);
        const body = json as {
          openId?: string;
          callerRaw?: string;
          durationSec?: number;
          languagePair?: string;
          closeReason?: string;
        };
        const payload = buildWeChatTemplatePayload({
          openId: body.openId ?? "oDemoUserOpenId001",
          templateId: wechatTemplateId,
          callerRaw: body.callerRaw ?? "+8613800138000",
          durationSec: Number(body.durationSec ?? 42.5),
          languagePair: body.languagePair ?? "ZH <-> EN",
          closeReason: body.closeReason ?? "telnyx_stop_event"
        });
        sendJson(res, 200, { ok: true, mode: "dry_run_preview", payload });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (req.method === "GET") {
      const safeRel = reqUrl.pathname === "/" ? "index.html" : reqUrl.pathname.replace(/^\/+/, "");
      const candidate = path.resolve(DOCS_DIR, safeRel);
      if (candidate.startsWith(DOCS_DIR) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        res.writeHead(200, { "Content-Type": contentTypeForFile(candidate) });
        fs.createReadStream(candidate).pipe(res);
        return;
      }
    }

    sendJson(res, 404, { error: "not_found" });
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (reqUrl.pathname === "/ws/telnyx") {
      telnyxWss.handleUpgrade(req, socket, head, (ws) => {
        telnyxWss.emit("connection", ws, req);
      });
      return;
    }
    if (reqUrl.pathname === "/ws/telemetry") {
      telemetryWss.handleUpgrade(req, socket, head, (ws) => {
        telemetryWss.emit("connection", ws, req);
      });
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(requestedPort, host, () => resolve());
  });

  const addr = httpServer.address() as AddressInfo;
  const boundPort = addr.port;
  const baseUrl = `http://${host}:${boundPort}`;

  const stop = async () => {
    bridgeManager.closeAll("server_shutdown");
    metadataStore.close();
    for (const c of telemetryClients) c.terminate();
    telemetryClients.clear();
    await new Promise<void>((resolve) => telnyxWss.close(() => resolve()));
    await new Promise<void>((resolve) => telemetryWss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    if (mockGeminiServer) {
      await mockGeminiServer.stop();
    }
  };

  return {
    httpServer,
    port: boundPort,
    baseUrl,
    telnyxWsUrl: `ws://${host}:${boundPort}/ws/telnyx`,
    telemetryWsUrl: `ws://${host}:${boundPort}/ws/telemetry`,
    mockGeminiServer,
    bridgeManager,
    metadataStore,
    billingLedger,
    stop
  };
}

// Run standalone when executed directly (`node dist/src/server.js`)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startBridgeServer()
    .then((srv) => {
      console.log(`[telnyx-gemini-live-bridge] listening on ${srv.baseUrl}`);
      console.log(`  - Console UI:    ${srv.baseUrl}/`);
      console.log(`  - Telnyx WS:     ${srv.telnyxWsUrl}`);
      console.log(`  - Telemetry WS:  ${srv.telemetryWsUrl}`);
      console.log(`  - Gemini mode:   ${srv.mockGeminiServer ? "MOCK_LOCAL" : "LIVE_API"}`);
      const shutdown = () => {
        srv.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("[telnyx-gemini-live-bridge] startup failed:", err);
      process.exit(1);
    });
}
