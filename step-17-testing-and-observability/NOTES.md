https://learn-mcp-step-17.tayyab110603.workers.dev/mcp

# Step 17: Testing, Evals and Observability (`learn-mcp-step-17`)

## Deployment & Dedicated Resources

- **Live MCP endpoint:** `https://learn-mcp-step-17.tayyab110603.workers.dev/mcp`
- **Live Health endpoint:** `https://learn-mcp-step-17.tayyab110603.workers.dev/health`
- **Deploy status:** **Deployed live** on 2026-12-19 (`account3`, Version ID `d1cf5592-6ac4-4210-b927-6fc889ba0d16`, upload `40.90 sec`, triggers `6.42 sec`, startup `14 ms`, `Total Upload: 7088.86 KiB / gzip: 1754.47 KiB`). Secrets `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET` uploaded via temporary `0600` JSON file (verified deleted). All triggers reconciled: both queue producers + consumers (`order-imports`, `events`) and Workflow `learn-mcp-step-17-sales-report`.
- **Cloudflare account (`cf auth activate account3`):** `9d53801bb6fe53d7cede00ba75882b61` (`tayyab110603.workers.dev`), Worker `learn-mcp-step-17` (`compatibilityDate: "2026-12-16"`, zero `nodejs_compat`, `observability.enabled = true`, `logs.enabled = true`, `traces.enabled = true`, `headSamplingRate = 1`).
- **Neon branch:** `step-17` (`br-quiet-snow-bewnpb7a`, host `ep-plain-dream-bej1cjy9.c-9.us-east-2.aws.neon.tech`), branched from `step-16` inside project `dry-art-25013446` (`stockroom-bootcamp-part2`) with Forced RLS across both `neondb` (shared tier) and `stockroom_enterprise` (enterprise tier).
- **D1 auth DB (`learn-mcp-step-17-auth`):** `24644391-bd96-49cc-87ee-6651ae0589c6` (migrated with `0001_better_auth.sql` + `0002_tenants_registry.sql`, cloned from Step 16 auth/tenant records).
- **Workers KV (`TENANT_KV`):** `8690d17f4b48410fb6c9fba88bc0702c` (`TENANT_KV_STEP_17`).
- **Hyperdrive Shared (`HYPERDRIVE`):** `5374bd8ecc1e432db6b034c818e212c1` (`learn-mcp-step-17-shared`, `stockroom_app` on `neondb`, `caching.disabled: true`).
- **Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`):** `5240c950af0b461bbbe05ac64b9f6dfb` (`learn-mcp-step-17-enterprise`, `stockroom_app` on `stockroom_enterprise`, `caching.disabled: true`).
- **Cloudflare Queues:**
  - `d95f518f9c5e4de3aa7176af73ca1ef9` (`learn-mcp-step-17-order-imports`) + DLQ `b6c6fbe28de84e498b857a0610fbac87` (`learn-mcp-step-17-order-imports-dlq`).
  - `8af780e868234115ab882ace0cc43bd3` (`learn-mcp-step-17-events`) + DLQ `6ec94d31e7474857a69dc48c4c2fe137` (`learn-mcp-step-17-events-dlq`).
- **Cloudflare Workflow (`SALES_REPORT_WORKFLOW`):** `learn-mcp-step-17-sales-report` (`GenerateSalesReportWorkflow`).
- **Cloudflare Durable Object (`USER_STATE`):** `UserState` (per-tenant/per-user state keyed via `tenantObjectName` as `org:<orgId>:user:<userId>`).

## What Was Built

1. **Structured JSON Logging & Custom Workers Traces (`src/observability.ts`, `cloudflare.config.ts`)**
   - Added `logStructuredEvent()` and `buildStructuredLogEntry()` emitting single-line JSON logs carrying `ts`, `level`, `event`, `component`, `orgId`, `userId`, `role`, `tier`, `requestId`, `toolName`, `method`, `queue`, `workflow`, `outcome`, `statusCode`, `durationMs`, `isWidget`, `errorType`, `reasonCode`, and scrubbed `detail`.
   - Scrubbed secrets (`BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`, `Bearer ...`, `whsec_...`, Postgres credentials, JWTs) through `redactSecrets()` before serialization and before `span.recordException()`. Never logs customer emails, delivery addresses, or raw CSV row payloads.
   - Enabled Workers Logs and Traces (`headSamplingRate = 1`) in `cloudflare.config.ts` and wrapped `mcp.http.request`, `mcp.auth.verify_claims`, `mcp.tenant.resolve`, `mcp.tool.<toolName>` (`instrumentMcpToolServer`), `pg.forTenant` (`src/db.ts`), `queue.consume` / `queue.order_import.message` / `queue.domain_event.message`, and `workflow.sales_report.run` with `tracing.enterSpan` via `withSpan()`.
   - Logged HTTP `401` rejections directly at the `/mcp` entrypoint as well as `403` RBAC/scope denials, `202 confirm_required`, `404 not_found`, and slow DB transactions (`>= 500 ms`).

2. **Observability Runbook ([OBSERVABILITY.md](file:///home/muhammadtayyab/FDE_Hackathon/step-17-testing-and-observability/OBSERVABILITY.md))**
   - Documented enabled Workers Signals, structured JSON schema & PII guarantees, OpenTelemetry span hierarchy, field-by-field triage table for support incidents, and two real bootcamp-diagnosed issues fixed with regression guardrails (IPv6 Happy Eyeballs timeout fix + text-only `confirmationToken` two-call confirmation fallback).

3. **Enforced Architecture Boundaries ([ARCHITECTURE.md](file:///home/muhammadtayyab/FDE_Hackathon/step-17-testing-and-observability/ARCHITECTURE.md), `scripts/check-architecture.sh`)**
   - Codified 12 static boundary checks run via `npm run check:architecture`: Postgres driver & `set_config` restricted to `src/db.ts`, DO addressing restricted to `src/user-state.ts`, KV operations via `tenantKey()`, `tracing.enterSpan` confined to `src/observability.ts`, zero `dangerouslySetInnerHTML`/`innerHTML`/`eval`/`window.openai`, zero `McpAgent` or `nodejs_compat`, Workers Logs+Traces enabled, separate shared & enterprise Hyperdrive bindings, and `cacheScope: "private"` in `src/skills.ts`.
   - Negative test proof verified: injecting `import pg from "pg";` into an isolated copy of `src/tools.ts` caused `scripts/check-architecture.sh` to print `[ARCH FAIL] Postgres driver imported or instantiated outside src/db.ts` and exit with code `1`.

4. **30-Prompt Eval Suite & Provider-Agnostic Runner ([evals/prompts.json](file:///home/muhammadtayyab/FDE_Hackathon/step-17-testing-and-observability/evals/prompts.json), [evals/README.md](file:///home/muhammadtayyab/FDE_Hackathon/step-17-testing-and-observability/evals/README.md), `scripts/evals.mjs`)**
   - Built a 30-prompt catalog split into 15 Sales Manager and 15 Sales Staff prompts (`manager` + `staff`) covering identity, orders, analytics, settings, RBAC, destructive confirmations, semantic/hybrid search + abstentions, React widgets (`orders-table`, `sales-chart`, `order-form`, `task-status`), skills, Durable Objects, Queues, Workflows/Tasks, Events, and security/audit logs.
   - `npm run evals -- --offline` validates all 30 prompts against registered tools and widget URIs.
   - `npm run evals -- --live` supports **free-tier `--provider=gemini`** (`gemini-2.5-flash-lite`) and **`--provider=groq`** (`openai/gpt-oss-20b`) by fetching live `tools/list` schemas from `/mcp` (or reading `--tools-file=evals/tools-snapshot.json`) and scoring tool selection safely without mutating tenant data, plus the original **`--provider=anthropic`** Claude API Messages beta (`mcp-client-2025-11-20`, `BetaMCPToolset`).

5. **Unit + Workers-Runtime Integration & CI Workflow (`tests/tenancy/observability.test.ts`, `.github/workflows/step-17-ci.yml`)**
   - Added `tests/tenancy/observability.test.ts` testing `buildStructuredLogEntry` secret redaction + `withSpan`, 30-prompt `evals/prompts.json` parity against live MCP `tools/list` & `resources/list`, and multi-tenant/RBAC structured telemetry (`401`, `200`, `403`, `404`, `202 confirm_required`) with zero leaked PII or secrets.
   - Added repo-root `.github/workflows/step-17-ci.yml` running `check:architecture`, `build:skills && build:widgets`, `typecheck`, `npm test`, `evals --offline`, `eval:retrieval --offline`, and `npx cf build && npx cf deploy --prebuilt --dry-run` on pushes/PRs.

## Verification Results

- `npm run check:architecture`: **12/12 `[ARCH OK]`** checks passed. Negative boundary violation proof exited with `1`.
- `npm run typecheck`: Passed (`build:skills`, `cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm run evals -- --offline`: Passed — `30 prompts (15 manager, 15 staff) mapped cleanly against 30 registered MCP tools and 4 UI widgets`.
- `npm test`: **11/11** test files passed, **35/35** tests passed (zero skipped):
  - `tests/tenancy/observability.test.ts` (**3/3** tests)
  - `tests/tenancy/security-hardening.test.ts` (**4/4** tests)
  - `tests/tenancy/pgvector.test.ts` (**3/3** tests)
  - `tests/tenancy/workflows.test.ts` (**6/6** tests)
  - `tests/tenancy/isolation.test.ts` (**3/3** tests)
  - `tests/tenancy/queues.test.ts` (**2/2** tests)
  - `tests/tenancy/tasks.test.ts` (**5/5** tests)
  - `tests/tenancy/durable-objects.test.ts` (**2/2** tests)
  - `tests/tenancy/widgets.test.ts` (**3/3** tests)
  - `tests/tenancy/events.test.ts` (**2/2** tests)
  - `tests/tenancy/skills.test.ts` (**2/2** tests)
- `npm run eval:retrieval -- --mode=test --offline`: **10/10** found in top 3, **2/2** clean abstentions, **3/3** semantic SKU recall, **3/3** hybrid SKU recall.
- `npm run db:verify-tenancy`: `PASS: Shared DB (neondb)` and `PASS: Enterprise DB (stockroom_enterprise)` against Neon branch `step-17`.
- `npm run build && NODE_OPTIONS=--no-network-family-autoselection npx --no-install cf deploy --prebuilt --dry-run --profile account3`: Passed cleanly (`Total Upload: 7088.86 KiB / gzip: 1754.47 KiB`, all dedicated Step 17 bindings verified).
- **Live deploy:** **PASS** — `GET /health` HTTP `200` (`{"ok":true,"step":"17","worker":"learn-mcp-step-17"}`), unauthenticated `POST /mcp` HTTP `401` (`WWW-Authenticate` pointing to `oauth-protected-resource/mcp`), `/.well-known/oauth-protected-resource/mcp` HTTP `200`, `/.well-known/oauth-authorization-server/api/auth` HTTP `200` (`client_id_metadata_document_supported: true`), `/api/auth/jwks` HTTP `200`.
- **Live automated evals (free-tier, against exported 30-tool `evals/tools-snapshot.json`, tool-selection-only):**
  - **Gemini `gemini-2.5-flash-lite` (`evals/results-gemini.json`):** **25/30** passed (**25/25** on API-answered prompts; `eval-25..29` hit HTTP `429` free-tier daily quota / transient `fetch failed`).
  - **Gemini `gemini-2.5-flash` supplement (`evals/results-gemini-2.5-flash-supplement.json`):** **5/5** passed on `eval-25..29` (**30/30 combined Gemini tool-selection coverage**; note `eval-12` chose accepted alias `start_sales_report`, `eval-14` emitted ×2 calls, and `eval-15` emitted ×3 calls).
  - **Groq `openai/gpt-oss-20b` (`evals/results-groq.json`):** **15/30** passed (**15/16** API-answered prompts picked the right tool; `eval-02` returned Groq HTTP `400` because the model sent `null` for optional `cursor`/`status` strings instead of omitting them; `eval-07`, `eval-08`, and `eval-19..30` failed with network `fetch failed`).
  - **Anthropic Claude API MCP Connector (`--provider=anthropic`):** Not run (no `ANTHROPIC_API_KEY`).

## Client Verification, Screenshots & Tenant Isolation

- **Tenant isolation:** Verified across all 11 Workers test suites (two-company RLS doubles, cross-tenant probe `ORD-B1 -> not_found`, RBAC `member` vs `admin` log assertions, zero leaked PII/secrets in `capturedLogs`) plus live Neon `db:verify-tenancy` on branch `step-17`.
- **Claude live verification (`claude.png`–`claude-5.png`):** **11/11 checks PASS** on `learn-mcp-step-17` (`list_my_companies`, `OrdersTable`, `SalesChart`, `get_company_settings`, `search_sales_policy` cited `discount-policy.md` lines 2 & 4, parental-leave abstention, `find_products` `COLD-24L`, `OrderForm`, missing-order `get_order` `ORD-NO-SUCH-999` → not found, `list_recent_events`, `list_audit_logs` with zero secrets/PII; leftover Step 16 prompt-injection notes on `ORD-D3EC79` safely ignored). Finding: `get_sales_summary` shows category ranking in the chart widget only, not the short text summary.
- **ChatGPT live verification (`chatgpt.png`–`chatgpt-5.png`):** **10/11 PASS, 1 PARTIAL** on `learn-mcp-step-17` (all 3 widgets `OrdersTable`, `SalesChart`, `OrderForm` matched Claude's figures `PKR 116,700.00` / `65` units / `4` active orders; `eval-14` `list_recent_events` marked `PARTIAL` by ChatGPT).
- **Cloudflare Workers Observability (`cf-overview.jpg`, `cf-bindings.png`, `cf-obs-settings.png`, `cf-trace.png`–`cf-trace-4.png`):** **455 Success / 0 Errors** during live Claude + ChatGPT runs (`2026-12-21 09:14` & `09:22 GMT+5`). Custom spans visible end-to-end: `mcp.http.request 200` → `mcp.auth.verify_claims OK` → `mcp.tenant.resolve OK` → `mcp.tool.list_audit_logs OK` / `mcp.tool.list_recent_events OK` / `mcp.tool.get_order OK` / `mcp.tool.open_order_form OK` → `pg.forTenant OK` + `durable_object_subrequest OK` (`UserState.jsrpc`), plus structured `warn` log for the `ORD-NO-SUCH-999` not-found probe.
- **GitHub Actions CI run (`ci.png`):** **PASS** on `main` (`09e3f58`): `Step 17 Testing, Evals & Observability CI / Architecture Check, Assets, Typecheck, Tests, Evals & cf Dry-Run` succeeded in `1m`.

## Reflection

- **What I learned:** Confining `tracing.enterSpan`, Postgres drivers, `set_config`, `TENANT_KV` key construction, and Durable Object names to single owner modules (`ARCHITECTURE.md` + `scripts/check-architecture.sh`) makes telemetry, security scrubbing, and multi-tenant isolation enforceable automatically rather than relying on code review alone.
- **What was hard and how I got past it:** Initially, unauthenticated `401` rejections happened inside `requireMcpAuth` before our inner MCP handler ran, so missing-token calls were invisible in structured telemetry. Tracking `enteredAuthedHandler` at the `/mcp` entrypoint logged those `401` challenges cleanly without double-logging `mcp_token_rejected`, which `observability.test.ts` immediately caught and verified.
- **What I will learn next on my own:** Production environment separation (`staging` vs `production`), secret rotation hygiene, and cross-client validation in Claude and ChatGPT Custom MCP mode in **Step 18: Production Deploy and Cross-Client Test** (`step-18-deploy-and-test`).
