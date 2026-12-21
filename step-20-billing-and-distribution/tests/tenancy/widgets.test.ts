import { maybeHandleLegacyBillingQuery } from "../helpers/billing-sql-stub.js";
import { applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgClientLike, QueryResultRow } from "../../src/db.js";
import { createWorker } from "../../src/index.js";

interface WidgetMemCustomer {
  org_id: string;
  customer_id: string;
  name: string;
  email: string;
  city: string;
}

interface WidgetMemCategory {
  org_id: string;
  category_id: string;
  name: string;
}

interface WidgetMemProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
  category_id: string;
  current_unit_price: number;
  is_active: boolean;
}

interface WidgetMemOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";
}

interface WidgetMemOrderItem {
  org_id: string;
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface WidgetMemSettings {
  org_id: string;
  currency: string;
  timezone: string;
  default_page_size: number;
  low_stock_threshold: number;
  updated_at: string;
}

interface WidgetMemDb {
  customers: WidgetMemCustomer[];
  categories: WidgetMemCategory[];
  products: WidgetMemProduct[];
  orders: WidgetMemOrder[];
  orderItems: WidgetMemOrderItem[];
  settings: WidgetMemSettings[];
}

function createWidgetMemDb(): WidgetMemDb {
  return {
    customers: [],
    categories: [],
    products: [],
    orders: [],
    orderItems: [],
    settings: [],
  };
}

function createWidgetRlsClient(db: WidgetMemDb): PgClientLike {
  let inTx = false;
  let activeTenantId = "";

  const rls = <T extends { org_id: string }>(rows: T[]): T[] =>
    activeTenantId ? rows.filter((r) => r.org_id === activeTenantId) : [];

  return {
    async connect() {},
    async end() {},
    async query<R extends QueryResultRow = QueryResultRow>(
      rawSql: string,
      values: readonly unknown[] = [],
    ): Promise<{ rows: R[]; rowCount: number | null }> {
      const sql = rawSql.replace(/\s+/g, " ").trim();

      if (sql === "BEGIN") {
        inTx = true;
        return { rows: [], rowCount: 0 };
      }
      if (sql === "COMMIT" || sql === "ROLLBACK") {
        inTx = false;
        activeTenantId = "";
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith("SELECT set_config('app.tenant_id'")) {
        activeTenantId = String(values[0] ?? "");
        return { rows: [{ set_config: activeTenantId } as unknown as R], rowCount: 1 };
      }
      if (!inTx) activeTenantId = "";

      // getMonthlySalesAndThresholdInTx
      if (
        sql.includes("COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total_revenue") &&
        sql.includes("to_char(o.order_date, 'YYYY-MM') = $2")
      ) {
        const [orgId, monthFilter] = values as [string, string];
        const matchingOrders = rls(db.orders).filter(
          (o) => o.org_id === orgId && o.order_date.startsWith(monthFilter) && o.status !== "cancelled",
        );
        const orderSet = new Set(matchingOrders.map((o) => o.order_id));
        const totalRevenue = rls(db.orderItems)
          .filter((oi) => oi.org_id === orgId && orderSet.has(oi.order_id))
          .reduce((sum, oi) => sum + oi.quantity * oi.unit_price, 0);
        return {
          rows: [{ total_revenue: totalRevenue, order_count: orderSet.size } as unknown as R],
          rowCount: 1,
        };
      }

      // company_settings read
      if (sql.includes("FROM public.company_settings WHERE org_id = $1")) {
        const [orgId] = values as [string];
        const row = rls(db.settings).find((s) => s.org_id === orgId);
        return {
          rows: row ? [{ monthly_sales_threshold: 100000, ...row } as unknown as R] : [],
          rowCount: row ? 1 : 0,
        };
      }

      // listOrders
      if (sql.includes("FROM public.orders o JOIN public.customers c") && sql.includes("GROUP BY")) {
        const [orgId] = values as [string];
        const limit = Number(values.at(-1) ?? 11);
        const rows = rls(db.orders)
          .filter((o) => o.org_id === orgId)
          .sort((a, b) =>
            a.order_date === b.order_date
              ? b.order_id.localeCompare(a.order_id)
              : b.order_date.localeCompare(a.order_date),
          )
          .slice(0, limit)
          .map((o) => {
            const cust = rls(db.customers).find(
              (c) => c.org_id === orgId && c.customer_id === o.customer_id,
            )!;
            const items = rls(db.orderItems).filter(
              (oi) => oi.org_id === orgId && oi.order_id === o.order_id,
            );
            return {
              order_id: o.order_id,
              order_date: o.order_date,
              status: o.status,
              customer_id: cust.customer_id,
              customer_name: cust.name,
              customer_city: cust.city,
              line_count: items.length,
              total_units: items.reduce((s, x) => s + x.quantity, 0),
              order_total: items.reduce((s, x) => s + x.quantity * x.unit_price, 0),
            };
          });
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      // getOrderById header
      if (
        sql.startsWith("SELECT o.order_id, to_char(o.order_date") &&
        sql.includes("WHERE o.org_id = $1 AND o.order_id = $2")
      ) {
        const [orgId, orderId] = values as [string, string];
        const order = rls(db.orders).find((o) => o.org_id === orgId && o.order_id === orderId);
        if (!order) return { rows: [], rowCount: 0 };
        const cust = rls(db.customers).find(
          (c) => c.org_id === orgId && c.customer_id === order.customer_id,
        )!;
        return {
          rows: [
            {
              order_id: order.order_id,
              order_date: order.order_date,
              status: order.status,
              customer_id: cust.customer_id,
              customer_name: cust.name,
              customer_email: cust.email,
              customer_city: cust.city,
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }

      // getOrderById line items
      if (sql.includes("FROM public.order_items oi JOIN public.products p")) {
        const [orgId, orderId] = values as [string, string];
        const rows = rls(db.orderItems)
          .filter((oi) => oi.org_id === orgId && oi.order_id === orderId)
          .sort((a, b) => a.line_no - b.line_no)
          .map((oi) => {
            const p = rls(db.products).find(
              (prod) => prod.org_id === orgId && prod.product_id === oi.product_id,
            )!;
            const cat = rls(db.categories).find(
              (c) => c.org_id === orgId && c.category_id === p.category_id,
            )!;
            return {
              line_no: oi.line_no,
              product_id: p.product_id,
              sku: p.sku,
              product_name: p.name,
              category_name: cat.name,
              quantity: oi.quantity,
              unit_price: oi.unit_price,
            };
          });
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      // getSalesSummary grouped query
      if (sql.includes("AS group_key") && sql.includes("FROM public.orders o")) {
        const [orgId] = values as [string];
        const byGroup = new Map<
          string,
          { key: string; label: string; orders: Set<string>; units: number; revenue: number }
        >();
        for (const order of rls(db.orders)) {
          if (order.org_id !== orgId || order.status === "cancelled") continue;
          for (const oi of rls(db.orderItems)) {
            if (oi.org_id !== orgId || oi.order_id !== order.order_id) continue;
            const p = rls(db.products).find(
              (pr) => pr.org_id === orgId && pr.product_id === oi.product_id,
            )!;
            const cat = rls(db.categories).find(
              (c) => c.org_id === orgId && c.category_id === p.category_id,
            )!;
            let key = cat.category_id;
            let label = cat.name;
            if (sql.includes("p.sku AS group_key")) {
              key = p.sku;
              label = p.name;
            } else if (sql.includes("date_trunc('month'")) {
              key = order.order_date.slice(0, 7);
              label = key;
            }
            const entry = byGroup.get(key) ?? {
              key,
              label,
              orders: new Set<string>(),
              units: 0,
              revenue: 0,
            };
            entry.orders.add(order.order_id);
            entry.units += oi.quantity;
            entry.revenue += oi.quantity * oi.unit_price;
            byGroup.set(key, entry);
          }
        }
        const rows = [...byGroup.values()]
          .sort((a, b) => b.revenue - a.revenue)
          .map((e) => ({
            group_key: e.key,
            group_label: e.label,
            order_count: e.orders.size,
            total_units: e.units,
            total_revenue: e.revenue,
          }));
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      // getSalesSummary totals query
      if (sql.startsWith("SELECT COUNT(DISTINCT o.order_id) AS order_count")) {
        const [orgId] = values as [string];
        const orderSet = new Set<string>();
        let totalUnits = 0;
        let totalRevenue = 0;
        for (const order of rls(db.orders)) {
          if (order.org_id !== orgId || order.status === "cancelled") continue;
          for (const oi of rls(db.orderItems)) {
            if (oi.org_id !== orgId || oi.order_id !== order.order_id) continue;
            orderSet.add(order.order_id);
            totalUnits += oi.quantity;
            totalRevenue += oi.quantity * oi.unit_price;
          }
        }
        return {
          rows: [
            {
              order_count: orderSet.size,
              total_units: totalUnits,
              total_revenue: totalRevenue,
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }

      // getOrderFormContext: customers list
      if (sql.startsWith("SELECT customer_id, name, city FROM public.customers")) {
        const [orgId] = values as [string];
        const rows = rls(db.customers)
          .filter((c) => c.org_id === orgId)
          .sort((a, b) => a.name.localeCompare(b.name));
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      // getOrderFormContext: active products list
      if (sql.includes("FROM public.products p JOIN public.categories cat") && sql.includes("p.is_active = true")) {
        const [orgId] = values as [string];
        const rows = rls(db.products)
          .filter((p) => p.org_id === orgId && p.is_active)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((p) => {
            const cat = rls(db.categories).find(
              (c) => c.org_id === orgId && c.category_id === p.category_id,
            )!;
            return {
              product_id: p.product_id,
              sku: p.sku,
              name: p.name,
              category_name: cat.name,
              current_unit_price: p.current_unit_price,
            };
          });
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      // createOrder: verify customer
      if (sql.startsWith("SELECT customer_id FROM public.customers WHERE org_id = $1 AND customer_id = $2")) {
        const [orgId, customerId] = values as [string, string];
        const row = rls(db.customers).find((c) => c.org_id === orgId && c.customer_id === customerId);
        return { rows: row ? [{ customer_id: row.customer_id } as unknown as R] : [], rowCount: row ? 1 : 0 };
      }

      // createOrder: verify products
      if (sql.startsWith("SELECT product_id, current_unit_price, is_active FROM public.products")) {
        const [orgId, productIds] = values as [string, string[]];
        const idSet = new Set(productIds);
        const rows = rls(db.products)
          .filter((p) => p.org_id === orgId && idSet.has(p.product_id))
          .map((p) => ({
            product_id: p.product_id,
            current_unit_price: p.current_unit_price,
            is_active: p.is_active,
          }));
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      // createOrder inserts
      if (sql.startsWith("INSERT INTO public.orders ")) {
        const [orgId, orderId, customerId, orderDate, status] = values as [
          string,
          string,
          string,
          string,
          WidgetMemOrder["status"],
        ];
        if (!activeTenantId || activeTenantId !== orgId) {
          throw new Error("RLS insert denied");
        }
        db.orders.push({
          org_id: orgId,
          order_id: orderId,
          customer_id: customerId,
          order_date: orderDate,
          status,
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.startsWith("INSERT INTO public.order_items ")) {
        const [orgId, orderId, lineNo, productId, quantity, unitPrice] = values as [
          string,
          string,
          number,
          string,
          number,
          number,
        ];
        if (!activeTenantId || activeTenantId !== orgId) {
          throw new Error("RLS insert denied");
        }
        db.orderItems.push({
          org_id: orgId,
          order_id: orderId,
          line_no: lineNo,
          product_id: productId,
          quantity,
          unit_price: unitPrice,
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("public.tool_audit_log")) {
        return { rows: [], rowCount: 0 };
      }

      const billingHandled = maybeHandleLegacyBillingQuery<R>(sql, activeTenantId);
      if (billingHandled) return billingHandled;

      throw new Error(`Unhandled SQL in widget test simulator: ${sql}`);
    },
  };
}

function toBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function signUpAndGetToken(
  worker: ExportedHandler<Env>,
  email: string,
  name: string,
): Promise<{ userId: string; orgId: string; accessToken: string }> {
  const ctx = createExecutionContext();
  const signUpRes = await worker.fetch!(
    new Request("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, email, password: "Password123!" }),
    }),
    env,
    ctx,
  );
  expect(signUpRes.status).toBe(200);
  const { user } = (await signUpRes.json()) as { user: { id: string } };
  const cookie = (signUpRes.headers.get("set-cookie") ?? "").split(";")[0]!;

  const memberRow = await env.AUTH_DB.prepare(
    `SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1`,
  )
    .bind(user.id)
    .first<{ organizationId: string }>();
  const orgId = memberRow!.organizationId;

  const regRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example/cb"],
        client_name: "WidgetsTestClient",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
    env,
    ctx,
  );
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };

  const verifier = `v-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challenge = toBase64Url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );

  const authUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", "https://client.example/cb");
  authUrl.searchParams.set("scope", "openid profile email sales:read sales:write");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "http://localhost/mcp");
  authUrl.searchParams.set("state", "wg");

  const authRes = await worker.fetch!(
    new Request(authUrl.toString(), { headers: { cookie }, redirect: "manual" }),
    env,
    ctx,
  );
  const loc = new URL(authRes.headers.get("location")!, "http://localhost");
  const allowed = new Set(["sig", "ba_param", ...loc.searchParams.getAll("ba_param")]);
  const oauthQuery = new URLSearchParams();
  for (const [k, v] of loc.searchParams.entries()) if (allowed.has(k)) oauthQuery.append(k, v);

  const consentRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie },
      body: JSON.stringify({ accept: true, oauth_query: oauthQuery.toString() }),
    }),
    env,
    ctx,
  );
  const consentBody = (await consentRes.json()) as { url: string };
  const code = new URL(consentBody.url).searchParams.get("code")!;

  const tokRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://client.example/cb",
        client_id: clientId,
        code_verifier: verifier,
        resource: "http://localhost/mcp",
      }).toString(),
    }),
    env,
    ctx,
  );
  const { access_token } = (await tokRes.json()) as { access_token: string };
  return { userId: user.id, orgId, accessToken: access_token };
}

async function mcpRpc<T = Record<string, unknown>>(
  worker: ExportedHandler<Env>,
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; result: T }> {
  const ctx = createExecutionContext();
  const res = await worker.fetch!(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
    ctx,
  );
  const text = await res.text();
  const payload = text.startsWith("event:")
    ? JSON.parse(text.split(/\r?\n/).find((l) => l.startsWith("data: "))!.slice(6))
    : JSON.parse(text);
  return { status: res.status, result: payload.result as T };
}

describe("Step 09 Generative UI MCP Apps & Tenant Isolation", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS ?? []);
  });

  beforeEach(async () => {
    await env.AUTH_DB.exec(
      `DELETE FROM "oauthAccessToken"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthConsent"; DELETE FROM "oauthClient"; DELETE FROM "invitation"; DELETE FROM "member"; DELETE FROM "session"; DELETE FROM "account"; DELETE FROM "tenants"; DELETE FROM "organization"; DELETE FROM "user";`,
    );
  });

  it("reports Step 20 metadata on /health", async () => {
    const worker = createWorker();
    const res = await worker.fetch!(new Request("http://localhost/health"), env, createExecutionContext());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      step: "20",
      worker: "learn-mcp-step-20",
      environment: "production",
    });
  });

  it("exposes standard ui:// widget metadata, single-file CSP-safe HTML, and no client-specific APIs", async () => {
    const sharedDb = createWidgetMemDb();
    const worker = createWorker({
      createClient: () => createWidgetRlsClient(sharedDb),
    });

    const user = await signUpAndGetToken(worker, "ui-meta@example.invalid", "UI Inspector");

    const toolsRes = await mcpRpc<{
      tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }>;
    }>(worker, user.accessToken, "tools/list");
    expect(toolsRes.status).toBe(200);

    const byName = new Map(toolsRes.result.tools.map((t) => [t.name, t]));
    expect(byName.get("get_sales_dashboard")?._meta?.ui?.resourceUri).toBe("ui://stockroom/kpi-summary.html");
    expect(byName.get("get_sales_forecast")?._meta?.ui?.resourceUri).toBe("ui://stockroom/kpi-summary.html");
    expect(byName.get("get_my_plan")?._meta?.ui?.resourceUri).toBe("ui://stockroom/plan-usage.html");
    expect(byName.get("list_orders")?._meta?.ui?.resourceUri).toBe("ui://stockroom/orders-table.html");
    expect(byName.get("get_sales_summary")?._meta?.ui?.resourceUri).toBe("ui://stockroom/sales-chart.html");
    expect(byName.get("open_order_form")?._meta?.ui?.resourceUri).toBe("ui://stockroom/order-form.html");
    expect(byName.get("create_order")?._meta?.ui?.resourceUri).toBe("ui://stockroom/order-form.html");
    expect(byName.get("generate_sales_report")?._meta?.ui?.resourceUri).toBe("ui://stockroom/task-status.html");
    expect(byName.get("get_report_status")?._meta?.ui?.resourceUri).toBe("ui://stockroom/task-status.html");

    const resList = await mcpRpc<{
      resources: Array<{ uri: string; mimeType: string }>;
    }>(worker, user.accessToken, "resources/list");
    const uris = resList.result.resources.map((r) => r.uri);
    expect(uris).toContain("ui://stockroom/kpi-summary.html");
    expect(uris).toContain("ui://stockroom/orders-table.html");
    expect(uris).toContain("ui://stockroom/sales-chart.html");
    expect(uris).toContain("ui://stockroom/order-form.html");
    expect(uris).toContain("ui://stockroom/task-status.html");

    for (const uri of [
      "ui://stockroom/kpi-summary.html",
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/order-form.html",
      "ui://stockroom/task-status.html",
    ]) {
      const readRes = await mcpRpc<{
        contents: Array<{
          uri: string;
          mimeType: string;
          text: string;
          _meta?: { ui?: { csp?: Record<string, unknown>; prefersBorder?: boolean } };
        }>;
      }>(worker, user.accessToken, "resources/read", { uri });

      const item = readRes.result.contents[0]!;
      expect(item.uri).toBe(uri);
      expect(item.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(item._meta?.ui?.prefersBorder).toBe(true);
      expect(item._meta?.ui?.csp).toEqual({});
      expect(item.text).toContain('name="color-scheme"');
      expect(item.text).toContain("<script");
      // Strictly standard MCP Apps API — zero client-only globals or external CDN scripts.
      expect(item.text).not.toMatch(/window\.openai/i);
      expect(item.text).not.toMatch(/<(script|link)\b[^>]*(src|href)\s*=\s*["']https?:\/\//i);
      // Zero hardcoded tenant IDs baked into client bundles.
      expect(item.text).not.toContain("org-shared-bazaar");
      expect(item.text).not.toContain("org-ent-crescent");
    }
  });

  it("isolates widget data, get_order drill-down, sales chart switches, and order form submissions across tenants", async () => {
    const sharedDb = createWidgetMemDb();
    const enterpriseDb = createWidgetMemDb();

    const worker = createWorker({
      createClient: (conn) =>
        createWidgetRlsClient(conn.includes("stockroom_enterprise") ? enterpriseDb : sharedDb),
    });

    const alpha = await signUpAndGetToken(worker, "widget-alpha@example.invalid", "Alpha Ops");
    const beta = await signUpAndGetToken(worker, "widget-beta@example.invalid", "Beta Ent");

    await env.AUTH_DB.prepare(
      `UPDATE "tenants" SET "tier" = 'enterprise', "db_binding" = 'HYPERDRIVE_ENTERPRISE' WHERE "org_id" = ?1`,
    )
      .bind(beta.orgId)
      .run();

    // Seed isolated tenant settings, categories, customers, products, and orders.
    sharedDb.settings.push({
      org_id: alpha.orgId,
      currency: "PKR",
      timezone: "Asia/Karachi",
      default_page_size: 10,
      low_stock_threshold: 25,
      updated_at: "2026-12-10T00:00:00Z",
    });
    sharedDb.categories.push({ org_id: alpha.orgId, category_id: "CAT-OIL", name: "Oils & Ghee" });
    sharedDb.customers.push({
      org_id: alpha.orgId,
      customer_id: "CUST-ALPHA",
      name: "Karachi Foods",
      email: "buyer@karachifoods.invalid",
      city: "Karachi",
    });
    sharedDb.products.push(
      {
        org_id: alpha.orgId,
        product_id: "OIL-5L",
        sku: "OIL-5L",
        name: "Cooking Oil 5L",
        category_id: "CAT-OIL",
        current_unit_price: 2550,
        is_active: true,
      },
      {
        org_id: alpha.orgId,
        product_id: "OLD-INACTIVE",
        sku: "OLD-INACTIVE",
        name: "Discontinued Pack",
        category_id: "CAT-OIL",
        current_unit_price: 100,
        is_active: false,
      },
    );
    sharedDb.orders.push({
      org_id: alpha.orgId,
      order_id: "ORD-ALPHA-1",
      customer_id: "CUST-ALPHA",
      order_date: "2026-12-09",
      status: "confirmed",
    });
    sharedDb.orderItems.push({
      org_id: alpha.orgId,
      order_id: "ORD-ALPHA-1",
      line_no: 1,
      product_id: "OIL-5L",
      quantity: 3,
      unit_price: 2550,
    });

    enterpriseDb.settings.push({
      org_id: beta.orgId,
      currency: "USD",
      timezone: "UTC",
      default_page_size: 10,
      low_stock_threshold: 10,
      updated_at: "2026-12-10T00:00:00Z",
    });
    enterpriseDb.categories.push({ org_id: beta.orgId, category_id: "CAT-COLD", name: "Cold-Chain" });
    enterpriseDb.customers.push({
      org_id: beta.orgId,
      customer_id: "CUST-BETA",
      name: "Crescent Clinics",
      email: "procure@crescent.invalid",
      city: "Lahore",
    });
    enterpriseDb.products.push({
      org_id: beta.orgId,
      product_id: "ENT-COOL-50L",
      sku: "ENT-COOL-50L",
      name: "Cryo Cooler 50L",
      category_id: "CAT-COLD",
      current_unit_price: 420,
      is_active: true,
    });
    enterpriseDb.orders.push({
      org_id: beta.orgId,
      order_id: "ORD-BETA-1",
      customer_id: "CUST-BETA",
      order_date: "2026-12-09",
      status: "shipped",
    });
    enterpriseDb.orderItems.push({
      org_id: beta.orgId,
      order_id: "ORD-BETA-1",
      line_no: 1,
      product_id: "ENT-COOL-50L",
      quantity: 2,
      unit_price: 420,
    });

    // 1. OrdersTable widget payloads reflect strict tenant currency and records.
    const alphaOrders = await mcpRpc<{
      structuredContent: { orgId: string; currency: string; orders: Array<{ orderId: string }> };
    }>(worker, alpha.accessToken, "tools/call", { name: "list_orders", arguments: { limit: 10 } });
    expect(alphaOrders.result.structuredContent.orgId).toBe(alpha.orgId);
    expect(alphaOrders.result.structuredContent.currency).toBe("PKR");
    expect(alphaOrders.result.structuredContent.orders.map((o) => o.orderId)).toEqual(["ORD-ALPHA-1"]);

    // Cross-tenant get_order from OrdersTable inspect action must be indistinguishable from nonexistent ID.
    const foreignOrderRes = await mcpRpc<{ isError?: boolean; content: Array<{ text: string }> }>(
      worker,
      alpha.accessToken,
      "tools/call",
      { name: "get_order", arguments: { id: "ORD-BETA-1" } },
    );
    const missingOrderRes = await mcpRpc<{ isError?: boolean; content: Array<{ text: string }> }>(
      worker,
      alpha.accessToken,
      "tools/call",
      { name: "get_order", arguments: { id: "ORD-NOPE-999" } },
    );
    expect(foreignOrderRes.result.isError).toBe(true);
    expect(foreignOrderRes.result.content[0]?.text).toBe('Order "ORD-BETA-1" was not found.');
    expect(missingOrderRes.result.content[0]?.text).toBe('Order "ORD-NOPE-999" was not found.');

    // 2. SalesChart groupBy switching isolates Beta (USD) from Alpha (PKR).
    const betaChart = await mcpRpc<{
      structuredContent: {
        currency: string;
        groupBy: string;
        totals: { orderCount: number; totalUnits: number; totalRevenue: number };
        groups: Array<{ key: string }>;
      };
    }>(worker, beta.accessToken, "tools/call", {
      name: "get_sales_summary",
      arguments: { groupBy: "product" },
    });
    expect(betaChart.result.structuredContent.currency).toBe("USD");
    expect(betaChart.result.structuredContent.totals).toEqual({
      orderCount: 1,
      totalUnits: 2,
      totalRevenue: 840,
    });
    expect(betaChart.result.structuredContent.groups.map((g) => g.key)).toEqual(["ENT-COOL-50L"]);

    // 3. OrderForm preloads only active tenant customers & active products.
    const alphaForm = await mcpRpc<{
      structuredContent: {
        mode: string;
        currency: string;
        customers: Array<{ customerId: string }>;
        products: Array<{ productId: string }>;
      };
    }>(worker, alpha.accessToken, "tools/call", {
      name: "open_order_form",
      arguments: { customerId: "CUST-ALPHA", productId: "OIL-5L", quantity: 4 },
    });
    expect(alphaForm.result.structuredContent.mode).toBe("create");
    expect(alphaForm.result.structuredContent.currency).toBe("PKR");
    expect(alphaForm.result.structuredContent.customers.map((c) => c.customerId)).toEqual(["CUST-ALPHA"]);
    expect(alphaForm.result.structuredContent.products.map((p) => p.productId)).toEqual(["OIL-5L"]);

    // 4. Attempting to submit OrderForm with foreign tenant customer or foreign product fails closed.
    const crossCust = await mcpRpc<{ isError?: boolean; content: Array<{ text: string }> }>(
      worker,
      alpha.accessToken,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "CUST-BETA",
          items: [{ productId: "OIL-5L", quantity: 1 }],
        },
      },
    );
    expect(crossCust.result.isError).toBe(true);
    expect(crossCust.result.content[0]?.text).toBe('Customer "CUST-BETA" was not found for your company.');

    const crossProd = await mcpRpc<{ isError?: boolean; content: Array<{ text: string }> }>(
      worker,
      alpha.accessToken,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "CUST-ALPHA",
          items: [{ productId: "ENT-COOL-50L", quantity: 1 }],
        },
      },
    );
    expect(crossProd.result.isError).toBe(true);
    expect(crossProd.result.content[0]?.text).toBe(
      'Active product "ENT-COOL-50L" was not found for your company.',
    );

    // 5. Valid OrderForm submit creates an order visible to Alpha and invisible to Beta.
    const created = await mcpRpc<{
      structuredContent: {
        currency: string;
        order: { orderId: string; orderTotal: number; items: Array<{ productId: string; quantity: number }> };
      };
    }>(worker, alpha.accessToken, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "CUST-ALPHA",
        orderDate: "2026-12-10",
        status: "confirmed",
        items: [{ productId: "OIL-5L", quantity: 4 }],
      },
    });
    expect(created.result.structuredContent.currency).toBe("PKR");
    expect(created.result.structuredContent.order.orderTotal).toBe(10200);

    const betaOrdersAfter = await mcpRpc<{
      structuredContent: { orders: Array<{ orderId: string }> };
    }>(worker, beta.accessToken, "tools/call", { name: "list_orders", arguments: { limit: 10 } });
    expect(betaOrdersAfter.result.structuredContent.orders.map((o) => o.orderId)).toEqual(["ORD-BETA-1"]);
  });
});
