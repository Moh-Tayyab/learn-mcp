import { useState } from "react";
import { formatCount, useMcpWidget } from "./useMcpWidget.js";
import { KpiCard, KpiGrid, TargetProgress, WidgetShell } from "./widget-chrome.js";

interface PlanQuotaSummary {
  readonly kind: "tool_call" | "semantic_search" | "bulk_import" | "report";
  readonly label: string;
  readonly used: number;
  readonly limit: number;
  readonly remaining: number;
  readonly pct: number;
}

interface AvailablePlanCard {
  readonly planId: "free" | "pro" | "team";
  readonly displayName: string;
  readonly priceLabel: string;
  readonly monthlyToolCalls: number;
  readonly monthlySemanticSearches: number;
  readonly monthlyBulkImports: number;
  readonly monthlyReports: number;
  readonly maxReportSpanDays: number;
}

interface PlanUsagePayload {
  readonly orgId: string;
  readonly tier: string;
  readonly period: string;
  readonly plan: {
    readonly planId: "free" | "pro" | "team";
    readonly displayName: string;
    readonly priceLabel: string;
    readonly maxReportSpanDays: number;
    readonly allowCustomCompanySkills: boolean;
  };
  readonly subscription: {
    readonly status: "active" | "trialing" | "past_due" | "cancelled";
    readonly cancelAtPeriodEnd: boolean;
    readonly currentPeriodEnd: string | null;
  };
  readonly usageMeters: readonly PlanQuotaSummary[];
  readonly availablePlans: readonly AvailablePlanCard[];
  readonly canManageBilling: boolean;
  readonly upgradeUrl: string;
}

export function PlanUsageApp() {
  const widget = useMcpWidget<PlanUsagePayload>("StockroomPlanUsage");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const data = widget.data;

  const openExternal = async (url: string) => {
    setStatusMessage(null);
    if (!widget.app) {
      setStatusMessage(`Open in browser: ${url}`);
      return;
    }
    try {
      await widget.app.openLink({ url });
    } catch {
      setStatusMessage(`Open this link outside chat: ${url}`);
    }
  };

  const refreshPlan = async () => {
    setStatusMessage(null);
    await widget.runServerTool<PlanUsagePayload>("get_my_plan", {});
  };

  const isHealthy =
    data?.subscription.status === "active" || data?.subscription.status === "trialing";

  return (
    <WidgetShell
      title="Plan & Monthly Usage"
      subtitle={
        data
          ? `${data.plan.displayName} (${data.plan.priceLabel}) · Billing period ${data.period}`
          : "Loading company plan and Durable Object usage counters..."
      }
      orgId={data?.orgId}
      tier={data?.tier}
      isConnected={widget.isConnected}
      connectError={widget.connectError}
      toolError={widget.toolError}
      loadingLabel="Call get_my_plan to inspect your company's active plan and monthly quotas."
      hasData={Boolean(data)}
    >
      {data ? (
        <div className="sr-stack">
          <div className="sr-toolbar" role="group" aria-label="Plan actions">
            <button
              type="button"
              className="sr-btn"
              style={{ minBlockSize: "44px" }}
              disabled={widget.busy || !widget.isConnected}
              onClick={() => void refreshPlan()}
            >
              Refresh
            </button>
            <button
              type="button"
              className="sr-btn sr-btn-primary"
              style={{ minBlockSize: "44px" }}
              onClick={() => void openExternal(data.upgradeUrl)}
            >
              Open Billing Page
            </button>
          </div>

          <KpiGrid label="Company plan summary">
            <KpiCard label="Active Plan" value={data.plan.displayName} hint={data.plan.priceLabel} />
            <KpiCard
              label="Subscription"
              value={data.subscription.status.replace("_", " ")}
              hint={
                data.subscription.cancelAtPeriodEnd
                  ? "Cancels at period end"
                  : isHealthy
                    ? "Enforced on server"
                    : "Action required"
              }
              deltaTone={isHealthy ? "positive" : "negative"}
              deltaText={isHealthy ? "Active" : "Inactive"}
            />
            <KpiCard
              label="Max Report Span"
              value={`${formatCount(data.plan.maxReportSpanDays)}d`}
              hint={data.plan.allowCustomCompanySkills ? "Custom skills on" : "Shared skills only"}
            />
          </KpiGrid>

          <section aria-label="Monthly quota meters" className="sr-stack">
            {data.usageMeters.map((meter) => (
              <TargetProgress
                key={meter.kind}
                id={`quota-${meter.kind}`}
                label={meter.label}
                value={meter.used}
                max={meter.limit}
                completed={meter.used >= meter.limit}
                summaryText={`${formatCount(meter.used)} / ${formatCount(meter.limit)} (${meter.pct.toFixed(1)}%)`}
              />
            ))}
          </section>

          <section aria-label="Available plans" className="sr-card">
            <p className="sr-hint" style={{ marginBlockEnd: "8px" }}>
              Checkout happens strictly on Stripe&apos;s hosted page outside this widget.{" "}
              {data.canManageBilling
                ? "Ask in chat to upgrade (URL-mode confirmation) or open the billing page above."
                : "Ask a company owner or admin to upgrade this company's plan."}
            </p>
            <table className="sr-table">
              <thead>
                <tr>
                  <th scope="col">Plan</th>
                  <th scope="col">Price</th>
                  <th scope="col">Tool Calls</th>
                  <th scope="col">Searches</th>
                  <th scope="col">Imports</th>
                  <th scope="col">Reports</th>
                </tr>
              </thead>
              <tbody>
                {data.availablePlans.map((p) => {
                  const isCurrent = p.planId === data.plan.planId;
                  return (
                    <tr key={p.planId}>
                      <td>
                        <strong>{p.displayName}</strong>
                        {isCurrent ? " (current)" : ""}
                      </td>
                      <td>{p.priceLabel}</td>
                      <td>{formatCount(p.monthlyToolCalls)}</td>
                      <td>{formatCount(p.monthlySemanticSearches)}</td>
                      <td>{formatCount(p.monthlyBulkImports)}</td>
                      <td>{formatCount(p.monthlyReports)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>

          {statusMessage ? (
            <p role="status" className="sr-hint">
              {statusMessage}
            </p>
          ) : null}
        </div>
      ) : null}
    </WidgetShell>
  );
}
