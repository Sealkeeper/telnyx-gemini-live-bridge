import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  computeRmsDbfs,
  createDownsamplerState,
  createUpsamplerState,
  decodeUlawBuffer,
  downsample24kTo8k,
  encodeUlawBuffer,
  geminiPcm24kToTelnyxUlaw8k,
  int16ToLeBuffer,
  leBufferToInt16,
  linearToUlaw,
  synthesizeSinePcm16,
  telnyxUlaw8kToGeminiPcm16k,
  ulawToLinear,
  upsample8kTo16k
} from "../src/audio/codec.js";

test("G.711 u-law exact zero, sign symmetry, and full-range quantization accuracy", () => {
  assert.equal(linearToUlaw(0), 0xff);
  assert.equal(ulawToLinear(0xff), 0);

  // Full dynamic range symmetry & bounded logarithmic error
  for (let sample = -32000; sample <= 32000; sample += 337) {
    const posCode = linearToUlaw(Math.abs(sample));
    const negCode = linearToUlaw(-Math.abs(sample));
    const posDec = ulawToLinear(posCode);
    const negDec = ulawToLinear(negCode);
    if (sample !== 0) {
      assert.equal(negDec, -posDec, `Symmetry failed at sample=${sample}`);
    }
    const maxAllowedErr = Math.max(24, Math.abs(sample) * 0.045);
    assert.ok(
      Math.abs(posDec - Math.abs(sample)) <= maxAllowedErr,
      `Error too large at ${sample}: decoded=${posDec}`
    );
  }

  // ITU-T standard 1004 Hz voice-band test tone (incommensurate with 8 kHz Fs);
  // ITU-T G.712 requires >= 33 dB; 15-segment G.711 u-law achieves ~36.5-38 dB.
  const sine = synthesizeSinePcm16(1004, 8000, 100, 0.5);
  const roundTrip = decodeUlawBuffer(encodeUlawBuffer(sine));
  let signalPower = 0;
  let noisePower = 0;
  for (let i = 0; i < sine.length; i++) {
    signalPower += sine[i]! * sine[i]!;
    const err = sine[i]! - roundTrip[i]!;
    noisePower += err * err;
  }
  const snrDb = 10 * Math.log10(signalPower / Math.max(1, noisePower));
  assert.ok(snrDb > 36, `Expected ITU-T G.711 SNR > 36 dB, got ${snrDb.toFixed(2)} dB`);
});

test("Stateful 8kHz -> 16kHz upsampler preserves bit-exact continuity across chunks", () => {
  const full8k = synthesizeSinePcm16(440, 8000, 80, 0.6); // 640 samples
  const oneShot = upsample8kTo16k(full8k);

  const state = createUpsamplerState();
  const chunks: Int16Array[] = [];
  for (let offset = 0; offset < full8k.length; offset += 160) {
    chunks.push(upsample8kTo16k(full8k.subarray(offset, offset + 160), state));
  }
  const stitched = new Int16Array(oneShot.length);
  let cursor = 0;
  for (const c of chunks) {
    stitched.set(c, cursor);
    cursor += c.length;
  }

  assert.deepEqual(stitched, oneShot);
});

test("Stateful 24kHz -> 8kHz downsampler handles non-multiple-of-3 chunks bit-exactly", () => {
  const full24k = synthesizeSinePcm16(660, 24000, 20, 0.5); // 480 samples
  const oneShot = downsample24kTo8k(full24k);

  // Split into awkward chunk sizes (100, 250, 130) — none divisible by 3
  const state = createDownsamplerState();
  const c1 = downsample24kTo8k(full24k.subarray(0, 100), state);
  const c2 = downsample24kTo8k(full24k.subarray(100, 350), state);
  const c3 = downsample24kTo8k(full24k.subarray(350, 480), state);

  assert.equal(state.carry.length, 0);
  const stitched = new Int16Array(c1.length + c2.length + c3.length);
  stitched.set(c1, 0);
  stitched.set(c2, c1.length);
  stitched.set(c3, c1.length + c2.length);

  assert.deepEqual(stitched, oneShot);
  assert.equal(stitched.length, 160);
});

test("Full inbound & outbound 20ms frame transcode dimensions and < 5ms latency budget", () => {
  const sine8k = synthesizeSinePcm16(500, 8000, 20, 0.5); // 160 samples
  const ulawIn = encodeUlawBuffer(sine8k);
  assert.equal(ulawIn.byteLength, 160);

  const sine24k = synthesizeSinePcm16(660, 24000, 20, 0.5); // 480 samples
  const pcm24kBuf = int16ToLeBuffer(sine24k);
  assert.equal(pcm24kBuf.byteLength, 960);

  const upState = createUpsamplerState();
  const downState = createDownsamplerState();

  // Warm up JIT
  for (let i = 0; i < 20; i++) {
    telnyxUlaw8kToGeminiPcm16k(ulawIn, upState);
    geminiPcm24kToTelnyxUlaw8k(pcm24kBuf, downState);
  }

  const iterations = 200;
  const start = performance.now();
  let lastInOut: Buffer = Buffer.alloc(0);
  let lastOutUlaw: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < iterations; i++) {
    lastInOut = telnyxUlaw8kToGeminiPcm16k(ulawIn, upState);
    lastOutUlaw = geminiPcm24kToTelnyxUlaw8k(pcm24kBuf, downState);
  }
  const avgBidirectionalMs = (performance.now() - start) / iterations;

  assert.equal(lastInOut.byteLength, 640, "20ms 16kHz PCM16 must be 640 bytes");
  assert.equal(lastOutUlaw.byteLength, 160, "20ms 8kHz u-law must be 160 bytes");

  const inRms = computeRmsDbfs(leBufferToInt16(lastInOut));
  const outRms = computeRmsDbfs(decodeUlawBuffer(lastOutUlaw));
  assert.ok(inRms > -15 && inRms < -4, `Unexpected inbound RMS: ${inRms} dBFS`);
  assert.ok(outRms > -15 && outRms < -4, `Unexpected outbound RMS: ${outRms} dBFS`);
  assert.ok(
    avgBidirectionalMs < 5,
    `Bidirectional 20ms frame transcode exceeded 5ms budget: ${avgBidirectionalMs.toFixed(3)}ms`
  );
});
