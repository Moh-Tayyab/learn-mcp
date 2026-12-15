-- Migration 010: Durable Sales Reports Workflow State with Forced RLS

CREATE TABLE IF NOT EXISTS public.sales_reports (
  org_id               TEXT NOT NULL,
  report_id            TEXT NOT NULL,
  workflow_instance_id TEXT NOT NULL,
  started_by_user_id   TEXT NOT NULL,
  request_id           TEXT NOT NULL,
  period_start         DATE NOT NULL,
  period_end           DATE NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed')),
  current_step         TEXT NOT NULL,
  pages_scanned        INTEGER NOT NULL DEFAULT 0 CHECK (pages_scanned >= 0),
  total_orders         INTEGER NOT NULL DEFAULT 0 CHECK (total_orders >= 0),
  total_units          INTEGER NOT NULL DEFAULT 0 CHECK (total_units >= 0),
  total_revenue        NUMERIC(14,2) NOT NULL DEFAULT 0,
  currency             TEXT NOT NULL DEFAULT 'PKR',
  summary_json         JSONB,
  approved_by_user_id  TEXT,
  approval_note        TEXT,
  approved_at          TIMESTAMPTZ,
  published_at         TIMESTAMPTZ,
  failure_reason       TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  UNIQUE (org_id, workflow_instance_id)
);

CREATE INDEX IF NOT EXISTS idx_sales_reports_org_user_created
  ON public.sales_reports (org_id, started_by_user_id, created_at DESC);

REVOKE ALL ON TABLE public.sales_reports FROM PUBLIC;
REVOKE TRUNCATE ON TABLE public.sales_reports FROM PUBLIC, neondb_owner;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    REVOKE ALL ON TABLE public.sales_reports FROM stockroom_app;
    REVOKE TRUNCATE ON TABLE public.sales_reports FROM stockroom_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.sales_reports TO stockroom_app;
  END IF;
END
$$;

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_select ON public.sales_reports;
CREATE POLICY tenant_isolation_select ON public.sales_reports
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.sales_reports;
CREATE POLICY tenant_isolation_insert ON public.sales_reports
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.sales_reports;
CREATE POLICY tenant_isolation_update ON public.sales_reports
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
