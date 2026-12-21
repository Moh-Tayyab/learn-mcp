# Stockroom Sales MCP — Production Architecture & Environments Plan (`learn-mcp-step-18`)

This plan defines three completely isolated runtime environments (`development`, `staging`, `production`), secrets management, database isolation, CI/CD release gating, custom domain cutover, and safe rollback controls for Stockroom's remote MCP server.

---

## 1. Environment Isolation Matrix

Every environment owns its own Worker, OAuth issuer/resource URLs, secrets, D1 auth database, Neon Postgres branch + Hyperdrive configs (`caching.disabled = true`), KV namespace, Durable Object namespace (`USER_STATE`), Queues + DLQs, and Workflows. **Zero runtime bindings or tenant data cross environments.**

| Component | `development` (Local) | `staging` (`--mode staging`) | `production` (`--mode production`) |
| --- | --- | --- | --- |
| **Worker Name** | `learn-mcp-step-18-dev` | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| **Public URL / MCP Resource** | `http://localhost:8787/mcp` | `https://learn-mcp-step-18-staging.tayyab110603.workers.dev/mcp` | `https://learn-mcp-step-18.tayyab110603.workers.dev/mcp` |
| **Auth D1 Database (`AUTH_DB`)** | Local Miniflare D1 (`.cloudflare/state`) | `learn-mcp-step-18-staging-auth` (`04c34d8c-af8c-4659-94fe-ae7e158618bf`) | `learn-mcp-step-18-auth` (`7a34c613-d4e1-4410-a7ca-2db3f4f80e39`) |
| **Workers KV (`TENANT_KV`)** | Local Miniflare KV | `TENANT_KV_STEP_18_STAGING` (`c1b6425a34f24f578ef1b2e19275edf4`) | `TENANT_KV_STEP_18` (`db9ec041b06b4635843b4d2949889714`) |
| **Neon Postgres Branch** | `step-18-staging` (non-prod only) | `step-18-staging` (`br-muddy-credit-be0j5ne1`) | `step-18` (`br-tiny-frost-beqblr9x`) |
| **Hyperdrive (`HYPERDRIVE` shared)** | `.dev.vars` local connection string | `learn-mcp-step-18-staging-shared` (`4c447b208b594db79591bc2eaf0f8ed9`) | `learn-mcp-step-18-shared` (`72a1a05715464dfabc5c7dd3beb9efbf`) |
| **Hyperdrive (`HYPERDRIVE_ENTERPRISE`)** | `.dev.vars` local connection string | `learn-mcp-step-18-staging-enterprise` (`d4545ee580fd4fca9e24cf1580c29647`) | `learn-mcp-step-18-enterprise` (`2bdfb35765ad40ac8e461eb71d03befe`) |
| **Queues (+ DLQs)** | Local simulation | `learn-mcp-step-18-staging-order-imports` (+ `-dlq`) & `learn-mcp-step-18-staging-events` (+ `-dlq`) | `learn-mcp-step-18-order-imports` (+ `-dlq`) & `learn-mcp-step-18-events` (+ `-dlq`) |
| **Workflow (`SALES_REPORT_WORKFLOW`)** | Local simulation | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| **Durable Object (`USER_STATE`)** | Local SQLite DO | Bound to `learn-mcp-step-18-staging` (`org:<orgId>:user:<userId>`) | Bound to `learn-mcp-step-18` (`org:<orgId>:user:<userId>`) |
| **Observability (`logs` + `traces`)** | Local Explorer (`/cdn-cgi/local/explorer`) | `enabled: true`, `headSamplingRate: 1` | `enabled: true`, `headSamplingRate: 1` |

---

## 2. Secrets Per Environment

- `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET` are **uniquely generated per environment** (never reused between staging and production, so an accidental staging log/export or token cannot validate on production).
- **Local files** (`.dev.vars`, `.dev.vars.staging`, `.dev.vars.production`) stay on developer machines with `0600` permissions and are ignored by `.gitignore` (`.dev.vars.*` with `!.dev.vars.example`).
- **Cloudflare Worker secrets** are uploaded per environment via `cf deploy --mode <env> --prebuilt --secrets-file <temp.json>` (or GitHub Actions environment secrets `staging` / `production`), keeping Neon database credentials strictly inside Hyperdrive and out of Worker runtime secrets.
- Only local CLI migration/verification scripts (`db:migrate:staging`, `db:migrate:production`, `db:verify-tenancy:staging`, `db:verify-tenancy:production`) read Neon credentials via `.dev.vars.<env>` / CI secrets.

---

## 3. Custom Domain Cutover Plan

Cloudflare `account3` (`9d53801bb6fe53d7cede00ba75882b61`) currently has **0 DNS zones** configured (`cf zones list` returns `[]`), so Staging and Production serve on TLS-enabled `*.tayyab110603.workers.dev` hostnames today. When Stockroom links a Cloudflare-managed custom domain (e.g., `stockroom.pk` or `stockroomapp.com`), cutover requires zero application code changes:

1. Onboard the DNS zone to Cloudflare `account3` (`staging-mcp.<domain>` -> `learn-mcp-step-18-staging`, `mcp.<domain>` -> `learn-mcp-step-18`).
2. Add `routes: [{ pattern: "mcp.<domain>/*", customDomain: true }]` inside `buildWorkerConfig()` in [cloudflare.config.ts](file:///home/muhammadtayyab/FDE_Hackathon/step-18-deploy-and-test/cloudflare.config.ts).
3. Update `baseUrl` (`BETTER_AUTH_URL` and `MCP_RESOURCE`) in `STAGING_RESOURCES` / `PRODUCTION_RESOURCES` to match `https://mcp.<domain>`.
4. Re-connect MCP clients (Claude / ChatGPT) to the new RFC 9728 protected-resource URL so OAuth dynamic client registration / CIMD binds tokens cleanly to the custom domain `aud` and `iss`.

---

## 4. Safe Release & Rollback Mechanics

- **CI/CD gating (`.github/workflows/step-18-ci.yml`):**
  1. Every push/PR runs `check:architecture`, `build:skills && build:widgets`, `typecheck`, `npm test`, `evals --offline`, `eval:retrieval --offline`, and both `build:staging` + `build:production` dry-runs.
  2. Merges to `main` (with `CLOUDFLARE_DEPLOY_ENABLED=true`) run `verify-tenancy` against `step-18-staging`, deploy Staging (`learn-mcp-step-18-staging`), run `/health` + `/mcp` `401` smoke tests, and run the 30-prompt Claude API MCP connector eval (`--min-pass-rate=0.90`). Any eval regression blocks promotion.
  3. Production (`deploy-production`) requires **manual reviewer approval** in GitHub Environment `production`, verifies Neon `step-18` RLS before deploy, deploys `learn-mcp-step-18`, and verifies `/health` (`"environment":"production"`).
- **Gradual traffic split & one-step rollback (`cf` CLI):**
  - Upload a candidate Production version (`cf workers versions create --mode production ...`) and split 10%/90% via `cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[...]'`.
  - **Instant 1-step rollback** shifts 100% traffic back to the prior stable `version_id` via `cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<PRIOR_STABLE_ID>","percentage":100}]'` (with `ROLLBACK_CHECKLIST` procedures in `RELEASE_CHECKLIST.md`). Because Durable Objects cannot roll back across breaking class-lifecycle deletions, DO storage schemas remain additive across versions.
