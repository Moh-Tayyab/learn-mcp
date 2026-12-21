-- Migration 008: Per-Company Sales Playbook Overrides with Forced RLS

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id         TEXT PRIMARY KEY,
  sales_targets  TEXT NOT NULL CHECK (char_length(sales_targets) BETWEEN 1 AND 500),
  product_terms  TEXT NOT NULL CHECK (char_length(product_terms) BETWEEN 1 AND 500),
  sign_off_steps TEXT NOT NULL CHECK (char_length(sign_off_steps) BETWEEN 1 AND 500),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE public.company_playbooks FROM PUBLIC;
REVOKE TRUNCATE ON TABLE public.company_playbooks FROM PUBLIC, neondb_owner;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    REVOKE ALL ON TABLE public.company_playbooks FROM stockroom_app;
    REVOKE TRUNCATE ON TABLE public.company_playbooks FROM stockroom_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.company_playbooks TO stockroom_app;
  END IF;
END
$$;

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_select ON public.company_playbooks;
CREATE POLICY tenant_isolation_select ON public.company_playbooks
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.company_playbooks;
CREATE POLICY tenant_isolation_insert ON public.company_playbooks
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.company_playbooks;
CREATE POLICY tenant_isolation_update ON public.company_playbooks
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
