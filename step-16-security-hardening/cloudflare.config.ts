import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-16",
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
        name: "learn-mcp-step-16-sales-report",
        defaultRetention: {
          successRetention: "2 days",
          errorRetention: "2 days",
        },
      }),
    },
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-16-order-imports",
        deadLetterQueue: "learn-mcp-step-16-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 5,
        maxConcurrency: 2,
      }),
      triggers.queue({
        name: "learn-mcp-step-16-events",
        deadLetterQueue: "learn-mcp-step-16-events-dlq",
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
      // Dedicated HMAC secret for sealing 2026-07-28 input_required requestState & confirmation tokens.
      REQUEST_STATE_HMAC_SECRET: bindings.secret(),
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-16.tayyab110603.workers.dev"),
      MCP_RESOURCE: bindings.text("https://learn-mcp-step-16.tayyab110603.workers.dev/mcp"),
      EMBED_MODE: bindings.text("real"),
      SIMILARITY_THRESHOLD: bindings.text("0.58"),
      // Workers AI binding for @cf/baai/bge-m3 1,024-d query/passage embeddings.
      AI: bindings.ai(),
      // Strongly consistent per-user draft orders, quota counters, and event subscriptions (named org:<orgId>:user:<userId>).
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-16",
        exportName: "UserState",
      }),
      // Producer queue for background CSV order imports (consumed by this Worker with retries + DLQ).
      ORDER_IMPORTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-16-order-imports",
      }),
      // Producer queue for domain event webhook fan-out (order.created, sales.threshold_reached).
      ORDER_EVENTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-16-events",
      }),
      // Durable multi-step sales report workflow (backed by MCP Tasks extension & fallback tools).
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: "learn-mcp-step-16-sales-report",
        worker: "learn-mcp-step-16",
        exportName: "GenerateSalesReportWorkflow",
      }),
      // Auth database only (Better Auth users, sessions, organizations, members, OAuth tokens, tenant registry).
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-16-auth",
        id: "5a825630-11a6-41c6-859e-f1fcce7bae87",
      }),
      // Per-tenant settings cache keyed exclusively with tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "2d789330a5ff44efa442cdca21bcbf7f",
      }),
      // Shared-tier tenants: Postgres neondb on step-16 branch with pgvector + Forced RLS as stockroom_app (caching disabled).
      HYPERDRIVE: bindings.hyperdrive({
        id: "9ed254bcaf8c490d9bdfba8b920b0c41",
      }),
      // Enterprise-tier tenants: dedicated Postgres database stockroom_enterprise on step-16 branch (caching disabled).
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "3c8a29eb01364277a90fd40567958bf9",
      }),
    },
  },
});
