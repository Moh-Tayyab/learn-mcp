import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type AppAuth, withOrgMemberSession } from "./auth.js";
import type { TenantRunner } from "./db.js";
import {
  EmbeddingError,
  embedSingle,
  embedTexts,
  getSimilarityThreshold,
  splitDocumentIntoPassages,
} from "./embeddings.js";
import {
  findProductsByMeaning,
  getProductForEmbedding,
  replacePolicyDocument,
  searchSalesPolicy,
  updateProductDescription,
} from "./policy-queries.js";
import { WIDGET_URIS } from "./resources.js";
import {
  CsvValidationError,
  IMPORT_BATCH_SIZE,
  IMPORT_MAX_CSV_BYTES,
  IMPORT_MAX_ROWS,
  chunkOrderRows,
  parseOrderImportCsv,
} from "./import-csv.js";
import {
  IMPORT_DLQ_NAME,
  IMPORT_QUEUE_NAME,
  type OrderImportQueueMessage,
  createImportJobRecord,
  getImportStatusForUser,
  listUserImports,
  markImportRefusedInTx,
} from "./import-queries.js";
import { formatCatalogEmbeddingText } from "./seed-data.js";
import { upsertCompanyPlaybookInDb } from "./playbook-queries.js";
import {
  type CompanySettings,
  SalesQueryError,
  createOrder,
  getCompanySettingsFromDb,
  getOrderById,
  getOrderFormContext,
  getSalesSummary,
  getTenantCurrency,
  listOrders,
  resolveDraftOrderInputs,
  upsertCompanySettingsInDb,
} from "./sales-queries.js";
import { SKILL_URIS, buildCompanyPlaybookSkill } from "./skills.js";
import {
  getSalesReportForCaller,
  initSalesReportInTx,
  listSalesReportsForCaller,
  markSalesReportFailedInTx,
} from "./report-queries.js";
import type {
  ReportApprovalEventPayload,
  SalesReportWorkflowParams,
} from "./sales-report-workflow.js";
import {
  type TenantContext,
  canImportOrders,
  createTenantEnvelope,
  isAdminRole,
  tenantKey,
} from "./tenant.js";
import { getUserStateStub } from "./user-state.js";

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

  /**
   * Enforce the exact sliding-window write limit (20 write calls / 60s / user)
   * inside the caller's strongly consistent `UserState` Durable Object.
   */
  const enforceWriteQuota = async (
    tenant: TenantContext,
  ): Promise<ReturnType<typeof errorToolResult> | null> => {
    const quota = await getUserStateStub(getEnv(), tenant).stub.consumeWriteQuota({
      orgId: tenant.orgId,
      userId: tenant.userId,
    });
    if (!quota.allowed) {
      return errorToolResult(
        `Rate limit exceeded (429): Maximum ${quota.limit} write-tool calls per ${quota.windowSeconds}s reached (${quota.used}/${quota.limit} used). Wait ${quota.retryAfterSeconds} second(s) and retry after ${quota.retryAtIso}.`,
      );
    }
    return null;
  };

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List Sales Orders",
      description:
        "List sales orders for the active company newest first with optional status filter and cursor pagination (1-50 per page), rendered in OrdersTable.",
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
      _meta: {
        ui: {
          resourceUri: WIDGET_URIS.ordersTable,
        },
      },
    },
    async ({ status, limit, cursor }) => {
      try {
        const tenant = getTenant();
        const result = await forTenant(tenant, async (tx) => {
          const [page, currency] = await Promise.all([
            listOrders(tx, tenant, { status, limit: limit ?? 10, cursor }),
            getTenantCurrency(tx, tenant),
          ]);
          return {
            ...page,
            orgId: tenant.orgId,
            tier: tenant.tier,
            currency,
          };
        });
        const summary =
          result.orders.length === 0
            ? `Returned 0 orders for company ${tenant.orgId}.`
            : `Returned ${result.orders.length} order(s) for company ${tenant.orgId}: ${result.orders.map((o) => `${o.orderId} (${o.status}, ${o.orderDate}, ${o.customerName}, total ${o.orderTotal.toFixed(2)} ${result.currency})`).join("; ")}${result.hasMore ? " (more available via nextCursor)" : ""}.`;
        return jsonToolResult(summary, result);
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
      const result = await forTenant(tenant, async (tx) => {
        const [order, currency] = await Promise.all([
          getOrderById(tx, tenant, id),
          getTenantCurrency(tx, tenant),
        ]);
        return order ? { order, currency } : null;
      });
      if (!result) {
        // Identical error wording whether the ID does not exist or belongs to another company.
        return errorToolResult(`Order "${id}" was not found.`);
      }
      return jsonToolResult(
        `Order ${result.order.orderId} (${result.order.status}) for ${result.order.customerName}: ${result.order.items.length} line(s), total ${result.order.orderTotal.toFixed(2)} ${result.currency}.`,
        {
          order: result.order,
          orgId: tenant.orgId,
          tier: tenant.tier,
          currency: result.currency,
        },
      );
    },
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Summarize non-cancelled sales orders for the active company grouped by category, product, or month within optional YYYY-MM-DD bounds, rendered in SalesChart.",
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
      _meta: {
        ui: {
          resourceUri: WIDGET_URIS.salesChart,
        },
      },
    },
    async ({ groupBy, fromDate, toDate }) => {
      const tenant = getTenant();
      const summary = await forTenant(tenant, async (tx) => {
        const [data, currency] = await Promise.all([
          getSalesSummary(tx, tenant, { groupBy, fromDate, toDate }),
          getTenantCurrency(tx, tenant),
        ]);
        return {
          ...data,
          orgId: tenant.orgId,
          tier: tenant.tier,
          currency,
        };
      });
      return jsonToolResult(
        `Sales summary by ${summary.groupBy}: ${summary.totals.orderCount} active order(s), ${summary.totals.totalUnits} unit(s), total revenue ${summary.totals.totalRevenue.toFixed(2)} ${summary.currency}.`,
        summary,
      );
    },
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open Order Form",
      description:
        "Open the interactive OrderForm widget preloaded with active customers and active catalog products in the active company's currency.",
      inputSchema: z
        .object({
          customerId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Optional customer ID to preselect in the form."),
          productId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Optional product ID or SKU to preselect on line 1."),
          quantity: z
            .number()
            .int()
            .min(1)
            .max(100000)
            .optional()
            .describe("Optional starting quantity for line 1."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: WIDGET_URIS.orderForm,
        },
      },
    },
    async ({ customerId, productId, quantity }) => {
      const tenant = getTenant();
      const formCtx = await forTenant(tenant, (tx) => getOrderFormContext(tx, tenant));
      return jsonToolResult(
        `Opened interactive OrderForm for company ${tenant.orgId}: loaded ${formCtx.customers.length} customer(s) and ${formCtx.products.length} active product(s) (${formCtx.currency}). Complete the form widget to place an order, or provide customerId and line items directly for create_order.`,
        {
          mode: "create",
          ...formCtx,
          ...(customerId || productId || quantity
            ? { prefill: { customerId, productId, quantity } }
            : {}),
        },
      );
    },
  );

  registerAppTool(
    server,
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create a confirmed or pending sales order with one or more line items in a single transaction for the active company when exact customerId and product quantities are known (or submitted by OrderForm), rendered in the OrderForm confirmation view.",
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
      _meta: {
        ui: {
          resourceUri: WIDGET_URIS.orderForm,
        },
      },
    },
    async (args) => {
      try {
        const tenant = getTenant();
        const limited = await enforceWriteQuota(tenant);
        if (limited) return limited;
        const result = await forTenant(tenant, async (tx) => {
          const [order, currency] = await Promise.all([
            createOrder(tx, tenant, args),
            getTenantCurrency(tx, tenant),
          ]);
          return {
            order,
            orgId: tenant.orgId,
            tier: tenant.tier,
            currency,
          };
        });
        return jsonToolResult(
          `Created order ${result.order.orderId} for ${result.order.customerName}: total ${result.order.orderTotal.toFixed(2)} ${result.currency}.`,
          result,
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
      const limited = await enforceWriteQuota(tenant);
      if (limited) return limited;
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
      const limited = await enforceWriteQuota(tenant);
      if (limited) return limited;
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
      const limited = await enforceWriteQuota(tenant);
      if (limited) return limited;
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

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search Sales Policy",
      description:
        "Search the active company's sales, discount, return, and credit policy documents by meaning. Always cite the returned documentId and line number for every claim; if abstained is true, tell the user the policies do not cover the question.",
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .min(2)
            .max(500)
            .describe("Policy question phrased in the caller's own words."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(3)
            .default(3)
            .describe("Maximum number of nearest passages to consider (1-3)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      try {
        const tenant = getTenant();
        const env = getEnv();
        const threshold = getSimilarityThreshold(env);
        const queryEmbedding = await embedSingle(env, query);
        const result = await forTenant(tenant, (tx) =>
          searchSalesPolicy(tx, tenant, { queryEmbedding, threshold, limit }),
        );
        return jsonToolResult(result.message, { ...result });
      } catch (err) {
        if (err instanceof EmbeddingError) {
          return errorToolResult(err.message);
        }
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find Products by Meaning",
      description:
        "Search the active company's catalog by product description meaning, use case (for example cold storage), or SKU/product code. Always cite returned SKU, price, and description.",
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .min(2)
            .max(300)
            .describe("Need, application, or exact SKU/product keyword."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(10)
            .default(5)
            .describe("Maximum catalog matches to return (1-10)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      try {
        const tenant = getTenant();
        const env = getEnv();
        const threshold = getSimilarityThreshold(env);
        const queryEmbedding = await embedSingle(env, query);
        const result = await forTenant(tenant, (tx) =>
          findProductsByMeaning(tx, tenant, {
            queryText: query,
            queryEmbedding,
            threshold,
            limit,
            mode: "hybrid",
          }),
        );
        return jsonToolResult(result.message, { ...result });
      } catch (err) {
        if (err instanceof EmbeddingError) {
          return errorToolResult(err.message);
        }
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or Update Policy Document",
      description:
        "Admin-only: split a policy document into one passage per rule line, embed with @cf/baai/bge-m3 via Workers AI, and replace that document for the active company in one transaction.",
      inputSchema: z
        .object({
          documentId: z
            .string()
            .trim()
            .regex(
              /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/,
              "Document ID must be 2-64 characters (letters, digits, dot, dash, underscore).",
            )
            .describe("Document filename or key, e.g. discount-policy.md"),
          title: z.string().trim().min(2).max(120).describe("Human-readable policy title."),
          content: z
            .string()
            .min(10)
            .max(32000)
            .describe("Document text with one rule per line (max 32 KB and 200 rule lines)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ documentId, title, content }) => {
      const tenant = getTenant();
      const limited = await enforceWriteQuota(tenant);
      if (limited) return limited;
      if (!isAdminRole(tenant.role)) {
        return errorToolResult(
          `Forbidden (403): Only company admins can add or update policy documents (current role: "${tenant.role}").`,
        );
      }

      if (new TextEncoder().encode(content).byteLength > 32768) {
        return errorToolResult(
          "Document exceeds the 32 KB (32,768 byte) per-document limit. Split it into smaller documents.",
        );
      }

      const passages = splitDocumentIntoPassages(content);
      if (passages.length === 0) {
        return errorToolResult(
          "Document contains no embeddable rule lines (blank lines and `#` headings are skipped).",
        );
      }
      if (passages.length > 200) {
        return errorToolResult(
          `Document has ${passages.length} rule lines, exceeding the 200-passage per-document limit. Split it into smaller documents.`,
        );
      }

      const env = getEnv();
      try {
        const vectors: number[][] = [];
        for (let i = 0; i < passages.length; i += 64) {
          const slice = passages.slice(i, i + 64);
          const batch = await embedTexts(
            env,
            slice.map((p) => p.content),
          );
          vectors.push(...batch);
        }

        const embeddedPassages = passages.map((p, idx) => ({
          line: p.line,
          content: p.content,
          embedding: vectors[idx]!,
        }));

        const saved = await forTenant(tenant, (tx) =>
          replacePolicyDocument(tx, tenant, {
            documentId,
            title,
            content,
            passages: embeddedPassages,
          }),
        );

        return jsonToolResult(
          `Stored "${saved.documentId}" v${saved.version} for company ${tenant.orgId} (${saved.passageCount} embedded passage(s)).`,
          { document: saved },
        );
      } catch (err) {
        if (err instanceof EmbeddingError) {
          return errorToolResult(err.message);
        }
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "set_product_description",
    {
      title: "Update Product Description & Embedding",
      description:
        "Admin-only: set a catalog product's searchable description and re-embed it with @cf/baai/bge-m3 for semantic find_products search.",
      inputSchema: z
        .object({
          productId: z.string().trim().min(1).max(64).describe("Product ID or SKU inside active company."),
          description: z.string().trim().min(5).max(1000).describe("Clear product usage & storage description."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ productId, description }) => {
      const tenant = getTenant();
      const limited = await enforceWriteQuota(tenant);
      if (limited) return limited;
      if (!isAdminRole(tenant.role)) {
        return errorToolResult(
          `Forbidden (403): Only company admins can update product descriptions (current role: "${tenant.role}").`,
        );
      }

      const env = getEnv();
      try {
        // Resolve product first so missing IDs fail before Workers AI inference and we embed canonical SKU+Name.
        const existing = await forTenant(tenant, (tx) =>
          getProductForEmbedding(tx, tenant, productId),
        );
        if (!existing) {
          return errorToolResult(`Product "${productId}" was not found for your company.`);
        }

        const embedding = await embedSingle(
          env,
          formatCatalogEmbeddingText({ sku: existing.sku, name: existing.name, description }),
        );
        const updated = await forTenant(tenant, (tx) =>
          updateProductDescription(tx, tenant, {
            productId: existing.productId,
            description,
            embedding,
          }),
        );
        if (!updated) {
          return errorToolResult(`Product "${productId}" was not found for your company.`);
        }
        return jsonToolResult(
          `Updated and embedded description for ${updated.sku} (${updated.name}).`,
          { product: updated },
        );
      } catch (err) {
        if (err instanceof EmbeddingError) {
          return errorToolResult(err.message);
        }
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update Company Playbook",
      description:
        "Admin-only: update the active company's quoted salesTargets, productTerms, or signOffSteps in skill://company-playbook/SKILL.md and rotate its SHA-256 digest.",
      inputSchema: z
        .object({
          salesTargets: z
            .string()
            .trim()
            .min(3)
            .max(500)
            .optional()
            .describe("Company sales targets summary (3-500 chars)."),
          productTerms: z
            .string()
            .trim()
            .min(3)
            .max(500)
            .optional()
            .describe("Company product terminology and quoting terms (3-500 chars)."),
          signOffSteps: z
            .string()
            .trim()
            .min(3)
            .max(500)
            .optional()
            .describe("Company approval and sign-off workflow steps (3-500 chars)."),
        })
        .strict()
        .refine(
          (val) =>
            val.salesTargets !== undefined ||
            val.productTerms !== undefined ||
            val.signOffSteps !== undefined,
          {
            message:
              "Provide at least one playbook field: salesTargets, productTerms, or signOffSteps.",
          },
        ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const tenant = getTenant();
      const limited = await enforceWriteQuota(tenant);
      if (limited) return limited;
      if (!isAdminRole(tenant.role)) {
        return errorToolResult(
          `Forbidden (403): Only company admins can update the company playbook (current role: "${tenant.role}").`,
        );
      }

      try {
        const playbook = await forTenant(tenant, (tx) =>
          upsertCompanyPlaybookInDb(tx, tenant, args),
        );
        const { skill } = await buildCompanyPlaybookSkill(playbook, tenant);
        const manifest = skill.resources === "dynamic" ? undefined : skill.resources[0];

        return jsonToolResult(
          `Updated company playbook for ${tenant.orgId}; ${SKILL_URIS.companyPlaybook} digest is now ${manifest?.digest ?? "updated"} (${manifest?.size ?? 0} bytes).`,
          {
            playbook,
            skillUri: skill.uri,
            digest: manifest?.digest ?? null,
            size: manifest?.size ?? null,
          },
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "add_to_draft",
    {
      title: "Add Item to Draft Order",
      description:
        "Add or update an active catalog item (and optional customerId, orderDate, or status) in the signed-in user's strongly consistent UserState Durable Object draft. Drafts expire automatically after 24 hours of inactivity.",
      inputSchema: z
        .object({
          productId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .describe("Active catalog product ID or SKU."),
          quantity: z
            .number()
            .int()
            .min(1)
            .max(100000)
            .default(1)
            .describe("Positive integer units to add (or set if replaceQuantity is true)."),
          replaceQuantity: z
            .boolean()
            .optional()
            .describe("Set true to replace the item's quantity rather than adding to it."),
          customerId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Optional customer ID for this draft order."),
          orderDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
            .optional()
            .describe("Optional order date (YYYY-MM-DD)."),
          status: z
            .enum(["pending", "confirmed", "shipped", "delivered"])
            .optional()
            .describe("Optional draft order status (default confirmed)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ productId, quantity, replaceQuantity, customerId, orderDate, status }) => {
      try {
        const tenant = getTenant();
        const limited = await enforceWriteQuota(tenant);
        if (limited) return limited;

        const resolved = await forTenant(tenant, (tx) =>
          resolveDraftOrderInputs(tx, tenant, { productId, customerId }),
        );

        const { stub } = getUserStateStub(getEnv(), tenant);
        const draft = await stub.addToDraft(
          { orgId: tenant.orgId, userId: tenant.userId },
          {
            item: resolved.product && {
              ...resolved.product,
              quantity,
            },
            replaceQuantity,
            customerId: resolved.customer?.customerId,
            customerName: resolved.customer?.name,
            orderDate,
            status,
            currency: resolved.currency,
          },
        );

        return jsonToolResult(
          `Updated draft (${draft.objectName}): ${draft.items.length} line(s), ${draft.totalUnits} unit(s), estimated total ${draft.estimatedTotal.toFixed(2)} ${draft.currency}${draft.customerId ? ` for customer ${draft.customerId}` : " (no customer selected yet)"}.`,
          { draft },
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
    "view_draft",
    {
      title: "View Draft Order",
      description:
        "Inspect the signed-in user's current draft order, estimated total, 24-hour expiration alarm timestamp, and remaining write quota from UserState.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const tenant = getTenant();
        const { stub } = getUserStateStub(getEnv(), tenant);
        const draft = await stub.viewDraft({ orgId: tenant.orgId, userId: tenant.userId });
        const summary = !draft.hasDraft
          ? `Your draft order (${draft.objectName}) is empty. Write quota: ${draft.rateLimit.used}/${draft.rateLimit.limit} calls used in the last ${draft.rateLimit.windowSeconds}s.`
          : `Draft (${draft.objectName}): ${draft.items.length} line(s), ${draft.totalUnits} unit(s), estimated total ${draft.estimatedTotal.toFixed(2)} ${draft.currency}, customer=${draft.customerId ?? "unset"}, expires=${draft.alarmScheduledAt ?? "none"}.`;
        return jsonToolResult(summary, { draft });
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear Draft Order",
      description:
        "Clear the signed-in user's draft order stored in UserState and cancel its 24-hour cleanup alarm.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const tenant = getTenant();
        const limited = await enforceWriteQuota(tenant);
        if (limited) return limited;

        const { objectName, stub } = getUserStateStub(getEnv(), tenant);
        const cleared = await stub.clearDraft({ orgId: tenant.orgId, userId: tenant.userId });
        return jsonToolResult(
          cleared.hadDraft
            ? `Cleared draft (${objectName}): removed ${cleared.clearedItems} line item(s) and cancelled its 24h cleanup alarm.`
            : `Draft (${objectName}) was already empty.`,
          { objectName, ...cleared },
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  registerAppTool(
    server,
    "submit_draft",
    {
      title: "Submit Draft Order",
      description:
        "Validate the signed-in user's UserState draft order, save it atomically to Neon Postgres under Forced RLS, and clear the draft only after the order succeeds.",
      inputSchema: z
        .object({
          customerId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Customer ID (required unless already saved on the draft)."),
          orderDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
            .optional()
            .describe("Optional YYYY-MM-DD override (defaults to draft orderDate or today UTC)."),
          status: z
            .enum(["pending", "confirmed", "shipped", "delivered"])
            .optional()
            .describe("Optional initial order status override."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: WIDGET_URIS.orderForm,
        },
      },
    },
    async ({ customerId, orderDate, status }) => {
      try {
        const tenant = getTenant();
        const limited = await enforceWriteQuota(tenant);
        if (limited) return limited;

        const { objectName, stub } = getUserStateStub(getEnv(), tenant);
        const draft = await stub.viewDraft({ orgId: tenant.orgId, userId: tenant.userId });

        if (draft.items.length === 0) {
          return errorToolResult(
            `Cannot submit draft (${objectName}): your draft order has no items. Call add_to_draft first.`,
          );
        }

        const effectiveCustomerId = customerId ?? draft.customerId;
        if (!effectiveCustomerId) {
          return errorToolResult(
            `Cannot submit draft (${objectName}): no customerId is set on the draft. Provide customerId in submit_draft or set it via add_to_draft.`,
          );
        }

        const result = await forTenant(tenant, async (tx) => {
          const [order, currency] = await Promise.all([
            createOrder(tx, tenant, {
              customerId: effectiveCustomerId,
              orderDate: orderDate ?? draft.orderDate ?? undefined,
              status: status ?? draft.status,
              items: draft.items.map((item) => ({
                productId: item.productId,
                quantity: item.quantity,
              })),
            }),
            getTenantCurrency(tx, tenant),
          ]);
          return {
            order,
            orgId: tenant.orgId,
            tier: tenant.tier,
            currency,
          };
        });

        // Clear the Durable Object draft strictly AFTER Neon commits the persisted order.
        await stub.clearDraft({ orgId: tenant.orgId, userId: tenant.userId });

        return jsonToolResult(
          `Submitted draft (${objectName}) as order ${result.order.orderId} for ${result.order.customerName}: ${result.order.items.length} line(s), total ${result.order.orderTotal.toFixed(2)} ${result.currency}. Draft cleared.`,
          {
            ...result,
            draftCleared: true,
          },
        );
      } catch (err) {
        if (err instanceof SalesQueryError) {
          return errorToolResult(
            `${err.message} Your draft order was preserved so you can fix it and resubmit.`,
          );
        }
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk Import Orders (CSV)",
      description: `Admin-only: queue CSV sales orders for background processing via Cloudflare Queues (${IMPORT_QUEUE_NAME} -> ${IMPORT_DLQ_NAME}). Required headers: customer_id, product_id (or sku), quantity; optional headers: order_date, status. Limits: <= ${IMPORT_MAX_CSV_BYTES} bytes, <= ${IMPORT_MAX_ROWS} rows per call, batched at ${IMPORT_BATCH_SIZE} rows. Returns an importId immediately; poll with get_import_status.`,
      inputSchema: z
        .object({
          csv: z
            .string()
            .min(1)
            .max(IMPORT_MAX_CSV_BYTES)
            .describe("UTF-8 CSV text with header row and up to 500 order rows."),
          sourceName: z
            .string()
            .trim()
            .min(1)
            .max(120)
            .optional()
            .describe("Optional descriptive filename or source label (1-120 chars)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv, sourceName }) => {
      try {
        const tenant = getTenant();
        const limited = await enforceWriteQuota(tenant);
        if (limited) return limited;

        if (!canImportOrders(tenant.role)) {
          return errorToolResult(
            `Forbidden (403): Only company admins or owners may start bulk order imports (current role: "${tenant.role}").`,
          );
        }

        const env = getEnv();
        if (!env.ORDER_IMPORTS_QUEUE?.sendBatch) {
          return errorToolResult(
            "Queue binding ORDER_IMPORTS_QUEUE is unavailable on this Worker environment.",
          );
        }

        const parsed = parseOrderImportCsv(csv);
        const chunks = chunkOrderRows(parsed.rows, IMPORT_BATCH_SIZE);
        const envelope = createTenantEnvelope(tenant);
        const importId = `IMP-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const label = sourceName ?? "csv-upload";

        const job = await forTenant(tenant, (tx) =>
          createImportJobRecord(tx, tenant, {
            importId,
            requestId: envelope.requestId,
            sourceName: label,
            totalRows: parsed.rows.length,
            totalBatches: chunks.length,
          }),
        );

        const queueMessages: MessageSendRequest<OrderImportQueueMessage>[] = chunks.map(
          (rows, batchIndex) => ({
            body: {
              version: 1,
              envelope,
              importId,
              batchIndex,
              totalBatches: chunks.length,
              rows,
            },
          }),
        );

        try {
          await env.ORDER_IMPORTS_QUEUE.sendBatch(queueMessages);
        } catch (sendErr) {
          const reason = `Failed enqueueing import batches: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`;
          await forTenant(tenant, (tx) =>
            markImportRefusedInTx(tx, {
              orgId: tenant.orgId,
              importId,
              expectedUserId: tenant.userId,
              batchIndex: 0,
              rows: parsed.rows,
              reason,
            }),
          );
          return errorToolResult(`${reason} Retry the import after checking queue availability.`);
        }

        return jsonToolResult(
          `Queued import ${job.importId} (${job.sourceName}) for company ${tenant.orgId}: ${job.totalRows} row(s) split into ${job.totalBatches} batch(es) on ${IMPORT_QUEUE_NAME} (DLQ: ${IMPORT_DLQ_NAME}). Call get_import_status with importId "${job.importId}" to check progress and any failed rows.`,
          {
            importJob: job,
            batchSize: IMPORT_BATCH_SIZE,
            queue: IMPORT_QUEUE_NAME,
            deadLetterQueue: IMPORT_DLQ_NAME,
          },
        );
      } catch (err) {
        if (err instanceof CsvValidationError) {
          return errorToolResult(err.message);
        }
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get Bulk Import Status",
      description:
        "Inspect background CSV import progress, rows succeeded, failed rows with reasons, and refusal/completion state for imports started by the signed-in user in the active company.",
      inputSchema: z
        .object({
          importId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Specific import ID returned by bulk_import_orders. Omit to list your recent imports."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(20)
            .default(5)
            .describe("Max recent imports returned when importId is omitted (1-20)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ importId, limit }) => {
      try {
        const tenant = getTenant();
        if (importId) {
          const detail = await forTenant(tenant, (tx) =>
            getImportStatusForUser(tx, tenant, importId),
          );
          if (!detail) {
            return errorToolResult(
              `Import "${importId}" was not found for your account in company ${tenant.orgId}.`,
            );
          }

          const failureNote = detail.failureReason
            ? ` Reason: ${detail.failureReason}`
            : detail.failedRows.length > 0
              ? ` First failures: ${detail.failedRows
                  .slice(0, 5)
                  .map((f) => `row ${f.rowNumber} (${f.reason})`)
                  .join("; ")}${detail.failedRowsTruncated ? `; +${detail.totalFailedRowsCount - detail.failedRows.length} more` : ""}.`
              : "";

          return jsonToolResult(
            `Import ${detail.importId}: status=${detail.status}, finished=${detail.isFinished}, batches=${detail.batchesProcessed}/${detail.totalBatches}, succeeded=${detail.rowsSucceeded}/${detail.totalRows}, failed=${detail.rowsFailed}.${failureNote}`,
            { importJob: detail },
          );
        }

        const imports = await forTenant(tenant, (tx) => listUserImports(tx, tenant, limit));
        return jsonToolResult(
          imports.length === 0
            ? `No bulk imports found for your account in company ${tenant.orgId}.`
            : `Found ${imports.length} bulk import(s) for your account in company ${tenant.orgId}: ${imports
                .map((j) => `${j.importId}=${j.status} (${j.rowsSucceeded}/${j.totalRows} ok, ${j.rowsFailed} failed)`)
                .join(", ")}.`,
          { orgId: tenant.orgId, imports },
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // Step 13: Durable multi-step sales report workflows (`start_sales_report`, `get_report_status`, `approve_report`)
  const isoDateSchema = z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD UTC date.");

  const subtractOneYearUtc = (isoDate: string): string => {
    const parsed = new Date(`${isoDate}T00:00:00Z`);
    parsed.setUTCFullYear(parsed.getUTCFullYear() - 1);
    return parsed.toISOString().slice(0, 10);
  };

  server.registerTool(
    "start_sales_report",
    {
      title: "Start Durable Sales Report Workflow",
      description:
        "Launch an asynchronous Cloudflare Workflow to scan one year of your company's non-cancelled sales orders in pages, compute monthly/product/customer totals, and pause for manager approval before publishing. Returns a reportId immediately.",
      inputSchema: z
        .object({
          periodStart: isoDateSchema
            .optional()
            .describe("Inclusive start date (YYYY-MM-DD). Defaults to one year before periodEnd."),
          periodEnd: isoDateSchema
            .optional()
            .describe("Inclusive end date (YYYY-MM-DD). Defaults to today UTC."),
          pageSize: z
            .number()
            .int()
            .min(1)
            .max(100)
            .default(25)
            .describe("Orders scanned per durable Workflow page step (1-100, default 25)."),
          prePublishDelaySeconds: z
            .number()
            .int()
            .min(0)
            .max(60)
            .default(2)
            .describe("Optional verification settlement pause in seconds after approval before publish (0-60, default 2)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ periodStart, periodEnd, pageSize, prePublishDelaySeconds }) => {
      try {
        const tenant = getTenant();
        const limited = await enforceWriteQuota(tenant);
        if (limited) return limited;

        const resolvedEnd = periodEnd ?? new Date().toISOString().slice(0, 10);
        const resolvedStart = periodStart ?? subtractOneYearUtc(resolvedEnd);
        const startMs = Date.parse(`${resolvedStart}T00:00:00Z`);
        const endMs = Date.parse(`${resolvedEnd}T00:00:00Z`);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
          return errorToolResult(
            `Invalid report date range: periodStart (${resolvedStart}) must be on or before periodEnd (${resolvedEnd}).`,
          );
        }
        const spanDays = (endMs - startMs) / 86_400_000;
        if (spanDays > 366) {
          return errorToolResult(
            `Invalid report date range: window cannot exceed 366 days (${resolvedStart}..${resolvedEnd} is ${Math.round(spanDays)} days).`,
          );
        }

        const env = getEnv();
        if (!env.SALES_REPORT_WORKFLOW?.create) {
          return errorToolResult(
            "Workflow binding SALES_REPORT_WORKFLOW is unavailable on this Worker environment.",
          );
        }

        const reportId = `RPT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const envelope = createTenantEnvelope(tenant);

        const initialRecord = await forTenant(tenant, (tx) =>
          initSalesReportInTx(tx, tenant, {
            reportId,
            workflowInstanceId: reportId,
            requestId: envelope.requestId,
            periodStart: resolvedStart,
            periodEnd: resolvedEnd,
            currentStep: "queued",
          }),
        );

        const params: SalesReportWorkflowParams = {
          reportId,
          envelope,
          periodStart: resolvedStart,
          periodEnd: resolvedEnd,
          pageSize,
          prePublishDelaySeconds,
        };

        try {
          await env.SALES_REPORT_WORKFLOW.create({
            id: reportId,
            params,
          });
        } catch (wfErr) {
          const reason = `Failed starting Workflow instance: ${wfErr instanceof Error ? wfErr.message : String(wfErr)}`;
          await forTenant(tenant, (tx) =>
            markSalesReportFailedInTx(tx, tenant.orgId, reportId, {
              reason,
              currentStep: "start-failed",
            }),
          );
          return errorToolResult(`${reason} Retry start_sales_report.`);
        }

        return jsonToolResult(
          `Started durable sales report workflow ${reportId} for company ${tenant.orgId} covering ${resolvedStart}..${resolvedEnd} (pageSize=${pageSize}). Call get_report_status with reportId "${reportId}" to watch progress and see when it reaches awaiting_approval.`,
          {
            report: initialRecord,
            workflowInstanceId: reportId,
            workflowName: "learn-mcp-step-13-sales-report",
          },
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get Sales Report Workflow Status",
      description:
        "Inspect durable sales report workflow progress, computed totals (by month, product, and customer), and approval/publish/refusal status strictly for the active company.",
      inputSchema: z
        .object({
          reportId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Report ID returned by start_sales_report. Omit to list recent reports for your company."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(20)
            .default(5)
            .describe("Max recent reports returned when reportId is omitted (1-20)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ reportId, limit }) => {
      try {
        const tenant = getTenant();
        const env = getEnv();

        if (reportId) {
          const report = await forTenant(tenant, (tx) =>
            getSalesReportForCaller(tx, tenant, reportId),
          );
          if (!report) {
            return errorToolResult(
              `Report "${reportId}" was not found for your account in company ${tenant.orgId}.`,
            );
          }

          let workflowStatus: { status: string; error?: string } | null = null;
          if (env.SALES_REPORT_WORKFLOW?.get) {
            try {
              const instance = await env.SALES_REPORT_WORKFLOW.get(report.workflowInstanceId);
              const rawStatus = await instance.status();
              workflowStatus = {
                status: rawStatus.status,
                ...(rawStatus.error ? { error: rawStatus.error.message } : {}),
              };
            } catch {
              workflowStatus = null;
            }
          }

          const summarySnippet = report.summary
            ? ` Summary (${report.periodStart}..${report.periodEnd}): ${report.summary.byMonth.length} month(s), ${report.summary.byProduct.length} product(s), ${report.summary.byCustomer.length} customer(s)${
                report.summary.byProduct[0]
                  ? `; top product=${report.summary.byProduct[0].sku} (${report.currency} ${report.summary.byProduct[0].totalRevenue.toFixed(2)})`
                  : ""
              }${
                report.summary.byCustomer[0]
                  ? `; top customer=${report.summary.byCustomer[0].customerName} (${report.currency} ${report.summary.byCustomer[0].totalRevenue.toFixed(2)})`
                  : ""
              }.`
            : "";

          const noteSuffix = report.failureReason
            ? ` Reason: ${report.failureReason}`
            : report.status === "awaiting_approval"
              ? ` Ready for manager review via approve_report(reportId="${report.reportId}").`
              : "";

          return jsonToolResult(
            `Report ${report.reportId}: status=${report.status}, step=${report.currentStep}, pagesScanned=${report.pagesScanned}, orders=${report.totalOrders}, units=${report.totalUnits}, revenue=${report.currency} ${report.totalRevenue.toFixed(2)}.${summarySnippet}${noteSuffix}`,
            {
              report,
              workflowStatus,
            },
          );
        }

        const reports = await forTenant(tenant, (tx) =>
          listSalesReportsForCaller(tx, tenant, limit),
        );
        return jsonToolResult(
          reports.length === 0
            ? `No sales reports found for your account in company ${tenant.orgId}.`
            : `Found ${reports.length} sales report(s) for company ${tenant.orgId}: ${reports
                .map(
                  (r) =>
                    `${r.reportId}=${r.status} (${r.totalOrders} orders, ${r.currency} ${r.totalRevenue.toFixed(2)})`,
                )
                .join(", ")}.`,
          { orgId: tenant.orgId, reports },
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve or Reject Sales Report",
      description:
        "Company admin/owner only. Send a manager approval or rejection decision to a paused sales report workflow. Right before publishing, the workflow re-checks live membership and admin role for both starter and approver.",
      inputSchema: z
        .object({
          reportId: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .describe("Report ID currently awaiting approval."),
          approved: z
            .boolean()
            .default(true)
            .describe("Set true to approve publishing, or false to reject the report."),
          note: z
            .string()
            .trim()
            .min(1)
            .max(280)
            .optional()
            .describe("Optional manager review note (1-280 chars)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ reportId, approved, note }) => {
      try {
        const tenant = getTenant();
        const limited = await enforceWriteQuota(tenant);
        if (limited) return limited;

        if (!isAdminRole(tenant.role)) {
          return errorToolResult(
            `Forbidden (403): Only company admins or owners may approve or reject sales reports (current role: "${tenant.role}").`,
          );
        }

        const env = getEnv();
        if (!env.SALES_REPORT_WORKFLOW?.get) {
          return errorToolResult(
            "Workflow binding SALES_REPORT_WORKFLOW is unavailable on this Worker environment.",
          );
        }

        const report = await forTenant(tenant, (tx) =>
          getSalesReportForCaller(tx, tenant, reportId),
        );
        if (!report) {
          return errorToolResult(
            `Report "${reportId}" was not found for your company ${tenant.orgId}.`,
          );
        }

        if (report.status !== "awaiting_approval") {
          return errorToolResult(
            `Report "${reportId}" cannot be ${approved ? "approved" : "rejected"} right now because its status is "${report.status}" (step: ${report.currentStep}).${
              report.status === "running"
                ? " Call get_report_status again once order scanning reaches awaiting_approval."
                : ""
            }`,
          );
        }

        const payload: ReportApprovalEventPayload = {
          approved,
          approverUserId: tenant.userId,
          note: note ?? null,
          approvedAt: new Date().toISOString(),
        };

        const instance = await env.SALES_REPORT_WORKFLOW.get(report.workflowInstanceId);
        await instance.sendEvent({
          type: "report-approval",
          payload,
        });

        return jsonToolResult(
          `${approved ? "Approval" : "Rejection"} event sent to report ${report.reportId} by ${tenant.userId} (role=${tenant.role}). The workflow will re-verify starter membership and approver admin role right before publishing; call get_report_status with reportId "${report.reportId}" to confirm final state.`,
          {
            reportId: report.reportId,
            workflowInstanceId: report.workflowInstanceId,
            orgId: tenant.orgId,
            approved,
            approverUserId: tenant.userId,
            note: note ?? null,
          },
        );
      } catch (err) {
        return errorToolResult(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
