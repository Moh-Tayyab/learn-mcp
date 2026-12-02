# Stockroom Multi-Tenancy Architecture (`TENANCY.md`)

> Companion design record for **Step 07: Multi-Tenant MCP Servers and Databases** (`learn-mcp-step-07`).

---

## 1. Isolation Models Compared

| Dimension | Shared Schema + Forced RLS (Default `shared` tier) | Schema per Tenant (`tenant_<id>.*`) | Dedicated Database / Project (`enterprise` tier) |
| --- | --- | --- | --- |
| **Isolation** | Logical isolation inside shared tables keyed by `org_id`. PostgreSQL `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` + `WITH CHECK` bound to `NULLIF(current_setting('app.tenant_id', true), '')`) blocks cross-tenant reads/writes even if application SQL forgets `WHERE org_id = ...`, provided queries run as a non-`BYPASSRLS` role (`stockroom_app`). | Namespace isolation inside one Postgres instance via `search_path`. Stronger separation against missing `WHERE` clauses, but a bugged `search_path` swap or pooled connection reuse can leak schemas if connections are not strictly reset. | Physical database (and optionally Neon project/branch/region) isolation. A missing `WHERE` clause or mis-bound RLS setting cannot touch another tenant's files, indexes, or query planner stats; Forced RLS still runs inside the enterprise DB as defence-in-depth. |
| **Cost** | Lowest per-tenant cost. Zero idle compute per customer; thousands of small distributors share one Hyperdrive pool (`HYPERDRIVE`) and one Neon database (`neondb`). | Medium. Schema catalog (`pg_class`, `pg_attribute`) bloat accelerates once tenant count crosses ~500–1,000, hurting planner overhead and connection startup time. | Highest per-tenant cost (separate Hyperdrive config / Neon database or project). Economical for paying enterprise accounts, prohibitive for free/small accounts. |
| **Migrations** | Single migration run updates every `shared` tenant atomically (`db:migrate:all` -> `neondb`). Rollbacks affect everyone once, with strict schema discipline. | Linear with tenant count: migrations must loop over `N` schemas, handle partial failures, and manage per-schema migration locks. Harder to test cleanly. | Controlled fleet rollout (`scripts/migrate-all.mjs` runs `001`..`006` sequentially across every registered database). Enables staged rollouts per enterprise customer, though fleet tooling is mandatory. |
| **Noisy neighbours** | Shared I/O, CPU, memory, and autovacuum across `shared` customers. Mitigated by paginated keyset queries, strict limits, and Composite `(org_id, ...)` indexes. | Still shares one Postgres buffer cache, WAL, CPU, and connection pool; a heavy tenant still slows peers on the same compute. | Dedicated Postgres database (and when promoted to a separate Neon project, completely dedicated CPU, storage, WAL, and IOPS). |
| **Backups & restore** | Point-in-time restore reverts the entire shared DB together; single-tenant rollback requires selective logical export/import filtered by `org_id`. | Logical dump (`pg_dump --schema=...`) allows per-tenant export, but PITR still restores the whole database cluster. | Clean single-tenant PITR / Neon branch restore without touching any other customer's data or timeline. |
| **Compliance & residency** | Logical isolation meets baseline SaaS requirements, but cannot isolate encryption keys, physical storage, or data residency per customer. | Same region and same physical Postgres cluster as every other tenant; limited compliance improvement over shared tables. | Supports contractual single-tenant isolation, per-tenant retention/audit schedules, and (with dedicated Neon projects) regional residency + SSO governance. |

---

## 2. Stockroom's Decision: Tiered Shared-RLS + Dedicated Enterprise Router

Stockroom adopts a **two-tier architecture** behind one uniform tenant abstraction (`src/tenant.ts` + `src/db.ts`):

1. **`shared` tier (default for SMB distributors):**
   - Stored in `neondb` on branch `step-07` behind Hyperdrive binding `HYPERDRIVE` (`--caching-disabled`).
   - Every business table carries `org_id` in its primary/foreign keys and enforces **Forced RLS** (`USING` and `WITH CHECK` on `NULLIF(current_setting('app.tenant_id', true), '')`).
   - Hyperdrive connects exclusively as least-privilege role `stockroom_app` (`rolbypassrls = false`, `rolsuper = false`, `TRUNCATE` revoked, staging/migration tables revoked).
2. **`enterprise` tier (for regulated or high-volume accounts):**
   - Routed transparently to dedicated Postgres database `stockroom_enterprise` behind `HYPERDRIVE_ENTERPRISE` (`--caching-disabled`) based strictly on the caller's verified org row in `AUTH_DB.tenants`.
   - Runs the exact same migrations (`001`–`006`), schema, composite `(org_id, ...)` constraints, and Forced RLS policies as defence-in-depth, plus SSO readiness via `@better-auth/sso`.
3. **Why not schema-per-tenant?**
   - Schema-per-tenant combines the migration complexity of multiple databases with the shared noisy-neighbour and compliance limits of a single cluster. Tiered Shared-RLS + Dedicated DB captures 95% of SMB margin in `shared` while offering clean physical separation in `enterprise` without altering a single MCP tool.

Tools never inspect `ctx.tier` or select database bindings manually. Every tool calls `forTenant(tenant, fn)` (via the module-level `createTenantRouter`), and `scripts/migrate-all.mjs` applies migrations to **all** target databases (`neondb` and `stockroom_enterprise`).

---

## 3. Tenant Touchpoint Audit

| Touchpoint | Location | Isolation Enforcement |
| --- | --- | --- |
| **Token & Membership Resolution** | `src/tenant.ts` (`resolveTenantFromClaims`) | Resolves `{ orgId, userId, role, tier, dbBinding }` once per `/mcp` request exclusively from verified JWT claims (`sub`, `org_id`) **and** a live D1 lookup against `"member"` + `"tenants"`. Demotions or removals take effect on the very next tool call (`403 Forbidden`). No tool accepts `orgId` or `userId`. |
| **Company Switching Prevention** | `src/tools.ts`, `src/auth.ts` | No `switch_company` tool exists. Users choose which organization a connection represents during OAuth (`/select-organization`); `list_my_companies` instructs users to reconnect to act as another company. |
| **Postgres Tenant Router** | `src/db.ts` (`createTenantRouter`) | Routes `shared -> env.HYPERDRIVE` and `enterprise -> env.HYPERDRIVE_ENTERPRISE` (failing closed if misconfigured). Wraps every query inside `BEGIN`, parameterized `SELECT set_config('app.tenant_id', $1, true)`, and `COMMIT`/`ROLLBACK`. Hyperdrive edge caching is disabled on both configs. |
| **Workers KV Cache** | `src/tenant.ts` (`tenantKey`), `src/tools.ts` | Every KV key is constructed strictly via `tenantKey(ctx, "settings")` -> `org:<orgId>:settings`. `update_company_settings` writes Postgres inside `forTenant` and invalidates only that company's KV key. |
| **Durable Objects & Background Envelopes** | `src/tenant.ts` (`tenantObjectName`, `createTenantEnvelope`) | Standardized naming `org:<orgId>:user:<userId>` / `org:<orgId>:<scope>` and `{ orgId, userId, requestId }` envelopes ready for Steps 11–15. |
| **Resources & Non-Leaking Errors** | `src/resources.ts`, `src/tools.ts` | `order://{id}` and `get_order` use `forTenant` and return identical `"Order \"...\" was not found."` responses whether an order does not exist or belongs to another company. |
| **Admin RBAC** | `src/tools.ts` | `update_company_settings`, `invite_member`, and `remove_member` require `ctx.role === "admin" \|\| ctx.role === "owner"` re-verified live on the current request, and act strictly inside `ctx.orgId`. |

---

## 4. Verification Summary

Cross-tenant verification runs via `npm test` (`tests/tenancy/isolation.test.ts`), covering:
- `tenantKey`, `tenantObjectName`, and `createTenantEnvelope` deterministic formatting + input validation.
- Two isolated companies (Company A on `shared` / `HYPERDRIVE`, Company B on `enterprise` / `HYPERDRIVE_ENTERPRISE`).
- Guessed order IDs (`get_order`), guessed `order://{id}` resource URIs, KV settings key separation (`org:<orgId>:settings`), and SQL queries omitting `WHERE org_id = ...`.
- Refusal of any company-switch capability or cross-tenant tool arguments.
- Live RBAC enforcement: `member` 403 on admin tools, admin demotion taking effect on next call, and removed member losing all `/mcp` access immediately on the next request.

Observed verification runs:
- **`npm test` (`tests/tenancy/isolation.test.ts` inside Cloudflare `workerd`):** 3/3 tests passed (`Test Files 1 passed`, covering helper validation, cross-tenant RLS & enterprise DB routing, KV isolation, non-leaking order/resource errors, `create_order`/`get_sales_summary`/`list_my_companies`, admin vs member 403, role demotion, and member removal 403).
- **`npm run db:verify-tenancy` (live Neon branch `step-07` as role `stockroom_app`):** Passed for both `Shared DB (neondb)` and `Enterprise DB (stockroom_enterprise)` (`rolbypassrls = false`, `FORCE ROW LEVEL SECURITY` on all 7 `public` tables, fail-closed unset tenant context, and `SQLSTATE 42501` blocking cross-tenant writes).
- **Live HTTPS E2E (`https://learn-mcp-step-07.moh-tayyab.workers.dev/mcp`):** Verified live `HYPERDRIVE` (`neondb`) and `HYPERDRIVE_ENTERPRISE` (`stockroom_enterprise`) routing, non-leaking cross-tenant `get_order` errors, `TENANT_KV` settings cache miss/hit + invalidation, `invite_member`, and `remove_member` -> immediate HTTP `403 membership_revoked` on the next call.
