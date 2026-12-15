import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { formatCount, formatMoney, useMcpWidget } from "./useMcpWidget.js";
import { WidgetShell } from "./widget-chrome.js";

type ReportStatus =
  | "running"
  | "awaiting_confirmation"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "failed"
  | "cancelled";

type McpTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

interface SalesReportSummary {
  currency: string;
  periodStart: string;
  periodEnd: string;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth: Array<{
    month: string;
    orderCount: number;
    totalUnits: number;
    totalRevenue: number;
  }>;
  byProduct: Array<{
    productId: string;
    sku: string;
    productName: string;
    orderCount: number;
    totalUnits: number;
    totalRevenue: number;
  }>;
  byCustomer: Array<{
    customerId: string;
    customerName: string;
    orderCount: number;
    totalUnits: number;
    totalRevenue: number;
  }>;
}

interface SalesReportRecord {
  orgId: string;
  reportId: string;
  workflowInstanceId: string;
  startedByUserId: string;
  requestId: string;
  periodStart: string;
  periodEnd: string;
  status: ReportStatus;
  currentStep: string;
  statusMessage?: string | null;
  estimatedOrders?: number;
  estimatedPages?: number;
  totalPages?: number;
  pagesScanned: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  currency: string;
  requireManagerApproval?: boolean;
  summary: SalesReportSummary | null;
  approvedByUserId: string | null;
  approvalNote: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  cancelledAt?: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
  isFinished: boolean;
}

interface TaskStatusPayload {
  report?: SalesReportRecord;
  reports?: SalesReportRecord[];
  workflowStatus?: { status: string; error?: string } | null;
  orgId?: string;
  tasksSupported?: boolean;
  workflowName?: string;
}

function toMcpTaskStatus(status: ReportStatus): McpTaskStatus {
  if (status === "awaiting_confirmation") return "input_required";
  if (status === "published") return "completed";
  if (status === "cancelled") return "cancelled";
  if (status === "failed" || status === "refused") return "failed";
  return "working";
}

function badgeClassForTaskStatus(taskStatus: McpTaskStatus): string {
  switch (taskStatus) {
    case "completed":
      return "sr-badge sr-badge-confirmed";
    case "input_required":
      return "sr-badge sr-badge-pending";
    case "cancelled":
    case "failed":
      return "sr-badge sr-badge-failed";
    default:
      return "sr-badge sr-badge-working";
  }
}

export function TaskStatusApp() {
  const widget = useMcpWidget<TaskStatusPayload>("Stockroom Task Status");
  const progressLabelId = useId();
  const noteInputId = useId();

  const [autoPoll, setAutoPoll] = useState(true);
  const [decisionNote, setDecisionNote] = useState("");
  const [liveStatus, setLiveStatus] = useState("");
  const [lastMilestone, setLastMilestone] = useState("");

  const activeReport = useMemo<SalesReportRecord | null>(() => {
    if (widget.data?.report) return widget.data.report;
    if (widget.data?.reports?.length) return widget.data.reports[0] ?? null;
    return null;
  }, [widget.data]);

  const recentReports = widget.data?.reports ?? [];
  const taskStatus: McpTaskStatus | null = activeReport
    ? toMcpTaskStatus(activeReport.status)
    : null;

  const progressStats = useMemo(() => {
    if (!activeReport) {
      return { indeterminate: true, value: undefined, max: 100, pctLabel: "Waiting" };
    }
    if (activeReport.status === "published") {
      return { indeterminate: false, value: 100, max: 100, pctLabel: "100%" };
    }
    if (activeReport.status === "awaiting_approval") {
      return { indeterminate: false, value: 90, max: 100, pctLabel: "90% (Approval)" };
    }
    const denom = Math.max(
      activeReport.totalPages ?? 0,
      activeReport.estimatedPages ?? 0,
      activeReport.pagesScanned,
    );
    if (
      activeReport.status === "awaiting_confirmation" ||
      activeReport.pagesScanned === 0 ||
      denom <= 0
    ) {
      return {
        indeterminate: true,
        value: undefined,
        max: 100,
        pctLabel:
          activeReport.status === "awaiting_confirmation" ? "Paused (Confirmation)" : "In progress",
      };
    }
    const pct = Math.min(95, Math.max(10, Math.round((activeReport.pagesScanned / denom) * 90)));
    return {
      indeterminate: false,
      value: pct,
      max: 100,
      pctLabel: `${activeReport.pagesScanned}/${denom} pages (${pct}%)`,
    };
  }, [activeReport]);

  useEffect(() => {
    if (!activeReport) return;
    const summaryLine =
      activeReport.statusMessage ||
      `Task ${activeReport.reportId} is ${toMcpTaskStatus(activeReport.status)} (${activeReport.pagesScanned} pages, ${activeReport.totalOrders} orders).`;
    if (summaryLine !== lastMilestone) {
      setLastMilestone(summaryLine);
      setLiveStatus(summaryLine);
    }
  }, [activeReport, lastMilestone]);

  const refreshReport = useCallback(
    async (targetReportId?: string) => {
      const args = targetReportId
        ? { reportId: targetReportId }
        : activeReport
          ? { reportId: activeReport.reportId }
          : { limit: 10 };
      const res = await widget.runServerTool<TaskStatusPayload>("get_report_status", args);
      if (res.ok) {
        widget.setData(res.data);
      }
    },
    [activeReport, widget],
  );

  // Automatically poll active non-paused tasks every 2 seconds using standard callServerTool.
  useEffect(() => {
    if (
      !autoPoll ||
      !widget.isConnected ||
      !activeReport ||
      activeReport.isFinished ||
      activeReport.status === "awaiting_confirmation" ||
      activeReport.status === "awaiting_approval"
    ) {
      return;
    }

    const timer = window.setTimeout(() => {
      void refreshReport(activeReport.reportId);
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [activeReport, autoPoll, refreshReport, widget.isConnected]);

  const handleLargeScopeDecision = async (confirmed: boolean) => {
    if (!activeReport) return;
    const trimmedNote = decisionNote.trim();
    const res = await widget.runServerTool("confirm_large_report", {
      reportId: activeReport.reportId,
      confirmed,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    });
    if (res.ok) {
      setDecisionNote("");
      setLiveStatus(
        confirmed
          ? `Confirmation sent for task ${activeReport.reportId}; resuming order scan.`
          : `Declined large-scope scan for task ${activeReport.reportId}.`,
      );
      window.setTimeout(() => {
        void refreshReport(activeReport.reportId);
      }, 600);
    }
  };

  const handleManagerApproval = async (approved: boolean) => {
    if (!activeReport) return;
    const trimmedNote = decisionNote.trim();
    const res = await widget.runServerTool("approve_report", {
      reportId: activeReport.reportId,
      approved,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    });
    if (res.ok) {
      setDecisionNote("");
      setLiveStatus(
        approved
          ? `Approval sent for report ${activeReport.reportId}; publishing.`
          : `Rejection sent for report ${activeReport.reportId}.`,
      );
      window.setTimeout(() => {
        void refreshReport(activeReport.reportId);
      }, 800);
    }
  };

  const handleCancelTask = async () => {
    if (!activeReport) return;
    const res = await widget.runServerTool<{ cancelled?: boolean }>("cancel_report", {
      reportId: activeReport.reportId,
      reason: "Cancelled from TaskStatus widget.",
    });
    if (res.ok) {
      setLiveStatus(`Task ${activeReport.reportId} cancelled.`);
      await refreshReport(activeReport.reportId);
    }
  };

  const currency = activeReport?.currency ?? "PKR";

  return (
    <WidgetShell
      title="Stockroom Task Status"
      subtitle="Durable sales report progress backed by Cloudflare Workflows and the MCP Tasks lifecycle."
      orgId={activeReport?.orgId ?? widget.data?.orgId}
      currency={activeReport ? currency : undefined}
      isConnected={widget.isConnected}
      connectError={widget.connectError}
      toolError={widget.toolError}
      hasData={Boolean(widget.data)}
      loadingLabel="Loading durable task state…"
    >
      <div className="sr-section-stack">
        {activeReport && taskStatus ? (
          <>
            <section className="sr-card sr-progress-wrap" aria-labelledby={progressLabelId}>
              <div className="sr-progress-header">
                <div>
                  <div id={progressLabelId} className="sr-label" style={{ marginBottom: 2 }}>
                    Task <span className="sr-pill-mono">{activeReport.reportId}</span> ({activeReport.periodStart} to {activeReport.periodEnd})
                  </div>
                  <div className="sr-hint" style={{ margin: 0 }}>
                    Workflow step: <span className="sr-pill-mono">{activeReport.currentStep}</span>
                    {widget.data?.workflowStatus?.status
                      ? ` · CF Workflow: ${widget.data.workflowStatus.status}`
                      : ""}
                  </div>
                </div>
                <div className="sr-pill-row">
                  <span className={badgeClassForTaskStatus(taskStatus)}>
                    {taskStatus.replace("_", " ")}
                  </span>
                  <span className="sr-pill">{progressStats.pctLabel}</span>
                </div>
              </div>

              {progressStats.indeterminate ? (
                <progress
                  className="sr-progress"
                  aria-labelledby={progressLabelId}
                  data-status={taskStatus}
                />
              ) : (
                <progress
                  className="sr-progress"
                  aria-labelledby={progressLabelId}
                  value={progressStats.value}
                  max={progressStats.max}
                  data-status={taskStatus}
                />
              )}

              <div role="status" aria-live="polite" className="sr-hint" style={{ margin: 0 }}>
                {liveStatus || activeReport.statusMessage || "Task registered."}
              </div>

              <div className="sr-actions-row">
                <button
                  type="button"
                  className="sr-btn"
                  disabled={widget.busy}
                  onClick={() => void refreshReport(activeReport.reportId)}
                >
                  {widget.busy ? "Refreshing…" : "Refresh status"}
                </button>
                {!activeReport.isFinished ? (
                  <button
                    type="button"
                    className={`sr-btn ${autoPoll ? "sr-btn-active" : ""}`}
                    onClick={() => setAutoPoll((prev) => !prev)}
                  >
                    Auto-poll: {autoPoll ? "On" : "Off"}
                  </button>
                ) : null}
                {!activeReport.isFinished ? (
                  <button
                    type="button"
                    className="sr-btn"
                    disabled={widget.busy}
                    onClick={() => void handleCancelTask()}
                  >
                    Cancel task
                  </button>
                ) : null}
              </div>
            </section>

            <section className="sr-kpi-grid" aria-label="Task metrics">
              <div className="sr-kpi-card">
                <div className="sr-kpi-label">Orders scanned</div>
                <div className="sr-kpi-value">{formatCount(activeReport.totalOrders)}</div>
              </div>
              <div className="sr-kpi-card">
                <div className="sr-kpi-label">Units</div>
                <div className="sr-kpi-value">{formatCount(activeReport.totalUnits)}</div>
              </div>
              <div className="sr-kpi-card">
                <div className="sr-kpi-label">Revenue</div>
                <div className="sr-kpi-value">{formatMoney(activeReport.totalRevenue, currency)}</div>
              </div>
              <div className="sr-kpi-card">
                <div className="sr-kpi-label">Pages</div>
                <div className="sr-kpi-value">
                  {formatCount(activeReport.pagesScanned)} /{" "}
                  {formatCount(
                    Math.max(
                      activeReport.totalPages ?? 0,
                      activeReport.estimatedPages ?? 0,
                      activeReport.pagesScanned,
                    ),
                  )}
                </div>
              </div>
            </section>

            {activeReport.status === "awaiting_confirmation" ? (
              <section className="sr-card sr-section-stack" aria-label="Large scope confirmation">
                <div className="sr-banner sr-banner-warning">
                  <strong>Input Required (&gt; 1 year window):</strong>{" "}
                  {activeReport.statusMessage ||
                    `Estimated ${formatCount(activeReport.estimatedOrders ?? 0)} order(s) across ${formatCount(activeReport.estimatedPages ?? 1)} page(s). Confirm to continue scanning.`}
                </div>
                <div>
                  <label htmlFor={noteInputId} className="sr-label">
                    Optional confirmation note
                  </label>
                  <input
                    id={noteInputId}
                    type="text"
                    className="sr-input"
                    maxLength={280}
                    value={decisionNote}
                    onChange={(e) => setDecisionNote(e.target.value)}
                    placeholder="e.g. Verified Q1-Q4 fiscal audit window"
                  />
                </div>
                <div className="sr-actions-row">
                  <button
                    type="button"
                    className="sr-btn sr-btn-primary"
                    disabled={widget.busy}
                    onClick={() => void handleLargeScopeDecision(true)}
                  >
                    Confirm &amp; scan orders
                  </button>
                  <button
                    type="button"
                    className="sr-btn"
                    disabled={widget.busy}
                    onClick={() => void handleLargeScopeDecision(false)}
                  >
                    Decline &amp; cancel
                  </button>
                </div>
              </section>
            ) : null}

            {activeReport.status === "awaiting_approval" ? (
              <section className="sr-card sr-section-stack" aria-label="Manager approval">
                <div className="sr-banner sr-banner-info">
                  <strong>Manager Approval Needed:</strong> Summary is ready (
                  {formatCount(activeReport.totalOrders)} order(s),{" "}
                  {formatMoney(activeReport.totalRevenue, currency)}). An admin or owner can publish or reject below.
                </div>
                <div>
                  <label htmlFor={noteInputId} className="sr-label">
                    Review note (optional)
                  </label>
                  <input
                    id={noteInputId}
                    type="text"
                    className="sr-input"
                    maxLength={280}
                    value={decisionNote}
                    onChange={(e) => setDecisionNote(e.target.value)}
                    placeholder="e.g. Approved for monthly leadership deck"
                  />
                </div>
                <div className="sr-actions-row">
                  <button
                    type="button"
                    className="sr-btn sr-btn-primary"
                    disabled={widget.busy}
                    onClick={() => void handleManagerApproval(true)}
                  >
                    Approve &amp; publish
                  </button>
                  <button
                    type="button"
                    className="sr-btn"
                    disabled={widget.busy}
                    onClick={() => void handleManagerApproval(false)}
                  >
                    Reject report
                  </button>
                </div>
              </section>
            ) : null}

            {activeReport.failureReason ? (
              <div role="status" className="sr-banner sr-banner-error">
                {activeReport.failureReason}
              </div>
            ) : null}

            {activeReport.summary ? (
              <section className="sr-section-stack" aria-label="Completed sales report summary">
                {activeReport.summary.byMonth.length > 0 ? (
                  <div className="sr-table-wrap">
                    <table className="sr-table sr-responsive-table">
                      <caption className="sr-hint" style={{ padding: "8px 12px 0", textAlign: "left" }}>
                        Monthly Sales Breakdown ({activeReport.periodStart} to {activeReport.periodEnd})
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Month</th>
                          <th scope="col" className="sr-num">Orders</th>
                          <th scope="col" className="sr-num">Units</th>
                          <th scope="col" className="sr-num">Revenue</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeReport.summary.byMonth.map((m) => (
                          <tr key={m.month}>
                            <td data-label="Month" className="sr-pill-mono">{m.month}</td>
                            <td data-label="Orders" className="sr-num">{formatCount(m.orderCount)}</td>
                            <td data-label="Units" className="sr-num">{formatCount(m.totalUnits)}</td>
                            <td data-label="Revenue" className="sr-num">
                              {formatMoney(m.totalRevenue, activeReport.summary?.currency ?? currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="sr-banner sr-banner-info">
                    Completed with 0 matching non-cancelled orders in {activeReport.periodStart}..
                    {activeReport.periodEnd}.
                  </div>
                )}

                {activeReport.summary.byProduct.length > 0 ? (
                  <div className="sr-table-wrap">
                    <table className="sr-table sr-responsive-table">
                      <caption className="sr-hint" style={{ padding: "8px 12px 0", textAlign: "left" }}>
                        Top Products in Report Window
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">SKU</th>
                          <th scope="col">Product</th>
                          <th scope="col" className="sr-num">Orders</th>
                          <th scope="col" className="sr-num">Units</th>
                          <th scope="col" className="sr-num">Revenue</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeReport.summary.byProduct.slice(0, 10).map((p) => (
                          <tr key={p.productId}>
                            <td data-label="SKU" className="sr-pill-mono">{p.sku}</td>
                            <td data-label="Product">{p.productName}</td>
                            <td data-label="Orders" className="sr-num">{formatCount(p.orderCount)}</td>
                            <td data-label="Units" className="sr-num">{formatCount(p.totalUnits)}</td>
                            <td data-label="Revenue" className="sr-num">
                              {formatMoney(p.totalRevenue, activeReport.summary?.currency ?? currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </section>
            ) : null}
          </>
        ) : null}

        {recentReports.length > 0 ? (
          <div className="sr-table-wrap">
            <table className="sr-table sr-responsive-table">
              <caption className="sr-hint" style={{ padding: "8px 12px 0", textAlign: "left" }}>
                Recent Company Report Tasks
              </caption>
              <thead>
                <tr>
                  <th scope="col">Task ID</th>
                  <th scope="col">Window</th>
                  <th scope="col">Task Status</th>
                  <th scope="col" className="sr-num">Orders</th>
                  <th scope="col" className="sr-num">Revenue</th>
                  <th scope="col">Inspect</th>
                </tr>
              </thead>
              <tbody>
                {recentReports.map((r) => {
                  const mapped = toMcpTaskStatus(r.status);
                  return (
                    <tr key={r.reportId}>
                      <td data-label="Task ID" className="sr-pill-mono">{r.reportId}</td>
                      <td data-label="Window">{r.periodStart}..{r.periodEnd}</td>
                      <td data-label="Task Status">
                        <span className={badgeClassForTaskStatus(mapped)}>
                          {mapped.replace("_", " ")}
                        </span>
                      </td>
                      <td data-label="Orders" className="sr-num">{formatCount(r.totalOrders)}</td>
                      <td data-label="Revenue" className="sr-num">
                        {formatMoney(r.totalRevenue, r.currency)}
                      </td>
                      <td data-label="Inspect">
                        <button
                          type="button"
                          className="sr-btn"
                          disabled={widget.busy}
                          onClick={() => void refreshReport(r.reportId)}
                        >
                          Open
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}

        {!activeReport && recentReports.length === 0 ? (
          <div className="sr-banner sr-banner-info">
            No sales report tasks found for this company yet. Start one with{" "}
            <span className="sr-pill-mono">generate_sales_report</span>.
          </div>
        ) : null}
      </div>
    </WidgetShell>
  );
}
