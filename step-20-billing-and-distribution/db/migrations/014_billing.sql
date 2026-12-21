-- Migration 014: Step 20 Billing & Usage Plans
-- Adds server-enforced billing plans, Forced-RLS company subscriptions,
-- immutable Stripe Checkout session records, append-only webhook event deduplication,
-- and narrowly scoped SECURITY DEFINER lookup functions so unauthenticated webhooks
-- resolve the owning org_id strictly from stored records (never metadata) without
-- granting BYPASSRLS to stockroom_app.

CREATE TABLE IF NOT EXISTS public.billing_plans (
  plan_id                     TEXT PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  display_name                TEXT NOT NULL,
  monthly_price_usd_cents     INTEGER NOT NULL CHECK (monthly_price_usd_cents >= 0),
  monthly_tool_calls          INTEGER NOT NULL CHECK (monthly_tool_calls > 0),
  monthly_semantic_searches   INTEGER NOT NULL CHECK (monthly_semantic_searches > 0),
  monthly_bulk_imports        INTEGER NOT NULL CHECK (monthly_bulk_imports > 0),
  monthly_reports             INTEGER NOT NULL CHECK (monthly_reports > 0),
  max_report_span_days        INTEGER NOT NULL CHECK (max_report_span_days > 0),
  allow_custom_company_skills BOOLEAN NOT NULL DEFAULT false,
  stripe_price_env_key        TEXT,
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.billing_plans (
  plan_id,
  display_name,
  monthly_price_usd_cents,
  monthly_tool_calls,
  monthly_semantic_searches,
  monthly_bulk_imports,
  monthly_reports,
  max_report_span_days,
  allow_custom_company_skills,
  stripe_price_env_key
)
VALUES
  ('free', 'Free', 0, 100, 20, 1, 1, 92, false, NULL),
  ('pro', 'Pro', 4900, 2500, 500, 25, 20, 366, true, 'STRIPE_PRICE_PRO'),
  ('team', 'Team', 14900, 15000, 3000, 200, 150, 730, true, 'STRIPE_PRICE_TEAM')
ON CONFLICT (plan_id) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  monthly_price_usd_cents = EXCLUDED.monthly_price_usd_cents,
  monthly_tool_calls = EXCLUDED.monthly_tool_calls,
  monthly_semantic_searches = EXCLUDED.monthly_semantic_searches,
  monthly_bulk_imports = EXCLUDED.monthly_bulk_imports,
  monthly_reports = EXCLUDED.monthly_reports,
  max_report_span_days = EXCLUDED.max_report_span_days,
  allow_custom_company_skills = EXCLUDED.allow_custom_company_skills,
  stripe_price_env_key = EXCLUDED.stripe_price_env_key,
  updated_at = now();

CREATE TABLE IF NOT EXISTS public.company_subscriptions (
  org_id                    TEXT PRIMARY KEY,
  plan_id                   TEXT NOT NULL DEFAULT 'free' REFERENCES public.billing_plans(plan_id),
  status                    TEXT NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active', 'trialing', 'past_due', 'cancelled')),
  stripe_customer_id        TEXT,
  stripe_subscription_id    TEXT UNIQUE,
  current_period_end        TIMESTAMPTZ,
  cancel_at_period_end      BOOLEAN NOT NULL DEFAULT false,
  last_stripe_event_created BIGINT NOT NULL DEFAULT 0 CHECK (last_stripe_event_created >= 0),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.stripe_checkout_sessions (
  session_id             TEXT PRIMARY KEY,
  org_id                 TEXT NOT NULL,
  plan_id                TEXT NOT NULL REFERENCES public.billing_plans(plan_id),
  created_by_user_id     TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'open'
                         CHECK (status IN ('open', 'complete', 'expired')),
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  checkout_url           TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at           TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_stripe_checkout_sessions_org_created
  ON public.stripe_checkout_sessions (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  event_id       TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL,
  event_type     TEXT NOT NULL,
  stripe_created BIGINT NOT NULL CHECK (stripe_created >= 0),
  outcome        TEXT NOT NULL
                 CHECK (outcome IN ('applied', 'ignored_stale', 'ignored_unhandled', 'rejected_mismatch')),
  processed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_stripe_webhook_events_org_processed
  ON public.stripe_webhook_events (org_id, processed_at DESC);

-- Ensure every existing tenant starts cleanly on the free plan.
INSERT INTO public.company_subscriptions (org_id, plan_id, status)
SELECT org_id, 'free', 'active'
FROM public.tenants
ON CONFLICT (org_id) DO NOTHING;

-- Privileges & Forced RLS
REVOKE ALL ON TABLE public.billing_plans FROM PUBLIC;
REVOKE TRUNCATE ON TABLE public.billing_plans FROM PUBLIC, neondb_owner;

REVOKE ALL ON TABLE public.company_subscriptions FROM PUBLIC;
REVOKE TRUNCATE ON TABLE public.company_subscriptions FROM PUBLIC, neondb_owner;

REVOKE ALL ON TABLE public.stripe_checkout_sessions FROM PUBLIC;
REVOKE TRUNCATE ON TABLE public.stripe_checkout_sessions FROM PUBLIC, neondb_owner;

REVOKE ALL ON TABLE public.stripe_webhook_events FROM PUBLIC;
REVOKE TRUNCATE ON TABLE public.stripe_webhook_events FROM PUBLIC, neondb_owner;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    REVOKE ALL ON TABLE public.billing_plans FROM stockroom_app;
    REVOKE TRUNCATE ON TABLE public.billing_plans FROM stockroom_app;
    GRANT SELECT ON TABLE public.billing_plans TO stockroom_app;

    REVOKE ALL ON TABLE public.company_subscriptions FROM stockroom_app;
    REVOKE TRUNCATE ON TABLE public.company_subscriptions FROM stockroom_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.company_subscriptions TO stockroom_app;

    REVOKE ALL ON TABLE public.stripe_checkout_sessions FROM stockroom_app;
    REVOKE TRUNCATE ON TABLE public.stripe_checkout_sessions FROM stockroom_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.stripe_checkout_sessions TO stockroom_app;

    REVOKE ALL ON TABLE public.stripe_webhook_events FROM stockroom_app;
    REVOKE TRUNCATE ON TABLE public.stripe_webhook_events FROM stockroom_app;
    -- Append-only ledger: stockroom_app may only SELECT and INSERT inside its own company.
    GRANT SELECT, INSERT ON TABLE public.stripe_webhook_events TO stockroom_app;
  END IF;
END
$$;

ALTER TABLE public.company_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_subscriptions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_select ON public.company_subscriptions;
CREATE POLICY tenant_isolation_select ON public.company_subscriptions
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.company_subscriptions;
CREATE POLICY tenant_isolation_insert ON public.company_subscriptions
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.company_subscriptions;
CREATE POLICY tenant_isolation_update ON public.company_subscriptions
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.stripe_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_checkout_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_select ON public.stripe_checkout_sessions;
CREATE POLICY tenant_isolation_select ON public.stripe_checkout_sessions
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.stripe_checkout_sessions;
CREATE POLICY tenant_isolation_insert ON public.stripe_checkout_sessions
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_update ON public.stripe_checkout_sessions;
CREATE POLICY tenant_isolation_update ON public.stripe_checkout_sessions
  FOR UPDATE
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_webhook_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_select ON public.stripe_webhook_events;
CREATE POLICY tenant_isolation_select ON public.stripe_webhook_events
  FOR SELECT
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation_insert ON public.stripe_webhook_events;
CREATE POLICY tenant_isolation_insert ON public.stripe_webhook_events
  FOR INSERT
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Narrowly scoped SECURITY DEFINER lookups for Stripe webhook routing (exact ID match only).
CREATE OR REPLACE FUNCTION public.resolve_billing_org_by_session(p_session_id TEXT)
RETURNS TABLE (org_id TEXT, plan_id TEXT, status TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT s.org_id, s.plan_id, s.status
  FROM public.stripe_checkout_sessions s
  WHERE s.session_id = p_session_id
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.resolve_billing_org_by_subscription(p_subscription_id TEXT)
RETURNS TABLE (org_id TEXT, plan_id TEXT, status TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT sub.org_id, sub.plan_id, sub.status
  FROM public.company_subscriptions sub
  WHERE sub.stripe_subscription_id = p_subscription_id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.resolve_billing_org_by_session(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_billing_org_by_subscription(TEXT) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT EXECUTE ON FUNCTION public.resolve_billing_org_by_session(TEXT) TO stockroom_app;
    GRANT EXECUTE ON FUNCTION public.resolve_billing_org_by_subscription(TEXT) TO stockroom_app;
  END IF;
END
$$;
