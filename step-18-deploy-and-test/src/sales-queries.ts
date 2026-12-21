import type { SqlExecutor } from "./db.js";
import { sanitizeUntrustedText } from "./security.js";
import type { TenantContext } from "./tenant.js";

export type OrderStatus = "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";

export interface OrderSummaryRow {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerCity: string;
  note: string | null;
  lineCount: number;
  totalUnits: number;
  orderTotal: number;
}

export interface OrderLineDetail {
  lineNo: number;
  productId: string;
  sku: string;
  productName: string;
  categoryName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface OrderDetail {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerEmail: string;
  customerCity: string;
  note: string | null;
  totalUnits: number;
  orderTotal: number;
  items: OrderLineDetail[];
}

export interface CompanySettings {
  orgId: string;
  currency: string;
  timezone: string;
  defaultPageSize: number;
  lowStockThreshold: number;
  monthlySalesThreshold: number;
  updatedAt: string;
}

export function defaultMonthlySalesThreshold(tenant: Pick<TenantContext, "tier">): number {
  return tenant.tier === "enterprise" ? 1000 : 100_000;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface CustomerOption {
  customerId: string;
  name: string;
  city: string;
}

export interface ProductOption {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  unitPrice: number;
}

export interface OrderFormContext {
  orgId: string;
  tier: TenantContext["tier"];
  currency: string;
  customers: CustomerOption[];
  products: ProductOption[];
}

export class SalesQueryError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SalesQueryError";
    this.code = code;
  }
}

interface EncodedCursor {
  orderDate: string;
  orderId: string;
}

function encodeCursor(cursor: EncodedCursor): string {
  return btoa(JSON.stringify(cursor));
}

function decodeCursor(raw: string): EncodedCursor {
  try {
    const parsed = JSON.parse(atob(raw)) as Partial<EncodedCursor>;
    if (
      typeof parsed.orderDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.orderDate) &&
      typeof parsed.orderId === "string" &&
      parsed.orderId.length > 0
    ) {
      return { orderDate: parsed.orderDate, orderId: parsed.orderId };
    }
  } catch {
    // Fall through to clean validation error.
  }
  throw new SalesQueryError("invalid_cursor", "Invalid pagination cursor.");
}

function toNumber(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
}

function toInt(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : 0;
}

export async function listOrders(
  tx: SqlExecutor,
  tenant: TenantContext,
  opts: { status?: OrderStatus; limit: number; cursor?: string },
): Promise<{ orders: OrderSummaryRow[]; nextCursor: string | null; hasMore: boolean }> {
  const values: unknown[] = [tenant.orgId];
  const conditions: string[] = ["o.org_id = $1"];

  if (opts.status) {
    values.push(opts.status);
    conditions.push(`o.status = $${values.length}`);
  }

  if (opts.cursor) {
    const decoded = decodeCursor(opts.cursor);
    values.push(decoded.orderDate, decoded.orderId);
    const dateParam = `$${values.length - 1}`;
    const idParam = `$${values.length}`;
    conditions.push(`(o.order_date < ${dateParam}::date OR (o.order_date = ${dateParam}::date AND o.order_id < ${idParam}))`);
  }

  values.push(opts.limit + 1);
  const limitParam = `$${values.length}`;

  const sql = `
    SELECT
      o.order_id,
      to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
      o.status,
      c.customer_id,
      c.name AS customer_name,
      c.city AS customer_city,
      o.note,
      COUNT(oi.line_no) AS line_count,
      COALESCE(SUM(oi.quantity), 0) AS total_units,
      COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS order_total
    FROM public.orders o
    JOIN public.customers c
      ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    LEFT JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE ${conditions.join(" AND ")}
    GROUP BY o.order_id, o.order_date, o.status, o.note, c.customer_id, c.name, c.city
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT ${limitParam}
  `;

  const res = await tx.query<{
    order_id: string;
    order_date: string;
    status: OrderStatus;
    customer_id: string;
    customer_name: string;
    customer_city: string;
    note?: string | null;
    line_count: unknown;
    total_units: unknown;
    order_total: unknown;
  }>(sql, values);

  const hasMore = res.rows.length > opts.limit;
  const pageRows = hasMore ? res.rows.slice(0, opts.limit) : res.rows;
  const orders: OrderSummaryRow[] = pageRows.map((row) => ({
    orderId: row.order_id,
    orderDate: row.order_date,
    status: row.status,
    customerId: row.customer_id,
    customerName: row.customer_name,
    customerCity: row.customer_city,
    note: row.note ?? null,
    lineCount: toInt(row.line_count),
    totalUnits: toInt(row.total_units),
    orderTotal: toNumber(row.order_total),
  }));

  const last = orders.at(-1);
  const nextCursor = hasMore && last
    ? encodeCursor({ orderDate: last.orderDate, orderId: last.orderId })
    : null;

  return { orders, nextCursor, hasMore };
}

/**
 * Fetch a single order with its line items. Returns null both when nonexistent
 * and when owned by another company so error messages never confirm foreign IDs.
 */
export async function getOrderById(
  tx: SqlExecutor,
  tenant: TenantContext,
  orderId: string,
): Promise<OrderDetail | null> {
  const headerRes = await tx.query<{
    order_id: string;
    order_date: string;
    status: OrderStatus;
    customer_id: string;
    customer_name: string;
    customer_email: string;
    customer_city: string;
    note?: string | null;
  }>(
    `SELECT
       o.order_id,
       to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
       o.status,
       o.note,
       c.customer_id,
       c.name AS customer_name,
       c.email AS customer_email,
       c.city AS customer_city
     FROM public.orders o
     JOIN public.customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_id = $2
     LIMIT 1`,
    [tenant.orgId, orderId],
  );

  const header = headerRes.rows[0];
  if (!header) {
    return null;
  }

  const linesRes = await tx.query<{
    line_no: unknown;
    product_id: string;
    sku: string;
    product_name: string;
    category_name: string;
    quantity: unknown;
    unit_price: unknown;
  }>(
    `SELECT
       oi.line_no,
       p.product_id,
       p.sku,
       p.name AS product_name,
       cat.name AS category_name,
       oi.quantity,
       oi.unit_price
     FROM public.order_items oi
     JOIN public.products p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     JOIN public.categories cat
       ON cat.org_id = p.org_id AND cat.category_id = p.category_id
     WHERE oi.org_id = $1 AND oi.order_id = $2
     ORDER BY oi.line_no ASC`,
    [tenant.orgId, orderId],
  );

  const items: OrderLineDetail[] = linesRes.rows.map((line) => {
    const quantity = toInt(line.quantity);
    const unitPrice = toNumber(line.unit_price);
    return {
      lineNo: toInt(line.line_no),
      productId: line.product_id,
      sku: line.sku,
      productName: line.product_name,
      categoryName: line.category_name,
      quantity,
      unitPrice,
      lineTotal: toNumber(quantity * unitPrice),
    };
  });

  const totalUnits = items.reduce((sum, item) => sum + item.quantity, 0);
  const orderTotal = toNumber(items.reduce((sum, item) => sum + item.lineTotal, 0));

  return {
    orderId: header.order_id,
    orderDate: header.order_date,
    status: header.status,
    customerId: header.customer_id,
    customerName: header.customer_name,
    customerEmail: header.customer_email,
    customerCity: header.customer_city,
    note: header.note ?? null,
    totalUnits,
    orderTotal,
    items,
  };
}

export async function getSalesSummary(
  tx: SqlExecutor,
  tenant: TenantContext,
  opts: { groupBy: "category" | "product" | "month"; fromDate?: string; toDate?: string },
): Promise<{
  groupBy: "category" | "product" | "month";
  totals: { orderCount: number; totalUnits: number; totalRevenue: number };
  groups: Array<{
    key: string;
    label: string;
    orderCount: number;
    totalUnits: number;
    totalRevenue: number;
  }>;
}> {
  const values: unknown[] = [tenant.orgId];
  const conditions: string[] = ["o.org_id = $1", "o.status <> 'cancelled'"];

  if (opts.fromDate) {
    values.push(opts.fromDate);
    conditions.push(`o.order_date >= $${values.length}::date`);
  }
  if (opts.toDate) {
    values.push(opts.toDate);
    conditions.push(`o.order_date <= $${values.length}::date`);
  }

  let selectKey = "cat.category_id";
  let selectLabel = "cat.name";
  if (opts.groupBy === "product") {
    selectKey = "p.sku";
    selectLabel = "p.name";
  } else if (opts.groupBy === "month") {
    selectKey = "to_char(date_trunc('month', o.order_date), 'YYYY-MM')";
    selectLabel = selectKey;
  }

  const sql = `
    SELECT
      ${selectKey} AS group_key,
      ${selectLabel} AS group_label,
      COUNT(DISTINCT o.order_id) AS order_count,
      COALESCE(SUM(oi.quantity), 0) AS total_units,
      COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total_revenue
    FROM public.orders o
    JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN public.products p
      ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    JOIN public.categories cat
      ON cat.org_id = p.org_id AND cat.category_id = p.category_id
    WHERE ${conditions.join(" AND ")}
    GROUP BY ${selectKey}, ${selectLabel}
    ORDER BY total_revenue DESC, group_key ASC
  `;

  const groupRes = await tx.query<{
    group_key: string;
    group_label: string;
    order_count: unknown;
    total_units: unknown;
    total_revenue: unknown;
  }>(sql, values);

  const totalsRes = await tx.query<{
    order_count: unknown;
    total_units: unknown;
    total_revenue: unknown;
  }>(
    `SELECT
       COUNT(DISTINCT o.order_id) AS order_count,
       COALESCE(SUM(oi.quantity), 0) AS total_units,
       COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total_revenue
     FROM public.orders o
     JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${conditions.join(" AND ")}`,
    values,
  );

  const totalsRow = totalsRes.rows[0] ?? { order_count: 0, total_units: 0, total_revenue: 0 };

  return {
    groupBy: opts.groupBy,
    totals: {
      orderCount: toInt(totalsRow.order_count),
      totalUnits: toInt(totalsRow.total_units),
      totalRevenue: toNumber(totalsRow.total_revenue),
    },
    groups: groupRes.rows.map((r) => ({
      key: r.group_key,
      label: r.group_label,
      orderCount: toInt(r.order_count),
      totalUnits: toInt(r.total_units),
      totalRevenue: toNumber(r.total_revenue),
    })),
  };
}

export async function createOrder(
  tx: SqlExecutor,
  tenant: TenantContext,
  input: {
    customerId: string;
    orderDate?: string;
    status?: OrderStatus;
    note?: string;
    items: ReadonlyArray<{ productId: string; quantity: number }>;
  },
): Promise<OrderDetail> {
  const customerRes = await tx.query<{ customer_id: string }>(
    `SELECT customer_id FROM public.customers WHERE org_id = $1 AND customer_id = $2 LIMIT 1`,
    [tenant.orgId, input.customerId],
  );
  if (!customerRes.rows[0]) {
    throw new SalesQueryError(
      "customer_not_found",
      `Customer "${input.customerId}" was not found for your company.`,
    );
  }

  const productIds = [...new Set(input.items.map((item) => item.productId))];
  const productsRes = await tx.query<{
    product_id: string;
    current_unit_price: unknown;
    is_active: boolean;
  }>(
    `SELECT product_id, current_unit_price, is_active
     FROM public.products
     WHERE org_id = $1 AND product_id = ANY($2::text[])`,
    [tenant.orgId, productIds],
  );

  const productMap = new Map(
    productsRes.rows.map((p) => [p.product_id, p]),
  );

  for (const item of input.items) {
    const prod = productMap.get(item.productId);
    if (!prod || !prod.is_active) {
      throw new SalesQueryError(
        "product_not_found",
        `Active product "${item.productId}" was not found for your company.`,
      );
    }
  }

  const orderId = `ORD-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
  const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
  const status: OrderStatus = input.status ?? "confirmed";
  const cleanNote = sanitizeUntrustedText(input.note, 300, { allowNewlines: false });

  if (cleanNote !== null) {
    await tx.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status, note)
       VALUES ($1, $2, $3, $4::date, $5, $6)`,
      [tenant.orgId, orderId, input.customerId, orderDate, status, cleanNote],
    );
  } else {
    await tx.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       VALUES ($1, $2, $3, $4::date, $5)`,
      [tenant.orgId, orderId, input.customerId, orderDate, status],
    );
  }

  let lineNo = 1;
  for (const item of input.items) {
    const product = productMap.get(item.productId)!;
    const unitPrice = toNumber(product.current_unit_price);
    await tx.query(
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenant.orgId, orderId, lineNo++, item.productId, item.quantity, unitPrice],
    );
  }

  const created = await getOrderById(tx, tenant, orderId);
  if (!created) {
    throw new SalesQueryError("create_failed", `Failed to read back created order "${orderId}".`);
  }
  return created;
}

/**
 * Irreversibly cancel a sales order inside the active company under Forced RLS.
 * Returns null both when nonexistent and when owned by another company.
 */
export async function cancelOrderInTx(
  tx: SqlExecutor,
  tenant: TenantContext,
  orderId: string,
): Promise<OrderDetail | null> {
  const existing = await getOrderById(tx, tenant, orderId);
  if (!existing) {
    return null;
  }
  if (existing.status === "cancelled") {
    throw new SalesQueryError(
      "already_cancelled",
      `Order "${orderId}" is already cancelled.`,
    );
  }
  const res = await tx.query<{ order_id: string }>(
    `UPDATE public.orders
     SET status = 'cancelled'
     WHERE org_id = $1 AND order_id = $2 AND status <> 'cancelled'
     RETURNING order_id`,
    [tenant.orgId, orderId],
  );
  if (!res.rows[0]) {
    return null;
  }
  return getOrderById(tx, tenant, orderId);
}

export async function getCompanySettingsFromDb(
  tx: SqlExecutor,
  tenant: TenantContext,
): Promise<CompanySettings> {
  const res = await tx.query<{
    org_id: string;
    currency: string;
    timezone: string;
    default_page_size: unknown;
    low_stock_threshold: unknown;
    monthly_sales_threshold: unknown;
    updated_at: string;
  }>(
    `SELECT
       org_id,
       currency,
       timezone,
       default_page_size,
       low_stock_threshold,
       monthly_sales_threshold,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
     FROM public.company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [tenant.orgId],
  );

  const row = res.rows[0];
  if (!row) {
    // Return defaults deterministically without mutating inside a read operation.
    return {
      orgId: tenant.orgId,
      currency: tenant.tier === "enterprise" ? "USD" : "PKR",
      timezone: tenant.tier === "enterprise" ? "UTC" : "Asia/Karachi",
      defaultPageSize: 10,
      lowStockThreshold: 25,
      monthlySalesThreshold: defaultMonthlySalesThreshold(tenant),
      updatedAt: new Date(0).toISOString(),
    };
  }

  return {
    orgId: row.org_id,
    currency: row.currency,
    timezone: row.timezone,
    defaultPageSize: toInt(row.default_page_size),
    lowStockThreshold: toInt(row.low_stock_threshold),
    monthlySalesThreshold: toNumber(row.monthly_sales_threshold),
    updatedAt: row.updated_at,
  };
}

export async function upsertCompanySettingsInDb(
  tx: SqlExecutor,
  tenant: TenantContext,
  patch: {
    currency?: string;
    timezone?: string;
    defaultPageSize?: number;
    lowStockThreshold?: number;
    monthlySalesThreshold?: number;
  },
): Promise<CompanySettings> {
  const current = await getCompanySettingsFromDb(tx, tenant);
  const currency = (patch.currency ?? current.currency).toUpperCase();
  const timezone = patch.timezone ?? current.timezone;
  const defaultPageSize = patch.defaultPageSize ?? current.defaultPageSize;
  const lowStockThreshold = patch.lowStockThreshold ?? current.lowStockThreshold;
  const monthlySalesThreshold = roundMoney(
    patch.monthlySalesThreshold ?? current.monthlySalesThreshold,
  );

  const res = await tx.query<{
    org_id: string;
    currency: string;
    timezone: string;
    default_page_size: unknown;
    low_stock_threshold: unknown;
    monthly_sales_threshold: unknown;
    updated_at: string;
  }>(
    `INSERT INTO public.company_settings (org_id, currency, timezone, default_page_size, low_stock_threshold, monthly_sales_threshold, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       timezone = EXCLUDED.timezone,
       default_page_size = EXCLUDED.default_page_size,
       low_stock_threshold = EXCLUDED.low_stock_threshold,
       monthly_sales_threshold = EXCLUDED.monthly_sales_threshold,
       updated_at = now()
     RETURNING
       org_id,
       currency,
       timezone,
       default_page_size,
       low_stock_threshold,
       monthly_sales_threshold,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`,
    [tenant.orgId, currency, timezone, defaultPageSize, lowStockThreshold, monthlySalesThreshold],
  );

  const row = res.rows[0]!;
  return {
    orgId: row.org_id,
    currency: row.currency,
    timezone: row.timezone,
    defaultPageSize: toInt(row.default_page_size),
    lowStockThreshold: toInt(row.low_stock_threshold),
    monthlySalesThreshold: toNumber(row.monthly_sales_threshold),
    updatedAt: row.updated_at,
  };
}

export async function getTenantCurrency(
  tx: SqlExecutor,
  tenant: TenantContext,
): Promise<string> {
  const settings = await getCompanySettingsFromDb(tx, tenant);
  return settings.currency;
}

/**
 * Load active company customers and catalog products under Forced RLS so OrderForm
 * only ever renders tenant-owned options and current unit pricing.
 */
export async function getOrderFormContext(
  tx: SqlExecutor,
  tenant: TenantContext,
): Promise<OrderFormContext> {
  const [currency, customersRes, productsRes] = await Promise.all([
    getTenantCurrency(tx, tenant),
    tx.query<{ customer_id: string; name: string; city: string }>(
      `SELECT customer_id, name, city
       FROM public.customers
       WHERE org_id = $1
       ORDER BY name ASC
       LIMIT 100`,
      [tenant.orgId],
    ),
    tx.query<{
      product_id: string;
      sku: string;
      name: string;
      category_name: string;
      current_unit_price: unknown;
    }>(
      `SELECT p.product_id, p.sku, p.name, cat.name AS category_name, p.current_unit_price
       FROM public.products p
       JOIN public.categories cat
         ON cat.org_id = p.org_id AND cat.category_id = p.category_id
       WHERE p.org_id = $1 AND p.is_active = true
       ORDER BY p.name ASC
       LIMIT 100`,
      [tenant.orgId],
    ),
  ]);

  return {
    orgId: tenant.orgId,
    tier: tenant.tier,
    currency,
    customers: customersRes.rows.map((c) => ({
      customerId: c.customer_id,
      name: c.name,
      city: c.city,
    })),
    products: productsRes.rows.map((p) => ({
      productId: p.product_id,
      sku: p.sku,
      name: p.name,
      categoryName: p.category_name,
      unitPrice: toNumber(p.current_unit_price),
    })),
  };
}

export interface ResolvedDraftContext {
  readonly currency: string;
  readonly product: {
    readonly productId: string;
    readonly sku: string;
    readonly name: string;
    readonly unitPrice: number;
  };
  readonly customer?: {
    readonly customerId: string;
    readonly name: string;
  };
}

/**
 * Validate a catalog product (by product_id or SKU) and optional customer under
 * Forced RLS before adding a line item to the caller's `UserState` draft order.
 */
export async function resolveDraftOrderInputs(
  tx: SqlExecutor,
  tenant: TenantContext,
  input: {
    readonly productId: string;
    readonly customerId?: string;
  },
): Promise<ResolvedDraftContext> {
  const [currency, prodRes, custRes] = await Promise.all([
    getTenantCurrency(tx, tenant),
    tx.query<{
      product_id: string;
      sku: string;
      name: string;
      current_unit_price: unknown;
      is_active: boolean;
    }>(
      `SELECT product_id, sku, name, current_unit_price, is_active
       FROM public.products
       WHERE org_id = $1 AND (product_id = $2 OR LOWER(sku) = LOWER($2))
       LIMIT 1`,
      [tenant.orgId, input.productId],
    ),
    input.customerId
      ? tx.query<{ customer_id: string; name: string }>(
          `SELECT customer_id, name
           FROM public.customers
           WHERE org_id = $1 AND customer_id = $2
           LIMIT 1`,
          [tenant.orgId, input.customerId],
        )
      : Promise.resolve(null),
  ]);

  const prod = prodRes.rows[0];
  if (!prod || !prod.is_active) {
    throw new SalesQueryError(
      "product_not_found",
      `Active product "${input.productId}" was not found for your company.`,
    );
  }

  let customer: ResolvedDraftContext["customer"];
  if (input.customerId) {
    const cust = custRes?.rows[0];
    if (!cust) {
      throw new SalesQueryError(
        "customer_not_found",
        `Customer "${input.customerId}" was not found for your company.`,
      );
    }
    customer = {
      customerId: cust.customer_id,
      name: cust.name,
    };
  }

  return {
    currency,
    product: {
      productId: prod.product_id,
      sku: prod.sku,
      name: prod.name,
      unitPrice: toNumber(prod.current_unit_price),
    },
    customer,
  };
}

export interface MonthlySalesSnapshot {
  readonly month: string;
  readonly totalRevenue: number;
  readonly orderCount: number;
  readonly threshold: number;
  readonly currency: string;
}

export async function getMonthlySalesAndThresholdInTx(
  tx: SqlExecutor,
  tenant: TenantContext,
  month: string,
): Promise<MonthlySalesSnapshot> {
  const [settings, totalsRes] = await Promise.all([
    getCompanySettingsFromDb(tx, tenant),
    tx.query<{
      total_revenue: unknown;
      order_count: unknown;
    }>(
      `SELECT
         COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total_revenue,
         COUNT(DISTINCT o.order_id) AS order_count
       FROM public.orders o
       JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
         AND to_char(o.order_date, 'YYYY-MM') = $2
         AND o.status <> 'cancelled'`,
      [tenant.orgId, month],
    ),
  ]);

  const row = totalsRes.rows[0];
  return {
    month,
    totalRevenue: roundMoney(toNumber(row?.total_revenue ?? 0)),
    orderCount: toInt(row?.order_count ?? 0),
    threshold: settings.monthlySalesThreshold,
    currency: settings.currency,
  };
}
