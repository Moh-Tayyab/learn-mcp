https://learn-mcp-step-11.billionairehack35.workers.dev/mcp

# Step 11: Per-User State with Durable Objects (`learn-mcp-step-11`)

## Deployment & Dedicated Resources

- **MCP endpoint:** `https://learn-mcp-step-11.billionairehack35.workers.dev/mcp`
- **Health endpoint:** `https://learn-mcp-step-11.billionairehack35.workers.dev/health` (`{"ok":true,"step":"11","worker":"learn-mcp-step-11"}`)
- **OAuth Protected Resource Metadata:** `https://learn-mcp-step-11.billionairehack35.workers.dev/.well-known/oauth-protected-resource`
- **OAuth Authorization Server Metadata:** `https://learn-mcp-step-11.billionairehack35.workers.dev/.well-known/oauth-authorization-server/api/auth`
- **Deployed Worker version:** `00dfd065-0348-474f-859b-8f525f8b7285` (`learn-mcp-step-11`, `compatibilityDate: "2026-12-11"`, zero `nodejs_compat`)
- **Cloudflare account profile (`cf auth activate account2`):** Account `a2b90693ef1f70f05b278f7c7a3b5073` (`billionairehack35.workers.dev`) — bound per-directory to `step-11-durable-objects` because Account 1 (`0a4c8c1c4b9f4939aa85001eafce146d`) holds 9/10 free-plan Hyperdrives for Steps 06–10. Steps 01–10 remain live and untouched on Account 1.
- **Neon branch:** `step-11` (`br-summer-night-beka0z6t`, endpoint `ep-mute-bar-beolw2xu.c-9.us-east-2.aws.neon.tech`), branched from `step-10`.
- **D1 auth DB (`learn-mcp-step-11-auth`):** `29eaecb6-f2e8-439a-8a63-623639f46b52` (migrated with `0001_better_auth.sql` + `0002_tenants_registry.sql`, seeded with Step 11 auth users, organizations, members, and tenant registry rows).
- **Workers KV (`TENANT_KV`):** `85d5c8f9bf4c4cf7b06cd971cfc928ca` (`TENANT_KV_STEP_11`).
- **Hyperdrive Shared (`HYPERDRIVE`):** `a8055ce6a4d44058896152af2d0bcbec` (`learn-mcp-step-11-shared`, `stockroom_app` on `neondb`, `caching.disabled = true`).
- **Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`):** `b6143961f9c64606995c5edc6961a441` (`learn-mcp-step-11-enterprise`, `stockroom_app` on `stockroom_enterprise`, `caching.disabled = true`).
- **Durable Object namespace (`npx --no-install cf durable-objects namespaces list`):**
  - **ID:** `badd05fb237c4504bf49d905391853df`
  - **Name:** `learn-mcp-step-11_UserState`
  - **Script / Class / Storage:** `learn-mcp-step-11` / `UserState` / `use_sqlite: true`

## What Was Built

1. **SQLite-Backed `UserState` Durable Object (`src/user-state.ts`, `cloudflare.config.ts`)**
   - Declared in `cloudflare.config.ts` with `exports.durableObject({ storage: "sqlite" })` and `USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-11", exportName: "UserState" })`, while keeping `/mcp` itself stateless via `createMcpHandler`.
   - Constructor initializes SQLite tables inside `ctx.blockConcurrencyWhile(...)`: `owner_meta`, `draft_order`, `draft_items`, and `rate_limit_hits`.
   - Stubs are addressed exclusively through `getUserStateStub(env, tenant)` -> `tenantObjectName(tenant)` (`org:<orgId>:user:<userId>`), derived strictly from verified OAuth + live D1 membership context — never from tool arguments. `UserState.assertOwner(...)` persists `(org_id, user_id)` in `owner_meta` on first touch and throws on any caller mismatch.

2. **Draft Order Tools & 24-Hour Idle Expiration (`src/tools.ts`, `src/sales-queries.ts`)**
   - Added `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft` (plus `resolveDraftOrderInputs` in `src/sales-queries.ts` to validate products and optional customers in Neon under Forced RLS before writing to `UserState`).
   - `submit_draft` executes `createOrder` inside `forTenant(...)` in Neon Postgres first and calls `stub.clearDraft(...)` (cancelling the alarm with `deleteAlarm()`) **only after** the Neon write succeeds; validation or database errors return a recoverable tool error and leave the draft intact.
   - Every `addToDraft` mutation schedules `ctx.storage.setAlarm(Date.now() + DRAFT_TTL_MS)` (`24 * 60 * 60 * 1000` ms). While idle, Cloudflare evicts the object from memory; if untouched for 24 hours, `alarm()` wakes it from SQLite and clears stale `draft_items` / `draft_order` plus expired `rate_limit_hits`.

3. **Exact Sliding-Window Write Rate Limiter (20 writes / 60s / user)**
   - `enforceWriteQuota(tenant)` invokes `stub.consumeWriteQuota({ orgId, userId })` at the top of all 10 write tools (`create_order`, `update_company_settings`, `invite_member`, `remove_member`, `add_policy_document`, `set_product_description`, `update_company_playbook`, `add_to_draft`, `clear_draft`, `submit_draft`).
   - Read-only tools (including `view_draft`) bypass the write quota so callers can still inspect their draft and remaining cooldown at `20/20`.
   - Because each `UserState` instance executes requests sequentially on SQLite storage without eventual-consistency drift, a concurrent 25-call write burst cannot race past the `20`-call ceiling (unlike Workers KV). Calls 21+ return a recoverable `429` message with exact retry seconds and ISO timestamp (`retryAtIso`).

## Verification Results

All checks below ran after the final edit to `cloudflare.config.ts` and code files:

- `npm run typecheck`: Passed (`cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm test`: **5/5** test files passed, **13/13** tests passed (`tests/tenancy/durable-objects.test.ts`, `isolation.test.ts`, `pgvector.test.ts`, `skills.test.ts`, `widgets.test.ts`).
  - `durable-objects.test.ts` verified: same `userId` isolation between `org-shared-a` and `org-ent-a`, `owner_meta` cross-org rejection inside `runInDurableObject`, failed `submit_draft` preserving draft items, valid `submit_draft` persisting and clearing draft + alarm, 24h `runDurableObjectAlarm()` cleanup, and a true `Promise.all(25)` burst letting exact `20` succeed and blocking `5` with `429`.
- `npm run eval:retrieval -- --mode=test --offline`: **10/10** top-3 policy hits, **2/2** clean abstentions, **3/3** SKU recall (semantic and hybrid).
- `npm run db:verify-tenancy`: `PASS: Shared DB (neondb)` and `PASS: Enterprise DB (stockroom_enterprise)`.
- `npm run build` + `cf deploy`: Built cleanly (`.cloudflare/output/v1/workers/default`) and deployed live to `https://learn-mcp-step-11.billionairehack35.workers.dev` with `UserState` SQLite Durable Object reconciled.
- **Live HTTPS Edge E2E Verification (`https://learn-mcp-step-11.billionairehack35.workers.dev`):**
  - `/health` returned `200`; unauthenticated `POST /mcp` returned `401` with live PRM header; PRM & AS metadata returned `200` with `billionairehack35.workers.dev` URLs.
  - Same temporary `userId` minted PKCE OAuth tokens for `org-shared-bazaar` (shared) and `org-ent-crescent` (enterprise): `add_to_draft` (`RICE-10K`, qty `2`, `CUST-SH-01`) populated `org:org-shared-bazaar:user:<userId>`, while `view_draft` on `org-ent-crescent` returned an empty isolated draft (`org:org-ent-crescent:user:<userId>`).
  - Invalid `submit_draft` (`CUST-INVALID-E2E-999`) failed recoverably and preserved the draft; valid `submit_draft` persisted order `ORD-F5B154` in Neon Forced RLS and cleared the draft and alarm.
  - 25-call write burst (`5` concurrent x `5` batches) on `org-ent-crescent` allowed `20` and rejected `5` with `Rate limit exceeded (429): Maximum 20 write-tool calls per 60s reached (20/20 used)...`, while `view_draft` stayed accessible. All synthetic Neon and D1 test rows were deleted afterward.

## Client Verification & Screenshots

- `claude.png` (plus `claude-draft.png` and `claude-form.png`): Verified live in Claude against `https://learn-mcp-step-11.billionairehack35.workers.dev/mcp` under `demo-stockroom` (`shared` tier, `admin`):
  - `view_draft` showed `objectName` `org:demo-stockroom:user:WN7DeeoajAxJnVuyRlhh2pEr04CN0Zrw` (`0/20` quota); `open_order_form` rendered the interactive New Sales Order widget.
  - `add_to_draft` added `5` x `COLD-24L` and `5` x `OIL-5L` (`PKR 105,250`) for `CUST-001` (Karachi Foods) with 24h expiry `2026-12-14T05:04:36.973Z`.
  - `submit_draft` created `ORD-32040B` (rendered in the Order Created widget) and cleared the draft (`3/20` quota).
  - Write burst hit `429` on the 21st write within the 60s window, while `view_draft` continued working afterward.
- `chatgpt.png` (plus `chatgpt-do.png`, `chatgpt-form.png`, `chatgpt-alarm.png`, `chatgpt-submit.png`, `chatgpt-ratelimit.png`, and `chatgpt-ratelimit-summary.png`): Verified live in ChatGPT developer mode against `https://learn-mcp-step-11.billionairehack35.workers.dev/mcp` under `demo-stockroom` (`shared` tier, `admin`):
  - `view_draft` confirmed `objectName` `org:demo-stockroom:user:WN7DeeoajAxJnVuyRlhh2pEr04CN0Zrw` and demonstrated live cross-client Durable Object persistence by recovering the 17 units of `COLD-24L` (`PKR 314,500`, 24h alarm `2026-12-14T05:05:17.975Z`) left by Claude's earlier rate-limit run, with the 60s write quota reset to `20/20`.
  - Cleared the stale draft via `clear_draft`, rebuilt a two-line draft (`RICE-10K` + `OIL-5L`, PKR 5,950 for `CUST-001` Karachi Foods, 24h alarm `2026-12-14T05:17:11.453Z`), submitted `ORD-231845` via `submit_draft` (rendered in the Order Created widget), and verified draft cleanup.
  - Executed a 22-call parallel `add_to_draft` burst (`RICE-10K`, qty `1`, `CUST-001`): ChatGPT triggered and captured the exact recoverable `429` error (`Rate limit exceeded (429): Maximum 20 write-tool calls per 60s reached (20/20 used). Wait 23 second(s) and retry after 2026-12-14T09:15:54.744Z.`), then confirmed `view_draft` still read the consistent DO state (`PKR 78,200`) and `clear_draft` cleanly removed the draft and cancelled its 24h alarm.

## Reflection

- **What I learned:** Cloudflare Durable Objects give each signed-in `(orgId, userId)` pair single-threaded, strongly consistent SQLite storage and alarm-based eviction while letting the `/mcp` entrypoint remain stateless (`createMcpHandler`), which solves both transactional draft state and race-free concurrent rate limiting cleanly.
- **What was hard and how I got past it:** Account 1 (`0a4c8c1c4b9f4939aa85001eafce146d`) hit the 10-Hyperdrive free-plan cap after Steps 06–10, and the new second Cloudflare account (`a2b90693ef1f70f05b278f7c7a3b5073`) used a separate `billionairehack35.workers.dev` subdomain; isolating Step 11 onto a per-directory `cf auth` profile (`account2`), migrating D1 + Neon `step-11`, aligning `BETTER_AUTH_URL` / `MCP_RESOURCE`, and proving cross-tenant DO isolation against the live edge Worker resolved both cleanly. Also caught a subtle Vitest runtime nuance where direct RPC throws log unhandled isolate errors unless tested through `runInDurableObject`.
- **What I will learn next on my own:** Moving bulk background fan-out work from single requests into Cloudflare Queues with idempotent consumers and a dead-letter queue in Step 12.
