https://learn-mcp-step-12.billionairehack35.workers.dev/mcp

# Step 12: Background Work with Queues (`learn-mcp-step-12`)

## Deployment & Dedicated Resources

- **MCP endpoint:** `https://learn-mcp-step-12.billionairehack35.workers.dev/mcp`
- **Health endpoint:** `https://learn-mcp-step-12.billionairehack35.workers.dev/health` (`{"ok":true,"step":"12","worker":"learn-mcp-step-12"}`)
- **OAuth Protected Resource Metadata:** `https://learn-mcp-step-12.billionairehack35.workers.dev/.well-known/oauth-protected-resource`
- **OAuth Authorization Server Metadata:** `https://learn-mcp-step-12.billionairehack35.workers.dev/.well-known/oauth-authorization-server/api/auth`
- **Deployed Worker version:** `244d27a8-70b1-436a-ad56-73135d533519` (`learn-mcp-step-12`, `compatibilityDate: "2026-12-13"`, zero `nodejs_compat`)
- **Cloudflare account (`cf auth activate account2`):** `a2b90693ef1f70f05b278f7c7a3b5073` (`billionairehack35.workers.dev`, Workers Free plan) — Steps 01–10 remain untouched on Account 1 (`0a4c8c1c4b9f4939aa85001eafce146d`).
- **Neon branch:** `step-12` (`br-frosty-cell-be9h5iqx`, endpoint `ep-fancy-resonance-bedk9phj.c-9.us-east-2.aws.neon.tech`), branched from `step-11`. *(Note: this is branch 10/10 on the Neon Free plan — delete already-graded early branches or open a second Neon project in the Neon Console before starting Step 13.)*
- **D1 auth DB (`learn-mcp-step-12-auth`):** `4b4787c2-cc4d-4868-ab85-684603cf195a` (migrated with `0001_better_auth.sql` + `0002_tenants_registry.sql`, seeded from Step 11 D1).
- **Workers KV (`TENANT_KV`):** `2a0afd167ad24fab89e266a143d06045` (`TENANT_KV_STEP_12`).
- **Hyperdrive Shared (`HYPERDRIVE`):** `3d212f59a91242a0b1601526bdc5a0fb` (`learn-mcp-step-12-shared`, `stockroom_app` on `neondb`, `caching.disabled = true`).
- **Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`):** `7f21df8ab10a455b88c71564dcb604a2` (`learn-mcp-step-12-enterprise`, `stockroom_app` on `stockroom_enterprise`, `caching.disabled = true`).
- **Durable Object (`USER_STATE`):** namespace `7a5d95952c9540d7947db076743e820b` (`learn-mcp-step-12_UserState`, `use_sqlite: true`).
- **Cloudflare Queue (`ORDER_IMPORTS_QUEUE`):** `5e45544f17214ed4ad56092c04cfa247` (`learn-mcp-step-12-order-imports`, producer + consumer `20f75f01355e4a949ac46a12d8398801` on `learn-mcp-step-12`: `batch_size: 10`, `max_wait_time_ms: 5000`, `max_retries: 3`, `retry_delay: 5`, `max_concurrency: 2`).
- **Dead-Letter Queue:** `f8d1499b4cb94bc3b95bac090b48e186` (`learn-mcp-step-12-order-imports-dlq`). *(Named with `learn-mcp-step-12-*` so future Steps 13–20 have their own isolated queues and consumers.)*

## What Was Built

1. **Neon Forced RLS Bulk Import Schema (`db/migrations/009_bulk_imports.sql`)**
   - Extended `public.orders` with `import_id` and `import_row_number` plus partial unique index `uq_orders_org_import_row` on `(org_id, import_id, import_row_number) WHERE import_id IS NOT NULL`.
   - Added `public.imports`, `public.import_batches`, and `public.import_row_results` with composite `(org_id, ...)` keys, least-privilege `SELECT, INSERT, UPDATE` grants to `stockroom_app`, revoked `TRUNCATE`, and `FORCE ROW LEVEL SECURITY` (`USING` / `WITH CHECK` on `app.tenant_id`).

2. **Producer Tool & Status Tool (`src/import-csv.ts`, `src/import-queries.ts`, `src/tools.ts`)**
   - `bulk_import_orders`: Admin/owner-only, consumes 1 unit of Step 11 write quota, validates RFC-4180 CSV headers (`customer_id`, `product_id`/`sku`, `quantity`, optional `order_date` and `status`), byte cap (`96 KB` = `98,304` bytes), and row cap (`500` rows), creates a `queued` row in `public.imports`, splits into batches of `50` wrapped in `createTenantEnvelope(tenant)` (`{ orgId, userId, requestId }`, never pre-trusted role or tier), sends via `ORDER_IMPORTS_QUEUE.sendBatch`, and returns `importId` immediately.
   - `get_import_status`: Read-only tool scoped strictly to `org_id = tenant.orgId AND started_by_user_id = tenant.userId`, reporting progress, succeeded/failed counts, refusal reasons, and up to `20` failed row reasons (`failedRowsTruncated` flag if more) to protect model context.

3. **Idempotent Queue Consumer & Authority Re-Check (`src/queue-imports.ts`, `src/tenant.ts`, `src/index.ts`)**
   - Re-checks `resolveLiveTenantContext(env.AUTH_DB, orgId, userId)` + `canImportOrders(role)` on every queued batch right before writing to Neon. If the initiator was removed from the company or demoted to `member` mid-import, `markImportRefusedInTx` sets `imports.status = 'refused'` with a clear audit reason, records the batch as handled, writes zero further orders, and acks the message without overwriting earlier committed batches.
   - Processes each batch idempotently in Postgres (`ON CONFLICT DO NOTHING` on `orders`, `order_items`, `import_row_results`, `import_batches`, and recalculating aggregate counters from SQL rows rather than incrementing blindly).
   - **Retry vs. no-retry classification:**
     - **Do not retry (`msg.ack()`):** permanent CSV row errors (unknown customer, cross-company customer, unknown/inactive SKU, invalid quantity/date/status, column mismatch), invalid queue message schema, ownership mismatches, and runtime membership/role refusals — recorded cleanly in `import_row_results` / `imports`.
     - **Retry with exponential backoff (`msg.retry({ delaySeconds })` -> DLQ after `maxRetries: 3`):** transient database/infrastructure failures (`TenantRoutingError`, Postgres serialization/deadlock/shutdown/connection SQLSTATEs `40001`/`40P01`/`08xxx`/`53xxx`/`57Pxx`, `Hyperdrive`, `D1_ERROR`, network timeouts).

## Looking Ahead: File Uploads Extension

Right now `bulk_import_orders` takes CSV text inline inside the tool call (bounded at 96 KB / 500 rows so spreadsheets do not bloat model context or hit Cloudflare Queues' 128 KB message / 256 KB `sendBatch` caps). Once clients support MCP's draft **File Uploads** extension, `bulk_import_orders` can switch to returning a short-lived pre-signed HTTPS `PUT` target pointing to Cloudflare R2 under an `org:<orgId>:imports/<importId>.csv` key; the client uploads multi-megabyte CSVs directly without passing bytes through the model, and `bulk_import_orders` enqueues byte-range/row-offset references onto `learn-mcp-step-12-order-imports`.

## Verification Results

All checks below ran after the final edit to Step 12 source/config/test files:

- `npm run typecheck`: Passed (`cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm test`: **6/6** test files passed, **15/15** tests passed (`tests/tenancy/queues.test.ts`, `durable-objects.test.ts`, `isolation.test.ts`, `pgvector.test.ts`, `skills.test.ts`, `widgets.test.ts`).
  - `queues.test.ts` verified: real `ORDER_IMPORTS_QUEUE` binding, header/size limit rejection, non-admin `403`, 55-row split (`50 + 5`), bad row audit, at-least-once duplicate batch redelivery (`51` unique orders, no duplicates), same-org peer & cross-org `get_import_status` isolation, mid-import removal refusal, mid-import admin -> member demotion refusal, and transient `57P01` outage triggering `msg.retry({ delaySeconds: 5 })` before succeeding on attempt 2.
- `npm run eval:retrieval -- --mode=test --offline`: **10/10** policy hits, **2/2** clean abstentions, **3/3** SKU recall (semantic and hybrid).
- `npm run db:verify-tenancy`: `PASS: Shared DB (neondb)` and `PASS: Enterprise DB (stockroom_enterprise)` across all **13** Forced RLS tables plus cross-tenant `42501` checks including `public.imports`.
- `npm run build` + `cf deploy --prebuilt --dry-run` + `cf deploy`: Live Worker `244d27a8-70b1-436a-ad56-73135d533519` deployed with Producer and Consumer triggers bound on `learn-mcp-step-12-order-imports` + DLQ `learn-mcp-step-12-order-imports-dlq`.
- **Live HTTPS Edge E2E (`https://learn-mcp-step-12.billionairehack35.workers.dev`):**
  - Verified `/health`, `/`, `401` challenge, PRM/AS metadata, and non-admin `member` `403` refusal.
  - Queued Shared CSV import `IMP-E19565A7` (`4` valid + `2` bad rows); live Cloudflare Queue consumer completed with `status=completed_with_errors`, `rowsSucceeded=4`, `rowsFailed=2` (`failedRows=[4,5]`).
  - Queued Enterprise CSV import `IMP-ADB41EBC` (`2` valid + `1` cross-tenant `CUST-SH-01`); live Enterprise consumer routed via `HYPERDRIVE_ENTERPRISE` and completed with `rowsSucceeded=2`, `rowsFailed=1`.
  - Confirmed same-org peer and Enterprise admin both received `not found` on `IMP-E19565A7`, and deleted all synthetic Neon and D1 test rows afterward.

## Client Verification & Screenshots

- `claude.png` (plus `claude-orders.png`): Verified live in Claude against `https://learn-mcp-step-12.billionairehack35.workers.dev/mcp` under `demo-stockroom` (`shared` tier, `admin`). `bulk_import_orders` queued the 5-row CSV (`IMP-A025CABE`), `get_import_status` reached `completed_with_errors` (`2` succeeded: `IMPA025CABE-R002` PKR `6,800` for Karachi Foods and `IMPA025CABE-R003` PKR `7,650` for Lahore Mart; `3` failed with row numbers and reasons: line 4 `CUST-SH-01` not found for company, line 5 `NO-SUCH-SKU` active product not found, line 6 quantity `0` out of `1..100000`), and `list_orders` rendered both created orders in the Sales Orders widget.
- `chatgpt.png` (plus `chatgpt-orders.png` and `chatgpt-summary.png`): Verified live in ChatGPT developer mode against `https://learn-mcp-step-12.billionairehack35.workers.dev/mcp` under `demo-stockroom`. Captured `IMP-918FC53D` queued (`5` rows, `1` batch of `50`), polled `get_import_status` through completion (`2` succeeded, `3` failed with rows 4/5/6 reasons), and confirmed `IMP918FC53D-R002` + `IMP918FC53D-R003` in `list_orders` and the Sales Orders widget.

## Reflection

- **What I learned:** Cloudflare Queues keeps MCP tool latency fast under `sendBatch`, while combining composite `(org_id, import_id, row_number)` unique indexes with SQL-recomputed batch/row counters makes at-least-once consumer retries completely idempotent alongside live D1 authority re-checks.
- **What was hard and how I got past it:** TypeScript 7 against `workerd@1.20261208.1` required `MessageBatch.metadata.metrics` in Miniflare batch mocks, and careful error classification was needed so transient Postgres/Hyperdrive errors retry toward `learn-mcp-step-12-order-imports-dlq` without misclassifying revoked permissions or bad CSV rows as retryable.
- **What I will learn next on my own:** Orchestrating multi-step durable execution with ordered steps, waits, and explicit retries using Cloudflare Workflows in Step 13.
