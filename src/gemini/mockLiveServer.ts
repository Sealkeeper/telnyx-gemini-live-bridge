/**
 * Built-in local Mock Gemini Live WebSocket server implementing the exact
 * BidiGenerateContent JSON wire schema for zero-key development and CI E2E tests.
 *
 * Behavior:
 *   - Receives `setup` -> replies `{ "setupComplete": {} }`
 *   - Receives `realtimeInput.mediaChunks` (16 kHz PCM16) -> after `framesPerTurn`
 *     chunks, synthesizes a clean 24 kHz PCM16 sine-wave audio turn and streams
 *     `serverContent.modelTurn.parts[].inlineData` followed by `turnComplete: true`.
 *   - Optional fault injection (`simulateSetupStall`, `simulateMidCallStall`) for
 *     testing watchdog recovery deterministically.
 */

import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { int16ToLeBuffer, synthesizeSinePcm16 } from "../audio/codec.js";

export interface MockGeminiLiveOptions {
  port?: number;
  host?: string;
  /** Number of inbound caller chunks to accumulate before emitting a translated turn. */
  framesPerTurn?: number;
  /** Number of 20 ms 24 kHz PCM chunks emitted per AI turn. */
  responseChunksPerTurn?: number;
  /** Synthesized tone frequency in Hz for deterministic DSP verification. */
  responseToneHz?: number;
  /** Delay before sending first response chunk (ms). */
  responseDelayMs?: number;
  /** Spacing between consecutive outbound AI chunks (ms). */
  chunkSpacingMs?: number;
  /** Fault injection: never send `setupComplete`. */
  simulateSetupStall?: boolean;
  /** Fault injection: complete setup, then silently ignore audio chunks. */
  simulateMidCallStall?: boolean;
}

export interface MockGeminiMetrics {
  connections: number;
  setupsReceived: number;
  inboundAudioChunks: number;
  inboundAudioBytes: number;
  turnsEmitted: number;
}

export class MockGeminiLiveServer {
  private wss: WebSocketServer | null = null;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly framesPerTurn: number;
  private readonly responseChunksPerTurn: number;
  private readonly responseToneHz: number;
  private readonly responseDelayMs: number;
  private readonly chunkSpacingMs: number;
  public simulateSetupStall: boolean;
  public simulateMidCallStall: boolean;

  public readonly metrics: MockGeminiMetrics = {
    connections: 0,
    setupsReceived: 0,
    inboundAudioChunks: 0,
    inboundAudioBytes: 0,
    turnsEmitted: 0
  };

  constructor(options: MockGeminiLiveOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.framesPerTurn = options.framesPerTurn ?? 3;
    this.responseChunksPerTurn = options.responseChunksPerTurn ?? 3;
    this.responseToneHz = options.responseToneHz ?? 660;
    this.responseDelayMs = options.responseDelayMs ?? 10;
    this.chunkSpacingMs = options.chunkSpacingMs ?? 8;
    this.simulateSetupStall = options.simulateSetupStall ?? false;
    this.simulateMidCallStall = options.simulateMidCallStall ?? false;
  }

  async start(): Promise<string> {
    if (this.wss) return this.url;
    await new Promise<void>((resolve, reject) => {
      const server = new WebSocketServer({ host: this.host, port: this.requestedPort });
      server.once("listening", () => {
        this.wss = server;
        resolve();
      });
      server.once("error", reject);
      server.on("connection", (ws) => this.handleConnection(ws));
    });
    return this.url;
  }

  get url(): string {
    if (!this.wss) {
      throw new Error("MockGeminiLiveServer is not started");
    }
    const addr = this.wss.address() as AddressInfo;
    return `ws://${this.host}:${addr.port}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`;
  }

  async stop(): Promise<void> {
    if (!this.wss) return;
    const server = this.wss;
    this.wss = null;
    for (const client of server.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private handleConnection(ws: WebSocket): void {
    this.metrics.connections += 1;
    let chunksSinceLastTurn = 0;
    let activeTimers: Array<ReturnType<typeof setTimeout>> = [];

    const clearTimers = () => {
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers = [];
    };

    ws.on("close", clearTimers);

    ws.on("message", (raw) => {
      const text = typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8");
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.setup) {
        this.metrics.setupsReceived += 1;
        if (!this.simulateSetupStall && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        }
        return;
      }

      const realtime = msg.realtimeInput as
        | { mediaChunks?: Array<{ mimeType?: string; data?: string }> }
        | undefined;
      if (realtime?.mediaChunks && Array.isArray(realtime.mediaChunks)) {
        for (const chunk of realtime.mediaChunks) {
          if (!chunk.data) continue;
          const pcmBytes = Buffer.from(chunk.data, "base64");
          this.metrics.inboundAudioChunks += 1;
          this.metrics.inboundAudioBytes += pcmBytes.byteLength;
          chunksSinceLastTurn += 1;
        }

        if (this.simulateMidCallStall) {
          return;
        }

        if (chunksSinceLastTurn >= this.framesPerTurn) {
          chunksSinceLastTurn = 0;
          this.scheduleSynthesizedTurn(ws, activeTimers);
        }
      }
    });
  }

  private scheduleSynthesizedTurn(
    ws: WebSocket,
    activeTimers: Array<ReturnType<typeof setTimeout>>
  ): void {
    // Synthesize continuous 24 kHz sine wave split into 20 ms (480 samples = 960 bytes) chunks
    const totalDurationMs = this.responseChunksPerTurn * 20;
    const fullSine = synthesizeSinePcm16(this.responseToneHz, 24_000, totalDurationMs, 0.5);
    const samplesPerChunk = 480;

    for (let i = 0; i < this.responseChunksPerTurn; i++) {
      const delay = this.responseDelayMs + i * this.chunkSpacingMs;
      const t = setTimeout(() => {
        if (ws.readyState !== ws.OPEN) return;
        const slice = fullSine.subarray(i * samplesPerChunk, (i + 1) * samplesPerChunk);
        const pcmBuf = int16ToLeBuffer(slice);
        ws.send(
          JSON.stringify({
            serverContent: {
              modelTurn: {
                parts: [
                  {
                    inlineData: {
                      mimeType: "audio/pcm;rate=24000",
                      data: pcmBuf.toString("base64")
                    }
                  }
                ]
              },
              turnComplete: false
            }
          })
        );
      }, delay);
      activeTimers.push(t);
    }

    const doneDelay = this.responseDelayMs + this.responseChunksPerTurn * this.chunkSpacingMs + 5;
    const doneTimer = setTimeout(() => {
      if (ws.readyState !== ws.OPEN) return;
      this.metrics.turnsEmitted += 1;
      ws.send(
        JSON.stringify({
          serverContent: {
            turnComplete: true
          }
        })
      );
    }, doneDelay);
    activeTimers.push(doneTimer);
  }
}
