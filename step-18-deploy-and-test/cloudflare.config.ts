import { type CloudflareConfig, bindings, defineConfig, exports, triggers } from "cf/config";

interface EnvironmentResources {
  readonly appEnv: "development" | "staging" | "production";
  readonly workerName: string;
  readonly baseUrl: string;
  readonly authDbName: string;
  readonly authDbId: string;
  readonly kvId: string;
  readonly hyperdriveSharedId: string;
  readonly hyperdriveEnterpriseId: string;
  readonly importsQueue: string;
  readonly importsDlq: string;
  readonly eventsQueue: string;
  readonly eventsDlq: string;
  readonly salesReportWorkflow: string;
}

const STAGING_RESOURCES: EnvironmentResources = {
  appEnv: "staging",
  workerName: "learn-mcp-step-18-staging",
  baseUrl: "https://learn-mcp-step-18-staging.tayyab110603.workers.dev",
  authDbName: "learn-mcp-step-18-staging-auth",
  authDbId: "04c34d8c-af8c-4659-94fe-ae7e158618bf",
  kvId: "c1b6425a34f24f578ef1b2e19275edf4",
  // Dedicated Neon step-18-staging branch (ep-solitary-term-benpqqi3.c-9.us-east-2.aws.neon.tech), caching disabled
  hyperdriveSharedId: "4c447b208b594db79591bc2eaf0f8ed9",
  hyperdriveEnterpriseId: "d4545ee580fd4fca9e24cf1580c29647",
  importsQueue: "learn-mcp-step-18-staging-order-imports",
  importsDlq: "learn-mcp-step-18-staging-order-imports-dlq",
  eventsQueue: "learn-mcp-step-18-staging-events",
  eventsDlq: "learn-mcp-step-18-staging-events-dlq",
  salesReportWorkflow: "learn-mcp-step-18-staging-sales-report",
};

const DEVELOPMENT_RESOURCES: EnvironmentResources = {
  // Local dev binds to staging IDs + localhost URLs (overridden locally via .dev.vars) so local runs never touch production.
  ...STAGING_RESOURCES,
  appEnv: "development",
  workerName: "learn-mcp-step-18-dev",
  baseUrl: "http://localhost:8787",
};

const PRODUCTION_RESOURCES: EnvironmentResources = {
  appEnv: "production",
  workerName: "learn-mcp-step-18",
  baseUrl: "https://learn-mcp-step-18.tayyab110603.workers.dev",
  authDbName: "learn-mcp-step-18-auth",
  authDbId: "7a34c613-d4e1-4410-a7ca-2db3f4f80e39",
  kvId: "db9ec041b06b4635843b4d2949889714",
  // Dedicated Neon step-18 branch (ep-red-scene-behj0yce.c-9.us-east-2.aws.neon.tech), caching disabled
  hyperdriveSharedId: "72a1a05715464dfabc5c7dd3beb9efbf",
  hyperdriveEnterpriseId: "2bdfb35765ad40ac8e461eb71d03befe",
  importsQueue: "learn-mcp-step-18-order-imports",
  importsDlq: "learn-mcp-step-18-order-imports-dlq",
  eventsQueue: "learn-mcp-step-18-events",
  eventsDlq: "learn-mcp-step-18-events-dlq",
  salesReportWorkflow: "learn-mcp-step-18-sales-report",
};

function buildWorkerConfig(cfg: EnvironmentResources) {
  return {
    worker: {
      name: cfg.workerName,
      entrypoint: "./src/index.ts",
      compatibilityDate: "2026-12-16",
      workersDev: true,
      /*
       * Custom domain cutover (requires a Cloudflare DNS zone on this account; see PRODUCTION_PLAN.md):
       * routes: [{ pattern: cfg.appEnv === "staging" ? "staging-mcp.stockroom.example/*" : "mcp.stockroom.example/*", customDomain: true }],
       * Update baseUrl above to https://staging-mcp.stockroom.example or https://mcp.stockroom.example.
       */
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
          name: cfg.salesReportWorkflow,
          defaultRetention: {
            successRetention: "2 days",
            errorRetention: "2 days",
          },
        }),
      },
      triggers: [
        triggers.queue({
          name: cfg.importsQueue,
          deadLetterQueue: cfg.importsDlq,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          retryDelay: 5,
          maxConcurrency: 2,
        }),
        triggers.queue({
          name: cfg.eventsQueue,
          deadLetterQueue: cfg.eventsDlq,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          retryDelay: 5,
          maxConcurrency: 2,
        }),
      ],
      env: {
        APP_ENV: bindings.text(cfg.appEnv),
        // Separate per-environment auth & HMAC secrets stored via `cf deploy --secrets-file` or `cf workers secrets` (never committed).
        BETTER_AUTH_SECRET: bindings.secret(),
        REQUEST_STATE_HMAC_SECRET: bindings.secret(),
        BETTER_AUTH_URL: bindings.text(cfg.baseUrl),
        MCP_RESOURCE: bindings.text(`${cfg.baseUrl}/mcp`),
        EMBED_MODE: bindings.text("real"),
        SIMILARITY_THRESHOLD: bindings.text("0.58"),
        // Workers AI binding for @cf/baai/bge-m3 1,024-d query/passage embeddings.
        AI: bindings.ai(),
        // Strongly consistent per-user draft orders, quota counters, and event subscriptions (named org:<orgId>:user:<userId>).
        USER_STATE: bindings.durableObject({
          worker: cfg.workerName,
          exportName: "UserState",
        }),
        // Environment-isolated producer queues consumed by this Worker with retries + DLQ.
        ORDER_IMPORTS_QUEUE: bindings.queue({
          name: cfg.importsQueue,
        }),
        ORDER_EVENTS_QUEUE: bindings.queue({
          name: cfg.eventsQueue,
        }),
        // Environment-isolated durable Workflow (backed by MCP Tasks extension & fallback tools).
        SALES_REPORT_WORKFLOW: bindings.workflow({
          name: cfg.salesReportWorkflow,
          worker: cfg.workerName,
          exportName: "GenerateSalesReportWorkflow",
        }),
        // Isolated D1 database per environment (auth + tenants registry only).
        AUTH_DB: bindings.d1({
          name: cfg.authDbName,
          id: cfg.authDbId,
        }),
        // Isolated KV namespace per environment keyed exclusively with tenantKey(ctx, "settings").
        TENANT_KV: bindings.kv({
          id: cfg.kvId,
        }),
        // Shared-tier Neon Hyperdrive (Forced RLS as stockroom_app, caching disabled).
        HYPERDRIVE: bindings.hyperdrive({
          id: cfg.hyperdriveSharedId,
        }),
        // Enterprise-tier Neon Hyperdrive (dedicated stockroom_enterprise DB, caching disabled).
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
          id: cfg.hyperdriveEnterpriseId,
        }),
      },
    },
  } satisfies CloudflareConfig;
}

export default defineConfig(({ mode }) => {
  switch (mode) {
    case "staging":
      return buildWorkerConfig(STAGING_RESOURCES);
    case "development":
      return buildWorkerConfig(DEVELOPMENT_RESOURCES);
    case "production":
    default:
      return buildWorkerConfig(PRODUCTION_RESOURCES);
  }
});
