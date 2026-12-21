# Changelog

All notable changes to Stockroom's remote MCP server (`learn-mcp-step-18`) are documented here.

## [0.1.0] - 2026-12-16 (Step 18: Staging, CI/CD, Releases & Cross-Client Testing)

### Added
- Multi-environment configuration in `cloudflare.config.ts` using `cf` modes (`development`, `staging`, `production`) with fully isolated D1 databases, Workers KV namespaces, Neon Postgres branches (`step-18-staging` vs `step-18`), Hyperdrive configs (caching disabled), Queues + DLQs, Workflows, and secrets.
- Environment-aware resource naming (`getEnvironmentResourceNames()` in `src/event-constants.ts`) surfaced on `/health`, `/`, Queues, Workflows, and tool telemetry so `staging` and `production` never cross-wire resources or logs.
- Repo-root GitHub Actions workflow `.github/workflows/step-18-ci.yml`: automated CI checks (`check:architecture`, `typecheck`, `npm test`, offline evals, staging & production dry-runs), automatic `main` deployment to `staging`, live Claude API eval release gate (`--min-pass-rate=0.90`), and manually approved `production` deployment.
- Live pass-rate gating (`--min-pass-rate=<float>`, `--env=staging|production`) in `scripts/evals.mjs` and per-environment `.dev.vars.<env>` resolution in `scripts/lib/env.mjs`.
- Production runbooks: `PRODUCTION_PLAN.md`, `CROSS_CLIENT_TEST_PLAN.md`, `RELEASE_CHECKLIST.md`, and `CHANGELOG.md`.
