# Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

**Live `/mcp` URL:** `https://learn-mcp-step-06.moh-tayyab.workers.dev/mcp`

## Production Architecture

### 1. Cloudflare Hyperdrive (`--caching-disabled`) & Connection Pooling

- **Binding:** `HYPERDRIVE` (`id`: `238b471676b148ce8cb4b99febe737fd`, config name `learn-mcp-step-06-db`) in [`wrangler.jsonc`](wrangler.jsonc).
- **Why pooling matters on Workers:** Cloudflare Workers handle many concurrent short tool calls per isolate without keeping long-lived database pools open safely across isolates. Each request opens a fast `pg.Client` (`src/db.ts`) against `env.HYPERDRIVE.connectionString` and closes it via `ctx.waitUntil(client.end())`, while Hyperdrive maintains warm regional connection pools to Neon.
- **Why query caching is disabled (`--caching-disabled`):** Hyperdrive's SQL query cache keys on query text and parameters — it does **not** see transaction-local session state like `set_config('app.tenant_id', $1, true)`. Leaving query caching enabled could serve Tenant A's cached query result to Tenant B, and stale read caches could hide newly written `create_order` rows. Disabling query caching guarantees fresh reads and strict per-transaction RLS isolation.
- **Local dev:** Local `wrangler dev` reads `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from git-ignored `.dev.vars` (pointing at the `step-06-dev` Neon branch), keeping all credentials out of `wrangler.jsonc`.

### 2. Two Database Roles & Two Neon Branches

- **Branches:**
  - `step-06` (`br-flat-pine-bekoea7o`): production branch for this step, branched from `step-05`.
  - `step-06-dev` (`br-odd-dew-bed19pjb`): development branch branched from `step-06` for local work, migration testing, and destructive RLS matrix verification.
- **Roles:**
  - `neondb_owner` (**owner role**, `rolbypassrls = true` on Neon): used strictly offline by `scripts/migrate.mjs` (`DATABASE_URL` / `PROD_DATABASE_URL`) and `scripts/seed.mjs`.
  - `stockroom_app` (**runtime connector role**, `rolbypassrls = false`, `rolsuper = false`, `rolcreatedb = false`, `rolcreaterole = false`): used by Hyperdrive and Workers runtime. Holds only `USAGE` on `public`, `SELECT` on the five business tables (`categories`, `customers`, `products`, `orders`, `order_items`), and `INSERT, UPDATE` on `orders` and `order_items`. Cannot change schemas, read `staging` or `schema_migrations`, or `DELETE`/`TRUNCATE`.
  - **Why two roles are mandatory on Neon:** Our RLS check proved `neondb_owner.rolbypassrls = true`, so connecting the Worker as `neondb_owner` would bypass `FORCE ROW LEVEL SECURITY` whenever `app.tenant_id` is unset! Connecting Hyperdrive strictly as `stockroom_app` enforces RLS on every runtime query.

### 3. Per-Transaction Tenant Helper & Forced RLS (`005_row_level_security.sql`, `src/db.ts`)

- Every business table (`categories`, `customers`, `products`, `orders`, `order_items`) plus `staging.flat_sales` has `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
- Every table uses the same fail-closed policy:
  ```sql
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  ```
  `NULLIF(..., '')` treats both unset (`NULL`) and reset (`''`) GUCs as `NULL`, ensuring queries fail closed with `0` rows if no tenant is active.
- [`createHyperdriveForTenant`](src/db.ts) wraps every tool execution in `forTenant(tenant, fn)`: `BEGIN` -> `SELECT set_config('app.tenant_id', $1, true)` (local to the transaction, sourced strictly from verified Better Auth JWT + live D1 `member` check) -> tool queries -> `COMMIT` (or `ROLLBACK` on error).

### 4. Closing Lesson 19.10 Gaps

1. **Tenant in every key:** All 5 business tables already use `(org_id, ...)` composite primary keys and foreign keys (`004_3nf_tenant_schema.sql`).
2. **Identical "not found" errors:** `create_order` returns identical `"was not found for your company"` errors whether a `customerId` or `productId` does not exist or belongs to another company.
3. **Roles without `BYPASSRLS`:** Hyperdrive connects strictly as `stockroom_app` (`rolbypassrls = false`).
4. **No `SECURITY DEFINER` functions / unguarded views:** Revoked `EXECUTE` on functions in `public` from `PUBLIC` and `stockroom_app` (`ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE`), and exposed zero non-`security_invoker` views or materialized views.
5. **No `TRUNCATE`:** Revoked `TRUNCATE` on all tables from `PUBLIC`, `stockroom_app`, and `neondb_owner`.
6. **Hyperdrive query caching off:** `--caching-disabled` configured on `learn-mcp-step-06-db`.
7. **No rows in logs/errors:** `sanitizeDbError` in `src/tools.ts` logs only action + Postgres `code` (`pgCode`), never row payloads, SQL strings, or connection strings.

## Tools (`src/tools.ts`, `src/sales-queries.ts`)

- `list_orders` (`readOnlyHint: true`): Filters by `startDate`, `endDate`, `customerId`, `productId`, `status`, and uses `(order_date, order_id)` keyset pagination (`limit` max 25, `nextCursor`, `hasMore`).
- `get_sales_summary` (`readOnlyHint: true`): Compact non-cancelled aggregations grouped by `month`, `product`, or `customer` plus overall totals.
- `create_order` (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`): Validates customer + active products in one `forTenant` transaction, inserts `orders` + `order_items`, and copies `products.current_unit_price` into `order_items.unit_price`.

## Verification Summary

- `npm run typecheck`: passed (`wrangler types && tsc && tsc -p test/tsconfig.json`).
- `npm test`: `2/2` Vitest tests passed in Workers runtime (auth `401`, keyset pagination, multi-tenant summaries, transactional `create_order` price copy & rollback, identical not-found errors, live D1 removal `403`).
- `npm run db:rls-matrix` on real Neon `step-06-dev`:
  - Confirmed `stockroom_app` has `rolbypassrls = false`, `TRUNCATE` disabled for both `stockroom_app` and `neondb_owner`, `staging` / `schema_migrations` inaccessible to `stockroom_app`, and all 6 tables have `relrowsecurity = true` + `relforcerowsecurity = true`.
  - Proved Tenant B isolation across all 5 tables and cross-tenant write rejections (`42501`).
  - Verified unset and empty `app.tenant_id` fail closed (`0` rows on all 5 tables).
  - **Planted Bugs Caught:**
    1. *Missing `WHERE org_id` clause inside `forTenant`:* RLS `USING` filter kept Tenant B restricted to its own rows only (`0` Tenant A rows leaked).
    2. *Policy without `WITH CHECK` tenant enforcement:* Temporarily replacing `public.orders` policy with `FOR SELECT USING (...)` + `FOR INSERT WITH CHECK (true)` allowed Tenant B -> Tenant A `INSERT`, caught immediately by the matrix assertion and reverted cleanly (`42501` restored).
    3. *Query outside `forTenant` (no `set_config`):* Matrix flagged `app.tenant_id = NULL` and observed `0` rows returned (fail closed).
- **Live Edge Hyperdrive E2E Check on `https://learn-mcp-step-06.moh-tayyab.workers.dev/mcp` (Version ID `2d969cf8-a7ca-46f9-9d71-e0096fbff807`):**
  - Executed OAuth 2.1 PKCE signup -> seeded test org on `step-06` -> `list_orders` pagination (`limit: 3` -> `nextCursor` -> `ORD-1012`), `get_sales_summary` (`14` active orders, `677810.00`), `create_order` (`ORD-CCD2AB51`, total `5100.00`), and immediate `list_orders` read-after-write confirming `ORD-CCD2AB51` appeared with caching disabled (then cleaned up synthetic test rows).

## Confirming Requests Went Through Hyperdrive

- Inspect the live Hyperdrive configuration (confirms `caching.disabled: true` and origin `step-06` `stockroom_app`):
  ```bash
  npx wrangler hyperdrive get 238b471676b148ce8cb4b99febe737fd
  ```
- In the Cloudflare dashboard, open **Workers & Pages → Hyperdrive → `learn-mcp-step-06-db` → Metrics** to view live connection pool hits, active origin connections, and zero cache hits (`caching disabled`), or stream live Worker logs with `npx wrangler tail learn-mcp-step-06`.

## Commands

Run from `step-06-neon-production/`:

```bash
npm ci
npx wrangler d1 migrations apply learn-mcp-step-06-auth --local
npx wrangler d1 migrations apply learn-mcp-step-06-auth --remote
npm run db:migrate
npm run db:migrate:prod
npm run db:rls-matrix
npm run typecheck
npm test
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
# After first OAuth sign-in in Claude or ChatGPT:
npm run db:seed:prod
```

## Testing Prompts for Claude & ChatGPT

1. **Page through orders (`list_orders`):**
   > Use Stockroom Production to list my first 3 orders using `list_orders` with `limit: 3`, then pass `nextCursor` to fetch page 2 so we verify cursor pagination.
2. **Summarize sales (`get_sales_summary`):**
   > Call `get_sales_summary` grouped by `product` (and `customer`) so I can see top products, active customer IDs, and overall totals.
3. **Create a transactional order (`create_order`) & verify read-after-write:**
   > Call `create_order` for customer `CUST-001` with 2 units of `OIL-5L` dated `2026-11-27`, then immediately call `list_orders` (`limit: 2`) to confirm the new order appears right away without stale caching.
