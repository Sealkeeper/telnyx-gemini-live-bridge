# Telnyx ↔ Google Gemini Live API Bidirectional Audio Bridge

[![CI](https://github.com/Sealkeeper/telnyx-gemini-live-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Sealkeeper/telnyx-gemini-live-bridge/actions/workflows/ci.yml)

**Live Interactive Console:** https://sealkeeper.github.io/telnyx-gemini-live-bridge/

A production-oriented, zero-ffmpeg **Node.js 22 + TypeScript** WebSocket audio bridge connecting **Telnyx Media Streams (`8 kHz G.711 μ-law`)** with the **Google Gemini Live API (`BidiGenerateContent`, `16 kHz` input / `24 kHz` output Linear16 PCM)** for real-time voice interpretation and conversational telephony AI.

---

## Key Capabilities & Production Guardrails

| Component | Implementation | File |
|---|---|---|
| **Pure G.711 μ-law ↔ PCM16 DSP** | Bit-exact ITU-T G.711 μ-law LUT codec, stateful 2× linear upsampler (`8kHz → 16kHz`), and stateful 3:1 low-pass FIR anti-aliasing downsampler (`24kHz → 8kHz`). Zero `ffmpeg` or native addons; `< 0.5 ms` per 20 ms RTP frame. | [`src/audio/codec.ts`](src/audio/codec.ts) |
| **Half-Duplex Anti-Echo Gate** | `is_ai_speaking` state machine (`LISTENING → AI_SPEAKING → HANGOVER`) with configurable `350 ms` tail-echo suppression window and `15 s` safety max-lock ceiling to prevent PSTN acoustic feedback loops. | [`src/guards/echoGate.ts`](src/guards/echoGate.ts) |
| **12-Second Watchdog** | Monitors Telnyx inbound media heartbeats, Gemini Live `setupComplete` handshake, and upstream mid-call stalls. Automatically closes both WebSockets on timeout to prevent runaway telephony/API billing. | [`src/guards/watchdog.ts`](src/guards/watchdog.ts) |
| **Zero-Disk Audio & 72h Auto-Purge** | Audio frames flow strictly through a bounded `64 KB` RAM ring buffer (`0 bytes` written to disk) zero-filled on hangup. Call telemetry masks phone numbers (`+1415****0198`) and auto-purges after `72h`. | [`src/guards/privacyVault.ts`](src/guards/privacyVault.ts) |
| **Real + Built-in Mock Gemini Live** | Direct WebSocket client for Google AI Studio (`GEMINI_API_KEY`) plus a wire-compatible local `MockGeminiLiveServer` for zero-key development and deterministic CI E2E testing. | [`src/gemini/liveClient.ts`](src/gemini/liveClient.ts) · [`src/gemini/mockLiveServer.ts`](src/gemini/mockLiveServer.ts) |
| **Full-Stack Integration Skeletons** | Telnyx Call Control webhook (`streaming_start` bidirectional PCMU RTP), Stripe Checkout webhook (HMAC-SHA256 verification + idempotent credit ledger for WeChat/Apple Pay), WeChat template alert builder, and `/api/admin/sessions`. | [`src/integrations/webhooks.ts`](src/integrations/webhooks.ts) · [`src/server.ts`](src/server.ts) |

---

## Architecture

```text
PSTN / SIP Caller
   │  8 kHz G.711 μ-law (160 B / 20 ms RTP frames, Base64 JSON)
   ▼
Telnyx Media Streams  ◄──── WS /ws/telnyx ────►  TelnyxGeminiBridge (Node.js 22 / TS)
                                                   ├── Pure G.711 Codec & Stateful Resampler
                                                   ├── is_ai_speaking Anti-Echo Gate + 350 ms Hangover
                                                   ├── 12 s Silence / Upstream Stall Watchdog
                                                   └── 64 KB RAM-Only Ring Buffer (Zero Disk, Wiped on Stop)
                                                           │  16 kHz PCM16 LE ↑ / 24 kHz PCM16 LE ↓
                                                           ▼
                                                 Google Gemini Live API (BidiGenerateContent WS)
```

---

## Quick Start

### 1. Run Full Unit + E2E Test Suite (Zero API Key Required)

```bash
npm install
npm test
```

The test suite verifies:
- ITU-T G.711 μ-law quantization accuracy (`SNR > 34 dB`), sign symmetry, chunk-boundary resampler continuity, and `< 5 ms` bidirectional 20 ms frame transcode budget;
- `EchoGate` (`is_ai_speaking` lock, `350 ms` hangover window, safety ceiling release);
- `CallWatchdog` (`12 s` media silence, setup timeout, and Gemini upstream stall circuit-breakers);
- `InMemoryAudioRingBuffer` RAM zero-fill wipe and `72h` PII-masked metadata auto-purge;
- Full end-to-end WebSocket loopback (`Telnyx WS ↔ Bridge ↔ MockGeminiLiveServer`) and HTTP webhook verification.

### 2. Run Locally (Interactive Console + Live Mock Bridge)

```bash
npm run dev
# Open http://127.0.0.1:8080/
```

### 3. Connect Real Google Gemini Live API

```bash
cp .env.example .env
# Set MOCK_GEMINI=false and GEMINI_API_KEY=your_api_key
npm start
```

### 4. Docker One-Command Launch

```bash
docker compose up --build
```

---

## Endpoints

| Method / Proto | Path | Description |
|---|---|---|
| `GET` | `/` | Single-page interactive DSP & guardrail telemetry console |
| `GET` | `/health` | Service status, active calls, guardrail thresholds |
| `WS` | `/ws/telnyx` | Bidirectional Telnyx Media Streams WebSocket endpoint |
| `WS` | `/ws/telemetry` | Sanitized live telemetry event stream |
| `GET` | `/api/admin/sessions` | Active calls + PII-masked history (auto-purged after 72h) + credits |
| `POST` | `/api/webhooks/telnyx` | Telnyx Call Control webhook returning `streaming_start` PCMU RTP command |
| `POST` | `/api/webhooks/stripe` | Stripe Checkout webhook with `Stripe-Signature` HMAC-SHA256 verification |
| `POST` | `/api/notifications/wechat` | WeChat Official Account masked template notification preview/dispatcher |

---

## License

MIT
