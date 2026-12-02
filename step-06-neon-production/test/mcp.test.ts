import {
  applyD1Migrations,
  createExecutionContext,
  env,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type { ForTenantFn, SqlParam, TenantDb } from "../src/db.js";
import { createWorkerApp } from "../src/index.js";

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string };
}

interface ToolCallResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface StoreCustomer {
  org_id: string;
  customer_id: string;
  name: string;
  city: string;
}

interface StoreProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
  category_id: string;
  category_name: string;
  current_unit_price: string;
  is_active: boolean;
}

interface StoreOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
}

interface StoreOrderItem {
  org_id: string;
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: string;
}

function createRlsSimulatingForTenant(seedOrgs: { orgA: string; orgB: string }) {
  const customers: StoreCustomer[] = [
    { org_id: seedOrgs.orgA, customer_id: "CUST-001", name: "Karachi Foods", city: "Karachi" },
    { org_id: seedOrgs.orgB, customer_id: "CUST-001", name: "Lahore Fresh", city: "Lahore" },
  ];
  const products: StoreProduct[] = [
    {
      org_id: seedOrgs.orgA,
      product_id: "OIL-5L",
      sku: "OIL-5L",
      name: "Cooking Oil 5L",
      category_id: "CAT-OIL",
      category_name: "Oils & Ghee",
      current_unit_price: "2550.00",
      is_active: true,
    },
    {
      org_id: seedOrgs.orgB,
      product_id: "OIL-5L",
      sku: "OIL-5L",
      name: "Lahore Olive Oil 5L",
      category_id: "CAT-OIL",
      category_name: "Oils & Ghee",
      current_unit_price: "4900.00",
      is_active: true,
    },
  ];
  const orders: StoreOrder[] = [
    { org_id: seedOrgs.orgA, order_id: "ORD-A01", customer_id: "CUST-001", order_date: "2026-10-10", status: "delivered" },
    { org_id: seedOrgs.orgA, order_id: "ORD-A02", customer_id: "CUST-001", order_date: "2026-10-15", status: "confirmed" },
    { org_id: seedOrgs.orgB, order_id: "ORD-B01", customer_id: "CUST-001", order_date: "2026-10-20", status: "delivered" },
  ];
  const orderItems: StoreOrderItem[] = [
    { org_id: seedOrgs.orgA, order_id: "ORD-A01", line_no: 1, product_id: "OIL-5L", quantity: 10, unit_price: "2400.00" },
    { org_id: seedOrgs.orgA, order_id: "ORD-A02", line_no: 1, product_id: "OIL-5L", quantity: 5, unit_price: "2550.00" },
    { org_id: seedOrgs.orgB, order_id: "ORD-B01", line_no: 1, product_id: "OIL-5L", quantity: 4, unit_price: "4900.00" },
  ];

  const txLog: Array<{ orgId: string; sql: string; params: SqlParam[] }> = [];

  const forTenant: ForTenantFn = async (tenant, fn) => {
    const activeOrgId = tenant.orgId;
    if (!activeOrgId) throw new Error("Missing tenant");

    // Snapshots for rollback simulation on transaction error
    const ordersBackup = [...orders];
    const itemsBackup = [...orderItems];

    const tx: TenantDb = {
      async query<Row extends Record<string, unknown>>(
        sql: string,
        params: SqlParam[] = [],
      ): Promise<Row[]> {
        txLog.push({ orgId: activeOrgId, sql, params });

        // Customer lookup (RLS scoped strictly to activeOrgId)
        if (sql.includes("FROM public.customers") && sql.includes("WHERE org_id = $1 AND customer_id = $2")) {
          const requestedCustId = String(params[1] ?? "");
          return customers.filter(
            (c) => c.org_id === activeOrgId && c.customer_id === requestedCustId,
          ) as unknown as Row[];
        }

        // Product lookup (RLS scoped strictly to activeOrgId)
        if (sql.includes("FROM public.products") && sql.includes("ANY($2::text[])")) {
          const requestedIds = (params[1] as string[]) ?? [];
          return products.filter(
            (p) =>
              p.org_id === activeOrgId &&
              p.is_active &&
              requestedIds.includes(p.product_id),
          ) as unknown as Row[];
        }

        // INSERT order (WITH CHECK enforces params[0] === activeOrgId)
        if (sql.includes("INSERT INTO public.orders")) {
          const rowOrgId = String(params[0] ?? "");
          if (rowOrgId !== activeOrgId) {
            throw Object.assign(new Error("new row violates row-level security policy"), { code: "42501" });
          }
          orders.push({
            org_id: rowOrgId,
            order_id: String(params[1]),
            customer_id: String(params[2]),
            order_date: String(params[3]),
            status: String(params[4]),
          });
          return [] as unknown as Row[];
        }

        // INSERT order_items (WITH CHECK enforces params[0] === activeOrgId)
        if (sql.includes("INSERT INTO public.order_items")) {
          const rowOrgId = String(params[0] ?? "");
          if (rowOrgId !== activeOrgId) {
            throw Object.assign(new Error("new row violates row-level security policy"), { code: "42501" });
          }
          orderItems.push({
            org_id: rowOrgId,
            order_id: String(params[1]),
            line_no: Number(params[2]),
            product_id: String(params[3]),
            quantity: Number(params[4]),
            unit_price: String(params[5]),
          });
          return [] as unknown as Row[];
        }

        // list_orders query (RLS filters to activeOrgId + supports keyset cursor & limit)
        if (sql.includes("FROM public.orders o") && sql.includes("JOIN public.customers cu")) {
          let matched = orders.filter((o) => o.org_id === activeOrgId);
          // Keyset cursor `(o.order_date, o.order_id) < ($cDate, $cId)`
          const hasCursor = sql.includes("(o.order_date, o.order_id) <");
          const limit = Number(params[params.length - 1] ?? 10);
          matched = [...matched].sort((a, b) =>
            a.order_date !== b.order_date
              ? b.order_date.localeCompare(a.order_date)
              : b.order_id.localeCompare(a.order_id),
          );
          if (hasCursor) {
            const cDate = String(params[params.length - 3]);
            const cId = String(params[params.length - 2]);
            matched = matched.filter(
              (o) =>
                o.order_date < cDate ||
                (o.order_date === cDate && o.order_id < cId),
            );
          }
          return matched.slice(0, limit).map((o) => {
            const cu = customers.find((c) => c.org_id === activeOrgId && c.customer_id === o.customer_id)!;
            const lines = orderItems.filter((li) => li.org_id === activeOrgId && li.order_id === o.order_id);
            const totalUnits = lines.reduce((acc, l) => acc + l.quantity, 0);
            const orderTotal = lines.reduce((acc, l) => acc + l.quantity * Number(l.unit_price), 0);
            return {
              order_id: o.order_id,
              order_date: o.order_date,
              status: o.status,
              customer_id: o.customer_id,
              customer_name: cu.name,
              customer_city: cu.city,
              line_count: lines.length,
              total_units: totalUnits,
              order_total: orderTotal.toFixed(2),
            };
          }) as unknown as Row[];
        }

        // get_sales_summary totals & groups
        if (sql.includes("AS active_orders")) {
          const active = orders.filter((o) => o.org_id === activeOrgId && o.status !== "cancelled");
          const lines = orderItems.filter(
            (li) => li.org_id === activeOrgId && active.some((o) => o.order_id === li.order_id),
          );
          const totalUnits = lines.reduce((acc, l) => acc + l.quantity, 0);
          const totalRev = lines.reduce((acc, l) => acc + l.quantity * Number(l.unit_price), 0);
          return [
            {
              active_orders: active.length,
              total_units: totalUnits,
              total_revenue: totalRev.toFixed(2),
            },
          ] as unknown as Row[];
        }

        if (sql.includes("GROUP BY 1")) {
          const active = orders.filter((o) => o.org_id === activeOrgId && o.status !== "cancelled");
          const byMonth = new Map<string, { orderIds: Set<string>; units: number; rev: number }>();
          for (const o of active) {
            const month = o.order_date.slice(0, 7);
            const entry = byMonth.get(month) ?? { orderIds: new Set(), units: 0, rev: 0 };
            entry.orderIds.add(o.order_id);
            for (const l of orderItems.filter((li) => li.org_id === activeOrgId && li.order_id === o.order_id)) {
              entry.units += l.quantity;
              entry.rev += l.quantity * Number(l.unit_price);
            }
            byMonth.set(month, entry);
          }
          return Array.from(byMonth.entries()).map(([month, v]) => ({
            month,
            order_count: v.orderIds.size,
            units_sold: v.units,
            revenue: v.rev.toFixed(2),
          })) as unknown as Row[];
        }

        return [] as unknown as Row[];
      },
    };

    try {
      return await fn(tx);
    } catch (err) {
      orders.splice(0, orders.length, ...ordersBackup);
      orderItems.splice(0, orderItems.length, ...itemsBackup);
      throw err;
    }
  };

  return { forTenant, txLog, orders, orderItems };
}

function getSetCookies(headers: Headers): string[] {
  const h = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function mergeCookies(existing: string, setCookies: string[]): string {
  const jar = new Map<string, string>();
  for (const part of existing.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) jar.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  for (const raw of setCookies) {
    const pair = raw.split(";")[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function extractSignedOAuthQuery(locationOrUrl: string): string {
  const url = new URL(locationOrUrl, "http://localhost");
  const signedNames = new Set(["sig", "ba_param", ...url.searchParams.getAll("ba_param")]);
  const out = new URLSearchParams();
  for (const [k, v] of url.searchParams.entries()) {
    if (signedNames.has(k)) out.append(k, v);
  }
  return out.toString();
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

async function registerDcrClient(redirectUri: string): Promise<{ client_id: string }> {
  const res = await SELF.fetch("http://localhost/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test MCP Client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "openid profile email offline_access sales:read sales:write",
    }),
  });
  expect([200, 201]).toContain(res.status);
  return (await res.json()) as { client_id: string };
}

async function signUpAndGetOAuthToken(options: {
  clientId: string;
  redirectUri: string;
  email: string;
  password: string;
  name: string;
}): Promise<string> {
  const { verifier, challenge } = await createPkcePair();
  const authUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", options.clientId);
  authUrl.searchParams.set("redirect_uri", options.redirectUri);
  authUrl.searchParams.set("scope", "openid profile email sales:read sales:write");
  authUrl.searchParams.set("state", crypto.randomUUID());
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "http://localhost/mcp");

  const initRes = await SELF.fetch(authUrl.toString(), { redirect: "manual" });
  expect(initRes.status).toBe(302);
  const loginOAuthQuery = extractSignedOAuthQuery(initRes.headers.get("location")!);

  const signRes = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: "http://localhost",
    },
    body: JSON.stringify({
      email: options.email,
      password: options.password,
      name: options.name,
      oauth_query: loginOAuthQuery,
    }),
  });
  expect(signRes.status).toBe(200);
  const cookies = mergeCookies("", getSetCookies(signRes.headers));
  const signBody = (await signRes.json()) as { redirect?: boolean; url?: string };
  expect(signBody.url).toContain("/consent");

  const consentRes = await SELF.fetch("http://localhost/api/auth/oauth2/consent", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: "http://localhost",
      Cookie: cookies,
    },
    body: JSON.stringify({
      accept: true,
      oauth_query: extractSignedOAuthQuery(signBody.url!),
    }),
  });
  expect(consentRes.status).toBe(200);
  const consentBody = (await consentRes.json()) as { url?: string };
  const code = new URL(consentBody.url!).searchParams.get("code")!;

  const tokenRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      code_verifier: verifier,
      resource: "http://localhost/mcp",
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  return tokenJson.access_token!;
}

async function appMcpPost<T>(
  app: ReturnType<typeof createWorkerApp>,
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
): Promise<{ status: number; body: JsonRpcResponse<T> }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (method === "tools/call" && typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  }

  const req = new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  const ctx = createExecutionContext();
  const res = await app.fetch(req, env, ctx);
  await waitOnExecutionContext(ctx);
  const body = (await res.json()) as JsonRpcResponse<T>;
  return { status: res.status, body };
}

describe("Step 06: Hyperdrive, Cursor Pagination, Transactional Writes & Forced RLS", () => {
  beforeAll(async () => {
    if (env.TEST_MIGRATIONS) {
      await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
    }
  });

  it("challenges unauthenticated /mcp calls with 401 and exposes OAuth discovery metadata", async () => {
    const res = await SELF.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("oauth-protected-resource");
  });

  it("supports paginated list_orders, get_sales_summary, transactional create_order, identical not-found errors, and D1 isolation", async () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const { client_id: clientId } = await registerDcrClient(redirectUri);

    const aliceToken = await signUpAndGetOAuthToken({
      clientId,
      redirectUri,
      email: "alice-step06@karachifoods.pk",
      password: "Password123!",
      name: "Alice Company A",
    });
    const bobToken = await signUpAndGetOAuthToken({
      clientId,
      redirectUri,
      email: "bob-step06@lahorefresh.pk",
      password: "Password123!",
      name: "Bob Company B",
    });

    const orgA = (
      await env.AUTH_DB.prepare(
        `SELECT m."organizationId" AS orgId FROM "user" u JOIN "member" m ON m."userId" = u."id" WHERE u."email" = ?1`,
      )
        .bind("alice-step06@karachifoods.pk")
        .first<{ orgId: string }>()
    )!.orgId;
    const orgB = (
      await env.AUTH_DB.prepare(
        `SELECT m."organizationId" AS orgId FROM "user" u JOIN "member" m ON m."userId" = u."id" WHERE u."email" = ?1`,
      )
        .bind("bob-step06@lahorefresh.pk")
        .first<{ orgId: string }>()
    )!.orgId;

    const sim = createRlsSimulatingForTenant({ orgA, orgB });
    const app = createWorkerApp(() => sim.forTenant);

    // 1. Tool annotations
    const listed = await appMcpPost<{
      tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }>;
    }>(app, "tools/list", {}, aliceToken);
    expect(listed.status).toBe(200);
    const byName = new Map(listed.body.result!.tools.map((t) => [t.name, t]));
    expect(byName.get("list_orders")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_sales_summary")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_order")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("create_order")?.annotations?.destructiveHint).toBe(false);

    // 2. Cursor pagination on list_orders (Alice has 2 seed orders, page size 1 -> 2 pages)
    const page1 = await appMcpPost<ToolCallResult>(
      app,
      "tools/call",
      { name: "list_orders", arguments: { limit: 1 } },
      aliceToken,
    );
    expect(page1.status).toBe(200);
    const p1Data = page1.body.result!.structuredContent as {
      orders: Array<{ order_id: string; customer_name: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(p1Data.orders).toHaveLength(1);
    expect(p1Data.orders[0]?.customer_name).toBe("Karachi Foods");
    expect(p1Data.hasMore).toBe(true);
    expect(p1Data.nextCursor).toBeTruthy();

    const page2 = await appMcpPost<ToolCallResult>(
      app,
      "tools/call",
      { name: "list_orders", arguments: { limit: 1, cursor: p1Data.nextCursor } },
      aliceToken,
    );
    const p2Data = page2.body.result!.structuredContent as {
      orders: Array<{ order_id: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(p2Data.orders).toHaveLength(1);
    expect(p2Data.orders[0]?.order_id).not.toBe(p1Data.orders[0]?.order_id);
    expect(p2Data.hasMore).toBe(false);

    // 3. Summary tool isolates Tenant B from Tenant A
    const summaryB = await appMcpPost<ToolCallResult>(
      app,
      "tools/call",
      { name: "get_sales_summary", arguments: { groupBy: "month" } },
      bobToken,
    );
    const sumDataB = summaryB.body.result!.structuredContent as {
      totals: { active_orders: number; total_revenue: string };
    };
    expect(sumDataB.totals.active_orders).toBe(1);
    expect(sumDataB.totals.total_revenue).toBe("19600.00");

    // 4. Transactional create_order copies current product price (2550.00 for Alice)
    const created = await appMcpPost<ToolCallResult>(
      app,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "CUST-001",
          orderDate: "2026-11-27",
          items: [{ productId: "OIL-5L", quantity: 3 }],
        },
      },
      aliceToken,
    );
    expect(created.status).toBe(200);
    expect(created.body.result?.isError).toBeFalsy();
    const createdData = created.body.result!.structuredContent as {
      orderId: string;
      orderTotal: string;
      items: Array<{ unitPrice: string }>;
    };
    expect(createdData.items[0]?.unitPrice).toBe("2550.00");
    expect(createdData.orderTotal).toBe("7650.00");

    // 5. Validation failures roll back cleanly & identical not-found errors prevent ID probing
    const dupFail = await appMcpPost<ToolCallResult>(
      app,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "CUST-001",
          items: [
            { productId: "OIL-5L", quantity: 1 },
            { productId: "OIL-5L", quantity: 2 },
          ],
        },
      },
      aliceToken,
    );
    expect(dupFail.body.result?.isError).toBe(true);

    const missingCust1 = await appMcpPost<ToolCallResult>(
      app,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "CUST-DOES-NOT-EXIST",
          items: [{ productId: "OIL-5L", quantity: 1 }],
        },
      },
      aliceToken,
    );
    const missingCust2 = await appMcpPost<ToolCallResult>(
      app,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "CUST-DOES-NOT-EXIST",
          items: [{ productId: "OIL-5L", quantity: 1 }],
        },
      },
      bobToken,
    );
    expect(missingCust1.body.result?.isError).toBe(true);
    expect(missingCust1.body.result?.content[0]?.text).toBe(
      missingCust2.body.result?.content[0]?.text,
    );

    // 6. Removed D1 member immediately blocked with 403
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ?1`).bind(orgB).run();
    const blocked = await appMcpPost(app, "tools/list", {}, bobToken);
    expect(blocked.status).toBe(403);
  });
});
