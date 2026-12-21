import { type CloudflareConfig, bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig(({ mode }) => {
  const isDev = mode === "development";
  const baseUrl = isDev
    ? "http://localhost:8787"
    : "https://learn-mcp-step-20.programmerdev72.workers.dev";
  const workerName = isDev ? "learn-mcp-step-20-dev" : "learn-mcp-step-20";

  return {
    worker: {
      name: workerName,
      entrypoint: "./src/index.ts",
      compatibilityDate: "2026-12-19",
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
        CompanyUsage: exports.durableObject({ storage: "sqlite" }),
        GenerateSalesReportWorkflow: exports.workflow({
          name: "learn-mcp-step-20-sales-report",
          defaultRetention: {
            successRetention: "2 days",
            errorRetention: "2 days",
          },
        }),
      },
      triggers: [
        triggers.queue({
          name: "learn-mcp-step-20-order-imports",
          deadLetterQueue: "learn-mcp-step-20-order-imports-dlq",
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          retryDelay: 5,
          maxConcurrency: 2,
        }),
        triggers.queue({
          name: "learn-mcp-step-20-events",
          deadLetterQueue: "learn-mcp-step-20-events-dlq",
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
        // Stripe test-mode credentials (upload via `cf deploy --secrets-file`, never commit real keys).
        STRIPE_SECRET_KEY: bindings.secret(),
        STRIPE_WEBHOOK_SECRET: bindings.secret(),
        STRIPE_PRICE_PRO: bindings.text("price_1Up46XHMZyUcoDVjOq7EhrNU"),
        STRIPE_PRICE_TEAM: bindings.text("price_1Up46gHMZyUcoDVj10Juaa8z"),
        BETTER_AUTH_URL: bindings.text(baseUrl),
        MCP_RESOURCE: bindings.text(`${baseUrl}/mcp`),
        EMBED_MODE: bindings.text("real"),
        SIMILARITY_THRESHOLD: bindings.text("0.58"),
        // Workers AI binding for @cf/baai/bge-m3 1,024-d query/passage embeddings.
        AI: bindings.ai(),
        // Strongly consistent per-user draft orders, rate limits, and event subscriptions (`org:<orgId>:user:<userId>`).
        USER_STATE: bindings.durableObject({
          worker: workerName,
          exportName: "UserState",
        }),
        // Strongly consistent per-company monthly quota counters (`org:<orgId>`).
        COMPANY_USAGE: bindings.durableObject({
          worker: workerName,
          exportName: "CompanyUsage",
        }),
        // Producer queue for background CSV order imports (consumed by this Worker with retries + DLQ).
        ORDER_IMPORTS_QUEUE: bindings.queue({
          name: "learn-mcp-step-20-order-imports",
        }),
        // Producer queue for domain event webhook fan-out.
        ORDER_EVENTS_QUEUE: bindings.queue({
          name: "learn-mcp-step-20-events",
        }),
        // Durable multi-step sales report workflow (backed by MCP Tasks extension & fallback tools).
        SALES_REPORT_WORKFLOW: bindings.workflow({
          name: "learn-mcp-step-20-sales-report",
          worker: workerName,
          exportName: "GenerateSalesReportWorkflow",
        }),
        // Dedicated auth database on account4 (Better Auth users, sessions, organizations, members, OAuth tokens, tenant registry).
        AUTH_DB: bindings.d1({
          name: "learn-mcp-step-20-auth",
          id: "11dc7650-f909-4c4a-8817-490628ac2c51",
        }),
        // Per-tenant settings cache keyed exclusively with tenantKey(ctx, "settings").
        TENANT_KV: bindings.kv({
          id: "45a0ccb7031346148cc7f8f72fc77e9c",
        }),
        // Shared-tier Neon Hyperdrive on step-20 branch (account4, Forced RLS as stockroom_app, caching disabled).
        HYPERDRIVE: bindings.hyperdrive({
          id: "8561bb185e3a4636a443e5dcb7c859d9",
        }),
        // Enterprise-tier Neon Hyperdrive on step-20 branch (account4, dedicated stockroom_enterprise DB, caching disabled).
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
          id: "9ba7461d7d0c49b88f9638d8920d657e",
        }),
      },
    },
  } satisfies CloudflareConfig;
});
