/**
 * Production integration skeletons for:
 *   1. Telnyx Call Control API webhook (`call.initiated` / `call.answered` -> `streaming_start`)
 *   2. Stripe Checkout webhook (WeChat Pay / Apple Pay / Card top-ups with HMAC-SHA256 verification)
 *   3. WeChat Official Account template message dispatcher (masked call receipts & low-balance alerts)
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { maskPhoneNumber } from "../guards/privacyVault.js";

export interface TelnyxWebhookPayload {
  data?: {
    event_type?: string;
    payload?: {
      call_control_id?: string;
      call_session_id?: string;
      from?: string;
      to?: string;
      client_state?: string;
    };
  };
}

export function buildTelnyxStreamingStartCommand(
  payload: TelnyxWebhookPayload,
  publicStreamUrl: string
): {
  action: "streaming_start" | "noop";
  endpoint?: string;
  body?: Record<string, unknown>;
} {
  const eventType = payload.data?.event_type ?? "";
  const call = payload.data?.payload;
  const callControlId = call?.call_control_id;

  if ((eventType === "call.answered" || eventType === "call.initiated") && callControlId) {
    return {
      action: "streaming_start",
      endpoint: `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/streaming_start`,
      body: {
        stream_url: publicStreamUrl,
        stream_track: "inbound_track",
        stream_bidirectional_mode: "rtp",
        stream_bidirectional_codec: "PCMU",
        stream_codec: "PCMU",
        custom_parameters: {
          from: call.from ?? "",
          to: call.to ?? "",
          source_lang: "Chinese",
          target_lang: "English"
        }
      }
    };
  }

  return { action: "noop" };
}

/** Verify Stripe `Stripe-Signature: t=...,v1=...` HMAC-SHA256 header. */
export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  webhookSecret: string,
  toleranceSec = 300,
  nowSec = Math.floor(Date.now() / 1000)
): { valid: boolean; reason?: string } {
  if (!signatureHeader) {
    return { valid: false, reason: "missing_stripe_signature_header" };
  }
  const parts = new Map<string, string>();
  for (const segment of signatureHeader.split(",")) {
    const [k, v] = segment.split("=");
    if (k && v) parts.set(k.trim(), v.trim());
  }
  const timestamp = Number(parts.get("t"));
  const v1 = parts.get("v1");
  if (!Number.isFinite(timestamp) || !v1) {
    return { valid: false, reason: "malformed_stripe_signature" };
  }
  if (Math.abs(nowSec - timestamp) > toleranceSec) {
    return { valid: false, reason: "stripe_signature_timestamp_out_of_tolerance" };
  }

  const expected = createHmac("sha256", webhookSecret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex");

  const expectedBuf = Buffer.from(expected, "hex");
  const actualBuf = Buffer.from(v1, "hex");
  if (expectedBuf.length !== actualBuf.length) {
    return { valid: false, reason: "stripe_signature_mismatch" };
  }
  const match = timingSafeEqual(expectedBuf, actualBuf);
  return match ? { valid: true } : { valid: false, reason: "stripe_signature_mismatch" };
}

export interface CreditLedgerEntry {
  eventId: string;
  accountId: string;
  paymentMethod: string;
  amountCents: number;
  currency: string;
  minutesCredited: number;
  creditedAt: number;
}

export class InMemoryBillingLedger {
  private readonly processedEventIds = new Set<string>();
  private readonly entries: CreditLedgerEntry[] = [];

  processStripeCheckoutEvent(event: {
    id?: string;
    type?: string;
    data?: {
      object?: {
        id?: string;
        amount_total?: number;
        currency?: string;
        payment_method_types?: string[];
        metadata?: {
          account_id?: string;
          minutes?: string;
        };
      };
    };
  }): { status: "credited" | "duplicate" | "ignored"; entry?: CreditLedgerEntry } {
    if (event.type !== "checkout.session.completed") {
      return { status: "ignored" };
    }
    const eventId = event.id ?? event.data?.object?.id ?? `evt_${Date.now()}`;
    if (this.processedEventIds.has(eventId)) {
      return { status: "duplicate" };
    }

    const obj = event.data?.object;
    const amountCents = Number(obj?.amount_total ?? 0);
    const currency = (obj?.currency ?? "usd").toLowerCase();
    const minutesCredited = Number(obj?.metadata?.minutes ?? Math.max(1, Math.floor(amountCents / 20)));
    const accountId = obj?.metadata?.account_id ?? "acct_demo";
    const paymentMethod = obj?.payment_method_types?.[0] ?? "wechat_pay";

    const entry: CreditLedgerEntry = {
      eventId,
      accountId,
      paymentMethod,
      amountCents,
      currency,
      minutesCredited,
      creditedAt: Date.now()
    };

    this.processedEventIds.add(eventId);
    this.entries.push(entry);
    return { status: "credited", entry };
  }

  listEntries(): CreditLedgerEntry[] {
    return [...this.entries].reverse();
  }
}

/** Build official WeChat Official Account template message JSON (PII-masked). */
export function buildWeChatTemplatePayload(input: {
  openId: string;
  templateId: string;
  callerRaw?: string;
  durationSec: number;
  languagePair: string;
  closeReason: string;
  dashboardUrl?: string;
}): Record<string, unknown> {
  return {
    touser: input.openId,
    template_id: input.templateId,
    url: input.dashboardUrl ?? "https://example.com/admin",
    data: {
      first: { value: "Real-time Voice Interpretation Session Completed" },
      keyword1: { value: maskPhoneNumber(input.callerRaw) },
      keyword2: { value: input.languagePair },
      keyword3: { value: `${input.durationSec.toFixed(1)}s (${input.closeReason})` },
      remark: { value: "Zero audio stored on disk. Metadata auto-purges in 72h." }
    }
  };
}
