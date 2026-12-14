import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import WebSocket from "ws";
import {
  computeRmsDbfs,
  decodeUlawBuffer,
  encodeUlawBuffer,
  synthesizeSinePcm16
} from "../src/audio/codec.js";
import { startBridgeServer } from "../src/server.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

test("E2E bidirectional audio loopback: Telnyx 8kHz u-law <-> Gemini Live 16kHz/24kHz PCM16", async () => {
  const srv = await startBridgeServer({
    port: 0,
    host: "127.0.0.1",
    mockGemini: true,
    watchdogTimeoutMs: 5_000,
    echoHangoverMs: 120
  });

  try {
    const telnyxWs = await openWs(srv.telnyxWsUrl);
    const outboundFrames: Buffer[] = [];

    telnyxWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        event?: string;
        media?: { payload?: string };
      };
      if (msg.event === "media" && msg.media?.payload) {
        outboundFrames.push(Buffer.from(msg.media.payload, "base64"));
      }
    });

    // 1. Telnyx handshake
    telnyxWs.send(JSON.stringify({ event: "connected" }));
    telnyxWs.send(
      JSON.stringify({
        event: "start",
        sequence_number: "1",
        stream_id: "stream-e2e-001",
        start: {
          call_control_id: "v2:call-ctrl-e2e",
          stream_id: "stream-e2e-001",
          media_format: { format: "PCMU", sample_rate: 8000, channels: 1 },
          custom_parameters: {
            from: "+14155550198",
            to: "+8613800138000",
            source_lang: "Chinese",
            target_lang: "English"
          }
        }
      })
    );

    await delay(40);

    // 2. Send 3 x 20ms caller voice frames (440 Hz sine encoded in 8kHz u-law)
    const callerUlaw = encodeUlawBuffer(synthesizeSinePcm16(440, 8000, 20, 0.45));
    const callerB64 = Buffer.from(callerUlaw).toString("base64");
    for (let seq = 2; seq <= 4; seq++) {
      telnyxWs.send(
        JSON.stringify({
          event: "media",
          sequence_number: String(seq),
          stream_id: "stream-e2e-001",
          media: {
            track: "inbound",
            chunk: String(seq),
            payload: callerB64
          }
        })
      );
    }

    // Wait for Mock Gemini Live to synthesize & bridge back 3 x 160B u-law frames
    const deadline = Date.now() + 2_000;
    while (outboundFrames.length < 3 && Date.now() < deadline) {
      await delay(15);
    }

    assert.equal(outboundFrames.length, 3, "Expected 3 outbound 20ms u-law RTP frames");
    for (const frame of outboundFrames) {
      assert.equal(frame.byteLength, 160);
      const rms = computeRmsDbfs(decodeUlawBuffer(frame));
      assert.ok(rms > -18, `Expected audible translated tone, got ${rms.toFixed(1)} dBFS`);
    }

    assert.equal(srv.mockGeminiServer?.metrics.setupsReceived, 1);
    assert.equal(srv.mockGeminiServer?.metrics.inboundAudioChunks, 3);
    assert.equal(srv.mockGeminiServer?.metrics.inboundAudioBytes, 3 * 640);

    // 3. Send stop event -> verify clean session finalization & PII masking
    telnyxWs.send(
      JSON.stringify({
        event: "stop",
        sequence_number: "5",
        stream_id: "stream-e2e-001"
      })
    );
    await delay(50);

    const adminRes = await fetch(`${srv.baseUrl}/api/admin/sessions`);
    assert.equal(adminRes.status, 200);
    const adminBody = (await adminRes.json()) as {
      activeCalls: unknown[];
      recentSessions: Array<{
        maskedCaller: string;
        maskedCallee: string;
        framesIn: number;
        framesOut: number;
        diskBytesWritten: number;
        closeReason: string;
      }>;
    };

    assert.equal(adminBody.activeCalls.length, 0);
    assert.equal(adminBody.recentSessions.length, 1);
    const rec = adminBody.recentSessions[0]!;
    assert.equal(rec.maskedCaller, "+1415****0198");
    assert.equal(rec.maskedCallee, "+86138****8000");
    assert.equal(rec.framesIn, 3);
    assert.equal(rec.framesOut, 3);
    assert.equal(rec.diskBytesWritten, 0);
    assert.equal(rec.closeReason, "telnyx_stop_event");
  } finally {
    await srv.stop();
  }
});

test("E2E anti-echo gate suppresses inbound caller frames while AI is speaking", async () => {
  const srv = await startBridgeServer({
    port: 0,
    host: "127.0.0.1",
    mockGemini: true,
    watchdogTimeoutMs: 5_000,
    echoHangoverMs: 300
  });

  try {
    const telnyxWs = await openWs(srv.telnyxWsUrl);
    let aiFrameReceived = false;

    telnyxWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { event?: string };
      if (msg.event === "media") {
        aiFrameReceived = true;
      }
    });

    telnyxWs.send(
      JSON.stringify({
        event: "start",
        stream_id: "stream-echo-001",
        start: { custom_parameters: { from: "+14155550001", to: "+14155550002" } }
      })
    );
    await delay(40);

    const ulawB64 = Buffer.from(encodeUlawBuffer(synthesizeSinePcm16(440, 8000, 20, 0.4))).toString("base64");

    // Trigger AI turn (3 frames)
    for (let seq = 1; seq <= 3; seq++) {
      telnyxWs.send(
        JSON.stringify({
          event: "media",
          sequence_number: String(seq),
          stream_id: "stream-echo-001",
          media: { track: "inbound", payload: ulawB64 }
        })
      );
    }

    // Wait for first outbound AI frame -> AI is now speaking or in 300ms hangover!
    const waitStart = Date.now();
    while (!aiFrameReceived && Date.now() - waitStart < 1_500) {
      await delay(5);
    }
    assert.equal(aiFrameReceived, true);

    // Inject 4 acoustic echo bursts immediately while AI is speaking / in hangover
    for (let seq = 4; seq <= 7; seq++) {
      telnyxWs.send(
        JSON.stringify({
          event: "media",
          sequence_number: String(seq),
          stream_id: "stream-echo-001",
          media: { track: "inbound", payload: ulawB64 }
        })
      );
    }

    await delay(60);
    telnyxWs.send(JSON.stringify({ event: "stop", stream_id: "stream-echo-001" }));
    await delay(40);

    const sessions = srv.metadataStore.list();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.framesSuppressed, 4, "All 4 echo burst frames must be suppressed");
    assert.equal(
      srv.mockGeminiServer?.metrics.inboundAudioChunks,
      3,
      "Suppressed echo frames must never be forwarded to Gemini Live"
    );
  } finally {
    await srv.stop();
  }
});

test("E2E watchdog automatically terminates silent Telnyx streams and upstream Gemini stalls", async () => {
  // Part A: Telnyx media silence watchdog
  const srv = await startBridgeServer({
    port: 0,
    host: "127.0.0.1",
    mockGemini: true,
    watchdogTimeoutMs: 180
  });

  try {
    const ws1 = await openWs(srv.telnyxWsUrl);
    let ws1Closed = false;
    ws1.on("close", () => {
      ws1Closed = true;
    });

    ws1.send(
      JSON.stringify({
        event: "start",
        stream_id: "stream-wd-silence",
        start: { custom_parameters: { from: "+14155559999" } }
      })
    );

    const deadline = Date.now() + 1_500;
    while (!ws1Closed && Date.now() < deadline) {
      await delay(20);
    }

    assert.equal(ws1Closed, true, "Watchdog must close silent Telnyx socket");
    const rec1 = srv.metadataStore.list().find((r) => r.streamId === "stream-wd-silence");
    assert.ok(rec1, "Expected watchdog-tripped session record");
    assert.equal(rec1.closeReason, "watchdog:telnyx_media_timeout");

    // Part B: Gemini upstream mid-call stall watchdog
    srv.mockGeminiServer!.simulateMidCallStall = true;
    const ws2 = await openWs(srv.telnyxWsUrl);
    let ws2Closed = false;
    ws2.on("close", () => {
      ws2Closed = true;
    });

    ws2.send(
      JSON.stringify({
        event: "start",
        stream_id: "stream-wd-stall",
        start: { custom_parameters: { from: "+8613900139000" } }
      })
    );

    const ulawB64 = Buffer.alloc(160, 0xff).toString("base64");
    let seq = 1;
    // Keep Telnyx heartbeats alive every 40ms while Gemini is stalled
    const keepAlive = setInterval(() => {
      if (ws2.readyState === ws2.OPEN) {
        ws2.send(
          JSON.stringify({
            event: "media",
            sequence_number: String(seq++),
            stream_id: "stream-wd-stall",
            media: { track: "inbound", payload: ulawB64 }
          })
        );
      }
    }, 40);

    const deadline2 = Date.now() + 1_500;
    while (!ws2Closed && Date.now() < deadline2) {
      await delay(20);
    }
    clearInterval(keepAlive);

    assert.equal(ws2Closed, true, "Watchdog must close socket on Gemini upstream stall");
    const rec2 = srv.metadataStore.list().find((r) => r.streamId === "stream-wd-stall");
    assert.ok(rec2);
    assert.equal(rec2.closeReason, "watchdog:gemini_upstream_stall");
  } finally {
    await srv.stop();
  }
});

test("HTTP endpoints: /health, Telnyx webhook, signed Stripe webhook, and WeChat notification preview", async () => {
  const secret = "whsec_e2e_verify";
  const srv = await startBridgeServer({
    port: 0,
    host: "127.0.0.1",
    mockGemini: true,
    stripeWebhookSecret: secret
  });

  try {
    const healthRes = await fetch(`${srv.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { status: string; guardrails: { zeroDiskAudio: boolean } };
    assert.equal(health.status, "ok");
    assert.equal(health.guardrails.zeroDiskAudio, true);

    // Telnyx webhook
    const telnyxRes = await fetch(`${srv.baseUrl}/api/webhooks/telnyx`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        data: {
          event_type: "call.answered",
          payload: { call_control_id: "v2:cc_123", from: "+14155550198", to: "+8613800138000" }
        }
      })
    });
    assert.equal(telnyxRes.status, 200);
    const telnyxJson = (await telnyxRes.json()) as { command: { action: string } };
    assert.equal(telnyxJson.command.action, "streaming_start");

    // Stripe webhook invalid signature -> 400
    const stripeBody = JSON.stringify({
      id: "evt_e2e_1",
      type: "checkout.session.completed",
      data: {
        object: {
          amount_total: 2000,
          currency: "usd",
          payment_method_types: ["wechat_pay"],
          metadata: { account_id: "acct_01", minutes: "100" }
        }
      }
    });
    const badStripeRes = await fetch(`${srv.baseUrl}/api/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": "t=1,v1=deadbeef" },
      body: stripeBody
    });
    assert.equal(badStripeRes.status, 400);

    // Stripe webhook valid HMAC -> 200 credited
    const nowSec = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", secret).update(`${nowSec}.${stripeBody}`, "utf8").digest("hex");
    const okStripeRes = await fetch(`${srv.baseUrl}/api/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": `t=${nowSec},v1=${sig}`
      },
      body: stripeBody
    });
    assert.equal(okStripeRes.status, 200);
    const okStripe = (await okStripeRes.json()) as { status: string };
    assert.equal(okStripe.status, "credited");

    // WeChat notification preview
    const wxRes = await fetch(`${srv.baseUrl}/api/notifications/wechat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        openId: "oDemo01",
        callerRaw: "+8613800138000",
        durationSec: 55.2,
        languagePair: "ZH <-> EN"
      })
    });
    assert.equal(wxRes.status, 200);
    const wxText = await wxRes.text();
    assert.equal(wxText.includes("+86138****8000"), true);
    assert.equal(wxText.includes("13800138000"), false);
  } finally {
    await srv.stop();
  }
});
