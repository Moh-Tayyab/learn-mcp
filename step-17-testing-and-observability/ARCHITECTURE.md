# Stockroom MCP — Module Boundaries & Architecture Guardrails (`learn-mcp-step-17`)

Every module owns one boundary so tenant isolation, security controls, and telemetry cannot be bypassed accidentally by future changes. `npm run check:architecture` (`scripts/check-architecture.sh`) verifies these rules on every CI push and local build.

---

## 1. Enforced Boundaries

| Layer / Module | Exclusive Responsibility | Architectural Rule Checked by `scripts/check-architecture.sh` |
| --- | --- | --- |
| **Database Routing & RLS (`src/db.ts`)** | Opens Postgres connections, routes `shared -> HYPERDRIVE` vs `enterprise -> HYPERDRIVE_ENTERPRISE`, runs `set_config('app.tenant_id', $1, true)` inside `BEGIN ... COMMIT` | `"pg"` and `new Client(` may ONLY appear in `src/db.ts`. No other `src/` file imports Postgres drivers or calls `set_config`. |
| **Tenant Context & Keys (`src/tenant.ts`)** | Verifies live D1 membership/role/tier and owns `tenantKey()`, `tenantObjectName()`, `createTenantEnvelope()` | KV reads/writes (`TENANT_KV.get/put/delete`) and Durable Object naming (`idFromName`) must route through `tenantKey()` / `tenantObjectName()` (`src/tenant.ts`, `src/user-state.ts`, `src/tools.ts`). Raw `org:` key construction elsewhere is rejected. |
| **Security Primitives (`src/security.ts`)** | JWT `iss`/`aud`/`exp` validation, per-tool/method scopes (`REQUIRED_TOOL_SCOPES`), HMAC-SHA256 `requestState` & `confirmationToken`, `wrapUntrustedData()`, `redactSecrets()` | `REQUEST_STATE_HMAC_SECRET` signing/verification is centralized in `src/security.ts`; `createWorker` / `mcp-handler.ts` / `tools.ts` delegate directly instead of duplicating crypto logic. |
| **Observability & Spans (`src/observability.ts`)** | Structured JSON logging (`logStructuredEvent`), `tracing.enterSpan` wrapper (`withSpan`), uniform tool wrapper (`instrumentMcpToolServer`) | `tracing` from `"cloudflare:workers"` is imported ONLY in `src/observability.ts` so spans share uniform attribute naming and secret redaction. |
| **Portable React Widgets (`widgets/src/`)** | Single-file `@modelcontextprotocol/ext-apps` UI bundles (`ui://stockroom/*.html`) | Zero client-specific APIs (`window.openai`), zero `dangerouslySetInnerHTML`, zero `innerHTML`, zero `eval` in `widgets/src/`. |
| **Specs & Config (`cloudflare.config.ts`)** | Streamable HTTP `/mcp` with stateless `createMcpHandler` and MCP SDK v2 | Zero deprecated `McpAgent` class imports, zero legacy `nodejs_compat` flag (`compatibilityDate >= "2026-08-04"` enables Node APIs natively), `observability.enabled` + `logs.enabled` + `traces.enabled` set `true`, separate `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE` bindings (each provisioned on Cloudflare with `caching.disabled: true`). |
| **Private Tenant Caching (`src/skills.ts`)** | Shared + company-specific skills over MCP | Company-dependent skill responses must declare `cacheScope: "private"` and never bleed across tenants. |
