# Stockroom Directory Submission & Distribution Plan (`learn-mcp-step-20`)

This document prepares **Stockroom Sales & Billing MCP** (`learn-mcp-step-20`) for submission to both the **Claude Connectors Directory** (`claude.ai/directory/manage`) and the **OpenAI Plugin Directory** (ChatGPT Plugins). It is grounded in:

- `.claude/skills/build-mcp-app/references/directory-checklist.md`
- [Claude: Submitting to the Connectors Directory](https://claude.com/docs/connectors/building/submission) & [Review Criteria](https://claude.com/docs/connectors/building/review-criteria)
- [OpenAI: Upload and Submit Your Plugin](https://developers.openai.com/plugins/deploy/submission)
- *The AI Agent Factory* Lesson 20.16 & Field Guide F2

> **Status:** Draft preparation only (per bootcamp rubric, you do not need to submit publicly during Step 20). Items still required before a real public submission are explicitly listed in Section 6.

---

## 1. Public Listing vs. Custom Connector Decision

| Scenario | Recommended Mode | Why |
| --- | --- | --- |
| Multi-tenant SaaS sold to SMB distributors & retailers (`free` / `pro` / `team`) | **Public Directory Listing** (Claude Connectors Directory + ChatGPT Plugin Directory) | Self-serve discovery, verified developer trust badge, standard OAuth + CIMD onboarding |
| Single enterprise client with dedicated Neon DB, private SSO (SAML/OIDC), or custom SLA | **Custom MCP Connector URL** | Avoids exposing client-specific workflows publicly; private URL + SSO org scoping via Better Auth `@better-auth/sso` |

---

## 2. Claude Connectors Directory Pre-Flight Checklist

| Area | Requirement | Step 20 Status | Evidence / Notes |
| --- | --- | --- | --- |
| **Transport** | Public HTTPS Streamable HTTP at `/mcp` | Pending live deploy | Worker routes `POST/GET/OPTIONS /mcp` via `createMcpHandler` (no deprecated HTTP+SSE) |
| **Auth** | Standard OAuth 2.1 + PKCE with DCR or CIMD (no static bearer tokens) | Ready | Better Auth + `@better-auth/oauth-provider` + `@better-auth/mcp` + `@better-auth/cimd`; publishes RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp` & `/.well-known/oauth-authorization-server/api/auth` |
| **Tool names** | `<= 64` chars, snake/kebab case | Ready | All 34 tools (`get_my_plan`, `upgrade_plan`, `get_sales_dashboard`, etc.) are short snake_case identifiers |
| **Tool annotations** | `title` + accurate `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` | Ready | Every tool sets explicit title & annotations (e.g., `upgrade_plan` sets `openWorldHint: true`; `cancel_order` sets `destructiveHint: true`) |
| **Granularity** | One operation per tool (no multi-verb catch-all tool) | Ready | Reads and writes are strictly separated (`list_orders` vs `create_order` vs `cancel_order`; `get_my_plan` vs `upgrade_plan`) |
| **Catalog focus** | Keep public submission focused & LLM-readable | Note / Gap | 34 tools reflect full bootcamp progression; for a public directory submission, consider trimming dev/demo helper tools or grouping optional admin tools behind scopes (see Section 6) |
| **Widget layout** | Inline height `<= 500px`, no nested scroll containers, `44pt` touch targets, WCAG-AA contrast | Partially Ready | `PlanUsageApp` sets `minBlockSize: "44px"` on primary buttons; audit remaining 5 widgets for `44px` mobile targets + `<= 500px` inline height before submission |
| **Theming** | Transparent background, `<meta name="color-scheme" content="light dark">`, host CSS tokens | Ready | All 6 `widgets/*.html` include `color-scheme: light dark`, adopt host vars via `useHostStyles`, and use `light-dark()` |
| **External links** | `app.openLink`, declare allowed origins (Stripe Checkout + billing portal) | Ready | `PlanUsageApp` opens billing URL via `app.openLink`; declare `https://checkout.stripe.com` and Worker origin in *Allowed link URIs* |
| **Safety & confirmations** | Human-in-the-loop before destructive/costly actions; no card data in chat | Ready | HMAC-sealed `inputRequired.elicit` (form) for destructive & costly actions; `inputRequired.elicitUrl` (URL mode) for Stripe Checkout |
| **Data minimization** | Collect only task-necessary data; no conversation harvesting | Ready | Only structured tool inputs & append-only redacted audit IDs stored; zero prompt/conversation logging |
| **Server icon** | Inline PNG/JPEG `64x64`–`128x128` (`< 10 KB`, no inline SVG) | Missing | Generate PNG icon before submission (Section 6) |
| **Screenshots** | `3–5` PNGs, `>= 1000px` wide, cropped to app UI only (no prompt text in frame) | Missing | Capture cropped live widget screenshots after deploy (Section 5) |
| **Legal & support URLs** | Live public Privacy Policy, Terms, docs, and support email | Draft ready | Host Section 3 drafts on public HTTPS pages (Section 6) |

---

## 3. OpenAI Plugin Directory Checklist (ChatGPT & Codex)

| Requirement | Step 20 Status | Notes |
| --- | --- | --- |
| **Developer identity verification** | Missing | Verify individual or business identity in OpenAI Platform organization settings (`api.apps.write` / `api.apps.read`) |
| **ZIP plugin package** | Missing | Package plugin manifest, remote MCP HTTPS endpoint, OAuth config, and `monthly-sales-review` skill (`skills/`) |
| **Display name (`<= 30` chars)** | Drafted | `Stockroom Sales Assistant` (25 chars) |
| **Short description (`<= 30` chars)** | Drafted | `Sales, KPIs & billing via MCP` (29 chars) |
| **Long description (`<= 4,000` chars)** | Ready to finalize | Covers multi-tenant order management, policy citations with abstention, KPI/forecast dashboards, durable reports, and server-enforced Stripe plans |
| **Verified URLs** | Missing | Official website URL, Support URL, Privacy Policy URL, Terms of Service URL (all live HTTPS) |
| **OAuth & reviewer credentials** | Plan ready | Dedicated seeded reviewer account (Section 4) |
| **Tool behavior alignment** | Ready | Tool annotations match behavior (`readOnlyHint`, `destructiveHint`, `openWorldHint`) and Privacy Policy matches returned fields |

---

## 4. Draft Legal Policies (Host Publically Before Submission)

### 4.1 Privacy Policy (Draft)

- **Effective Date:** *[INSERT DATE]*
- **Controller:** Stockroom / *[INSERT LEGAL ENTITY & CONTACT EMAIL]*
- **What we collect:** Account email and organization membership (for OAuth authentication via Better Auth in Cloudflare D1); business sales records, catalog products, customer records, policy documents, and order notes uploaded by authorized company users (stored in Neon PostgreSQL under Forced Row-Level Security per company); monthly aggregate tool-call/search/import/report counters (Cloudflare Durable Objects); append-only security audit metadata (`audit_id`, `tool_name`, `outcome`, `status_code`, no secrets or customer PII); and Stripe customer/subscription IDs (never raw card numbers, CVV, or bank credentials — Stripe handles all payment data directly).
- **What we do NOT collect:** We do not harvest, store, or train models on chat transcripts outside the structured parameters sent to invoked MCP tools.
- **Data isolation & retention:** Every tenant row carries `org_id` with database-enforced RLS (`USING` + `WITH CHECK`). Users can request organization export or deletion via *[SUPPORT EMAIL]*. Logs and traces retain redacted operational metadata per Cloudflare Workers Logs retention settings.
- **Subprocessors:** Cloudflare (Workers, D1, KV, Durable Objects, Queues, Workflows, Workers AI `@cf/baai/bge-m3`), Neon (Serverless PostgreSQL), and Stripe (billing & hosted Checkout).
- **Contact:** *[privacy@example.com]*

### 4.2 Terms of Service (Draft)

- **Service:** Stockroom provides a remote MCP sales analytics and order-management assistant (`free`, `pro`, and `team` monthly plans).
- **Acceptable Use:** Customers must not attempt cross-tenant access, probe rate/usage limits abusively, upload unlawful content, or submit instructions intended to override AI safety boundaries.
- **Billing & Cancellation:** Paid plans (`Pro` \$49/mo, `Team` \$149/mo) bill monthly via Stripe Checkout. Plans change only upon signed Stripe webhook confirmation. Cancelling a subscription stops active queued bulk imports and pending durable reports at their next runtime check.
- **Availability & Warranty:** Provided on an "as-is" basis during preview/bootcamp testing with test-mode Stripe billing only.
- **Termination & Support:** Accounts violating these terms may be suspended. Support: *[support@example.com]*.

---

## 5. Reviewer Test Account Plan (Zero Real PII)

| Item | Plan |
| --- | --- |
| **Dedicated environment** | Point reviewer credentials at a clean, pre-seeded **reviewer org** (`reviewer-demo-stockroom`, synthetic Karachi/Lahore distributor catalog — zero real customer PII). |
| **Primary reviewer login** | Email: `reviewer@stockroom.example` *(replace with real dedicated test inbox before submitting)* · Password: *share privately inside the directory submission form only — NEVER commit to Git.* |
| **Role coverage** | Admin/owner role on `reviewer-demo-stockroom` (`shared` tier) so reviewers can test reads, order creation, destructive confirmation (`cancel_order`), `get_my_plan`, and Stripe test-mode `upgrade_plan` (`4242...4242`). |
| **Pre-seeded data** | 12 synthetic orders across 3 categories, 1 seeded sales policy (`discount` + `returns` rules for citation/abstention checks), 1 `company_subscriptions` row on `free` plan with healthy initial quota. |
| **Reviewer test walkthrough** | 1) Connect via OAuth and run `list_my_companies`. 2) Ask *"How did we do last quarter?"* (`kpi-summary.html`). 3) Ask *"What is our returns policy for opened items?"* (citations) and *"What is the staff parental leave policy?"* (clean abstention). 4) Run `get_my_plan` (`plan-usage.html`). 5) Run `upgrade_plan(planId: "pro")` and verify URL-mode Stripe test Checkout opens outside chat (do not charge real cards). 6) Run `cancel_order` on a test order and confirm HMAC prompt blocks unconfirmed execution. |

---

## 6. Screenshot Plan (Directory Spec)

Capture **3–5 PNGs**, each **`>= 1000px` wide**, cropped strictly to the app UI response (no chat prompt text, account emails, API keys, or private browser tabs in frame):

1. `kpi-summary-dashboard.png` — Executive KPI cards, target `<progress>`, and comparison deltas (`get_sales_dashboard`).
2. `sales-chart-breakdown.png` — Category revenue bar chart + accessible ledger (`get_sales_summary`).
3. `orders-table-drilldown.png` — Paginated orders table with inline line-item inspection (`list_orders`).
4. `plan-usage-limit.png` — `get_my_plan` widget showing Free-plan quota meter near/at limit and external billing button (`ui://stockroom/plan-usage.html`).
5. `plan-usage-upgraded.png` — `get_my_plan` widget after Stripe test-mode webhook updates the company to `Pro`.

*(For bootcamp Step 20 submission in this repo, also commit `claude.png` and `chatgpt.png` in `step-20-billing-and-distribution/` showing a usage limit being reached and `get_my_plan` after a test-mode upgrade.)*

---

## 7. What Is Still Missing Before a Real Public Submission

1. **Dedicated Hyperdrive slots & live Step 20 deployment:** `account3` is at `10/10` Hyperdrive configs (and `account2` at `10/10`, `default` at `9/10`). Provision 2 dedicated Hyperdrive configs for `step-20` (on a new Cloudflare account or after retiring unused undeployed configs), update `cloudflare.config.ts`, and deploy `learn-mcp-step-20`.
2. **Real Stripe test-mode products, prices & webhook secret:** Create `Pro` (\$49/mo) and `Team` (\$149/mo) recurring test products in Stripe Dashboard, configure webhook URL `https://<domain>/webhooks/stripe`, and upload `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, and `STRIPE_PRICE_TEAM`.
3. **Custom domain & live legal pages:** Bind a custom domain (e.g., `mcp.stockroom.example`), host `/privacy`, `/terms`, and `/docs` over public HTTPS, and verify OAuth endpoints respond within 10s.
4. **Square PNG icon (`64x64`–`128x128`, `< 10 KB`)** and **cropped `>= 1000px` directory screenshots** (Section 6).
5. **Focused tool catalog audit & `44px` button check:** Verify every interactive control across all 6 widgets meets `44pt` touch targets and `<= 500px` inline height, and optionally expose a streamlined directory tool profile (e.g., 10–12 core tools) to minimize reviewer rejection risk.
6. **Live reviewer credentials & identity verification:** Create the isolated `reviewer-demo-stockroom` login and complete OpenAI Platform identity verification + ZIP plugin packaging.
7. **Live evaluation & cross-client pass:** Run `npm run evals -- --live` with `ANTHROPIC_API_KEY` + `EVAL_BEARER_TOKEN` and complete manual testing in Claude and ChatGPT (`claude.png` & `chatgpt.png`).
