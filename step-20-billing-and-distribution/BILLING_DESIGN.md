# Stockroom Billing & Usage-Limit Design (`learn-mcp-step-20`)

> Companion to *The AI Agent Factory*, Lessons **17.9** ("How do you charge for a connector?") and **20.15** ("Where does the check of who has paid go?").

## 1. Core Principles

1. **Value and enforcement live on the server.** Neither the model nor any React widget decides whether a company has paid or whether a call is within quota. Every MCP tool call checks the company's live plan in Neon and atomically reserves usage in a company-scoped Durable Object (`CompanyUsage`, named `org:<orgId>`).
2. **Checkout never happens inside the chat or a widget.** The `get_my_plan` widget displays plan status, semantic `<progress>` usage meters, and an external upgrade link (`app.openLink`). Calling `upgrade_plan` creates a Stripe Checkout session server-side (owner/admin only) and returns `input_required` with a **URL-mode elicitation** to Stripe's hosted page (never a card-input form), plus a plain link fallback.
3. **Only Stripe's signed webhook changes a plan.** Redirecting back from Checkout or calling `upgrade_plan` never upgrades a company. `POST /webhooks/stripe` verifies `Stripe-Signature` against the raw body with constant-time HMAC-SHA256 within a 300-second window, resolves the owning `org_id` strictly from our stored `stripe_checkout_sessions` / `company_subscriptions` records (never from Stripe metadata), deduplicates via `stripe_webhook_events`, and rejects out-of-order events older than `last_stripe_event_created`.
4. **Runtime checks for queued and durable work.** Bulk imports (Queues) and sales reports (Workflows) re-check the company's current subscription status right before each batch/step, so a mid-run cancellation halts further work cleanly instead of finishing on a plan the company no longer holds.

---

## 2. Plans Stored in Neon (`public.billing_plans`)

| Plan ID | Price (Test Mode) | Monthly Tool Calls | Monthly Semantic Searches (`bge-m3`) | Monthly Bulk Imports | Monthly Durable Reports | Max Report Span | Company Custom Skills |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `free` | \$0 / mo | 100 | 20 | 1 | 1 | 92 days | No |
| `pro` | \$49 / mo | 2,500 | 500 | 25 | 20 | 366 days | Yes |
| `team` | \$149 / mo | 15,000 | 3,000 | 200 | 150 | 730 days | Yes |

### Cost Coverage & Margin Analysis

| Infrastructure / Payment Cost | Basis | Worst-Case `free` Cost | Worst-Case `pro` Cost | Worst-Case `team` Cost |
| --- | --- | ---: | ---: | ---: |
| Cloudflare Workers, KV, D1, DO, Queues, Workflows | Usage beyond \$5/mo Paid base | < \$0.01 | ~\$0.20 | ~\$0.85 |
| Workers AI (`@cf/baai/bge-m3`) | Bounded by `monthly_semantic_searches` | < \$0.01 | ~\$0.15 | ~\$0.90 |
| Neon Serverless Postgres (shared compute amortized) | 0.25–1 CU + RLS storage | < \$0.03 | ~\$0.50 | ~\$2.50 |
| Stripe fees (2.9% + \$0.30) | Per subscription charge | \$0.00 | \$1.72 | \$4.62 |
| **Estimated total variable cost / company / mo** | — | **< \$0.05** | **~\$2.57** | **~\$8.87** |
| **Gross margin** | — | Capped acquisition cost | **~94.8%** | **~94.0%** |

Dedicated enterprise Neon databases are contracted separately (outside self-serve Checkout) when a client requires physical database isolation.

---

## 3. Metering Architecture (`CompanyUsage` Durable Object)

- **Object naming:** `tenantCompanyObjectName(ctx)` → `org:<orgId>` (distinct from per-user `UserState` at `org:<orgId>:user:<userId>`).
- **Period key:** UTC billing month (`YYYY-MM`).
- **Single-threaded atomicity:** Durable Object SQLite storage guarantees `reserveUsage(period, kind, cost, limit)` runs serially inside one actor per company. Twenty concurrent `tools/call` requests at 19 remaining quota allow exactly 19 and reject 1 with a recoverable upgrade message.
- **Exempt recovery tools:** `get_my_plan`, `upgrade_plan`, and `list_my_companies` bypass hard quota refusal so locked-out admins can always inspect usage and start a Stripe upgrade.
- **Weighted / costly-action confirmation:**
  - `generate_sales_report` / `start_sales_report` covering `> 180` days (or `>= 50%` of remaining report quota) returns a **form-mode elicitation** (`input_required` with HMAC-sealed `requestState` bound to `orgId`, `userId`, tool, args, and 5-minute TTL) stating exact quota units and `%` of monthly limit before proceeding.

---

## 4. Database Tables & Security (`db/migrations/014_billing.sql`)

| Table | Purpose | RLS |
| --- | --- | --- |
| `public.billing_plans` | Read-only catalog of `free`, `pro`, `team` limits & Stripe test price env keys | Shared catalog (`SELECT` only for `stockroom_app`) |
| `public.company_subscriptions` | Active `plan_id`, `status` (`active`, `past_due`, `cancelled`, `trialing`), `stripe_customer_id`, `stripe_subscription_id`, `last_stripe_event_created` | Forced RLS (`USING` + `WITH CHECK` on `app.tenant_id`) |
| `public.stripe_checkout_sessions` | Immutable record of `session_id -> (org_id, plan_id, created_by_user_id, status)` created server-side | Forced RLS (`USING` + `WITH CHECK` on `app.tenant_id`) |
| `public.stripe_webhook_events` | Idempotency ledger of processed `event_id` values per company | Forced RLS (`SELECT`, `INSERT` only) |

To resolve the owning `org_id` from an unauthenticated Stripe webhook without giving `stockroom_app` `BYPASSRLS`, migration `014_billing.sql` defines two narrowly scoped `SECURITY DEFINER` lookup functions (`SET search_path = pg_catalog, public`) that return only `(org_id, plan_id)` for an exact `session_id` or `subscription_id`. All subsequent reads and writes run inside `forTenant(...)` with `set_config('app.tenant_id', $1, true)`.
