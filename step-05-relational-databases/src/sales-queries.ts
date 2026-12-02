import { z } from "zod";
import type { DbExecutor } from "./db.js";

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_breakdown",
  "average_order_value",
  "price_history_drift",
  "repeat_vs_single_customers",
  "unpurchased_catalog",
] as const;

export const BusinessQuestionSchema = z.enum(BUSINESS_QUESTIONS);
export type BusinessQuestion = z.infer<typeof BusinessQuestionSchema>;

export const COMPARISON_CHECKS = [
  "customer_city_conflicts",
  "bundle_line_revenue",
  "category_label_drift",
  "all_anomalies",
] as const;

export const ComparisonCheckSchema = z.enum(COMPARISON_CHECKS);
export type ComparisonCheck = z.infer<typeof ComparisonCheckSchema>;

export interface SchemaColumnRow extends Record<string, unknown> {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
  ordinal_position: number;
}

export interface SchemaConstraintRow extends Record<string, unknown> {
  table_name: string;
  constraint_name: string;
  constraint_type: string;
  columns: string;
}

const BUSINESS_TABLES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
] as const;

const QUESTION_SQL: Record<
  BusinessQuestion,
  { title: string; summary: string; sql: string; usesLimit: boolean }
> = {
  monthly_revenue: {
    title: "Monthly Revenue",
    summary: "Revenue, active order count, and units sold per month (excluding cancelled orders).",
    usesLimit: true,
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        SUM(oi.quantity)::int AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY 1
      ORDER BY 1 ASC
      LIMIT $2
    `,
  },
  top_products: {
    title: "Top Products by Revenue",
    summary: "Products ranked by total non-cancelled revenue, units sold, and current catalog unit price.",
    usesLimit: true,
    sql: `
      SELECT
        p.product_id,
        p.sku,
        p.name AS product_name,
        c.name AS category_name,
        SUM(oi.quantity)::int AS units_sold,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue,
        p.current_unit_price::text AS current_unit_price
      FROM public.products p
      JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE p.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY p.org_id, p.product_id, p.sku, p.name, c.name, p.current_unit_price
      ORDER BY SUM(oi.quantity * oi.unit_price) DESC, p.product_id ASC
      LIMIT $2
    `,
  },
  best_customers: {
    title: "Best Customers by Total Spend",
    summary: "Customers ranked by total spend on active orders, order count, and canonical city.",
    usesLimit: true,
    sql: `
      SELECT
        cu.customer_id,
        cu.name AS customer_name,
        cu.city,
        cu.email,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        MAX(o.order_date)::text AS last_order_date,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS total_spend
      FROM public.customers cu
      JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.org_id, cu.customer_id, cu.name, cu.city, cu.email
      ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.customer_id ASC
      LIMIT $2
    `,
  },
  revenue_by_category: {
    title: "Revenue by Category",
    summary: "Non-cancelled sales revenue and units sold grouped by normalized category.",
    usesLimit: true,
    sql: `
      SELECT
        c.category_id,
        c.name AS category_name,
        c.tax_rate_pct::text AS tax_rate_pct,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        SUM(oi.quantity)::int AS units_sold,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
      FROM public.categories c
      JOIN public.products p
        ON p.org_id = c.org_id AND p.category_id = c.category_id
      JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE c.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY c.org_id, c.category_id, c.name, c.tax_rate_pct
      ORDER BY SUM(oi.quantity * oi.unit_price) DESC, c.category_id ASC
      LIMIT $2
    `,
  },
  revenue_by_city: {
    title: "Revenue by City",
    summary: "Revenue and order count aggregated by canonical customer city in 3NF.",
    usesLimit: true,
    sql: `
      SELECT
        cu.city,
        COUNT(DISTINCT cu.customer_id)::int AS customer_count,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
      FROM public.customers cu
      JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1 AND o.status <> 'cancelled'
      GROUP BY cu.city
      ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.city ASC
      LIMIT $2
    `,
  },
  order_status_breakdown: {
    title: "Order Status Breakdown",
    summary: "Order count and gross order value across all order lifecycle statuses.",
    usesLimit: true,
    sql: `
      SELECT
        o.status,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS order_value
      FROM public.orders o
      LEFT JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.status
      ORDER BY order_count DESC, o.status ASC
      LIMIT $2
    `,
  },
  average_order_value: {
    title: "Average Order Value Summary",
    summary: "Active order count, total revenue, mean order value, min order value, and max order value.",
    usesLimit: false,
    sql: `
      WITH order_totals AS (
        SELECT
          o.order_id,
          SUM(oi.quantity * oi.unit_price) AS order_total
        FROM public.orders o
        JOIN public.order_items oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1 AND o.status <> 'cancelled'
        GROUP BY o.order_id
      )
      SELECT
        COUNT(*)::int AS active_orders,
        ROUND(COALESCE(SUM(order_total), 0), 2)::text AS total_revenue,
        ROUND(COALESCE(AVG(order_total), 0), 2)::text AS avg_order_value,
        ROUND(COALESCE(MIN(order_total), 0), 2)::text AS min_order_value,
        ROUND(COALESCE(MAX(order_total), 0), 2)::text AS max_order_value
      FROM order_totals
    `,
  },
  price_history_drift: {
    title: "Historical vs Current Catalog Price Drift",
    summary:
      "Line items whose historical sale price (order_items.unit_price) differs from products.current_unit_price — showing why keeping unit_price on order_items as a copy on purpose prevents rewriting historical invoices.",
    usesLimit: true,
    sql: `
      SELECT
        o.order_id,
        o.order_date::text AS order_date,
        p.sku,
        p.name AS product_name,
        oi.quantity,
        oi.unit_price::text AS historical_unit_price,
        p.current_unit_price::text AS current_unit_price,
        ROUND((p.current_unit_price - oi.unit_price) * oi.quantity, 2)::text AS repricing_impact_if_overwritten
      FROM public.order_items oi
      JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
        AND o.status <> 'cancelled'
        AND oi.unit_price <> p.current_unit_price
      ORDER BY o.order_date ASC, o.order_id ASC, oi.line_no ASC
      LIMIT $2
    `,
  },
  repeat_vs_single_customers: {
    title: "Customer Repeat Order Frequency",
    summary: "Segment customers into repeat_customer, single_order, or no_active_orders.",
    usesLimit: true,
    sql: `
      WITH cust_orders AS (
        SELECT
          cu.customer_id,
          cu.name AS customer_name,
          cu.city,
          COUNT(DISTINCT o.order_id)::int AS active_orders
        FROM public.customers cu
        LEFT JOIN public.orders o
          ON o.org_id = cu.org_id
         AND o.customer_id = cu.customer_id
         AND o.status <> 'cancelled'
        WHERE cu.org_id = $1
        GROUP BY cu.org_id, cu.customer_id, cu.name, cu.city
      )
      SELECT
        customer_id,
        customer_name,
        city,
        active_orders,
        CASE
          WHEN active_orders = 0 THEN 'no_active_orders'
          WHEN active_orders = 1 THEN 'single_order'
          ELSE 'repeat_customer'
        END AS segment
      FROM cust_orders
      ORDER BY active_orders DESC, customer_id ASC
      LIMIT $2
    `,
  },
  unpurchased_catalog: {
    title: "Catalog Coverage & Unpurchased Products",
    summary: "All products ordered by number of order lines (includes newly cataloged items with 0 sales).",
    usesLimit: true,
    sql: `
      SELECT
        p.product_id,
        p.sku,
        p.name AS product_name,
        c.name AS category_name,
        p.current_unit_price::text AS current_unit_price,
        COUNT(oi.order_id)::int AS order_line_count
      FROM public.products p
      JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      LEFT JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.org_id, p.product_id, p.sku, p.name, c.name, p.current_unit_price
      ORDER BY COUNT(oi.order_id) ASC, p.product_id ASC
      LIMIT $2
    `,
  },
};

export async function describeSchema(db: DbExecutor) {
  const columns = await db.query<SchemaColumnRow>(
    `
      SELECT
        table_name,
        column_name,
        data_type,
        is_nullable,
        ordinal_position
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ANY($1::text[])
      ORDER BY array_position($1::text[], table_name), ordinal_position ASC
    `,
    [[...BUSINESS_TABLES]],
  );

  const constraints = await db.query<SchemaConstraintRow>(
    `
      SELECT
        tc.table_name,
        tc.constraint_name,
        tc.constraint_type,
        string_agg(kcu.column_name, ', ' ORDER BY kcu.ordinal_position) AS columns
      FROM information_schema.table_constraints tc
      LEFT JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
       AND tc.table_schema = kcu.table_schema
       AND tc.table_name = kcu.table_name
      WHERE tc.table_schema = 'public'
        AND tc.table_name = ANY($1::text[])
        AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
      GROUP BY tc.table_name, tc.constraint_name, tc.constraint_type
      ORDER BY array_position($1::text[], tc.table_name), tc.constraint_type, tc.constraint_name
    `,
    [[...BUSINESS_TABLES]],
  );

  return {
    tables: BUSINESS_TABLES,
    columns,
    constraints,
    normalizationNotes: {
      firstNormalForm:
        "Split multi-product comma-separated spreadsheet cells (ORD-1004, ORD-1010) into atomic order_items rows with strongly typed numeric/date columns.",
      secondNormalForm:
        "Separated attributes that depended only on part of the composite key (order_id -> orders, product_id -> products) out of line items.",
      thirdNormalForm:
        "Eliminated transitive dependencies: moved customer_name/email/city out of orders into customers, and category name/tax rate out of products into categories.",
      copyOnPurpose:
        "order_items.unit_price intentionally stays on each order line so historical invoice amounts stay intact after products.current_unit_price changes.",
      tenantKeyDesign:
        "Every table's PRIMARY KEY starts with org_id and every FOREIGN KEY includes org_id so cross-company references are rejected at the Postgres constraint layer.",
    },
  };
}

export async function runBusinessQuestion(
  db: DbExecutor,
  orgId: string,
  question: BusinessQuestion,
  limit: number,
) {
  const entry = QUESTION_SQL[question];
  const params = entry.usesLimit ? [orgId, limit] : [orgId];
  const rows = await db.query<Record<string, unknown>>(entry.sql, params);
  return {
    question,
    title: entry.title,
    summary: entry.summary,
    rowCount: rows.length,
    rows,
  };
}

export async function compareDesigns(
  db: DbExecutor,
  orgId: string,
  check: ComparisonCheck,
) {
  const runCityCheck =
    check === "customer_city_conflicts" || check === "all_anomalies";
  const runBundleCheck =
    check === "bundle_line_revenue" || check === "all_anomalies";
  const runCategoryCheck =
    check === "category_label_drift" || check === "all_anomalies";

  const cityConflicts = runCityCheck
    ? await db.query<Record<string, unknown>>(
        `
          SELECT
            customer_id,
            customer_name,
            array_agg(DISTINCT customer_city ORDER BY customer_city)::text AS conflicting_flat_cities,
            COUNT(*)::int AS flat_row_count
          FROM staging.flat_sales
          WHERE org_id = $1
          GROUP BY customer_id, customer_name
          HAVING COUNT(DISTINCT customer_city) > 1
          ORDER BY customer_id ASC
        `,
        [orgId],
      )
    : [];

  const canonicalCustomers = runCityCheck
    ? await db.query<Record<string, unknown>>(
        `
          SELECT
            c.customer_id,
            c.name AS customer_name,
            c.city AS canonical_city,
            COUNT(DISTINCT o.order_id)::int AS normalized_order_count
          FROM public.customers c
          LEFT JOIN public.orders o
            ON o.org_id = c.org_id AND o.customer_id = c.customer_id
          WHERE c.org_id = $1
          GROUP BY c.org_id, c.customer_id, c.name, c.city
          ORDER BY c.customer_id ASC
        `,
        [orgId],
      )
    : [];

  const flatBundleRows = runBundleCheck
    ? await db.query<Record<string, unknown>>(
        `
          SELECT
            order_id,
            order_date,
            product_sku,
            product_name,
            quantity_text,
            unit_price_text,
            line_note
          FROM staging.flat_sales
          WHERE org_id = $1 AND product_sku LIKE '%,%'
          ORDER BY order_id ASC
        `,
        [orgId],
      )
    : [];

  const normalizedBundleLines = runBundleCheck
    ? await db.query<Record<string, unknown>>(
        `
          SELECT
            oi.order_id,
            oi.line_no,
            p.sku,
            p.name AS product_name,
            oi.quantity,
            oi.unit_price::text AS unit_price,
            ROUND(oi.quantity * oi.unit_price, 2)::text AS line_total
          FROM public.order_items oi
          JOIN public.products p
            ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = $1
            AND oi.order_id IN (
              SELECT DISTINCT order_id FROM staging.flat_sales
              WHERE org_id = $1 AND product_sku LIKE '%,%'
            )
          ORDER BY oi.order_id ASC, oi.line_no ASC
        `,
        [orgId],
      )
    : [];

  const flatCategoryDrift = runCategoryCheck
    ? await db.query<Record<string, unknown>>(
        `
          SELECT
            trim(cat_code) AS category_code,
            array_agg(DISTINCT trim(cat_name) ORDER BY trim(cat_name))::text AS flat_category_names,
            COUNT(*)::int AS occurrence_count
          FROM staging.flat_sales f
          CROSS JOIN LATERAL unnest(
            string_to_array(f.category_code, ','),
            string_to_array(f.category_name, ',')
          ) AS u(cat_code, cat_name)
          WHERE f.org_id = $1
          GROUP BY trim(cat_code)
          HAVING COUNT(DISTINCT trim(cat_name)) > 1
          ORDER BY trim(cat_code) ASC
        `,
        [orgId],
      )
    : [];

  const canonicalCategories = runCategoryCheck
    ? await db.query<Record<string, unknown>>(
        `
          SELECT category_id, name AS canonical_name, tax_rate_pct::text AS tax_rate_pct
          FROM public.categories
          WHERE org_id = $1
          ORDER BY category_id ASC
        `,
        [orgId],
      )
    : [];

  const flatTotals = await db.query<{ flat_rows: number }>(
    `SELECT COUNT(*)::int AS flat_rows FROM staging.flat_sales WHERE org_id = $1`,
    [orgId],
  );
  const normTotals = await db.query<{ orders_count: number; line_count: number }>(
    `
      SELECT
        (SELECT COUNT(*)::int FROM public.orders WHERE org_id = $1) AS orders_count,
        (SELECT COUNT(*)::int FROM public.order_items WHERE org_id = $1) AS line_count
    `,
    [orgId],
  );

  return {
    check,
    counts: {
      stagingFlatRows: flatTotals[0]?.flat_rows ?? 0,
      normalizedOrders: normTotals[0]?.orders_count ?? 0,
      normalizedOrderItems: normTotals[0]?.line_count ?? 0,
    },
    customerCityConflicts: {
      flatConflicts: cityConflicts,
      normalizedCustomers: canonicalCustomers,
    },
    bundleLineRevenue: {
      flatBundleRows,
      normalizedSplitLines: normalizedBundleLines,
    },
    categoryLabelDrift: {
      flatDrift: flatCategoryDrift,
      normalizedCategories: canonicalCategories,
    },
  };
}
