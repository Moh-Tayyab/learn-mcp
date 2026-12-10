-- Migration 002: First Normal Form (1NF)
-- Rule: Every cell holds one atomic value, no repeating groups or comma-separated lists,
--       and every table has a primary key with strong column types.
-- Broken in staging.flat_sales by: product_sku, product_name, category_code,
--   category_name, category_tax_rate_text, quantity_text, unit_price_text on ORD-1004 & ORD-1010.

CREATE TABLE IF NOT EXISTS staging.sales_1nf_lines (
  org_id            TEXT NOT NULL,
  order_id          TEXT NOT NULL,
  line_no           INTEGER NOT NULL CHECK (line_no > 0),
  order_date        DATE NOT NULL,
  status            TEXT NOT NULL,
  customer_id       TEXT NOT NULL,
  customer_name     TEXT NOT NULL,
  customer_email    TEXT NOT NULL,
  customer_city     TEXT NOT NULL,
  product_sku       TEXT NOT NULL,
  product_name      TEXT NOT NULL,
  category_code     TEXT NOT NULL,
  category_name     TEXT NOT NULL,
  category_tax_rate NUMERIC(5,2) NOT NULL CHECK (category_tax_rate >= 0),
  quantity          INTEGER NOT NULL CHECK (quantity > 0),
  unit_price        NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no)
);

WITH split_lines AS (
  SELECT
    f.org_id,
    f.order_id,
    f.row_id,
    u.item_idx,
    f.order_date::DATE AS order_date,
    f.status,
    trim(f.customer_id) AS customer_id,
    trim(f.customer_name) AS customer_name,
    trim(f.customer_email) AS customer_email,
    trim(f.customer_city) AS customer_city,
    trim(u.sku_raw) AS product_sku,
    trim(u.name_raw) AS product_name,
    trim(u.cat_code_raw) AS category_code,
    trim(u.cat_name_raw) AS category_name,
    trim(u.tax_raw)::NUMERIC(5,2) AS category_tax_rate,
    trim(u.qty_raw)::INTEGER AS quantity,
    trim(u.price_raw)::NUMERIC(12,2) AS unit_price
  FROM staging.flat_sales f
  CROSS JOIN LATERAL unnest(
    string_to_array(f.product_sku, ','),
    string_to_array(f.product_name, ','),
    string_to_array(f.category_code, ','),
    string_to_array(f.category_name, ','),
    string_to_array(f.category_tax_rate_text, ','),
    string_to_array(f.quantity_text, ','),
    string_to_array(f.unit_price_text, ',')
  ) WITH ORDINALITY AS u(sku_raw, name_raw, cat_code_raw, cat_name_raw, tax_raw, qty_raw, price_raw, item_idx)
),
numbered AS (
  SELECT
    *,
    ROW_NUMBER() OVER (PARTITION BY org_id, order_id ORDER BY row_id, item_idx)::INTEGER AS line_no
  FROM split_lines
)
INSERT INTO staging.sales_1nf_lines (
  org_id, order_id, line_no, order_date, status,
  customer_id, customer_name, customer_email, customer_city,
  product_sku, product_name, category_code, category_name, category_tax_rate,
  quantity, unit_price
)
SELECT
  org_id, order_id, line_no, order_date, status,
  customer_id, customer_name, customer_email, customer_city,
  product_sku, product_name, category_code, category_name, category_tax_rate,
  quantity, unit_price
FROM numbered
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
