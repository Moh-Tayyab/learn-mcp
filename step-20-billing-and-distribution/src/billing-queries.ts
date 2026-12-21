import {
  type BillingPlan,
  type CompanySubscription,
  DEFAULT_BILLING_PLANS,
  type PlanId,
  type SubscriptionStatus,
} from "./billing-constants.js";
import type { SqlExecutor } from "./db.js";
import type { ParsedStripeWebhookEvent } from "./stripe.js";

function asPlanId(raw: unknown): PlanId {
  if (raw === "pro" || raw === "team" || raw === "free") return raw;
  return "free";
}

function asSubscriptionStatus(raw: unknown): SubscriptionStatus {
  if (raw === "active" || raw === "trialing" || raw === "past_due" || raw === "cancelled") {
    return raw;
  }
  return "active";
}

function mapStripeStatus(raw: unknown): SubscriptionStatus {
  if (raw === "trialing") return "trialing";
  if (raw === "past_due") return "past_due";
  if (raw === "canceled" || raw === "cancelled" || raw === "unpaid" || raw === "incomplete_expired") {
    return "cancelled";
  }
  return "active";
}

function mapPlanRow(row: Record<string, unknown>): BillingPlan {
  const planId = asPlanId(row.plan_id);
  const fallback = DEFAULT_BILLING_PLANS[planId];
  return {
    planId,
    displayName: typeof row.display_name === "string" ? row.display_name : fallback.displayName,
    monthlyPriceUsdCents: Number(row.monthly_price_usd_cents ?? fallback.monthlyPriceUsdCents),
    monthlyToolCalls: Number(row.monthly_tool_calls ?? fallback.monthlyToolCalls),
    monthlySemanticSearches: Number(row.monthly_semantic_searches ?? fallback.monthlySemanticSearches),
    monthlyBulkImports: Number(row.monthly_bulk_imports ?? fallback.monthlyBulkImports),
    monthlyReports: Number(row.monthly_reports ?? fallback.monthlyReports),
    maxReportSpanDays: Number(row.max_report_span_days ?? fallback.maxReportSpanDays),
    allowCustomCompanySkills: Boolean(
      row.allow_custom_company_skills ?? fallback.allowCustomCompanySkills,
    ),
    stripePriceEnvKey:
      typeof row.stripe_price_env_key === "string" ? row.stripe_price_env_key : fallback.stripePriceEnvKey,
  };
}

function mapSubscriptionRow(row: Record<string, unknown>): CompanySubscription {
  return {
    orgId: String(row.org_id),
    planId: asPlanId(row.plan_id),
    status: asSubscriptionStatus(row.status),
    stripeCustomerId: typeof row.stripe_customer_id === "string" ? row.stripe_customer_id : null,
    stripeSubscriptionId:
      typeof row.stripe_subscription_id === "string" ? row.stripe_subscription_id : null,
    currentPeriodEnd:
      row.current_period_end instanceof Date
        ? row.current_period_end.toISOString()
        : typeof row.current_period_end === "string"
          ? row.current_period_end
          : null,
    cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
    lastStripeEventCreated: Number(row.last_stripe_event_created ?? 0),
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : typeof row.updated_at === "string"
          ? row.updated_at
          : new Date().toISOString(),
  };
}

export async function listBillingPlansInTx(tx: SqlExecutor): Promise<BillingPlan[]> {
  const res = await tx.query(
    `SELECT plan_id, display_name, monthly_price_usd_cents, monthly_tool_calls,
            monthly_semantic_searches, monthly_bulk_imports, monthly_reports,
            max_report_span_days, allow_custom_company_skills, stripe_price_env_key
     FROM public.billing_plans
     ORDER BY monthly_price_usd_cents ASC`,
  );
  if (res.rows.length === 0) {
    return [DEFAULT_BILLING_PLANS.free, DEFAULT_BILLING_PLANS.pro, DEFAULT_BILLING_PLANS.team];
  }
  return res.rows.map((r) => mapPlanRow(r));
}

export async function getCompanyPlanAndSubscriptionInTx(
  tx: SqlExecutor,
  orgId: string,
): Promise<{ readonly subscription: CompanySubscription; readonly plan: BillingPlan }> {
  await tx.query(
    `INSERT INTO public.company_subscriptions (org_id, plan_id, status)
     VALUES ($1, 'free', 'active')
     ON CONFLICT (org_id) DO NOTHING`,
    [orgId],
  );

  const res = await tx.query(
    `SELECT s.org_id, s.plan_id, s.status, s.stripe_customer_id, s.stripe_subscription_id,
            s.current_period_end, s.cancel_at_period_end, s.last_stripe_event_created, s.updated_at,
            p.display_name, p.monthly_price_usd_cents, p.monthly_tool_calls,
            p.monthly_semantic_searches, p.monthly_bulk_imports, p.monthly_reports,
            p.max_report_span_days, p.allow_custom_company_skills, p.stripe_price_env_key
     FROM public.company_subscriptions s
     JOIN public.billing_plans p ON p.plan_id = s.plan_id
     WHERE s.org_id = $1`,
    [orgId],
  );

  if (res.rows.length === 0) {
    return {
      subscription: {
        orgId,
        planId: "free",
        status: "active",
        stripeCustomerId: null,
        stripeSubscriptionId: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        lastStripeEventCreated: 0,
        updatedAt: new Date().toISOString(),
      },
      plan: DEFAULT_BILLING_PLANS.free,
    };
  }

  const row = res.rows[0]!;
  return {
    subscription: mapSubscriptionRow(row),
    plan: mapPlanRow(row),
  };
}

export async function recordCheckoutSessionInTx(
  tx: SqlExecutor,
  input: {
    readonly sessionId: string;
    readonly orgId: string;
    readonly planId: Exclude<PlanId, "free">;
    readonly createdByUserId: string;
    readonly checkoutUrl: string;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO public.stripe_checkout_sessions
       (session_id, org_id, plan_id, created_by_user_id, status, checkout_url)
     VALUES ($1, $2, $3, $4, 'open', $5)`,
    [input.sessionId, input.orgId, input.planId, input.createdByUserId, input.checkoutUrl],
  );
}

export type WebhookApplyOutcome =
  | "applied"
  | "duplicate"
  | "ignored_stale"
  | "ignored_unhandled"
  | "rejected_mismatch";

export interface WebhookApplyResult {
  readonly outcome: WebhookApplyOutcome;
  readonly orgId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly planId: PlanId;
  readonly status: SubscriptionStatus;
  readonly metadataMismatchIgnored: boolean;
}

function resolvePlanFromPriceId(
  obj: Record<string, unknown>,
  priceMap: { readonly pro?: string; readonly team?: string },
): PlanId | null {
  const items = obj.items as { data?: Array<{ price?: { id?: unknown } }> } | undefined;
  const priceId =
    items?.data && Array.isArray(items.data) && typeof items.data[0]?.price?.id === "string"
      ? items.data[0].price.id
      : null;
  if (!priceId) return null;
  if (priceMap.team && priceId === priceMap.team) return "team";
  if (priceMap.pro && priceId === priceMap.pro) return "pro";
  return null;
}

/**
 * Apply a verified Stripe webhook event inside the resolved company's Forced-RLS transaction.
 * Never reads `metadata.org_id` to pick which company to modify; `orgId` must come from
 * our stored `stripe_checkout_sessions` or `company_subscriptions` records.
 */
export async function applyStripeWebhookEventInTx(
  tx: SqlExecutor,
  input: {
    readonly orgId: string;
    readonly event: ParsedStripeWebhookEvent;
    readonly priceMap?: { readonly pro?: string; readonly team?: string };
  },
): Promise<WebhookApplyResult> {
  const { orgId, event } = input;
  const obj = event.data.object;
  const metadata =
    obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
      ? (obj.metadata as Record<string, unknown>)
      : null;
  const claimedOrg =
    typeof metadata?.org_id === "string"
      ? metadata.org_id
      : typeof metadata?.orgId === "string"
        ? metadata.orgId
        : null;
  const metadataMismatchIgnored = Boolean(claimedOrg && claimedOrg !== orgId);

  const currentState = await getCompanyPlanAndSubscriptionInTx(tx, orgId);

  // 1. Idempotency check: same event ID delivered twice changes the plan once.
  const existingEvt = await tx.query(
    `SELECT outcome FROM public.stripe_webhook_events WHERE event_id = $1`,
    [event.id],
  );
  if (existingEvt.rows.length > 0) {
    return {
      outcome: "duplicate",
      orgId,
      eventId: event.id,
      eventType: event.type,
      planId: currentState.subscription.planId,
      status: currentState.subscription.status,
      metadataMismatchIgnored,
    };
  }

  // 2. Ordering check: an older event arriving after a newer change must never undo it.
  if (event.created < currentState.subscription.lastStripeEventCreated) {
    await tx.query(
      `INSERT INTO public.stripe_webhook_events (event_id, org_id, event_type, stripe_created, outcome)
       VALUES ($1, $2, $3, $4, 'ignored_stale')
       ON CONFLICT (event_id) DO NOTHING`,
      [event.id, orgId, event.type, event.created],
    );
    return {
      outcome: "ignored_stale",
      orgId,
      eventId: event.id,
      eventType: event.type,
      planId: currentState.subscription.planId,
      status: currentState.subscription.status,
      metadataMismatchIgnored,
    };
  }

  let nextPlanId: PlanId = currentState.subscription.planId;
  let nextStatus: SubscriptionStatus = currentState.subscription.status;
  let nextCustomerId: string | null = currentState.subscription.stripeCustomerId;
  let nextSubId: string | null = currentState.subscription.stripeSubscriptionId;
  let nextCancelAtPeriodEnd = currentState.subscription.cancelAtPeriodEnd;
  let nextPeriodEndIso: string | null = currentState.subscription.currentPeriodEnd;
  let outcome: WebhookApplyOutcome = "ignored_unhandled";

  if (event.type === "checkout.session.completed") {
    const sessionId = typeof obj.id === "string" ? obj.id : null;
    if (!sessionId) {
      outcome = "rejected_mismatch";
    } else {
      const sessionRes = await tx.query(
        `SELECT session_id, org_id, plan_id FROM public.stripe_checkout_sessions
         WHERE session_id = $1 AND org_id = $2`,
        [sessionId, orgId],
      );
      if (sessionRes.rows.length === 0) {
        outcome = "rejected_mismatch";
      } else {
        // Authoritative plan comes from our own stored Checkout session row, NEVER metadata.
        nextPlanId = asPlanId(sessionRes.rows[0]!.plan_id);
        nextStatus = "active";
        nextCustomerId = typeof obj.customer === "string" ? obj.customer : nextCustomerId;
        nextSubId = typeof obj.subscription === "string" ? obj.subscription : nextSubId;
        nextCancelAtPeriodEnd = false;
        await tx.query(
          `UPDATE public.stripe_checkout_sessions
           SET status = 'complete',
               stripe_customer_id = COALESCE($3, stripe_customer_id),
               stripe_subscription_id = COALESCE($4, stripe_subscription_id),
               completed_at = now()
           WHERE session_id = $1 AND org_id = $2`,
          [sessionId, orgId, nextCustomerId, nextSubId],
        );
        outcome = "applied";
      }
    }
  } else if (event.type === "customer.subscription.updated") {
    nextStatus = mapStripeStatus(obj.status);
    nextCustomerId = typeof obj.customer === "string" ? obj.customer : nextCustomerId;
    nextSubId = typeof obj.id === "string" ? obj.id : nextSubId;
    nextCancelAtPeriodEnd = Boolean(obj.cancel_at_period_end);
    if (typeof obj.current_period_end === "number") {
      nextPeriodEndIso = new Date(obj.current_period_end * 1000).toISOString();
    }
    const resolvedPlan = resolvePlanFromPriceId(obj, input.priceMap ?? {});
    if (resolvedPlan) {
      nextPlanId = resolvedPlan;
    }
    outcome = "applied";
  } else if (event.type === "customer.subscription.deleted") {
    nextPlanId = "free";
    nextStatus = "cancelled";
    nextCancelAtPeriodEnd = false;
    nextCustomerId = typeof obj.customer === "string" ? obj.customer : nextCustomerId;
    nextSubId = typeof obj.id === "string" ? obj.id : nextSubId;
    outcome = "applied";
  } else if (event.type === "invoice.payment_failed") {
    nextStatus = "past_due";
    nextCustomerId = typeof obj.customer === "string" ? obj.customer : nextCustomerId;
    nextSubId = typeof obj.subscription === "string" ? obj.subscription : nextSubId;
    outcome = "applied";
  }

  const insertedEvt = await tx.query(
    `INSERT INTO public.stripe_webhook_events (event_id, org_id, event_type, stripe_created, outcome)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [event.id, orgId, event.type, event.created, outcome],
  );

  if (insertedEvt.rows.length === 0) {
    return {
      outcome: "duplicate",
      orgId,
      eventId: event.id,
      eventType: event.type,
      planId: currentState.subscription.planId,
      status: currentState.subscription.status,
      metadataMismatchIgnored,
    };
  }

  if (outcome === "applied") {
    await tx.query(
      `UPDATE public.company_subscriptions
       SET plan_id = $2,
           status = $3,
           stripe_customer_id = $4,
           stripe_subscription_id = $5,
           current_period_end = $6::timestamptz,
           cancel_at_period_end = $7,
           last_stripe_event_created = $8,
           updated_at = now()
       WHERE org_id = $1`,
      [
        orgId,
        nextPlanId,
        nextStatus,
        nextCustomerId,
        nextSubId,
        nextPeriodEndIso,
        nextCancelAtPeriodEnd,
        event.created,
      ],
    );
  }

  return {
    outcome,
    orgId,
    eventId: event.id,
    eventType: event.type,
    planId: nextPlanId,
    status: nextStatus,
    metadataMismatchIgnored,
  };
}
