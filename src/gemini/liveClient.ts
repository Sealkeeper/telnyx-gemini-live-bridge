/**
 * Google Gemini Live API (BidiGenerateContent) WebSocket client.
 *
 * Supports:
 *   - Direct connection to Google AI Studio (`GEMINI_API_KEY`)
 *   - Custom/local WebSocket URL (`wsUrl`, e.g. built-in MockGeminiLiveServer)
 *
 * Wire protocol reference:
 *   wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent
 */

import WebSocket from "ws";

export const DEFAULT_GEMINI_LIVE_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export const DEFAULT_GEMINI_LIVE_MODEL = "models/gemini-2.0-flash-live-001";

export interface GeminiLiveConfig {
  apiKey?: string;
  wsUrl?: string;
  model?: string;
  voiceName?: string;
  sourceLang?: string;
  targetLang?: string;
  systemInstruction?: string;
  maxHandshakeQueueFrames?: number;
}

export interface GeminiLiveCallbacks {
  onSetupComplete?: () => void;
  onAudioChunk?: (pcm24k: Buffer, mimeType: string) => void;
  onTextChunk?: (text: string) => void;
  onTurnComplete?: () => void;
  onInterrupted?: () => void;
  onError?: (err: Error) => void;
  onClose?: (code: number, reason: string) => void;
}

interface GeminiServerMessage {
  setupComplete?: Record<string, unknown>;
  serverContent?: {
    interrupted?: boolean;
    turnComplete?: boolean;
    modelTurn?: {
      parts?: Array<{
        text?: string;
        inlineData?: {
          mimeType?: string;
          data?: string;
        };
      }>;
    };
  };
}

export function buildTranslatorSystemPrompt(sourceLang: string, targetLang: string): string {
  return [
    `You are a low-latency simultaneous voice interpreter between ${sourceLang} and ${targetLang}.`,
    `Translate spoken utterances naturally, concisely, and accurately without adding commentary, greetings, or explanations.`,
    `If the speaker speaks ${sourceLang}, respond only in ${targetLang}.`,
    `If the speaker speaks ${targetLang}, respond only in ${sourceLang}.`
  ].join(" ");
}

export class GeminiLiveClient {
  private ws: WebSocket | null = null;
  private setupComplete = false;
  private closed = false;
  private readonly handshakeQueue: Buffer[] = [];
  private readonly maxHandshakeQueueFrames: number;

  constructor(
    private readonly config: GeminiLiveConfig,
    private readonly callbacks: GeminiLiveCallbacks = {}
  ) {
    this.maxHandshakeQueueFrames = config.maxHandshakeQueueFrames ?? 8;
  }

  get isSetupComplete(): boolean {
    return this.setupComplete;
  }

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  resolveUrl(): string {
    if (this.config.wsUrl && this.config.wsUrl.trim().length > 0) {
      return this.config.wsUrl.trim();
    }
    if (!this.config.apiKey || this.config.apiKey.trim().length === 0) {
      throw new Error(
        "GeminiLiveClient requires either `wsUrl` (e.g. mock server) or `apiKey` (GEMINI_API_KEY)"
      );
    }
    return `${DEFAULT_GEMINI_LIVE_ENDPOINT}?key=${encodeURIComponent(this.config.apiKey.trim())}`;
  }

  connect(): void {
    const url = this.resolveUrl();
    this.closed = false;
    this.setupComplete = false;
    this.ws = new WebSocket(url);

    this.ws.on("open", () => {
      this.sendSetup();
    });

    this.ws.on("message", (raw) => {
      this.handleRawMessage(raw);
    });

    this.ws.on("error", (err) => {
      this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
    });

    this.ws.on("close", (code, reasonBuf) => {
      this.closed = true;
      this.setupComplete = false;
      this.callbacks.onClose?.(code, reasonBuf.toString("utf8"));
    });
  }

  /** Stream a 16 kHz Linear16 PCM LE audio chunk to Gemini Live (`realtimeInput`). */
  sendAudioPcm16k(pcm16k: Buffer): boolean {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    if (!this.setupComplete) {
      if (this.handshakeQueue.length >= this.maxHandshakeQueueFrames) {
        this.handshakeQueue.shift();
      }
      this.handshakeQueue.push(Buffer.from(pcm16k));
      return true;
    }

    return this.transmitAudioChunk(pcm16k);
  }

  close(code = 1000, reason = "bridge_close"): void {
    this.closed = true;
    this.handshakeQueue.length = 0;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      this.ws.close(code, reason);
    }
  }

  private sendSetup(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const sourceLang = this.config.sourceLang ?? "Chinese";
    const targetLang = this.config.targetLang ?? "English";
    const instruction =
      this.config.systemInstruction ?? buildTranslatorSystemPrompt(sourceLang, targetLang);

    const setupPayload = {
      setup: {
        model: this.config.model ?? DEFAULT_GEMINI_LIVE_MODEL,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: this.config.voiceName ?? "Aoede"
              }
            }
          }
        },
        systemInstruction: {
          parts: [{ text: instruction }]
        }
      }
    };

    this.ws.send(JSON.stringify(setupPayload));
  }

  private transmitAudioChunk(pcm16k: Buffer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const payload = {
      realtimeInput: {
        mediaChunks: [
          {
            mimeType: "audio/pcm;rate=16000",
            data: pcm16k.toString("base64")
          }
        ]
      }
    };
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  private handleRawMessage(raw: WebSocket.RawData): void {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (Buffer.isBuffer(raw)) {
      text = raw.toString("utf8");
    } else if (Array.isArray(raw)) {
      text = Buffer.concat(raw).toString("utf8");
    } else {
      text = Buffer.from(raw).toString("utf8");
    }

    let msg: GeminiServerMessage;
    try {
      msg = JSON.parse(text) as GeminiServerMessage;
    } catch (err) {
      this.callbacks.onError?.(
        new Error(`Malformed Gemini Live JSON frame: ${(err as Error).message}`)
      );
      return;
    }

    if (msg.setupComplete !== undefined) {
      this.setupComplete = true;
      this.callbacks.onSetupComplete?.();
      while (this.handshakeQueue.length > 0 && !this.closed) {
        const queued = this.handshakeQueue.shift();
        if (queued) this.transmitAudioChunk(queued);
      }
      return;
    }

    const sc = msg.serverContent;
    if (!sc) return;

    if (sc.interrupted) {
      this.callbacks.onInterrupted?.();
    }

    const parts = sc.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/")) {
          const buf = Buffer.from(part.inlineData.data, "base64");
          this.callbacks.onAudioChunk?.(buf, part.inlineData.mimeType);
        }
        if (typeof part.text === "string" && part.text.length > 0) {
          this.callbacks.onTextChunk?.(part.text);
        }
      }
    }

    if (sc.turnComplete) {
      this.callbacks.onTurnComplete?.();
    }
  }
}
