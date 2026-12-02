import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type AppAuth, withOrgMemberSession } from "./auth.js";
import type { TenantRunner } from "./db.js";
import {
  type CompanySettings,
  SalesQueryError,
  createOrder,
  getCompanySettingsFromDb,
  getOrderById,
  getSalesSummary,
  listOrders,
  upsertCompanySettingsInDb,
} from "./sales-queries.js";
import { type TenantContext, isAdminRole, tenantKey } from "./tenant.js";

export interface ToolRuntimeDependencies {
  readonly getTenant: () => TenantContext;
  readonly getEnv: () => Env;
  readonly getAuth: () => AppAuth;
  readonly forTenant: TenantRunner;
}

function jsonToolResult(summary: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: summary }],
    structuredContent,
  };
}

function errorToolResult(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

const SETTINGS_CACHE_TTL_SECONDS = 60;

export function registerSalesAndTenantTools(
  server: McpServer,
  deps: ToolRuntimeDependencies,
): void {
  const { getTenant, getEnv, getAuth, forTenant } = deps;

  server.registerTool(
    "list_orders",
    {
      title: "List Sales Orders",
      description:
        "List sales orders for the active company ordered newest first, with optional status filter and cursor pagination.",
      inputSchema: z
        .object({
          status: z
            .enum(["pending", "confirmed", "shipped", "delivered", "cancelled"])
            .optional()
            .describe("Optional order status filter."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .describe("Maximum orders per page (1-50, default 10)."),
          cursor: z
            .string()
            .min(1)
            .max(256)
            .optional()
            .describe("Opaque nextCursor token from the previous list_orders response."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ status, limit, cursor }) => {
      try {
        const tenant = getTenant();
        const page = await forTenant(tenant, (tx) =>
          listOrders(tx, tenant, { status, limit: limit ?? 10, cursor }),
        );
        const summary =
          page.orders.length === 0
            ? `Returned 0 orders for company ${tenant.orgId}.`
            : `Returned ${page.orders.length} order(s) for company ${tenant.orgId}: ${page.orders.map((o) => `${o.orderId} (${o.status}, ${o.orderDate}, ${o.customerName}, total ${o.orderTotal.toFixed(2)})`).join("; ")}${page.hasMore ? " (more available via nextCursor)" : ""}.`;
        return jsonToolResult(summary, page);
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "get_order",
    {
      title: "Get Sales Order",
      description: "Fetch one sales order and all line items for the active company by order ID.",
      inputSchema: z
        .object({
          id: z.string().trim().min(1).max(64).describe("Order ID such as ORD-1015."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const tenant = getTenant();
      const order = await forTenant(tenant, (tx) => getOrderById(tx, tenant, id));
      if (!order) {
        // Identical error wording whether the ID does not exist or belongs to another company.
        return errorToolResult(`Order "${id}" was not found.`);
      }
      return jsonToolResult(
        `Order ${order.orderId} (${order.status}) for ${order.customerName}: ${order.items.length} line(s), total ${order.orderTotal.toFixed(2)}.`,
        { order },
      );
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Summarize non-cancelled sales orders for the active company grouped by category, product, or month.",
      inputSchema: z
        .object({
          groupBy: z
            .enum(["category", "product", "month"])
            .default("category")
            .describe("Dimension to group revenue and unit totals by."),
          fromDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
            .optional()
            .describe("Inclusive start date (YYYY-MM-DD)."),
          toDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
            .optional()
            .describe("Inclusive end date (YYYY-MM-DD)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, fromDate, toDate }) => {
      const tenant = getTenant();
      const summary = await forTenant(tenant, (tx) =>
        getSalesSummary(tx, tenant, { groupBy, fromDate, toDate }),
      );
      return jsonToolResult(
        `Sales summary by ${summary.groupBy}: ${summary.totals.orderCount} active order(s), ${summary.totals.totalUnits} unit(s), total revenue ${summary.totals.totalRevenue.toFixed(2)}.`,
        summary,
      );
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create a confirmed or pending sales order with one or more line items in a single transaction for the active company.",
      inputSchema: z
        .object({
          customerId: z.string().trim().min(1).max(64).describe("Existing customer ID."),
          orderDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
            .optional()
            .describe("Order date (YYYY-MM-DD). Defaults to today UTC."),
          status: z
            .enum(["pending", "confirmed", "shipped", "delivered"])
            .optional()
            .describe("Initial order status (default confirmed)."),
          items: z
            .array(
              z
                .object({
                  productId: z.string().trim().min(1).max(64).describe("Product ID or SKU."),
                  quantity: z.number().int().min(1).max(100000).describe("Positive integer units."),
                })
                .strict(),
            )
            .min(1)
            .max(25)
            .describe("Line items to include in the order."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const tenant = getTenant();
        const order = await forTenant(tenant, (tx) => createOrder(tx, tenant, args));
        return jsonToolResult(
          `Created order ${order.orderId} for ${order.customerName}: total ${order.orderTotal.toFixed(2)}.`,
          { order },
        );
      } catch (err) {
        if (err instanceof SalesQueryError) {
          return errorToolResult(err.message);
        }
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List every company the signed-in user belongs to, along with role, tier, and which company is active on this connection.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const tenant = getTenant();
      const env = getEnv();
      const rows = await env.AUTH_DB.prepare(
        `SELECT o."id" AS orgId,
                o."name" AS name,
                o."slug" AS slug,
                m."role" AS role,
                COALESCE(t."tier", 'shared') AS tier
         FROM "member" m
         INNER JOIN "organization" o ON o."id" = m."organizationId"
         LEFT JOIN "tenants" t ON t."org_id" = o."id"
         WHERE m."userId" = ?1
         ORDER BY m."createdAt" ASC`,
      )
        .bind(tenant.userId)
        .all<{
          orgId: string;
          name: string;
          slug: string;
          role: string;
          tier: string;
        }>();

      const companies = rows.results.map((r) => ({
        ...r,
        isCurrentConnection: r.orgId === tenant.orgId,
      }));

      const companyLines = companies
        .map(
          (c) =>
            `${c.name} [${c.orgId}] role=${c.role}, tier=${c.tier}${c.isCurrentConnection ? " (ACTIVE CONNECTION)" : ""}`,
        )
        .join("; ");

      return jsonToolResult(
        `You belong to ${companies.length} company account(s). Active connection: ${tenant.orgId} (role=${tenant.role}, tier=${tenant.tier}). Companies: ${companyLines}. Mid-session company switching is disabled because org_id is cryptographically bound to the OAuth access token at login for tenant isolation; disconnect and reconnect in your MCP client to choose another company.`,
        {
          currentCompanyId: tenant.orgId,
          currentRole: tenant.role,
          currentTier: tenant.tier,
          companies,
          switchInstruction:
            "Mid-session company switching is disabled because the company (org_id) is bound into the signed OAuth access token at login for strict tenant isolation. Disconnect and reconnect to pick another company during login.",
        },
      );
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Read currency, timezone, default page size, and low-stock threshold for the active company using tenant-scoped KV cache.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const tenant = getTenant();
      const env = getEnv();
      const cacheKey = tenantKey(tenant, "settings");
      const cached = await env.TENANT_KV.get<CompanySettings>(cacheKey, "json");

      if (cached && cached.orgId === tenant.orgId) {
        return jsonToolResult(
          `Loaded settings for ${tenant.orgId} from cache (cacheStatus=hit, key=${cacheKey}): currency=${cached.currency}, timezone=${cached.timezone}, defaultPageSize=${cached.defaultPageSize}, lowStockThreshold=${cached.lowStockThreshold}.`,
          { settings: cached, cacheStatus: "hit", cacheKey },
        );
      }

      const settings = await forTenant(tenant, (tx) => getCompanySettingsFromDb(tx, tenant));
      await env.TENANT_KV.put(cacheKey, JSON.stringify(settings), {
        expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
      });

      return jsonToolResult(
        `Loaded settings for ${tenant.orgId} from Postgres (cacheStatus=miss, key=${cacheKey}): currency=${settings.currency}, timezone=${settings.timezone}, defaultPageSize=${settings.defaultPageSize}, lowStockThreshold=${settings.lowStockThreshold}.`,
        { settings, cacheStatus: "miss", cacheKey },
      );
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description:
        "Admin-only: update currency, timezone, default page size, or low-stock threshold for the active company and invalidate its KV cache.",
      inputSchema: z
        .object({
          currency: z.string().trim().min(3).max(8).optional(),
          timezone: z.string().trim().min(1).max(64).optional(),
          defaultPageSize: z.number().int().min(1).max(50).optional(),
          lowStockThreshold: z.number().int().min(0).max(100000).optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const tenant = getTenant();
      if (!isAdminRole(tenant.role)) {
        return errorToolResult(
          `Forbidden (403): Only company admins can update company settings (current role: "${tenant.role}").`,
        );
      }

      const env = getEnv();
      const cacheKey = tenantKey(tenant, "settings");
      const settings = await forTenant(tenant, (tx) => upsertCompanySettingsInDb(tx, tenant, args));
      await env.TENANT_KV.delete(cacheKey);

      return jsonToolResult(
        `Updated settings for ${tenant.orgId} (currency=${settings.currency}, timezone=${settings.timezone}, defaultPageSize=${settings.defaultPageSize}, lowStockThreshold=${settings.lowStockThreshold}) and invalidated KV key ${cacheKey}.`,
        { settings, cacheInvalidated: true, cacheKey },
      );
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member",
      description:
        "Admin-only: invite a user by email into the active company via Better Auth's organization plugin.",
      inputSchema: z
        .object({
          email: z.string().trim().email().max(254).describe("Email address to invite."),
          role: z
            .enum(["member", "admin"])
            .default("member")
            .describe("Role assigned when the invite is accepted."),
          resend: z
            .boolean()
            .optional()
            .describe("Set true to refresh an already-pending invitation."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role, resend }) => {
      const tenant = getTenant();
      if (!isAdminRole(tenant.role)) {
        return errorToolResult(
          `Forbidden (403): Only company admins can invite members (current role: "${tenant.role}").`,
        );
      }

      const env = getEnv();
      const auth = getAuth();
      try {
        const invitation = await withOrgMemberSession(auth, env, tenant, (headers) =>
          auth.api.createInvitation({
            headers,
            body: {
              email,
              role,
              organizationId: tenant.orgId,
              resend,
            },
          }),
        );
        return jsonToolResult(
          `Invited ${invitation.email} to ${tenant.orgId} as ${invitation.role} (invitation ${invitation.id}).`,
          { invitation },
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member",
      description:
        "Admin-only: remove a member by member ID or email from the active company via Better Auth. Their next MCP call will fail with 403.",
      inputSchema: z
        .object({
          memberIdOrEmail: z
            .string()
            .trim()
            .min(1)
            .max(254)
            .describe("Member record ID or email address within the active company."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ memberIdOrEmail }) => {
      const tenant = getTenant();
      if (!isAdminRole(tenant.role)) {
        return errorToolResult(
          `Forbidden (403): Only company admins can remove members (current role: "${tenant.role}").`,
        );
      }

      const env = getEnv();
      const auth = getAuth();
      try {
        const removed = await withOrgMemberSession(auth, env, tenant, (headers) =>
          auth.api.removeMember({
            headers,
            body: {
              memberIdOrEmail,
              organizationId: tenant.orgId,
            },
          }),
        );
        const removedMember = removed?.member ?? removed;
        return jsonToolResult(
          `Removed member "${memberIdOrEmail}" from company ${tenant.orgId}. Subsequent requests from that user will be rejected with 403.`,
          { removed: removedMember },
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
