import { maybeHandleLegacyBillingQuery } from "../helpers/billing-sql-stub.js";
import { applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgClientLike, QueryResultRow } from "../../src/db.js";
import { createTenantRouter, TenantRoutingError } from "../../src/db.js";
import { createWorker } from "../../src/index.js";
import {
  TenantAccessError,
  createTenantEnvelope,
  resolveTenantFromClaims,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant.js";

interface MemOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";
}

interface MemCustomer {
  org_id: string;
  customer_id: string;
  name: string;
  email: string;
  city: string;
}

interface MemCategory {
  org_id: string;
  category_id: string;
  name: string;
}

interface MemProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
  category_id: string;
  current_unit_price: number;
  is_active: boolean;
}

interface MemOrderItem {
  org_id: string;
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface MemSettings {
  org_id: string;
  currency: string;
  timezone: string;
  default_page_size: number;
  low_stock_threshold: number;
  monthly_sales_threshold?: number;
  updated_at: string;
}

interface MemDatabase {
  name: string;
  categories: MemCategory[];
  customers: MemCustomer[];
  products: MemProduct[];
  orders: MemOrder[];
  orderItems: MemOrderItem[];
  settings: MemSettings[];
}

function createEmptyDb(name: string): MemDatabase {
  return {
    name,
    categories: [],
    customers: [],
    products: [],
    orders: [],
    orderItems: [],
    settings: [],
  };
}

/**
 * In-memory Postgres client simulator that enforces transaction-scoped
 * `set_config('app.tenant_id', $1, true)` Forced RLS on every SELECT/INSERT/UPDATE,
 * even when SQL intentionally omits a `WHERE org_id = ...` clause.
 */
function createRlsSimClient(
  db: MemDatabase,
  onQuery?: (dbName: string, sql: string) => void,
): PgClientLike {
  let inTx = false;
  let activeTenantId = "";

  const rlsFilter = <T extends { org_id: string }>(rows: T[]): T[] => {
    if (!activeTenantId) return [];
    return rows.filter((r) => r.org_id === activeTenantId);
  };

  return {
    async connect() {},
    async end() {},
    async query<R extends QueryResultRow = QueryResultRow>(
      rawSql: string,
      values: readonly unknown[] = [],
    ): Promise<{ rows: R[]; rowCount: number | null }> {
      const sql = rawSql.replace(/\s+/g, " ").trim();
      onQuery?.(db.name, sql);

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

      if (!inTx) {
        activeTenantId = "";
      }

      // Intentionally-leaky query test helper: SELECT * FROM public.orders (missing WHERE)
      if (/^SELECT .* FROM public\.orders$/i.test(sql)) {
        const visible = rlsFilter(db.orders);
        return { rows: visible as unknown as R[], rowCount: visible.length };
      }

      // getOrderById header (check BEFORE listOrders since both join customers)
      if (sql.includes("c.email AS customer_email")) {
        const orgFilter = String(values[0] ?? "");
        const orderId = String(values[1] ?? "");
        const ord = rlsFilter(db.orders).find(
          (o) => o.org_id === orgFilter && o.order_id === orderId,
        );
        if (!ord) return { rows: [], rowCount: 0 };
        const cust = rlsFilter(db.customers).find((c) => c.customer_id === ord.customer_id);
        if (!cust) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              order_id: ord.order_id,
              order_date: ord.order_date,
              status: ord.status,
              customer_id: cust.customer_id,
              customer_name: cust.name,
              customer_email: cust.email,
              customer_city: cust.city,
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }

      // listOrders
      if (sql.includes("FROM public.orders o JOIN public.customers c")) {
        const orgFilter = String(values[0] ?? "");
        let rows = rlsFilter(db.orders).filter((o) => o.org_id === orgFilter);

        let argIdx = 1;
        if (sql.includes("o.status = $")) {
          const status = String(values[argIdx++]);
          rows = rows.filter((o) => o.status === status);
        }
        if (sql.includes("o.order_date <")) {
          const cDate = String(values[argIdx++]);
          const cId = String(values[argIdx++]);
          rows = rows.filter(
            (o) => o.order_date < cDate || (o.order_date === cDate && o.order_id < cId),
          );
        }
        const limit = Number(values[argIdx] ?? 11);

        const customers = rlsFilter(db.customers);
        const items = rlsFilter(db.orderItems);
        const sorted = [...rows]
          .sort((a, b) =>
            b.order_date !== a.order_date
              ? b.order_date.localeCompare(a.order_date)
              : b.order_id.localeCompare(a.order_id),
          )
          .slice(0, limit)
          .map((o) => {
            const cust = customers.find((c) => c.customer_id === o.customer_id)!;
            const lines = items.filter((li) => li.order_id === o.order_id);
            return {
              order_id: o.order_id,
              order_date: o.order_date,
              status: o.status,
              customer_id: cust.customer_id,
              customer_name: cust.name,
              customer_city: cust.city,
              line_count: lines.length,
              total_units: lines.reduce((s, l) => s + l.quantity, 0),
              order_total: lines.reduce((s, l) => s + l.quantity * l.unit_price, 0),
            };
          });

        return { rows: sorted as unknown as R[], rowCount: sorted.length };
      }

      // getOrderById lines
      if (sql.includes("FROM public.order_items oi JOIN public.products p")) {
        const orgFilter = String(values[0] ?? "");
        const orderId = String(values[1] ?? "");
        const products = rlsFilter(db.products);
        const categories = rlsFilter(db.categories);
        const lines = rlsFilter(db.orderItems)
          .filter((li) => li.org_id === orgFilter && li.order_id === orderId)
          .sort((a, b) => a.line_no - b.line_no)
          .map((li) => {
            const p = products.find((prod) => prod.product_id === li.product_id)!;
            const cat = categories.find((c) => c.category_id === p.category_id)!;
            return {
              line_no: li.line_no,
              product_id: p.product_id,
              sku: p.sku,
              product_name: p.name,
              category_name: cat.name,
              quantity: li.quantity,
              unit_price: li.unit_price,
            };
          });
        return { rows: lines as unknown as R[], rowCount: lines.length };
      }

      // getSalesSummary grouped / totals
      if (sql.includes("FROM public.orders o JOIN public.order_items oi")) {
        const orgFilter = String(values[0] ?? "");
        const activeOrders = rlsFilter(db.orders).filter(
          (o) => o.org_id === orgFilter && o.status !== "cancelled",
        );
        const orderIds = new Set(activeOrders.map((o) => o.order_id));
        const items = rlsFilter(db.orderItems).filter((li) => orderIds.has(li.order_id));

        if (!sql.includes("GROUP BY")) {
          const totalUnits = items.reduce((s, i) => s + i.quantity, 0);
          const totalRevenue = items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
          return {
            rows: [
              {
                order_count: activeOrders.length,
                total_units: totalUnits,
                total_revenue: totalRevenue,
              } as unknown as R,
            ],
            rowCount: 1,
          };
        }

        const products = rlsFilter(db.products);
        const categories = rlsFilter(db.categories);
        const grouped = new Map<
          string,
          { key: string; label: string; orders: Set<string>; units: number; rev: number }
        >();
        for (const li of items) {
          const prod = products.find((p) => p.product_id === li.product_id)!;
          const cat = categories.find((c) => c.category_id === prod.category_id)!;
          const ord = activeOrders.find((o) => o.order_id === li.order_id)!;
          let key = cat.category_id;
          let label = cat.name;
          if (sql.includes("p.sku AS group_key")) {
            key = prod.sku;
            label = prod.name;
          } else if (sql.includes("date_trunc('month'")) {
            key = ord.order_date.slice(0, 7);
            label = key;
          }
          const entry = grouped.get(key) ?? {
            key,
            label,
            orders: new Set<string>(),
            units: 0,
            rev: 0,
          };
          entry.orders.add(ord.order_id);
          entry.units += li.quantity;
          entry.rev += li.quantity * li.unit_price;
          grouped.set(key, entry);
        }
        const out = [...grouped.values()].map((g) => ({
          group_key: g.key,
          group_label: g.label,
          order_count: g.orders.size,
          total_units: g.units,
          total_revenue: g.rev,
        }));
        return { rows: out as unknown as R[], rowCount: out.length };
      }

      // createOrder: check customer
      if (sql.includes("SELECT customer_id FROM public.customers")) {
        const orgFilter = String(values[0] ?? "");
        const customerId = String(values[1] ?? "");
        const found = rlsFilter(db.customers).find(
          (c) => c.org_id === orgFilter && c.customer_id === customerId,
        );
        return {
          rows: found ? ([{ customer_id: found.customer_id }] as unknown as R[]) : [],
          rowCount: found ? 1 : 0,
        };
      }

      // createOrder: check products
      if (sql.includes("FROM public.products WHERE org_id = $1 AND product_id = ANY")) {
        const orgFilter = String(values[0] ?? "");
        const productIds = (values[1] as string[]) ?? [];
        const found = rlsFilter(db.products).filter(
          (p) => p.org_id === orgFilter && productIds.includes(p.product_id),
        );
        return { rows: found as unknown as R[], rowCount: found.length };
      }

      // createOrder: insert order
      if (sql.startsWith("INSERT INTO public.orders")) {
        const [orgId, orderId, customerId, orderDate, status] = values as [
          string,
          string,
          string,
          string,
          MemOrder["status"],
        ];
        if (orgId !== activeTenantId) {
          throw Object.assign(new Error("new row violates row-level security policy"), {
            code: "42501",
          });
        }
        db.orders.push({ org_id: orgId, order_id: orderId, customer_id: customerId, order_date: orderDate, status });
        return { rows: [], rowCount: 1 };
      }

      // createOrder: insert order_items
      if (sql.startsWith("INSERT INTO public.order_items")) {
        const [orgId, orderId, lineNo, productId, quantity, unitPrice] = values as [
          string,
          string,
          number,
          string,
          number,
          number,
        ];
        if (orgId !== activeTenantId) {
          throw Object.assign(new Error("new row violates row-level security policy"), {
            code: "42501",
          });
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

      // getMonthlySalesAndThresholdInTx
      if (
        sql.includes("COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total_revenue") &&
        sql.includes("to_char(o.order_date, 'YYYY-MM') = $2")
      ) {
        const [orgFilter, monthFilter] = values as [string, string];
        const matchingOrders = rlsFilter(db.orders).filter(
          (o) => o.org_id === orgFilter && o.order_date.startsWith(monthFilter) && o.status !== "cancelled",
        );
        const orderSet = new Set(matchingOrders.map((o) => o.order_id));
        const totalRevenue = rlsFilter(db.orderItems)
          .filter((oi) => oi.org_id === orgFilter && orderSet.has(oi.order_id))
          .reduce((sum, oi) => sum + oi.quantity * oi.unit_price, 0);
        return {
          rows: [{ total_revenue: totalRevenue, order_count: orderSet.size } as unknown as R],
          rowCount: 1,
        };
      }

      // getCompanySettingsFromDb
      if (sql.includes("FROM public.company_settings WHERE org_id = $1")) {
        const orgFilter = String(values[0] ?? "");
        const found = rlsFilter(db.settings).find((s) => s.org_id === orgFilter);
        return {
          rows: found
            ? ([{ monthly_sales_threshold: 100000, ...found }] as unknown as R[])
            : [],
          rowCount: found ? 1 : 0,
        };
      }

      // upsertCompanySettingsInDb
      if (sql.startsWith("INSERT INTO public.company_settings")) {
        const [orgId, currency, timezone, defaultPageSize, lowStockThreshold, monthlySalesThreshold] = values as [
          string,
          string,
          string,
          number,
          number,
          number?,
        ];
        if (orgId !== activeTenantId) {
          throw Object.assign(new Error("new row violates row-level security policy"), {
            code: "42501",
          });
        }
        const nowIso = "2026-12-02T12:00:00Z";
        const idx = db.settings.findIndex((s) => s.org_id === orgId);
        const record: MemSettings = {
          org_id: orgId,
          currency,
          timezone,
          default_page_size: defaultPageSize,
          low_stock_threshold: lowStockThreshold,
          monthly_sales_threshold: monthlySalesThreshold ?? 100000,
          updated_at: nowIso,
        };
        if (idx >= 0) db.settings[idx] = record;
        else db.settings.push(record);
        return { rows: [record as unknown as R], rowCount: 1 };
      }

      if (sql.includes("public.tool_audit_log")) {
        return { rows: [], rowCount: 0 };
      }

      const billingHandled = maybeHandleLegacyBillingQuery<R>(sql, activeTenantId);
      if (billingHandled) return billingHandled;

      throw new Error(`Unhandled SQL in test simulator: ${sql}`);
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
  opts: {
    name: string;
    email: string;
    password: string;
    targetOrgId?: string;
  },
): Promise<{ userId: string; orgId: string; accessToken: string }> {
  const ctx = createExecutionContext();
  const signUpRes = await worker.fetch!(
    new Request("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: opts.name,
        email: opts.email,
        password: opts.password,
      }),
    }),
    env,
    ctx,
  );
  expect(signUpRes.status).toBe(200);
  const signUpBody = (await signUpRes.json()) as { user: { id: string } };
  const userId = signUpBody.user.id;

  const setCookie = signUpRes.headers.get("set-cookie") ?? "";
  const cookieHeader = setCookie.split(";")[0]!;

  // Lookup assigned or requested org
  let orgId = opts.targetOrgId ?? "";
  if (!orgId) {
    const memberRow = await env.AUTH_DB.prepare(
      `SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1`,
    )
      .bind(userId)
      .first<{ organizationId: string }>();
    orgId = memberRow!.organizationId;
  }

  // Register OAuth public client
  const regRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example/callback"],
        client_name: "TenancySuiteClient",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
    env,
    ctx,
  );
  if (!regRes.ok) {
    throw new Error(`DCR register failed (${regRes.status}): ${await regRes.text()}`);
  }
  const regBody = (await regRes.json()) as { client_id: string };
  const clientId = regBody.client_id;

  if (opts.targetOrgId) {
    const setActiveRes = await worker.fetch!(
      new Request("http://localhost/api/auth/organization/set-active", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieHeader },
        body: JSON.stringify({ organizationId: orgId }),
      }),
      env,
      ctx,
    );
    expect(setActiveRes.status).toBe(200);
  }

  const codeVerifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challengeHash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = toBase64Url(challengeHash);

  const authUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", "https://client.example/callback");
  authUrl.searchParams.set("scope", "openid profile email sales:read sales:write");
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "http://localhost/mcp");
  authUrl.searchParams.set("state", "st123");

  const authRes = await worker.fetch!(
    new Request(authUrl.toString(), {
      headers: { cookie: cookieHeader },
      redirect: "manual",
    }),
    env,
    ctx,
  );
  expect(authRes.status).toBe(302);
  let nextLoc = new URL(authRes.headers.get("location")!, "http://localhost");

  const extractSigned = (loc: URL): string => {
    const allowed = new Set(["sig", "ba_param", ...loc.searchParams.getAll("ba_param")]);
    const out = new URLSearchParams();
    for (const [k, v] of loc.searchParams.entries()) {
      if (allowed.has(k)) out.append(k, v);
    }
    return out.toString();
  };

  if (nextLoc.pathname === "/select-organization") {
    const contRes = await worker.fetch!(
      new Request("http://localhost/api/auth/oauth2/continue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
          cookie: cookieHeader,
        },
        body: JSON.stringify({
          postLogin: true,
          oauth_query: extractSigned(nextLoc),
        }),
      }),
      env,
      ctx,
    );
    if (!contRes.ok) {
      throw new Error(`Continue failed (${contRes.status}): ${await contRes.text()}`);
    }
    const contBody = (await contRes.json()) as { url: string };
    nextLoc = new URL(contBody.url, "http://localhost");
  }

  const consentRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/consent", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        cookie: cookieHeader,
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: extractSigned(nextLoc),
      }),
    }),
    env,
    ctx,
  );
  if (!consentRes.ok) {
    throw new Error(`Consent failed (${consentRes.status}): ${await consentRes.text()} | loc=${nextLoc.toString()}`);
  }
  const consentBody = (await consentRes.json()) as { url?: string };
  if (!consentBody.url) {
    throw new Error(`Missing consentBody.url: ${JSON.stringify(consentBody)}`);
  }
  const parsedRedirect = new URL(consentBody.url, "http://localhost");
  const code = parsedRedirect.searchParams.get("code");
  if (!code) {
    throw new Error(`Expected OAuth code in consent redirect URL, got: ${consentBody.url}`);
  }
  expect(code).toBeTruthy();

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: "https://client.example/callback",
    client_id: clientId,
    code_verifier: codeVerifier,
    resource: "http://localhost/mcp",
  });

  const tokenRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenForm.toString(),
    }),
    env,
    ctx,
  );
  expect(tokenRes.status).toBe(200);
  const tokenBody = (await tokenRes.json()) as { access_token: string };
  return { userId, orgId, accessToken: tokenBody.access_token };
}

async function mcpCall(
  worker: ExportedHandler<Env>,
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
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
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }),
    }),
    env,
    ctx,
  );

  const rawText = await res.text();
  if (rawText.startsWith("event:")) {
    const dataLine = rawText
      .split(/\r?\n/)
      .find((l) => l.startsWith("data: "));
    return {
      status: res.status,
      json: JSON.parse(dataLine!.slice(6)) as Record<string, unknown>,
    };
  }
  return {
    status: res.status,
    json: JSON.parse(rawText) as Record<string, unknown>,
  };
}

describe("Step 07 Tenant Helpers & Multi-Tenant Isolation", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS ?? []);
  });

  beforeEach(async () => {
    await env.AUTH_DB.exec(
      `DELETE FROM "oauthAccessToken"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthConsent"; DELETE FROM "oauthClient"; DELETE FROM "invitation"; DELETE FROM "member"; DELETE FROM "session"; DELETE FROM "account"; DELETE FROM "tenants"; DELETE FROM "organization"; DELETE FROM "user";`,
    );
    const keys = await env.TENANT_KV.list();
    for (const k of keys.keys) {
      await env.TENANT_KV.delete(k.name);
    }
  });

  it("formats deterministic KV keys, Durable Object names, and background envelopes cleanly", () => {
    const ctx = {
      orgId: "org-alpha-1",
      userId: "user-42",
      role: "admin",
      tier: "shared" as const,
      dbBinding: "HYPERDRIVE" as const,
    };

    expect(tenantKey(ctx, "settings")).toBe("org:org-alpha-1:settings");
    expect(tenantKey(ctx, "orders", "latest")).toBe("org:org-alpha-1:orders:latest");
    expect(tenantObjectName(ctx)).toBe("org:org-alpha-1:user:user-42");
    expect(tenantObjectName(ctx, "company")).toBe("org:org-alpha-1:company");
    expect(createTenantEnvelope(ctx, "req-99")).toEqual({
      orgId: "org-alpha-1",
      userId: "user-42",
      requestId: "req-99",
    });

    expect(() => tenantKey({ orgId: "org:bad" }, "settings")).toThrow(TenantAccessError);
    expect(() => tenantKey(ctx)).toThrow(TenantAccessError);
    expect(() => tenantObjectName(ctx, "bad/scope")).toThrow(TenantAccessError);
  });

  it("enforces shared RLS, dedicated enterprise routing, KV isolation, non-leaking errors, and live RBAC/removal", async () => {
    const sharedDb = createEmptyDb("shared:neondb");
    const enterpriseDb = createEmptyDb("enterprise:stockroom_enterprise");
    const dbHits: Array<{ db: string; sql: string }> = [];

    const worker = createWorker({
      createClient: (connString) => {
        const targetDb = connString.includes("stockroom_enterprise") ? enterpriseDb : sharedDb;
        return createRlsSimClient(targetDb, (dbName, sql) => {
          dbHits.push({ db: dbName, sql });
        });
      },
    });

    // 1. Provision Company A (shared) and Company B (enterprise)
    const adminA = await signUpAndGetToken(worker, {
      name: "Alpha Admin",
      email: "admin-a@alpha.example",
      password: "Password123!",
    });
    const adminB = await signUpAndGetToken(worker, {
      name: "Beta Admin",
      email: "admin-b@beta.example",
      password: "Password123!",
    });

    // Promote Company B to dedicated enterprise tier in D1
    await env.AUTH_DB.prepare(
      `UPDATE "tenants" SET "tier" = 'enterprise', "db_binding" = 'HYPERDRIVE_ENTERPRISE' WHERE "org_id" = ?1`,
    )
      .bind(adminB.orgId)
      .run();

    // Seed isolated data into their respective DBs (plus another shared org inside sharedDb)
    sharedDb.categories.push(
      { org_id: adminA.orgId, category_id: "CAT-A", name: "Alpha Oils" },
      { org_id: "org-shared-gamma", category_id: "CAT-G", name: "Gamma Goods" },
    );
    sharedDb.customers.push(
      { org_id: adminA.orgId, customer_id: "CUST-A1", name: "Alpha Buyer", email: "a@buyer.pk", city: "Karachi" },
      { org_id: "org-shared-gamma", customer_id: "CUST-G1", name: "Gamma Buyer", email: "g@buyer.pk", city: "Multan" },
    );
    sharedDb.products.push(
      { org_id: adminA.orgId, product_id: "SKU-A1", sku: "SKU-A1", name: "Alpha Oil", category_id: "CAT-A", current_unit_price: 2500, is_active: true },
      { org_id: "org-shared-gamma", product_id: "SKU-G1", sku: "SKU-G1", name: "Gamma Sugar", category_id: "CAT-G", current_unit_price: 900, is_active: true },
    );
    sharedDb.orders.push(
      { org_id: adminA.orgId, order_id: "ORD-ALPHA-1", customer_id: "CUST-A1", order_date: "2026-11-28", status: "confirmed" },
      { org_id: "org-shared-gamma", order_id: "ORD-GAMMA-9", customer_id: "CUST-G1", order_date: "2026-11-29", status: "confirmed" },
    );
    sharedDb.orderItems.push(
      { org_id: adminA.orgId, order_id: "ORD-ALPHA-1", line_no: 1, product_id: "SKU-A1", quantity: 3, unit_price: 2500 },
      { org_id: "org-shared-gamma", order_id: "ORD-GAMMA-9", line_no: 1, product_id: "SKU-G1", quantity: 10, unit_price: 900 },
    );

    enterpriseDb.categories.push({ org_id: adminB.orgId, category_id: "CAT-B", name: "Enterprise Bulk" });
    enterpriseDb.customers.push({ org_id: adminB.orgId, customer_id: "CUST-B1", name: "Beta Hypermarket", email: "b@beta.ae", city: "Dubai" });
    enterpriseDb.products.push({ org_id: adminB.orgId, product_id: "SKU-B1", sku: "SKU-B1", name: "Enterprise Drum", category_id: "CAT-B", current_unit_price: 45, is_active: true });
    enterpriseDb.orders.push({ org_id: adminB.orgId, order_id: "ORD-BETA-1", customer_id: "CUST-B1", order_date: "2026-11-30", status: "delivered" });
    enterpriseDb.orderItems.push({ org_id: adminB.orgId, order_id: "ORD-BETA-1", line_no: 1, product_id: "SKU-B1", quantity: 4, unit_price: 45 });

    // 2. Verify routing: Company A hits shared DB, Company B hits enterprise DB
    dbHits.length = 0;
    const listARes = await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "list_orders",
      arguments: {},
    });
    if (listARes.status !== 200) {
      throw new Error(`listARes failed (${listARes.status}): ${JSON.stringify(listARes.json)} | org=${adminA.orgId}`);
    }
    expect(listARes.status).toBe(200);
    const listAData = (listARes.json.result as { structuredContent: { orders: Array<{ orderId: string }> } })
      .structuredContent.orders;
    expect(listAData.map((o) => o.orderId)).toEqual(["ORD-ALPHA-1"]);
    expect(dbHits.every((h) => h.db === "shared:neondb")).toBe(true);

    dbHits.length = 0;
    const listBRes = await mcpCall(worker, adminB.accessToken, "tools/call", {
      name: "list_orders",
      arguments: {},
    });
    expect(listBRes.status).toBe(200);
    const listBData = (listBRes.json.result as { structuredContent: { orders: Array<{ orderId: string }> } })
      .structuredContent.orders;
    expect(listBData.map((o) => o.orderId)).toEqual(["ORD-BETA-1"]);
    expect(dbHits.every((h) => h.db === "enterprise:stockroom_enterprise")).toBe(true);

    // 3. Guessed order IDs return identical non-leaking "not found" errors
    const guessBetaFromA = await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "get_order",
      arguments: { id: "ORD-BETA-1" },
    });
    const guessGammaFromA = await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "get_order",
      arguments: { id: "ORD-GAMMA-9" },
    });
    const guessMissingFromA = await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "get_order",
      arguments: { id: "ORD-DOES-NOT-EXIST" },
    });

    const errTextBeta = (guessBetaFromA.json.result as { isError: boolean; content: Array<{ text: string }> });
    const errTextGamma = (guessGammaFromA.json.result as { isError: boolean; content: Array<{ text: string }> });
    const errTextMissing = (guessMissingFromA.json.result as { isError: boolean; content: Array<{ text: string }> });
    expect(errTextBeta.isError).toBe(true);
    expect(errTextGamma.isError).toBe(true);
    expect(errTextMissing.isError).toBe(true);
    expect(errTextBeta.content[0]!.text).toBe('Order "ORD-BETA-1" was not found.');
    expect(errTextGamma.content[0]!.text).toBe('Order "ORD-GAMMA-9" was not found.');
    expect(errTextMissing.content[0]!.text).toBe('Order "ORD-DOES-NOT-EXIST" was not found.');

    // 4. Guessed order://{id} resource URIs also fail identically without confirming cross-tenant existence
    const readForeignResource = await mcpCall(worker, adminA.accessToken, "resources/read", {
      uri: "order://ORD-BETA-1",
    });
    const readMissingResource = await mcpCall(worker, adminA.accessToken, "resources/read", {
      uri: "order://ORD-NOPE-0",
    });
    expect((readForeignResource.json.error as { message: string }).message).toContain(
      'Order "ORD-BETA-1" was not found.',
    );
    expect((readMissingResource.json.error as { message: string }).message).toContain(
      'Order "ORD-NOPE-0" was not found.',
    );

    const readOwnResource = await mcpCall(worker, adminA.accessToken, "resources/read", {
      uri: "order://ORD-ALPHA-1",
    });
    expect(readOwnResource.json.error).toBeUndefined();

    const getOwnOrderA = await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "get_order",
      arguments: { id: "ORD-ALPHA-1" },
    });
    expect((getOwnOrderA.json.result as { isError?: boolean }).isError).not.toBe(true);
    expect(
      (getOwnOrderA.json.result as { structuredContent: { order: { orderTotal: number } } })
        .structuredContent.order.orderTotal,
    ).toBe(7500);

    const getOwnOrderB = await mcpCall(worker, adminB.accessToken, "tools/call", {
      name: "get_order",
      arguments: { id: "ORD-BETA-1" },
    });
    expect((getOwnOrderB.json.result as { isError?: boolean }).isError).not.toBe(true);
    expect(
      (getOwnOrderB.json.result as { structuredContent: { order: { orderTotal: number } } })
        .structuredContent.order.orderTotal,
    ).toBe(180);

    // 5. Query missing WHERE clause cannot leak across tenants (RLS enforcement)
    const testRouter = createTenantRouter(env, {
      createClient: () => createRlsSimClient(sharedDb),
    });
    const liveTenantA = await resolveTenantFromClaims(env.AUTH_DB, {
      sub: adminA.userId,
      org_id: adminA.orgId,
    });
    const noWhereRows = await testRouter(liveTenantA, (tx) =>
      tx.query<{ org_id: string; order_id: string }>(`SELECT org_id, order_id FROM public.orders`),
    );
    expect(noWhereRows.rows.map((r) => r.order_id)).toEqual(["ORD-ALPHA-1"]);

    // 6. Enterprise fail-closed routing when HYPERDRIVE_ENTERPRISE binding is absent
    const brokenRouter = createTenantRouter(
      { HYPERDRIVE: env.HYPERDRIVE },
      { createClient: () => createRlsSimClient(sharedDb) },
    );
    const liveTenantB = await resolveTenantFromClaims(env.AUTH_DB, {
      sub: adminB.userId,
      org_id: adminB.orgId,
    });
    await expect(brokenRouter(liveTenantB, (tx) => tx.query("SELECT 1"))).rejects.toThrow(
      TenantRoutingError,
    );

    // 7. KV settings cache isolation & cache invalidation
    await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    await mcpCall(worker, adminB.accessToken, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });

    const kvKeys = await env.TENANT_KV.list();
    expect(kvKeys.keys.map((k) => k.name).sort()).toEqual(
      [`org:${adminA.orgId}:settings`, `org:${adminB.orgId}:settings`].sort(),
    );

    const updA = await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "AED", lowStockThreshold: 40 },
    });
    expect((updA.json.result as { isError?: boolean }).isError).not.toBe(true);
    expect(await env.TENANT_KV.get(`org:${adminA.orgId}:settings`)).toBeNull();
    expect(await env.TENANT_KV.get(`org:${adminB.orgId}:settings`)).not.toBeNull();

    // 8. No switch-company tool, and tools reject extra orgId args
    const listedTools = await mcpCall(worker, adminA.accessToken, "tools/list", {});
    const toolNames = (listedTools.json.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    expect(toolNames.some((n) => n.includes("switch"))).toBe(false);

    const extraArgRes = await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "list_orders",
      arguments: { orgId: adminB.orgId },
    });
    expect(
      (extraArgRes.json.result as { isError?: boolean })?.isError || extraArgRes.json.error,
    ).toBeTruthy();

    // 9. Admin vs Member RBAC, invite_member, role demotion, and remove_member 403 on next request
    const inviteAlice = await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "invite_member",
      arguments: { email: "alice-staff@alpha.example", role: "member" },
    });
    expect((inviteAlice.json.result as { isError?: boolean }).isError).not.toBe(true);

    // Sign up Alice & Bob, then add Alice as member and Bob as admin of Company A
    const aliceSignup = await signUpAndGetToken(worker, {
      name: "Alice Staff",
      email: "alice-staff@alpha.example",
      password: "Password123!",
    });
    const bobSignup = await signUpAndGetToken(worker, {
      name: "Bob Manager",
      email: "bob-mgr@alpha.example",
      password: "Password123!",
    });

    const nowIso = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`,
      ).bind(crypto.randomUUID(), adminA.orgId, aliceSignup.userId, nowIso),
      env.AUTH_DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'admin', ?4)`,
      ).bind(crypto.randomUUID(), adminA.orgId, bobSignup.userId, nowIso),
    ]);

    // Mint tokens bound specifically to Company A for Alice and Bob
    const aliceToken = await signInAndBindOrgToken(
      worker,
      "alice-staff@alpha.example",
      "Password123!",
      adminA.orgId,
    );
    const bobToken = await signInAndBindOrgToken(
      worker,
      "bob-mgr@alpha.example",
      "Password123!",
      adminA.orgId,
    );

    // Alice (member) can read Company A orders, but CANNOT update settings or invite/remove members
    const aliceOrders = await mcpCall(worker, aliceToken, "tools/call", {
      name: "list_orders",
      arguments: {},
    });
    expect(aliceOrders.status).toBe(200);
    expect(
      (aliceOrders.json.result as { structuredContent: { orders: Array<{ orderId: string }> } })
        .structuredContent.orders.map((o) => o.orderId),
    ).toEqual(["ORD-ALPHA-1"]);

    const aliceUpdateDenied = await mcpCall(worker, aliceToken, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "EUR" },
    });
    expect((aliceUpdateDenied.json.result as { isError: boolean }).isError).toBe(true);
    expect(
      (aliceUpdateDenied.json.result as { content: Array<{ text: string }> }).content[0]!.text,
    ).toContain("Forbidden (403)");

    // Bob (admin) CAN update Company A settings...
    const bobUpdateOk = await mcpCall(worker, bobToken, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "PKR" },
    });
    expect((bobUpdateOk.json.result as { isError?: boolean }).isError).not.toBe(true);

    // ...until Bob is demoted to member in D1 -> his VERY NEXT call with the same JWT fails
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ?1 AND "userId" = ?2`,
    )
      .bind(adminA.orgId, bobSignup.userId)
      .run();

    const bobDemotedDenied = await mcpCall(worker, bobToken, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "USD" },
    });
    expect((bobDemotedDenied.json.result as { isError: boolean }).isError).toBe(true);
    expect(
      (bobDemotedDenied.json.result as { content: Array<{ text: string }> }).content[0]!.text,
    ).toContain('current role: "member"');

    // Admin A calls remove_member on Alice -> Step 16 requires confirmed removal (two-call fallback here)
    const removeAlicePrompt = await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "remove_member",
      arguments: { memberIdOrEmail: "alice-staff@alpha.example" },
    });
    const promptSc = (
      removeAlicePrompt.json.result as {
        isError?: boolean;
        structuredContent?: {
          confirmationRequired?: boolean;
          confirmationToken?: string;
          expectedConfirmText?: string;
        };
      }
    ).structuredContent!;
    expect(promptSc.confirmationRequired).toBe(true);
    expect(promptSc.expectedConfirmText).toBe("REMOVE");

    const removeAlice = await mcpCall(worker, adminA.accessToken, "tools/call", {
      name: "remove_member",
      arguments: {
        memberIdOrEmail: "alice-staff@alpha.example",
        confirmationToken: promptSc.confirmationToken,
        confirmText: "REMOVE",
      },
    });
    expect((removeAlice.json.result as { isError?: boolean }).isError).not.toBe(true);

    const aliceAfterRemoval = await mcpCall(worker, aliceToken, "tools/call", {
      name: "list_orders",
      arguments: {},
    });
    expect(aliceAfterRemoval.status).toBe(403);
    expect(aliceAfterRemoval.json.error).toBe("membership_revoked");
  });

  it("supports create_order, get_sales_summary, list_my_companies, and unauthenticated 401 challenges", async () => {
    const sharedDb = createEmptyDb("shared:neondb");
    const enterpriseDb = createEmptyDb("enterprise:stockroom_enterprise");
    const worker = createWorker({
      createClient: (connString) =>
        createRlsSimClient(
          connString.includes("stockroom_enterprise") ? enterpriseDb : sharedDb,
        ),
    });

    const unauth = await worker.fetch!(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { Host: "localhost", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
      env,
      createExecutionContext(),
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("resource_metadata");

    const user = await signUpAndGetToken(worker, {
      name: "Zara Sales",
      email: "zara@zara.example",
      password: "Password123!",
    });

    sharedDb.categories.push({ org_id: user.orgId, category_id: "CAT-OIL", name: "Oils & Ghee" });
    sharedDb.customers.push({
      org_id: user.orgId,
      customer_id: "CUST-Z1",
      name: "Karachi Wholesale",
      email: "buy@kwh.pk",
      city: "Karachi",
    });
    sharedDb.products.push({
      org_id: user.orgId,
      product_id: "OIL-5L",
      sku: "OIL-5L",
      name: "Cooking Oil 5L",
      category_id: "CAT-OIL",
      current_unit_price: 2550,
      is_active: true,
    });

    const createdRes = await mcpCall(worker, user.accessToken, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "CUST-Z1",
        orderDate: "2026-11-30",
        items: [{ productId: "OIL-5L", quantity: 3 }],
      },
    });
    expect((createdRes.json.result as { isError?: boolean }).isError).not.toBe(true);
    const createdOrder = (
      createdRes.json.result as {
        structuredContent: { order: { orderId: string; orderTotal: number } };
      }
    ).structuredContent.order;
    expect(createdOrder.orderTotal).toBe(7650);

    const summaryRes = await mcpCall(worker, user.accessToken, "tools/call", {
      name: "get_sales_summary",
      arguments: { groupBy: "product" },
    });
    expect(
      (
        summaryRes.json.result as {
          structuredContent: { totals: { orderCount: number; totalUnits: number; totalRevenue: number } };
        }
      ).structuredContent.totals,
    ).toEqual({
      orderCount: 1,
      totalUnits: 3,
      totalRevenue: 7650,
    });

    const companiesRes = await mcpCall(worker, user.accessToken, "tools/call", {
      name: "list_my_companies",
      arguments: {},
    });
    const companiesData = (
      companiesRes.json.result as {
        structuredContent: {
          currentCompanyId: string;
          companies: Array<{ orgId: string; isCurrentConnection: boolean; tier: string }>;
          switchInstruction: string;
        };
      }
    ).structuredContent;
    expect(companiesData.currentCompanyId).toBe(user.orgId);
    expect(companiesData.companies[0]?.isCurrentConnection).toBe(true);
    expect(companiesData.companies[0]?.tier).toBe("shared");
    expect(companiesData.switchInstruction).toContain("Disconnect and reconnect");
  });
});

async function signInAndBindOrgToken(
  worker: ExportedHandler<Env>,
  email: string,
  password: string,
  targetOrgId: string,
): Promise<string> {
  const ctx = createExecutionContext();
  const signInRes = await worker.fetch!(
    new Request("http://localhost/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    }),
    env,
    ctx,
  );
  expect(signInRes.status).toBe(200);
  const cookieHeader = (signInRes.headers.get("set-cookie") ?? "").split(";")[0]!;

  const regRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example/callback"],
        client_name: "TenancyMemberClient",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
    env,
    ctx,
  );
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };

  const setActiveRes = await worker.fetch!(
    new Request("http://localhost/api/auth/organization/set-active", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        cookie: cookieHeader,
      },
      body: JSON.stringify({ organizationId: targetOrgId }),
    }),
    env,
    ctx,
  );
  if (!setActiveRes.ok) {
    throw new Error(`set-active failed (${setActiveRes.status}): ${await setActiveRes.text()}`);
  }

  const codeVerifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challengeHash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = toBase64Url(challengeHash);

  const authUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", "https://client.example/callback");
  authUrl.searchParams.set("scope", "openid profile email sales:read sales:write");
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "http://localhost/mcp");
  authUrl.searchParams.set("state", "st123");

  const authRes = await worker.fetch!(
    new Request(authUrl.toString(), {
      headers: { cookie: cookieHeader },
      redirect: "manual",
    }),
    env,
    ctx,
  );
  expect(authRes.status).toBe(302);
  let nextLoc = new URL(authRes.headers.get("location")!, "http://localhost");

  const extractSigned = (loc: URL): string => {
    const allowed = new Set(["sig", "ba_param", ...loc.searchParams.getAll("ba_param")]);
    const out = new URLSearchParams();
    for (const [k, v] of loc.searchParams.entries()) {
      if (allowed.has(k)) out.append(k, v);
    }
    return out.toString();
  };

  if (nextLoc.pathname === "/select-organization") {
    const contRes = await worker.fetch!(
      new Request("http://localhost/api/auth/oauth2/continue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
          cookie: cookieHeader,
        },
        body: JSON.stringify({
          postLogin: true,
          oauth_query: extractSigned(nextLoc),
        }),
      }),
      env,
      ctx,
    );
    if (!contRes.ok) {
      throw new Error(`Continue failed (${contRes.status}): ${await contRes.text()}`);
    }
    const contBody = (await contRes.json()) as { url: string };
    nextLoc = new URL(contBody.url, "http://localhost");
  }

  const consentRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/consent", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        cookie: cookieHeader,
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: extractSigned(nextLoc),
      }),
    }),
    env,
    ctx,
  );
  if (!consentRes.ok) {
    throw new Error(`Consent failed (${consentRes.status}): ${await consentRes.text()} | loc=${nextLoc.toString()}`);
  }
  const consentBody = (await consentRes.json()) as { url?: string };
  if (!consentBody.url) {
    throw new Error(`Missing consentBody.url: ${JSON.stringify(consentBody)}`);
  }
  const parsedRedirect = new URL(consentBody.url, "http://localhost");
  const code = parsedRedirect.searchParams.get("code");
  if (!code) {
    throw new Error(`Expected OAuth code in consent redirect URL, got: ${consentBody.url}`);
  }

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: "https://client.example/callback",
    client_id: clientId,
    code_verifier: codeVerifier,
    resource: "http://localhost/mcp",
  });
  const tokenRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenForm.toString(),
    }),
    env,
    ctx,
  );
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  return access_token;
}
