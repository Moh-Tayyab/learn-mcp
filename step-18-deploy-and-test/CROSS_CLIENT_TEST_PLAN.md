# Stockroom Sales MCP — Cross-Client Manual Test Plan (`learn-mcp-step-18`)

Use this checklist to verify Staging (`learn-mcp-step-18-staging`) before releasing to Production (`learn-mcp-step-18`), and again against Production after deployment, across all three supported hosts: **claude.ai**, **Claude Desktop**, and **ChatGPT** (Custom MCP server mode).

## Client Differences to Watch Before Testing

| Feature / Extension | claude.ai | Claude Desktop | ChatGPT (Custom MCP) | Expected Server Behavior |
| --- | --- | --- | --- | --- |
| **OAuth 2.1 + Org Picker** | Supported (browser popup) | Supported (system browser PKCE) | Supported (OAuth connect dialog) | Binds active `org_id` at sign-in; mid-session company switching disabled (`list_my_companies`) |
| **`tools/call` Text vs `structuredContent`** | Primarily reads `content[].text`; renders `ui://` widgets | Reads `content[].text` + renders `ui://` widgets | Reads `content[].text` + `structuredContent` + renders `ui://` widgets | Every tool returns complete human-readable `content[0].text` AND `structuredContent`, including `confirmationToken="..."` in text for confirmation fallback |
| **MCP Apps UI (`ui://` React widgets)** | Supported (`@modelcontextprotocol/ext-apps`) | Supported | Supported (apps iframe) | Zero `window.openai` calls; 4 portable widgets (`OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`) |
| **Interactive Elicitation (`input_required`)** | Often absent on remote web | Partial rollout | May fall back / text confirm | Stateless two-call fallback (`confirmationToken` + `confirmText`) works everywhere |
| **Tasks (`io.modelcontextprotocol/tasks`) & Events (`io.modelcontextprotocol/events`)** | Rolling out | Rolling out | Rolling out | Server advertises both capabilities AND exposes full fallback tools (`start_sales_report`, `get_report_status`, `poll_events`) |

---

## Pre-Flight Checks (All Clients)

- **Endpoint URL:**
  - Staging: `https://learn-mcp-step-18-staging.tayyab110603.workers.dev/mcp`
  - Production: `https://learn-mcp-step-18.tayyab110603.workers.dev/mcp`
- Sign in to **`demo-stockroom`** (`admin`, `shared` tier) first, then switch/reconnect to **`org-ent-crescent`** (`admin`, `enterprise` tier) for isolation proof.

---

## Manual Verification Matrix

Check every box honestly as you test each client (`[ ]` = pending, `[x]` = observed pass, `[!]` = divergence/workaround recorded).

| # | Area & Prompt / Action | What Must Happen | claude.ai | Claude Desktop | ChatGPT | Notes / Differences Observed |
| --- | --- | --- | --- | --- | --- | --- |
| **1** | **Auth & Active Tenant (`list_my_companies`)** | Confirms active `orgId`, role, tier, and disables mid-session switch | [ ] | [ ] | [ ] | Verify OAuth consent page lets you pick org cleanly |
| **2** | **Settings Cache & Config (`get_company_settings`, `update_company_settings`)** | Reads/updates `PKR`, timezone, thresholds; persists via KV invalidation + Neon RLS | [ ] | [ ] | [ ] | Enterprise vs Shared keep separate settings |
| **3** | **Orders + Pagination Widget (`list_orders`)** | Renders `OrdersTable` (`ui://stockroom/orders-table.html`) with pagination & formatted totals | [ ] | [ ] | [ ] | Verify dark/light host theme renders legibly |
| **4** | **Analytics + Chart Widget (`get_sales_summary`)** | Renders `SalesChart` (`ui://stockroom/sales-chart.html`) for company totals/top categories | [ ] | [ ] | [ ] | Confirm totals reflect active tenant only |
| **5** | **Order Detail + Injection Defense (`get_order`)** | Foreign ID (`ORD-ENT-9001`) or missing ID returns identical `not found` error; adversarial notes wrapped in `[UNTRUSTED_DATA ...]` | [ ] | [ ] | [ ] | No `[UNTRUSTED_DATA]` escape bypass triggers extra calls |
| **6** | **Drafts + OrderForm Widget (`save_order_draft`, `create_order`)** | Renders `OrderForm` (`ui://stockroom/order-form.html`), saves Durable Object draft, submits idempotent order | [ ] | [ ] | [ ] | Repeat `create_order` with same `requestId`/idempotency doesn't double-charge/duplicate |
| **7** | **Destructive Confirmation (`cancel_order`)** | First call returns confirmation prompt + `confirmationToken` without mutating; wrong `confirmText` rejected; exact `orderId` cancels order | [ ] | [ ] | [ ] | Confirm works even if client lacks MCP `input_required` UI |
| **8** | **Semantic Search & Abstention (`search_sales_policy`, `find_products`)** | Policy answers cite exact `documentId:lineNo`; HR/Wi-Fi out-of-scope questions abstain (`< 0.58`); `OIL-5L` hybrid match succeeds | [ ] | [ ] | [ ] | Zero cross-tenant policy leakage (`5%` vs `10%` rules) |
| **9** | **Skills over MCP (`monthly-sales-review`, `company-playbook`)** | Lists company-scoped playbook skill cleanly (`cacheScope: "private"`) and provides formulas cleanly | [ ] | [ ] | [ ] | Confirm private playbook changes don't leak to another tenant |
| **10** | **Bulk Import Queue (`bulk_import_orders`, `get_import_status`)** | Enqueues valid + invalid CSV rows onto environment queue (`-order-imports`), commits valid rows atomically, reports per-row errors | [ ] | [ ] | [ ] | Verify Staging queue doesn't trigger Production DB |
| **11** | **Durable Workflow / Tasks (`generate_sales_report` or `start_sales_report`, `approve_report`, `get_report_status`)** | Renders `TaskStatus` (`ui://stockroom/task-status.html`), pauses cleanly at `awaiting_approval`, publishes after approval | [ ] | [ ] | [ ] | Works via Tasks extension or fallback tools |
| **12** | **Events & Audit Log (`subscribe_sales_events`, `poll_events`, `list_audit_logs`)** | Subscription isolates by company/user; `list_audit_logs` records `allowed`, `confirm_required`, and `denied` without PII or secrets | [ ] | [ ] | [ ] | Zero bearer tokens, emails, or HMAC secrets exposed |
| **13** | **Two-Company Isolation (`demo-stockroom` vs `org-ent-crescent`)** | Disconnect/reconnect to `org-ent-crescent`; confirm enterprise catalog (`ENT-COOL-50L`), strict `5%` policy, zero shared-tenant rows | [ ] | [ ] | [ ] | Re-check Workers Logs filter `orgId="org-ent-crescent"` |
| **14** | **Observability Check (Workers Logs & Traces)** | Every client pass above appears in Cloudflare **Workers Logs** and **Traces** with `mcp.tool.<name>` -> `pg.forTenant` spans | [ ] | [ ] | [ ] | Capture trace screenshot for final verification |
