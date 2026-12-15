-- Migration 012: Configurable Monthly Sales Threshold & Tenant-Scoped Events Log / Subscription Index

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS monthly_sales_threshold NUMERIC(14,2) NOT NULL DEFAULT 100000
    CHECK (monthly_sales_threshold >= 1 AND monthly_sales_threshold <= 100000000);

CREATE TABLE IF NOT EXISTS public.company_events (
  org_id              TEXT NOT NULL,
  seq_no              BIGSERIAL NOT NULL,
  event_id            TEXT NOT NULL,
  name                TEXT NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  emitted_by_user_id  TEXT NOT NULL,
  request_id          TEXT NOT NULL,
  data_json           JSONB NOT NULL,
  occurred_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id),
  UNIQUE (org_id, seq_no)
);

CREATE INDEX IF NOT EXISTS idx_company_events_org_seq
  ON public.company_events (org_id, seq_no ASC);

CREATE INDEX IF NOT EXISTS idx_company_events_org_name_seq
  ON public.company_events (org_id, name, seq_no ASC);

CREATE TABLE IF NOT EXISTS public.event_subscriptions_index (
  org_id          TEXT NOT NULL,
  sub_id          TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  event_name      TEXT NOT NULL CHECK (event_name IN ('order.created', 'sales.threshold_reached')),
  arguments_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
  callback_url    TEXT NOT NULL,
  active          BOOLEAN NOT NULL DEFAULT true,
  expires_at      TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, sub_id)
);

CREATE INDEX IF NOT EXISTS idx_event_subs_org_event_active
  ON public.event_subscriptions_index (org_id, event_name, active);

REVOKE ALL ON TABLE public.company_events, public.event_subscriptions_index FROM PUBLIC;
REVOKE TRUNCATE ON TABLE public.company_events, public.event_subscriptions_index FROM PUBLIC, neondb_owner;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    REVOKE ALL ON TABLE public.company_events, public.event_subscriptions_index FROM stockroom_app;
    REVOKE TRUNCATE ON TABLE public.company_events, public.event_subscriptions_index FROM stockroom_app;
    GRANT SELECT, INSERT ON TABLE public.company_events TO stockroom_app;
    GRANT USAGE, SELECT ON SEQUENCE public.company_events_seq_no_seq TO stockroom_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.event_subscriptions_index TO stockroom_app;
  END IF;
END
$$;

ALTER TABLE public.company_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.event_subscriptions_index ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_subscriptions_index FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_select ON public.company_events;
CREATE POLICY tenant_isolation_select ON public.company_events
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.company_events;
CREATE POLICY tenant_isolation_insert ON public.company_events
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_select ON public.event_subscriptions_index;
CREATE POLICY tenant_isolation_select ON public.event_subscriptions_index
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.event_subscriptions_index;
CREATE POLICY tenant_isolation_insert ON public.event_subscriptions_index
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.event_subscriptions_index;
CREATE POLICY tenant_isolation_update ON public.event_subscriptions_index
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_delete ON public.event_subscriptions_index;
CREATE POLICY tenant_isolation_delete ON public.event_subscriptions_index
  FOR DELETE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
