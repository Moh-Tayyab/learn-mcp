import { z } from "zod";
import type { TenantDb } from "./db.js";
import type { TenantContext } from "./tenant.js";

export const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
] as const;

export const OrderStatusSchema = z.enum(ORDER_STATUSES);

export const SummaryGroupBySchema = z.enum(["month", "product", "customer"]);
export type SummaryGroupBy = z.infer<typeof SummaryGroupBySchema>;

const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
  .refine((value) => {
    const [y, m, d] = value.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    return (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() === m! - 1 &&
      dt.getUTCDate() === d
    );
  }, "Invalid calendar date.");

export const ListOrdersInputSchema = z.object({
  startDate: IsoDateSchema.optional().describe(
    "Inclusive lower bound on order_date (YYYY-MM-DD).",
  ),
  endDate: IsoDateSchema.optional().describe(
    "Inclusive upper bound on order_date (YYYY-MM-DD).",
  ),
  customerId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Filter orders to a specific customer ID (e.g. CUST-001)."),
  productId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Filter orders containing a specific product ID / SKU (e.g. OIL-5L)."),
  status: OrderStatusSchema.optional().describe(
    "Filter by order status ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled').",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .default(10)
    .describe("Page size (1–25). Defaults to 10."),
  cursor: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .optional()
    .describe("Opaque pagination cursor returned by a previous list_orders call."),
});

export type ListOrdersInput = z.infer<typeof ListOrdersInputSchema>;

export const GetSalesSummaryInputSchema = z.object({
  groupBy: SummaryGroupBySchema.default("month").describe(
    "Dimension to aggregate non-cancelled sales by: 'month', 'product', or 'customer'.",
  ),
  startDate: IsoDateSchema.optional().describe(
    "Optional inclusive start date filter (YYYY-MM-DD).",
  ),
  endDate: IsoDateSchema.optional().describe(
    "Optional inclusive end date filter (YYYY-MM-DD).",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .default(12)
    .describe("Maximum grouped rows to return (1–25). Defaults to 12."),
});

export type GetSalesSummaryInput = z.infer<typeof GetSalesSummaryInputSchema>;

export const CreateOrderInputSchema = z.object({
  customerId: z
    .string()
    .trim()
    .min(1, "customerId is required.")
    .max(64)
    .describe("Existing customer ID in your company (e.g. CUST-001)."),
  orderDate: IsoDateSchema.optional().describe(
    "Optional order date (YYYY-MM-DD). Defaults to today's UTC date.",
  ),
  status: z
    .enum(["pending", "confirmed"])
    .default("confirmed")
    .describe("Initial order status ('pending' or 'confirmed'). Defaults to 'confirmed'."),
  items: z
    .array(
      z.object({
        productId: z
          .string()
          .trim()
          .min(1, "productId is required.")
          .max(64)
          .describe("Active product ID / SKU in your company catalog (e.g. OIL-5L)."),
        quantity: z
          .number()
          .int()
          .min(1, "Quantity must be at least 1.")
          .max(10000, "Quantity cannot exceed 10000 per line.")
          .describe("Positive whole-unit quantity to order (1–10000)."),
      }),
    )
    .min(1, "An order must contain at least one line item.")
    .max(25, "At most 25 line items are allowed per order.")
    .describe("Line items to include in the order (distinct product IDs with quantities)."),
});

export type CreateOrderInput = z.infer<typeof CreateOrderInputSchema>;

interface OrderCursor {
  orderDate: string;
  orderId: string;
}

function encodeCursor(c: OrderCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(c));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeCursor(token: string): OrderCursor | null {
  try {
    const padded = token.replaceAll("-", "+").replaceAll("_", "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const bin = atob(padded + "=".repeat(padLen));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<OrderCursor>;
    if (
      typeof parsed.orderDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.orderDate) &&
      typeof parsed.orderId === "string" &&
      parsed.orderId.length > 0 &&
      parsed.orderId.length <= 64
    ) {
      return { orderDate: parsed.orderDate, orderId: parsed.orderId };
    }
    return null;
  } catch {
    return null;
  }
}

export class OrderValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderValidationError";
  }
}

export async function listOrders(
  tx: TenantDb,
  tenant: TenantContext,
  input: ListOrdersInput,
) {
  let decodedCursor: OrderCursor | null = null;
  if (input.cursor) {
    decodedCursor = decodeCursor(input.cursor);
    if (!decodedCursor) {
      throw new OrderValidationError(
        "Invalid pagination cursor. Omit cursor to start from the first page.",
      );
    }
  }

  if (input.startDate && input.endDate && input.startDate > input.endDate) {
    throw new OrderValidationError("startDate cannot be later than endDate.");
  }

  const params: Array<string | number> = [tenant.orgId];
  const conditions: string[] = ["o.org_id = $1"];

  const addParam = (val: string | number): string => {
    params.push(val);
    return `$${params.length}`;
  };

  if (input.startDate) {
    conditions.push(`o.order_date >= ${addParam(input.startDate)}::date`);
  }
  if (input.endDate) {
    conditions.push(`o.order_date <= ${addParam(input.endDate)}::date`);
  }
  if (input.customerId) {
    conditions.push(`o.customer_id = ${addParam(input.customerId)}`);
  }
  if (input.status) {
    conditions.push(`o.status = ${addParam(input.status)}`);
  }
  if (input.productId) {
    const prodParam = addParam(input.productId);
    conditions.push(
      `EXISTS (SELECT 1 FROM public.order_items f WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = ${prodParam})`,
    );
  }
  if (decodedCursor) {
    const cDate = addParam(decodedCursor.orderDate);
    const cId = addParam(decodedCursor.orderId);
    conditions.push(`(o.order_date, o.order_id) < (${cDate}::date, ${cId})`);
  }

  const fetchLimitParam = addParam(input.limit + 1);
  const rows = await tx.query<{
    order_id: string;
    order_date: string;
    status: string;
    customer_id: string;
    customer_name: string;
    customer_city: string;
    line_count: number;
    total_units: number;
    order_total: string;
  }>(
    `
      SELECT
        o.order_id,
        o.order_date::text AS order_date,
        o.status,
        o.customer_id,
        cu.name AS customer_name,
        cu.city AS customer_city,
        COUNT(oi.line_no)::int AS line_count,
        COALESCE(SUM(oi.quantity), 0)::int AS total_units,
        ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS order_total
      FROM public.orders o
      JOIN public.customers cu
        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      LEFT JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE ${conditions.join(" AND ")}
      GROUP BY o.org_id, o.order_id, o.order_date, o.status, o.customer_id, cu.name, cu.city
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT ${fetchLimitParam}
    `,
    params,
  );

  const hasMore = rows.length > input.limit;
  const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ orderDate: last.order_date, orderId: last.order_id })
      : null;

  return {
    orders: pageRows,
    hasMore,
    nextCursor,
  };
}

export async function getSalesSummary(
  tx: TenantDb,
  tenant: TenantContext,
  input: GetSalesSummaryInput,
) {
  if (input.startDate && input.endDate && input.startDate > input.endDate) {
    throw new OrderValidationError("startDate cannot be later than endDate.");
  }

  const filterParams: Array<string | number> = [tenant.orgId];
  const filterConds = ["o.org_id = $1", "o.status <> 'cancelled'"];
  const addFilterParam = (val: string | number): string => {
    filterParams.push(val);
    return `$${filterParams.length}`;
  };

  if (input.startDate) {
    filterConds.push(`o.order_date >= ${addFilterParam(input.startDate)}::date`);
  }
  if (input.endDate) {
    filterConds.push(`o.order_date <= ${addFilterParam(input.endDate)}::date`);
  }

  const whereSql = filterConds.join(" AND ");

  const [totalsRow] = await tx.query<{
    active_orders: number;
    total_units: number;
    total_revenue: string;
  }>(
    `
      SELECT
        COUNT(DISTINCT o.order_id)::int AS active_orders,
        COALESCE(SUM(oi.quantity), 0)::int AS total_units,
        ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS total_revenue
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE ${whereSql}
    `,
    filterParams,
  );

  const groupedParams: Array<string | number> = [...filterParams, input.limit];
  const limitPlaceholder = `$${groupedParams.length}`;

  let groupedSql: string;
  if (input.groupBy === "month") {
    groupedSql = `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
        ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS revenue
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE ${whereSql}
      GROUP BY 1
      ORDER BY 1 DESC
      LIMIT ${limitPlaceholder}
    `;
  } else if (input.groupBy === "product") {
    groupedSql = `
      SELECT
        p.product_id,
        p.sku,
        p.name AS product_name,
        c.name AS category_name,
        COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS revenue,
        p.current_unit_price::text AS current_unit_price
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE ${whereSql}
      GROUP BY p.org_id, p.product_id, p.sku, p.name, c.name, p.current_unit_price
      ORDER BY SUM(oi.quantity * oi.unit_price) DESC, p.product_id ASC
      LIMIT ${limitPlaceholder}
    `;
  } else {
    groupedSql = `
      SELECT
        cu.customer_id,
        cu.name AS customer_name,
        cu.city,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
        ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS total_spend
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN public.customers cu
        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${whereSql}
      GROUP BY cu.org_id, cu.customer_id, cu.name, cu.city
      ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.customer_id ASC
      LIMIT ${limitPlaceholder}
    `;
  }

  const rows = await tx.query<Record<string, unknown>>(groupedSql, groupedParams);

  return {
    groupBy: input.groupBy,
    totals: totalsRow ?? {
      active_orders: 0,
      total_units: 0,
      total_revenue: "0.00",
    },
    rowCount: rows.length,
    rows,
  };
}

export async function createOrder(
  tx: TenantDb,
  tenant: TenantContext,
  input: CreateOrderInput,
) {
  const seenProducts = new Set<string>();
  for (const item of input.items) {
    if (seenProducts.has(item.productId)) {
      throw new OrderValidationError(
        `Duplicate productId "${item.productId}" in order items. Combine quantities onto one line item.`,
      );
    }
    seenProducts.add(item.productId);
  }

  // Always check customer existence inside tenant transaction; identical error whether missing or cross-tenant.
  const [customer] = await tx.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(
    `
      SELECT customer_id, name, city
      FROM public.customers
      WHERE org_id = $1 AND customer_id = $2
      LIMIT 1
    `,
    [tenant.orgId, input.customerId],
  );

  if (!customer) {
    throw new OrderValidationError(
      `Customer "${input.customerId}" was not found for your company.`,
    );
  }

  const productIds = input.items.map((i) => i.productId);
  const products = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    current_unit_price: string;
  }>(
    `
      SELECT product_id, sku, name, current_unit_price::text AS current_unit_price
      FROM public.products
      WHERE org_id = $1
        AND product_id = ANY($2::text[])
        AND is_active = TRUE
    `,
    [tenant.orgId, productIds],
  );

  const productMap = new Map(products.map((p) => [p.product_id, p]));
  for (const item of input.items) {
    if (!productMap.has(item.productId)) {
      throw new OrderValidationError(
        `Product "${item.productId}" was not found or is inactive for your company.`,
      );
    }
  }

  const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
  const orderId = `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

  await tx.query(
    `
      INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
      VALUES ($1, $2, $3, $4::date, $5)
    `,
    [tenant.orgId, orderId, customer.customer_id, orderDate, input.status],
  );

  const createdLines: Array<{
    lineNo: number;
    productId: string;
    sku: string;
    productName: string;
    quantity: number;
    unitPrice: string;
    lineTotal: string;
  }> = [];

  let orderTotalNum = 0;

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i]!;
    const prod = productMap.get(item.productId)!;
    const lineNo = i + 1;

    await tx.query(
      `
        INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
        VALUES ($1, $2, $3, $4, $5, $6::numeric)
      `,
      [
        tenant.orgId,
        orderId,
        lineNo,
        prod.product_id,
        item.quantity,
        prod.current_unit_price,
      ],
    );

    const lineTotalNum = Number(prod.current_unit_price) * item.quantity;
    orderTotalNum += lineTotalNum;
    createdLines.push({
      lineNo,
      productId: prod.product_id,
      sku: prod.sku,
      productName: prod.name,
      quantity: item.quantity,
      unitPrice: prod.current_unit_price,
      lineTotal: lineTotalNum.toFixed(2),
    });
  }

  return {
    orderId,
    orderDate,
    status: input.status,
    customer: {
      customerId: customer.customer_id,
      name: customer.name,
      city: customer.city,
    },
    items: createdLines,
    orderTotal: orderTotalNum.toFixed(2),
  };
}
