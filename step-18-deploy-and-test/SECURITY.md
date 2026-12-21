# Stockroom Multi-Tenant Sales MCP — Security Threat Model (`learn-mcp-step-18`)

This document models threats, trust boundaries, concrete controls, secret rotation procedures, and verification tests for Stockroom's remote MCP server (`learn-mcp-step-18` across `development`, `staging`, and `production`, deployed on Cloudflare Workers + Neon Postgres + Better Auth + D1 + Workers KV + Durable Objects + Queues + Workflows).

---

## 1. Protected Assets

| Asset | Sensitivity | Store | Isolation / Protection Boundary |
| --- | --- | --- | --- |
| Multi-tenant sales records (`orders`, `order_items`, `customers`, `products`, `categories`, `sales_reports`, `imports`) | Confidential (company trade data & PII emails) | Neon Postgres (`neondb` shared, `stockroom_enterprise` dedicated) | `org_id` composite keys + Forced RLS (`USING`/`WITH CHECK` on `app.tenant_id`) + non-bypassing `stockroom_app` role |
| Company policy passages (`policy_documents`, `policy_passages`), playbooks (`company_playbooks`), and `company_events` | Confidential (internal discount/return rules & event payloads) | Neon Postgres + pgvector (`bge-m3`) | Forced RLS + `cacheScope: "private"` + quoted/untrusted framing + abstention below similarity threshold |
| Append-only security audit log (`tool_audit_log`) | Integrity-critical (compliance/forensics) | Neon Postgres | Forced RLS + `SELECT, INSERT` only for `stockroom_app` (`UPDATE`, `DELETE`, `TRUNCATE` revoked) |
| Identity, sessions, OAuth clients, memberships & roles (`user`, `organization`, `member`, `tenants`) | Critical (auth & RBAC authority) | Cloudflare D1 (`AUTH_DB`) | Separate from business DB; signed OAuth tokens bind `org_id`; live role re-checked on every request & background run |
| Per-company settings & caches | Internal | Cloudflare Workers KV (`TENANT_KV`) | Strict `org:<orgId>:<key>` prefixing via `tenantKey()` + invalidated on write |
| Per-user draft orders, sliding write-rate quotas, and client webhook `whsec_` secrets | Confidential (tenant operational state + webhook HMAC keys) | Cloudflare Durable Object (`UserState`) | Named strictly `org:<orgId>:user:<userId>` via `tenantObjectName()`; webhook secrets never returned in read tools |
| Signing & DB credentials (`BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`, Neon URLs, Hyperdrive origins) | Critical | Cloudflare Secrets / `.dev.vars` | Never committed, logged, or returned in tool/error output; distinct secret per purpose |

---

## 2. Threat Actors & Trust Boundaries

1. **Unauthenticated Internet Client:** Sends malformed headers, wrong-audience tokens, wrong-issuer tokens, or expired JWTs to `/mcp`.
2. **Cross-Tenant Insider (Company B targeting Company A):** Holds a valid OAuth token for Company B and attempts to pass Company A IDs (`orderId`, `reportId`, `importId`, `documentId`), replay Company A's confirmation state (`requestState` / `confirmationToken`), poison shared caches, or exploit missing `WHERE` clauses.
3. **Under-Scoped Token / Least-Privilege Client:** Presents a token with only `sales:read` (missing `sales:write`) and calls mutating tools or webhook subscription APIs.
4. **Revoked or Demoted Company Member:** Triggered a Queue batch, Workflow run, or event webhook subscription while admin/member, and is subsequently removed or demoted to `member` in D1 (`AUTH_DB`) before the async step runs.
5. **Prompt-Injecting / Malicious Data Source (Indirect Prompt Injection):** Stores adversarial instructions inside `orders.note`, customer names/cities, CSV import cells, `company_playbooks`, or `policy_passages` attempting to coerce the host LLM into calling `cancel_order`, `remove_member`, `cancel_report`, `create_order`, or exfiltrating secrets via webhooks/URLs.
6. **Impatient / Confused-Deputy Client or Replay Attacker:** Attempts to execute destructive actions without interactive confirmation, tampers with confirmation `requestState` / arguments (`orderId` swap), reuses expired confirmations, or probes SSRF/private IPs via webhook endpoints.
7. **Abusive / Noisy Caller:** Floods write tools, webhook registrations, oversized notes/CSVs, or unknown `.strict()` parameters to exhaust Postgres, AI embeddings, or Durable Object capacity.

---

## 3. Attack Surface (Entry Points)

- **HTTP Auth & Metadata:** `/login`, `/select-organization`, `/consent`, `/account`, `/api/auth/*`, `/.well-known/*`.
- **Streamable HTTP MCP (`/mcp`):** `POST`/`GET`/`DELETE`/`OPTIONS`, header validation (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, Host/Origin validation), JWT bearer verification.
- **MCP Tools (Read — require `sales:read`):** `list_orders`, `get_order`, `get_sales_summary`, `open_order_form`, `list_my_companies`, `get_company_settings`, `search_sales_policy`, `find_products`, `view_draft`, `get_import_status`, `get_report_status`, `list_recent_events`, `list_audit_logs` (admin-only).
- **MCP Tools (Write — require `sales:write`, rate-limited):** `create_order`, `update_company_settings` (admin), `invite_member` (admin), `add_policy_document` (admin), `set_product_description` (admin), `update_company_playbook` (admin), `add_to_draft`, `clear_draft`, `submit_draft`, `bulk_import_orders` (admin), `generate_sales_report`, `start_sales_report`, `confirm_large_report`, `approve_report` (admin).
- **MCP Tools (Destructive / Irreversible — require `sales:write`, rate-limited, AND interactive confirmation):**
  - `cancel_order` — requires user to type the exact `orderId`
  - `cancel_report` — requires user to type the exact `reportId`
  - `remove_member` (admin-only) — requires user to type exact `"REMOVE"`
- **MCP Extensions & Primitives:**
  - Resources (`order://{id}`, `ui://stockroom/*.html`) and Prompts (Step 3 inventory)
  - Skills (`skill://monthly-sales-review/SKILL.md`, `skill://company-playbook/SKILL.md`, `cacheScope: "private"`)
  - Tasks (`io.modelcontextprotocol/tasks`: `tasks/get` [`sales:read`], `tasks/update` [`sales:write`], `tasks/cancel` [`sales:write` + starter/admin ownership])
  - Events (`io.modelcontextprotocol/events`: `events/list`, `events/poll`, `events/stream` [`sales:read`]; `events/subscribe`, `events/unsubscribe` [`sales:write` + rate-limited + SSRF check])
- **Async Runtimes:** `ORDER_IMPORTS_QUEUE` (`queue-imports.ts`), `ORDER_EVENTS_QUEUE` (`queue-events.ts`), `GenerateSalesReportWorkflow` (`sales-report-workflow.ts`), `UserState` DO (`user-state.ts`).

---

## 4. Ranked Risks, Remediations & Test Proof

| Rank | Risk & Impact | Remediation Implemented | Proof Test(s) |
| --- | --- | --- | --- |
| **R1 (Critical)** | **Cross-tenant data access, ID existence oracle, or shared cache leak** — Company B reads/writes Company A's rows, probes IDs via different error messages, or gets cached responses meant for Company A. | Forced RLS on all 17 Postgres tables (`USING`/`WITH CHECK` on `app.tenant_id` via `stockroom_app` with `NOBYPASSRLS`); `org_id` from verified JWT only (re-checked against D1 on every request); `tenantKey()` KV prefixes; `tenantObjectName()` DO names; identical not-found wording on missing vs foreign IDs; `Cache-Control: private, no-store`, `Vary: Authorization`, and `cacheScope: "private"` on skills/resources. | `npm run db:verify-tenancy`; `tests/tenancy/isolation.test.ts`; `tests/tenancy/security-hardening.test.ts` |
| **R2 (Critical)** | **Token audience/issuer mismatch, scope bypass, or token passthrough** — Wrong-audience/issuer/expired tokens accepted, `sales:read` token runs write tools, or user bearer tokens forwarded upstream. | `requireMcpAuth` plus explicit `verifyTokenClaimsSecurity()` enforcing `iss`, `aud` (`env.MCP_RESOURCE`), and `exp`; strict per-tool (`REQUIRED_TOOL_SCOPES`) and per-MCP-method (`REQUIRED_METHOD_SCOPES`) enforcement returning HTTP `403` `insufficient_scope`; zero forwarding of caller bearer tokens to Neon, Workers AI, or webhooks (separate server credentials / client `whsec_` keys only). | `tests/tenancy/security-hardening.test.ts` (wrong audience, wrong issuer, expired token, `sales:read` vs `sales:write`, header spoofing check) |
| **R3 (Critical)** | **Unconfirmed destructive actions or forged/replayed `requestState`** — Agent cancels orders/workflows or removes members unprompted, swaps `orderId`/`memberIdOrEmail` after confirmation, or replays another user/company's confirmation token. | `cancel_order`, `cancel_report`, and `remove_member` require interactive confirmation via 2026-07-28 `inputRequired.elicit(...)` when supported, or deterministic two-call fallback (`confirmationToken` + `confirmText`) when elicitation is absent. State sealed with HMAC-SHA256 using dedicated `REQUEST_STATE_HMAC_SECRET`, bound to `(orgId, userId, toolName, argsHash, expectedPhrase, exp <= 5m, nonce)`, verified constant-time (`crypto.subtle.verify`), and target existence checked BEFORE issuing any confirmation token so it cannot leak foreign IDs. | `tests/tenancy/security-hardening.test.ts` (missing confirmation, tampered HMAC, expired token, wrong tool, swapped args digest, wrong typed phrase, cross-user/cross-company replay, 2-call fallback) |
| **R4 (High)** | **Stale authority in async Queues/Workflows/Events & over-privileged service jobs** — Member removed or demoted after queueing an import, starting a report, or subscribing to webhooks executes privileged mutations asynchronously; scheduled tasks carry interactive user roles. | `queue-imports.ts`, `queue-events.ts`, and `sales-report-workflow.ts` re-query D1 (`resolveLiveTenantContext`) right before every consequential step (batch write, summary save, approval publish, webhook delivery) and refuse + audit if removed/demoted. Non-interactive system work uses `createServiceActorContext()` (`role: "service"`, `actorType: "service"`) with minimal DB cleanup scope only, logged explicitly to `tool_audit_log`. | `tests/tenancy/queues.test.ts`, `workflows.test.ts`, `events.test.ts`, `security-hardening.test.ts` (mid-run removal & demotion + service actor scope check) |
| **R5 (High)** | **Indirect prompt injection via DB text / CSV / playbooks / widgets** — Untrusted strings in `orders.note`, customer records, or playbooks hijack tool calls or execute script in MCP App widgets. | All untrusted user/DB strings wrapped in `[UNTRUSTED_DATA]` fences alongside explicit `securityNotice` instructing models to treat values strictly as data; strict character/length/control-character sanitization (`sanitizeUntrustedText`, max 300 chars on `orders.note`); quoted-data Markdown rendering in `company-playbook/SKILL.md`; React JSX auto-escaping in all widgets (0 `dangerouslySetInnerHTML`, `innerHTML`, `eval`) and strict `csp: {}` on `ui://` resources. | `tests/tenancy/security-hardening.test.ts` (adversarial prompt injection in `order.note` + widget HTML XSS test) & `widgets.test.ts` |
| **R6 (High)** | **Secret exposure & webhook SSRF / spoofing** — Secrets leak into tool outputs, errors, `tool_audit_log`, logs, or DLQ; webhooks target localhost/RFC1918/metadata IPs or unsigned endpoints. | `redactSecrets()` scrubs `whsec_`, `Bearer`, Postgres passwords, and hex secrets from error strings/logs; `validateWebhookEndpointUrl()` enforces HTTPS and blocks loopback, RFC1918, CGNAT, link-local, metadata, IPv6 ULA, and numeric IP encodings; Standard Webhooks HMAC-SHA256 verification & handshake; separate secrets per boundary. | `tests/tenancy/events.test.ts` & `tests/tenancy/security-hardening.test.ts` (secret redaction + SSRF blocks + non-secret audit output) |
| **R7 (Medium)** | **Input abuse, burst DoS & untraceable tool mutations** — Oversized payloads, unknown extra keys, unbounded rate bursts, or unlogged destructive calls. | `.strict()` Zod schemas everywhere with tight regex/enum/range/length caps (`orders.note <= 300`, line items `<= 25`, CSV `<= 500` rows); `UserState` DO sliding-window quota (`20 writes / 60s / user`) enforced across ALL write/destructive tools plus `events/subscribe`; append-only `public.tool_audit_log` recording metadata-only outcome entries (`INSERT`/`SELECT` only for `stockroom_app`). | `tests/tenancy/security-hardening.test.ts` (oversized/strict input rejection, DO rate limiting, append-only `tool_audit_log` inspection via `list_audit_logs`) |

---

## 5. Secret Inventory & Rotation Guide

Never store production secrets in code, `cloudflare.config.ts`, `.dev.vars.example`, or Git history.

| Secret / Credential | Purpose | How to Rotate Safely |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Signs session cookies & JWTs | Generate 32 random bytes (`openssl rand -hex 32`), put via `npx cf secret put BETTER_AUTH_SECRET` (production) and `.dev.vars` (local). Old sessions expire or re-authenticate cleanly via OAuth. |
| `REQUEST_STATE_HMAC_SECRET` | Seals `input_required` `requestState` and two-call `confirmationToken` payloads (separate from `BETTER_AUTH_SECRET`) | Generate 32 random bytes, update via `npx cf secret put REQUEST_STATE_HMAC_SECRET`. Active confirmation prompts last at most 5 minutes, so users simply re-confirm cleanly on the next call. |
| Neon `stockroom_app` password & Hyperdrive origin | Least-privilege Postgres runtime role (`NOBYPASSRLS`, `NOINHERIT`) | Rotate role password in Neon (`ALTER ROLE stockroom_app WITH PASSWORD '...'`), update both Hyperdrive configs (`npx cf hyperdrive update ...`), update `.dev.vars` locally, then revoke/re-verify with `npm run db:verify-tenancy`. |
| Neon `neondb_owner` URL | Offline schema migrations (`db:migrate:all`) only — never deployed to Worker | Rotate in Neon console, update local `.dev.vars` and CI secrets. |
| Client Webhook `whsec_` secrets | Standard Webhooks HMAC-SHA256 signatures stored in `UserState` DO | Re-subscribe with new `whsec_` secret; `UserState` preserves `prev_secret` for the 10-minute `SECRET_ROTATION_GRACE_MS` window for dual verification before expiry. |
