import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-09",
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
        "https://learn-mcp-step-09.moh-tayyab.workers.dev",
      ),
      MCP_RESOURCE: bindings.text(
        "https://learn-mcp-step-09.moh-tayyab.workers.dev/mcp",
      ),
      EMBED_MODE: bindings.text("real"),
      SIMILARITY_THRESHOLD: bindings.text("0.58"),
      // Workers AI binding for @cf/baai/bge-m3 1,024-d query/passage embeddings.
      AI: bindings.ai(),
      // Auth database only (Better Auth users, sessions, organizations, members, OAuth tokens, tenant registry).
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-09-auth",
        id: "5c1a672b-954b-4e3a-b93d-6df39defe2ce",
      }),
      // Per-tenant settings cache keyed exclusively with tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "1fda4668f18b4dbaa552ea071f460232",
      }),
      // Shared-tier tenants: Postgres neondb on step-09 branch with pgvector + Forced RLS as stockroom_app (--caching-disabled).
      HYPERDRIVE: bindings.hyperdrive({
        id: "138aa85951d045128d016c02237c9286",
      }),
      // Enterprise-tier tenants: dedicated Postgres database stockroom_enterprise on step-09 branch (--caching-disabled).
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "4a10bc1e09bf47b3ac666d018b993728",
      }),
    },
  },
});
