export type PlanId = "free" | "pro" | "team";
export type SubscriptionStatus = "active" | "trialing" | "past_due" | "cancelled";
export type UsageKind = "tool_call" | "semantic_search" | "bulk_import" | "report";

export interface BillingPlan {
  readonly planId: PlanId;
  readonly displayName: string;
  readonly monthlyPriceUsdCents: number;
  readonly monthlyToolCalls: number;
  readonly monthlySemanticSearches: number;
  readonly monthlyBulkImports: number;
  readonly monthlyReports: number;
  readonly maxReportSpanDays: number;
  readonly allowCustomCompanySkills: boolean;
  readonly stripePriceEnvKey: string | null;
}

export interface CompanySubscription {
  readonly orgId: string;
  readonly planId: PlanId;
  readonly status: SubscriptionStatus;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly currentPeriodEnd: string | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly lastStripeEventCreated: number;
  readonly updatedAt: string;
}

export const PLAN_IDS: readonly PlanId[] = ["free", "pro", "team"];

/** Mirrors db/migrations/014_billing.sql for fallback typing and metadata only. */
export const DEFAULT_BILLING_PLANS: Readonly<Record<PlanId, BillingPlan>> = {
  free: {
    planId: "free",
    displayName: "Free",
    monthlyPriceUsdCents: 0,
    monthlyToolCalls: 100,
    monthlySemanticSearches: 20,
    monthlyBulkImports: 1,
    monthlyReports: 1,
    maxReportSpanDays: 92,
    allowCustomCompanySkills: false,
    stripePriceEnvKey: null,
  },
  pro: {
    planId: "pro",
    displayName: "Pro",
    monthlyPriceUsdCents: 4900,
    monthlyToolCalls: 2500,
    monthlySemanticSearches: 500,
    monthlyBulkImports: 25,
    monthlyReports: 20,
    maxReportSpanDays: 366,
    allowCustomCompanySkills: true,
    stripePriceEnvKey: "STRIPE_PRICE_PRO",
  },
  team: {
    planId: "team",
    displayName: "Team",
    monthlyPriceUsdCents: 14900,
    monthlyToolCalls: 15000,
    monthlySemanticSearches: 3000,
    monthlyBulkImports: 200,
    monthlyReports: 150,
    maxReportSpanDays: 730,
    allowCustomCompanySkills: true,
    stripePriceEnvKey: "STRIPE_PRICE_TEAM",
  },
};

/**
 * Recovery and discovery tools stay callable even when a company exhausts its monthly
 * quota so admins can inspect usage and start an upgrade through Stripe Checkout.
 */
export const EXEMPT_QUOTA_TOOLS: ReadonlySet<string> = new Set([
  "get_my_plan",
  "upgrade_plan",
  "list_my_companies",
]);

export const SEMANTIC_SEARCH_TOOLS: ReadonlySet<string> = new Set([
  "search_sales_policy",
  "find_products",
]);

export const BULK_IMPORT_TOOLS: ReadonlySet<string> = new Set([
  "bulk_import_orders",
]);

export const REPORT_TOOLS: ReadonlySet<string> = new Set([
  "generate_sales_report",
  "start_sales_report",
]);

/** Report spans longer than 180 days trigger a form-mode cost confirmation. */
export const COSTLY_REPORT_SPAN_DAYS = 180;

export function currentBillingPeriod(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function isPaidPlanId(value: string): value is "pro" | "team" {
  return value === "pro" || value === "team";
}

export function isSubscriptionActive(status: SubscriptionStatus): boolean {
  return status === "active" || status === "trialing";
}

export function classifyToolMeter(toolName: string): {
  readonly exempt: boolean;
  readonly secondaryKind: Exclude<UsageKind, "tool_call"> | null;
} {
  if (EXEMPT_QUOTA_TOOLS.has(toolName)) {
    return { exempt: true, secondaryKind: null };
  }
  if (SEMANTIC_SEARCH_TOOLS.has(toolName)) {
    return { exempt: false, secondaryKind: "semantic_search" };
  }
  if (BULK_IMPORT_TOOLS.has(toolName)) {
    return { exempt: false, secondaryKind: "bulk_import" };
  }
  if (REPORT_TOOLS.has(toolName)) {
    return { exempt: false, secondaryKind: "report" };
  }
  return { exempt: false, secondaryKind: null };
}

export function limitForUsageKind(plan: BillingPlan, kind: UsageKind): number {
  switch (kind) {
    case "tool_call":
      return plan.monthlyToolCalls;
    case "semantic_search":
      return plan.monthlySemanticSearches;
    case "bulk_import":
      return plan.monthlyBulkImports;
    case "report":
      return plan.monthlyReports;
  }
}

export function formatPlanPrice(cents: number): string {
  if (cents <= 0) return "$0/mo";
  return `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}/mo`;
}

export function buildUpgradePageUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  return `${clean}/account#billing`;
}

export function calculateSharePercent(units: number, limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 100;
  return Math.min(100, Math.round((units / limit) * 1000) / 10);
}
