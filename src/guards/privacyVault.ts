/**
 * Privacy-by-design primitives:
 *   1. InMemoryAudioRingBuffer: strictly RAM-only bounded circular buffer for
 *      in-flight audio diagnostics with zero disk persistence and explicit
 *      zero-fill wipe on hangup.
 *   2. maskPhoneNumber: deterministic E.164 / local phone PII masking.
 *   3. SessionMetadataStore: stores ONLY masked call metadata with automatic
 *      72-hour TTL expiration and purging.
 */

export const DEFAULT_RETENTION_MS = 72 * 60 * 60 * 1000; // 72 hours

/** Fixed-capacity zero-disk circular buffer kept exclusively in RAM. */
export class InMemoryAudioRingBuffer {
  private readonly buffer: Uint8Array;
  private writePos = 0;
  private totalWrittenBytes = 0;
  private wiped = false;

  constructor(readonly capacityBytes = 65_536) {
    if (capacityBytes <= 0) {
      throw new RangeError("Ring buffer capacityBytes must be positive");
    }
    this.buffer = new Uint8Array(capacityBytes);
  }

  write(chunk: Uint8Array): void {
    this.wiped = false;
    for (let i = 0; i < chunk.length; i++) {
      this.buffer[this.writePos] = chunk[i]!;
      this.writePos = (this.writePos + 1) % this.capacityBytes;
    }
    this.totalWrittenBytes += chunk.length;
  }

  /** Current valid occupancy in RAM (never exceeds capacityBytes). */
  get bufferedBytes(): number {
    return Math.min(this.totalWrittenBytes, this.capacityBytes);
  }

  get lifetimeBytesProcessed(): number {
    return this.totalWrittenBytes;
  }

  get isWiped(): boolean {
    return this.wiped;
  }

  /** Inspect raw RAM bytes (primarily for verifying zero-fill wipe in tests). */
  snapshotRaw(): Uint8Array {
    return Uint8Array.from(this.buffer);
  }

  /** Overwrite all RAM slots with 0x00 immediately on call termination. */
  wipe(): void {
    this.buffer.fill(0);
    this.writePos = 0;
    this.wiped = true;
  }
}

/**
 * Mask a phone number while preserving country/prefix + last 4 digits for
 * operational troubleshooting without storing raw PII.
 *
 * Examples:
 *   +14155550198   -> +1415****0198
 *   +8613800138000 -> +86138****8000
 *   13800138000    -> 138****8000
 *   unknown / ""   -> ****
 */
export function maskPhoneNumber(raw?: string | null): string {
  if (!raw) return "****";
  const cleaned = raw.trim().replace(/[\s\-()]/g, "");
  if (cleaned.length <= 4) return "****";

  const hasPlus = cleaned.startsWith("+");
  const digits = hasPlus ? cleaned.slice(1) : cleaned;
  if (digits.length <= 6) {
    return `${hasPlus ? "+" : ""}****${digits.slice(-2)}`;
  }
  const keepPrefix = hasPlus ? Math.min(5, Math.max(3, digits.length - 7)) : 3;
  const prefix = digits.slice(0, keepPrefix);
  const suffix = digits.slice(-4);
  return `${hasPlus ? "+" : ""}${prefix}****${suffix}`;
}

export interface SanitizedCallRecord {
  sessionId: string;
  streamId: string;
  maskedCaller: string;
  maskedCallee: string;
  sourceLang: string;
  targetLang: string;
  startedAt: number;
  endedAt: number;
  durationSec: number;
  closeReason: string;
  framesIn: number;
  framesOut: number;
  framesSuppressed: number;
  bytesStreamedRamOnly: number;
  diskBytesWritten: 0;
  expiresAt: number;
}

export interface SessionStoreOptions {
  retentionMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
}

export class SessionMetadataStore {
  private readonly retentionMs: number;
  private readonly now: () => number;
  private readonly records = new Map<string, SanitizedCallRecord>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private totalPurgedCount = 0;

  constructor(options: SessionStoreOptions = {}) {
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.now = options.now ?? (() => Date.now());
    const sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
    if (sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => this.purgeExpired(), sweepIntervalMs);
      this.sweepTimer.unref?.();
    }
  }

  record(input: {
    sessionId: string;
    streamId: string;
    callerRaw?: string | null;
    calleeRaw?: string | null;
    sourceLang: string;
    targetLang: string;
    startedAt: number;
    endedAt?: number;
    closeReason: string;
    framesIn: number;
    framesOut: number;
    framesSuppressed: number;
    bytesStreamedRamOnly: number;
  }): SanitizedCallRecord {
    const endedAt = input.endedAt ?? this.now();
    const durationSec = Math.max(0, Number(((endedAt - input.startedAt) / 1000).toFixed(2)));
    const sanitized: SanitizedCallRecord = {
      sessionId: input.sessionId,
      streamId: input.streamId,
      maskedCaller: maskPhoneNumber(input.callerRaw),
      maskedCallee: maskPhoneNumber(input.calleeRaw),
      sourceLang: input.sourceLang,
      targetLang: input.targetLang,
      startedAt: input.startedAt,
      endedAt,
      durationSec,
      closeReason: input.closeReason,
      framesIn: input.framesIn,
      framesOut: input.framesOut,
      framesSuppressed: input.framesSuppressed,
      bytesStreamedRamOnly: input.bytesStreamedRamOnly,
      diskBytesWritten: 0,
      expiresAt: endedAt + this.retentionMs
    };
    this.records.set(sanitized.sessionId, sanitized);
    this.purgeExpired();
    return sanitized;
  }

  /** Deterministically purge all records whose `expiresAt <= currentTime`. */
  purgeExpired(currentTime = this.now()): number {
    let purged = 0;
    for (const [id, rec] of this.records.entries()) {
      if (rec.expiresAt <= currentTime) {
        this.records.delete(id);
        purged += 1;
      }
    }
    this.totalPurgedCount += purged;
    return purged;
  }

  list(currentTime = this.now()): SanitizedCallRecord[] {
    this.purgeExpired(currentTime);
    return Array.from(this.records.values()).sort((a, b) => b.endedAt - a.endedAt);
  }

  get(sessionId: string, currentTime = this.now()): SanitizedCallRecord | undefined {
    this.purgeExpired(currentTime);
    return this.records.get(sessionId);
  }

  getStats(currentTime = this.now()): {
    activeStoredRecords: number;
    totalPurgedRecords: number;
    retentionHours: number;
  } {
    this.purgeExpired(currentTime);
    return {
      activeStoredRecords: this.records.size,
      totalPurgedRecords: this.totalPurgedCount,
      retentionHours: Number((this.retentionMs / (60 * 60 * 1000)).toFixed(2))
    };
  }

  close(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
}
