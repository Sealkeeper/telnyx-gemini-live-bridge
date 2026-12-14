/**
 * Pure TypeScript ITU-T G.711 u-law (8 kHz) <-> Linear16 PCM (16 kHz / 24 kHz)
 * real-time audio codec and stateful resampler.
 *
 * Zero external binary dependencies (no ffmpeg / sox / native addons).
 * Designed for 20 ms telephony RTP frames:
 *   - Inbound  (Telnyx -> Gemini): 160 B u-law @ 8 kHz  -> 640 B PCM16 LE @ 16 kHz
 *   - Outbound (Gemini -> Telnyx): 960 B PCM16 LE @ 24 kHz -> 160 B u-law @ 8 kHz
 */

const ULAW_BIAS = 0x84; // 132
const ULAW_CLIP = 32635;

/** Precomputed 256-entry ITU-T G.711 u-law -> Linear16 PCM lookup table. */
export const ULAW_DECODE_TABLE: Int16Array = (() => {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    const u = (~i) & 0xff;
    const sign = u & 0x80;
    const exp = (u >> 4) & 0x07;
    const mantissa = u & 0x0f;
    let sample = ((mantissa << 3) + ULAW_BIAS) << exp;
    sample -= ULAW_BIAS;
    table[i] = sign ? -sample : sample;
  }
  return table;
})();

/** Encode a single 16-bit signed linear PCM sample into ITU-T G.711 u-law byte. */
export function linearToUlaw(sample: number): number {
  let clamped = sample | 0;
  let sign = 0;
  if (clamped < 0) {
    sign = 0x80;
    clamped = -clamped;
  }
  if (clamped > ULAW_CLIP) {
    clamped = ULAW_CLIP;
  }
  clamped += ULAW_BIAS;

  let exp = 0;
  if (clamped >= 0x4000) exp = 7;
  else if (clamped >= 0x2000) exp = 6;
  else if (clamped >= 0x1000) exp = 5;
  else if (clamped >= 0x0800) exp = 4;
  else if (clamped >= 0x0400) exp = 3;
  else if (clamped >= 0x0200) exp = 2;
  else if (clamped >= 0x0100) exp = 1;

  const mantissa = (clamped >> (exp + 3)) & 0x0f;
  return (~(sign | (exp << 4) | mantissa)) & 0xff;
}

/** Decode a single ITU-T G.711 u-law byte into 16-bit signed linear PCM. */
export function ulawToLinear(ulawByte: number): number {
  return ULAW_DECODE_TABLE[ulawByte & 0xff] ?? 0;
}

/** Decode a u-law byte array to Int16Array PCM samples (same sample rate). */
export function decodeUlawBuffer(ulaw: Uint8Array): Int16Array {
  const out = new Int16Array(ulaw.length);
  for (let i = 0; i < ulaw.length; i++) {
    out[i] = ULAW_DECODE_TABLE[ulaw[i]!]!;
  }
  return out;
}

/** Encode an Int16Array PCM buffer into ITU-T G.711 u-law bytes. */
export function encodeUlawBuffer(pcm: Int16Array): Uint8Array {
  const out = new Uint8Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    out[i] = linearToUlaw(pcm[i]!);
  }
  return out;
}

export interface UpsamplerState {
  hasPrev: boolean;
  prevSample: number;
}

export function createUpsamplerState(): UpsamplerState {
  return { hasPrev: false, prevSample: 0 };
}

/**
 * Stateful 2x linear upsampler (8 kHz -> 16 kHz) maintaining phase continuity
 * across consecutive telephony chunks.
 */
export function upsample8kTo16k(
  pcm8k: Int16Array,
  state: UpsamplerState = createUpsamplerState()
): Int16Array {
  const n = pcm8k.length;
  const out = new Int16Array(n * 2);
  if (n === 0) return out;

  let prev = state.hasPrev ? state.prevSample : pcm8k[0]!;
  for (let i = 0; i < n; i++) {
    const curr = pcm8k[i]!;
    out[i * 2] = Math.round((prev + curr) * 0.5);
    out[i * 2 + 1] = curr;
    prev = curr;
  }
  state.hasPrev = true;
  state.prevSample = prev;
  return out;
}

export interface DownsamplerState {
  carry: number[];
}

export function createDownsamplerState(): DownsamplerState {
  return { carry: [] };
}

/**
 * Stateful 3:1 anti-aliasing downsampler (24 kHz -> 8 kHz) using a 3-tap
 * symmetric low-pass FIR kernel [0.25, 0.5, 0.25]. Carries up to 2 residual
 * samples across arbitrary chunk boundaries so phase never drifts.
 */
export function downsample24kTo8k(
  pcm24k: Int16Array,
  state: DownsamplerState = createDownsamplerState()
): Int16Array {
  const totalLen = state.carry.length + pcm24k.length;
  const outLen = Math.floor(totalLen / 3);
  const out = new Int16Array(outLen);

  const getSample = (idx: number): number => {
    if (idx < state.carry.length) {
      return state.carry[idx]!;
    }
    return pcm24k[idx - state.carry.length]!;
  };

  for (let o = 0; o < outLen; o++) {
    const base = o * 3;
    const s0 = getSample(base);
    const s1 = getSample(base + 1);
    const s2 = getSample(base + 2);
    const filtered = Math.round(0.25 * s0 + 0.5 * s1 + 0.25 * s2);
    out[o] = filtered > 32767 ? 32767 : filtered < -32768 ? -32768 : filtered;
  }

  const consumed = outLen * 3;
  const nextCarry: number[] = [];
  for (let idx = consumed; idx < totalLen; idx++) {
    nextCarry.push(getSample(idx));
  }
  state.carry = nextCarry;
  return out;
}

/** Convert Int16Array to little-endian Node Buffer without assuming host endianness. */
export function int16ToLeBuffer(samples: Int16Array): Buffer {
  const buf = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i]!, i * 2);
  }
  return buf;
}

/** Parse little-endian PCM16 Node Buffer into Int16Array (truncates trailing odd byte if any). */
export function leBufferToInt16(buf: Uint8Array): Int16Array {
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const sampleCount = Math.floor(view.byteLength / 2);
  const out = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.readInt16LE(i * 2);
  }
  return out;
}

/** Full inbound pipeline: Telnyx 8 kHz u-law -> Gemini Live 16 kHz PCM16 LE Buffer. */
export function telnyxUlaw8kToGeminiPcm16k(
  ulawBytes: Uint8Array,
  state: UpsamplerState = createUpsamplerState()
): Buffer {
  const pcm8k = decodeUlawBuffer(ulawBytes);
  const pcm16k = upsample8kTo16k(pcm8k, state);
  return int16ToLeBuffer(pcm16k);
}

/** Full outbound pipeline: Gemini Live 24 kHz PCM16 LE Buffer -> Telnyx 8 kHz u-law bytes. */
export function geminiPcm24kToTelnyxUlaw8k(
  pcm24kBuf: Uint8Array,
  state: DownsamplerState = createDownsamplerState()
): Uint8Array {
  const pcm24k = leBufferToInt16(pcm24kBuf);
  const pcm8k = downsample24kTo8k(pcm24k, state);
  return encodeUlawBuffer(pcm8k);
}

/** Compute RMS energy in dBFS (0 dBFS = full-scale 32768; -96 dBFS floor for silence). */
export function computeRmsDbfs(pcm: Int16Array): number {
  if (pcm.length === 0) return -96;
  let sumSq = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i]! / 32768;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / pcm.length);
  if (rms <= 1e-5) return -96;
  return Math.max(-96, 20 * Math.log10(rms));
}

/** Generate a clean PCM16 sine wave (useful for diagnostics, mock server, and unit tests). */
export function synthesizeSinePcm16(
  freqHz: number,
  sampleRate: number,
  durationMs: number,
  amplitude = 0.45,
  phaseOffsetRad = 0
): Int16Array {
  const totalSamples = Math.round((sampleRate * durationMs) / 1000);
  const out = new Int16Array(totalSamples);
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  const peak = Math.min(1, Math.max(0, amplitude)) * 32767;
  for (let i = 0; i < totalSamples; i++) {
    out[i] = Math.round(Math.sin(omega * i + phaseOffsetRad) * peak);
  }
  return out;
}
