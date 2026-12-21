https://learn-mcp-step-20.programmerdev72.workers.dev/mcp

# Step 20: Billing and Distribution (`learn-mcp-step-20`)

## Deployment & Dedicated Resources

- **Live MCP endpoint:** `https://learn-mcp-step-20.programmerdev72.workers.dev/mcp`
- **Cloudflare account (`cf auth activate account4`):** `372299afe6ed601acc1a6340c2d1be5b` (`programmerdev72.workers.dev`), `compatibilityDate: "2026-12-19"`, zero `nodejs_compat`, `observability` logs & traces enabled (`headSamplingRate = 1`).
- **Deploy status:** **Deployed live** on 2026-12-21 (`account4`, Version ID `2f121abe-913f-430d-abe5-f212b1814699`, `Total Upload: 8088.08 KiB / gzip: 2032.06 KiB`, upload `194.37 sec`, triggers `11.82 sec`, startup `31 ms`). All 4 secrets (`BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) uploaded via temporary `0600` JSON file (verified deleted). All triggers reconciled (`order-imports`, `events` producers+consumers, `learn-mcp-step-20-sales-report` Workflow, `UserState` + `CompanyUsage` SQLite DOs). `8/10` Hyperdrive slots remain free on `account4` for Step 21.
- **Stripe Test-Mode resources (zero live keys):** `Stockroom Pro` (`$49/mo`: `price_1Up46XHMZyUcoDVjOq7EhrNU`), `Stockroom Team` (`$149/mo`: `price_1Up46gHMZyUcoDVj10Juaa8z`), webhook endpoint `we_1Up46mHMZyUcoDVj7BWQ4J7S` (`https://learn-mcp-step-20.programmerdev72.workers.dev/webhooks/stripe`, `enabled`).
- **Live smoke checks (6/6 PASS):** `GET /health` `200` (`"step":"20"`, `"environment":"production"`), unauth `POST /mcp` `401`, PRM `200`, AS `200`, JWKS `200`, unsigned `POST /webhooks/stripe` `400` (`missing_signature`).
- **Neon branch:** `step-20` (`br-raspy-cake-bephy78i`, host `ep-silent-cloud-be9xsg6i.c-9.us-east-2.aws.neon.tech`), branched from `step-19` (**10/10** branches used in project `dry-art-25013446`; Step 21 capstone will use a new free Neon project). Migration `014_billing.sql` applied on **both** `neondb` and `stockroom_enterprise` (14 migrations recorded).
- **D1 auth DB (`learn-mcp-step-20-auth`, `account4`):** `11dc7650-f909-4c4a-8817-490628ac2c51` (`0001_better_auth.sql` + `0002_tenants_registry.sql` applied — `17` tables live; test-account seeding pending live deploy).
- **Workers KV (`TENANT_KV`, `account4`):** `45a0ccb7031346148cc7f8f72fc77e9c` (`TENANT_KV_STEP_20`).
- **Hyperdrives (`account4`, `caching.disabled: true` → Neon `step-20`):**
  - `HYPERDRIVE`: `8561bb185e3a4636a443e5dcb7c859d9` (`learn-mcp-step-20-shared`, `stockroom_app` on `neondb`)
  - `HYPERDRIVE_ENTERPRISE`: `9ba7461d7d0c49b88f9638d8920d657e` (`learn-mcp-step-20-enterprise`, `stockroom_app` on `stockroom_enterprise`)
- **Cloudflare Queues (`account4`):** `learn-mcp-step-20-order-imports` (`ff48ce204ca4467889c1a28c41226d0c`) + DLQ (`ff3c1493a4684bd89d8b1e5647acc486`), and `learn-mcp-step-20-events` (`1bb47b4e94544285ae3c0dccd1974138`) + DLQ (`b4b32382686d4fafa6a23678b9de9700`).
- **Cloudflare Workflow (`SALES_REPORT_WORKFLOW`):** `GenerateSalesReportWorkflow` (`learn-mcp-step-20-sales-report`).
- **Durable Objects:**
  - `UserState` (`org:<orgId>:user:<userId>`) — drafts, rate limits, event subscriptions.
  - `CompanyUsage` (`org:<orgId>`) — atomic per-company monthly quota counters (SQLite-backed).
- **Secrets:** Local `.dev.vars` (`mode 0600`, git-ignored) points strictly at `step-20` Neon host with rotated `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET`; Stripe test-mode variables (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`) are blank locally until configured from Stripe Dashboard. Placeholder-only template committed in [.dev.vars.example](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/.dev.vars.example).

## What Was Built

1. **Plan Design & Cost Economics ([BILLING_DESIGN.md](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/BILLING_DESIGN.md))**
   - Three plans stored in `public.billing_plans` (`free` \$0/mo, `pro` \$49/mo, `team` \$149/mo) with monthly limits covering Cloudflare Workers/DO/Queues/Workers AI (`@cf/baai/bge-m3`), Neon compute, and Stripe fees (~94%+ gross margin on paid plans).
2. **Billing Schema & Forced RLS ([db/migrations/014_billing.sql](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/db/migrations/014_billing.sql))**
   - Added `billing_plans` (read-only catalog), Forced-RLS `company_subscriptions` and `stripe_checkout_sessions`, and append-only Forced-RLS `stripe_webhook_events` (`SELECT, INSERT` only; `TRUNCATE` revoked).
   - Defined two narrowly scoped `SECURITY DEFINER` lookup functions (`resolve_billing_org_by_session`, `resolve_billing_org_by_subscription`) with `SET search_path = pg_catalog, public` so unauthenticated webhooks locate the owning `org_id` strictly from stored records (never metadata) while keeping `stockroom_app` at `NOBYPASSRLS`.
3. **Stripe REST Integration & Signed Webhook ([src/stripe.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/src/stripe.ts), [src/stripe-webhook.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/src/stripe-webhook.ts), [src/billing-queries.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/src/billing-queries.ts))**
   - Test-mode-only key guard (`assertStripeTestModeKey` refuses `sk_live_` / `rk_live_`).
   - Raw-body Web Crypto HMAC-SHA256 signature verification (`Stripe-Signature`, constant-time compare, 300s timestamp tolerance).
   - `POST /webhooks/stripe` routes strictly by stored Checkout session or subscription ID, deduplicates events by `event_id`, ignores stale events older than `last_stripe_event_created`, logs metadata mismatches, and records audit entries.
4. **Atomic Company Quota Gate & Runtime Checks ([src/company-usage.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/src/company-usage.ts), [src/billing-gate.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/src/billing-gate.ts), [src/queue-imports.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/src/queue-imports.ts), [src/sales-report-workflow.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/src/sales-report-workflow.ts))**
   - `CompanyUsage` Durable Object (`tenantCompanyObjectName(ctx)` → `org:<orgId>`) checks all requested quota counters before incrementing any of them synchronously in SQLite.
   - `applyBillingUsageGate` wraps `server.registerTool` inside `instrumentMcpToolServer` so every non-exempt tool enforces plan limits (while `get_my_plan`, `upgrade_plan`, and `list_my_companies` stay callable for recovery).
   - Queued CSV imports and durable sales report Workflows re-check live subscription status right before each batch/scan/publish step and halt immediately (`refused` + audit event `subscription_cancelled_or_inactive`) if cancelled or past due.
5. **Plan Widget, URL-Mode Checkout & Costly-Action Elicitations ([widgets/src/PlanUsageApp.tsx](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/widgets/src/PlanUsageApp.tsx), [src/tools.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/src/tools.ts), [src/pages.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/src/pages.ts))**
   - Added `get_my_plan` + `ui://stockroom/plan-usage.html` (`461.7 KiB`) displaying active plan, status, semantic `<progress>` quota bars, plan comparison table, and an external `app.openLink` billing button (zero checkout or card inputs inside the widget).
   - Added owner/admin-only `upgrade_plan` returning 2026-07-28 `inputRequired.elicitUrl(...)` with HMAC-sealed `requestState` (plus plain `checkoutUrl` fallback) — never changing the plan until Stripe's signed webhook arrives.
   - Added form-mode costly-report confirmation on `generate_sales_report` / `start_sales_report` (when span `> 180` days or share `>= 50%` of monthly report quota), stating exact monthly quota units and `%`, and reserving `report` quota only after confirmation passes.
6. **Directory Submissions & CI ([DISTRIBUTION.md](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/DISTRIBUTION.md), [step-20-ci.yml](file:///home/muhammadtayyab/FDE_Hackathon/.github/workflows/step-20-ci.yml))**
   - Drafted Claude Connectors Directory and OpenAI Plugin Directory checklists, Privacy Policy, Terms of Service, Reviewer Test Account plan, cropped screenshot spec, and an explicit list of gaps remaining before public submission.
   - Also fixed [scripts/evals.mjs](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/scripts/evals.mjs) so `dashboard-eval.json` writes to `evals/dashboard-results.json` instead of overwriting `evals/results.json`.

## Verification Results

- `npm run check:architecture`: **12/12 `[ARCH OK]`** checks passed (`user-state.ts` & `company-usage.ts` DO boundary enforced).
- `npm run build:widgets`: **6/6** single-file widgets built (`kpiSummary` `466.6 KiB`, `ordersTable` `466.0 KiB`, `salesChart` `464.2 KiB`, `orderForm` `467.2 KiB`, `taskStatus` `469.5 KiB`, `planUsage` `461.7 KiB`).
- `npm run typecheck`: Passed (`build:skills`, `cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm run evals -- --offline`: **30 prompts** (`15` manager, `15` staff) mapped cleanly against `34` registered MCP tools and `6` UI widgets.
- `npm run eval:dashboard -- --offline`: **20 prompts** (`12` manager, `8` staff) mapped cleanly against `34` registered MCP tools and `6` UI widgets.
- **Vitest Workers runtime suites (`13/13` files, `41/41` tests passed, zero skipped):**
  - `tests/tenancy/billing.test.ts` (**4/4**) — verified in latest run: non-admin upgrade refusal (`403`, 0 Stripe calls), live-key rejection, URL-mode elicitation + plain link fallback, bad/stale signature rejection (`400`), cross-company metadata spoof ignored (`metadataMismatchIgnored: true`), duplicate event idempotency, out-of-order stale event ignored, **20 concurrent calls serialized atomically in `CompanyUsage` (`5` allowed / `15` refused, Company B untouched)**, costly-report form confirmation (`100%` without burning quota), and mid-run cancellation halting both queued CSV import and durable sales report Workflow.
  - Passing regression suites (`12/12` files, `37/37` tests): `durable-objects.test.ts` (**2/2**), `events.test.ts` (**2/2**), `generative-ui.test.ts` (**2/2**), `isolation.test.ts` (**3/3**), `observability.test.ts` (**3/3**), `pgvector.test.ts` (**3/3**), `queues.test.ts` (**2/2**), `security-hardening.test.ts` (**4/4**), `skills.test.ts` (**2/2**), `tasks.test.ts` (**5/5**), `widgets.test.ts` (**3/3**), `workflows.test.ts` (**6/6**).
- `npm run eval:retrieval -- --mode=test --offline`: **10/10** found in top 3, **2/2** correct abstentions, **3/3** semantic SKU recall, **3/3** hybrid SKU recall.
- `npm run db:verify-tenancy`: `PASS: Shared DB (neondb)` and `PASS: Enterprise DB (stockroom_enterprise)` on Neon branch `step-20` (all **20** Forced-RLS tables + `billing_plans` + `SECURITY DEFINER` lookup verified as `stockroom_app`).
- `npx cf build && npx cf deploy --prebuilt --provision=false --profile account4 --secrets-file <tmp.json>`: Passed (`Version ID: 2f121abe-913f-430d-abe5-f212b1814699`, `Total Upload: 8088.08 KiB / gzip: 2032.06 KiB`, `31 ms` startup).
- **Pending before tagging `step-20-done`:**
  - Push `step-20-billing-and-distribution/` + `.github/workflows/step-20-ci.yml` → green CI check → tag `step-20-done`.

## Tenant Isolation

- Plans, Checkout sessions, webhook event ledgers, and `CompanyUsage` Durable Objects (`org:<orgId>`) are strictly scoped per company. Verified by two-company tests in [tests/tenancy/billing.test.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-20-billing-and-distribution/tests/tenancy/billing.test.ts) and live Forced-RLS verification across all 20 tables on both `neondb` and `stockroom_enterprise`.
- **Claude live verification (`claude.png`–`claude-4.png`):** **FULL END-TO-END STRIPE TEST UPGRADE PASS** on `learn-mcp-step-20` (`43cf1034-65c7-46c9-83ea-bf8e1d79aaa5`, `shared`, `admin`):
  - Before checkout (`claude.png`): `Plan & Monthly Usage` widget showed **`Free ($0/mo)`** (`100` calls, `20` searches, `1` import, `1` report, `92d` span).
  - Checkout link (`claude-2.png`): `upgrade_plan("pro")` minted a Stripe test-mode session (`cs_test_...`) without card details touching chat.
  - After signed webhook (`claude-3.png`): `get_my_plan` flipped automatically to **`Pro ($49/mo, active)`** (`2,500` calls, `500` searches, `25` imports, `20` reports, `366d` span, `Custom skills on`).
  - Idempotent guard (`claude-4.png`): re-calling `upgrade_plan("pro")` returned no duplicate Checkout session.
- **ChatGPT live verification (`chatgpt.png`–`chatgpt-4.png`):** **6/6 checks PASS** on `learn-mcp-step-20` (`Plan & Monthly Usage` widget verified active **`Pro ($49/mo)`** plan after the Claude Checkout webhook; `upgrade_plan("team")` generated a `$149/mo` Stripe test-mode Checkout preview without changing the active plan or collecting card details in chat).

## Reflection

- **What I learned:** Handling unauthenticated Stripe webhooks under Forced RLS without granting `BYPASSRLS` to `stockroom_app` works cleanly with exact-match `SECURITY DEFINER` lookup functions (`SET search_path = pg_catalog, public`) that resolve only `org_id`, after which every state mutation runs inside a normal tenant-scoped transaction (`forTenant`).
- **What was hard and how I got past it:** Adding a `>180`-day / `>=50%` costly-report confirmation gate broke 11 existing workflow/task regression tests that assumed immediate launch — and reserving `report` quota inside `applyBillingUsageGate` would have burned quota on declined prompts. Moving `report` reservation to right after confirmation passes and updating the regression helpers to complete the two-call HMAC handshake kept security strict and every test honest.
- **What I will learn next on my own:** Wiring real Stripe test-mode products/webhooks once two Hyperdrive slots are available, walking through a live test-mode purchase in Claude and ChatGPT, and building a clean standalone product for the Step 21 capstone.
