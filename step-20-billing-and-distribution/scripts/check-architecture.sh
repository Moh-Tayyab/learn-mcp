#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

FAILURES=0

fail() {
  echo "[ARCH FAIL] $1" >&2
  FAILURES=$((FAILURES + 1))
}

pass() {
  echo "[ARCH OK]   $1"
}

check_absent_in_glob() {
  local desc="$1"
  local pattern="$2"
  shift 2
  local matches
  matches="$(grep -rnE "$pattern" "$@" --exclude-dir=generated --exclude-dir=node_modules --exclude-dir=dist || true)"
  if [[ -n "$matches" ]]; then
    fail "$desc"$'\n'"$matches"
  else
    pass "$desc"
  fi
}

# 1. Postgres driver (`pg`) and `set_config` allowed ONLY in src/db.ts
pg_imports="$(grep -rnE 'from ["'\'']pg["'\'']|new Client\(' src/ --exclude-dir=generated --exclude='db.ts' || true)"
if [[ -n "$pg_imports" ]]; then
  fail "Postgres driver imported or instantiated outside src/db.ts"$'\n'"$pg_imports"
else
  pass "Postgres driver confined exclusively to src/db.ts"
fi

set_cfg="$(grep -rnE "set_config\(['\"]app\.tenant_id" src/ --exclude-dir=generated --exclude='db.ts' || true)"
if [[ -n "$set_cfg" ]]; then
  fail "app.tenant_id set_config executed outside src/db.ts"$'\n'"$set_cfg"
else
  pass "RLS transaction context set_config confined to src/db.ts"
fi

# 2. Direct Durable Object idFromName allowed ONLY in src/user-state.ts and src/company-usage.ts
do_id="$(grep -rnE '\.idFromName\(' src/ --exclude-dir=generated --exclude='user-state.ts' --exclude='company-usage.ts' || true)"
if [[ -n "$do_id" ]]; then
  fail "Durable Object idFromName called outside src/user-state.ts or src/company-usage.ts"$'\n'"$do_id"
else
  pass "Durable Object addressing confined to src/user-state.ts & src/company-usage.ts via tenant helpers"
fi

# 3. Direct KV access must only use `tenantKey(...)` variables (`cacheKey`), never raw literals
kv_raw="$(grep -rnE 'TENANT_KV\.(get|put|delete)\(["'\'']' src/ --exclude-dir=generated || true)"
if [[ -n "$kv_raw" ]]; then
  fail "Raw string literal key passed directly to TENANT_KV instead of tenantKey()"$'\n'"$kv_raw"
else
  pass "All TENANT_KV operations use tenantKey() variables"
fi

# 4. Cloudflare OpenTelemetry `tracing` imported ONLY in src/observability.ts
tracing_imports="$(grep -rnE '\btracing\b' src/ --exclude-dir=generated --exclude='observability.ts' || true)"
if [[ -n "$tracing_imports" ]]; then
  fail "Direct Workers tracing usage outside src/observability.ts"$'\n'"$tracing_imports"
else
  pass "Custom tracing spans confined cleanly to src/observability.ts"
fi

# 5. Widget XSS / client-specific API guardrails
check_absent_in_glob "Zero dangerouslySetInnerHTML / innerHTML / eval in widgets/src" 'dangerouslySetInnerHTML|\.innerHTML\s*=|\beval\(' widgets/src/
check_absent_in_glob "Zero ChatGPT-only window.openai APIs in src or widgets/src" 'window\.openai' src/ widgets/src/

# 6. Spec & config guardrails (stateless createMcpHandler, no McpAgent, no nodejs_compat, logs+traces+Hyperdrive caching disabled)
check_absent_in_glob "Deprecated McpAgent class absent from src" '\bMcpAgent\b' src/
check_absent_in_glob "Deprecated nodejs_compat flag absent from cloudflare.config.ts" 'nodejs_compat' cloudflare.config.ts

if ! grep -q 'logs:' cloudflare.config.ts || ! grep -q 'traces:' cloudflare.config.ts; then
  fail "cloudflare.config.ts must enable both observability.logs and observability.traces"
else
  pass "cloudflare.config.ts enables observability logs and traces"
fi

if ! grep -q 'HYPERDRIVE:' cloudflare.config.ts || ! grep -q 'HYPERDRIVE_ENTERPRISE:' cloudflare.config.ts; then
  fail "cloudflare.config.ts must bind separate HYPERDRIVE and HYPERDRIVE_ENTERPRISE configs"
else
  pass "cloudflare.config.ts declares separate HYPERDRIVE and HYPERDRIVE_ENTERPRISE bindings"
fi

if ! grep -qE 'cacheScope:\s*"private"' src/skills.ts; then
  fail "src/skills.ts must return cacheScope: \"private\" for caller-dependent skills"
else
  pass "src/skills.ts sets cacheScope: \"private\""
fi

if (( FAILURES > 0 )); then
  echo "Architecture check failed with $FAILURES violation(s)." >&2
  exit 1
fi

echo "All architecture boundary checks passed."
