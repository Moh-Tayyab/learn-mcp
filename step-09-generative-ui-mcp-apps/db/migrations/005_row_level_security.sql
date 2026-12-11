-- Migration 005: Row-Level Security, Forced RLS, Least-Privilege Role, and Lesson 19.10 Gap Closures

-- 1. Verify runtime connector role exists without superuser or RLS-bypass attributes
-- (Neon's `neondb_owner` is not a cluster superuser, so assertions verify role flags cleanly).
DO $$
DECLARE
  v_bypass boolean;
  v_super boolean;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    SELECT rolbypassrls, rolsuper INTO v_bypass, v_super
    FROM pg_roles
    WHERE rolname = 'stockroom_app';

    IF v_bypass OR v_super THEN
      RAISE EXCEPTION 'Role stockroom_app must NOT have BYPASSRLS or SUPERUSER privileges';
    END IF;
  END IF;
END
$$;

-- 2. Close schema, TRUNCATE, view, and function gaps (Book Lesson 19.10).
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA staging FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM PUBLIC;
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    REVOKE ALL ON SCHEMA public FROM stockroom_app;
    GRANT USAGE ON SCHEMA public TO stockroom_app;
    REVOKE CREATE ON SCHEMA public FROM stockroom_app;

    REVOKE ALL ON SCHEMA staging FROM stockroom_app;
    REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM stockroom_app;
    REVOKE ALL ON TABLE public.schema_migrations FROM stockroom_app;
    REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM stockroom_app;

    REVOKE ALL ON TABLE
      public.categories,
      public.customers,
      public.products,
      public.orders,
      public.order_items
    FROM stockroom_app;

    -- Least-privilege table permissions: read all 5 business tables, write only orders & order_items.
    GRANT SELECT ON TABLE
      public.categories,
      public.customers,
      public.products,
      public.orders,
      public.order_items
    TO stockroom_app;

    GRANT INSERT, UPDATE ON TABLE
      public.orders,
      public.order_items
    TO stockroom_app;
  END IF;
END
$$;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE TRUNCATE ON TABLES FROM PUBLIC;

-- RLS does NOT apply to TRUNCATE; revoke TRUNCATE from PUBLIC, connector role, and table owner.
REVOKE TRUNCATE ON TABLE
  public.categories,
  public.customers,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales
FROM PUBLIC, neondb_owner;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    REVOKE TRUNCATE ON TABLE
      public.categories,
      public.customers,
      public.products,
      public.orders,
      public.order_items,
      staging.flat_sales
    FROM stockroom_app;
  END IF;
END
$$;

-- 3. Enable AND FORCE Row-Level Security on every business table (and staging.flat_sales).
-- Uses NULLIF(current_setting('app.tenant_id', true), '') so unset or empty string fails closed (0 rows).
ALTER TABLE public.categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories  FORCE ROW LEVEL SECURITY;
ALTER TABLE public.customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers   FORCE ROW LEVEL SECURITY;
ALTER TABLE public.products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products    FORCE ROW LEVEL SECURITY;
ALTER TABLE public.orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders      FORCE ROW LEVEL SECURITY;
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.categories;
CREATE POLICY tenant_isolation ON public.categories
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation ON public.customers;
CREATE POLICY tenant_isolation ON public.customers
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation ON public.products;
CREATE POLICY tenant_isolation ON public.products
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation ON public.orders;
CREATE POLICY tenant_isolation ON public.orders
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation ON public.order_items;
CREATE POLICY tenant_isolation ON public.order_items
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales;
CREATE POLICY tenant_isolation ON staging.flat_sales
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- 4. Keyset pagination index for list_orders.
CREATE INDEX IF NOT EXISTS idx_orders_org_date_id_desc
  ON public.orders (org_id, order_date DESC, order_id DESC);
