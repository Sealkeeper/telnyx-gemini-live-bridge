/**
 * Core Telnyx Media Streams (8 kHz u-law) <-> Google Gemini Live API
 * (16 kHz / 24 kHz PCM16) bidirectional WebSocket bridge.
 *
 * Wires together:
 *   - Pure G.711 u-law <-> PCM16 stateful resampler (zero ffmpeg)
 *   - `is_ai_speaking` half-duplex anti-echo gate + hangover window
 *   - 12-second media/upstream stall watchdog
 *   - RAM-only circular audio buffer (zero disk writes, wiped on hangup)
 *   - 72-hour PII-masked metadata retention store
 */

import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import {
  computeRmsDbfs,
  createDownsamplerState,
  createUpsamplerState,
  decodeUlawBuffer,
  geminiPcm24kToTelnyxUlaw8k,
  telnyxUlaw8kToGeminiPcm16k
} from "../audio/codec.js";
import { EchoGate } from "../guards/echoGate.js";
import {
  InMemoryAudioRingBuffer,
  SessionMetadataStore,
  maskPhoneNumber,
  type SanitizedCallRecord
} from "../guards/privacyVault.js";
import { CallWatchdog, type WatchdogTripReason } from "../guards/watchdog.js";
import { GeminiLiveClient } from "../gemini/liveClient.js";

/** Standard 20 ms G.711 u-law RTP payload size at 8 kHz (160 samples = 160 bytes). */
export const TELNYX_RTP_FRAME_BYTES = 160;

export interface BridgeConfig {
  geminiApiKey?: string;
  geminiWsUrl?: string;
  geminiModel?: string;
  geminiVoiceName?: string;
  echoHangoverMs?: number;
  echoMaxLockMs?: number;
  watchdogTimeoutMs?: number;
  audioRingBufferBytes?: number;
  now?: () => number;
}

export interface TelemetryEvent {
  ts: number;
  sessionId: string;
  streamId: string;
  type:
    | "call_connected"
    | "call_started"
    | "gemini_setup_complete"
    | "inbound_forwarded"
    | "inbound_suppressed_echo"
    | "outbound_ai_frame"
    | "ai_turn_complete"
    | "watchdog_tripped"
    | "call_ended"
    | "error";
  detail: Record<string, unknown>;
}

interface TelnyxInboundEvent {
  event: "connected" | "start" | "media" | "stop" | "dtmf" | "mark" | string;
  sequence_number?: string | number;
  stream_id?: string;
  start?: {
    stream_id?: string;
    call_control_id?: string;
    call_leg_id?: string;
    call_session_id?: string;
    from?: string;
    to?: string;
    media_format?: {
      encoding?: string;
      format?: string;
      sample_rate?: number;
      channels?: number;
    };
    custom_parameters?: Record<string, string>;
  };
  media?: {
    track?: string;
    chunk?: string | number;
    timestamp?: string | number;
    payload?: string;
  };
  stop?: {
    call_control_id?: string;
    stream_id?: string;
  };
}

export interface ActiveCallInfo {
  sessionId: string;
  streamId: string;
  maskedCaller: string;
  maskedCallee: string;
  sourceLang: string;
  targetLang: string;
  startedAt: number;
  is_ai_speaking: boolean;
  echoPhase: string;
  watchdogRemainingMs: number;
  framesIn: number;
  framesOut: number;
  framesSuppressed: number;
  ramBufferedBytes: number;
  diskBytesWritten: 0;
}

export class TelnyxCallSession {
  public readonly sessionId: string;
  public streamId = "pending";
  public maskedCaller = "****";
  public maskedCallee = "****";
  public sourceLang = "Chinese";
  public targetLang = "English";
  public readonly startedAt: number;

  private callerRaw: string | null = null;
  private calleeRaw: string | null = null;

  private readonly upsamplerState = createUpsamplerState();
  private readonly downsamplerState = createDownsamplerState();
  private readonly echoGate: EchoGate;
  private readonly watchdog: CallWatchdog;
  private readonly ringBuffer: InMemoryAudioRingBuffer;
  private geminiClient: GeminiLiveClient | null = null;

  private outboundCarry = Buffer.alloc(0);
  private framesIn = 0;
  private framesOut = 0;
  private lastInboundSequence = -1;
  private finalized = false;
  private readonly now: () => number;

  constructor(
    private readonly telnyxWs: WebSocket,
    private readonly config: BridgeConfig,
    private readonly metadataStore: SessionMetadataStore,
    private readonly onTelemetry?: (ev: TelemetryEvent) => void,
    private readonly onSessionClosed?: (record: SanitizedCallRecord) => void
  ) {
    this.sessionId = randomUUID();
    this.now = config.now ?? (() => Date.now());
    this.startedAt = this.now();
    this.echoGate = new EchoGate({
      hangoverMs: config.echoHangoverMs ?? 350,
      maxSpeakingLockMs: config.echoMaxLockMs ?? 15_000,
      now: this.now
    });
    this.ringBuffer = new InMemoryAudioRingBuffer(config.audioRingBufferBytes ?? 65_536);
    this.watchdog = new CallWatchdog({
      timeoutMs: config.watchdogTimeoutMs ?? 12_000,
      now: this.now,
      onTimeout: (reason, idleMs) => this.handleWatchdogTimeout(reason, idleMs)
    });

    this.bindTelnyxSocket();
  }

  getActiveInfo(): ActiveCallInfo {
    const echo = this.echoGate.getSnapshot();
    const wd = this.watchdog.getStatus();
    return {
      sessionId: this.sessionId,
      streamId: this.streamId,
      maskedCaller: this.maskedCaller,
      maskedCallee: this.maskedCallee,
      sourceLang: this.sourceLang,
      targetLang: this.targetLang,
      startedAt: this.startedAt,
      is_ai_speaking: echo.is_ai_speaking,
      echoPhase: echo.phase,
      watchdogRemainingMs: wd.remainingMs,
      framesIn: this.framesIn,
      framesOut: this.framesOut,
      framesSuppressed: echo.suppressedInboundFrames,
      ramBufferedBytes: this.ringBuffer.bufferedBytes,
      diskBytesWritten: 0
    };
  }

  /** Expose ring buffer wipe state for deterministic zero-disk security verification. */
  isRamBufferWiped(): boolean {
    return this.ringBuffer.isWiped;
  }

  private bindTelnyxSocket(): void {
    this.telnyxWs.on("message", (raw) => {
      this.handleTelnyxMessage(raw);
    });

    this.telnyxWs.on("close", () => {
      this.finalize("telnyx_socket_closed");
    });

    this.telnyxWs.on("error", (err) => {
      this.emitTelemetry("error", { source: "telnyx_ws", message: err.message });
      this.finalize("telnyx_socket_error");
    });
  }

  private handleTelnyxMessage(raw: WebSocket.RawData): void {
    if (this.finalized) return;
    const text = typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8");
    let msg: TelnyxInboundEvent;
    try {
      msg = JSON.parse(text) as TelnyxInboundEvent;
    } catch (err) {
      this.emitTelemetry("error", {
        source: "telnyx_parse",
        message: (err as Error).message
      });
      return;
    }

    switch (msg.event) {
      case "connected":
        this.emitTelemetry("call_connected", { protocol: "telnyx_media_streams" });
        break;

      case "start":
        this.handleStart(msg);
        break;

      case "media":
        this.handleInboundMedia(msg);
        break;

      case "stop":
        this.finalize("telnyx_stop_event");
        break;

      default:
        break;
    }
  }

  private handleStart(msg: TelnyxInboundEvent): void {
    const start = msg.start ?? {};
    const custom = start.custom_parameters ?? {};

    this.streamId = msg.stream_id ?? start.stream_id ?? this.sessionId;
    this.callerRaw = custom.from ?? start.from ?? null;
    this.calleeRaw = custom.to ?? start.to ?? null;
    this.maskedCaller = maskPhoneNumber(this.callerRaw);
    this.maskedCallee = maskPhoneNumber(this.calleeRaw);
    this.sourceLang = custom.source_lang ?? "Chinese";
    this.targetLang = custom.target_lang ?? "English";

    this.watchdog.start();

    this.emitTelemetry("call_started", {
      maskedCaller: this.maskedCaller,
      maskedCallee: this.maskedCallee,
      sourceLang: this.sourceLang,
      targetLang: this.targetLang,
      codec: start.media_format?.format ?? "PCMU",
      sampleRate: start.media_format?.sample_rate ?? 8000
    });

    this.geminiClient = new GeminiLiveClient(
      {
        apiKey: this.config.geminiApiKey,
        wsUrl: this.config.geminiWsUrl,
        model: this.config.geminiModel,
        voiceName: this.config.geminiVoiceName,
        sourceLang: this.sourceLang,
        targetLang: this.targetLang
      },
      {
        onSetupComplete: () => {
          this.watchdog.markGeminiSetupComplete();
          this.emitTelemetry("gemini_setup_complete", {
            model: this.config.geminiModel ?? "models/gemini-2.0-flash-live-001"
          });
        },
        onAudioChunk: (pcm24k) => {
          this.handleGeminiAudio(pcm24k);
        },
        onTurnComplete: () => {
          this.flushOutboundCarry();
          this.watchdog.touchGeminiActivity();
          this.echoGate.onAiTurnComplete();
          this.emitTelemetry("ai_turn_complete", {
            phase: this.echoGate.getPhase(),
            hangoverMs: this.config.echoHangoverMs ?? 350
          });
        },
        onInterrupted: () => {
          this.outboundCarry = Buffer.alloc(0);
          this.watchdog.touchGeminiActivity();
          this.echoGate.onAiTurnComplete();
        },
        onError: (err) => {
          this.emitTelemetry("error", { source: "gemini_live", message: err.message });
          this.finalize("gemini_error");
        },
        onClose: (code, reason) => {
          if (!this.finalized) {
            this.finalize(`gemini_closed_${code}${reason ? `_${reason}` : ""}`);
          }
        }
      }
    );

    try {
      this.geminiClient.connect();
    } catch (err) {
      this.emitTelemetry("error", {
        source: "gemini_connect",
        message: (err as Error).message
      });
      this.finalize("gemini_config_error");
    }
  }

  private handleInboundMedia(msg: TelnyxInboundEvent): void {
    const media = msg.media;
    if (!media?.payload) return;

    // Ignore outbound echo track if Telnyx is configured with tracks: ["both"]
    if (media.track && media.track !== "inbound") {
      return;
    }

    const seq = Number(msg.sequence_number ?? media.chunk ?? -1);
    if (Number.isFinite(seq) && seq >= 0 && seq <= this.lastInboundSequence) {
      // Out-of-order late RTP frame; ignore cleanly
      return;
    }
    if (Number.isFinite(seq) && seq >= 0) {
      this.lastInboundSequence = seq;
    }

    const ulawBytes = Buffer.from(media.payload, "base64");
    this.framesIn += 1;

    // RAM-only ring buffer (never touches disk)
    this.ringBuffer.write(ulawBytes);
    this.watchdog.touchTelnyxMedia();

    const rmsDbfs = computeRmsDbfs(decodeUlawBuffer(ulawBytes));

    // Half-duplex anti-echo gate check
    if (!this.echoGate.shouldForwardInbound()) {
      this.emitTelemetry("inbound_suppressed_echo", {
        phase: this.echoGate.getPhase(),
        is_ai_speaking: this.echoGate.is_ai_speaking,
        ulawBytes: ulawBytes.byteLength,
        rmsDbfs: Number(rmsDbfs.toFixed(1))
      });
      return;
    }

    const pcm16k = telnyxUlaw8kToGeminiPcm16k(ulawBytes, this.upsamplerState);
    if (this.geminiClient?.sendAudioPcm16k(pcm16k)) {
      this.watchdog.markGeminiAwaitingResponse();
      this.emitTelemetry("inbound_forwarded", {
        ulawBytes: ulawBytes.byteLength,
        pcm16kBytes: pcm16k.byteLength,
        rmsDbfs: Number(rmsDbfs.toFixed(1))
      });
    }
  }

  private handleGeminiAudio(pcm24k: Buffer): void {
    if (this.finalized) return;

    this.watchdog.touchGeminiActivity();
    this.echoGate.onAiAudioFrame();

    const ulaw8k = geminiPcm24kToTelnyxUlaw8k(pcm24k, this.downsamplerState);
    if (ulaw8k.byteLength === 0) return;

    this.ringBuffer.write(ulaw8k);
    this.outboundCarry = Buffer.concat([this.outboundCarry, Buffer.from(ulaw8k)]);

    while (this.outboundCarry.byteLength >= TELNYX_RTP_FRAME_BYTES) {
      const frame = this.outboundCarry.subarray(0, TELNYX_RTP_FRAME_BYTES);
      this.outboundCarry = this.outboundCarry.subarray(TELNYX_RTP_FRAME_BYTES);
      this.sendTelnyxOutboundFrame(frame);
    }
  }

  private flushOutboundCarry(): void {
    if (this.outboundCarry.byteLength > 0) {
      const frame = this.outboundCarry;
      this.outboundCarry = Buffer.alloc(0);
      this.sendTelnyxOutboundFrame(frame);
    }
  }

  private sendTelnyxOutboundFrame(ulawFrame: Buffer): void {
    if (this.telnyxWs.readyState !== this.telnyxWs.OPEN) return;
    this.framesOut += 1;
    const outboundPayload = {
      event: "media",
      stream_id: this.streamId,
      media: {
        payload: ulawFrame.toString("base64")
      }
    };
    this.telnyxWs.send(JSON.stringify(outboundPayload));
    this.emitTelemetry("outbound_ai_frame", {
      ulawBytes: ulawFrame.byteLength,
      is_ai_speaking: this.echoGate.is_ai_speaking
    });
  }

  private handleWatchdogTimeout(reason: WatchdogTripReason, idleMs: number): void {
    this.emitTelemetry("watchdog_tripped", { reason, idleMs });
    this.finalize(`watchdog:${reason}`);
  }

  public finalize(closeReason: string): SanitizedCallRecord | null {
    if (this.finalized) return null;
    this.finalized = true;

    this.watchdog.stop();
    this.echoGate.reset();

    // Zero-disk audio guarantee: zero-fill RAM ring buffer immediately
    const bytesProcessed = this.ringBuffer.lifetimeBytesProcessed;
    this.ringBuffer.wipe();
    this.outboundCarry = Buffer.alloc(0);

    if (this.geminiClient) {
      this.geminiClient.close(1000, closeReason);
      this.geminiClient = null;
    }

    if (
      this.telnyxWs.readyState === this.telnyxWs.OPEN ||
      this.telnyxWs.readyState === this.telnyxWs.CONNECTING
    ) {
      this.telnyxWs.close(1000, closeReason.slice(0, 120));
    }

    const echoSnap = this.echoGate.getSnapshot();
    const record = this.metadataStore.record({
      sessionId: this.sessionId,
      streamId: this.streamId,
      callerRaw: this.callerRaw,
      calleeRaw: this.calleeRaw,
      sourceLang: this.sourceLang,
      targetLang: this.targetLang,
      startedAt: this.startedAt,
      endedAt: this.now(),
      closeReason,
      framesIn: this.framesIn,
      framesOut: this.framesOut,
      framesSuppressed: echoSnap.suppressedInboundFrames,
      bytesStreamedRamOnly: bytesProcessed
    });

    // Clear raw PII references from memory immediately after sanitization
    this.callerRaw = null;
    this.calleeRaw = null;

    this.emitTelemetry("call_ended", {
      closeReason,
      durationSec: record.durationSec,
      framesIn: record.framesIn,
      framesOut: record.framesOut,
      framesSuppressed: record.framesSuppressed,
      ramWiped: true,
      diskBytesWritten: 0,
      expiresAt: record.expiresAt
    });

    this.onSessionClosed?.(record);
    return record;
  }

  private emitTelemetry(type: TelemetryEvent["type"], detail: Record<string, unknown>): void {
    this.onTelemetry?.({
      ts: this.now(),
      sessionId: this.sessionId,
      streamId: this.streamId,
      type,
      detail
    });
  }
}

export class TelnyxBridgeManager {
  private readonly activeSessions = new Map<string, TelnyxCallSession>();

  constructor(
    private readonly config: BridgeConfig,
    public readonly metadataStore: SessionMetadataStore,
    private readonly onTelemetry?: (ev: TelemetryEvent) => void
  ) {}

  attachTelnyxSocket(ws: WebSocket): TelnyxCallSession {
    const session = new TelnyxCallSession(
      ws,
      this.config,
      this.metadataStore,
      this.onTelemetry,
      () => {
        this.activeSessions.delete(session.sessionId);
      }
    );
    this.activeSessions.set(session.sessionId, session);
    return session;
  }

  getActiveCalls(): ActiveCallInfo[] {
    return Array.from(this.activeSessions.values()).map((s) => s.getActiveInfo());
  }

  closeAll(reason = "server_shutdown"): void {
    for (const session of Array.from(this.activeSessions.values())) {
      session.finalize(reason);
    }
    this.activeSessions.clear();
  }
}
