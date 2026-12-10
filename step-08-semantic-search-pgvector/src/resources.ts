import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import type { TenantRunner } from "./db.js";
import { getOrderById } from "./sales-queries.js";
import type { TenantContext } from "./tenant.js";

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
