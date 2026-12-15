https://learn-mcp-step-15.billionairehack35.workers.dev/mcp

# Step 15: Events (`learn-mcp-step-15`)

## Deployment & Dedicated Resources

- **MCP endpoint:** `https://learn-mcp-step-15.billionairehack35.workers.dev/mcp`
- **Health endpoint:** `https://learn-mcp-step-15.billionairehack35.workers.dev/health` (`{"ok":true,"step":"15","worker":"learn-mcp-step-15"}`)
- **OAuth Protected Resource Metadata:** `https://learn-mcp-step-15.billionairehack35.workers.dev/.well-known/oauth-protected-resource/mcp`
- **OAuth Authorization Server Metadata:** `https://learn-mcp-step-15.billionairehack35.workers.dev/.well-known/oauth-authorization-server/api/auth`
- **Deployed Worker version:** `6d6edefe-68cb-4831-a23e-3c9c6061b002` (`learn-mcp-step-15`, `compatibilityDate: "2026-12-13"`, zero `nodejs_compat`, `Worker Startup Time: 29 ms`, `Total Upload: 7025.28 KiB / gzip: 1738.87 KiB`)
- **Cloudflare account (`cf auth activate account2`):** `a2b90693ef1f70f05b278f7c7a3b5073` (`billionairehack35.workers.dev`) — Steps 01–14 remain live and untouched.
- **Neon branch (Project 2 `dry-art-25013446`):** `step-15` (`br-winter-queen-ben44pjf`, host `ep-broad-darkness-be27pn55.c-9.us-east-2.aws.neon.tech`), branched from `step-14` (`br-wispy-hat-belh7xte`) with `db/migrations/001..012` applied to both `neondb` and `stockroom_enterprise` under Forced RLS and `stockroom_app` (`NOINHERIT`, `NOBYPASSRLS`).
- **D1 auth DB (`learn-mcp-step-15-auth`):** `05973b87-825f-4ee0-b6a9-414d0925235b` (migrated with `0001_better_auth.sql` + `0002_tenants_registry.sql`, seeded from Step 14 D1).
- **Workers KV (`TENANT_KV`):** `9eb0f4c83cd74274aff85ffe690a93fa` (`TENANT_KV_STEP_15`).
- **Hyperdrive Shared (`HYPERDRIVE`):** `fa9be39525a3449a8c936bc9a04b061c` (`learn-mcp-step-15-shared`, `stockroom_app` on `neondb`, `caching.disabled = true`).
- **Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`):** `81292217cf6640c1b74282b6f6c82ed7` (`learn-mcp-step-15-enterprise`, `stockroom_app` on `stockroom_enterprise`, `caching.disabled = true`).
- **Cloudflare Queues:**
  - `c8fb63c459b941369738c34eb0aefec` (`learn-mcp-step-15-order-imports`) + DLQ `3e1a6d0239f7434a8be18913caac2741` (`learn-mcp-step-15-order-imports-dlq`).
  - `abc4ddb792474e43a3ad4df0404a244c` (`learn-mcp-step-15-events`) + DLQ `450a551adc8149fc82b065e844ca3c10` (`learn-mcp-step-15-events-dlq`).
- **Cloudflare Workflow (`SALES_REPORT_WORKFLOW`):** `learn-mcp-step-15-sales-report` (`GenerateSalesReportWorkflow`).

## What Was Built

1. **Event Schema, Migration & Non-PII Payloads (`db/migrations/012_events.sql`, `src/event-constants.ts`, `src/event-queries.ts`, `src/sales-queries.ts`)**
   - Extended `public.company_settings` with `monthly_sales_threshold` (defaults: `100000` shared / `1000` enterprise; editable by admins via `update_company_settings` and exposed on `get_company_settings`).
   - Created Forced-RLS `public.company_events` (atomic `PRIMARY KEY (org_id, event_id)` and monotonic `seq_no` cursors, `INSERT`/`SELECT`-only grants for `stockroom_app`) and `public.event_subscriptions_index` (routing index storing zero signing secrets).
   - Defined two domain events under SEP-3415:
     - **`order.created`**: carries `{ orderId, customerId, customerName, orderDate, status, totalAmount, currency, lineCount, suggestedAction }` (omits customer email, street address, phone, and user email) with optional subscription filters `{ minTotal?, customerId? }`.
     - **`sales.threshold_reached`**: emitted at most once per calendar month per configured company threshold when non-cancelled monthly sales cross `monthlySalesThreshold`, carrying `{ month, totalRevenue, threshold, currency, orderCount, triggerOrderId, suggestedTool: "generate_sales_report", suggestedWidget: "ui://stockroom/sales-chart.html", suggestedAction }` with optional filter `{ month? }`.

2. **Standard SEP-3415 `io.modelcontextprotocol/events` Extension (`src/events.ts`, `src/index.ts`, `src/mcp-handler.ts`)**
   - Advertises `capabilities.extensions["io.modelcontextprotocol/events"]: { listChanged: false }`.
   - Enforces optional `Mcp-Name` header agreement with `params.name` (`-32020` mismatch) and registers `events/list`, `events/poll` (`cursor: null` start-from-now, incremental cursor replay, `arguments` filter, `maxEvents` `hasMore` pagination, `maxAgeMs` `truncated` signaling), `events/subscribe`, `events/unsubscribe`, and Streamable HTTP SSE push delivery (`events/stream` emitting `notifications/events/active`, `notifications/events/event`, `notifications/events/heartbeat`, and final `resultType: "complete"`).
   - Webhook subscriptions derive deterministic `id` (`sub_<hash>`) over `(orgId, userId, url, name, canonicalArgs)`, require `https://` URLs with SSRF blocks (`localhost`, loopback, RFC1918, `169.254.0.0/16`, `100.64.0.0/10`, `fc00::/7`, `fe80::/10`, `.local`, `.internal`), validate `whsec_` base64 secrets (24–64 decoded bytes), verify endpoints with a constant-time `{"type":"verification","challenge":"..."}` handshake (`redirect: "error"`), dual-sign during secret rotation grace windows (`10 minutes`), and scope unsubscriptions to `(orgId, userId)`.

3. **Async Queue Fan-Out & Durable Object Delivery State (`src/queue-events.ts`, `src/user-state.ts`, `src/tools.ts`)**
   - Both `create_order` and `submit_draft` publish committed order/threshold candidates asynchronously to `ORDER_EVENTS_QUEUE` (`learn-mcp-step-15-events`) without blocking tool responses on slow webhooks.
   - `handleDomainEventQueue` re-checks live membership in `AUTH_DB` via `resolveLiveTenantContext` for both emitter and every active company subscriber right before delivery; removed members receive one signed `{"type":"terminated","error":{"code":-32024,...}}` control envelope and have their subscription deactivated instead of receiving business data.
   - `UserState` Durable Object (`org:<orgId>:user:<userId>`) stores signing secrets (never stored in Postgres or returned by tools), `delivered_events` deduplication per `(sub_id, event_id)` (preserving `webhook-id` across `503` retries while suppressing duplicate Queue deliveries), and `threshold_notifications` monthly tracking.
   - Added read-only fallback tool `list_recent_events` for clients without native `io.modelcontextprotocol/events` support, guiding models from `sales.threshold_reached` toward `generate_sales_report` (MCP Task) and `ui://stockroom/sales-chart.html`.

## Client Support Status ([MCP Extension Support Matrix](https://modelcontextprotocol.io/extensions/client-matrix))

- **`io.modelcontextprotocol/events` client support is partial and rolling out across MCP hosts:** per the official extension matrix, Claude apps do not yet declare `io.modelcontextprotocol/events` support (so Claude uses the `list_recent_events` fallback tool alongside `generate_sales_report` and `ui://stockroom/sales-chart.html`), while ChatGPT lists partial Webhook support and clients such as OpenCode, Docker Agent, fast-agent, Hermes, OpenClaw, and Eve list Push/Poll/Webhook modes. Both native `events/*` protocol modes and `list_recent_events` fallback work on `/mcp`.

## Verification Results

- `npm run typecheck`: Passed (`cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm test`: **9/9** test files passed, **28/28** tests passed after the final `src/` edit (`tests/tenancy/events.test.ts` plus `workflows.test.ts`, `tasks.test.ts`, `queues.test.ts`, `durable-objects.test.ts`, `isolation.test.ts`, `pgvector.test.ts`, `widgets.test.ts`, `skills.test.ts`).
  - `tests/tenancy/events.test.ts` (**2/2** tests): verified unauthenticated `401` guard, `server/discover` `io.modelcontextprotocol/events`, `events/list`, `Mcp-Name` `-32020`, SSRF / HTTP / invalid `whsec_` `-32602` rejections, failed verification challenge `-32027`, signed verification challenge + dual-secret rotation HMAC verification, async Queue emission from both `create_order` & `submit_draft` without customer PII, `503` retry preserving `webhook-id`, duplicate Queue batch replay & duplicate monthly threshold suppression, `events/poll` (`cursor: null`, filters, `hasMore`, `truncated`), `events/stream` SSE frames + heartbeat, `list_recent_events` omitting secrets, revoked member `-32024` `terminated` delivery, `events/unsubscribe`, and cross-company isolation.
- `npm run eval:retrieval -- --mode=test --offline`: **10/10** policy hits, **2/2** clean abstentions, **3/3** SKU recall (semantic and hybrid).
- `npm run db:verify-tenancy`: `PASS: Shared DB (neondb)` and `PASS: Enterprise DB (stockroom_enterprise)` across all **16** Forced RLS tables (`company_events` and `event_subscriptions_index` added, empty tenant fail-closed, cross-tenant `42501` blocked).
- `npm run build` + `npx --no-install cf deploy --prebuilt --dry-run` + `cf deploy`: Built cleanly (`7025.28 KiB` upload / `1738.87 KiB` gzip, `Worker Startup Time: 29 ms`) and deployed Version `6d6edefe-68cb-4831-a23e-3c9c6061b002`.
- **Live HTTPS Edge E2E (`https://learn-mcp-step-15.billionairehack35.workers.dev`):**
  - Verified `/health`, `/`, `401` on unauthenticated `/mcp`, `server/discover`, `events/list`, `Mcp-Name` `-32020`, and SSRF `-32602`.
  - Lowered `demo-stockroom` `monthlySalesThreshold` temporarily to `1000`, queued synthetic order `ORD-FDA4FC` -> verified live Cloudflare Queue `learn-mcp-step-15-events` committed both `order.created` and `sales.threshold_reached` into Neon Postgres (polled via `events/poll` cursor `10` and `list_recent_events`, zero PII); created a second order -> verified `order.created` emitted cleanly with **0 duplicate** `sales.threshold_reached`; verified live `events/stream` SSE push frames and cross-company isolation against `org-ent-crescent`.
  - Restored `demo-stockroom` `monthlySalesThreshold = 100000` and deleted temporary Neon orders/events, KV cache entry (`org:demo-stockroom:settings` confirmed not present), and temporary D1 test users.

## Client Verification, Screenshots & Tenant Isolation

- **Tenant isolation:** Cross-tenant `tests/tenancy/events.test.ts` (including `events/poll`, `events/stream`, `events/subscribe`, `events/unsubscribe`, `list_recent_events`, and member-removal `-32024` termination), `db:verify-tenancy` (16 Forced RLS tables), and live HTTPS `demo-stockroom` vs `org-ent-crescent` isolation all passed cleanly.
- `claude.png` (+ `claude-order-summary.png`, `claude-report.png`): Verified live in Claude under `demo-stockroom` (`admin`, `shared`). Temporarily lowered `monthlySalesThreshold` from `100,000` to `6,400`, created order `ORD-5B0438` (`CUST-001` Karachi Foods, `OIL-5L` × 2 = `PKR 5,100`), observed queued domain events `order.created` (`seq 14`, `evt-ord-ORD-5B0438`) and `sales.threshold_reached` (`seq 15`, `evt-thr-2026-12-640000`) via `list_recent_events` fallback (no native `io.modelcontextprotocol/events` delivery in Claude chat), followed the threshold prompt with `get_sales_summary` (`PKR 8,500`) and `generate_sales_report` (`RPT-C70E89CC` `published` in `TaskStatus` widget), and restored `monthlySalesThreshold = 100000`.
- `chatgpt.png` (+ `chatgpt-summary.png`, `chatgpt-order.png`, `chatgpt-sales-breakdown.png`, `chatgpt-report.png`): Verified live in ChatGPT custom MCP mode under `demo-stockroom` (`admin`, `shared`). Temporarily raised `monthlySalesThreshold` to `11,500` (`8,500 + 3,000`), created order `ORD-4DB7E6` (`CUST-001`, `OIL-5L` × 2 = `PKR 5,100`), observed queued domain events `order.created` (`evt-ord-ORD-4DB7E6`, cursor `16`, verified zero customer email/address PII) and `sales.threshold_reached` (`evt-thr-2026-12-1150000`, cursor `17`) via `list_recent_events` fallback, rendered `Order Created`, `Sales Breakdown` (`get_sales_summary`, `PKR 691,410.00`), and `Stockroom Task Status` (`generate_sales_report` `RPT-RDCDF6CE` `Completed 100%`, December `PKR 13,600.00`), and restored `monthlySalesThreshold = 100000`.
- **Milestone defence video (Step 15 — Milestone 4):** https://drive.google.com/file/d/1VIekwvhFn9HmMgXOAcolAGvRPPQAMkmv/view?usp=sharing

### Suggested Manual Client Prompts

**For Claude / ChatGPT:**
> Connect to `learn-mcp-step-15` (`Demo Stockroom`). Call `get_company_settings` to see `monthlySalesThreshold`, then call `list_recent_events` to check recent `order.created` and `sales.threshold_reached` events. Next create a small order (or set a temporary threshold in `update_company_settings` and create an order that crosses it), wait ~3 seconds, call `list_recent_events` again to observe the new events and suggested follow-up, and follow `sales.threshold_reached` by running `generate_sales_report` (or `get_sales_summary`) for that month.

## Reflection

- **What I learned:** Splitting domain event persistence (`company_events` under Forced RLS with idempotent `PRIMARY KEY (org_id, event_id)` and monotonic `seq_no` cursors) from per-subscriber secret storage and delivery deduplication (`UserState` Durable Object) cleanly supports all three SEP-3415 modes (`poll`, `push` SSE, and Standard Webhooks `webhook`) over async Cloudflare Queues without blocking tool calls.
- **What was hard and how I got past it:** Adding SEP-3415 handlers and Zod schemas pushed eager Worker script initialization over Cloudflare's `[10021]` startup CPU limit during deploy, and `UserState` DO's `claimWebhookDelivery` initially reused a `retry_pending` timestamp guard that skipped fast Queue retries; moving Better Auth, MCP handler setup, widget strings, and Queue consumers behind cached dynamic imports dropped Worker startup time to `29 ms`, and scoping the deduplication window strictly to `sending` fixed retries while still blocking concurrent or completed duplicates.
- **What I will learn next on my own:** Hardening the full MCP server against abuse — sealed `requestState` HMAC confirmations via elicitation, prompt injection boundaries, audit logs, and least-privilege review — in **Step 16: Security Hardening** (`step-16-security-hardening`).
