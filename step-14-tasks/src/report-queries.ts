import type { QueryResultRow, SqlExecutor } from "./db.js";
import { getTenantCurrency } from "./sales-queries.js";
import { type TenantContext, isAdminRole } from "./tenant.js";

export type SalesReportStatus =
  | "running"
  | "awaiting_confirmation"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "failed"
  | "cancelled";

export type MonthlyBreakdownEntry = {
  month: string;
  orderCount: number;
  totalUnits: number;
  totalRevenue: number;
};

export type ProductBreakdownEntry = {
  productId: string;
  sku: string;
  productName: string;
  orderCount: number;
  totalUnits: number;
  totalRevenue: number;
};

export type CustomerBreakdownEntry = {
  customerId: string;
  customerName: string;
  orderCount: number;
  totalUnits: number;
  totalRevenue: number;
};

export type SalesReportSummary = {
  currency: string;
  periodStart: string;
  periodEnd: string;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth: MonthlyBreakdownEntry[];
  byProduct: ProductBreakdownEntry[];
  byCustomer: CustomerBreakdownEntry[];
};

export type SalesReportCursor = {
  orderDate: string;
  orderId: string;
};

export type SalesReportPageAggregate = {
  pageNumber: number;
  nextCursor: SalesReportCursor | null;
  hasMore: boolean;
  currency: string;
  orderCount: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth: MonthlyBreakdownEntry[];
  byProduct: ProductBreakdownEntry[];
  byCustomer: CustomerBreakdownEntry[];
};

export interface SalesReportRecord {
  orgId: string;
  reportId: string;
  workflowInstanceId: string;
  startedByUserId: string;
  requestId: string;
  periodStart: string;
  periodEnd: string;
  status: SalesReportStatus;
  currentStep: string;
  statusMessage: string | null;
  estimatedOrders: number;
  estimatedPages: number;
  totalPages: number;
  pagesScanned: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  currency: string;
  requireManagerApproval: boolean;
  inputRequestKey: string | null;
  inputRequests: Record<string, unknown> | null;
  inputResponse: Record<string, unknown> | null;
  ttlMs: number;
  summary: SalesReportSummary | null;
  approvedByUserId: string | null;
  approvalNote: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  cancelledAt: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
  isFinished: boolean;
}

function roundMoney(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function toInt(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : 0;
}

function toNumber(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? roundMoney(num) : 0;
}

function parseSummaryJson(raw: unknown): SalesReportSummary | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as SalesReportSummary;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object") {
    return raw as SalesReportSummary;
  }
  return null;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

interface RawReportRow extends QueryResultRow {
  org_id: string;
  report_id: string;
  workflow_instance_id: string;
  started_by_user_id: string;
  request_id: string;
  period_start: string;
  period_end: string;
  status: SalesReportStatus;
  current_step: string;
  status_message: string | null;
  estimated_orders: unknown;
  estimated_pages: unknown;
  total_pages: unknown;
  pages_scanned: unknown;
  total_orders: unknown;
  total_units: unknown;
  total_revenue: unknown;
  currency: string;
  require_manager_approval: boolean | null;
  input_request_key: string | null;
  input_request_json: unknown;
  input_response_json: unknown;
  ttl_ms: unknown;
  summary_json: unknown;
  approved_by_user_id: string | null;
  approval_note: string | null;
  approved_at: string | null;
  published_at: string | null;
  cancelled_at: string | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
}

function mapReportRow(row: RawReportRow): SalesReportRecord {
  const ttlRaw = toInt(row.ttl_ms);
  return {
    orgId: row.org_id,
    reportId: row.report_id,
    workflowInstanceId: row.workflow_instance_id,
    startedByUserId: row.started_by_user_id,
    requestId: row.request_id,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    status: row.status,
    currentStep: row.current_step,
    statusMessage: row.status_message ?? null,
    estimatedOrders: toInt(row.estimated_orders),
    estimatedPages: toInt(row.estimated_pages),
    totalPages: toInt(row.total_pages),
    pagesScanned: toInt(row.pages_scanned),
    totalOrders: toInt(row.total_orders),
    totalUnits: toInt(row.total_units),
    totalRevenue: toNumber(row.total_revenue),
    currency: row.currency,
    requireManagerApproval: row.require_manager_approval ?? true,
    inputRequestKey: row.input_request_key ?? null,
    inputRequests: parseJsonRecord(row.input_request_json),
    inputResponse: parseJsonRecord(row.input_response_json),
    ttlMs: ttlRaw > 0 ? ttlRaw : 86_400_000,
    summary: parseSummaryJson(row.summary_json),
    approvedByUserId: row.approved_by_user_id ?? null,
    approvalNote: row.approval_note ?? null,
    approvedAt: row.approved_at ?? null,
    publishedAt: row.published_at ?? null,
    cancelledAt: row.cancelled_at ?? null,
    failureReason: row.failure_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    isFinished:
      row.status === "published" ||
      row.status === "refused" ||
      row.status === "failed" ||
      row.status === "cancelled",
  };
}

const REPORT_SELECT_COLUMNS = `
  org_id,
  report_id,
  workflow_instance_id,
  started_by_user_id,
  request_id,
  to_char(period_start, 'YYYY-MM-DD') AS period_start,
  to_char(period_end, 'YYYY-MM-DD') AS period_end,
  status,
  current_step,
  status_message,
  estimated_orders,
  estimated_pages,
  total_pages,
  pages_scanned,
  total_orders,
  total_units,
  total_revenue,
  currency,
  require_manager_approval,
  input_request_key,
  input_request_json,
  input_response_json,
  ttl_ms,
  summary_json,
  approved_by_user_id,
  approval_note,
  CASE WHEN approved_at IS NULL THEN NULL ELSE to_char(approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS approved_at,
  CASE WHEN published_at IS NULL THEN NULL ELSE to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS published_at,
  CASE WHEN cancelled_at IS NULL THEN NULL ELSE to_char(cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS cancelled_at,
  failure_reason,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
`;

/**
 * Idempotently create or load a `sales_reports` record when a workflow starts
 * (or retries its initial step) inside the tenant's Forced-RLS transaction.
 */
export async function initSalesReportInTx(
  tx: SqlExecutor,
  tenant: TenantContext,
  input: {
    reportId: string;
    workflowInstanceId: string;
    requestId: string;
    periodStart: string;
    periodEnd: string;
    currentStep?: string;
    statusMessage?: string;
    requireManagerApproval?: boolean;
    ttlMs?: number;
  },
): Promise<SalesReportRecord> {
  const currency = await getTenantCurrency(tx, tenant);
  const requireManagerApproval = input.requireManagerApproval ?? true;
  const ttlMs = input.ttlMs ?? 86_400_000;
  const statusMessage =
    input.statusMessage ??
    `Queued sales report ${input.periodStart}..${input.periodEnd} for company ${tenant.orgId}.`;
  await tx.query(
    `INSERT INTO public.sales_reports (
       org_id, report_id, workflow_instance_id, started_by_user_id, request_id,
       period_start, period_end, status, current_step, status_message, currency,
       require_manager_approval, ttl_ms
     )
     VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, 'running', $8, $9, $10, $11, $12)
     ON CONFLICT (org_id, report_id) DO NOTHING`,
    [
      tenant.orgId,
      input.reportId,
      input.workflowInstanceId,
      tenant.userId,
      input.requestId,
      input.periodStart,
      input.periodEnd,
      input.currentStep ?? "initialized",
      statusMessage,
      currency,
      requireManagerApproval,
      ttlMs,
    ],
  );

  const res = await tx.query<RawReportRow>(
    `SELECT ${REPORT_SELECT_COLUMNS}
     FROM public.sales_reports
     WHERE org_id = $1 AND report_id = $2
     LIMIT 1`,
    [tenant.orgId, input.reportId],
  );
  if (!res.rows[0]) {
    throw new Error(`Failed to initialize sales report ${input.reportId}.`);
  }
  return mapReportRow(res.rows[0]);
}

export async function estimateSalesReportScopeInTx(
  tx: SqlExecutor,
  tenant: TenantContext,
  input: {
    reportId: string;
    periodStart: string;
    periodEnd: string;
    pageSize: number;
  },
): Promise<{ estimatedOrders: number; estimatedPages: number }> {
  const countRes = await tx.query<{ cnt: unknown }>(
    `SELECT COUNT(*)::int AS cnt
     FROM public.orders o
     WHERE o.org_id = $1
       AND o.order_date >= $2::date
       AND o.order_date <= $3::date
       AND o.status <> 'cancelled'`,
    [tenant.orgId, input.periodStart, input.periodEnd],
  );
  const estimatedOrders = toInt(countRes.rows[0]?.cnt ?? 0);
  const estimatedPages = Math.max(1, Math.ceil(estimatedOrders / Math.max(1, input.pageSize)));
  const statusMessage = `Estimated ${estimatedOrders} non-cancelled order(s) across ${estimatedPages} page(s) (${input.periodStart}..${input.periodEnd}).`;
  await tx.query(
    `UPDATE public.sales_reports
     SET estimated_orders = $3,
         estimated_pages = $4,
         total_pages = $4,
         current_step = 'estimate-report-scope',
         status_message = $5,
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2`,
    [tenant.orgId, input.reportId, estimatedOrders, estimatedPages, statusMessage],
  );
  return { estimatedOrders, estimatedPages };
}

export async function setReportAwaitingConfirmationInTx(
  tx: SqlExecutor,
  orgId: string,
  reportId: string,
  input: {
    statusMessage: string;
    inputRequestKey: string;
    inputRequests: Record<string, unknown>;
  },
): Promise<SalesReportRecord | null> {
  await tx.query(
    `UPDATE public.sales_reports
     SET status = 'awaiting_confirmation',
         current_step = 'wait-for-large-scope-confirm',
         status_message = $3,
         input_request_key = $4,
         input_request_json = $5::jsonb,
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2
       AND status IN ('running', 'awaiting_confirmation')`,
    [
      orgId,
      reportId,
      input.statusMessage,
      input.inputRequestKey,
      JSON.stringify(input.inputRequests),
    ],
  );
  return getSalesReportByIdInternal(tx, orgId, reportId);
}

export async function recordLargeScopeConfirmationInTx(
  tx: SqlExecutor,
  orgId: string,
  reportId: string,
  input: {
    statusMessage: string;
    inputResponse: Record<string, unknown>;
  },
): Promise<SalesReportRecord | null> {
  await tx.query(
    `UPDATE public.sales_reports
     SET status = 'running',
         current_step = 'scan-orders-confirmed',
         status_message = $3,
         input_response_json = $4::jsonb,
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2
       AND status IN ('running', 'awaiting_confirmation')`,
    [orgId, reportId, input.statusMessage, JSON.stringify(input.inputResponse)],
  );
  return getSalesReportByIdInternal(tx, orgId, reportId);
}

/**
 * Read one deterministic keyset-ordered page of non-cancelled orders in
 * `[periodStart, periodEnd]` and compute partial monthly/product/customer totals.
 */
export async function scanSalesReportOrdersPageInTx(
  tx: SqlExecutor,
  tenant: TenantContext,
  input: {
    reportId: string;
    periodStart: string;
    periodEnd: string;
    pageNumber: number;
    pageSize: number;
    afterCursor: SalesReportCursor | null;
    priorTotals: {
      totalOrders: number;
      totalUnits: number;
      totalRevenue: number;
    };
  },
): Promise<SalesReportPageAggregate> {
  const currency = await getTenantCurrency(tx, tenant);
  const values: unknown[] = [tenant.orgId, input.periodStart, input.periodEnd];
  const conditions = [
    "o.org_id = $1",
    "o.order_date >= $2::date",
    "o.order_date <= $3::date",
    "o.status <> 'cancelled'",
  ];

  if (input.afterCursor) {
    values.push(input.afterCursor.orderDate, input.afterCursor.orderId);
    const dIdx = values.length - 1;
    const idIdx = values.length;
    conditions.push(
      `(o.order_date > $${dIdx}::date OR (o.order_date = $${dIdx}::date AND o.order_id > $${idIdx}))`,
    );
  }

  values.push(input.pageSize + 1);
  const limitIdx = values.length;

  const ordersRes = await tx.query<{
    order_id: string;
    order_date: string;
    customer_id: string;
    customer_name: string;
  }>(
    `SELECT
       o.order_id,
       to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
       o.customer_id,
       c.name AS customer_name
     FROM public.orders o
     JOIN public.customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY o.order_date ASC, o.order_id ASC
     LIMIT $${limitIdx}`,
    values,
  );

  const hasMore = ordersRes.rows.length > input.pageSize;
  const pageOrders = hasMore ? ordersRes.rows.slice(0, input.pageSize) : ordersRes.rows;

  const monthlyMap = new Map<string, MonthlyBreakdownEntry>();
  const productMap = new Map<string, ProductBreakdownEntry>();
  const customerMap = new Map<string, CustomerBreakdownEntry>();

  let pageUnits = 0;
  let pageRevenue = 0;

  if (pageOrders.length > 0) {
    const orderIds = pageOrders.map((o) => o.order_id);
    const itemsRes = await tx.query<{
      order_id: string;
      product_id: string;
      sku: string;
      product_name: string;
      quantity: unknown;
      unit_price: unknown;
    }>(
      `SELECT
         oi.order_id,
         oi.product_id,
         p.sku,
         p.name AS product_name,
         oi.quantity,
         oi.unit_price
       FROM public.order_items oi
       JOIN public.products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1 AND oi.order_id = ANY($2::text[])
       ORDER BY oi.order_id ASC, oi.line_no ASC`,
      [tenant.orgId, orderIds],
    );

    const itemsByOrder = new Map<string, typeof itemsRes.rows>();
    for (const item of itemsRes.rows) {
      const list = itemsByOrder.get(item.order_id) ?? [];
      list.push(item);
      itemsByOrder.set(item.order_id, list);
    }

    for (const order of pageOrders) {
      const month = order.order_date.slice(0, 7);
      const orderItems = itemsByOrder.get(order.order_id) ?? [];
      let orderUnits = 0;
      let orderRevenue = 0;
      const productsSeenInOrder = new Set<string>();

      for (const item of orderItems) {
        const qty = toInt(item.quantity);
        const price = toNumber(item.unit_price);
        const lineRevenue = roundMoney(qty * price);
        orderUnits += qty;
        orderRevenue = roundMoney(orderRevenue + lineRevenue);

        const existingProd = productMap.get(item.product_id) ?? {
          productId: item.product_id,
          sku: item.sku,
          productName: item.product_name,
          orderCount: 0,
          totalUnits: 0,
          totalRevenue: 0,
        };
        if (!productsSeenInOrder.has(item.product_id)) {
          existingProd.orderCount += 1;
          productsSeenInOrder.add(item.product_id);
        }
        existingProd.totalUnits += qty;
        existingProd.totalRevenue = roundMoney(existingProd.totalRevenue + lineRevenue);
        productMap.set(item.product_id, existingProd);
      }

      pageUnits += orderUnits;
      pageRevenue = roundMoney(pageRevenue + orderRevenue);

      const mEntry = monthlyMap.get(month) ?? {
        month,
        orderCount: 0,
        totalUnits: 0,
        totalRevenue: 0,
      };
      mEntry.orderCount += 1;
      mEntry.totalUnits += orderUnits;
      mEntry.totalRevenue = roundMoney(mEntry.totalRevenue + orderRevenue);
      monthlyMap.set(month, mEntry);

      const cEntry = customerMap.get(order.customer_id) ?? {
        customerId: order.customer_id,
        customerName: order.customer_name,
        orderCount: 0,
        totalUnits: 0,
        totalRevenue: 0,
      };
      cEntry.orderCount += 1;
      cEntry.totalUnits += orderUnits;
      cEntry.totalRevenue = roundMoney(cEntry.totalRevenue + orderRevenue);
      customerMap.set(order.customer_id, cEntry);
    }
  }

  const nextOrders = input.priorTotals.totalOrders + pageOrders.length;
  const nextUnits = input.priorTotals.totalUnits + pageUnits;
  const nextRevenue = roundMoney(input.priorTotals.totalRevenue + pageRevenue);
  const progressMessage = hasMore
    ? `Scanned page ${input.pageNumber} (${nextOrders} orders processed so far)...`
    : `Scanned ${input.pageNumber} page(s) (${nextOrders} orders); computing report summary...`;

  // Idempotent absolute progress assignment so step retries never double-count.
  await tx.query(
    `UPDATE public.sales_reports
     SET pages_scanned = GREATEST(pages_scanned, $3),
         total_pages = CASE WHEN $9::boolean THEN GREATEST(total_pages, $3) ELSE $3 END,
         total_orders = $4,
         total_units = $5,
         total_revenue = $6,
         current_step = $7,
         currency = $8,
         status_message = $10,
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2`,
    [
      tenant.orgId,
      input.reportId,
      input.pageNumber,
      nextOrders,
      nextUnits,
      nextRevenue,
      `scan-orders-page-${input.pageNumber}`,
      currency,
      hasMore,
      progressMessage,
    ],
  );

  const last = pageOrders.at(-1);
  return {
    pageNumber: input.pageNumber,
    nextCursor: hasMore && last ? { orderDate: last.order_date, orderId: last.order_id } : null,
    hasMore,
    currency,
    orderCount: pageOrders.length,
    totalUnits: pageUnits,
    totalRevenue: pageRevenue,
    byMonth: [...monthlyMap.values()],
    byProduct: [...productMap.values()],
    byCustomer: [...customerMap.values()],
  };
}

/**
 * Pure helper combining paginated workflow step results into one deterministic report summary.
 */
export function mergeSalesReportPages(
  pages: readonly SalesReportPageAggregate[],
  input: { currency: string; periodStart: string; periodEnd: string },
): SalesReportSummary {
  const monthlyMap = new Map<string, MonthlyBreakdownEntry>();
  const productMap = new Map<string, ProductBreakdownEntry>();
  const customerMap = new Map<string, CustomerBreakdownEntry>();

  let totalOrders = 0;
  let totalUnits = 0;
  let totalRevenue = 0;
  const currency = pages.at(-1)?.currency || input.currency || "PKR";

  for (const page of pages) {
    totalOrders += page.orderCount;
    totalUnits += page.totalUnits;
    totalRevenue = roundMoney(totalRevenue + page.totalRevenue);

    for (const m of page.byMonth) {
      const existing = monthlyMap.get(m.month) ?? {
        month: m.month,
        orderCount: 0,
        totalUnits: 0,
        totalRevenue: 0,
      };
      existing.orderCount += m.orderCount;
      existing.totalUnits += m.totalUnits;
      existing.totalRevenue = roundMoney(existing.totalRevenue + m.totalRevenue);
      monthlyMap.set(m.month, existing);
    }

    for (const p of page.byProduct) {
      const existing = productMap.get(p.productId) ?? {
        productId: p.productId,
        sku: p.sku,
        productName: p.productName,
        orderCount: 0,
        totalUnits: 0,
        totalRevenue: 0,
      };
      existing.orderCount += p.orderCount;
      existing.totalUnits += p.totalUnits;
      existing.totalRevenue = roundMoney(existing.totalRevenue + p.totalRevenue);
      productMap.set(p.productId, existing);
    }

    for (const c of page.byCustomer) {
      const existing = customerMap.get(c.customerId) ?? {
        customerId: c.customerId,
        customerName: c.customerName,
        orderCount: 0,
        totalUnits: 0,
        totalRevenue: 0,
      };
      existing.orderCount += c.orderCount;
      existing.totalUnits += c.totalUnits;
      existing.totalRevenue = roundMoney(existing.totalRevenue + c.totalRevenue);
      customerMap.set(c.customerId, existing);
    }
  }

  return {
    currency,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    totalOrders,
    totalUnits,
    totalRevenue,
    byMonth: [...monthlyMap.values()].sort((a, b) => a.month.localeCompare(b.month)),
    byProduct: [...productMap.values()].sort(
      (a, b) => b.totalRevenue - a.totalRevenue || a.sku.localeCompare(b.sku),
    ),
    byCustomer: [...customerMap.values()].sort(
      (a, b) => b.totalRevenue - a.totalRevenue || a.customerId.localeCompare(b.customerId),
    ),
  };
}

export async function saveSalesReportSummaryInTx(
  tx: SqlExecutor,
  tenant: TenantContext,
  input: {
    reportId: string;
    pagesScanned: number;
    summary: SalesReportSummary;
    requireManagerApproval?: boolean;
  },
): Promise<SalesReportRecord> {
  const requireManagerApproval = input.requireManagerApproval ?? true;
  const nextStatus: SalesReportStatus = requireManagerApproval ? "awaiting_approval" : "running";
  const nextStep = requireManagerApproval
    ? "wait-for-manager-approval"
    : "verify-authority-and-publish";
  const nextMessage = requireManagerApproval
    ? `Computed summary for ${input.summary.totalOrders} orders (${input.summary.currency} ${input.summary.totalRevenue.toFixed(2)}); awaiting manager approval.`
    : `Computed summary for ${input.summary.totalOrders} orders (${input.summary.currency} ${input.summary.totalRevenue.toFixed(2)}); finalizing report...`;

  await tx.query(
    `UPDATE public.sales_reports
     SET status = $9,
         current_step = $10,
         status_message = $11,
         pages_scanned = $3,
         total_pages = GREATEST(total_pages, $3),
         total_orders = $4,
         total_units = $5,
         total_revenue = $6,
         currency = $7,
         summary_json = $8::jsonb,
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2`,
    [
      tenant.orgId,
      input.reportId,
      input.pagesScanned,
      input.summary.totalOrders,
      input.summary.totalUnits,
      input.summary.totalRevenue,
      input.summary.currency,
      JSON.stringify(input.summary),
      nextStatus,
      nextStep,
      nextMessage,
    ],
  );

  const row = await getSalesReportByIdInternal(tx, tenant.orgId, input.reportId);
  if (!row) {
    throw new Error(`Sales report ${input.reportId} disappeared after summary save.`);
  }
  return row;
}

export async function recordReportStepPhaseInTx(
  tx: SqlExecutor,
  orgId: string,
  reportId: string,
  input: {
    currentStep: string;
    statusMessage?: string | null;
    approvedByUserId?: string;
    approvalNote?: string | null;
    approvedAt?: string;
  },
): Promise<void> {
  await tx.query(
    `UPDATE public.sales_reports
     SET current_step = $3,
         status_message = COALESCE($4, status_message),
         approved_by_user_id = COALESCE($5, approved_by_user_id),
         approval_note = COALESCE($6, approval_note),
         approved_at = COALESCE($7::timestamptz, approved_at),
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2`,
    [
      orgId,
      reportId,
      input.currentStep,
      input.statusMessage ?? null,
      input.approvedByUserId ?? null,
      input.approvalNote ?? null,
      input.approvedAt ?? null,
    ],
  );
}

export async function markSalesReportPublishedInTx(
  tx: SqlExecutor,
  orgId: string,
  reportId: string,
  input: {
    approvedByUserId?: string | null;
    approvalNote?: string | null;
    approvedAt?: string | null;
    statusMessage?: string | null;
  },
): Promise<SalesReportRecord | null> {
  await tx.query(
    `UPDATE public.sales_reports
     SET status = 'published',
         current_step = 'published',
         status_message = COALESCE($6, 'Report completed and published.'),
         approved_by_user_id = COALESCE($3, approved_by_user_id),
         approval_note = COALESCE($4, approval_note),
         approved_at = COALESCE(approved_at, $5::timestamptz),
         published_at = now(),
         failure_reason = NULL,
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2`,
    [
      orgId,
      reportId,
      input.approvedByUserId ?? null,
      input.approvalNote ?? null,
      input.approvedAt ?? null,
      input.statusMessage ?? null,
    ],
  );
  return getSalesReportByIdInternal(tx, orgId, reportId);
}

export async function markSalesReportRefusedInTx(
  tx: SqlExecutor,
  orgId: string,
  reportId: string,
  input: {
    reason: string;
    currentStep?: string;
    approvedByUserId?: string | null;
    approvalNote?: string | null;
  },
): Promise<SalesReportRecord | null> {
  await tx.query(
    `UPDATE public.sales_reports
     SET status = 'refused',
         current_step = $3,
         status_message = $4,
         failure_reason = $4,
         approved_by_user_id = COALESCE($5, approved_by_user_id),
         approval_note = COALESCE($6, approval_note),
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2`,
    [
      orgId,
      reportId,
      input.currentStep ?? "refused",
      input.reason,
      input.approvedByUserId ?? null,
      input.approvalNote ?? null,
    ],
  );
  return getSalesReportByIdInternal(tx, orgId, reportId);
}

export async function markSalesReportFailedInTx(
  tx: SqlExecutor,
  orgId: string,
  reportId: string,
  input: {
    reason: string;
    currentStep?: string;
  },
): Promise<SalesReportRecord | null> {
  await tx.query(
    `UPDATE public.sales_reports
     SET status = 'failed',
         current_step = $3,
         status_message = $4,
         failure_reason = $4,
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2`,
    [orgId, reportId, input.currentStep ?? "failed", input.reason],
  );
  return getSalesReportByIdInternal(tx, orgId, reportId);
}

export async function markSalesReportCancelledInTx(
  tx: SqlExecutor,
  orgId: string,
  reportId: string,
  input: {
    reason: string;
    inputResponse?: Record<string, unknown> | null;
  },
): Promise<SalesReportRecord | null> {
  await tx.query(
    `UPDATE public.sales_reports
     SET status = 'cancelled',
         current_step = 'cancelled',
         status_message = $3,
         failure_reason = $3,
         cancelled_at = COALESCE(cancelled_at, now()),
         input_response_json = COALESCE($4::jsonb, input_response_json),
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2
       AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`,
    [
      orgId,
      reportId,
      input.reason,
      input.inputResponse ? JSON.stringify(input.inputResponse) : null,
    ],
  );
  return getSalesReportByIdInternal(tx, orgId, reportId);
}

async function getSalesReportByIdInternal(
  tx: SqlExecutor,
  orgId: string,
  reportId: string,
): Promise<SalesReportRecord | null> {
  const res = await tx.query<RawReportRow>(
    `SELECT ${REPORT_SELECT_COLUMNS}
     FROM public.sales_reports
     WHERE org_id = $1 AND report_id = $2
     LIMIT 1`,
    [orgId, reportId],
  );
  return res.rows[0] ? mapReportRow(res.rows[0]) : null;
}

/**
 * Look up a report strictly within the caller's company.
 * Members see reports they started; company admins/owners can also inspect
 * reports across their own company (including reports awaiting manager approval).
 */
export async function getSalesReportForCaller(
  tx: SqlExecutor,
  tenant: TenantContext,
  reportId: string,
): Promise<SalesReportRecord | null> {
  const allowAllInCompany = isAdminRole(tenant.role);
  const res = await tx.query<RawReportRow>(
    allowAllInCompany
      ? `SELECT ${REPORT_SELECT_COLUMNS}
         FROM public.sales_reports
         WHERE org_id = $1 AND report_id = $2
         LIMIT 1`
      : `SELECT ${REPORT_SELECT_COLUMNS}
         FROM public.sales_reports
         WHERE org_id = $1 AND report_id = $2 AND started_by_user_id = $3
         LIMIT 1`,
    allowAllInCompany ? [tenant.orgId, reportId] : [tenant.orgId, reportId, tenant.userId],
  );
  return res.rows[0] ? mapReportRow(res.rows[0]) : null;
}

export async function listSalesReportsForCaller(
  tx: SqlExecutor,
  tenant: TenantContext,
  limit: number,
): Promise<SalesReportRecord[]> {
  const allowAllInCompany = isAdminRole(tenant.role);
  const res = await tx.query<RawReportRow>(
    allowAllInCompany
      ? `SELECT ${REPORT_SELECT_COLUMNS}
         FROM public.sales_reports
         WHERE org_id = $1
         ORDER BY created_at DESC, report_id DESC
         LIMIT $2`
      : `SELECT ${REPORT_SELECT_COLUMNS}
         FROM public.sales_reports
         WHERE org_id = $1 AND started_by_user_id = $2
         ORDER BY created_at DESC, report_id DESC
         LIMIT $3`,
    allowAllInCompany ? [tenant.orgId, limit] : [tenant.orgId, tenant.userId, limit],
  );
  return res.rows.map(mapReportRow);
}
