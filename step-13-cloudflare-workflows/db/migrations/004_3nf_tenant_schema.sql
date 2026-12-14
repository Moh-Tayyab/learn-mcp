-- Migration 004: Third Normal Form (3NF) & Composite Tenant Keys in public schema
-- Rule: Every non-key column must depend ONLY on the key — no transitive dependencies.
-- Broken in 2NF staging tables by:
--   - orders_2nf: customer_name, customer_email, customer_city depend on customer_id (not order_id),
--     which caused CUST-001 (Karachi Foods) to retain conflicting city 'Hyderabad' on ORD-1003.
--   - products_2nf: category_name, category_tax_rate depend on category_code (not product_sku).
-- Copy on purpose:
--   - order_items.unit_price intentionally stays on order_items so historical order totals remain immutable
--     when products.current_unit_price changes.
-- Multi-tenancy key design (Book 19.7):
--   - Every table includes org_id in its PRIMARY KEY and every FOREIGN KEY so no row can cross tenants.

CREATE TABLE IF NOT EXISTS public.categories (
  org_id       TEXT NOT NULL,
  category_id  TEXT NOT NULL,
  name         TEXT NOT NULL,
  tax_rate_pct NUMERIC(5,2) NOT NULL CHECK (tax_rate_pct >= 0 AND tax_rate_pct <= 100),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.customers (
  org_id      TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name        TEXT NOT NULL,
  email       TEXT NOT NULL,
  city        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id             TEXT NOT NULL,
  product_id         TEXT NOT NULL,
  sku                TEXT NOT NULL,
  name               TEXT NOT NULL,
  category_id        TEXT NOT NULL,
  current_unit_price NUMERIC(12,2) NOT NULL CHECK (current_unit_price >= 0),
  is_active          BOOLEAN NOT NULL DEFAULT TRUE,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.orders (
  org_id      TEXT NOT NULL,
  order_id    TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date  DATE NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id     TEXT NOT NULL,
  order_id   TEXT NOT NULL,
  line_no    INTEGER NOT NULL CHECK (line_no > 0),
  product_id TEXT NOT NULL,
  quantity   INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_orders_org_date ON public.orders (org_id, order_date DESC);
CREATE INDEX IF NOT EXISTS idx_orders_org_customer ON public.orders (org_id, customer_id);
CREATE INDEX IF NOT EXISTS idx_order_items_org_product ON public.order_items (org_id, product_id);
CREATE INDEX IF NOT EXISTS idx_products_org_category ON public.products (org_id, category_id);

-- 1. Populate canonical categories
INSERT INTO public.categories (org_id, category_id, name, tax_rate_pct)
SELECT DISTINCT ON (org_id, category_code)
  org_id,
  category_code AS category_id,
  category_name AS name,
  category_tax_rate AS tax_rate_pct
FROM staging.products_2nf
ORDER BY org_id, category_code, category_name ASC
ON CONFLICT (org_id, category_id) DO NOTHING;

-- 2. Populate canonical customers (latest order resolves ORD-1003 'Hyderabad' conflict -> 'Karachi')
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_id)
  org_id,
  customer_id,
  customer_name AS name,
  customer_email AS email,
  customer_city AS city
FROM staging.orders_2nf
ORDER BY org_id, customer_id, order_date DESC
ON CONFLICT (org_id, customer_id) DO NOTHING;

-- Plus an onboarded customer with no orders yet (proves insert anomaly is solved in 3NF)
INSERT INTO public.customers (org_id, customer_id, name, email, city)
VALUES ('demo-stockroom', 'CUST-006', 'Quetta Wholesale', 'buyer@quettawholesale.pk', 'Quetta')
ON CONFLICT (org_id, customer_id) DO NOTHING;

-- 3. Populate products referencing categories by (org_id, category_id)
INSERT INTO public.products (org_id, product_id, sku, name, category_id, current_unit_price)
SELECT
  org_id,
  product_sku AS product_id,
  product_sku AS sku,
  product_name AS name,
  category_code AS category_id,
  current_unit_price
FROM staging.products_2nf
ON CONFLICT (org_id, product_id) DO NOTHING;

-- Plus an active catalog item not yet ordered (proves product insert anomaly is solved)
INSERT INTO public.products (org_id, product_id, sku, name, category_id, current_unit_price)
VALUES ('demo-stockroom', 'SPICE-1K', 'SPICE-1K', 'Red Chilli Powder 1kg', 'CAT-GRAIN', 1650.00)
ON CONFLICT (org_id, product_id) DO NOTHING;

-- 4. Populate orders referencing customers by (org_id, customer_id)
INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
SELECT
  org_id, order_id, customer_id, order_date, status
FROM staging.orders_2nf
ON CONFLICT (org_id, order_id) DO NOTHING;

-- 5. Populate order_items keeping unit_price intentionally as historical sale price
INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT
  org_id, order_id, line_no, product_sku AS product_id, quantity, unit_price
FROM staging.order_items_2nf
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
