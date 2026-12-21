import type { QueryResultRow } from "../../src/db.js";

/**
 * Shared SQL simulator snippet for legacy Step 7-19 regression test doubles so
 * server-enforced billing checks (`billing_plans`, `company_subscriptions`) return
 * an active Team plan during non-billing feature tests. Dedicated billing attack
 * tests in `tests/tenancy/billing.test.ts` enforce real per-company state & RLS.
 */
export function maybeHandleLegacyBillingQuery<R extends QueryResultRow = QueryResultRow>(
  sql: string,
  activeTenantId: string,
): { rows: R[]; rowCount: number | null } | null {
  if (sql.includes("INSERT INTO public.company_subscriptions")) {
    return { rows: [], rowCount: 0 };
  }
  if (sql.includes("FROM public.company_subscriptions s") && sql.includes("JOIN public.billing_plans p")) {
    if (!activeTenantId) return { rows: [], rowCount: 0 };
    return {
      rows: [
        {
          org_id: activeTenantId,
          plan_id: "team",
          status: "active",
          stripe_customer_id: null,
          stripe_subscription_id: null,
          current_period_end: null,
          cancel_at_period_end: false,
          last_stripe_event_created: 0,
          updated_at: new Date().toISOString(),
          display_name: "Team",
          monthly_price_usd_cents: 14900,
          monthly_tool_calls: 15000,
          monthly_semantic_searches: 3000,
          monthly_bulk_imports: 200,
          monthly_reports: 150,
          max_report_span_days: 730,
          allow_custom_company_skills: true,
          stripe_price_env_key: "STRIPE_PRICE_TEAM",
        } as unknown as R,
      ],
      rowCount: 1,
    };
  }
  if (sql.includes("FROM public.billing_plans")) {
    return { rows: [], rowCount: 0 };
  }
  return null;
}
