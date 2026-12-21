import type { McpServer } from "@modelcontextprotocol/server";
import {
  type BillingPlan,
  type CompanySubscription,
  type UsageKind,
  buildUpgradePageUrl,
  classifyToolMeter,
  currentBillingPeriod,
  isSubscriptionActive,
  limitForUsageKind,
} from "./billing-constants.js";
import { getCompanyPlanAndSubscriptionInTx } from "./billing-queries.js";
import {
  type MonthlyUsageCounts,
  type UsageReservationCheck,
  getCompanyUsageStub,
} from "./company-usage.js";
import type { TenantRunner } from "./db.js";
import { logStructuredEvent } from "./observability.js";
import type { TenantContext } from "./tenant.js";

export interface BillingGateContext {
  readonly tenant: TenantContext;
  readonly env: Env;
  readonly forTenant: TenantRunner;
  readonly requestId?: string;
}

function humanizeUsageKind(kind: UsageKind): string {
  switch (kind) {
    case "tool_call":
      return "monthly tool calls";
    case "semantic_search":
      return "monthly semantic searches";
    case "bulk_import":
      return "monthly bulk imports";
    case "report":
      return "monthly durable reports";
  }
}

export function buildPlanLimitExceededResult(input: {
  readonly plan: BillingPlan;
  readonly subscription: CompanySubscription;
  readonly exceededKind: UsageKind;
  readonly used: number;
  readonly limit: number;
  readonly period: string;
  readonly upgradeUrl: string;
  readonly toolName: string;
}) {
  const label = humanizeUsageKind(input.exceededKind);
  const message =
    `Monthly plan limit reached (${input.used}/${input.limit} ${label}) for ${input.plan.displayName} plan in ${input.period}. ` +
    `Ask a company owner or admin to run upgrade_plan or open ${input.upgradeUrl} outside the chat to upgrade via Stripe Checkout.`;

  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
    structuredContent: {
      code: "plan_limit_exceeded",
      toolName: input.toolName,
      planId: input.plan.planId,
      planName: input.plan.displayName,
      status: input.subscription.status,
      period: input.period,
      exceededKind: input.exceededKind,
      used: input.used,
      limit: input.limit,
      remaining: Math.max(0, input.limit - input.used),
      upgradeUrl: input.upgradeUrl,
    },
  };
}

export function buildInactivePlanResult(input: {
  readonly plan: BillingPlan;
  readonly subscription: CompanySubscription;
  readonly upgradeUrl: string;
  readonly toolName: string;
}) {
  const message =
    `Subscription cancelled or inactive (status: ${input.subscription.status}) on ${input.plan.displayName} plan. ` +
    `Ask a company owner or admin to run upgrade_plan or open ${input.upgradeUrl} outside the chat to reactivate via Stripe Checkout.`;

  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
    structuredContent: {
      code: "subscription_inactive",
      toolName: input.toolName,
      planId: input.plan.planId,
      planName: input.plan.displayName,
      status: input.subscription.status,
      upgradeUrl: input.upgradeUrl,
    },
  };
}

export async function checkAndReserveToolUsage(
  ctx: BillingGateContext,
  toolName: string,
): Promise<
  | { readonly allowed: true; readonly plan?: BillingPlan; readonly usage?: MonthlyUsageCounts }
  | { readonly allowed: false; readonly result: ReturnType<typeof buildPlanLimitExceededResult> | ReturnType<typeof buildInactivePlanResult> }
> {
  const meter = classifyToolMeter(toolName);
  if (meter.exempt) {
    return { allowed: true };
  }

  const upgradeUrl = buildUpgradePageUrl(ctx.env.BETTER_AUTH_URL);
  const period = currentBillingPeriod();
  const { subscription, plan } = await ctx.forTenant(ctx.tenant, (tx) =>
    getCompanyPlanAndSubscriptionInTx(tx, ctx.tenant.orgId),
  );

  // Paid write/heavy operations stop immediately once a subscription becomes cancelled or past_due.
  if (
    !isSubscriptionActive(subscription.status) &&
    (meter.secondaryKind === "bulk_import" || meter.secondaryKind === "report")
  ) {
    logStructuredEvent("warn", {
      event: "billing_plan_inactive_blocked",
      component: "billing-gate",
      orgId: ctx.tenant.orgId,
      userId: ctx.tenant.userId,
      role: ctx.tenant.role,
      tier: ctx.tenant.tier,
      requestId: ctx.requestId,
      toolName,
      outcome: "denied",
      statusCode: 429,
      reasonCode: `subscription_${subscription.status}`,
    });
    return {
      allowed: false,
      result: buildInactivePlanResult({ plan, subscription, upgradeUrl, toolName }),
    };
  }

  const checks: UsageReservationCheck[] = [
    { kind: "tool_call", amount: 1, limit: limitForUsageKind(plan, "tool_call") },
  ];
  // Report quota is reserved right before launching the Workflow (after costly-action
  // confirmation succeeds) so declining a form confirmation never consumes monthly reports.
  if (meter.secondaryKind && meter.secondaryKind !== "report") {
    checks.push({
      kind: meter.secondaryKind,
      amount: 1,
      limit: limitForUsageKind(plan, meter.secondaryKind),
    });
  }

  const stub = getCompanyUsageStub(ctx.env, ctx.tenant);
  const reservation = await stub.reserveUsage({
    orgId: ctx.tenant.orgId,
    period,
    checks,
  });

  if (!reservation.allowed) {
    logStructuredEvent("warn", {
      event: "billing_quota_exceeded",
      component: "billing-gate",
      orgId: ctx.tenant.orgId,
      userId: ctx.tenant.userId,
      role: ctx.tenant.role,
      tier: ctx.tenant.tier,
      requestId: ctx.requestId,
      toolName,
      outcome: "denied",
      statusCode: 429,
      reasonCode: `limit_${reservation.exceededKind}`,
      detail: `${reservation.used}/${reservation.limit} (${period})`,
    });
    return {
      allowed: false,
      result: buildPlanLimitExceededResult({
        plan,
        subscription,
        exceededKind: reservation.exceededKind,
        used: reservation.used,
        limit: reservation.limit,
        period,
        upgradeUrl,
        toolName,
      }),
    };
  }

  return { allowed: true, plan, usage: reservation.usage };
}

/**
 * Wrap `server.registerTool` once (called after `instrumentMcpToolServer`) so every
 * non-exempt MCP tool call — plain tools and `registerAppTool` widgets alike — checks the
 * company's plan and atomically reserves usage in `CompanyUsage` (`org:<orgId>`).
 */
export function applyBillingUsageGate(
  server: McpServer,
  getContext: () => BillingGateContext,
): McpServer {
  const previousRegisterTool = server.registerTool.bind(server);

  server.registerTool = ((
    name: string,
    config: unknown,
    cb: (...args: unknown[]) => unknown,
  ) => {
    const wrappedCb = async (...cbArgs: unknown[]) => {
      const ctx = getContext();
      const gate = await checkAndReserveToolUsage(ctx, name);
      if (!gate.allowed) {
        return gate.result;
      }
      return await cb(...cbArgs);
    };
    return (previousRegisterTool as (...args: unknown[]) => unknown)(name, config, wrappedCb);
  }) as typeof server.registerTool;

  return server;
}
