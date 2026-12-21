# Stockroom MCP — Observability Runbook (`learn-mcp-step-18`)

Where to look, what fields to filter on, and how requests are traced across Cloudflare Workers, Neon Postgres, Queues, Durable Objects, and Workflows when a client reports an issue.

---

## 1. Enabled Signals (`cloudflare.config.ts` & `src/observability.ts`)

- **Cloudflare Workers Logs:** `observability.enabled = true`, `observability.logs.enabled = true`, `headSamplingRate = 1`.
- **Cloudflare Workers Traces (OpenTelemetry):** `observability.traces.enabled = true`, `headSamplingRate = 1`, exporting automatic platform spans (`fetch`, `KV`, `D1`, `DurableObject`, `Queue`, `Workflow`) plus custom application spans via `tracing.enterSpan` inside `src/observability.ts`.
- **Workers Metrics & Analytics:** HTTP request volume, P50/P99 latency, status codes (`200`, `401`, `403`, `429`, `500`), CPU time, and Worker startup time (`<= 50 ms` limit).
- **Append-Only Security Audit Table:** Neon `public.tool_audit_log` (Forced RLS) queried by company admins via `list_audit_logs`.

---

## 2. Structured Log Schema (`logStructuredEvent`)

Every MCP request, tool invocation, slow/failed DB transaction, Queue batch message, and Workflow stage emits single-line JSON via `src/observability.ts`:

```json
{
  "ts": "2026-12-16T04:30:00.000Z",
  "level": "info",
  "event": "mcp_tool_call",
  "component": "mcp-tools",
  "toolName": "list_orders",
  "isWidget": true,
  "orgId": "demo-stockroom",
  "userId": "WN7DeeoajAxJnVuyRlhh2pErO4CN0Zrw",
  "role": "admin",
  "tier": "shared",
  "requestId": "8f2c1b0e1234abcd",
  "durationMs": 42,
  "outcome": "allowed",
  "statusCode": 200
}
```

### Privacy & Redaction Guarantees

- **Never logged:** Bearer JWTs, `Authorization` headers, `BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`, Postgres passwords/URLs, webhook `whsec_` signing secrets, customer emails, customer street/delivery text, or raw CSV row payloads.
- Every `errorType`, `reasonCode`, and `detail` string passes through `redactSecrets()` before serialization and before `span.recordException(...)`.

---

## 3. Custom OpenTelemetry Span Hierarchy (`withSpan`)

1. **`mcp.http.request`** (`src/index.ts`) — root MCP `/mcp` span carrying `mcp.request_id`, `mcp.method`, `mcp.tool.name`, `tenant.org_id`, `tenant.tier`, `auth.role`, `http.status_code`, `mcp.duration_ms`:
   - **`mcp.auth.verify_claims`** — issuer, audience (`env.MCP_RESOURCE`), expiry check.
   - **`mcp.tenant.resolve`** — live D1 membership/role/tier lookup.
   - **`mcp.tool.<toolName>`** (`src/observability.ts` via `instrumentMcpToolServer`) — wraps both `server.registerTool` and `registerAppTool` UI tools with `mcp.tool.outcome`, `mcp.tool.status_code`, `mcp.tool.duration_ms`, and `mcp.tool.error_type`:
     - **`pg.forTenant`** (`src/db.ts`) — Hyperdrive routing (`shared -> HYPERDRIVE`, `enterprise -> HYPERDRIVE_ENTERPRISE`), transaction `BEGIN`, `set_config('app.tenant_id', ...)`, `COMMIT/ROLLBACK`, and `db.duration_ms`.
2. **`queue.consume`** (`src/index.ts`):
   - **`queue.order_import.message`** (`src/queue-imports.ts`) — live D1 membership re-check + `pg.forTenant` idempotent batch insert.
   - **`queue.domain_event.message`** (`src/queue-events.ts`) — live emitter/subscriber re-check, Neon `company_events` write, `UserState` DO deduplication, and Standard Webhooks `fetch`.
3. **`workflow.sales_report.run`** (`src/sales-report-workflow.ts`) — durable stage checks (`resolve-tenant-and-init`, paginated order scans, large-scope confirmation wait, manager approval re-check).

---

## 4. Triage Playbook: Where to Look When Something Breaks

| Symptom / Client Report | First Check (Dashboard / CLI) | Exact Fields to Filter On | Next Action |
| --- | --- | --- | --- |
| Client gets `401 invalid_token` | Cloudflare **Workers Logs** (`learn-mcp-step-18` / `-staging`) | `event = "mcp_token_rejected"` OR `statusCode = 401` | Inspect `reasonCode` (audience/issuer mismatch vs expired token); check `BETTER_AUTH_URL` & `MCP_RESOURCE` match client URL |
| Member gets `403` on write/admin tool | Cloudflare **Workers Logs** + Neon `list_audit_logs` | `event = "mcp_scope_denied"` OR `errorType = "forbidden_403"` + `orgId` | Confirm token includes `sales:write` and caller role in D1 is `admin`/`owner` |
| Slow tool call or DB timeout | Cloudflare **Workers Traces** | Trace containing `mcp.tool.<name>` -> child span `pg.forTenant` or `event = "slow_db_transaction"` | Check whether Hyperdrive origin `db.duration_ms` spiked or Workers AI embedding `fetch` timed out |
| Bulk import or webhook stopped | Cloudflare **Queues -> DLQ** + Workers Logs | `queue = "learn-mcp-step-18-*"` + `orgId` + `outcome = "denied"` or `"retry"` | Inspect `reasonCode` (`stale_membership_removed`, `stale_role_demoted`) or webhook HTTP `5xx` retries in DLQ |
| Report workflow stuck waiting | MCP `get_report_status` + Workers Logs | `workflow = "learn-mcp-step-18*-sales-report"` + `requestId` | Check whether status is `awaiting_confirmation` (`> 366d`), `awaiting_approval`, or refused after member removal |
| Live tail while debugging | CLI (via Wrangler where `cf` doesn't support tail yet) | `npx wrangler tail learn-mcp-step-18 --format json` (or `learn-mcp-step-18-staging`) | Filter stream locally for `"orgId"` or `"requestId"` |

---

## 5. Diagnosed Failure Modes Recorded During Bootcamp Engineering

1. **Dual-Stack IPv6 Happy Eyeballs Timeout (`db:verify-tenancy` & CLI):**
   - **Symptom:** Connecting cleanly to Neon Shared (`neondb`) succeeded, then the immediate next Postgres connection (`stockroom_enterprise`) hung and failed with `AggregateError [ETIMEDOUT]` / `EADDRNOTAVAIL` across IPv6 AAAA records.
   - **Root cause:** Node 22 `autoSelectFamily` attempted slow/unreachable IPv6 socket paths before falling back cleanly.
   - **Fix & Guardrail:** Set `dns.setDefaultResultOrder("ipv4first")` and `net.setDefaultAutoSelectFamily?.(false)` in `scripts/verify-tenancy.mjs` and `scripts/migrate-all.mjs`, eliminating multi-minute hangs cleanly.
2. **Text-Only Client Two-Call Confirmation Drop (`cancel_order`):**
   - **Symptom:** When a client (`claude.ai`) without `elicitation` capability invoked `cancel_order`, it stopped reporting `"The prompt didn't include a confirmationToken"` even though `structuredContent.confirmationToken` existed.
   - **Root cause:** Some MCP hosts pass only `content[0].text` back to the model and hide `structuredContent`.
   - **Fix & Regression Test:** Included `confirmationToken="${sealed.token}"` in `content[0].text` on the fallback response and added a Vitest regression assertion in `tests/tenancy/security-hardening.test.ts` so both text-only and structured clients succeed.
