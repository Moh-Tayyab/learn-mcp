https://learn-mcp-step-09.moh-tayyab.workers.dev/mcp

# Step 09 Notes — Generative UI: React Widgets through MCP Apps

- **Live MCP Endpoint:** `https://learn-mcp-step-09.moh-tayyab.workers.dev/mcp`
- **Live Worker Version:** `9a3e7d71-2c9e-4976-919e-78ff00c4af34`
- **OAuth Login / Company Picker:** `https://learn-mcp-step-09.moh-tayyab.workers.dev/login`
- **Cloudflare Tooling & Config:** Cloudflare CLI `cf@1.0.0`, [cloudflare.config.ts](cloudflare.config.ts), [vite.config.ts](vite.config.ts) (`@cloudflare/vite-plugin@2.0.3`), `compatibilityDate: "2026-12-11"` (no `nodejs_compat`)
- **Cloudflare Bindings (Dedicated to Step 09):**
  - `AI`: Workers AI (`@cf/baai/bge-m3`, `1,024` dimensions)
  - `AUTH_DB`: D1 `learn-mcp-step-09-auth` (`5c1a672b-954b-4e3a-b93d-6df39defe2ce`)
  - `TENANT_KV`: KV `TENANT_KV_STEP_09` (`1fda4668f18b4dbaa552ea071f460232`)
  - `HYPERDRIVE`: `learn-mcp-step-09-shared` (`138aa85951d045128d016c02237c9286` -> Neon branch `step-09`, DB `neondb`, role `stockroom_app`, `caching.disabled = true`)
  - `HYPERDRIVE_ENTERPRISE`: `learn-mcp-step-09-enterprise` (`4a10bc1e09bf47b3ac666d018b993728` -> Neon branch `step-09`, DB `stockroom_enterprise`, role `stockroom_app`, `caching.disabled = true`)
- **Neon Branch:** `step-09` (`br-patient-shadow-bekg6gdz`, endpoint `ep-dawn-pond-beey97me.c-9.us-east-2.aws.neon.tech`), branched from `step-08`

---

## 1. MCP Apps Widgets & Standard Portability

All three widgets live in [widgets/](widgets/) and are built with React 19, Vite 8, `@vitejs/plugin-react`, and `vite-plugin-singlefile` via `npm run build:widgets` ([scripts/build-widgets.mjs](scripts/build-widgets.mjs)) into self-contained HTML bundles exported by [src/generated/widgets.ts](src/generated/widgets.ts) and served as `RESOURCE_MIME_TYPE` (`text/html;profile=mcp-app`) in [src/resources.ts](src/resources.ts):

| Widget | `ui://` Resource URI | Linked Tool(s) | Bundle Size (HTML / Worker Gzip) | Purpose |
| --- | --- | --- | --- | --- |
| `OrdersTable` | `ui://stockroom/orders-table.html` | `list_orders` (+ `get_order` drill-down) | `463.1 KiB` (`474,053` B initial check) | Sortable (`Intl.Collator`, `aria-sort`), responsive (`@container`) orders table with status filter, cursor pagination stack, and inline line-item inspector |
| `SalesChart` | `ui://stockroom/sales-chart.html` | `get_sales_summary` | `461.2 KiB` (`472,104` B initial check) | KPI cards (`orderCount`, `totalUnits`, `totalRevenue`), accessible horizontal SVG bar chart + breakdown table, live `groupBy` (`category` / `product` / `month`), metric toggle, and date filters |
| `OrderForm` | `ui://stockroom/order-form.html` | `open_order_form` + `create_order` | `464.4 KiB` (`475,365` B initial check) | Validated order builder preloaded with active tenant customers & catalog SKUs, multi-line quantity/subtotal calculation, and transactional `create_order` submission + receipt view |

**Portability & Payload Budgeting:**
- Built strictly on `@modelcontextprotocol/ext-apps` (`registerAppTool`, `registerAppResource`, `RESOURCE_MIME_TYPE`) and `@modelcontextprotocol/ext-apps/react` (`useApp`, `useHostStyles`) in [widgets/src/useMcpWidget.ts](widgets/src/useMcpWidget.ts). No client-specific APIs (`window.openai`) are used anywhere.
- Each `ui://` resource sets strict empty CSP (`_meta.ui.csp: {}`, `prefersBorder: true`) because Vite inlines React, styling, and widget logic directly into single-file HTML with zero external CDN requests.
- Theme adaptation uses `<meta name="color-scheme" content="light dark">`, host CSS tokens (`--color-background-*`, `--color-text-*`, `--color-border-*`, `--font-*`) via `useHostStyles`, and `light-dark(...)` fallbacks in [widgets/src/theme.css](widgets/src/theme.css).
- Tool responses return concise text fallbacks for non-UI clients plus bounded `structuredContent` (`list_orders` bounded to `<= 50` rows, `open_order_form` capped to 100 active customers/products), keeping HTML exclusively inside `ui://` resources. The full Worker bundle including all three React widgets compiles to `1,415.74 kB` gzip (`1,532.20 KiB` total Worker upload).

---

## 2. Multi-Tenancy Inside Widgets & `callServerTool`

- **Server-authoritative company scope:** Widgets never accept or pass a company ID. Every `app.callServerTool(...)` call (`list_orders`, `get_order`, `get_sales_summary`, `open_order_form`, `create_order`) travels back through the authenticated `/mcp` endpoint, verifies JWT claims + live D1 membership/tier in `resolveTenantFromClaims`, routes to `HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE`, and binds `app.tenant_id` transaction-locally for Forced RLS.
- **No enumeration through widget drill-down:** Calling `get_order` from `OrdersTable` with a foreign company's order ID returns `Order "<id>" was not found.`, matching the error wording for nonexistent IDs.
- **Server-locked pricing & validation on `OrderForm`:** `open_order_form` loads only `customers` and `is_active = true` `products` visible to `tenant.orgId`. On submit, `create_order` validates `customerId` and every `productId` inside the tenant's Forced RLS transaction and computes line totals strictly from PostgreSQL `current_unit_price`.

---

## 3. Verification & Current Client Testing Status

**Automated & Local Checks (re-run after final edits):**
- `npm run build:widgets`: built `ordersTable` (`463.1 KiB`), `salesChart` (`461.2 KiB`), `orderForm` (`464.4 KiB`).
- `npm run typecheck`: clean (`cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm test` (`workerd`, `EMBED_MODE=test`): **3 files, 9 / 9 tests passed** (`tests/tenancy/isolation.test.ts`, `tests/tenancy/pgvector.test.ts`, and `tests/tenancy/widgets.test.ts`), verifying `_meta.ui.resourceUri` links, `RESOURCE_MIME_TYPE`, empty CSP, zero external URLs / `window.openai`, cross-tenant isolation across `list_orders`, `get_order`, `get_sales_summary`, `open_order_form`, and `create_order`, plus CI automation in [.github/workflows/step-09-ci.yml](../.github/workflows/step-09-ci.yml).
- `npm run eval:retrieval -- --mode=test --offline`: `10 / 10` top-3 citations, `2 / 2` abstentions, `3 / 3` SKU recall.
- `npm run db:verify-tenancy`: `PASS` on both `neondb` and `stockroom_enterprise` on Neon branch `step-09`.
- `npm run build && npx cf deploy --prebuilt --dry-run`: clean Build Output in `.cloudflare/output/v1/`.

**Live Edge Checks (`https://learn-mcp-step-09.moh-tayyab.workers.dev`):**
- `/health` -> `{"ok":true,"step":"09","worker":"learn-mcp-step-09"}`; unauthenticated `/mcp` -> `401` with `WWW-Authenticate` header.
- End-to-end PKCE OAuth check across both tenants verified live `ui://` resource reads (`mime=text/html;profile=mcp-app`), Shared (`org-shared-bazaar`, `PKR`, `ORD-SH-2001`, 3 products via `HYPERDRIVE`), cross-tenant `get_order("ORD-ENT-9001")` rejection (`not found`), and Enterprise (`org-ent-crescent`, `USD`, `ORD-ENT-9001`, `ENT-COOL-50L` via `HYPERDRIVE_ENTERPRISE`). Temporary test D1 records were cleaned up after verification.

**Client UI Testing Status:**
- **Claude ([claude.png](claude.png), [claude-form.png](claude-form.png)):** Verified `demo-stockroom` (`shared`, `PKR`) end-to-end: rendered `OrderForm`, submitted a real order (`Faisalabad Cash & Carry`, `1 × RICE-10K`), and confirmed `ORD-DC4DC0` (`2026-12-11`, `PKR 3,400.00`) appeared at the top of `OrdersTable` alongside `ORD-1015`..`ORD-1012`, `SalesChart` rendered (`14` orders, `293` units, `677,810.00 PKR`), and `get_order("ORD-ENT-9001")` returned identical not-found wording to `ORD-NOPE-000`. Observed Claude dark-mode `--color-ring-primary` rendered light gray on primary CTA buttons, separated `--sr-btn-primary-bg` (`light-dark(#0969da, #2563eb)`) in [widgets/src/theme.css](widgets/src/theme.css), and redeployed.
- **ChatGPT ([chatgpt.png](chatgpt.png)):** Verified `demo-stockroom` (`shared`, `PKR`) end-to-end (`Active company verification`, `OrdersTable rendering`, `SalesChart rendering`, `OrderForm rendering`, and `Cross-tenant error comparison` all `PASS`), including crisp high-contrast `#2563eb` primary pagination button rendering on dark mode.

---

## Reflection

- **What I learned:** Wiring `registerAppTool` and `registerAppResource` from `@modelcontextprotocol/ext-apps` with single-file React 19 bundles cleanly separates UI presentation (`ui://` resources with empty CSP and host-injected CSS variables) from tenant-isolated `structuredContent` + prose fallbacks, and Cloudflare CLI `cf@1.0.0` + `@cloudflare/vite-plugin@2.0.3` replace Wrangler cleanly when Vite is already in the project.
- **What was hard and how I got past it:** Adding `vite` for React widget bundling initially caused `cf build` to misdetect the project as a Vite SPA expecting `index.html`, and bare `npm install` without Step 08's lockfile hit an upstream `better-auth` vs `@prisma/client` optional peer conflict (`prisma@8.0.0-rc.42`). I resolved both by adding `@cloudflare/vite-plugin@2.0.3` with a root `vite.config.ts` (`configFile: false` inside `scripts/build-widgets.mjs`) and seeding the lockfile baseline from Step 08 before pruning Wrangler.
- **What I will learn next on my own:** Verify how Claude Desktop and ChatGPT render dark-mode CSS host variables inside real MCP App iframes during manual client testing, and measure any subtle resize/scroll differences before building reusable domain skills over MCP in Step 10.
