https://learn-mcp-step-18.tayyab110603.workers.dev/mcp

# Step 18: Deploying and Testing on claude.ai, Claude Desktop and ChatGPT (`learn-mcp-step-18`)

## Deployment & Dedicated Resources

- **Live Production MCP endpoint:** `https://learn-mcp-step-18.tayyab110603.workers.dev/mcp`
- **Live Staging MCP endpoint:** `https://learn-mcp-step-18-staging.tayyab110603.workers.dev/mcp`
- **Cloudflare account (`cf auth activate account3`):** `9d53801bb6fe53d7cede00ba75882b61` (`tayyab110603.workers.dev`), `compatibilityDate: "2026-12-16"`, zero `nodejs_compat`, `observability.enabled = true`, `logs.enabled = true`, `traces.enabled = true`, `headSamplingRate = 1`.
- **Custom domain status:** `cf zones list` on `account3` shows `0` DNS zones purchased/linked yet, so Staging and Production serve on `*.tayyab110603.workers.dev`. A zero-code-change custom-domain cutover procedure is documented in [PRODUCTION_PLAN.md](file:///home/muhammadtayyab/FDE_Hackathon/step-18-deploy-and-test/PRODUCTION_PLAN.md) and [cloudflare.config.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-18-deploy-and-test/cloudflare.config.ts).
- **Deploy status:** **Both Staging & Production deployed live** on 2026-12-21 (`Total Upload: 7089.98 KiB / gzip: 1754.74 KiB`, separate `0600` JSON `--secrets-file` uploads verified deleted):
  - **Staging (`learn-mcp-step-18-staging`):** Version ID `9d1fc62e-53e0-4979-ac2a-049e02805c80` (tag `v0.1.0-staging`, startup `15 ms`, upload `108.41 sec`, triggers `10.00 sec`). All triggers reconciled (`staging-order-imports`, `staging-events` producers+consumers, `learn-mcp-step-18-staging-sales-report` Workflow, `UserState` DO).
  - **Production (`learn-mcp-step-18`):** Version ID `5cd982b6-382a-45ff-8b94-14962af96839` (tag `v0.1.0-prod`, startup `16 ms`, upload `110.73 sec`, triggers `8.87 sec`). All triggers reconciled (`order-imports`, `events` producers+consumers, `learn-mcp-step-18-sales-report` Workflow, `UserState` DO).

### Staging Environment (`--mode staging`, `learn-mcp-step-18-staging`)

- **Neon branch:** `step-18-staging` (`br-muddy-credit-be0j5ne1`, host `ep-solitary-term-benpqqi3.c-9.us-east-2.aws.neon.tech`), branched from `step-17`.
- **D1 auth DB (`learn-mcp-step-18-staging-auth`):** `04c34d8c-af8c-4659-94fe-ae7e158618bf` (migrated with `0001_better_auth.sql` + `0002_tenants_registry.sql`, seeded: `user=2, account=2, organization=24, member=8, tenants=5`).
- **Workers KV (`TENANT_KV`):** `c1b6425a34f24f578ef1b2e19275edf4` (`TENANT_KV_STEP_18_STAGING`).
- **Hyperdrive Shared (`HYPERDRIVE`):** `4c447b208b594db79591bc2eaf0f8ed9` (`learn-mcp-step-18-staging-shared`, `stockroom_app` on `neondb`, `caching.disabled: true`).
- **Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`):** `d4545ee580fd4fca9e24cf1580c29647` (`learn-mcp-step-18-staging-enterprise`, `stockroom_app` on `stockroom_enterprise`, `caching.disabled: true`).
- **Cloudflare Queues:** `learn-mcp-step-18-staging-order-imports` (`e674a2a26efd404281f4abe768cc74b0`) + DLQ `a72cf768428d4a5c8f28ea7af1bf8b9b`, and `learn-mcp-step-18-staging-events` (`cfe8354a433b4723ad0ee2bb1a86820f`) + DLQ `774b53cbb97d49509f958747a8a798ee`.
- **Cloudflare Workflow (`SALES_REPORT_WORKFLOW`):** `learn-mcp-step-18-staging-sales-report`.
- **Durable Object (`USER_STATE`):** Bound to `learn-mcp-step-18-staging`.
- **Secrets:** Separate `.dev.vars.staging` (`mode 0600`, git-ignored) with dedicated `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET`.

### Production Environment (`--mode production`, `learn-mcp-step-18`)

- **Neon branch:** `step-18` (`br-tiny-frost-beqblr9x`, host `ep-red-scene-behj0yce.c-9.us-east-2.aws.neon.tech`), branched from `step-17`.
- **D1 auth DB (`learn-mcp-step-18-auth`):** `7a34c613-d4e1-4410-a7ca-2db3f4f80e39` (migrated with `0001_better_auth.sql` + `0002_tenants_registry.sql`, seeded: `user=2, account=2, organization=24, member=8, tenants=5`).
- **Workers KV (`TENANT_KV`):** `db9ec041b06b4635843b4d2949889714` (`TENANT_KV_STEP_18`).
- **Hyperdrive Shared (`HYPERDRIVE`):** `72a1a05715464dfabc5c7dd3beb9efbf` (`learn-mcp-step-18-shared`, `stockroom_app` on `neondb`, `caching.disabled: true`).
- **Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`):** `2bdfb35765ad40ac8e461eb71d03befe` (`learn-mcp-step-18-enterprise`, `stockroom_app` on `stockroom_enterprise`, `caching.disabled: true`).
- **Cloudflare Queues:** `learn-mcp-step-18-order-imports` (`668608dd4f1f4b98819f323082fd69b9`) + DLQ `95438bdb1af0493d9a3c7fac1c6f26ce`, and `learn-mcp-step-18-events` (`30fbf83015e24e00807f360b4f40821e`) + DLQ `2e3b9a6b371345babeeadd8c778b3599`.
- **Cloudflare Workflow (`SALES_REPORT_WORKFLOW`):** `learn-mcp-step-18-sales-report`.
- **Durable Object (`USER_STATE`):** Bound to `learn-mcp-step-18`.
- **Secrets:** Separate `.dev.vars.production` (`mode 0600`, git-ignored) and `.dev.vars` (development pointing to `step-18-staging` host so local `cf dev` never touches production).

## What Was Built

1. **Function-Form Multi-Environment Config (`cloudflare.config.ts`, `src/event-constants.ts`, `package.json`, `scripts/lib/env.mjs`)**
   - Switched `cloudflare.config.ts` to `defineConfig(({ mode }) => ...)` supporting `development`, `staging`, and `production` (`default`) using a typed `buildWorkerConfig(cfg) satisfies CloudflareConfig` helper (preserving full TypeScript `Env` literal key inference for `cf workers types`).
   - Added `getEnvironmentResourceNames(env.APP_ENV)` across `src/index.ts` (`/health`, `/`, `queue()`), `src/queue-imports.ts`, `src/queue-events.ts`, `src/sales-report-workflow.ts`, and `src/tools.ts`, so staging events/queues/workflows/health checks never cross-wire with production.
   - Added `--env=<mode>` resolution in `scripts/lib/env.mjs` and per-environment scripts in `package.json` (`build:staging`, `build:production`, `deploy:staging`, `deploy:production`, `db:verify-tenancy:staging`, `db:verify-tenancy:production`, `versions:staging`, `versions:production`, `evals:staging`).

2. **Staging-Gated CI/CD Pipeline (`.github/workflows/step-18-ci.yml`, `scripts/evals.mjs`)**
   - Extended CI to run architecture checks, asset builds, typechecks, all 11 Vitest suites, offline eval parity, retrieval evals, and both Staging and Production `cf build` + `--dry-run` checks on every push/PR.
   - Added `--min-pass-rate=<float>` and `--env=staging|production` to `scripts/evals.mjs` so merges to `main` deploy Staging (`learn-mcp-step-18-staging`), run smoke checks + Step 17 automated Claude API evals (`--min-pass-rate=0.90`), block promotion on pass-rate regression, and require manual approval in GitHub Environment `production` before deploying `learn-mcp-step-18`.

3. **Production Plan, Cross-Client Test Plan & Release/Rollback Docs**
   - [PRODUCTION_PLAN.md](file:///home/muhammadtayyab/FDE_Hackathon/step-18-deploy-and-test/PRODUCTION_PLAN.md): Environment isolation matrix, per-env secret rotation, custom-domain DNS/OAuth cutover plan, and CI/rollback architecture.
   - [CROSS_CLIENT_TEST_PLAN.md](file:///home/muhammadtayyab/FDE_Hackathon/step-18-deploy-and-test/CROSS_CLIENT_TEST_PLAN.md): 14-point verification matrix across `claude.ai`, `Claude Desktop`, and `ChatGPT` Custom MCP mode, including client-difference guidance (`content[].text` vs `structuredContent`, `input_required` vs two-call fallback, Tasks/Events support).
   - [RELEASE_CHECKLIST.md](file:///home/muhammadtayyab/FDE_Hackathon/step-18-deploy-and-test/RELEASE_CHECKLIST.md) & [CHANGELOG.md](file:///home/muhammadtayyab/FDE_Hackathon/step-18-deploy-and-test/CHANGELOG.md): SemVer release process, `cf workers deployments create --strategy percentage` canary split, 15-minute Workers Logs/Traces watchlist, 1-step rollback procedure, and practice rollback log.

## Verification Results

- `npm run check:architecture`: **12/12 `[ARCH OK]`** checks passed.
- `npm run typecheck`: Passed (`build:skills`, `cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm run db:verify-tenancy:staging`: `PASS: Shared DB (neondb)` and `PASS: Enterprise DB (stockroom_enterprise)` on Neon branch `step-18-staging`.
- `npm run db:verify-tenancy:production`: `PASS: Shared DB (neondb)` and `PASS: Enterprise DB (stockroom_enterprise)` on Neon branch `step-18`.
- `npm run build:staging && npx cf deploy --mode staging --prebuilt --dry-run --profile account3`: Passed (`learn-mcp-step-18-staging`, `Total Upload: 7089.98 KiB / gzip: 1754.74 KiB`, all staging bindings verified).
- `npm run build:production && npx cf deploy --mode production --prebuilt --dry-run --profile account3`: Passed (`learn-mcp-step-18`, `Total Upload: 7089.98 KiB / gzip: 1754.74 KiB`, all production bindings verified).
- `npm test`: **11/11** test files passed, **35/35** tests passed (zero skipped):
  - `tests/tenancy/security-hardening.test.ts` (**4/4**)
  - `tests/tenancy/events.test.ts` (**2/2**)
  - `tests/tenancy/workflows.test.ts` (**6/6**)
  - `tests/tenancy/tasks.test.ts` (**5/5**)
  - `tests/tenancy/isolation.test.ts` (**3/3**)
  - `tests/tenancy/queues.test.ts` (**2/2**)
  - `tests/tenancy/pgvector.test.ts` (**3/3**)
  - `tests/tenancy/widgets.test.ts` (**3/3**)
  - `tests/tenancy/observability.test.ts` (**3/3** — including staging-vs-production environment isolation assertions)
  - `tests/tenancy/durable-objects.test.ts` (**2/2**)
  - `tests/tenancy/skills.test.ts` (**2/2**)
- `npm run evals -- --offline`: Passed (`30 prompts (15 manager, 15 staff) mapped cleanly against 30 registered MCP tools and 4 UI widgets`).
- `npm run eval:retrieval -- --mode=test --offline`: **10/10** found in top 3, **2/2** clean abstentions, **3/3** semantic SKU recall, **3/3** hybrid SKU recall.
- **Live Staging & Production smoke checks:** **PASS** on both environments:
  - Staging: `GET /health` HTTP `200` (`{"ok":true,"step":"18","worker":"learn-mcp-step-18-staging","environment":"staging"}`), unauth `POST /mcp` `401`, PRM `200`, AS `200`, JWKS `200`.
  - Production: `GET /health` HTTP `200` (`{"ok":true,"step":"18","worker":"learn-mcp-step-18","environment":"production"}`), unauth `POST /mcp` `401`, PRM `200`, AS `200`, JWKS `200`.
- **Practice rollback & optional live `--live` evals (`ANTHROPIC_API_KEY`):** *[Optional — Staging & Production are live and verified across Claude & ChatGPT; defence video linked below].*

## Client Verification, Screenshots & Tenant Isolation

- **Tenant & Environment isolation:** Verified cross-tenant Forced RLS on both Neon branches (`step-18-staging` and `step-18`), distinct D1/KV/Hyperdrive/Queue/Workflow bindings per environment, and unit/runtime assertions verifying `APP_ENV="staging"` vs `"production"` emit disjoint worker, queue, and workflow identifiers.
- **Claude live verification (`claude.png`–`claude-5.png`):** **8/8 checks PASS** on Production `learn-mcp-step-18` (`list_my_companies` `demo-stockroom`/`admin`/`shared`, `OrdersTable`, `SalesChart` `PKR 684,610.00` / `295` units / `16` active orders across 4 categories, `OrderForm` unsubmitted, `search_sales_policy` cited `discount-policy.md` lines 2 & 4, parental-leave abstention, `get_order` `ORD-NO-SUCH-999` → not found, `get_company_settings`, `list_audit_logs` with zero secrets/PII; leftover injection notes cleanly ignored).
- **ChatGPT live verification (`chatgpt.png`–`chatgpt-5.png`):** **8/8 checks PASS** on Production `learn-mcp-step-18` (matched Claude 100%: `demo-stockroom`/`admin`/`shared`, `OrdersTable`, `SalesChart` `PKR 684,610` / `16` orders / `295` units across 4 categories, `OrderForm` unsubmitted with `CUST-001` preselected, `discount-policy.md` lines 2 & 4, parental-leave abstention below `0.58`, `Order "ORD-NO-SUCH-999" was not found.`, `get_company_settings`, and 5 `list_audit_logs` entries with zero emails/secrets).
- **Milestone 5 Project Defence (up to 5 minutes):** https://drive.google.com/file/d/1RiY0TqVihrN4iNiuWiBx3lktHL00AmFN/view?usp=drive_link *(ensure sharing is set to "Anyone with the link can view").*

## Reflection

- **What I learned:** Typing a config builder function with `: CloudflareConfig` widened away literal binding keys in `defineConfig(({ mode }) => ...)` and caused `cf workers types` to emit an empty `Env` interface; switching to `satisfies CloudflareConfig` preserved compile-time config validation while restoring full typed bindings across every environment mode.
- **What was hard and how I got past it:** Staging queues would have fallen into the wrong consumer in `src/index.ts` had queue routing stayed hardcoded to a single constant string (`learn-mcp-step-18-events`). Centralizing resource naming in `getEnvironmentResourceNames(env.APP_ENV)` and handling suffixed event queues cleanly kept Staging and Production completely independent without duplicating Worker code.
- **What I will learn next on my own:** Live canary traffic splits, practice rollback verification on `learn-mcp-step-18`, live Claude API eval gating against Staging (`--min-pass-rate=0.90`), and cross-client validation before building the Step 19 intent-driven generative UI sales dashboard.
