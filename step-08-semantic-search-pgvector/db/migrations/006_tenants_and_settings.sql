-- Migration 006: Multi-Tenant Metadata & Per-Company Settings with Forced RLS

CREATE TABLE IF NOT EXISTS public.tenants (
  org_id     TEXT PRIMARY KEY,
  tier       TEXT NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  db_binding TEXT NOT NULL CHECK (db_binding IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id              TEXT PRIMARY KEY,
  currency            TEXT NOT NULL DEFAULT 'PKR' CHECK (char_length(currency) BETWEEN 3 AND 8),
  timezone            TEXT NOT NULL DEFAULT 'Asia/Karachi' CHECK (char_length(timezone) BETWEEN 1 AND 64),
  default_page_size   INTEGER NOT NULL DEFAULT 10 CHECK (default_page_size BETWEEN 1 AND 50),
  low_stock_threshold INTEGER NOT NULL DEFAULT 25 CHECK (low_stock_threshold >= 0 AND low_stock_threshold <= 100000),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE public.tenants, public.company_settings FROM PUBLIC;
REVOKE TRUNCATE ON TABLE public.tenants, public.company_settings FROM PUBLIC, neondb_owner;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    REVOKE ALL ON TABLE public.tenants, public.company_settings FROM stockroom_app;
    REVOKE TRUNCATE ON TABLE public.tenants, public.company_settings FROM stockroom_app;
    GRANT SELECT ON TABLE public.tenants TO stockroom_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.company_settings TO stockroom_app;
  END IF;
END
$$;

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_select ON public.tenants;
CREATE POLICY tenant_isolation_select ON public.tenants
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_select ON public.company_settings;
CREATE POLICY tenant_isolation_select ON public.company_settings
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.company_settings;
CREATE POLICY tenant_isolation_insert ON public.company_settings
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.company_settings;
CREATE POLICY tenant_isolation_update ON public.company_settings
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
