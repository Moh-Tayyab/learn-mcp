# Stockroom Generative UI — Sales Dashboard Design (`learn-mcp-step-19`)

Stockroom applies the **Approved-Parts Generative UI** architecture (Book Lesson 20.10): instead of hardcoding a fixed navigation portal or letting a model invent raw unverified HTML, the server provides **5 typed, tenant-scoped React widgets** (`ui://stockroom/*.html`) and **clear intent-mapped MCP tools** + **`monthly-sales-review` skill guidance**. At runtime, the model selects and populates the right widget(s) directly from the caller's natural-language request.

---

## 1. The 5-Widget Composable Library (`ui://stockroom/*.html`)

| Widget Role | Resource URI | Component | Triggering Tool(s) | Core Job & Safety Boundary |
| --- | --- | --- | --- | --- |
| **KPI Card & Forecast** | `ui://stockroom/kpi-summary.html` | `KpiSummaryApp` (`KpiGrid`, `KpiCard`, `TargetProgress`) | `get_sales_dashboard`, `get_sales_forecast` | Headline KPIs (revenue, orders, AOV, pending pipeline, period deltas), target progress `<progress>`, run-rate forecast SVG + semantic ledger `<table>`, period/forecast switching |
| **Breakdown Chart** | `ui://stockroom/sales-chart.html` | `SalesChartApp` | `get_sales_summary` | Visual comparison across `category`, `product` (SKU), or `month` with metric toggle (`revenue`/`units`), date range filtering, and accessible tabular ledger |
| **Orders Table** | `ui://stockroom/orders-table.html` | `OrdersTableApp` | `list_orders` | Cursor-paginated, sortable order explorer with status filtering and inline `get_order` line-item drill-down; customer names/notes sanitized & untrusted-framed |
| **Order Entry Form** | `ui://stockroom/order-form.html` | `OrderFormApp` | `open_order_form`, `create_order` | Preloaded tenant-scoped customers + catalog SKUs with live total preview, draft order sync (`UserState` DO), and validated submission |
| **Durable Report Card** | `ui://stockroom/task-status.html` | `TaskStatusApp` | `generate_sales_report` (and Tasks/Workflow tools) | Live workflow progress bar, `> 366d` scope confirmation, manager approval gate, cancellation, and full period breakdown |

Shared design primitives (`WidgetShell`, `KpiGrid`, `KpiCard`, `TargetProgress`, `ActionBar`) live in `widgets/src/widget-chrome.tsx` + `widgets/src/theme.css`, enforcing host CSS variable inheritance, `light-dark()` + `@media (prefers-color-scheme: dark)` theming, `@container` responsiveness, strict CSP (`csp: {}`), and zero `window.openai`, `dangerouslySetInnerHTML`, `innerHTML`, or `eval`.

---

## 2. Ten Business Intents Mapped to Tools, Skill & Widgets

| # | User Natural-Language Intent | Primary Tool(s) | Skill Section (`monthly-sales-review`) | Rendered Widget(s) | Governance / Isolation |
| --- | --- | --- | --- | --- | --- |
| **1** | *"How did we do last quarter?"* | `get_sales_dashboard` (`period: "last_quarter"`) | Executive KPI Overview & Comparison | `ui://stockroom/kpi-summary.html` | Read-only (`readOnlyHint`), Forced RLS `org_id` |
| **2** | *"Show me our sales forecast for the next 3 months vs target."* | `get_sales_forecast` (`lookbackMonths: 6, horizonMonths: 3`) | Revenue Projection & Target Pacing | `ui://stockroom/kpi-summary.html` | Read-only, deterministic run-rate + trend on caller's Neon rows |
| **3** | *"Which product categories generated the most revenue this month?"* | `get_sales_summary` (`groupBy: "category"`) | Category & SKU Breakdown | `ui://stockroom/sales-chart.html` | Read-only, excludes cancelled orders per `KPI_FORMULAS.md` |
| **4** | *"Show me recent pending orders from Karachi customers."* | `list_orders` (`status: "pending"`) | Order Audit & Drill-Down | `ui://stockroom/orders-table.html` | Cursor-paginated, customer text escaped in React JSX |
| **5** | *"Compare top SKUs by units sold in Q4."* | `get_sales_summary` (`groupBy: "product"`) | Category & SKU Breakdown | `ui://stockroom/sales-chart.html` | Read-only, zero cross-tenant SKU bleed |
| **6** | *"Let me place a new order — show customers and prices first."* | `open_order_form` | Guided Order Entry | `ui://stockroom/order-form.html` | Only caller's customers/products loaded; submit calls `create_order` (`sales:write`) |
| **7** | *"Build an audited sales report covering the last 6 months and pause for approval."* | `generate_sales_report` (or `start_sales_report`) | Durable Monthly/Quarterly Close | `ui://stockroom/task-status.html` | Live D1 admin/manager re-check at workflow approval step |
| **8** | *"Give me a full quarterly business review: KPIs, category chart, and recent orders."* | `get_sales_dashboard` + `get_sales_summary` + `list_orders` | Full Composed Sales Review | `kpi-summary` + `sales-chart` + `orders-table` | Composes 3 views seamlessly under single verified `orgId` token |
| **9** | *"Check my open draft order and what discount policy applies for a new buyer."* | `view_draft` + `search_sales_policy` | Draft & Commercial Policy Check | Prose + citations (`documentId:line`) | No unnecessary widget; quotes exact lines or abstains `< 0.58` |
| **10** | *"Cancel order ORD-1015."* | `cancel_order` | Governed Mutation | Elicitation / two-call text confirmation (no UI needed) | `destructiveHint: true`, HMAC-sealed confirmation + append-only audit |
