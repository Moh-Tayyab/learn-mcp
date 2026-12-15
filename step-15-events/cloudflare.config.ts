import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-15",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-13",
    workersDev: true,
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
      },
      traces: {
        enabled: true,
        headSamplingRate: 1,
      },
    },
    exports: {
      default: exports.worker(),
      UserState: exports.durableObject({ storage: "sqlite" }),
      GenerateSalesReportWorkflow: exports.workflow({
        name: "learn-mcp-step-15-sales-report",
        defaultRetention: {
          successRetention: "2 days",
          errorRetention: "2 days",
        },
      }),
    },
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-15-order-imports",
        deadLetterQueue: "learn-mcp-step-15-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 5,
        maxConcurrency: 2,
      }),
      triggers.queue({
        name: "learn-mcp-step-15-events",
        deadLetterQueue: "learn-mcp-step-15-events-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 2,
        maxRetries: 3,
        retryDelay: 5,
        maxConcurrency: 2,
      }),
    ],
    env: {
      // Auth secret is stored via Cloudflare Worker secrets / .dev.vars locally.
      BETTER_AUTH_SECRET: bindings.secret(),
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-15.billionairehack35.workers.dev",
      ),
      MCP_RESOURCE: bindings.text(
        "https://learn-mcp-step-15.billionairehack35.workers.dev/mcp",
      ),
      EMBED_MODE: bindings.text("real"),
      SIMILARITY_THRESHOLD: bindings.text("0.58"),
      // Workers AI binding for @cf/baai/bge-m3 1,024-d query/passage embeddings.
      AI: bindings.ai(),
      // Strongly consistent per-user draft orders, quota counters, and event subscriptions (named org:<orgId>:user:<userId>).
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-15",
        exportName: "UserState",
      }),
      // Producer queue for background CSV order imports (consumed by this Worker with retries + DLQ).
      ORDER_IMPORTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-15-order-imports",
      }),
      // Producer queue for domain event webhook fan-out (order.created, sales.threshold_reached).
      ORDER_EVENTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-15-events",
      }),
      // Durable multi-step sales report workflow (backed by MCP Tasks extension & fallback tools).
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: "learn-mcp-step-15-sales-report",
        worker: "learn-mcp-step-15",
        exportName: "GenerateSalesReportWorkflow",
      }),
      // Auth database only (Better Auth users, sessions, organizations, members, OAuth tokens, tenant registry).
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-15-auth",
        id: "05973b87-825f-4ee0-b6a9-414d0925235b",
      }),
      // Per-tenant settings cache keyed exclusively with tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "9eb0f4c83cd74274aff85ffe690a93fa",
      }),
      // Shared-tier tenants: Postgres neondb on step-15 branch with pgvector + Forced RLS as stockroom_app (caching disabled).
      HYPERDRIVE: bindings.hyperdrive({
        id: "fa9be39525a3449a8c936bc9a04b061c",
      }),
      // Enterprise-tier tenants: dedicated Postgres database stockroom_enterprise on step-15 branch (caching disabled).
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "81292217cf6640c1b74282b6f6c82ed7",
      }),
    },
  },
});
