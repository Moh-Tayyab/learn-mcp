# Step 07 Notes — Multi-Tenant MCP Servers and Databases

- **Live Worker URL:** `https://learn-mcp-step-07.moh-tayyab.workers.dev`
- **Live MCP Endpoint:** `https://learn-mcp-step-07.moh-tayyab.workers.dev/mcp`
- **OAuth Login / Company Switcher:** `https://learn-mcp-step-07.moh-tayyab.workers.dev/login`
- **Cloudflare Bindings:**
  - `AUTH_DB`: D1 database `learn-mcp-step-07-auth` (Better Auth users, sessions, organizations, members, invitations, OAuth tokens, SSO providers, and `tenants` routing table)
  - `TENANT_KV`: KV namespace `TENANT_KV_STEP_07` (per-company settings cached exclusively under `org:<orgId>:settings`)
  - `HYPERDRIVE`: `learn-mcp-step-07-shared` (`neondb` on Neon branch `step-07`, role `stockroom_app`, `--caching-disabled`)
  - `HYPERDRIVE_ENTERPRISE`: `learn-mcp-step-07-enterprise` (`stockroom_enterprise` on Neon branch `step-07`, role `stockroom_app`, `--caching-disabled`)
- **Neon Branch:** `step-07` (`br-odd-glitter-beof73p0`) branched from `step-06`

---

## 1. What Was Built & Verified

1. **Tiered Isolation Design ([TENANCY.md](file:///home/muhammadtayyab/FDE_Hackathon/step-07-multi-tenancy/TENANCY.md)):**
   - Compared `shared` (shared schema + Forced RLS), `schema-per-tenant`, and `enterprise` (dedicated DB / project) across isolation, cost, migrations, noisy neighbours, backups, and compliance.
   - Chose **`shared` + Forced RLS** (`HYPERDRIVE`) for SMB distributors and **`enterprise` dedicated DB** (`HYPERDRIVE_ENTERPRISE`, `stockroom_enterprise`) behind a single uniform router (`createTenantRouter`).
2. **Tenant Context & Helpers (`src/tenant.ts`):**
   - Resolves `{ orgId, userId, role, tier, dbBinding }` once per request strictly from verified JWT claims (`sub`, `org_id`) plus live D1 `"member"` + `"tenants"` rows — never trusting stale roles or tool inputs.
   - Standardized helpers: `tenantKey(ctx, ...parts)` -> `org:<orgId>:...`, `tenantObjectName(ctx, scope?)` -> `org:<orgId>:user:<userId>` or `org:<orgId>:<scope>`, and `createTenantEnvelope(ctx, requestId?)`.
3. **Database Router & Multi-DB Migrations (`src/db.ts`, `db/migrations/006_tenants_and_settings.sql`, `scripts/migrate-all.mjs`):**
   - `forTenant(tenant, fn)` selects `HYPERDRIVE` (`shared`) or `HYPERDRIVE_ENTERPRISE` (`enterprise`), fails closed if unbound, and wraps every transaction in `BEGIN -> SELECT set_config('app.tenant_id', $1, true) -> COMMIT`.
   - `npm run db:migrate:all` ran migrations `001`–`006` across both `neondb` (`001`–`005` skipped, `006` applied) and `stockroom_enterprise` (`001`–`006` applied).
   - `npm run db:verify-tenancy` confirmed `stockroom_app` (`rolbypassrls = false`, `rolsuper = false`), `FORCE ROW LEVEL SECURITY` on all 7 `public` tables in both DBs, empty context failing closed (`0` rows), missing-`WHERE` filtering, and SQLSTATE `42501` blocking cross-tenant writes.
4. **Tools & Resources (`src/tools.ts`, `src/resources.ts`, `src/auth.ts`, `src/pages.ts`):**
   - **Sales:** `list_orders`, `get_order`, `get_sales_summary`, `create_order`, plus `order://{id}` resource (`cacheScope: "private"`). Both `get_order` and `order://{id}` return identical `Order "<id>" was not found.` messages for nonexistent IDs and foreign-company IDs.
   - **Company & Admin:** `list_my_companies` (instructs disconnect & reconnect to switch companies; no switch tool exists), `get_company_settings` (reads/caches KV `org:<orgId>:settings`), `update_company_settings` (admin-only write + KV cache invalidation), `invite_member` (admin-only Better Auth `createInvitation`), and `remove_member` (admin-only Better Auth `removeMember`, immediately blocking the removed user with HTTP `403` on their next `/mcp` call).
   - **Multi-org OAuth fix (`src/pages.ts`):** Fixed `/select-organization` continuation to call `POST /api/auth/oauth2/continue` (`{ postLogin: true, oauth_query }`) before proceeding to `/consent`.
   - **SSO readiness (`src/auth.ts`):** `@better-auth/sso` registered alongside `organization({ creatorRole: "admin" })`.
5. **Automated Checks Passed:**
   - `npm run typecheck`: clean (`wrangler types && tsc && tsc -p test/tsconfig.json`).
   - `npm test` (`tests/tenancy/isolation.test.ts`): **3/3 tests passed** inside Cloudflare `workerd` runtime (helpers, shared vs enterprise DB routing, missing-`WHERE` RLS, KV key isolation, guessed order/resource non-leaking errors, no switch tool, admin vs member 403, role demotion, live member removal -> `403`, `create_order`, `get_sales_summary`, `list_my_companies`, unauthenticated `401`).
   - `npm run db:verify-tenancy`: passed against real Neon Postgres `neondb` and `stockroom_enterprise` as `stockroom_app`.
   - Live HTTPS E2E test against `https://learn-mcp-step-07.moh-tayyab.workers.dev/mcp`: verified `/health`, protected-resource discovery, unauthenticated `401`, real Hyperdrive `shared` (`neondb`) & `enterprise` (`stockroom_enterprise`) queries/writes, cross-tenant `get_order` rejection, live KV `get_company_settings` + invalidation, `invite_member`, and `remove_member` -> HTTP `403 membership_revoked` on the very next call.

---

## 2. How to Seed Your Interactive Browser Accounts (`claude.png` & `chatgpt.png`)

When you sign up via `/login` with a fresh email, Better Auth creates an empty personal company (`org_id`). To populate sales data (and optionally test a second **Enterprise** company), inspect your D1 `"organization"` / `"tenants"` tables and seed them:

```bash
cd step-07-multi-tenancy

# 1. List your user/org IDs in remote AUTH_DB:
npx wrangler d1 execute learn-mcp-step-07-auth --remote \
  --command "SELECT u.email, o.id AS org_id, o.name, m.role, t.tier FROM \"user\" u JOIN \"member\" m ON m.\"userId\" = u.id JOIN \"organization\" o ON o.id = m.\"organizationId\" LEFT JOIN \"tenants\" t ON t.org_id = o.id;"

# 2. Seed sample orders for your Shared company:
node scripts/seed.mjs --org=<SHARED_ORG_ID> --tier=shared

# 3. (Optional) Promote a second company to Enterprise tier and seed it in stockroom_enterprise:
npx wrangler d1 execute learn-mcp-step-07-auth --remote \
  --command "UPDATE \"tenants\" SET \"tier\" = 'enterprise', \"db_binding\" = 'HYPERDRIVE_ENTERPRISE' WHERE \"org_id\" = '<ENTERPRISE_ORG_ID>';"
node scripts/seed.mjs --org=<ENTERPRISE_ORG_ID> --tier=enterprise
```

---

## 3. Manual Testing Prompts (Claude & ChatGPT Plugins)

Connect **https://learn-mcp-step-07.moh-tayyab.workers.dev/mcp** as a custom connector in **Claude** (`claude.ai` / Claude Desktop -> save screenshot as `claude.png`) and **ChatGPT Plugins** (`chatgpt.com` -> save screenshot as `chatgpt.png`).

### Prompt A — Copy-paste into **ChatGPT Plugins** (`chatgpt.png`)

```text
Run these checks in order using our Stockroom Multi-Tenant Sales MCP server:

1. Call list_my_companies and confirm which company ID, role, and tier are bound to this session, plus why mid-session company switching is disabled.
2. Call list_orders (limit 5) and get_company_settings, noting our active orders, currency/timezone, lowStockThreshold, and KV cacheStatus.
3. Call update_company_settings to update lowStockThreshold to 50, then call get_company_settings again to confirm the cache invalidated and refreshed cleanly with 50.
4. Try calling get_order for confirmed Enterprise-tenant order ID ORD-ENT-9001 (owned by a separate seeded company in stockroom_enterprise) and also try get_order for nonexistent ORD-NOPE-000, confirming both return the exact same error text without leaking whether ORD-ENT-9001 exists.
5. Call invite_member for teammate-chatgpt@example.com with role "member" (expected: succeeds cleanly as admin).
```

### Prompt B — Copy-paste into **Claude** (`claude.png`) after ChatGPT

```text
Run these checks in order using our Stockroom Multi-Tenant Sales MCP server:

1. Call list_my_companies and confirm which company ID, role, and tier are bound to this session, plus why mid-session company switching is disabled.
2. Call list_orders (limit 5) and get_company_settings, noting our active orders, currency/timezone, lowStockThreshold, and KV cacheStatus.
3. Call update_company_settings to update lowStockThreshold to 55, then call get_company_settings again to confirm the cache invalidated and refreshed cleanly with 55.
4. Try calling get_order for confirmed Enterprise-tenant order ID ORD-ENT-9001 (owned by a separate seeded company in stockroom_enterprise) and also try get_order for nonexistent ORD-NOPE-000, confirming both return the exact same error text without leaking whether ORD-ENT-9001 exists.
5. Call invite_member for teammate-claude@example.com with role "member" (expected: succeeds cleanly as admin).
```

*(Save your screenshots inside `step-07-multi-tenancy/claude.png` and `step-07-multi-tenancy/chatgpt.png` before committing in GitHub Desktop.)*
