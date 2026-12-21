import { useMemo, useState } from "react";
import { formatCount, formatMoney, useMcpWidget } from "./useMcpWidget.js";
import { WidgetShell } from "./widget-chrome.js";

type OrderStatus = "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";

interface OrderSummaryRow {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerCity: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: number;
}

interface OrdersPagePayload {
  orders: OrderSummaryRow[];
  nextCursor: string | null;
  hasMore: boolean;
  currency?: string;
  orgId?: string;
  tier?: string;
}

interface OrderDetail {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerEmail: string;
  customerCity: string;
  note?: string | null;
  totalUnits: number;
  orderTotal: number;
  items: Array<{
    lineNo: number;
    productId: string;
    sku: string;
    productName: string;
    categoryName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }>;
}

type SortColumn = "orderId" | "orderDate" | "customerName" | "status" | "totalUnits" | "orderTotal";
type SortDirection = "ascending" | "descending";

const COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

const SORT_LABELS: Record<SortColumn, string> = {
  orderId: "Order ID",
  orderDate: "Date",
  customerName: "Customer",
  status: "Status",
  totalUnits: "Units",
  orderTotal: "Total",
};

export function OrdersTableApp() {
  const widget = useMcpWidget<OrdersPagePayload>("Stockroom Orders Table");
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [pageSize, setPageSize] = useState<number>(10);
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([]);
  const [sortCol, setSortCol] = useState<SortColumn>("orderDate");
  const [sortDir, setSortDir] = useState<SortDirection>("descending");
  const [selectedOrder, setSelectedOrder] = useState<OrderDetail | null>(null);
  const [liveStatus, setLiveStatus] = useState<string>("");

  const currency = widget.data?.currency ?? "PKR";
  const rows = widget.data?.orders ?? [];

  const sortedRows = useMemo(() => {
    const copy = [...rows];
    copy.sort((a, b) => {
      let cmp = 0;
      if (sortCol === "totalUnits" || sortCol === "orderTotal") {
        cmp = a[sortCol] - b[sortCol];
      } else {
        cmp = COLLATOR.compare(a[sortCol], b[sortCol]);
      }
      return sortDir === "ascending" ? cmp : -cmp;
    });
    return copy;
  }, [rows, sortCol, sortDir]);

  const loadPage = async (opts: {
    status: string;
    limit: number;
    cursor: string | null;
    nextStack: Array<string | null>;
  }) => {
    const args: Record<string, unknown> = { limit: opts.limit };
    if (opts.status) args.status = opts.status;
    if (opts.cursor) args.cursor = opts.cursor;
    const res = await widget.runServerTool<OrdersPagePayload>("list_orders", args);
    if (res.ok) {
      widget.setData(res.data);
      setCursorStack(opts.nextStack);
      setSelectedOrder(null);
      setLiveStatus(`Loaded ${res.data.orders.length} order(s).`);
    }
  };

  const toggleSort = (col: SortColumn) => {
    const nextDir: SortDirection =
      sortCol === col && sortDir === "ascending" ? "descending" : "ascending";
    setSortCol(col);
    setSortDir(nextDir);
    setLiveStatus(`Sorted by ${SORT_LABELS[col]} (${nextDir}).`);
  };

  const inspectOrder = async (orderId: string) => {
    const res = await widget.runServerTool<{ order: OrderDetail }>("get_order", { id: orderId });
    if (res.ok && res.data.order) {
      setSelectedOrder(res.data.order);
      setLiveStatus(`Loaded line items for ${orderId}.`);
    }
  };

  const renderSortIndicator = (col: SortColumn) => {
    if (sortCol !== col) return " ↕";
    return sortDir === "ascending" ? " ↑" : " ↓";
  };

  const currentCursor = cursorStack.at(-1) ?? null;

  return (
    <WidgetShell
      title="Sales Orders"
      subtitle="Tenant-scoped orders ordered newest first. Click any column to sort or inspect line items."
      orgId={widget.data?.orgId}
      tier={widget.data?.tier}
      currency={currency}
      isConnected={widget.isConnected}
      connectError={widget.connectError}
      toolError={widget.toolError}
      loadingLabel="Loading company orders…"
      hasData={widget.data !== null}
    >
      <div className="sr-sr-only" role="status" aria-live="polite">
        {liveStatus}
      </div>

      <section className="sr-toolbar" aria-label="Order filters">
        <div style={{ minWidth: 150, flex: "1 1 150px" }}>
          <label className="sr-label" htmlFor="orders-status-filter">
            Status
          </label>
          <select
            id="orders-status-filter"
            className="sr-select"
            value={statusFilter}
            disabled={widget.busy}
            onChange={(e) => {
              const nextStatus = e.target.value;
              setStatusFilter(nextStatus);
              void loadPage({ status: nextStatus, limit: pageSize, cursor: null, nextStack: [] });
            }}
          >
            <option value="">All statuses</option>
            <option value="pending">Pending</option>
            <option value="confirmed">Confirmed</option>
            <option value="shipped">Shipped</option>
            <option value="delivered">Delivered</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </div>

        <div style={{ width: 110 }}>
          <label className="sr-label" htmlFor="orders-limit-select">
            Page size
          </label>
          <select
            id="orders-limit-select"
            className="sr-select"
            value={String(pageSize)}
            disabled={widget.busy}
            onChange={(e) => {
              const nextLimit = Number(e.target.value) || 10;
              setPageSize(nextLimit);
              void loadPage({ status: statusFilter, limit: nextLimit, cursor: null, nextStack: [] });
            }}
          >
            <option value="5">5 rows</option>
            <option value="10">10 rows</option>
            <option value="25">25 rows</option>
          </select>
        </div>

        <button
          type="button"
          className="sr-btn"
          disabled={widget.busy}
          onClick={() =>
            void loadPage({
              status: statusFilter,
              limit: pageSize,
              cursor: currentCursor,
              nextStack: cursorStack,
            })
          }
        >
          {widget.busy ? "Loading…" : "Refresh"}
        </button>
      </section>

      <div className="sr-table-wrap" tabIndex={0} role="region" aria-labelledby="orders-caption">
        <table className="sr-table sr-responsive-table">
          <caption id="orders-caption">
            Page {cursorStack.length + 1} · Showing {sortedRows.length} order(s)
            {statusFilter ? ` · Filtered by ${statusFilter}` : ""}
          </caption>
          <thead>
            <tr>
              <th scope="col" aria-sort={sortCol === "orderId" ? sortDir : "none"}>
                <button type="button" className="sr-sort-btn" onClick={() => toggleSort("orderId")}>
                  Order{renderSortIndicator("orderId")}
                </button>
              </th>
              <th scope="col" aria-sort={sortCol === "orderDate" ? sortDir : "none"}>
                <button type="button" className="sr-sort-btn" onClick={() => toggleSort("orderDate")}>
                  Date{renderSortIndicator("orderDate")}
                </button>
              </th>
              <th scope="col" aria-sort={sortCol === "customerName" ? sortDir : "none"}>
                <button
                  type="button"
                  className="sr-sort-btn"
                  onClick={() => toggleSort("customerName")}
                >
                  Customer{renderSortIndicator("customerName")}
                </button>
              </th>
              <th scope="col" aria-sort={sortCol === "status" ? sortDir : "none"}>
                <button type="button" className="sr-sort-btn" onClick={() => toggleSort("status")}>
                  Status{renderSortIndicator("status")}
                </button>
              </th>
              <th scope="col" className="sr-num" aria-sort={sortCol === "totalUnits" ? sortDir : "none"}>
                <button type="button" className="sr-sort-btn" onClick={() => toggleSort("totalUnits")}>
                  Units{renderSortIndicator("totalUnits")}
                </button>
              </th>
              <th scope="col" className="sr-num" aria-sort={sortCol === "orderTotal" ? sortDir : "none"}>
                <button type="button" className="sr-sort-btn" onClick={() => toggleSort("orderTotal")}>
                  Total{renderSortIndicator("orderTotal")}
                </button>
              </th>
              <th scope="col">Details</th>
            </tr>
          </thead>
          <tbody>
            {sortedRows.length === 0 ? (
              <tr>
                <td colSpan={7} style={{ textAlign: "center", padding: "20px 12px" }}>
                  No orders matched your current filter for this company.
                </td>
              </tr>
            ) : (
              sortedRows.map((row) => {
                const isSelected = selectedOrder?.orderId === row.orderId;
                return (
                  <tr key={row.orderId}>
                    <td data-label="Order" className="sr-mono">
                      <strong>{row.orderId}</strong>
                    </td>
                    <td data-label="Date">{row.orderDate}</td>
                    <td data-label="Customer">
                      <div>{row.customerName}</div>
                      <div className="sr-subtitle">{row.customerCity}</div>
                    </td>
                    <td data-label="Status">
                      <span className={`sr-badge sr-badge-${row.status}`}>{row.status}</span>
                    </td>
                    <td data-label="Units" className="sr-num">
                      {formatCount(row.totalUnits)} ({row.lineCount})
                    </td>
                    <td data-label="Total" className="sr-num">
                      {formatMoney(row.orderTotal, currency)}
                    </td>
                    <td data-label="Details">
                      <button
                        type="button"
                        className={`sr-btn ${isSelected ? "sr-btn-active" : ""}`}
                        disabled={widget.busy}
                        onClick={() =>
                          isSelected ? setSelectedOrder(null) : void inspectOrder(row.orderId)
                        }
                      >
                        {isSelected ? "Hide" : "Inspect"}
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <div
        className="sr-header"
        style={{ alignItems: "center" }}
        aria-label="Pagination controls"
      >
        <span className="sr-subtitle">
          Page {cursorStack.length + 1}
          {widget.data?.hasMore ? " · More orders available" : " · End of list"}
        </span>
        <div className="sr-pill-row">
          <button
            type="button"
            className="sr-btn"
            disabled={widget.busy || cursorStack.length === 0}
            onClick={() => {
              const prevStack = cursorStack.slice(0, -1);
              const prevCursor = prevStack.at(-1) ?? null;
              void loadPage({
                status: statusFilter,
                limit: pageSize,
                cursor: prevCursor,
                nextStack: prevStack,
              });
            }}
          >
            Previous
          </button>
          <button
            type="button"
            className="sr-btn sr-btn-primary"
            disabled={widget.busy || !widget.data?.hasMore || !widget.data?.nextCursor}
            onClick={() => {
              const nextCursor = widget.data?.nextCursor ?? null;
              if (!nextCursor) return;
              void loadPage({
                status: statusFilter,
                limit: pageSize,
                cursor: nextCursor,
                nextStack: [...cursorStack, nextCursor],
              });
            }}
          >
            Next page
          </button>
        </div>
      </div>

      {selectedOrder ? (
        <section className="sr-card" aria-label={`Order detail ${selectedOrder.orderId}`}>
          <div className="sr-header" style={{ marginBottom: 8 }}>
            <div>
              <h2 className="sr-title">
                <span className="sr-mono">{selectedOrder.orderId}</span> · {selectedOrder.customerName}
              </h2>
              <p className="sr-subtitle">
                {selectedOrder.customerEmail} · {selectedOrder.customerCity} · {selectedOrder.orderDate}
              </p>
              {selectedOrder.note ? (
                <p className="sr-subtitle">Order note (untrusted data): {selectedOrder.note}</p>
              ) : null}
            </div>
            <button type="button" className="sr-btn" onClick={() => setSelectedOrder(null)}>
              Close
            </button>
          </div>
          <div className="sr-table-wrap">
            <table className="sr-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">SKU</th>
                  <th scope="col">Product</th>
                  <th scope="col">Category</th>
                  <th scope="col" className="sr-num">
                    Qty
                  </th>
                  <th scope="col" className="sr-num">
                    Unit Price
                  </th>
                  <th scope="col" className="sr-num">
                    Line Total
                  </th>
                </tr>
              </thead>
              <tbody>
                {selectedOrder.items.map((item) => (
                  <tr key={item.lineNo}>
                    <td>{item.lineNo}</td>
                    <td className="sr-mono">{item.sku}</td>
                    <td>{item.productName}</td>
                    <td>{item.categoryName}</td>
                    <td className="sr-num">{formatCount(item.quantity)}</td>
                    <td className="sr-num">{formatMoney(item.unitPrice, currency)}</td>
                    <td className="sr-num">
                      <strong>{formatMoney(item.lineTotal, currency)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" colSpan={4}>
                    Total
                  </th>
                  <td className="sr-num">
                    <strong>{formatCount(selectedOrder.totalUnits)}</strong>
                  </td>
                  <td />
                  <td className="sr-num">
                    <strong>{formatMoney(selectedOrder.orderTotal, currency)}</strong>
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      ) : null}
    </WidgetShell>
  );
}
