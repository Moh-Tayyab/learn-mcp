import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-11",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-11",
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
    },
    env: {
      // Auth secret is stored via Cloudflare Worker secrets / .dev.vars locally.
      BETTER_AUTH_SECRET: bindings.secret(),
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-11.billionairehack35.workers.dev",
      ),
      MCP_RESOURCE: bindings.text(
        "https://learn-mcp-step-11.billionairehack35.workers.dev/mcp",
      ),
      EMBED_MODE: bindings.text("real"),
      SIMILARITY_THRESHOLD: bindings.text("0.58"),
      // Workers AI binding for @cf/baai/bge-m3 1,024-d query/passage embeddings.
      AI: bindings.ai(),
      // Strongly consistent per-user draft orders and write rate limits (named org:<orgId>:user:<userId>).
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-11",
        exportName: "UserState",
      }),
      // Auth database only (Better Auth users, sessions, organizations, members, OAuth tokens, tenant registry).
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-11-auth",
        id: "29eaecb6-f2e8-439a-8a63-623639f46b52",
      }),
      // Per-tenant settings cache keyed exclusively with tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "85d5c8f9bf4c4cf7b06cd971cfc928ca",
      }),
      // Shared-tier tenants: Postgres neondb on step-11 branch with pgvector + Forced RLS as stockroom_app (caching disabled).
      HYPERDRIVE: bindings.hyperdrive({
        id: "a8055ce6a4d44058896152af2d0bcbec",
      }),
      // Enterprise-tier tenants: dedicated Postgres database stockroom_enterprise on step-11 branch (caching disabled).
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "b6143961f9c64606995c5edc6961a441",
      }),
    },
  },
});
