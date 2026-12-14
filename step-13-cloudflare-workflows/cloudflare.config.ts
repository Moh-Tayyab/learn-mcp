import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-13",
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
        name: "learn-mcp-step-13-sales-report",
        defaultRetention: {
          successRetention: "2 days",
          errorRetention: "2 days",
        },
      }),
    },
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-13-order-imports",
        deadLetterQueue: "learn-mcp-step-13-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 5,
        maxConcurrency: 2,
      }),
    ],
    env: {
      // Auth secret is stored via Cloudflare Worker secrets / .dev.vars locally.
      BETTER_AUTH_SECRET: bindings.secret(),
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-13.billionairehack35.workers.dev",
      ),
      MCP_RESOURCE: bindings.text(
        "https://learn-mcp-step-13.billionairehack35.workers.dev/mcp",
      ),
      EMBED_MODE: bindings.text("real"),
      SIMILARITY_THRESHOLD: bindings.text("0.58"),
      // Workers AI binding for @cf/baai/bge-m3 1,024-d query/passage embeddings.
      AI: bindings.ai(),
      // Strongly consistent per-user draft orders and write rate limits (named org:<orgId>:user:<userId>).
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-13",
        exportName: "UserState",
      }),
      // Producer queue for background CSV order imports (consumed by this Worker with retries + DLQ).
      ORDER_IMPORTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-13-order-imports",
      }),
      // Durable multi-step sales report workflow (exported & bound inside this Worker).
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: "learn-mcp-step-13-sales-report",
        worker: "learn-mcp-step-13",
        exportName: "GenerateSalesReportWorkflow",
      }),
      // Auth database only (Better Auth users, sessions, organizations, members, OAuth tokens, tenant registry).
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-13-auth",
        id: "131ca633-a57f-40d8-8c20-01cca203592e",
      }),
      // Per-tenant settings cache keyed exclusively with tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "78f45231ddb8480d815b1953a0b676ef",
      }),
      // Shared-tier tenants: Postgres neondb on step-13 branch with pgvector + Forced RLS as stockroom_app (caching disabled).
      HYPERDRIVE: bindings.hyperdrive({
        id: "26eecf8e27c64a4fa884de68160cd6d4",
      }),
      // Enterprise-tier tenants: dedicated Postgres database stockroom_enterprise on step-13 branch (caching disabled).
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "1a69002448ed48d9987c005b4327920b",
      }),
    },
  },
});
