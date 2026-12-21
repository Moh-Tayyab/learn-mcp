-- Migration 003: Second Normal Form (2NF)
-- Rule: Every non-key attribute must depend on the ENTIRE composite key (org_id, order_id, line_no).
-- Broken in sales_1nf_lines by:
--   - order_date, status, customer_* depend only on (org_id, order_id)
--   - product_name, category_* depend only on (org_id, product_sku)
-- Copy on purpose: unit_price stays on order_items_2nf as historical transaction price,
--   even though catalog price in products_2nf reflects current pricing.

CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  org_id         TEXT NOT NULL,
  order_id       TEXT NOT NULL,
  order_date     DATE NOT NULL,
  status         TEXT NOT NULL,
  customer_id    TEXT NOT NULL,
  customer_name  TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city  TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS staging.products_2nf (
  org_id             TEXT NOT NULL,
  product_sku        TEXT NOT NULL,
  product_name       TEXT NOT NULL,
  category_code      TEXT NOT NULL,
  category_name      TEXT NOT NULL,
  category_tax_rate  NUMERIC(5,2) NOT NULL CHECK (category_tax_rate >= 0),
  current_unit_price NUMERIC(12,2) NOT NULL CHECK (current_unit_price >= 0),
  PRIMARY KEY (org_id, product_sku)
);

CREATE TABLE IF NOT EXISTS staging.order_items_2nf (
  org_id      TEXT NOT NULL,
  order_id    TEXT NOT NULL,
  line_no     INTEGER NOT NULL CHECK (line_no > 0),
  product_sku TEXT NOT NULL,
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  unit_price  NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_sku) REFERENCES staging.products_2nf (org_id, product_sku)
);

INSERT INTO staging.orders_2nf (
  org_id, order_id, order_date, status,
  customer_id, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id, order_id, order_date, status,
  customer_id, customer_name, customer_email, customer_city
FROM staging.sales_1nf_lines
ORDER BY org_id, order_id, line_no ASC
ON CONFLICT (org_id, order_id) DO NOTHING;

-- Pick most recent catalog attributes & price for each SKU while standardizing 'Cooking Oils' -> 'Oils & Ghee'
INSERT INTO staging.products_2nf (
  org_id, product_sku, product_name, category_code, category_name, category_tax_rate, current_unit_price
)
SELECT DISTINCT ON (org_id, product_sku)
  org_id,
  product_sku,
  product_name,
  category_code,
  CASE WHEN category_code = 'CAT-OIL' THEN 'Oils & Ghee' ELSE category_name END AS category_name,
  category_tax_rate,
  unit_price AS current_unit_price
FROM staging.sales_1nf_lines
ORDER BY org_id, product_sku, order_date DESC, line_no DESC
ON CONFLICT (org_id, product_sku) DO NOTHING;

INSERT INTO staging.order_items_2nf (
  org_id, order_id, line_no, product_sku, quantity, unit_price
)
SELECT
  org_id, order_id, line_no, product_sku, quantity, unit_price
FROM staging.sales_1nf_lines
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
