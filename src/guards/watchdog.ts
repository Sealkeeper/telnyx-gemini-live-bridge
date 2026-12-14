/**
 * 12-second media & upstream stall watchdog.
 *
 * Prevents runaway telephony charges and zombie Gemini Live sessions if:
 *   1. Telnyx stops sending media frames (network drop / silent dead channel), or
 *   2. Gemini Live fails to acknowledge `setupComplete` or stalls mid-session.
 *
 * Once tripped, fires `onTimeout` exactly once (idempotent latch) so the bridge
 * cleanly tears down both WebSockets and wipes in-memory audio buffers.
 */

export type WatchdogTripReason =
  | "telnyx_media_timeout"
  | "gemini_setup_timeout"
  | "gemini_upstream_stall";

export interface WatchdogOptions {
  /** Silence/stall threshold in milliseconds (default 12,000 ms). */
  timeoutMs?: number;
  /** Polling cadence in milliseconds (default min(250, timeoutMs / 4)). */
  checkIntervalMs?: number;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
  /** Callback invoked once when watchdog trips. */
  onTimeout: (reason: WatchdogTripReason, idleMs: number) => void;
}

export interface WatchdogStatus {
  timeoutMs: number;
  running: boolean;
  tripped: boolean;
  tripReason: WatchdogTripReason | null;
  telnyxIdleMs: number;
  geminiSetupCompleted: boolean;
  remainingMs: number;
}

export class CallWatchdog {
  private readonly timeoutMs: number;
  private readonly checkIntervalMs: number;
  private readonly now: () => number;
  private readonly onTimeout: (reason: WatchdogTripReason, idleMs: number) => void;

  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private startedAt = 0;
  private lastTelnyxActivityAt = 0;
  private pendingGeminiSince: number | null = null;
  private geminiSetupCompleted = false;
  private tripped = false;
  private tripReason: WatchdogTripReason | null = null;

  constructor(options: WatchdogOptions) {
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.checkIntervalMs =
      options.checkIntervalMs ?? Math.max(15, Math.min(250, Math.floor(this.timeoutMs / 4)));
    this.now = options.now ?? (() => Date.now());
    this.onTimeout = options.onTimeout;
  }

  start(): void {
    if (this.timer || this.tripped) return;
    const t = this.now();
    this.started = true;
    this.startedAt = t;
    this.lastTelnyxActivityAt = t;
    this.timer = setInterval(() => this.evaluate(), this.checkIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Record inbound media/heartbeat from Telnyx. */
  touchTelnyxMedia(): void {
    this.lastTelnyxActivityAt = this.now();
  }

  /** Mark Gemini Live `setupComplete` received. */
  markGeminiSetupComplete(): void {
    this.geminiSetupCompleted = true;
  }

  /** Mark that audio has been forwarded to Gemini and we expect an upstream response eventually. */
  markGeminiAwaitingResponse(): void {
    if (this.pendingGeminiSince === null) {
      this.pendingGeminiSince = this.now();
    }
  }

  /** Record upstream activity from Gemini Live (audio chunk / turnComplete / ack). */
  touchGeminiActivity(): void {
    this.pendingGeminiSince = null;
  }

  /** Evaluate timeout conditions synchronously (also called by internal interval). */
  evaluate(): boolean {
    if (this.tripped || !this.started) return this.tripped;
    const t = this.now();

    if (!this.geminiSetupCompleted && t - this.startedAt >= this.timeoutMs) {
      this.trip("gemini_setup_timeout", t - this.startedAt);
      return true;
    }

    const telnyxIdle = t - this.lastTelnyxActivityAt;
    if (telnyxIdle >= this.timeoutMs) {
      this.trip("telnyx_media_timeout", telnyxIdle);
      return true;
    }

    if (this.pendingGeminiSince !== null) {
      const geminiWait = t - this.pendingGeminiSince;
      if (geminiWait >= this.timeoutMs) {
        this.trip("gemini_upstream_stall", geminiWait);
        return true;
      }
    }

    return false;
  }

  getStatus(): WatchdogStatus {
    const t = this.now();
    const telnyxIdleMs = this.started ? Math.max(0, t - this.lastTelnyxActivityAt) : 0;
    const setupElapsed = !this.geminiSetupCompleted && this.started ? t - this.startedAt : 0;
    const geminiWait = this.pendingGeminiSince !== null ? t - this.pendingGeminiSince : 0;
    const worstIdle = Math.max(telnyxIdleMs, setupElapsed, geminiWait);
    return {
      timeoutMs: this.timeoutMs,
      running: this.timer !== null,
      tripped: this.tripped,
      tripReason: this.tripReason,
      telnyxIdleMs,
      geminiSetupCompleted: this.geminiSetupCompleted,
      remainingMs: this.tripped ? 0 : Math.max(0, this.timeoutMs - worstIdle)
    };
  }

  private trip(reason: WatchdogTripReason, idleMs: number): void {
    if (this.tripped) return;
    this.tripped = true;
    this.tripReason = reason;
    this.stop();
    this.onTimeout(reason, idleMs);
  }
}
