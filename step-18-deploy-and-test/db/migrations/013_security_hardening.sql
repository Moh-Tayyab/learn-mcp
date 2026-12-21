-- Migration 013: Step 16 Security Hardening
-- 1. Optional sanitized order note column on public.orders (for untrusted-data boundary & prompt-injection defense).
-- 2. Append-only, Forced-RLS public.tool_audit_log recording security decisions & outcomes without secrets or PII.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS note TEXT
  CHECK (note IS NULL OR char_length(note) <= 500);

CREATE TABLE IF NOT EXISTS public.tool_audit_log (
  org_id         TEXT NOT NULL,
  audit_id       TEXT NOT NULL,
  actor_user_id  TEXT NOT NULL,
  actor_role     TEXT NOT NULL,
  actor_type     TEXT NOT NULL DEFAULT 'user' CHECK (actor_type IN ('user', 'service')),
  tool_name      TEXT NOT NULL,
  request_id     TEXT NOT NULL,
  outcome        TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'confirm_required', 'error')),
  status_code    INTEGER NOT NULL CHECK (status_code >= 100 AND status_code <= 599),
  reason_code    TEXT,
  occurred_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_tool_audit_log_org_occurred
  ON public.tool_audit_log (org_id, occurred_at DESC, audit_id DESC);

CREATE INDEX IF NOT EXISTS idx_tool_audit_log_org_tool
  ON public.tool_audit_log (org_id, tool_name, occurred_at DESC);

REVOKE ALL ON TABLE public.tool_audit_log FROM PUBLIC;
REVOKE TRUNCATE ON TABLE public.tool_audit_log FROM PUBLIC, neondb_owner;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    REVOKE ALL ON TABLE public.tool_audit_log FROM stockroom_app;
    REVOKE TRUNCATE ON TABLE public.tool_audit_log FROM stockroom_app;
    -- Append-only: stockroom_app may only SELECT and INSERT inside its own company.
    GRANT SELECT, INSERT ON TABLE public.tool_audit_log TO stockroom_app;
  END IF;
END
$$;

ALTER TABLE public.tool_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_audit_log FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_select ON public.tool_audit_log;
CREATE POLICY tenant_isolation_select ON public.tool_audit_log
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.tool_audit_log;
CREATE POLICY tenant_isolation_insert ON public.tool_audit_log
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
