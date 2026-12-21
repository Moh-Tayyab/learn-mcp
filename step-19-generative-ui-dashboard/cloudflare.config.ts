import { type CloudflareConfig, bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig(({ mode }) => {
  const isDev = mode === "development";
  const baseUrl = isDev
    ? "http://localhost:8787"
    : "https://learn-mcp-step-19.tayyab110603.workers.dev";
  const workerName = isDev ? "learn-mcp-step-19-dev" : "learn-mcp-step-19";

  return {
    worker: {
      name: workerName,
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
          name: "learn-mcp-step-19-sales-report",
          defaultRetention: {
            successRetention: "2 days",
            errorRetention: "2 days",
          },
        }),
      },
      triggers: [
        triggers.queue({
          name: "learn-mcp-step-19-order-imports",
          deadLetterQueue: "learn-mcp-step-19-order-imports-dlq",
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          retryDelay: 5,
          maxConcurrency: 2,
        }),
        triggers.queue({
          name: "learn-mcp-step-19-events",
          deadLetterQueue: "learn-mcp-step-19-events-dlq",
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          retryDelay: 5,
          maxConcurrency: 2,
        }),
      ],
      env: {
        APP_ENV: bindings.text(isDev ? "development" : "production"),
        BETTER_AUTH_SECRET: bindings.secret(),
        REQUEST_STATE_HMAC_SECRET: bindings.secret(),
        BETTER_AUTH_URL: bindings.text(baseUrl),
        MCP_RESOURCE: bindings.text(`${baseUrl}/mcp`),
        EMBED_MODE: bindings.text("real"),
        SIMILARITY_THRESHOLD: bindings.text("0.58"),
        // Workers AI binding for @cf/baai/bge-m3 1,024-d query/passage embeddings.
        AI: bindings.ai(),
        // Strongly consistent per-user draft orders, quota counters, and event subscriptions (`org:<orgId>:user:<userId>`).
        USER_STATE: bindings.durableObject({
          worker: workerName,
          exportName: "UserState",
        }),
        // Producer queue for background CSV order imports (consumed by this Worker with retries + DLQ).
        ORDER_IMPORTS_QUEUE: bindings.queue({
          name: "learn-mcp-step-19-order-imports",
        }),
        // Producer queue for domain event webhook fan-out.
        ORDER_EVENTS_QUEUE: bindings.queue({
          name: "learn-mcp-step-19-events",
        }),
        // Durable multi-step sales report workflow (backed by MCP Tasks extension & fallback tools).
        SALES_REPORT_WORKFLOW: bindings.workflow({
          name: "learn-mcp-step-19-sales-report",
          worker: workerName,
          exportName: "GenerateSalesReportWorkflow",
        }),
        // Dedicated auth database (Better Auth users, sessions, organizations, members, OAuth tokens, tenant registry).
        AUTH_DB: bindings.d1({
          name: "learn-mcp-step-19-auth",
          id: "87aad01c-8347-4179-a81c-8d059b2dedd8",
        }),
        // Per-tenant settings cache keyed exclusively with tenantKey(ctx, "settings").
        TENANT_KV: bindings.kv({
          id: "95bc8f476ce74c1186e6b01190370e69",
        }),
        // Shared-tier Neon Hyperdrive on step-19 branch (Forced RLS as stockroom_app, caching disabled).
        HYPERDRIVE: bindings.hyperdrive({
          id: "28121449d00b4685927b77659abf7c01",
        }),
        // Enterprise-tier Neon Hyperdrive on step-19 branch (dedicated stockroom_enterprise DB, caching disabled).
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
          id: "7841fae706614f95a48f1297018348e7",
        }),
      },
    },
  } satisfies CloudflareConfig;
});
