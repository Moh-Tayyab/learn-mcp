# Step 05: Relational Databases and Normal Forms with Neon

**Live `/mcp` URL:** `https://learn-mcp-step-05.moh-tayyab.workers.dev/mcp`

## Architecture & Driver Choices

- **Auth database stays on Cloudflare D1 (`AUTH_DB`):** Better Auth users, sessions, organizations, members, JWKS, and OAuth 2.1 tokens remain in `learn-mcp-step-05-auth`. KV (`NOTES`) is replaced by business data in Postgres.
- **Business database on Neon Postgres (`DATABASE_URL` secret):**
  - **Runtime driver (`src/db.ts`):** Uses `@neondatabase/serverless` `neon(env.DATABASE_URL)` over HTTPS `fetch()` (`sql.query(statement, params)`), avoiding persistent TCP/WebSocket connections across Worker isolates. *(Step 06 adds Cloudflare Hyperdrive for connection pooling.)*
  - **Migration runner (`scripts/migrate.mjs`):** Uses `@neondatabase/serverless` `Pool` over Node 22's built-in `WebSocket` so each numbered file in `db/migrations/` runs inside a multi-statement `BEGIN ... COMMIT` transaction and records applied versions in `public.schema_migrations`.
  - **Per-company seed script (`scripts/seed.mjs`):** Copies Stockroom's sample dataset (`demo-stockroom`) into a signed-in user's personal or organization `org_id` looked up from `AUTH_DB` (or via `--org <orgId>` / `--email <email>`).

## Normalization Walkthrough: Flat Spreadsheet -> 1NF -> 2NF -> 3NF

### 0. Messy Spreadsheet (`staging.flat_sales`, Migration `001`)

All business and order attributes live on one wide row per spreadsheet line, causing three classic data anomalies:

- **Update anomaly:** Updating *Karachi Foods* (`CUST-001`)'s city or renaming category `CAT-OIL` (`Cooking Oils` -> `Oils & Ghee`) requires rewriting every historical row. Because `ORD-1003` was missed, *Karachi Foods* simultaneously shows `'Karachi'` and `'Hyderabad'` in `staging.flat_sales`.
- **Insert anomaly:** You cannot record a newly onboarded customer (*Quetta Wholesale*, `CUST-006`) or a new SKU (*Red Chilli Powder 1kg*, `SPICE-1K`) without inventing a fake `order_id`.
- **Delete anomaly:** Deleting `ORD-1008` in `staging.flat_sales` permanently erases the only record of customer *Multan Traders* (`CUST-005`) and SKU `TEA-1K` (*Black Tea Carton 1kg*).

### 1. First Normal Form — 1NF (`staging.sales_1nf_lines`, Migration `002`)

- **Rule:** Every cell holds one atomic value (no comma-separated lists or repeating groups), columns use strong SQL types, and every row has a primary key.
- **Columns breaking 1NF in `staging.flat_sales`:** `product_sku`, `product_name`, `category_code`, `category_name`, `category_tax_rate_text`, `quantity_text`, and `unit_price_text` on `ORD-1004` (`'OIL-5L, RICE-10K'`, `'10, 5'`) and `ORD-1010` (`'FLOUR-20K, SUGAR-5K'`, `'8, 12'`).
- **Fix:** Split bundle strings with Postgres `unnest(string_to_array(...)) WITH ORDINALITY` into atomic `INTEGER`/`NUMERIC(12,2)`/`DATE` columns keyed by `PRIMARY KEY (org_id, order_id, line_no)`.

### 2. Second Normal Form — 2NF (`staging.*_2nf`, Migration `003`)

- **Rule:** Every non-key column must depend on the **whole** composite primary key `(org_id, order_id, line_no)`, not on only part of it.
- **Columns breaking 2NF in `sales_1nf_lines`:**
  - `order_date`, `status`, `customer_id`, `customer_name`, `customer_email`, and `customer_city` depend only on `(org_id, order_id)`.
  - `product_name`, `category_code`, `category_name`, and `category_tax_rate` depend only on `(org_id, product_sku)`.
- **Fix:** Extracted order headers (`orders_2nf`) and catalog rows (`products_2nf`), leaving line facts (`quantity`, `unit_price`) in `order_items_2nf`.

### 3. Third Normal Form — 3NF & Composite Tenant Keys (`public.*`, Migration `004`)

- **Rule:** No non-key column may depend transitively on another non-key column ("every fact depends on the key, the whole key, and nothing but the key").
- **Columns breaking 3NF in 2NF tables:**
  - In `orders_2nf`: `customer_name`, `customer_email`, and `customer_city` depend transitively on `customer_id` (not `order_id`), which kept `ORD-1003` contradicting `'Karachi'` with `'Hyderabad'`.
  - In `products_2nf`: `category_name` and `category_tax_rate` depend transitively on `category_code` (not `product_sku`), allowing `'Cooking Oils'` vs `'Oils & Ghee'` drift.
- **Fix:** Split out `public.categories` and `public.customers`, leaving five clean tables in `public`.
- **Copy on purpose (`order_items.unit_price`):** `unit_price` stays on `public.order_items` intentionally instead of reading `products.current_unit_price` dynamically. Cooking Oil 5L (`OIL-5L`) rose from `2400.00` (Dec 2025) -> `2450.00` (Apr 2026) -> `2550.00` (Aug 2026); storing the sale-time price prevents future catalog updates from silently changing historical invoice totals.
- **Tenant composite keys (Book 19.7):** Every table uses `(org_id, <entity_id>)` as its `PRIMARY KEY` and includes `org_id` in every `FOREIGN KEY`, making cross-tenant row links impossible at the Postgres schema layer.

## Entity-Relationship Diagram

```mermaid
erDiagram
  CATEGORIES ||--o{ PRODUCTS : "has (org_id, category_id)"
  CUSTOMERS ||--o{ ORDERS : "places (org_id, customer_id)"
  ORDERS ||--|{ ORDER_ITEMS : "contains (org_id, order_id)"
  PRODUCTS ||--o{ ORDER_ITEMS : "referenced by (org_id, product_id)"

  CATEGORIES {
    text org_id PK
    text category_id PK
    text name UK
    numeric tax_rate_pct
  }
  CUSTOMERS {
    text org_id PK
    text customer_id PK
    text name
    text email UK
    text city
  }
  PRODUCTS {
    text org_id PK
    text product_id PK
    text sku UK
    text name
    text category_id FK
    numeric current_unit_price
  }
  ORDERS {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
    text status
  }
  ORDER_ITEMS {
    text org_id PK
    text order_id PK,FK
    integer line_no PK
    text product_id FK
    integer quantity
    numeric unit_price
  }
```

## Read-Only Sales Tools (`src/tools.ts`, `src/sales-queries.ts`)

- `describe_schema`: Reads `information_schema.columns` and `information_schema.table_constraints` for the five `public` tables and explains the 1NF/2NF/3NF + tenant key design.
- `answer_business_question`: Runs one of 10 fixed, compiled parameterized SQL statements scoped strictly to `org_id = $1` (verified from Better Auth JWT + live D1 `member` check — never from tool input or model-generated SQL).
- `compare_designs`: Runs side-by-side parameterized queries on `staging.flat_sales` and `public.*` for the caller's company to expose customer city conflicts (`Karachi` vs `Hyderabad`), 1NF multi-product cells (`ORD-1004`, `ORD-1010`), and category label drift (`Cooking Oils` vs `Oils & Ghee`).

## Commands

Run from `step-05-relational-databases/`:

```bash
npm ci
npx wrangler d1 migrations apply learn-mcp-step-05-auth --local
npx wrangler d1 migrations apply learn-mcp-step-05-auth --remote
# Put Neon branch step-05 connection string in .dev.vars (DATABASE_URL=...)
npm run db:migrate
npm run typecheck
npm test
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL
npm run deploy
# After signing in once in Claude or ChatGPT so your personal company exists in D1:
npm run db:seed
```

## Testing Prompts for Claude & ChatGPT

1. **Explain the schema:**
   > Use Stockroom Sales (`describe_schema`) to explain our database tables, foreign keys, why `order_items` stores `unit_price`, and how tenant isolation is enforced in keys.
2. **Three business questions:**
   > Answer three business questions using Stockroom Sales:
   > 1. `monthly_revenue`
   > 2. `top_products`
   > 3. `price_history_drift`
3. **Explain the city discrepancy:**
   > Run `compare_designs` with `customer_city_conflicts` and explain why the old flat spreadsheet gave Karachi Foods two different cities while the normalized schema fixes it.
