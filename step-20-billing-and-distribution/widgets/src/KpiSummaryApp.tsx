import { useState } from "react";
import { formatCount, formatMoney, useMcpWidget } from "./useMcpWidget.js";
import { KpiCard, KpiGrid, TargetProgress, WidgetShell } from "./widget-chrome.js";

type DashboardPeriod =
  | "current_month"
  | "last_quarter"
  | "last_30_days"
  | "last_90_days"
  | "all_time";

interface DashboardSnapshotPayload {
  view?: "dashboard";
  period: DashboardPeriod;
  periodLabel: string;
  fromDate: string | null;
  toDate: string;
  orgId: string;
  tier: string;
  currency: string;
  kpis: {
    totalRevenue: number;
    activeOrderCount: number;
    totalUnits: number;
    averageOrderValue: number;
    activeCustomers: number;
    pendingOrderCount: number;
    pendingPipelineRevenue: number;
    cancelledOrderCount: number;
    revenueDeltaPct: number | null;
    orderCountDeltaPct: number | null;
  };
  currentMonthTarget: {
    month: string;
    totalRevenue: number;
    monthlySalesThreshold: number;
    progressPct: number;
    remainingToThreshold: number;
    reached: boolean;
  };
  highlights: {
    topCategory: { name: string; revenue: number } | null;
    topCustomer: { name: string; revenue: number; orders: number } | null;
  };
}

interface ForecastPoint {
  month: string;
  kind: "actual" | "projected";
  revenue: number;
  orderCount: number | null;
  targetThreshold: number;
  meetsTarget: boolean;
}

interface SalesForecastPayload {
  view: "forecast";
  orgId: string;
  tier: string;
  currency: string;
  lookbackMonths: number;
  horizonMonths: number;
  confidence: "low" | "medium" | "high";
  monthlySalesThreshold: number;
  trailingAvgMonthlyRevenue: number;
  monthlySlope: number;
  projectedTotalRevenue: number;
  series: ForecastPoint[];
}

type KpiWidgetPayload = DashboardSnapshotPayload | SalesForecastPayload;

const PERIOD_OPTIONS: ReadonlyArray<{ value: DashboardPeriod; label: string }> = [
  { value: "current_month", label: "This Month" },
  { value: "last_30_days", label: "30 Days" },
  { value: "last_quarter", label: "Last Quarter" },
  { value: "last_90_days", label: "90 Days" },
  { value: "all_time", label: "All Time" },
];

function formatDeltaBadge(deltaPct: number | null): {
  text: string | undefined;
  tone: "positive" | "negative" | "neutral";
} {
  if (deltaPct === null || !Number.isFinite(deltaPct)) {
    return { text: undefined, tone: "neutral" };
  }
  const rounded = Math.round(deltaPct * 10) / 10;
  if (rounded > 0) return { text: `+${rounded}% vs prior period`, tone: "positive" };
  if (rounded < 0) return { text: `${rounded}% vs prior period`, tone: "negative" };
  return { text: "0.0% vs prior period", tone: "neutral" };
}

function isForecastPayload(payload: KpiWidgetPayload | null): payload is SalesForecastPayload {
  return payload !== null && payload.view === "forecast";
}

export function KpiSummaryApp() {
  const widget = useMcpWidget<KpiWidgetPayload>("Stockroom KPI Summary & Forecast");
  const [liveStatus, setLiveStatus] = useState("");

  const payload = widget.data;
  const forecastMode = isForecastPayload(payload);
  const currency = payload?.currency ?? "PKR";

  const loadDashboard = async (period: DashboardPeriod) => {
    const res = await widget.runServerTool<DashboardSnapshotPayload>("get_sales_dashboard", {
      period,
    });
    if (res.ok) {
      widget.setData({ ...res.data, view: "dashboard" });
      setLiveStatus(`Loaded KPI snapshot for ${res.data.periodLabel}.`);
    }
  };

  const loadForecast = async (lookbackMonths = 6, horizonMonths = 3) => {
    const res = await widget.runServerTool<SalesForecastPayload>("get_sales_forecast", {
      lookbackMonths,
      horizonMonths,
    });
    if (res.ok) {
      widget.setData({ ...res.data, view: "forecast" });
      setLiveStatus(
        `Loaded ${res.data.horizonMonths}-month forecast from ${res.data.lookbackMonths} months of history.`,
      );
    }
  };

  const askFollowUp = async (promptText: string) => {
    if (!widget.app) return;
    await widget.app.sendMessage({
      role: "user",
      content: [{ type: "text", text: promptText }],
    });
  };

  return (
    <WidgetShell
      title={forecastMode ? "Sales Run-Rate & Forecast" : "Executive Sales KPIs"}
      subtitle={
        forecastMode
          ? `Actual monthly sales plus ${payload.horizonMonths}-month linear trend projection vs company target.`
          : "Live revenue, pipeline, target pacing, and period deltas scoped strictly to your company."
      }
      orgId={payload?.orgId}
      tier={payload?.tier}
      currency={currency}
      isConnected={widget.isConnected}
      connectError={widget.connectError}
      toolError={widget.toolError}
      loadingLabel="Computing live KPIs from Neon Postgres…"
      hasData={payload !== null}
    >
      {payload ? (
        <>
          <div className="sr-sr-only" role="status" aria-live="polite">
            {liveStatus}
          </div>

          <section className="sr-toolbar" aria-label="Dashboard mode and period filters">
            <div className="sr-pill-row" role="group" aria-label="KPI period">
              {PERIOD_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  disabled={widget.busy}
                  aria-pressed={!forecastMode && payload.period === opt.value}
                  className={`sr-btn ${
                    !forecastMode && payload.period === opt.value ? "sr-btn-active" : ""
                  }`}
                  onClick={() => void loadDashboard(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="sr-pill-row" role="group" aria-label="Forecast views">
              <button
                type="button"
                disabled={widget.busy}
                aria-pressed={forecastMode}
                className={`sr-btn ${forecastMode ? "sr-btn-active" : ""}`}
                onClick={() => void loadForecast(6, 3)}
              >
                3-Mo Forecast
              </button>
              <button
                type="button"
                disabled={widget.busy}
                className="sr-btn"
                onClick={() => void askFollowUp("Show me category revenue breakdown in SalesChart.")}
              >
                Category Chart
              </button>
              <button
                type="button"
                disabled={widget.busy}
                className="sr-btn"
                onClick={() => void askFollowUp("Show recent pending orders in OrdersTable.")}
              >
                Pending Orders
              </button>
            </div>
          </section>

          {!forecastMode ? (
            <DashboardView payload={payload} currency={currency} />
          ) : (
            <ForecastView payload={payload} currency={currency} />
          )}
        </>
      ) : null}
    </WidgetShell>
  );
}

function DashboardView(props: {
  readonly payload: DashboardSnapshotPayload;
  readonly currency: string;
}) {
  const { payload, currency } = props;
  const revDelta = formatDeltaBadge(payload.kpis.revenueDeltaPct);
  const ordDelta = formatDeltaBadge(payload.kpis.orderCountDeltaPct);
  const monthTarget = payload.currentMonthTarget;

  return (
    <div className="sr-section-stack">
      <KpiGrid label="Sales KPIs">
        <KpiCard
          label={`Revenue (${payload.periodLabel})`}
          value={formatMoney(payload.kpis.totalRevenue, currency)}
          deltaText={revDelta.text}
          deltaTone={revDelta.tone}
        />
        <KpiCard
          label="Active Orders"
          value={formatCount(payload.kpis.activeOrderCount)}
          deltaText={ordDelta.text}
          deltaTone={ordDelta.tone}
          hint={`${formatCount(payload.kpis.activeCustomers)} active customer(s)`}
        />
        <KpiCard
          label="Avg Order Value"
          value={formatMoney(payload.kpis.averageOrderValue, currency)}
          hint={`${formatCount(payload.kpis.totalUnits)} units sold`}
        />
        <KpiCard
          label="Pending Pipeline"
          value={formatMoney(payload.kpis.pendingPipelineRevenue, currency)}
          hint={`${formatCount(payload.kpis.pendingOrderCount)} pending · ${formatCount(payload.kpis.cancelledOrderCount)} cancelled`}
        />
      </KpiGrid>

      <TargetProgress
        id="sr-monthly-target-progress"
        label={`Monthly Target Progress (${monthTarget.month})`}
        value={monthTarget.totalRevenue}
        max={monthTarget.monthlySalesThreshold}
        summaryText={`${formatMoney(monthTarget.totalRevenue, currency)} / ${formatMoney(monthTarget.monthlySalesThreshold, currency)} (${Math.round(monthTarget.progressPct)}%)`}
        completed={monthTarget.reached}
      />

      <section className="sr-kpi-grid" aria-label="Top segment highlights">
        <div className="sr-card">
          <div className="sr-kpi-label">Top Category</div>
          <div style={{ marginTop: 4, fontWeight: 600 }}>
            {payload.highlights.topCategory
              ? `${payload.highlights.topCategory.name} — ${formatMoney(payload.highlights.topCategory.revenue, currency)}`
              : "No category revenue recorded in this window."}
          </div>
        </div>
        <div className="sr-card">
          <div className="sr-kpi-label">Top Customer</div>
          <div style={{ marginTop: 4, fontWeight: 600 }}>
            {payload.highlights.topCustomer
              ? `${payload.highlights.topCustomer.name} — ${formatMoney(payload.highlights.topCustomer.revenue, currency)} (${formatCount(payload.highlights.topCustomer.orders)} orders)`
              : "No customer orders recorded in this window."}
          </div>
        </div>
      </section>
    </div>
  );
}

function ForecastView(props: {
  readonly payload: SalesForecastPayload;
  readonly currency: string;
}) {
  const { payload, currency } = props;
  const maxVal = Math.max(
    1,
    payload.monthlySalesThreshold,
    ...payload.series.map((s) => s.revenue),
  );
  const firstProjected = payload.series.find((s) => s.kind === "projected") ?? null;
  const slopeTone: "positive" | "negative" | "neutral" =
    payload.monthlySlope > 0 ? "positive" : payload.monthlySlope < 0 ? "negative" : "neutral";

  return (
    <div className="sr-section-stack">
      <KpiGrid label="Forecast KPIs">
        <KpiCard
          label="Trailing Monthly Avg"
          value={formatMoney(payload.trailingAvgMonthlyRevenue, currency)}
          hint={`${payload.lookbackMonths}-month lookback`}
        />
        <KpiCard
          label={`Next Month (${firstProjected?.month ?? "Projected"})`}
          value={formatMoney(firstProjected?.revenue ?? 0, currency)}
          deltaText={`Trend ${payload.monthlySlope >= 0 ? "+" : ""}${formatMoney(payload.monthlySlope, currency)}/mo`}
          deltaTone={slopeTone}
        />
        <KpiCard
          label={`${payload.horizonMonths}-Mo Projected Total`}
          value={formatMoney(payload.projectedTotalRevenue, currency)}
          hint={`Confidence: ${payload.confidence}`}
        />
        <KpiCard
          label="Monthly Target"
          value={formatMoney(payload.monthlySalesThreshold, currency)}
          hint="Configured company threshold"
        />
      </KpiGrid>

      <figure className="sr-card" style={{ margin: 0 }}>
        <svg
          role="img"
          aria-label={`Monthly sales actuals and ${payload.horizonMonths}-month projection chart`}
          viewBox="0 0 640 180"
          style={{ width: "100%", height: "auto", display: "block" }}
        >
          {payload.series.map((pt, idx) => {
            const count = Math.max(1, payload.series.length);
            const slotW = 580 / count;
            const barW = Math.max(14, Math.min(44, slotW - 10));
            const x = 36 + idx * slotW + (slotW - barW) / 2;
            const barH = Math.max(4, Math.round((pt.revenue / maxVal) * 116));
            const y = 136 - barH;
            return (
              <g key={pt.month}>
                <rect
                  x={x}
                  y={y}
                  width={barW}
                  height={barH}
                  rx={4}
                  fill={pt.kind === "projected" ? "var(--sr-warning-text)" : "var(--sr-accent)"}
                  fillOpacity={pt.kind === "projected" ? 0.55 : 0.9}
                  stroke={pt.kind === "projected" ? "var(--sr-warning-text)" : "none"}
                  strokeDasharray={pt.kind === "projected" ? "4 2" : undefined}
                />
                <text
                  x={x + barW / 2}
                  y={154}
                  textAnchor="middle"
                  fontSize={10}
                  fill="var(--sr-text-muted)"
                >
                  {pt.month.slice(2)}
                </text>
              </g>
            );
          })}
          <line
            x1={24}
            x2={624}
            y1={136 - Math.round((payload.monthlySalesThreshold / maxVal) * 116)}
            y2={136 - Math.round((payload.monthlySalesThreshold / maxVal) * 116)}
            stroke="var(--sr-success-text)"
            strokeWidth={1.5}
            strokeDasharray="5 3"
          />
        </svg>
        <figcaption className="sr-subtitle" style={{ marginTop: 6 }}>
          Solid bars show actual monthly revenue; dashed bars show projected months; dashed green line indicates monthly target ({formatMoney(payload.monthlySalesThreshold, currency)}).
        </figcaption>
      </figure>

      <div className="sr-table-wrap">
        <table className="sr-table sr-responsive-table">
          <caption>Actual and projected monthly revenue schedule</caption>
          <thead>
            <tr>
              <th scope="col">Month</th>
              <th scope="col">Type</th>
              <th scope="col" className="sr-num">Orders</th>
              <th scope="col" className="sr-num">Revenue</th>
              <th scope="col">Target Status</th>
            </tr>
          </thead>
          <tbody>
            {payload.series.map((pt) => (
              <tr key={pt.month}>
                <td data-label="Month" className="sr-mono">{pt.month}</td>
                <td data-label="Type" style={{ textTransform: "capitalize" }}>{pt.kind}</td>
                <td data-label="Orders" className="sr-num">
                  {pt.orderCount === null ? "—" : formatCount(pt.orderCount)}
                </td>
                <td data-label="Revenue" className="sr-num">
                  {formatMoney(pt.revenue, currency)}
                </td>
                <td data-label="Target Status">
                  <span
                    className={`sr-badge ${pt.meetsTarget ? "sr-badge-confirmed" : "sr-badge-pending"}`}
                  >
                    {pt.meetsTarget ? "On Target" : "Below Target"}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
