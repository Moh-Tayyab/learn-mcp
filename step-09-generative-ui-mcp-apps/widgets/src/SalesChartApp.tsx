import { useState } from "react";
import { formatCount, formatMoney, useMcpWidget } from "./useMcpWidget.js";
import { WidgetShell } from "./widget-chrome.js";

type GroupBy = "category" | "product" | "month";

interface SalesSummaryGroup {
  key: string;
  label: string;
  orderCount: number;
  totalUnits: number;
  totalRevenue: number;
}

interface SalesSummaryPayload {
  groupBy: GroupBy;
  totals: {
    orderCount: number;
    totalUnits: number;
    totalRevenue: number;
  };
  groups: SalesSummaryGroup[];
  currency?: string;
  orgId?: string;
  tier?: string;
}

const GROUP_OPTIONS: ReadonlyArray<{ value: GroupBy; label: string }> = [
  { value: "category", label: "Category" },
  { value: "product", label: "Product" },
  { value: "month", label: "Month" },
];

export function SalesChartApp() {
  const widget = useMcpWidget<SalesSummaryPayload>("Stockroom Sales Chart");
  const [metric, setMetric] = useState<"revenue" | "units">("revenue");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const summary = widget.data;
  const currency = summary?.currency ?? "PKR";
  const groupBy = summary?.groupBy ?? "category";
  const groups = summary?.groups ?? [];

  const reloadSummary = async (opts: { groupBy: GroupBy; fromDate: string; toDate: string }) => {
    const args: Record<string, unknown> = { groupBy: opts.groupBy };
    if (opts.fromDate) args.fromDate = opts.fromDate;
    if (opts.toDate) args.toDate = opts.toDate;
    const res = await widget.runServerTool<SalesSummaryPayload>("get_sales_summary", args);
    if (res.ok) {
      widget.setData(res.data);
      setSelectedKey(null);
    }
  };

  const chartGroups = groups.slice(0, 12);
  const maxVal = Math.max(
    1,
    ...chartGroups.map((g) => (metric === "revenue" ? g.totalRevenue : g.totalUnits)),
  );
  const totalMetric = Math.max(
    1,
    metric === "revenue" ? (summary?.totals.totalRevenue ?? 0) : (summary?.totals.totalUnits ?? 0),
  );

  const rowHeight = 36;
  const topPad = 14;
  const labelWidth = 170;
  const barMaxWidth = 265;
  const svgWidth = 680;
  const svgHeight = Math.max(96, topPad + chartGroups.length * rowHeight + 14);
  const activeGroup = groups.find((g) => g.key === selectedKey) ?? null;

  return (
    <WidgetShell
      title="Sales Breakdown"
      subtitle="Non-cancelled revenue and unit totals grouped cleanly by category, product, or month."
      orgId={summary?.orgId}
      tier={summary?.tier}
      currency={currency}
      isConnected={widget.isConnected}
      connectError={widget.connectError}
      toolError={widget.toolError}
      loadingLabel="Loading sales summary…"
      hasData={summary !== null}
    >
      {summary ? (
        <>
          <section className="sr-kpi-grid" aria-label="Headline KPIs">
            <div className="sr-kpi-card">
              <div className="sr-kpi-label">Active Orders</div>
              <div className="sr-kpi-value">{formatCount(summary.totals.orderCount)}</div>
            </div>
            <div className="sr-kpi-card">
              <div className="sr-kpi-label">Units Sold</div>
              <div className="sr-kpi-value">{formatCount(summary.totals.totalUnits)}</div>
            </div>
            <div className="sr-kpi-card">
              <div className="sr-kpi-label">Total Revenue</div>
              <div className="sr-kpi-value">
                {formatMoney(summary.totals.totalRevenue, currency)}
              </div>
            </div>
          </section>

          <section className="sr-toolbar" aria-label="Chart controls">
            <div className="sr-pill-row" role="group" aria-label="Group dimension">
              {GROUP_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={groupBy === opt.value}
                  disabled={widget.busy}
                  className={`sr-btn ${groupBy === opt.value ? "sr-btn-active" : ""}`}
                  onClick={() => void reloadSummary({ groupBy: opt.value, fromDate, toDate })}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="sr-pill-row" role="group" aria-label="Chart metric">
              <button
                type="button"
                aria-pressed={metric === "revenue"}
                className={`sr-btn ${metric === "revenue" ? "sr-btn-active" : ""}`}
                onClick={() => setMetric("revenue")}
              >
                Revenue
              </button>
              <button
                type="button"
                aria-pressed={metric === "units"}
                className={`sr-btn ${metric === "units" ? "sr-btn-active" : ""}`}
                onClick={() => setMetric("units")}
              >
                Units
              </button>
            </div>

            <div className="sr-pill-row" style={{ marginLeft: "auto" }}>
              <label className="sr-sr-only" htmlFor="sales-from-date">
                From date
              </label>
              <input
                id="sales-from-date"
                type="date"
                className="sr-input"
                style={{ width: 132 }}
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                aria-label="From date"
              />
              <label className="sr-sr-only" htmlFor="sales-to-date">
                To date
              </label>
              <input
                id="sales-to-date"
                type="date"
                className="sr-input"
                style={{ width: 132 }}
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                aria-label="To date"
              />
              <button
                type="button"
                className="sr-btn"
                disabled={widget.busy}
                onClick={() => void reloadSummary({ groupBy, fromDate, toDate })}
              >
                Apply
              </button>
              {fromDate || toDate ? (
                <button
                  type="button"
                  className="sr-btn"
                  disabled={widget.busy}
                  onClick={() => {
                    setFromDate("");
                    setToDate("");
                    void reloadSummary({ groupBy, fromDate: "", toDate: "" });
                  }}
                >
                  Reset
                </button>
              ) : null}
            </div>
          </section>

          <section className="sr-card" aria-label="Sales horizontal bar chart">
            {chartGroups.length === 0 ? (
              <p className="sr-subtitle">No active sales data matches this date window.</p>
            ) : (
              <svg
                viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                width="100%"
                role="img"
                aria-labelledby="sales-svg-title"
                style={{ display: "block", overflow: "visible" }}
              >
                <title id="sales-svg-title">
                  Sales {metric} grouped by {groupBy}
                </title>
                {chartGroups.map((group, idx) => {
                  const val = metric === "revenue" ? group.totalRevenue : group.totalUnits;
                  const barW = Math.max(4, Math.round((val / maxVal) * barMaxWidth));
                  const pct = ((val / totalMetric) * 100).toFixed(1);
                  const y = topPad + idx * rowHeight;
                  const shortLabel =
                    group.label.length > 24 ? `${group.label.slice(0, 23)}…` : group.label;
                  const valueText =
                    metric === "revenue"
                      ? `${formatMoney(group.totalRevenue, currency)} (${pct}%)`
                      : `${formatCount(group.totalUnits)} units (${pct}%)`;
                  const isActive = selectedKey === group.key;

                  return (
                    <g
                      key={group.key}
                      style={{ cursor: "pointer" }}
                      onClick={() => setSelectedKey(isActive ? null : group.key)}
                    >
                      <title>
                        {group.label}: {formatCount(group.orderCount)} orders,{" "}
                        {formatCount(group.totalUnits)} units,{" "}
                        {formatMoney(group.totalRevenue, currency)} ({pct}%)
                      </title>
                      <text
                        x={0}
                        y={y + 18}
                        fontSize="12"
                        fontWeight={isActive ? "700" : "500"}
                        fill="var(--sr-text)"
                      >
                        {shortLabel}
                      </text>
                      <rect
                        x={labelWidth}
                        y={y + 5}
                        width={barMaxWidth}
                        height={18}
                        rx={4}
                        fill="var(--sr-surface-alt)"
                      />
                      <rect
                        x={labelWidth}
                        y={y + 5}
                        width={barW}
                        height={18}
                        rx={4}
                        fill={isActive ? "var(--sr-success-text)" : "var(--sr-accent)"}
                      />
                      <text
                        x={labelWidth + barMaxWidth + 10}
                        y={y + 18}
                        fontSize="12"
                        fill="var(--sr-text-muted)"
                      >
                        {valueText}
                      </text>
                    </g>
                  );
                })}
              </svg>
            )}

            {activeGroup ? (
              <div className="sr-banner sr-banner-info" style={{ marginTop: 10 }}>
                <strong>{activeGroup.label}</strong> (<span className="sr-mono">{activeGroup.key}</span>):{" "}
                {formatCount(activeGroup.orderCount)} order(s), {formatCount(activeGroup.totalUnits)}{" "}
                unit(s), {formatMoney(activeGroup.totalRevenue, currency)}
              </div>
            ) : null}
          </section>

          <div className="sr-table-wrap" tabIndex={0} role="region" aria-labelledby="sales-table-caption">
            <table className="sr-table sr-responsive-table">
              <caption id="sales-table-caption">
                Full breakdown by {groupBy} ({groups.length} group(s))
              </caption>
              <thead>
                <tr>
                  <th scope="col">{groupBy === "product" ? "Product" : groupBy === "month" ? "Month" : "Category"}</th>
                  <th scope="col">Key</th>
                  <th scope="col" className="sr-num">
                    Orders
                  </th>
                  <th scope="col" className="sr-num">
                    Units
                  </th>
                  <th scope="col" className="sr-num">
                    Revenue
                  </th>
                  <th scope="col" className="sr-num">
                    Share
                  </th>
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => {
                  const share =
                    summary.totals.totalRevenue > 0
                      ? `${((g.totalRevenue / summary.totals.totalRevenue) * 100).toFixed(1)}%`
                      : "0.0%";
                  return (
                    <tr key={g.key}>
                      <td data-label="Group">
                        <strong>{g.label}</strong>
                      </td>
                      <td data-label="Key" className="sr-mono">
                        {g.key}
                      </td>
                      <td data-label="Orders" className="sr-num">
                        {formatCount(g.orderCount)}
                      </td>
                      <td data-label="Units" className="sr-num">
                        {formatCount(g.totalUnits)}
                      </td>
                      <td data-label="Revenue" className="sr-num">
                        {formatMoney(g.totalRevenue, currency)}
                      </td>
                      <td data-label="Share" className="sr-num">
                        {share}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </WidgetShell>
  );
}
