import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/server";
import type { ForTenantFn } from "./db.js";
import {
  CreateOrderInputSchema,
  createOrder,
  GetSalesSummaryInputSchema,
  getSalesSummary,
  ListOrdersInputSchema,
  listOrders,
  OrderValidationError,
} from "./sales-queries.js";
import { requireTenantContext } from "./tenant.js";

const dbRunnerStorage = new AsyncLocalStorage<ForTenantFn>();

export function runWithForTenant<T>(
  forTenant: ForTenantFn,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  return dbRunnerStorage.run(forTenant, fn);
}

function getForTenant(): ForTenantFn {
  const runner = dbRunnerStorage.getStore();
  if (!runner) {
    throw new Error("Missing tenant database transaction runner.");
  }
  return runner;
}

function formatRowsAsText(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return "(0 rows)";
  const keys = Object.keys(rows[0] ?? {});
  return rows
    .map((row) => keys.map((k) => `${k}: ${String(row[k] ?? "")}`).join(" | "))
    .join("\n");
}

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function sanitizeDbError(action: string, error: unknown): string {
  if (error instanceof OrderValidationError) {
    return error.message;
  }
  const pgCode =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "unknown")
      : "unknown";
  // Book Lesson 19.10: never leak SQL text, row values, or connection details in error responses or logs.
  console.error(JSON.stringify({ event: "sales_tool_db_error", action, pgCode }));
  return `Unable to ${action} right now (database code: ${pgCode}). Please verify your inputs and retry.`;
}

/**
 * Register Step 06 production tools:
 * - `list_orders`: filtered, cursor-paginated read tool
 * - `get_sales_summary`: compact totals by month, product, or customer
 * - `create_order`: validated, transactional order creation copying current product prices
 *
 * Every tool executes inside `forTenant(tenant, ...)` with `set_config('app.tenant_id', $1, true)`
 * backed by Postgres forced RLS and Hyperdrive (`--caching-disabled`).
 */
export function registerTools(server: McpServer): void {
  server.registerTool(
    "list_orders",
    {
      title: "List Orders",
      description:
        "List paginated order summaries for the signed-in user's company with optional filters " +
        "(startDate, endDate, customerId, productId, status, limit, cursor). " +
        "Returns compact order totals and nextCursor to page through large histories without overflowing context.",
      inputSchema: ListOrdersInputSchema,
      annotations: {
        title: "List Orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const tenant = requireTenantContext();
      const forTenant = getForTenant();

      try {
        const result = await forTenant(tenant, (tx) =>
          listOrders(tx, tenant, input),
        );

        const body =
          result.orders.length === 0
            ? "No matching orders found for your company."
            : formatRowsAsText(result.orders);

        const pagingLine = result.hasMore
          ? `\nnextCursor: ${result.nextCursor}`
          : "\nEnd of matching orders (hasMore: false).";

        return {
          content: [
            {
              type: "text",
              text: `Orders returned: ${result.orders.length}\n\n${body}${pagingLine}`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        return toolError(sanitizeDbError("list orders", error));
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Return compact non-cancelled sales totals for the signed-in user's company grouped by " +
        "'month', 'product' (with productId/SKU), or 'customer' (with customerId/city), " +
        "alongside overall active orders, units, and revenue. Use this to look up valid customerId/productId values before calling create_order.",
      inputSchema: GetSalesSummaryInputSchema,
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const tenant = requireTenantContext();
      const forTenant = getForTenant();

      try {
        const result = await forTenant(tenant, (tx) =>
          getSalesSummary(tx, tenant, input),
        );

        const header = [
          `Sales Summary by ${result.groupBy}`,
          `Active orders: ${result.totals.active_orders} | Units: ${result.totals.total_units} | Revenue: ${result.totals.total_revenue}`,
        ].join("\n");

        const body =
          result.rows.length === 0
            ? "No active sales rows found for your company with those filters."
            : formatRowsAsText(result.rows);

        return {
          content: [{ type: "text", text: `${header}\n\n${body}` }],
          structuredContent: result,
        };
      } catch (error) {
        return toolError(sanitizeDbError("summarize sales", error));
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create a new sales order and its order_items in a single atomic transaction for the signed-in user's company. " +
        "Validates that customerId and all active productIds belong to the caller's company and copies products.current_unit_price into order_items.unit_price.",
      inputSchema: CreateOrderInputSchema,
      annotations: {
        title: "Create Sales Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const tenant = requireTenantContext();
      const forTenant = getForTenant();

      try {
        const order = await forTenant(tenant, (tx) =>
          createOrder(tx, tenant, input),
        );

        const lineSummary = order.items
          .map(
            (l) =>
              `- #${l.lineNo} ${l.productName} (${l.productId}): ${l.quantity} x ${l.unitPrice} = ${l.lineTotal}`,
          )
          .join("\n");

        const text = [
          `Created order ${order.orderId} (${order.status}) dated ${order.orderDate}`,
          `Customer: ${order.customer.name} (${order.customer.customerId}, ${order.customer.city})`,
          lineSummary,
          `Order Total: ${order.orderTotal}`,
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: order,
        };
      } catch (error) {
        return toolError(sanitizeDbError("create order", error));
      }
    },
  );
}
