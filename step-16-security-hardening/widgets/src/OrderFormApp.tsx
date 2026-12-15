import { type FormEvent, useEffect, useState } from "react";
import { formatCount, formatMoney, useMcpWidget } from "./useMcpWidget.js";
import { WidgetShell } from "./widget-chrome.js";

type CreatableStatus = "pending" | "confirmed" | "shipped" | "delivered";

interface CustomerOption {
  customerId: string;
  name: string;
  city: string;
}

interface ProductOption {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  unitPrice: number;
}

interface OrderFormOpenPayload {
  mode: "create";
  orgId: string;
  tier: string;
  currency: string;
  customers: CustomerOption[];
  products: ProductOption[];
  prefill?: {
    customerId?: string;
    productId?: string;
    quantity?: number;
  };
}

interface CreatedOrderDetail {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  customerEmail: string;
  customerCity: string;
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

interface OrderCreatedPayload {
  order: CreatedOrderDetail;
  orgId?: string;
  tier?: string;
  currency?: string;
}

type OrderWidgetPayload = OrderFormOpenPayload | OrderCreatedPayload;

interface DraftLine {
  id: string;
  productId: string;
  quantity: string;
}

function isCreatedPayload(payload: OrderWidgetPayload | null): payload is OrderCreatedPayload {
  return Boolean(payload && "order" in payload && payload.order);
}

function isOpenPayload(payload: OrderWidgetPayload | null): payload is OrderFormOpenPayload {
  return Boolean(payload && "customers" in payload && "products" in payload);
}

function makeLine(productId: string, quantity = 1): DraftLine {
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return { id, productId, quantity: String(quantity) };
}

export function OrderFormApp() {
  const widget = useMcpWidget<OrderWidgetPayload>("Stockroom Order Form");
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [status, setStatus] = useState<CreatableStatus>("confirmed");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [submitAttempted, setSubmitAttempted] = useState(false);

  useEffect(() => {
    if (!isOpenPayload(widget.data)) return;
    const { customers, products, prefill } = widget.data;
    const defaultCustomer =
      customers.find((c) => c.customerId === prefill?.customerId)?.customerId ??
      customers[0]?.customerId ??
      "";
    const defaultProduct =
      products.find(
        (p) => p.productId === prefill?.productId || p.sku === prefill?.productId,
      )?.productId ??
      products[0]?.productId ??
      "";
    setCustomerId(defaultCustomer);
    setOrderDate(new Date().toISOString().slice(0, 10));
    setStatus("confirmed");
    setLines([makeLine(defaultProduct, prefill?.quantity ?? 1)]);
    setTouched({});
    setSubmitAttempted(false);
  }, [widget.data]);

  const currency = widget.data?.currency ?? "PKR";
  const createdOrder = isCreatedPayload(widget.data) ? widget.data.order : null;
  const openPayload = isOpenPayload(widget.data) ? widget.data : null;

  const markTouched = (field: string) => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };

  const productMap = new Map((openPayload?.products ?? []).map((p) => [p.productId, p]));

  const customerErr = !customerId.trim() ? "Select a customer from your active company." : "";
  const dateErr =
    orderDate && !/^\d{4}-\d{2}-\d{2}$/.test(orderDate)
      ? "Enter a valid YYYY-MM-DD date."
      : "";

  const lineErrors = lines.map((line) => {
    const qtyNum = Number(line.quantity);
    const prodErr = !line.productId || !productMap.has(line.productId) ? "Select an active product." : "";
    const qtyErr =
      !line.quantity.trim() || !Number.isInteger(qtyNum) || qtyNum < 1 || qtyNum > 100000
        ? "Enter a whole number between 1 and 100,000."
        : "";
    return { prodErr, qtyErr, qtyNum: Number.isInteger(qtyNum) && qtyNum > 0 ? qtyNum : 0 };
  });

  const hasFormErrors =
    Boolean(customerErr || dateErr) ||
    lines.length === 0 ||
    lineErrors.some((e) => Boolean(e.prodErr || e.qtyErr));

  const estimatedTotal = lines.reduce((sum, line, idx) => {
    const prod = productMap.get(line.productId);
    const qty = lineErrors[idx]?.qtyNum ?? 0;
    return sum + (prod ? prod.unitPrice * qty : 0);
  }, 0);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitAttempted(true);
    if (hasFormErrors) return;

    const items = lines.map((line, idx) => ({
      productId: line.productId,
      quantity: lineErrors[idx]!.qtyNum,
    }));

    const res = await widget.runServerTool<OrderCreatedPayload>("create_order", {
      customerId,
      orderDate: orderDate || undefined,
      status,
      items,
    });
    if (res.ok && res.data.order) {
      widget.setData({
        ...res.data,
        orgId: res.data.orgId ?? openPayload?.orgId,
        tier: res.data.tier ?? openPayload?.tier,
        currency: res.data.currency ?? currency,
      });
      if (widget.app?.updateModelContext) {
        void widget.app
          .updateModelContext({
            content: [
              {
                type: "text",
                text: `User submitted OrderForm and created order ${res.data.order.orderId} for ${res.data.order.customerName} (${formatMoney(res.data.order.orderTotal, currency)}).`,
              },
            ],
          })
          .catch(() => {});
      }
    }
  };

  const resetFormFromServer = async () => {
    const res = await widget.runServerTool<OrderFormOpenPayload>("open_order_form", {});
    if (res.ok) {
      widget.setData(res.data);
    }
  };

  return (
    <WidgetShell
      title={createdOrder ? "Order Created" : "New Sales Order"}
      subtitle={
        createdOrder
          ? "Saved transactionally in PostgreSQL under your company's Forced RLS policy."
          : "Choose an active company customer and catalog products. Authoritative pricing runs server-side."
      }
      orgId={widget.data?.orgId}
      tier={widget.data?.tier}
      currency={currency}
      isConnected={widget.isConnected}
      connectError={widget.connectError}
      toolError={widget.toolError}
      loadingLabel="Loading company customers and products…"
      hasData={widget.data !== null}
    >
      {createdOrder ? (
        <section className="sr-card" aria-label="Created order confirmation">
          <div className="sr-banner sr-banner-success" style={{ marginBottom: 12 }}>
            Order <strong className="sr-mono">{createdOrder.orderId}</strong> created for{" "}
            <strong>{createdOrder.customerName}</strong> ({createdOrder.customerCity}) — Total{" "}
            <strong>{formatMoney(createdOrder.orderTotal, currency)}</strong>
          </div>

          <div className="sr-table-wrap" style={{ marginBottom: 12 }}>
            <table className="sr-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">SKU</th>
                  <th scope="col">Product</th>
                  <th scope="col" className="sr-num">
                    Qty
                  </th>
                  <th scope="col" className="sr-num">
                    Unit Price
                  </th>
                  <th scope="col" className="sr-num">
                    Subtotal
                  </th>
                </tr>
              </thead>
              <tbody>
                {createdOrder.items.map((item) => (
                  <tr key={item.lineNo}>
                    <td>{item.lineNo}</td>
                    <td className="sr-mono">{item.sku}</td>
                    <td>{item.productName}</td>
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
                  <th scope="row" colSpan={3}>
                    Status: <span className={`sr-badge sr-badge-${createdOrder.status}`}>{createdOrder.status}</span>
                  </th>
                  <td className="sr-num">
                    <strong>{formatCount(createdOrder.totalUnits)}</strong>
                  </td>
                  <td />
                  <td className="sr-num">
                    <strong>{formatMoney(createdOrder.orderTotal, currency)}</strong>
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>

          <button
            type="button"
            className="sr-btn sr-btn-primary"
            disabled={widget.busy}
            onClick={() => void resetFormFromServer()}
          >
            {widget.busy ? "Loading form…" : "Create another order"}
          </button>
        </section>
      ) : openPayload ? (
        openPayload.customers.length === 0 || openPayload.products.length === 0 ? (
          <div className="sr-banner sr-banner-info">
            Your active company needs at least one customer and one active catalog product before creating a sales order.
          </div>
        ) : (
          <form className="sr-card" noValidate onSubmit={(e) => void handleSubmit(e)}>
            <div style={{ display: "grid", gap: 12 }}>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))",
                  gap: 10,
                }}
              >
                <div className={submitAttempted || touched.customerId ? (customerErr ? "sr-field-invalid" : "") : ""}>
                  <label className="sr-label" htmlFor="order-customer">
                    Customer
                  </label>
                  <p className="sr-hint" id="order-customer-hint">
                    Filtered to your company only ({openPayload.customers.length} available)
                  </p>
                  <select
                    id="order-customer"
                    className="sr-select"
                    required
                    value={customerId}
                    aria-invalid={Boolean((submitAttempted || touched.customerId) && customerErr)}
                    aria-describedby="order-customer-hint order-customer-err"
                    onChange={(e) => {
                      markTouched("customerId");
                      setCustomerId(e.target.value);
                    }}
                    onBlur={() => markTouched("customerId")}
                  >
                    {openPayload.customers.map((c) => (
                      <option key={c.customerId} value={c.customerId}>
                        {c.name} ({c.city})
                      </option>
                    ))}
                  </select>
                  {(submitAttempted || touched.customerId) && customerErr ? (
                    <p id="order-customer-err" className="sr-error-text">
                      {customerErr}
                    </p>
                  ) : null}
                </div>

                <div className={submitAttempted || touched.orderDate ? (dateErr ? "sr-field-invalid" : "") : ""}>
                  <label className="sr-label" htmlFor="order-date">
                    Order Date
                  </label>
                  <p className="sr-hint" id="order-date-hint">
                    Defaults to today UTC
                  </p>
                  <input
                    id="order-date"
                    type="date"
                    className="sr-input"
                    value={orderDate}
                    aria-invalid={Boolean((submitAttempted || touched.orderDate) && dateErr)}
                    aria-describedby="order-date-hint order-date-err"
                    onChange={(e) => {
                      markTouched("orderDate");
                      setOrderDate(e.target.value);
                    }}
                    onBlur={() => markTouched("orderDate")}
                  />
                  {(submitAttempted || touched.orderDate) && dateErr ? (
                    <p id="order-date-err" className="sr-error-text">
                      {dateErr}
                    </p>
                  ) : null}
                </div>

                <div>
                  <label className="sr-label" htmlFor="order-status">
                    Initial Status
                  </label>
                  <p className="sr-hint" id="order-status-hint">
                    Confirmed orders count toward sales totals
                  </p>
                  <select
                    id="order-status"
                    className="sr-select"
                    value={status}
                    aria-describedby="order-status-hint"
                    onChange={(e) => setStatus(e.target.value as CreatableStatus)}
                  >
                    <option value="confirmed">Confirmed</option>
                    <option value="pending">Pending</option>
                    <option value="shipped">Shipped</option>
                    <option value="delivered">Delivered</option>
                  </select>
                </div>
              </div>

              <fieldset
                style={{
                  border: "1px solid var(--sr-border-subtle)",
                  borderRadius: "var(--sr-radius-sm)",
                  padding: 10,
                  margin: 0,
                }}
              >
                <legend style={{ padding: "0 6px", fontWeight: 600, fontSize: 12 }}>
                  Line Items ({lines.length} / 25)
                </legend>

                <div style={{ display: "grid", gap: 10 }}>
                  {lines.map((line, index) => {
                    const err = lineErrors[index]!;
                    const prodKey = `item-${line.id}-product`;
                    const qtyKey = `item-${line.id}-qty`;
                    const showProdErr = Boolean((submitAttempted || touched[prodKey]) && err.prodErr);
                    const showQtyErr = Boolean((submitAttempted || touched[qtyKey]) && err.qtyErr);
                    const selectedProd = productMap.get(line.productId);
                    const lineSubtotal = (selectedProd?.unitPrice ?? 0) * err.qtyNum;

                    return (
                      <div
                        key={line.id}
                        style={{
                          display: "grid",
                          gridTemplateColumns: "minmax(180px, 2fr) minmax(90px, 110px) auto auto",
                          gap: 8,
                          alignItems: "end",
                        }}
                      >
                        <div className={showProdErr ? "sr-field-invalid" : ""}>
                          <label className="sr-label" htmlFor={prodKey}>
                            Product #{index + 1}
                          </label>
                          <select
                            id={prodKey}
                            className="sr-select"
                            required
                            value={line.productId}
                            aria-invalid={showProdErr}
                            onChange={(e) => {
                              markTouched(prodKey);
                              const val = e.target.value;
                              setLines((prev) =>
                                prev.map((l) => (l.id === line.id ? { ...l, productId: val } : l)),
                              );
                            }}
                            onBlur={() => markTouched(prodKey)}
                          >
                            {openPayload.products.map((p) => (
                              <option key={p.productId} value={p.productId}>
                                {p.sku} — {p.name} ({formatMoney(p.unitPrice, currency)})
                              </option>
                            ))}
                          </select>
                          {showProdErr ? <p className="sr-error-text">{err.prodErr}</p> : null}
                        </div>

                        <div className={showQtyErr ? "sr-field-invalid" : ""}>
                          <label className="sr-label" htmlFor={qtyKey}>
                            Quantity
                          </label>
                          <input
                            id={qtyKey}
                            type="number"
                            className="sr-input"
                            min={1}
                            max={100000}
                            step={1}
                            required
                            value={line.quantity}
                            aria-invalid={showQtyErr}
                            onChange={(e) => {
                              markTouched(qtyKey);
                              const val = e.target.value;
                              setLines((prev) =>
                                prev.map((l) => (l.id === line.id ? { ...l, quantity: val } : l)),
                              );
                            }}
                            onBlur={() => markTouched(qtyKey)}
                          />
                          {showQtyErr ? <p className="sr-error-text">{err.qtyErr}</p> : null}
                        </div>

                        <div style={{ paddingBottom: 6, textAlign: "right", minWidth: 96 }}>
                          <div className="sr-hint" style={{ marginBottom: 2 }}>
                            Line total
                          </div>
                          <strong>{formatMoney(lineSubtotal, currency)}</strong>
                        </div>

                        <button
                          type="button"
                          className="sr-btn"
                          disabled={lines.length <= 1 || widget.busy}
                          onClick={() =>
                            setLines((prev) => prev.filter((l) => l.id !== line.id))
                          }
                        >
                          Remove
                        </button>
                      </div>
                    );
                  })}
                </div>

                <div style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="sr-btn"
                    disabled={lines.length >= 25 || widget.busy}
                    onClick={() =>
                      setLines((prev) => [
                        ...prev,
                        makeLine(openPayload.products[0]?.productId ?? "", 1),
                      ])
                    }
                  >
                    + Add line item
                  </button>
                </div>
              </fieldset>

              <div className="sr-header" style={{ alignItems: "center" }}>
                <div>
                  <div className="sr-subtitle">Estimated total (server locks unit price):</div>
                  <strong style={{ fontSize: 17 }}>{formatMoney(estimatedTotal, currency)}</strong>
                </div>

                <button
                  type="submit"
                  className="sr-btn sr-btn-primary"
                  disabled={widget.busy || !widget.isConnected}
                >
                  {widget.busy ? "Creating order…" : "Create sales order"}
                </button>
              </div>
            </div>
          </form>
        )
      ) : null}
    </WidgetShell>
  );
}
