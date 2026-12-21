import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-17",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-16",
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
        name: "learn-mcp-step-17-sales-report",
        defaultRetention: {
          successRetention: "2 days",
          errorRetention: "2 days",
        },
      }),
    },
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-17-order-imports",
        deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 5,
        maxConcurrency: 2,
      }),
      triggers.queue({
        name: "learn-mcp-step-17-events",
        deadLetterQueue: "learn-mcp-step-17-events-dlq",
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
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.tayyab110603.workers.dev"),
      MCP_RESOURCE: bindings.text("https://learn-mcp-step-17.tayyab110603.workers.dev/mcp"),
      EMBED_MODE: bindings.text("real"),
      SIMILARITY_THRESHOLD: bindings.text("0.58"),
      // Workers AI binding for @cf/baai/bge-m3 1,024-d query/passage embeddings.
      AI: bindings.ai(),
      // Strongly consistent per-user draft orders, quota counters, and event subscriptions (named org:<orgId>:user:<userId>).
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-17",
        exportName: "UserState",
      }),
      // Producer queue for background CSV order imports (consumed by this Worker with retries + DLQ).
      ORDER_IMPORTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-17-order-imports",
      }),
      // Producer queue for domain event webhook fan-out (order.created, sales.threshold_reached).
      ORDER_EVENTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-17-events",
      }),
      // Durable multi-step sales report workflow (backed by MCP Tasks extension & fallback tools).
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: "learn-mcp-step-17-sales-report",
        worker: "learn-mcp-step-17",
        exportName: "GenerateSalesReportWorkflow",
      }),
      // Auth database only (Better Auth users, sessions, organizations, members, OAuth tokens, tenant registry).
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-17-auth",
        id: "24644391-bd96-49cc-87ee-6651ae0589c6",
      }),
      // Per-tenant settings cache keyed exclusively with tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "8690d17f4b48410fb6c9fba88bc0702c",
      }),
      // Shared-tier tenants: Postgres neondb on step-17 branch with pgvector + Forced RLS as stockroom_app (caching disabled).
      HYPERDRIVE: bindings.hyperdrive({
        id: "5374bd8ecc1e432db6b034c818e212c1",
      }),
      // Enterprise-tier tenants: dedicated Postgres database stockroom_enterprise on step-17 branch (caching disabled).
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "5240c950af0b461bbbe05ac64b9f6dfb",
      }),
    },
  },
});
