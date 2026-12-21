import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
} from "@modelcontextprotocol/ext-apps/server";
import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import type { TenantRunner } from "./db.js";
import { WIDGET_HTML } from "./generated/widgets.js";
import { getOrderById } from "./sales-queries.js";
import type { TenantContext } from "./tenant.js";

export const WIDGET_URIS = {
  kpiSummary: "ui://stockroom/kpi-summary.html",
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status.html",
  planUsage: "ui://stockroom/plan-usage.html",
} as const;

/**
 * Register self-contained MCP Apps `ui://` resources rendered inside Claude and ChatGPT iframes.
 * Each HTML bundle uses only standard `@modelcontextprotocol/ext-apps` APIs with strict empty CSP
 * (all JS/CSS inlined at build time by vite-plugin-singlefile).
 */
export function registerWidgetResources(server: McpServer): void {
  const widgetSpecs = [
    {
      title: "Stockroom Sales KPIs & Forecast",
      uri: WIDGET_URIS.kpiSummary,
      description:
        "Executive KPI cards, monthly target progress gauge, period comparison deltas, and multi-month sales forecast view.",
      html: WIDGET_HTML.kpiSummary,
    },
    {
      title: "Stockroom Orders Table",
      uri: WIDGET_URIS.ordersTable,
      description:
        "Interactive, sortable, tenant-scoped sales orders table with pagination and line-item inspection.",
      html: WIDGET_HTML.ordersTable,
    },
    {
      title: "Stockroom Sales Chart",
      uri: WIDGET_URIS.salesChart,
      description:
        "Accessible revenue and unit bar chart grouped by category, product, or month with date filters.",
      html: WIDGET_HTML.salesChart,
    },
    {
      title: "Stockroom Order Form",
      uri: WIDGET_URIS.orderForm,
      description:
        "Validated sales order entry form preloaded with active company customers and catalog products.",
      html: WIDGET_HTML.orderForm,
    },
    {
      title: "Stockroom Task Status",
      uri: WIDGET_URIS.taskStatus,
      description:
        "Live durable sales report task progress, >1-year confirmation controls, cancellation, and breakdown summaries.",
      html: WIDGET_HTML.taskStatus,
    },
    {
      title: "Stockroom Plan & Usage",
      uri: WIDGET_URIS.planUsage,
      description:
        "Active company plan, subscription status, monthly Durable Object quota meters, and external Stripe billing link (no checkout inside widget).",
      html: WIDGET_HTML.planUsage,
    },
  ] as const;

  for (const spec of widgetSpecs) {
    registerAppResource(
      server,
      spec.title,
      spec.uri,
      {
        description: spec.description,
        mimeType: RESOURCE_MIME_TYPE,
      },
      async () => ({
        contents: [
          {
            uri: spec.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: spec.html,
            _meta: {
              ui: {
                prefersBorder: true,
                csp: {},
              },
            },
          },
        ],
      }),
    );
  }
}

/**
 * Register tenant-scoped MCP resources.
 * `order://{id}` uses `cacheScope: "private"` and returns an identical
 * "not found" message for nonexistent IDs and orders belonging to another company.
 */
export function registerSalesResources(
  server: McpServer,
  getTenant: () => TenantContext,
  forTenant: TenantRunner,
): void {
  server.registerResource(
    "order-detail",
    new ResourceTemplate("order://{id}", {
      list: undefined,
    }),
    {
      title: "Sales Order Detail",
      description: "Read a single sales order and its line items for your active company.",
      mimeType: "application/json",
      cacheHint: {
        cacheScope: "private",
        ttlMs: 0,
      },
    },
    async (uri, variables) => {
      const tenant = getTenant();
      const rawId = variables.id;
      const orderId = Array.isArray(rawId) ? (rawId[0] ?? "").trim() : String(rawId ?? "").trim();

      if (!orderId) {
        throw new Error('Order "" was not found.');
      }

      const order = await forTenant(tenant, (tx) => getOrderById(tx, tenant, orderId));
      if (!order) {
        // Identical wording for missing IDs and foreign-company IDs prevents ID enumeration.
        throw new Error(`Order "${orderId}" was not found.`);
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(order, null, 2),
          },
        ],
      };
    },
  );
}
