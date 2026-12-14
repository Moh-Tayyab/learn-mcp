https://learn-mcp-step-13.billionairehack35.workers.dev/mcp

# Step 13: Durable Jobs with Cloudflare Workflows (`learn-mcp-step-13`)

## Deployment & Dedicated Resources

- **MCP endpoint:** `https://learn-mcp-step-13.billionairehack35.workers.dev/mcp`
- **Health endpoint:** `https://learn-mcp-step-13.billionairehack35.workers.dev/health` (`{"ok":true,"step":"13","worker":"learn-mcp-step-13"}`)
- **OAuth Protected Resource Metadata:** `https://learn-mcp-step-13.billionairehack35.workers.dev/.well-known/oauth-protected-resource/mcp`
- **OAuth Authorization Server Metadata:** `https://learn-mcp-step-13.billionairehack35.workers.dev/.well-known/oauth-authorization-server/api/auth`
- **Deployed Worker version:** `f463f832-ddf5-4167-b3e0-7ede798ae2af` (`learn-mcp-step-13`, `compatibilityDate: "2026-12-13"`, zero `nodejs_compat`)
- **Cloudflare account (`cf auth activate account2`):** `a2b90693ef1f70f05b278f7c7a3b5073` (`billionairehack35.workers.dev`, Workers Free plan) — Steps 01–10 remain live on Account 1 and Steps 11–12 remain live and isolated on `account2`.
- **Neon Project 2 (`stockroom-bootcamp-part2`, `dry-art-25013446`, `aws-us-east-2`):** Started a dedicated second free Neon project for Steps 13–20 because Project 1 (`purple-darkness-37321333`) reached the 10-branch Free plan limit at `step-12`, keeping Steps 05–12 live and untouched.
- **Neon branch:** `step-13` (`br-noisy-cake-beyd7vqm`, endpoint `ep-floral-hill-begoc8ri.c-9.us-east-2.aws.neon.tech`), branched from Project 2 `main` after seeding business records and `bge-m3` embeddings from `step-12` and applying `db/migrations/001..010` under the least-privilege `stockroom_app` role (`NOINHERIT`, `NOBYPASSRLS`).
- **D1 auth DB (`learn-mcp-step-13-auth`):** `131ca633-a57f-40d8-8c20-01cca203592e` (migrated with `0001_better_auth.sql` + `0002_tenants_registry.sql`, seeded with users, companies, memberships, and tenant routing rows from Step 12 D1).
- **Workers KV (`TENANT_KV`):** `78f45231ddb8480d815b1953a0b676ef` (`TENANT_KV_STEP_13`).
- **Hyperdrive Shared (`HYPERDRIVE`):** `26eecf8e27c64a4fa884de68160cd6d4` (`learn-mcp-step-13-shared`, `stockroom_app` on `neondb`, `caching.disabled = true`).
- **Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`):** `1a69002448ed48d9987c005b4327920b` (`learn-mcp-step-13-enterprise`, `stockroom_app` on `stockroom_enterprise`, `caching.disabled = true`).
- **Cloudflare Queues:** `98f858a4b48341bb9679f60350851b0b` (`learn-mcp-step-13-order-imports`) + DLQ `7773cbdfe2ab4dbaaba7fdd6dc8687f7` (`learn-mcp-step-13-order-imports-dlq`).
- **Cloudflare Workflow (`SALES_REPORT_WORKFLOW`):** `a0a46714-57fb-42d8-8075-d6954ea50a58` (`learn-mcp-step-13-sales-report`, `GenerateSalesReportWorkflow` exported inside the same Worker, `defaultRetention: { successRetention: "2 days", errorRetention: "2 days" }`).

## What Was Built

1. **Neon Forced RLS Report State Schema (`db/migrations/010_sales_reports.sql`)**
   - Added `public.sales_reports` keyed by `(org_id, report_id)` with `UNIQUE (org_id, workflow_instance_id)` and explicit lifecycle statuses (`running`, `awaiting_approval`, `published`, `refused`, `failed`).
   - Enforced `ENABLE` and `FORCE ROW LEVEL SECURITY` (`USING` / `WITH CHECK` on `app.tenant_id`), revoked `TRUNCATE`, and granted `SELECT, INSERT, UPDATE` only to `stockroom_app`.

2. **Durable Multi-Step Workflow (`src/sales-report-workflow.ts`, `src/report-queries.ts`)**
   - **`resolve-tenant-and-init`:** Re-checks live starter membership in `AUTH_DB` (`resolveLiveTenantContext`) and idempotently initializes `public.sales_reports` (`ON CONFLICT (org_id, report_id) DO NOTHING`).
   - **Paginated keyset scan (`scan-orders-page-1`..`scan-orders-page-N`):** Reads one year of non-cancelled orders in deterministic `(order_date, order_id)` keyset pages via `forTenant` Forced RLS, accumulating per-page partial aggregates (`byMonth`, `byProduct`, `byCustomer`) and writing idempotent absolute totals (`pages_scanned = GREATEST(...)`, explicit `total_orders`/`total_units`/`total_revenue`). Configured with `retries: { limit: 3, delay: "2 seconds", backoff: "exponential" }` so transient step failures retry without double-counting.
   - **`compute-and-save-summary`:** Merges scanned pages deterministically and writes `summary_json` plus `status = 'awaiting_approval'`.
   - **Durable wait (`wait-for-manager-approval`) + brief settlement (`pre-publish-settlement`):** Pauses with `step.waitForEvent<ReportApprovalEventPayload>("wait-for-manager-approval", { type: "report-approval", timeout: "24 hours" })` at zero CPU/concurrency cost while waiting for an admin, followed by a brief `step.sleep` window (`prePublishDelaySeconds`, default `2s`).
   - **Publish-time authority re-check (`verify-authority-and-publish`):** Re-reads both the run starter and the approver live from `AUTH_DB` right before publishing. If the starter is no longer a company member, or the approver lost membership or was demoted below `admin`/`owner` between approval and publish, publication is refused (`status = 'refused'`) with an explicit audit reason and `published_at` remains `NULL`.
   - **Clean failure termination (`record-workflow-failure`):** Exhausted retries or approval timeouts transition `public.sales_reports` to `status = 'failed'` with `failure_reason` instead of leaving reports stuck in `running` or `awaiting_approval`.

3. **MCP Tools Driving the Workflow (`src/tools.ts`, `src/index.ts`)**
   - `start_sales_report`: Consumes Step 11 write quota, creates a `running` report record plus a Workflow instance carrying a strict `TenantEnvelope` (`{ orgId, userId, requestId }`, never pre-trusted role or tier), and returns `reportId` immediately.
   - `get_report_status`: Read-only tool scoped strictly to the caller's company (members inspect their own runs; admins/owners inspect company runs), returning Postgres progress/totals/summary alongside live `instance.status()`.
   - `approve_report`: Admin/owner-only (`403` for `member`), enforces company ownership and `awaiting_approval` state, and sends the `report-approval` event to `env.SALES_REPORT_WORKFLOW`.

## Idle Cost & Free-Plan Note

While waiting inside `step.waitForEvent("wait-for-manager-approval", ...)` or `step.sleep("pre-publish-settlement", ...)`, Cloudflare Workflows hibernate the instance durably and do **not** burn Worker CPU time or Workers Free concurrency limits. Completed and errored instance retention is pinned to `2 days` (`defaultRetention`) to stay within Workers Free storage limits (`max 3 days`).

## Verification Results

All checks below ran after the final edit to Step 13 source, configuration, and test files:

- `npm run typecheck`: Passed (`cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm test`: **7/7** test files passed, **21/21** tests passed (`tests/tenancy/workflows.test.ts`, `queues.test.ts`, `durable-objects.test.ts`, `isolation.test.ts`, `pgvector.test.ts`, `skills.test.ts`, `widgets.test.ts`).
  - `workflows.test.ts` (**6/6** tests via `introspectWorkflow(env.SALES_REPORT_WORKFLOW)`) verified: multi-page 1-year order scanning (`5` orders across `pageSize=2` -> `3` pages, `50150 PKR`, excluding cancelled and out-of-window orders), admin-only `approve_report` (`403`) and cross-tenant refusal on `get_report_status`/`approve_report`, explicit manager rejection (`status=refused`), `mockStepError(..., 2)` retry recovery vs. hard failure (`status=failed`), `forceEventTimeout` (`status=failed`), approver demoted to `member` between `approve_report` and publish (`status=refused`), and starter removed while paused (`status=refused`).
- `npm run eval:retrieval -- --mode=test --offline`: **10/10** policy hits, **2/2** clean abstentions, **3/3** SKU recall (semantic and hybrid).
- `npm run db:verify-tenancy`: `PASS: Shared DB (neondb)` and `PASS: Enterprise DB (stockroom_enterprise)` across all **14** Forced RLS tables (`categories`, `customers`, `products`, `orders`, `order_items`, `company_settings`, `company_playbooks`, `tenants`, `policy_documents`, `policy_passages`, `imports`, `import_batches`, `import_row_results`, `sales_reports`) including cross-tenant `42501` block on `public.sales_reports`.
- `npm run build` + `npx --no-install cf deploy --prebuilt --dry-run` + `cf deploy`: Built cleanly (`2.65s` Vite SSR build, `6417.42 KiB` upload / `1573.36 KiB` gzip) and deployed live Version `f463f832-ddf5-4167-b3e0-7ede798ae2af` (`144 ms` startup, Workflow ID `a0a46714-57fb-42d8-8075-d6954ea50a58`).
- **Live HTTPS Edge E2E (`https://learn-mcp-step-13.billionairehack35.workers.dev`):**
  - Verified `/health`, `/`, `401` challenge, PRM, and path-aware RFC 8414 AS metadata.
  - Shared member started `RPT-659DC1A1` (`pageSize=3`, `prePublishDelaySeconds=2`); live Workflow scanned **5 pages** across Neon Project 2 via Hyperdrive (`14` orders, `626810 PKR`), paused in `awaiting_approval`, refused non-admin `403` and Enterprise cross-tenant reads/approvals, and published on Shared admin approval (`cf workflows instances list`: `complete`).
  - Enterprise admin started `RPT-1748EB44` through `HYPERDRIVE_ENTERPRISE` (`540 USD`) and completed cleanly (`complete`), then all synthetic test rows were deleted from Neon Project 2 and Step 13 D1.

## Client Verification & Screenshots

- `claude.png`: Verified live in Claude against `https://learn-mcp-step-13.billionairehack35.workers.dev/mcp` under `demo-stockroom` (`admin`, `shared`). Started `RPT-78535CA3` via `start_sales_report` (`pageSize: 3`, `prePublishDelaySeconds: 2`), scanned **5 pages** (`14` orders, `274` units, `PKR 626,810.00`, top product `OIL-5L`, top customer `Karachi Foods`), reached `awaiting_approval`, approved via `approve_report`, and reached `status: "published"` (`step: published`).
- `chatgpt.png` (plus `chatgpt-published.png`): Verified live in ChatGPT developer mode against `https://learn-mcp-step-13.billionairehack35.workers.dev/mcp` under `demo-stockroom` (`admin`, `shared`). Started `RPT-1F05C41B`, observed `awaiting_approval` across **5 pages** (`14` orders, `274` units, `PKR 626,810`), approved via `approve_report` (`"Approved for Step 13 check"`), and verified `status: published`, `Workflow status: complete`, `approvedAt: 2026-12-14T13:36:08Z`, `publishedAt: 2026-12-14T13:36:11Z`.

## Reflection

- **What I learned:** Splitting long-running database aggregations into named `step.do("scan-orders-page-<N>")` steps with absolute keyset progress updates plus `step.waitForEvent` turns a multi-stage report pipeline into durable, resumable state without burning Worker CPU while paused.
- **What was hard and how I got past it:** TypeScript 7 required `type` aliases (without open `[key: string]: unknown` index signatures) to satisfy `Rpc.Serializable<T>` in `step.do<PageScanStepOutput>`, and running seven Miniflare/Vite isolates in parallel saturated CPU until setting `fileParallelism: false` in `vitest.config.ts`.
- **What I will learn next on my own:** Exposing this same Cloudflare Workflow lifecycle to MCP clients through the standard MCP Tasks extension (`step-14-tasks`).
