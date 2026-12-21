https://learn-mcp-step-19.tayyab110603.workers.dev/mcp

# Step 19: Generative UI: An Intent-Driven Sales Dashboard (`learn-mcp-step-19`)

## Deployment & Dedicated Resources

- **MCP endpoint (live):** `https://learn-mcp-step-19.tayyab110603.workers.dev/mcp`
- **Cloudflare account (`cf auth activate account3`):** `9d53801bb6fe53d7cede00ba75882b61` (`tayyab110603.workers.dev`), `compatibilityDate: "2026-12-16"`, zero `nodejs_compat`, `APP_ENV="production"` on deploy / `development` locally, `observability` logs & traces enabled (`headSamplingRate = 1`).
- **Deploy status:** Live on `account3` (deployed `2026-12-19` via `cf deploy --prebuilt --secrets-file ... --provision=false --profile account3` with `--dns-result-order=ipv4first`): Version ID `a9eefbda-5f6b-4777-8a03-d8cf6ea0995a`, `Total Upload: 7574.30 KiB / gzip: 1889.52 KiB`, upload `55.18 sec`, triggers `7.81 sec`, startup `13 ms`. Only `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET` were uploaded via a temporary `0600` JSON file (auto-deleted; zero DB URLs or API keys uploaded).
- **Neon branch:** `step-19` (`br-wispy-heart-beu3b5zy`, host `ep-round-sound-bekmq57p.c-9.us-east-2.aws.neon.tech`), branched from `step-18` (9 of 10 branches used in project `dry-art-25013446`).
- **D1 auth DB (`learn-mcp-step-19-auth`):** `87aad01c-8347-4179-a81c-8d059b2dedd8` (migrated with `0001_better_auth.sql` + `0002_tenants_registry.sql`; seeded: `user=2, account=2, organization=24, member=8, tenants=5`).
- **Workers KV (`TENANT_KV`):** `95bc8f476ce74c1186e6b01190370e69` (`TENANT_KV_STEP_19`).
- **Hyperdrive Shared (`HYPERDRIVE`):** `28121449d00b4685927b77659abf7c01` (`learn-mcp-step-19-shared`, `stockroom_app` on `neondb`, `caching.disabled: true`).
- **Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`):** `7841fae706614f95a48f1297018348e7` (`learn-mcp-step-19-enterprise`, `stockroom_app` on `stockroom_enterprise`, `caching.disabled: true`).
- **Cloudflare Queues:** `learn-mcp-step-19-order-imports` (`d23a2e6bb5994ac490db5e06b62cf040`) + DLQ (`e5a55b7a967d476199f6826652d801e8`), and `learn-mcp-step-19-events` (`b09c24bded414e0485be68f78557d10c`) + DLQ (`5438c1879160424b81eff07881c53808`).
- **Cloudflare Workflow (`SALES_REPORT_WORKFLOW`):** `GenerateSalesReportWorkflow` defined in `learn-mcp-step-19`.
- **Durable Object (`USER_STATE`):** `UserState` defined in `learn-mcp-step-19`, addressed exclusively via `tenantObjectName` (`org:<orgId>:user:<userId>`).
- **Local secrets:** Dedicated `.dev.vars` (`mode 0600`, git-ignored) with fresh `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET`; committed placeholder template in [.dev.vars.example](file:///home/muhammadtayyab/FDE_Hackathon/step-19-generative-ui-dashboard/.dev.vars.example).

## What Was Built

1. **Dashboard Design & Intent Architecture ([DASHBOARD_DESIGN.md](file:///home/muhammadtayyab/FDE_Hackathon/step-19-generative-ui-dashboard/DASHBOARD_DESIGN.md))**
   - Defined the **Approved-Parts Generative UI** architecture mapping 10 realistic Stockroom sales intents to specific tools, `monthly-sales-review` skill sections, composable React widget URIs, and tenant isolation / confirmation boundaries.
2. **5-Widget Composable React UI Library (`widgets/` & [src/resources.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-19-generative-ui-dashboard/src/resources.ts))**
   - Built `ui://stockroom/kpi-summary.html` (`KpiSummaryApp` supporting `DashboardView` and `ForecastView` with semantic `<progress>` target pacing, an SVG `<svg role="img">` trend/forecast chart paired with an accessible tabular ledger, and cross-widget action buttons).
   - Extracted shared `KpiGrid`, `KpiCard`, and `TargetProgress` primitives into `widgets/src/widget-chrome.tsx` + `widgets/src/theme.css`, refactored `SalesChartApp` to reuse them, replaced custom spinner attributes with semantic `<progress>` / `role="status"` loading regions, and maintained host CSS custom property theming, `light-dark()` + `prefers-color-scheme: dark`, `@container` responsiveness, strict CSP (`{}`), zero `window.openai`, and zero `dangerouslySetInnerHTML`/`innerHTML`/`eval`.
   - All five bundled single-file widgets via `npm run build:widgets`:
     - `kpiSummary` (`kpi-summary.html`): `466.6 KiB`
     - `ordersTable` (`orders-table.html`): `466.0 KiB`
     - `salesChart` (`sales-chart.html`): `464.2 KiB`
     - `orderForm` (`order-form.html`): `467.2 KiB`
     - `taskStatus` (`task-status.html`): `469.5 KiB`
3. **Forced-RLS Dashboard & Forecast Tools ([src/sales-queries.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-19-generative-ui-dashboard/src/sales-queries.ts), [src/tools.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-19-generative-ui-dashboard/src/tools.ts), [src/security.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-19-generative-ui-dashboard/src/security.ts))**
   - Added read-only Forced-RLS queries `getSalesDashboardSnapshot` and `getSalesForecast` scoped via transaction `set_config` on `org_id`.
   - Registered `get_sales_dashboard` and `get_sales_forecast` with `[MCP_SCOPES.READ]` (`readOnlyHint: true`) and `_meta.ui` bound to `ui://stockroom/kpi-summary.html`.
4. **Intent-to-Widget Skill Composition ([src/skills/monthly-sales-review/SKILL.md](file:///home/muhammadtayyab/FDE_Hackathon/step-19-generative-ui-dashboard/src/skills/monthly-sales-review/SKILL.md))**
   - Added an **Intent-to-Widget Composition Map** guiding models on when to call `get_sales_dashboard`, `get_sales_forecast`, `get_sales_summary`, `list_orders`, `open_order_form`, or `generate_sales_report`, vs when to answer in plain prose or text confirmation without rendering unnecessary widgets (`view_draft`, `search_sales_policy`, `cancel_order`), still served with `cacheScope: "private"`.
5. **Evals, Multi-Tenant Tests & CI ([evals/dashboard-eval.json](file:///home/muhammadtayyab/FDE_Hackathon/step-19-generative-ui-dashboard/evals/dashboard-eval.json), [tests/tenancy/generative-ui.test.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-19-generative-ui-dashboard/tests/tenancy/generative-ui.test.ts), [step-19-ci.yml](file:///home/muhammadtayyab/FDE_Hackathon/.github/workflows/step-19-ci.yml))**
   - Added a 20-prompt dashboard eval suite (`12` manager, `8` staff) in `evals/dashboard-eval.json`, generalized `scripts/evals.mjs` (`--catalog=...`, dynamic role counts), and verified Workers-runtime cross-tenant isolation across two companies for the new dashboard and forecast tools.

## Verification Results

- `npm run check:architecture`: **12/12 `[ARCH OK]`** checks passed (`All architecture boundary checks passed.`).
- `npm run typecheck`: Passed (`build:skills`, `cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm run evals -- --offline`: Passed (`30 prompts (15 manager, 15 staff) mapped cleanly against 32 registered MCP tools and 5 UI widgets.`).
- `npm run eval:dashboard -- --offline`: Passed (`20 prompts (12 manager, 8 staff) mapped cleanly against 32 registered MCP tools and 5 UI widgets.`).
- `npm test`: **12/12** test files passed, **37/37** tests passed (zero skipped, `Duration 255.56s`):
  - `tests/tenancy/durable-objects.test.ts` (**2/2**)
  - `tests/tenancy/events.test.ts` (**2/2**)
  - `tests/tenancy/generative-ui.test.ts` (**2/2**)
  - `tests/tenancy/isolation.test.ts` (**3/3**)
  - `tests/tenancy/observability.test.ts` (**3/3**)
  - `tests/tenancy/pgvector.test.ts` (**3/3**)
  - `tests/tenancy/queues.test.ts` (**2/2**)
  - `tests/tenancy/security-hardening.test.ts` (**4/4**)
  - `tests/tenancy/skills.test.ts` (**2/2**)
  - `tests/tenancy/tasks.test.ts` (**5/5**)
  - `tests/tenancy/widgets.test.ts` (**3/3**)
  - `tests/tenancy/workflows.test.ts` (**6/6**)
- `npm run eval:retrieval -- --mode=test --offline`: **10/10** found in top 3, **2/2** clean abstentions, **3/3** semantic SKU recall, **3/3** hybrid SKU recall.
- `npm run db:verify-tenancy`: `PASS: Shared DB (neondb)`, `PASS: Enterprise DB (stockroom_enterprise)` on Neon branch `step-19`.
- `npx cf deploy --prebuilt --secrets-file <tmp.json> --provision=false --profile account3`: Passed (`Version ID: a9eefbda-5f6b-4777-8a03-d8cf6ea0995a`, `Total Upload: 7574.30 KiB / gzip: 1889.52 KiB`, `Worker Startup Time: 13 ms`, `UserState` DO created, queues/consumers and `learn-mcp-step-19-sales-report` workflow triggers live).
- Live smoke tests (`https://learn-mcp-step-19.tayyab110603.workers.dev`):
  - `GET /health`: HTTP `200`, `{"ok":true,"step":"19","worker":"learn-mcp-step-19","environment":"production"}`
  - `POST /mcp` (unauthenticated): HTTP `401`, `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-19.tayyab110603.workers.dev/.well-known/oauth-protected-resource/mcp", scope="sales:read sales:write"`
  - `GET /.well-known/oauth-protected-resource` & `/.well-known/oauth-protected-resource/mcp`: HTTP `200`
  - `GET /.well-known/oauth-authorization-server/api/auth`: Returned OAuth metadata with `client_id_metadata_document_supported: true` and `scopes_supported` including `sales:read`, `sales:write`
  - `GET /api/auth/jwks`: HTTP `200` (Ed25519 signing key live)
- **`--live` Claude API evals (`npm run evals -- --live` & `npm run eval:dashboard -- --live`) and manual cross-client dashboard testing (`claude.png`, `chatgpt.png`):** *[Pending live client pass and API eval run].*

## Where Generative UI Helps vs. Where a Fixed UI Is Better

- **Where Generative UI helps:** Ad-hoc executive reviews (*"How did we do last quarter across categories and pending orders?"*), cross-view drill-downs (starting from `kpi-summary.html`, pivoting to `sales-chart.html`, then inspecting `orders-table.html` without page navigation), and natural-language parameter pre-filling (`period`, `lookbackMonths`, `groupBy`, `status`) remove screen hunting for managers.
- **Where a fixed UI or plain text is better:** Repeating high-frequency data entry with strict validation belongs in a structured widget (`order-form.html`) rather than open-ended chat turns; meanwhile simple lookups with citations (`search_sales_policy`), single-order confirmations (`cancel_order` with HMAC confirmation / elicitation), and high-volume warehouse batch operations benefit more from deterministic prose or a dedicated fixed admin screen than composing cards at runtime.
- **Approved-Parts boundary:** Letting the host/model select *which* pre-audited `ui://stockroom/*.html` widgets to compose gives flexibility without giving up CSP `{}`, tenant isolation, or accessibility (`<table>` fallbacks, host theme variables, semantic `<progress>`).

## Client Verification, Screenshots & Tenant Isolation

- **Tenant isolation:** `get_sales_dashboard` and `get_sales_forecast` read company identity exclusively from the verified OAuth token, enforce transaction-local Forced RLS on `neondb` and `stockroom_enterprise`, reuse tenant-scoped resource metadata under SEP-2243 (`Mcp-Name`), and pass two-company cross-tenant tests in [tests/tenancy/generative-ui.test.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-19-generative-ui-dashboard/tests/tenancy/generative-ui.test.ts).
- **Claude live verification (`claude.png`–`claude-3.png`):** **3/3 intent-driven widgets PASS** on `learn-mcp-step-19` (`demo-stockroom` / `admin` / `shared`):
  - `get_sales_dashboard` (`KpiSummary` `DashboardView`): `PKR 116,700.00` (90 days, `-42%`), `4` active orders (`+33.3%`), `PKR 29,175.00` AOV, Monthly Target Progress `7%`, Top Category `Grains & Staples`, Top Customer `Karachi Foods`.
  - `get_sales_forecast` (`KpiSummary` `ForecastView`): Trailing avg `PKR 52,960.00`, next month `PKR 29,060.01`, 3-mo projected `PKR 66,694.32`, SVG bar chart + green target line + accessible monthly ledger table.
  - `get_sales_summary` (`SalesChart`): `16` active orders, `295` units, `PKR 684,610.00` across 4 categories.
- **ChatGPT live verification (`chatgpt.png`–`chatgpt-5.png`):** **3/3 intent-driven widgets PASS** on `learn-mcp-step-19` (`demo-stockroom` / `admin` / `shared`), matching Claude identically (`PKR 116,700` 90-day dashboard / `6.8%` target progress, `PKR 52,960.00` trailing avg / `PKR 66,694.32` 3-mo forecast chart + ledger, `PKR 684,610` / `295` units / `16` orders `SalesChart`).

## Reflection

- **What I learned:** Treating widgets as an approved-parts catalog—paired with clear tool descriptions and an explicit Intent-to-Widget map in `SKILL.md`—keeps runtime flexibility while preserving strict CSP `{}`, Forced RLS, and cross-client `@modelcontextprotocol/ext-apps` portability.
- **What was hard and how I got past it:** Keeping widget payloads under budget and visually consistent across five separate React single-file bundles risked diverging KPI cards and forecast visuals. Factoring `KpiGrid`, `KpiCard`, and `TargetProgress` out into `widget-chrome.tsx` and pairing the inline `<svg role="img">` forecast chart with a real semantic `<table>` ledger kept both `KpiSummaryApp` (~466.6 KiB) and `SalesChartApp` (~464.2 KiB) accessible, responsive, and maintainable.
- **What I will learn next on my own:** Deploying `learn-mcp-step-19` with isolated secrets, verifying multi-widget composition live in both Claude and ChatGPT, running the live 20-prompt dashboard eval via the Claude API connector, and then adding Stripe per-company billing and directory readiness in Step 20.
