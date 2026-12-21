import { recordAuditEventInTx } from "./audit-queries.js";
import { applyStripeWebhookEventInTx } from "./billing-queries.js";
import {
  type CreateTenantRouterOptions,
  createTenantRouter,
  resolveBillingOrgByStripeId,
} from "./db.js";
import { logStructuredEvent } from "./observability.js";
import { createServiceActorContext } from "./security.js";
import { StripeWebhookEventSchema, verifyStripeWebhookSignature } from "./stripe.js";
import { resolveOrgRoutingInfo } from "./tenant.js";

/**
 * Handle `POST /webhooks/stripe`.
 *
 * Security invariants:
 * - Verifies `Stripe-Signature` against the EXACT raw body text before JSON parsing.
 * - Constant-time HMAC-SHA256 verification with 300s timestamp tolerance.
 * - Resolves the owning `org_id` strictly from our stored Checkout session or
 *   subscription record via SECURITY DEFINER lookup (never from Stripe metadata).
 * - Processes each event ID once (`stripe_webhook_events`) and ignores events older
 *   than the latest applied change (`last_stripe_event_created`).
 */
export async function handleStripeWebhookRequest(
  request: Request,
  env: Env,
  routerOptions?: CreateTenantRouterOptions,
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { error: "method_not_allowed", message: "Use POST for Stripe webhooks." },
      { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } },
    );
  }

  const rawBody = await request.text();
  const sigHeader = request.headers.get("stripe-signature");
  const verification = await verifyStripeWebhookSignature({
    rawBody,
    signatureHeader: sigHeader,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
  });

  if (!verification.ok) {
    const status = verification.reasonCode === "missing_webhook_secret" ? 503 : 400;
    logStructuredEvent("warn", {
      event: "stripe_webhook_signature_rejected",
      component: "stripe-webhook",
      outcome: "denied",
      statusCode: status,
      reasonCode: verification.reasonCode,
      detail: verification.message,
    });
    return Response.json(
      { error: verification.reasonCode, message: verification.message },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return Response.json(
      { error: "invalid_json", message: "Stripe webhook body is not valid JSON." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const parsedEvent = StripeWebhookEventSchema.safeParse(parsedJson);
  if (!parsedEvent.success) {
    return Response.json(
      {
        error: "invalid_event_schema",
        message: parsedEvent.error.issues[0]?.message ?? "Malformed Stripe event payload.",
      },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const event = parsedEvent.data;
  const obj = event.data.object;
  const lookup =
    event.type === "checkout.session.completed"
      ? { sessionId: typeof obj.id === "string" ? obj.id : undefined }
      : event.type === "customer.subscription.updated" ||
          event.type === "customer.subscription.deleted"
        ? { subscriptionId: typeof obj.id === "string" ? obj.id : undefined }
        : event.type === "invoice.payment_failed"
          ? { subscriptionId: typeof obj.subscription === "string" ? obj.subscription : undefined }
          : null;

  if (!lookup || (!lookup.sessionId && !lookup.subscriptionId)) {
    return Response.json(
      { received: true, outcome: "ignored_unhandled", eventId: event.id, eventType: event.type },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  }

  const resolved = await resolveBillingOrgByStripeId(env, lookup, routerOptions);
  if (!resolved) {
    logStructuredEvent("warn", {
      event: "stripe_webhook_unmatched_record",
      component: "stripe-webhook",
      outcome: "denied",
      statusCode: 202,
      reasonCode: "no_stored_session_or_subscription",
      detail: `${event.type}:${event.id}`,
    });
    return Response.json(
      { received: true, outcome: "unmatched_record", eventId: event.id, eventType: event.type },
      { status: 202, headers: { "Cache-Control": "no-store" } },
    );
  }

  const routing = await resolveOrgRoutingInfo(env.AUTH_DB, resolved.orgId);
  if (!routing) {
    return Response.json(
      { received: true, outcome: "org_not_found", eventId: event.id, eventType: event.type },
      { status: 202, headers: { "Cache-Control": "no-store" } },
    );
  }

  const forTenant = createTenantRouter(env, routerOptions);
  const serviceCtx = createServiceActorContext(routing, "stripe-webhook");
  const result = await forTenant(serviceCtx, async (tx) => {
    const applied = await applyStripeWebhookEventInTx(tx, {
      orgId: resolved.orgId,
      event,
      priceMap: {
        pro: env.STRIPE_PRICE_PRO,
        team: env.STRIPE_PRICE_TEAM,
      },
    });
    await recordAuditEventInTx(tx, {
      orgId: resolved.orgId,
      actorUserId: serviceCtx.userId,
      actorRole: serviceCtx.role,
      actorType: serviceCtx.actorType,
      toolName: `webhook:${event.type}`,
      requestId: event.id,
      outcome:
        applied.outcome === "rejected_mismatch"
          ? "denied"
          : applied.outcome === "applied"
            ? "allowed"
            : "allowed",
      statusCode: applied.outcome === "rejected_mismatch" ? 403 : 200,
      reasonCode: applied.metadataMismatchIgnored
        ? `${applied.outcome}:metadata_mismatch_ignored`
        : applied.outcome,
    });
    return applied;
  });

  logStructuredEvent(
    result.metadataMismatchIgnored || result.outcome === "rejected_mismatch" ? "warn" : "info",
    {
      event: "stripe_webhook_processed",
      component: "stripe-webhook",
      orgId: resolved.orgId,
      requestId: event.id,
      outcome: result.outcome,
      statusCode: 200,
      reasonCode: result.metadataMismatchIgnored
        ? "metadata_mismatch_ignored"
        : `${event.type}:${result.planId}:${result.status}`,
    },
  );

  return Response.json(
    {
      received: true,
      eventId: event.id,
      eventType: event.type,
      orgId: resolved.orgId,
      outcome: result.outcome,
      planId: result.planId,
      status: result.status,
      metadataMismatchIgnored: result.metadataMismatchIgnored,
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
