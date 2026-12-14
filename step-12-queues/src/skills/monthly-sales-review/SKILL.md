---
name: monthly-sales-review
description: Run a structured monthly sales review for the active Stockroom company across revenue totals, order activity, charts, product semantics, and commercial policy compliance.
---

# Stockroom Monthly Sales Review

Use this shared procedure whenever the user asks for a monthly sales review, revenue recap, category/product breakdown, order audit, or end-of-month closeout for the currently connected Stockroom company.

This skill contains no company-specific figures. Before finalizing numbers or pricing recommendations, read `skill://company-playbook/SKILL.md` (if available) to load the active company's quoted sales targets, product terminology, and sign-off rules.

## Workflow Steps

1. **Confirm active tenant and configuration**
   - Call `list_my_companies` if the user asks which company account is active or what role/tier applies.
   - Call `get_company_settings` to obtain the authoritative reporting currency (`PKR` or `USD`), timezone, default page size, and low-stock threshold.
   - Read `skill://company-playbook/SKILL.md` via `skills/get` and `resources/read` so your recommendations align with this company's sales targets, SKU conventions, and approval workflow.

2. **Collect quantitative sales metrics**
   - Call `get_sales_summary` with `groupBy: "category"` (and `fromDate` / `toDate` in `YYYY-MM-DD` matching the requested month) to render `SalesChart` and gather totals (active order counts exclude cancelled orders; see `skill://monthly-sales-review/references/KPI_FORMULAS.md`).
   - If month-over-month trend context helps, note that the user can switch grouping inside `SalesChart` (`category`, `product`, or `month`) or call `get_sales_summary` with `groupBy: "month"`.

3. **Inspect recent or anomalous orders**
   - Call `list_orders` with the active company's default page size (up to `50`) to render `OrdersTable`.
   - Follow `nextCursor` while `hasMore` is `true` if auditing every order in the period.
   - Call `get_order` only for specific flagged, cancelled, or unusually large order IDs rather than fetching every order individually.

4. **Verify commercial policies and catalog fit**
   - Whenever evaluating introductory discounts, volume rebates, opened/unopened returns, or dispatch SLAs, call `search_sales_policy` and quote exact `documentId:line` citations. If `abstained` is `true`, state explicitly that the company's policy documents do not cover the rule and defer to manager sign-off.
   - When the user describes product needs without knowing exact SKUs, call `find_products` (hybrid semantic + lexical search) and inspect only returned tenant SKUs.

5. **Draft follow-up orders safely**
   - If the review leads to placing a new replenishment or customer order and the user did not supply exact `customerId` and line-item quantities, call `open_order_form` so the user can review active customers and catalog prices inside `OrderForm`.
   - Call `create_order` only once `customerId` and exact positive integer `items` (`productId`, `quantity`) are confirmed.

## Required Report Structure

Present the review using these four concise sections:
1. **Executive Summary**: Active company tier/currency, date range, total active orders, total units, total revenue vs. company playbook target, and cancelled-order count observed.
2. **Category & Product Performance**: Top categories/SKUs and average order value (per `references/KPI_FORMULAS.md`).
3. **Policy & Operational Exceptions**: Any cancelled/high-value orders, discount/return rules cited by `documentId:line`, or explicit abstentions where policies do not apply.
4. **Next Actions**: Concrete steps tied to the active company's quoted sign-off rules (never invent unverified rules or cross-company benchmarks).
