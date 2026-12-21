# Stockroom Sales MCP — Release & Rollback Checklist (`learn-mcp-step-18`)

Follow this checklist on every Staging promotion and Production release.

---

## 1. Pre-Release Gate (Staging -> Production)

- [ ] **Version & Changelog updated:** Bump `version` in `package.json` cleanly (SemVer) and add release notes to [CHANGELOG.md](file:///home/muhammadtayyab/FDE_Hackathon/step-18-deploy-and-test/CHANGELOG.md).
- [ ] **Secrets never committed:** `git status` shows zero `.dev.vars`, `.dev.vars.*`, `.secrets.*.json`, or credentials.
- [ ] **Automated checks green:**
  - `npm run check:architecture` (`12/12 [ARCH OK]`)
  - `npm run typecheck` (`0` errors)
  - `npm test` (all unit, Workers integration, security, and cross-tenant suites passing)
  - `npm run evals -- --offline` (`30/30` parity) & `npm run eval:retrieval -- --mode=test --offline` (`10/10` + `2/2`)
- [ ] **Neon schema & RLS verified per environment:**
  - Staging: `npm run db:migrate:staging && npm run db:verify-tenancy:staging` -> `PASS: Shared DB` & `PASS: Enterprise DB`
  - Production: `npm run db:migrate:production && npm run db:verify-tenancy:production` -> `PASS: Shared DB` & `PASS: Enterprise DB`
- [ ] **Staging deployed & live-tested:**
  - Deploy `learn-mcp-step-18-staging` (`npm run deploy:staging -- --secrets-file <staging-secrets.json>`)
  - `curl -sf https://learn-mcp-step-18-staging.tayyab110603.workers.dev/health` -> `"environment":"staging"`
  - Cross-tenant & 30-prompt eval gate (`npm run evals:staging`) >= 90% pass rate (if `ANTHROPIC_API_KEY` + bearer token set)
  - Critical paths verified in Claude / ChatGPT on Staging ([CROSS_CLIENT_TEST_PLAN.md](file:///home/muhammadtayyab/FDE_Hackathon/step-18-deploy-and-test/CROSS_CLIENT_TEST_PLAN.md))

---

## 2. Gradual Production Rollout Procedure (`cf` CLI)

1. Upload the new Production Worker Version without cutting over 100% traffic immediately (or deploy cleanly on initial launch, then upload v2 for canary split):
   ```bash
   cd step-18-deploy-and-test
   npm run build:production
   NODE_OPTIONS=--no-network-family-autoselection npx cf workers versions create --worker learn-mcp-step-18 --profile account3 ...
   ```
2. Split traffic conservatively (e.g., **90% stable / 10% canary**) for 10–15 minutes:
   ```bash
   NODE_OPTIONS=--no-network-family-autoselection npx cf workers deployments create \
     --worker learn-mcp-step-18 \
     --strategy percentage \
     --versions '[{"version_id":"<STABLE_VERSION_ID>","percentage":90},{"version_id":"<CANARY_VERSION_ID>","percentage":10}]' \
     --profile account3
   ```
3. Watch the telemetry indicators below before promoting to 100%:
   ```bash
   NODE_OPTIONS=--no-network-family-autoselection npx cf workers deployments create \
     --worker learn-mcp-step-18 \
     --strategy percentage \
     --versions '[{"version_id":"<CANARY_VERSION_ID>","percentage":100}]' \
     --profile account3
   ```

---

## 3. Post-Release Observability Watchlist (First 15 Minutes)

Monitor Cloudflare **Workers Logs**, **Traces**, **Metrics**, and **Queues** for `learn-mcp-step-18`:

| Signal | Healthy Baseline | Immediate Rollback Trigger |
| --- | --- | --- |
| **HTTP `5xx` & Uncaught Exceptions** | `0` (`outcome: "exception"` absent) | Any sustained `500` spike or Worker startup error (`> 50 ms`) |
| **`401 invalid_token` Spike** | Occasional expired client refresh only | Sudden wave of valid client `401` rejections (`event: "mcp_token_rejected"`) |
| **DB Transaction Latency (`pg.forTenant`)** | `< 250 ms` P95; zero `slow_db_transaction` spikes | Repeated `event: "db_query_failed"` or `SET LOCAL` / Hyperdrive timeouts |
| **Queue DLQs (`*-dlq`)** | `0` unexplained DLQ messages | Messages piling up in `-order-imports-dlq` or `-events-dlq` after code change |
| **Tool Error Rate (`mcp_tool_call`)** | Only expected user `403`/`404`/`400` validation rejections | Sudden rise in `errorType: "tool_error"` across read/widget tools |

- Live tail command: `npx wrangler tail learn-mcp-step-18 --format json`

---

## 4. One-Step Emergency Rollback

If any rollback trigger fires, revert 100% traffic to `<LAST_KNOWN_GOOD_VERSION_ID>` immediately (DO schema remains backward-compatible / additive):

```bash
NODE_OPTIONS=--no-network-family-autoselection npx cf workers deployments list --worker learn-mcp-step-18 --profile account3
NODE_OPTIONS=--no-network-family-autoselection npx cf workers deployments create \
  --worker learn-mcp-step-18 \
  --strategy percentage \
  --versions '[{"version_id":"<LAST_KNOWN_GOOD_VERSION_ID>","percentage":100}]' \
  --profile account3
```

Then confirm `/health` reports `"ok": true` and verify `outcome: "exception"` drops back to zero in Workers Logs.

---

## 5. Practice Rollback Log

| Date | Environment | Version A (Initial) | Version B (Test Change) | Rollback Action | Post-Rollback Verification |
| --- | --- | --- | --- | --- | --- |
| *Pending live deploy* | Staging / Prod | — | — | Switch 100% -> Version A | Confirm `/health`, `/mcp` 401 & version ID |
