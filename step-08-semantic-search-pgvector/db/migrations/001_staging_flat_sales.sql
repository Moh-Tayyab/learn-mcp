-- Migration 001: Messy flat sales spreadsheet in staging schema
-- Deliberately preserves real-world spreadsheet flaws so 1NF -> 2NF -> 3NF migrations
-- and compare_designs can demonstrate concrete anomalies:
--   1) Multi-product comma-separated cells (1NF violation: ORD-1004, ORD-1010)
--   2) Repeated order & customer header columns on every line (2NF violation)
--   3) Conflicting customer city for Karachi Foods: 'Hyderabad' on ORD-1003 vs 'Karachi' elsewhere
--   4) Stale category name drift ('Cooking Oils' vs 'Oils & Ghee') & price changes over time

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id            SERIAL PRIMARY KEY,
  org_id            TEXT NOT NULL,
  order_id          TEXT NOT NULL,
  order_date        TEXT NOT NULL,
  status            TEXT NOT NULL,
  customer_id       TEXT NOT NULL,
  customer_name     TEXT NOT NULL,
  customer_email    TEXT NOT NULL,
  customer_city     TEXT NOT NULL,
  product_sku       TEXT NOT NULL,
  product_name      TEXT NOT NULL,
  category_code     TEXT NOT NULL,
  category_name     TEXT NOT NULL,
  category_tax_rate_text TEXT NOT NULL,
  quantity_text     TEXT NOT NULL,
  unit_price_text   TEXT NOT NULL,
  line_note         TEXT
);

INSERT INTO staging.flat_sales (
  org_id, order_id, order_date, status,
  customer_id, customer_name, customer_email, customer_city,
  product_sku, product_name, category_code, category_name, category_tax_rate_text,
  quantity_text, unit_price_text, line_note
) VALUES
  -- Dec 2025
  ('demo-stockroom', 'ORD-1001', '2025-12-04', 'delivered',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'OIL-5L', 'Cooking Oil 5L', 'CAT-OIL', 'Cooking Oils', '17.00',
   '12', '2400.00', 'Old category label Cooking Oils + Dec 2025 price'),
  ('demo-stockroom', 'ORD-1001', '2025-12-04', 'delivered',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'RICE-10K', 'Basmati Rice 10kg', 'CAT-GRAIN', 'Grains & Staples', '5.00',
   '8', '3200.00', NULL),

  -- Jan 2026 (note: CUST-001 wrongly recorded with 'Hyderabad' + old 'Cooking Oils' label)
  ('demo-stockroom', 'ORD-1002', '2026-01-09', 'delivered',
   'CUST-002', 'Lahore Mart', 'purchasing@lahoremart.pk', 'Lahore',
   'FLOUR-20K', 'Whole Wheat Flour 20kg', 'CAT-GRAIN', 'Grains & Staples', '5.00',
   '15', '2800.00', NULL),
  ('demo-stockroom', 'ORD-1003', '2026-01-19', 'delivered',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Hyderabad',
   'OIL-5L', 'Cooking Oil 5L', 'CAT-OIL', 'Cooking Oils', '17.00',
   '10', '2400.00', '2NF/3NF update anomaly: wrong city Hyderabad for CUST-001'),

  -- Feb 2026 (1NF violation: multi-product bundle stuffed into comma-separated cells)
  ('demo-stockroom', 'ORD-1004', '2026-02-12', 'delivered',
   'CUST-002', 'Lahore Mart', 'purchasing@lahoremart.pk', 'Lahore',
   'OIL-5L, RICE-10K', 'Cooking Oil 5L, Basmati Rice 10kg', 'CAT-OIL, CAT-GRAIN', 'Oils & Ghee, Grains & Staples', '17.00, 5.00',
   '10, 5', '2400.00, 3200.00', '1NF violation: multiple products in one row'),
  ('demo-stockroom', 'ORD-1005', '2026-02-24', 'delivered',
   'CUST-003', 'Islamabad Grocers', 'supply@isbgrocers.pk', 'Islamabad',
   'SUGAR-5K', 'Refined Sugar 5kg', 'CAT-GRAIN', 'Grains & Staples', '5.00',
   '20', '750.00', NULL),

  -- Mar 2026
  ('demo-stockroom', 'ORD-1006', '2026-03-11', 'delivered',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'PULSES-5K', 'Red Lentils 5kg', 'CAT-GRAIN', 'Grains & Staples', '5.00',
   '14', '1450.00', NULL),
  ('demo-stockroom', 'ORD-1006', '2026-03-11', 'delivered',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'LUBE-CAN', 'Ghee Tin 16kg', 'CAT-OIL', 'Oils & Ghee', '17.00',
   '6', '7800.00', NULL),

  -- Apr 2026
  ('demo-stockroom', 'ORD-1007', '2026-04-16', 'delivered',
   'CUST-004', 'Faisalabad Cash & Carry', 'buyer@faisalabadcc.pk', 'Faisalabad',
   'OIL-5L', 'Cooking Oil 5L', 'CAT-OIL', 'Oils & Ghee', '17.00',
   '18', '2450.00', 'Mid-year price adjustment 2400 -> 2450'),
  ('demo-stockroom', 'ORD-1007', '2026-04-16', 'delivered',
   'CUST-004', 'Faisalabad Cash & Carry', 'buyer@faisalabadcc.pk', 'Faisalabad',
   'DET-3K', 'Laundry Powder 3kg', 'CAT-HOME', 'Home Care', '18.00',
   '12', '1350.00', NULL),

  -- May 2026 (only row for CUST-005 and TEA-1K -> demonstrates delete anomaly in flat table)
  ('demo-stockroom', 'ORD-1008', '2026-05-07', 'delivered',
   'CUST-005', 'Multan Traders', 'orders@multantraders.pk', 'Multan',
   'TEA-1K', 'Black Tea Carton 1kg', 'CAT-BEV', 'Tea & Beverages', '18.00',
   '9', '1950.00', 'Only order carrying CUST-005 and TEA-1K in flat sheet'),

  -- Jun 2026
  ('demo-stockroom', 'ORD-1009', '2026-06-15', 'delivered',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'RICE-10K', 'Basmati Rice 10kg', 'CAT-GRAIN', 'Grains & Staples', '5.00',
   '10', '3300.00', NULL),
  ('demo-stockroom', 'ORD-1009', '2026-06-15', 'delivered',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'DET-3K', 'Laundry Powder 3kg', 'CAT-HOME', 'Home Care', '18.00',
   '10', '1350.00', NULL),

  -- Jul 2026 (second 1NF violation: two grain SKUs in one row)
  ('demo-stockroom', 'ORD-1010', '2026-07-08', 'delivered',
   'CUST-003', 'Islamabad Grocers', 'supply@isbgrocers.pk', 'Islamabad',
   'FLOUR-20K, SUGAR-5K', 'Whole Wheat Flour 20kg, Refined Sugar 5kg', 'CAT-GRAIN, CAT-GRAIN', 'Grains & Staples, Grains & Staples', '5.00, 5.00',
   '8, 12', '2850.00, 780.00', '1NF violation: multi-item bundle row'),

  -- Aug 2026 (one cancelled order excluded from revenue + price increases to 2550/3400)
  ('demo-stockroom', 'ORD-1011', '2026-08-03', 'cancelled',
   'CUST-004', 'Faisalabad Cash & Carry', 'buyer@faisalabadcc.pk', 'Faisalabad',
   'OIL-5L', 'Cooking Oil 5L', 'CAT-OIL', 'Oils & Ghee', '17.00',
   '25', '2550.00', 'Cancelled order: must be excluded from revenue totals'),
  ('demo-stockroom', 'ORD-1012', '2026-08-21', 'delivered',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'OIL-5L', 'Cooking Oil 5L', 'CAT-OIL', 'Oils & Ghee', '17.00',
   '16', '2550.00', NULL),
  ('demo-stockroom', 'ORD-1012', '2026-08-21', 'delivered',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'RICE-10K', 'Basmati Rice 10kg', 'CAT-GRAIN', 'Grains & Staples', '5.00',
   '12', '3400.00', NULL),

  -- Sep 2026
  ('demo-stockroom', 'ORD-1013', '2026-09-14', 'delivered',
   'CUST-002', 'Lahore Mart', 'purchasing@lahoremart.pk', 'Lahore',
   'LUBE-CAN', 'Ghee Tin 16kg', 'CAT-OIL', 'Oils & Ghee', '17.00',
   '8', '8100.00', NULL),
  ('demo-stockroom', 'ORD-1013', '2026-09-14', 'delivered',
   'CUST-002', 'Lahore Mart', 'purchasing@lahoremart.pk', 'Lahore',
   'PULSES-5K', 'Red Lentils 5kg', 'CAT-GRAIN', 'Grains & Staples', '5.00',
   '15', '1500.00', NULL),

  -- Oct 2026
  ('demo-stockroom', 'ORD-1014', '2026-10-18', 'shipped',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'OIL-5L', 'Cooking Oil 5L', 'CAT-OIL', 'Oils & Ghee', '17.00',
   '14', '2550.00', NULL),
  ('demo-stockroom', 'ORD-1014', '2026-10-18', 'shipped',
   'CUST-001', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi',
   'SUGAR-5K', 'Refined Sugar 5kg', 'CAT-GRAIN', 'Grains & Staples', '5.00',
   '24', '800.00', NULL),

  -- Nov 2026
  ('demo-stockroom', 'ORD-1015', '2026-11-12', 'confirmed',
   'CUST-003', 'Islamabad Grocers', 'supply@isbgrocers.pk', 'Islamabad',
   'RICE-10K', 'Basmati Rice 10kg', 'CAT-GRAIN', 'Grains & Staples', '5.00',
   '10', '3400.00', NULL),
  ('demo-stockroom', 'ORD-1015', '2026-11-12', 'confirmed',
   'CUST-003', 'Islamabad Grocers', 'supply@isbgrocers.pk', 'Islamabad',
   'DET-3K', 'Laundry Powder 3kg', 'CAT-HOME', 'Home Care', '18.00',
   '15', '1400.00', NULL);
