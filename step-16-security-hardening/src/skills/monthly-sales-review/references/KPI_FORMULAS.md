# Stockroom Monthly Sales KPI Reference

Definitions used across `get_sales_summary`, `list_orders`, and `SalesChart`:

- **Active Order**: Any order whose `status` is `pending`, `confirmed`, `shipped`, or `delivered`. Orders with `status = "cancelled"` are excluded from `get_sales_summary` revenue and unit totals.
- **Order Total**: Exact sum of `quantity * unit_price` across `order_items` for the order, locked at order creation time in the company's configured currency (`company_settings.currency`).
- **Average Order Value (AOV)**: `totalRevenue / orderCount` across active orders in the reporting window (`0` when `orderCount = 0`).
- **Fulfillment Rate**: `(shippedCount + deliveredCount) / totalNonCancelledCount` when auditing order statuses from `list_orders`.
- **Policy Abstention Threshold**: `search_sales_policy` and `find_products` enforce the server's `SIMILARITY_THRESHOLD` (default `0.58`) over `@cf/baai/bge-m3` 1,024-dimensional embeddings. Never infer policy percentages below threshold.
