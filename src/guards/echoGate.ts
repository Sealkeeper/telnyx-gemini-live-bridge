/**
 * Half-duplex anti-echo gate (`is_ai_speaking` state machine) with hangover
 * tail-echo suppression window and safety max-lock ceiling.
 *
 * In PSTN / VoIP simultaneous translation bridges, acoustic & hybrid line echo
 * causes Gemini's own 24 kHz translated speech (sent via Telnyx outbound RTP)
 * to bleed back into the Telnyx inbound track 80–300 ms later. Without an
 * explicit `is_ai_speaking` gate + hangover window, Gemini hears itself and
 * enters an infinite self-translation / barge-in feedback loop.
 */

export type EchoGatePhase = "LISTENING" | "AI_SPEAKING" | "HANGOVER";

export interface EchoGateOptions {
  /** Tail-echo suppression window after AI finishes speaking (default 350 ms). */
  hangoverMs?: number;
  /** Safety ceiling so a missing `turnComplete` cannot wedge the gate forever (default 15000 ms). */
  maxSpeakingLockMs?: number;
  /** Injectable clock for deterministic unit testing. */
  now?: () => number;
}

export interface EchoGateSnapshot {
  is_ai_speaking: boolean;
  phase: EchoGatePhase;
  hangoverRemainingMs: number;
  forwardedInboundFrames: number;
  suppressedInboundFrames: number;
  aiAudioFramesSent: number;
  aiTurnsCompleted: number;
  safetyForceReleases: number;
}

export class EchoGate {
  private readonly hangoverMs: number;
  private readonly maxSpeakingLockMs: number;
  private readonly now: () => number;

  private _isAiSpeaking = false;
  private speakingStartedAt = 0;
  private lastAiAudioAt = 0;
  private hangoverUntil = 0;

  private forwardedInboundFrames = 0;
  private suppressedInboundFrames = 0;
  private aiAudioFramesSent = 0;
  private aiTurnsCompleted = 0;
  private safetyForceReleases = 0;

  constructor(options: EchoGateOptions = {}) {
    this.hangoverMs = options.hangoverMs ?? 350;
    this.maxSpeakingLockMs = options.maxSpeakingLockMs ?? 15_000;
    this.now = options.now ?? (() => Date.now());
  }

  /** Exposed boolean matching standard half-duplex bridge terminology. */
  get is_ai_speaking(): boolean {
    this.reconcileSafetyCeiling();
    return this._isAiSpeaking;
  }

  /** Current phase of the gate state machine. */
  getPhase(): EchoGatePhase {
    const t = this.now();
    this.reconcileSafetyCeiling(t);
    if (this._isAiSpeaking) return "AI_SPEAKING";
    if (t < this.hangoverUntil) return "HANGOVER";
    return "LISTENING";
  }

  /** Call whenever Gemini emits an outbound audio chunk destined for Telnyx. */
  onAiAudioFrame(): void {
    const t = this.now();
    if (!this._isAiSpeaking) {
      this._isAiSpeaking = true;
      this.speakingStartedAt = t;
    }
    this.lastAiAudioAt = t;
    this.aiAudioFramesSent += 1;
  }

  /** Call when Gemini signals `turnComplete` or `interrupted`. */
  onAiTurnComplete(): void {
    const t = this.now();
    if (this._isAiSpeaking || this.lastAiAudioAt > 0) {
      this._isAiSpeaking = false;
      this.hangoverUntil = t + this.hangoverMs;
      this.aiTurnsCompleted += 1;
    }
  }

  /** Force unlock (e.g., manual operator override or explicit barge-in). */
  reset(): void {
    this._isAiSpeaking = false;
    this.speakingStartedAt = 0;
    this.hangoverUntil = 0;
  }

  /**
   * Decide whether an inbound Telnyx media frame should be forwarded to Gemini Live.
   * Returns `false` during `AI_SPEAKING` and during the `HANGOVER` tail-echo window.
   */
  shouldForwardInbound(): boolean {
    const phase = this.getPhase();
    if (phase === "LISTENING") {
      this.forwardedInboundFrames += 1;
      return true;
    }
    this.suppressedInboundFrames += 1;
    return false;
  }

  getSnapshot(): EchoGateSnapshot {
    const t = this.now();
    const phase = this.getPhase();
    const hangoverRemainingMs = phase === "HANGOVER" ? Math.max(0, this.hangoverUntil - t) : 0;
    return {
      is_ai_speaking: this._isAiSpeaking,
      phase,
      hangoverRemainingMs,
      forwardedInboundFrames: this.forwardedInboundFrames,
      suppressedInboundFrames: this.suppressedInboundFrames,
      aiAudioFramesSent: this.aiAudioFramesSent,
      aiTurnsCompleted: this.aiTurnsCompleted,
      safetyForceReleases: this.safetyForceReleases
    };
  }

  private reconcileSafetyCeiling(t = this.now()): void {
    if (this._isAiSpeaking && t - this.speakingStartedAt >= this.maxSpeakingLockMs) {
      this._isAiSpeaking = false;
      this.hangoverUntil = t + this.hangoverMs;
      this.safetyForceReleases += 1;
    }
  }
}
