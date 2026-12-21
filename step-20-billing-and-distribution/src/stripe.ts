import { z } from "zod";
import type { PlanId } from "./billing-constants.js";

export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;
const STRIPE_API_BASE = "https://api.stripe.com/v1";

const utf8Encoder = new TextEncoder();

export type StripeFetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

function hexFromBytes(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/** Constant-time equality comparison for lowercase hex digests. */
function constantTimeEqualHex(a: string, b: string): boolean {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left.length !== right.length || left.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    utf8Encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, utf8Encoder.encode(payload));
  return hexFromBytes(new Uint8Array(sig));
}

export type StripeSignatureVerifyResult =
  | { readonly ok: true; readonly timestamp: number }
  | {
      readonly ok: false;
      readonly reasonCode:
        | "missing_webhook_secret"
        | "missing_signature"
        | "malformed_signature"
        | "timestamp_out_of_tolerance"
        | "invalid_signature";
      readonly message: string;
    };

/**
 * Verify Stripe's `Stripe-Signature` header against the exact raw request body
 * using Web Crypto HMAC-SHA256, constant-time comparison, and a 300s replay window.
 */
export async function verifyStripeWebhookSignature(input: {
  readonly rawBody: string;
  readonly signatureHeader: string | null | undefined;
  readonly webhookSecret: string | null | undefined;
  readonly toleranceSeconds?: number;
  readonly nowSeconds?: number;
}): Promise<StripeSignatureVerifyResult> {
  const secret = input.webhookSecret?.trim() ?? "";
  if (!secret) {
    return {
      ok: false,
      reasonCode: "missing_webhook_secret",
      message: "Stripe webhook secret is not configured on this Worker.",
    };
  }

  const header = input.signatureHeader?.trim() ?? "";
  if (!header) {
    return {
      ok: false,
      reasonCode: "missing_signature",
      message: "Missing Stripe-Signature header.",
    };
  }

  let timestamp: number | null = null;
  const v1Signatures: string[] = [];

  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === "t" && /^\d+$/.test(val)) {
      timestamp = Number(val);
    } else if (key === "v1" && /^[a-fA-F0-9]{64}$/.test(val)) {
      v1Signatures.push(val);
    }
  }

  if (timestamp === null || v1Signatures.length === 0) {
    return {
      ok: false,
      reasonCode: "malformed_signature",
      message: "Malformed Stripe-Signature header (expected numeric t and 64-hex v1).",
    };
  }

  const tolerance = input.toleranceSeconds ?? STRIPE_WEBHOOK_TOLERANCE_SECONDS;
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return {
      ok: false,
      reasonCode: "timestamp_out_of_tolerance",
      message: `Stripe-Signature timestamp is outside the ${tolerance}-second tolerance window.`,
    };
  }

  const expectedHex = await computeHmacSha256Hex(secret, `${timestamp}.${input.rawBody}`);
  const matched = v1Signatures.some((candidate) => constantTimeEqualHex(candidate, expectedHex));
  if (!matched) {
    return {
      ok: false,
      reasonCode: "invalid_signature",
      message: "Stripe webhook signature verification failed.",
    };
  }

  return { ok: true, timestamp };
}

/** Generate a valid `Stripe-Signature` header (used exclusively by automated billing tests). */
export async function signStripeWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  timestampSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const sigHex = await computeHmacSha256Hex(webhookSecret, `${timestampSeconds}.${rawBody}`);
  return `t=${timestampSeconds},v1=${sigHex}`;
}

export const StripeWebhookEventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(120),
  created: z.number().int().nonnegative(),
  livemode: z.boolean().optional(),
  data: z.object({
    object: z.record(z.string(), z.unknown()),
  }),
});

export type ParsedStripeWebhookEvent = z.infer<typeof StripeWebhookEventSchema>;

export function assertStripeTestModeKey(secretKey: string | undefined): string {
  const trimmed = secretKey?.trim() ?? "";
  if (!trimmed) {
    throw new Error(
      "STRIPE_SECRET_KEY is not configured. Add a Stripe test-mode key (sk_test_...) as a Worker secret.",
    );
  }
  if (/^(sk|rk)_live_/i.test(trimmed)) {
    throw new Error(
      "Refusing live Stripe key in bootcamp Step 20. Use Stripe test mode only (sk_test_...).",
    );
  }
  if (!/^(sk|rk)_test_/i.test(trimmed)) {
    throw new Error("Invalid STRIPE_SECRET_KEY format: expected a Stripe test-mode key (sk_test_...).");
  }
  return trimmed;
}

export interface CreateCheckoutSessionInput {
  readonly secretKey: string | undefined;
  readonly priceId: string | undefined;
  readonly orgId: string;
  readonly planId: Exclude<PlanId, "free">;
  readonly userId: string;
  readonly userEmail?: string | null;
  readonly successUrl: string;
  readonly cancelUrl: string;
  readonly existingCustomerId?: string | null;
  readonly fetcher?: StripeFetchLike;
}

export interface CreatedCheckoutSession {
  readonly sessionId: string;
  readonly checkoutUrl: string;
  readonly expiresAt: string | null;
}

/**
 * Create a Stripe-hosted subscription Checkout session strictly server-side.
 * Card details never enter the MCP chat, tools, or widgets.
 */
export async function createStripeCheckoutSession(
  input: CreateCheckoutSessionInput,
): Promise<CreatedCheckoutSession> {
  const secretKey = assertStripeTestModeKey(input.secretKey);
  const priceId = input.priceId?.trim() ?? "";
  if (!priceId) {
    throw new Error(
      `Stripe Price ID for plan "${input.planId}" is not configured (set STRIPE_PRICE_${input.planId.toUpperCase()}).`,
    );
  }

  const form = new URLSearchParams();
  form.set("mode", "subscription");
  form.set("success_url", input.successUrl);
  form.set("cancel_url", input.cancelUrl);
  form.set("line_items[0][price]", priceId);
  form.set("line_items[0][quantity]", "1");
  form.set("client_reference_id", input.orgId);
  // Informational only for Stripe Dashboard display; our webhook never reads metadata to route orgs.
  form.set("metadata[org_id]", input.orgId);
  form.set("metadata[plan_id]", input.planId);
  form.set("metadata[requested_by_user_id]", input.userId);
  form.set("subscription_data[metadata][org_id]", input.orgId);
  form.set("subscription_data[metadata][plan_id]", input.planId);

  if (input.existingCustomerId) {
    form.set("customer", input.existingCustomerId);
  } else if (input.userEmail) {
    form.set("customer_email", input.userEmail);
  }

  const fetcher = input.fetcher ?? fetch;
  const response = await fetcher(`${STRIPE_API_BASE}/checkout/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": `stockroom-${input.orgId}-${input.planId}-${crypto.randomUUID()}`,
    },
    body: form.toString(),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(
      `Stripe Checkout session creation failed (${response.status}): ${errText.slice(0, 200)}`,
    );
  }

  const raw = (await response.json()) as {
    id?: unknown;
    url?: unknown;
    expires_at?: unknown;
  };
  if (typeof raw.id !== "string" || typeof raw.url !== "string" || !raw.url.startsWith("https://")) {
    throw new Error("Stripe Checkout returned an unexpected session payload (missing id or https url).");
  }

  return {
    sessionId: raw.id,
    checkoutUrl: raw.url,
    expiresAt:
      typeof raw.expires_at === "number" ? new Date(raw.expires_at * 1000).toISOString() : null,
  };
}
