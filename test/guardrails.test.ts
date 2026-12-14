import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EchoGate } from "../src/guards/echoGate.js";
import { CallWatchdog } from "../src/guards/watchdog.js";
import {
  DEFAULT_RETENTION_MS,
  InMemoryAudioRingBuffer,
  SessionMetadataStore,
  maskPhoneNumber
} from "../src/guards/privacyVault.js";
import {
  InMemoryBillingLedger,
  buildTelnyxStreamingStartCommand,
  buildWeChatTemplatePayload,
  verifyStripeSignature
} from "../src/integrations/webhooks.js";

test("EchoGate enforces is_ai_speaking lock, hangover tail-echo window, and safety max-lock release", () => {
  let clock = 1_000;
  const gate = new EchoGate({
    hangoverMs: 350,
    maxSpeakingLockMs: 10_000,
    now: () => clock
  });

  // Listening initially
  assert.equal(gate.is_ai_speaking, false);
  assert.equal(gate.getPhase(), "LISTENING");
  assert.equal(gate.shouldForwardInbound(), true);

  // AI starts speaking -> inbound frames suppressed
  gate.onAiAudioFrame();
  assert.equal(gate.is_ai_speaking, true);
  assert.equal(gate.getPhase(), "AI_SPEAKING");
  assert.equal(gate.shouldForwardInbound(), false);
  assert.equal(gate.shouldForwardInbound(), false);

  // AI finishes turn -> enters 350ms HANGOVER
  clock += 500;
  gate.onAiTurnComplete();
  assert.equal(gate.is_ai_speaking, false);
  assert.equal(gate.getPhase(), "HANGOVER");
  assert.equal(gate.shouldForwardInbound(), false);

  clock += 349;
  assert.equal(gate.getPhase(), "HANGOVER");
  assert.equal(gate.shouldForwardInbound(), false);

  // At exact +350ms hangover expires -> LISTENING resumes
  clock += 1;
  assert.equal(gate.getPhase(), "LISTENING");
  assert.equal(gate.shouldForwardInbound(), true);

  // Safety max-lock ceiling prevents permanent wedge if turnComplete is lost
  gate.onAiAudioFrame();
  assert.equal(gate.is_ai_speaking, true);
  clock += 10_000;
  assert.equal(gate.is_ai_speaking, false);
  assert.equal(gate.getPhase(), "HANGOVER");
  assert.equal(gate.getSnapshot().safetyForceReleases, 1);

  clock += 350;
  assert.equal(gate.getPhase(), "LISTENING");
  assert.equal(gate.shouldForwardInbound(), true);
});

test("CallWatchdog enforces 12s silence, setup timeout, and upstream stall circuit-breakers", () => {
  // 1. Media silence timeout
  let clock = 10_000;
  const trips: Array<{ reason: string; idleMs: number }> = [];
  const wd = new CallWatchdog({
    timeoutMs: 12_000,
    now: () => clock,
    onTimeout: (reason, idleMs) => trips.push({ reason, idleMs })
  });
  wd.start();
  wd.markGeminiSetupComplete();

  clock += 8_000;
  assert.equal(wd.evaluate(), false);
  wd.touchTelnyxMedia(); // Heartbeat resets timer

  clock += 11_999;
  assert.equal(wd.evaluate(), false);
  assert.equal(trips.length, 0);

  clock += 1;
  assert.equal(wd.evaluate(), true);
  assert.equal(trips.length, 1);
  assert.equal(trips[0]?.reason, "telnyx_media_timeout");

  // Idempotent: re-evaluating must not fire callback twice
  clock += 5_000;
  wd.evaluate();
  assert.equal(trips.length, 1);
  wd.stop();

  // 2. Gemini setup timeout
  let setupClock = 0;
  let setupTripReason = "";
  const setupWd = new CallWatchdog({
    timeoutMs: 12_000,
    now: () => setupClock,
    onTimeout: (reason) => {
      setupTripReason = reason;
    }
  });
  setupWd.start();
  setupClock = 12_000;
  assert.equal(setupWd.evaluate(), true);
  assert.equal(setupTripReason, "gemini_setup_timeout");
  setupWd.stop();

  // 3. Gemini upstream stall while Telnyx still sends frames
  let stallClock = 0;
  let stallReason = "";
  const stallWd = new CallWatchdog({
    timeoutMs: 12_000,
    now: () => stallClock,
    onTimeout: (reason) => {
      stallReason = reason;
    }
  });
  stallWd.start();
  stallWd.markGeminiSetupComplete();
  stallWd.markGeminiAwaitingResponse();
  stallClock = 6_000;
  stallWd.touchTelnyxMedia();
  assert.equal(stallWd.evaluate(), false);
  stallClock = 12_000;
  stallWd.touchTelnyxMedia();
  assert.equal(stallWd.evaluate(), true);
  assert.equal(stallReason, "gemini_upstream_stall");
  stallWd.stop();
});

test("InMemoryAudioRingBuffer caps RAM usage and zero-fills all bytes on wipe()", () => {
  const rb = new InMemoryAudioRingBuffer(256);
  const chunk = new Uint8Array(160).fill(0x5a);
  for (let i = 0; i < 6; i++) {
    rb.write(chunk);
  }
  assert.equal(rb.bufferedBytes, 256);
  assert.equal(rb.lifetimeBytesProcessed, 960);
  assert.equal(rb.isWiped, false);

  rb.wipe();
  assert.equal(rb.isWiped, true);
  const afterWipe = rb.snapshotRaw();
  assert.ok(afterWipe.every((b) => b === 0), "RAM ring buffer must be zero-filled after wipe");
});

test("Phone masking and 72-hour auto-purge metadata store", () => {
  assert.equal(maskPhoneNumber("+14155550198"), "+1415****0198");
  assert.equal(maskPhoneNumber("+8613800138000"), "+86138****8000");
  assert.equal(maskPhoneNumber("13800138000"), "138****8000");
  assert.equal(maskPhoneNumber(""), "****");

  let clock = 1_700_000_000_000;
  const store = new SessionMetadataStore({
    retentionMs: DEFAULT_RETENTION_MS,
    sweepIntervalMs: 0,
    now: () => clock
  });

  const rec = store.record({
    sessionId: "sess-1",
    streamId: "stream-1",
    callerRaw: "+14155550198",
    calleeRaw: "+8613800138000",
    sourceLang: "Chinese",
    targetLang: "English",
    startedAt: clock - 45_000,
    endedAt: clock,
    closeReason: "telnyx_stop_event",
    framesIn: 120,
    framesOut: 95,
    framesSuppressed: 18,
    bytesStreamedRamOnly: 34_400
  });

  assert.equal(rec.maskedCaller, "+1415****0198");
  assert.equal(rec.maskedCallee, "+86138****8000");
  assert.equal(rec.diskBytesWritten, 0);
  assert.equal(JSON.stringify(rec).includes("5550198"), false);

  // Just before 72h -> still retained
  clock += DEFAULT_RETENTION_MS - 1_000;
  assert.equal(store.list().length, 1);

  // At exact 72h -> deterministically purged
  clock += 1_000;
  assert.equal(store.list().length, 0);
  assert.equal(store.getStats().totalPurgedRecords, 1);
  store.close();
});

test("Webhook helpers: Telnyx streaming_start, Stripe HMAC verification & idempotency, WeChat masking", () => {
  const cmd = buildTelnyxStreamingStartCommand(
    {
      data: {
        event_type: "call.answered",
        payload: {
          call_control_id: "v2:call_ctrl_001",
          from: "+14155550198",
          to: "+8613800138000"
        }
      }
    },
    "wss://bridge.example.com/ws/telnyx"
  );
  assert.equal(cmd.action, "streaming_start");
  assert.equal(cmd.body?.stream_bidirectional_mode, "rtp");
  assert.equal(cmd.body?.stream_codec, "PCMU");

  const secret = "whsec_test_secret_123";
  const rawBody = JSON.stringify({
    id: "evt_001",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_001",
        amount_total: 1000,
        currency: "usd",
        payment_method_types: ["wechat_pay"],
        metadata: { account_id: "acct_42", minutes: "60" }
      }
    }
  });
  const ts = 1_750_000_000;
  const sigHex = createHmac("sha256", secret).update(`${ts}.${rawBody}`, "utf8").digest("hex");
  const header = `t=${ts},v1=${sigHex}`;

  assert.equal(verifyStripeSignature(rawBody, header, secret, 300, ts + 30).valid, true);
  assert.equal(verifyStripeSignature(rawBody, header, secret, 300, ts + 400).valid, false);
  assert.equal(verifyStripeSignature(rawBody + " ", header, secret, 300, ts + 10).valid, false);

  const ledger = new InMemoryBillingLedger();
  const first = ledger.processStripeCheckoutEvent(JSON.parse(rawBody));
  const second = ledger.processStripeCheckoutEvent(JSON.parse(rawBody));
  assert.equal(first.status, "credited");
  assert.equal(first.entry?.minutesCredited, 60);
  assert.equal(second.status, "duplicate");

  const wxPayload = buildWeChatTemplatePayload({
    openId: "oOpenIdTest",
    templateId: "tmpl_123",
    callerRaw: "+8613800138000",
    durationSec: 63.4,
    languagePair: "ZH <-> EN",
    closeReason: "telnyx_stop_event"
  });
  assert.equal(JSON.stringify(wxPayload).includes("13800138000"), false);
  assert.equal(JSON.stringify(wxPayload).includes("+86138****8000"), true);
});
