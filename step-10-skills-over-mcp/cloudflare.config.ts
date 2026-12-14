import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-10",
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
    env: {
      // Auth secret is stored via Cloudflare Worker secrets / .dev.vars locally.
      BETTER_AUTH_SECRET: bindings.secret(),
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-10.moh-tayyab.workers.dev",
      ),
      MCP_RESOURCE: bindings.text(
        "https://learn-mcp-step-10.moh-tayyab.workers.dev/mcp",
      ),
      EMBED_MODE: bindings.text("real"),
      SIMILARITY_THRESHOLD: bindings.text("0.58"),
      // Workers AI binding for @cf/baai/bge-m3 1,024-d query/passage embeddings.
      AI: bindings.ai(),
      // Auth database only (Better Auth users, sessions, organizations, members, OAuth tokens, tenant registry).
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-10-auth",
        id: "a2b144c5-d469-47b6-96b5-0decb719c33d",
      }),
      // Per-tenant settings cache keyed exclusively with tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "62ab7f5523fc4733b1219e3a3a6d2922",
      }),
      // Shared-tier tenants: Postgres neondb on step-10 branch with pgvector + Forced RLS as stockroom_app (caching disabled).
      HYPERDRIVE: bindings.hyperdrive({
        id: "9103beda1694459d83a5d84ed3cfb11f",
      }),
      // Enterprise-tier tenants: dedicated Postgres database stockroom_enterprise on step-10 branch (caching disabled).
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "4862994f18f44ffb8daaae60a35a3732",
      }),
    },
  },
});
