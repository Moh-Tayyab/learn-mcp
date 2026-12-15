https://learn-mcp-step-14.billionairehack35.workers.dev/mcp

# Step 14: Long-Running Work with MCP Tasks (`learn-mcp-step-14`)

## Deployment & Dedicated Resources

- **MCP endpoint:** `https://learn-mcp-step-14.billionairehack35.workers.dev/mcp`
- **Health endpoint:** `https://learn-mcp-step-14.billionairehack35.workers.dev/health` (`{"ok":true,"step":"14","worker":"learn-mcp-step-14"}`)
- **OAuth Protected Resource Metadata:** `https://learn-mcp-step-14.billionairehack35.workers.dev/.well-known/oauth-protected-resource/mcp`
- **OAuth Authorization Server Metadata:** `https://learn-mcp-step-14.billionairehack35.workers.dev/.well-known/oauth-authorization-server/api/auth`
- **Deployed Worker version:** `f4086580-8765-4755-a90d-0910961164ae` (`learn-mcp-step-14`, `compatibilityDate: "2026-12-13"`, zero `nodejs_compat`, `Startup Time: 188 ms`)
- **Cloudflare account (`cf auth activate account2`):** `a2b90693ef1f70f05b278f7c7a3b5073` (`billionairehack35.workers.dev`) — Steps 01–13 remain live and untouched.
- **Neon branch (Project 2 `dry-art-25013446`):** `step-14` (`br-wispy-hat-belh7xte`, host `ep-dark-shadow-berdzo7k.c-9.us-east-2.aws.neon.tech`), branched from `step-13` with `db/migrations/001..011` applied under Forced RLS and `stockroom_app` (`NOINHERIT`, `NOBYPASSRLS`).
- **D1 auth DB (`learn-mcp-step-14-auth`):** `8a6e3d86-9abe-44e9-aed4-eb0e9c20fcd4` (migrated with `0001_better_auth.sql` + `0002_tenants_registry.sql`, seeded from Step 13 D1).
- **Workers KV (`TENANT_KV`):** `9548087f1fa84765a17d459eb393032b` (`TENANT_KV_STEP_14`).
- **Hyperdrive Shared (`HYPERDRIVE`):** `286e548f4e704a13a6cc6d37380f6a6c` (`learn-mcp-step-14-shared`, `stockroom_app` on `neondb`, `caching.disabled = true`).
- **Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`):** `3e231162c75f4218826cbcd1d066251f` (`learn-mcp-step-14-enterprise`, `stockroom_app` on `stockroom_enterprise`, `caching.disabled = true`).
- **Cloudflare Queues:** `37544a86a55f42babeccfc8e91272ccd` (`learn-mcp-step-14-order-imports`) + DLQ `f8fdfa1ba79943d0abeb66bcb673f853` (`learn-mcp-step-14-order-imports-dlq`).
- **Cloudflare Workflow (`SALES_REPORT_WORKFLOW`):** `9428085d-4f3a-47a8-aac6-209ba947cf9a` (`learn-mcp-step-14-sales-report`, `GenerateSalesReportWorkflow` exported inside the same Worker, `defaultRetention: { successRetention: "2 days", errorRetention: "2 days" }`).

## What Was Built

1. **Task Lifecycle Persistence (`db/migrations/011_task_lifecycle.sql`, `src/report-queries.ts`)**
   - Extended `public.sales_reports` (under existing Forced RLS policies) with `awaiting_confirmation` and `cancelled` statuses plus `status_message`, `estimated_orders`, `estimated_pages`, `total_pages`, `require_manager_approval`, `input_request_key`, `input_request_json`, `input_response_json`, `ttl_ms`, and `cancelled_at`.
   - Added `estimateSalesReportScopeInTx`, `setReportAwaitingConfirmationInTx`, `recordLargeScopeConfirmationInTx`, and `markSalesReportCancelledInTx`.

2. **Standard MCP Tasks Extension (`src/tasks.ts`, `@modelcontextprotocol/ext-tasks@0.2.3`)**
   - Advertises `capabilities.extensions["io.modelcontextprotocol/tasks"]: {}` on `2026-07-28` discovery without deprecated 2025 fields (`capabilities.tasks` or `execution.taskSupport`).
   - Registers 3-arg custom-schema JSON-RPC handlers for `tasks/get`, `tasks/update`, and `tasks/cancel`:
     - **`tasks/get`**: Company-scoped lookup via `getSalesReportForCaller`, returning `DetailedTaskV2` (`working`, `input_required` with `elicitation/create` `inputRequests`, `completed` with finished summary `CallToolResult`, `failed`, or `cancelled`) plus `_meta["stockroom/progress"]`. Refuses nonexistent and cross-company task IDs identically with JSON-RPC `-32602` (`Task "<id>" was not found for your company.`).
     - **`tasks/update`**: Validates the 2026 lifted `ctx.mcpReq.inputResponses` (or direct `params.inputResponses`), enforces **same company AND same starter user (`startedByUserId === tenant.userId`)**, and sends `{ type: "large-scope-confirm" }` to `GenerateSalesReportWorkflow`.
     - **`tasks/cancel`**: Company-scoped cancellation that terminates the live Cloudflare Workflow instance (`instance.terminate()`) and records `status = 'cancelled'`.

3. **Workflow `input_required` & Runtime Membership Check (`src/sales-report-workflow.ts`)**
   - Added `estimate-report-scope` before scanning. When `generate_sales_report` spans more than **366 days** (up to `1095` days / 3 years), the Workflow persists an `elicitation/create` prompt (`input_required`), states the estimated order and page count, and pauses inside `step.waitForEvent("wait-for-large-scope-confirm", { type: "large-scope-confirm", timeout: "24 hours" })`.
   - Right after waking from confirmation (before scanning any order), `verify-starter-and-large-scope-confirm` re-checks `resolveLiveTenantContext(this.env.AUTH_DB, envelope.orgId, envelope.userId)`. If the starter was removed from the company while waiting, or declined/cancelled the prompt, the Workflow transitions `public.sales_reports` to `cancelled` cleanly and exits without scanning.

4. **Tools, Fallbacks & `TaskStatus` Widget (`src/tools.ts`, `src/resources.ts`, `widgets/src/TaskStatusApp.tsx`)**
   - **`generate_sales_report`** (`_meta.ui.resourceUri = ui://stockroom/task-status.html`): Returns `CreateTaskResultV2` (`resultType: "task"`) when the caller declares `io.modelcontextprotocol/tasks`, and falls back cleanly to a normal `CallToolResult` (`tasksSupported: false`, `reportId`) for clients without Tasks support.
   - **Fallbacks**: Kept Step 13's `start_sales_report`, `get_report_status` (wired to `ui://stockroom/task-status.html`), and `approve_report`, and added `confirm_large_report` + `cancel_report` backed by the same `submitLargeScopeConfirmation` / `cancelSalesReportTask` helpers.
   - **`TaskStatus` widget (`ui://stockroom/task-status.html`, `469.1 KiB` single-file React bundle)**: Uses native semantic `<progress>` (indeterminate vs. determinate page progress), polite `role="status"` announcements, auto-polling via `app.callServerTool("get_report_status", ...)`, interactive Confirm/Decline, Approve/Reject, and Cancel buttons, and accessible monthly/product breakdown tables.

## Client Support Status ([MCP Extension Support Matrix](https://modelcontextprotocol.io/extensions/client-matrix))

- **`io.modelcontextprotocol/tasks` support across hosts (per the official MCP Extension Support Matrix):**
  - **Claude (web):** Listed as supporting `io.modelcontextprotocol/ui` (MCP Apps), `io.modelcontextprotocol/skills`, and `io.modelcontextprotocol/tasks` (`tasks/get`, `tasks/update`, `tasks/cancel`).
  - **Claude Desktop:** Lists MCP Apps (`io.modelcontextprotocol/ui`), while `io.modelcontextprotocol/tasks` is not yet listed.
  - **ChatGPT:** Lists MCP Apps, Skills (`Partial`), and Events (`Webhook`), while `io.modelcontextprotocol/tasks` is not yet listed; ChatGPT therefore exercises the fallback `CallToolResult` path cleanly on `generate_sales_report` alongside the rendered `TaskStatus` widget (`ui://stockroom/task-status.html`), `get_report_status`, `confirm_large_report`, and `cancel_report`.

## Verification Results

All checks below ran after the final edit to Step 14 source, configuration, migration, widget, and test files:

- `npm run typecheck`: Passed (`cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm test`: **8/8** test files passed, **26/26** tests passed (`tests/tenancy/tasks.test.ts` plus `workflows.test.ts`, `queues.test.ts`, `durable-objects.test.ts`, `isolation.test.ts`, `pgvector.test.ts`, `widgets.test.ts`, `skills.test.ts`).
  - `tests/tenancy/tasks.test.ts` (**5/5** tests via `introspectWorkflow(env.SALES_REPORT_WORKFLOW)`):
    1. `server/discover` advertises `io.modelcontextprotocol/tasks: {}` without deprecated 2025 fields; `generate_sales_report` returns `CreateTaskResultV2` (`isToolCallTaskResultV2`) for Tasks clients and polls `tasks/get` to `completed` (`2` orders, `2` pages, `17,000 PKR`), while non-Tasks clients receive `CallToolResult` fallback (`tasksSupported: false`).
    2. >1-year report (`2025-01-01..2026-12-13`) pauses in `input_required` with `elicitation/create` prompt (`~3 non-cancelled order(s)`), refuses same-company non-starter `-32602` on `tasks/update`, and completes after starter `tasks/update` accept (`3` orders, `27,200 PKR`).
    3. Starter removed from `AUTH_DB` `"member"` while waiting in `input_required` -> Workflow wakes, re-checks `resolveLiveTenantContext`, cancels cleanly (`status: "cancelled"`, `0` orders scanned, reason cites non-membership).
    4. Cross-company `tasks/get`, `tasks/update`, and `tasks/cancel` all return identical `-32602` not-found errors (`Task "<id>" was not found for your company.`); same-company `tasks/cancel` terminates the Workflow (`waitForStatus("terminated")`) and refuses a second cancel on terminal status.
    5. `tasks/update` `decline` cancels without scanning, and fallback tools `confirm_large_report` + `cancel_report` complete/terminate Workflows end-to-end.
- `npm run eval:retrieval -- --mode=test --offline`: **10/10** policy hits, **2/2** clean abstentions, **3/3** SKU recall (semantic and hybrid).
- `npm run db:verify-tenancy`: `PASS: Shared DB (neondb)` and `PASS: Enterprise DB (stockroom_enterprise)` across all **14** Forced RLS tables.
- `npm run build` + `npx --no-install cf deploy --prebuilt --dry-run` + `cf deploy`: Built cleanly (`6941.92 KiB` upload / `1714.50 KiB` gzip) and deployed Version `f4086580-8765-4755-a90d-0910961164ae`.
- **Live HTTPS Edge E2E (`https://learn-mcp-step-14.billionairehack35.workers.dev`):**
  - Verified `/health`, `/`, `401` on unauthenticated `/mcp`, `server/discover`, and `ui://stockroom/task-status.html` (`480,343` bytes).
  - **Flow A (1-year Tasks):** `RPT-EDABDF7A` returned `resultType: "task"`, polled via `tasks/get` to `completed` (`14` orders, `626,810 PKR`, `3` pages).
  - **Flow B (>1-year `input_required`):** `RPT-8029F339` (`1077` days) entered `input_required`, resumed via `tasks/update` (`Mcp-Name: RPT-8029F339`), and completed (`15` orders, `681,210 PKR`).
  - **Flow C (Cross-tenant + Cancel):** `RPT-CA0D1239` refused Enterprise tenant (`org-ent-crescent`) with identical `-32602` on `tasks/get` & `tasks/cancel`; `demo-stockroom` `tasks/cancel` terminated the live Workflow (`cf workflows list`: `3 complete`, `1 terminated`, `0 errored`).
  - **Flow D (Non-Tasks fallback):** `RPT-6EBDBAA9` returned `tasksSupported: false` and completed (`published`, `14` orders) via `get_report_status`.
  - Deleted all `4` temporary Neon test reports and `2` temporary D1 test users after verification.

## Client Verification & Screenshots

- `claude.png` (plus `claude-input-required.png` and `claude-completed.png`): Verified live in Claude against `https://learn-mcp-step-14.billionairehack35.workers.dev/mcp` under `demo-stockroom` (`admin`, `shared`). Completed 1-year report `RPT-871B9528` (`3` pages, `14` orders), observed >1-year `RPT-51D9BCDE` (`2024-01-01..2026-12-14`, `1,078` days) pause in `Input Required` inside the `Stockroom Task Status` widget (`claude-input-required.png`), confirmed interactively inside the widget (`Confirm & scan orders` -> `15` orders, `294` units, `PKR 681,210.00`, monthly & top-product tables in `claude-completed.png`), and cancelled `RPT-6D7A3D60` while awaiting confirmation (`status: cancelled`, `Workflow step: cancelled · CF Workflow: terminated`, `0` pages scanned in `claude.png`).
- `chatgpt.png` (plus `chatgpt-details.png` and `chatgpt-summary.png`): Verified live in ChatGPT developer mode against `https://learn-mcp-step-14.billionairehack35.workers.dev/mcp` under `demo-stockroom` (`admin`, `shared`). Rendered the `Stockroom Task Status` widget inline (`ui://stockroom/task-status.html`), started `RPT-3BBCA653` (`2024-01-01..2026-12-14`, `pageSize: 5`), observed `awaiting_confirmation` (`Estimated orders: 15`, `Estimated pages: 3`), confirmed (`confirmed: true`) and completed (`15` orders, `294` units, `PKR 681,210`, top product `OIL-5L`, top customer `Karachi Foods`), and started + cancelled `RPT-8F6080C3` (`status: cancelled`, `Workflow status: terminated`).

### Suggested Manual Client Prompts

**For Claude (supports Tasks + MCP Apps widget):**
> Connect to `learn-mcp-step-14` (`Demo Stockroom`). First run `generate_sales_report` for `2026-01-01` to `2026-12-13` and watch the task complete. Then run `generate_sales_report` for `2024-01-01` to `2026-12-13` (>1 year), review the `input_required` estimate, and confirm it so it completes. Finally start another 2024–2026 report and cancel it cleanly while paused.

**For ChatGPT (uses fallback tools + `TaskStatus` widget if Tasks isn't declared yet):**
> Connect to `learn-mcp-step-14`. Call `generate_sales_report` for `2024-01-01` to `2026-12-13`, open the `TaskStatus` widget via `get_report_status` to see the >1-year confirmation banner, click Confirm & scan orders (or call `confirm_large_report`), and watch the final monthly and top-product breakdown render.

## Reflection

- **What I learned:** Layering the MCP Tasks extension (`tasks/get`, `tasks/update`, `tasks/cancel`) on top of Cloudflare Workflows cleanly separates protocol-level async handles and `input_required` elicitation from durable step execution, while keeping fallback tools keeps older/non-Tasks clients first-class.
- **What was hard and how I got past it:** Under `@modelcontextprotocol/server@2.4.0`'s 2026-07-28 wire codec, task requests require the `Mcp-Name` header to match `params.taskId`, and retry-channel `inputResponses` on `tasks/update` are lifted from `params` into `ctx.mcpReq.inputResponses`; reading both `ctx.mcpReq.inputResponses` and optional `params.inputResponses` resolved the validation mismatch and passed all Worker and live HTTPS checks.
- **What I will learn next on my own:** Delivering server-initiated events and streaming task/workflow milestones cleanly in **Step 15: Events** (`step-15-events`).
