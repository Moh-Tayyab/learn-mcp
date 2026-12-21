import { maybeHandleLegacyBillingQuery } from "../helpers/billing-sql-stub.js";
import {
  applyD1Migrations,
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgClientLike, QueryResultRow } from "../../src/db.js";
import { createWorker } from "../../src/index.js";
import type { UserState } from "../../src/user-state.js";

interface DoMemCustomer {
  org_id: string;
  customer_id: string;
  name: string;
  email: string;
  city: string;
}

interface DoMemProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
  category_id: string;
  current_unit_price: number;
  is_active: boolean;
}

interface DoMemCategory {
  org_id: string;
  category_id: string;
  name: string;
}

interface DoMemOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";
}

interface DoMemOrderItem {
  org_id: string;
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface DoMemSettings {
  org_id: string;
  currency: string;
  timezone: string;
  default_page_size: number;
  low_stock_threshold: number;
  updated_at: string;
}

interface DoMemDb {
  customers: DoMemCustomer[];
  categories: DoMemCategory[];
  products: DoMemProduct[];
  orders: DoMemOrder[];
  orderItems: DoMemOrderItem[];
  settings: DoMemSettings[];
}

function createDoRlsClient(db: DoMemDb): PgClientLike {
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

      if (sql.includes("FROM public.company_settings WHERE org_id = $1")) {
        const [orgId] = values as [string];
        const row = rls(db.settings).find((s) => s.org_id === orgId);
        return {
          rows: row
            ? [{ monthly_sales_threshold: 100000, ...row } as unknown as R]
            : [],
          rowCount: row ? 1 : 0,
        };
      }

      if (sql.includes("FROM public.products WHERE org_id = $1 AND (product_id = $2 OR LOWER(sku) = LOWER($2))")) {
        const [orgId, productRef] = values as [string, string];
        const lower = productRef.toLowerCase();
        const row = rls(db.products).find(
          (p) => p.org_id === orgId && (p.product_id === productRef || p.sku.toLowerCase() === lower),
        );
        return { rows: row ? [row as unknown as R] : [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("SELECT customer_id, name FROM public.customers WHERE org_id = $1 AND customer_id = $2")) {
        const [orgId, customerId] = values as [string, string];
        const row = rls(db.customers).find((c) => c.org_id === orgId && c.customer_id === customerId);
        return { rows: row ? [row as unknown as R] : [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("SELECT customer_id FROM public.customers WHERE org_id = $1 AND customer_id = $2")) {
        const [orgId, customerId] = values as [string, string];
        const row = rls(db.customers).find((c) => c.org_id === orgId && c.customer_id === customerId);
        return { rows: row ? [{ customer_id: row.customer_id } as unknown as R] : [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("SELECT product_id, current_unit_price, is_active FROM public.products")) {
        const [orgId, productIds] = values as [string, string[]];
        const set = new Set(productIds);
        const rows = rls(db.products)
          .filter((p) => p.org_id === orgId && set.has(p.product_id))
          .map((p) => ({
            product_id: p.product_id,
            current_unit_price: p.current_unit_price,
            is_active: p.is_active,
          }));
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.startsWith("INSERT INTO public.orders ")) {
        const [orgId, orderId, customerId, orderDate, status] = values as [
          string,
          string,
          string,
          string,
          DoMemOrder["status"],
        ];
        if (!activeTenantId || activeTenantId !== orgId) {
          throw new Error("RLS insert denied");
        }
        db.orders.push({ org_id: orgId, order_id: orderId, customer_id: customerId, order_date: orderDate, status });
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
        db.orderItems.push({ org_id: orgId, order_id: orderId, line_no: lineNo, product_id: productId, quantity, unit_price: unitPrice });
        return { rows: [], rowCount: 1 };
      }

      if (sql.startsWith("SELECT o.order_id, to_char(o.order_date") && sql.includes("WHERE o.org_id = $1 AND o.order_id = $2")) {
        const [orgId, orderId] = values as [string, string];
        const ord = rls(db.orders).find((o) => o.org_id === orgId && o.order_id === orderId);
        if (!ord) return { rows: [], rowCount: 0 };
        const cust = rls(db.customers).find((c) => c.org_id === orgId && c.customer_id === ord.customer_id)!;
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

      if (sql.includes("FROM public.order_items oi JOIN public.products p")) {
        const [orgId, orderId] = values as [string, string];
        const rows = rls(db.orderItems)
          .filter((oi) => oi.org_id === orgId && oi.order_id === orderId)
          .sort((a, b) => a.line_no - b.line_no)
          .map((oi) => {
            const p = rls(db.products).find((prod) => prod.org_id === orgId && prod.product_id === oi.product_id)!;
            const cat = rls(db.categories).find((c) => c.org_id === orgId && c.category_id === p.category_id)!;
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

      if (sql.includes("public.tool_audit_log")) {
        return { rows: [], rowCount: 0 };
      }

      const billingHandled = maybeHandleLegacyBillingQuery<R>(sql, activeTenantId);
      if (billingHandled) return billingHandled;

      throw new Error(`Unexpected SQL in DO RLS test double: ${sql}`);
    },
  };
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = base64Url(bytes);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(hash)) };
}

function extractSigned(loc: URL): string {
  const allowed = new Set(["sig", "ba_param", ...loc.searchParams.getAll("ba_param")]);
  const out = new URLSearchParams();
  for (const [k, v] of loc.searchParams.entries()) if (allowed.has(k)) out.append(k, v);
  return out.toString();
}

async function signUpUserWithOrgs(
  worker: ExportedHandler<Env>,
  email: string,
  name: string,
  orgs: Array<{ orgId: string; tier: "shared" | "enterprise"; role: "admin" | "member" }>,
): Promise<{ userId: string; cookie: string }> {
  const ctx = createExecutionContext();
  const signRes = await worker.fetch!(
    new Request("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({ email, password: "TestPassword!2026", name }),
    }),
    env,
    ctx,
  );
  expect(signRes.status).toBe(200);
  const cookie = signRes.headers.get("set-cookie")!.split(";")[0]!;
  const { user } = (await signRes.json()) as { user: { id: string } };

  for (const org of orgs) {
    await env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?1, ?2, ?3, ?4)`,
    )
      .bind(org.orgId, org.orgId, org.orgId, Date.now())
      .run();
    await env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding") VALUES (?1, ?2, ?3)`,
    )
      .bind(org.orgId, org.tier, org.tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE")
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)`,
    )
      .bind(`mem-${crypto.randomUUID().slice(0, 8)}`, org.orgId, user.id, org.role, Date.now())
      .run();
  }

  return { userId: user.id, cookie };
}

async function issueTokenForOrg(
  worker: ExportedHandler<Env>,
  cookie: string,
  orgId: string,
): Promise<string> {
  const ctx = createExecutionContext();
  const setActiveRes = await worker.fetch!(
    new Request("http://localhost/api/auth/organization/set-active", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie },
      body: JSON.stringify({ organizationId: orgId }),
    }),
    env,
    ctx,
  );
  expect(setActiveRes.status).toBe(200);

  const regRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "DO Test Client",
        redirect_uris: ["https://client.example/cb"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
    env,
    ctx,
  );
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };
  const { verifier, challenge } = await pkcePair();

  const authRes = await worker.fetch!(
    new Request(
      `http://localhost/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&response_type=code&scope=${encodeURIComponent("openid profile email sales:read sales:write")}&state=do&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("http://localhost/mcp")}`,
      { headers: { cookie }, redirect: "manual" },
    ),
    env,
    ctx,
  );
  let nextLoc = new URL(authRes.headers.get("location")!, "http://localhost");
  if (nextLoc.pathname === "/select-organization") {
    const contRes = await worker.fetch!(
      new Request("http://localhost/api/auth/oauth2/continue", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie },
        body: JSON.stringify({ postLogin: true, oauth_query: extractSigned(nextLoc) }),
      }),
      env,
      ctx,
    );
    expect(contRes.status).toBe(200);
    const contBody = (await contRes.json()) as { url: string };
    nextLoc = new URL(contBody.url, "http://localhost");
  }

  const consentRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie },
      body: JSON.stringify({ accept: true, oauth_query: extractSigned(nextLoc) }),
    }),
    env,
    ctx,
  );
  expect(consentRes.status).toBe(200);
  const { url: cbUrl } = (await consentRes.json()) as { url: string };
  const code = new URL(cbUrl).searchParams.get("code")!;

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
  return access_token;
}

async function callTool<T = Record<string, unknown>>(
  worker: ExportedHandler<Env>,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{
  status: number;
  isError: boolean;
  text: string;
  structured: T;
}> {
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
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    env,
    ctx,
  );
  const raw = await res.text();
  const payload = raw.startsWith("event:")
    ? JSON.parse(raw.split(/\r?\n/).find((l) => l.startsWith("data: "))!.slice(6))
    : JSON.parse(raw);
  const result = payload.result as {
    isError?: boolean;
    content?: Array<{ text: string }>;
    structuredContent?: T;
  };
  return {
    status: res.status,
    isError: Boolean(result?.isError),
    text: result?.content?.[0]?.text ?? "",
    structured: (result?.structuredContent ?? {}) as T,
  };
}

describe("Step 11 UserState Durable Object: Draft Orders, Concurrent Rate Limits & 24h Alarms", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS ?? []);
  });

  beforeEach(async () => {
    await env.AUTH_DB.exec(
      `DELETE FROM "oauthAccessToken"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthConsent"; DELETE FROM "oauthClient"; DELETE FROM "invitation"; DELETE FROM "member"; DELETE FROM "session"; DELETE FROM "account"; DELETE FROM "tenants"; DELETE FROM "organization"; DELETE FROM "user";`,
    );
  });

  it("isolates UserState across same userId in different companies, preserves draft across failures, clears on submit, and expires via 24h alarm", async () => {
    const sharedDb: DoMemDb = {
      categories: [
        { org_id: "org-do-a", category_id: "CAT-OIL", name: "Oils" },
        { org_id: "org-do-b", category_id: "CAT-BULK", name: "Grains" },
      ],
      customers: [
        { org_id: "org-do-a", customer_id: "CUST-A", name: "Karachi Foods", email: "a@example.invalid", city: "Karachi" },
        { org_id: "org-do-b", customer_id: "CUST-B", name: "Lahore Bazaar", email: "b@example.invalid", city: "Lahore" },
      ],
      products: [
        { org_id: "org-do-a", product_id: "OIL-5L", sku: "OIL-5L", name: "Cooking Oil 5L", category_id: "CAT-OIL", current_unit_price: 2550, is_active: true },
        { org_id: "org-do-a", product_id: "RICE-10K", sku: "RICE-10K", name: "Basmati Rice 10kg", category_id: "CAT-OIL", current_unit_price: 3300, is_active: true },
        { org_id: "org-do-b", product_id: "BULK-25K", sku: "BULK-25K", name: "Bulk Grain 25kg", category_id: "CAT-BULK", current_unit_price: 4000, is_active: true },
      ],
      orders: [],
      orderItems: [],
      settings: [
        { org_id: "org-do-a", currency: "PKR", timezone: "Asia/Karachi", default_page_size: 10, low_stock_threshold: 25, updated_at: "2026-12-11T00:00:00Z" },
        { org_id: "org-do-b", currency: "USD", timezone: "UTC", default_page_size: 10, low_stock_threshold: 25, updated_at: "2026-12-11T00:00:00Z" },
      ],
    };

    const worker = createWorker({ createClient: () => createDoRlsClient(sharedDb) });
    // One user belongs to BOTH companies (same userId across org-do-a & org-do-b)
    const { userId, cookie } = await signUpUserWithOrgs(worker, "multi-org@example.invalid", "Same User", [
      { orgId: "org-do-a", tier: "shared", role: "admin" },
      { orgId: "org-do-b", tier: "shared", role: "admin" },
    ]);

    const tokOrgA = await issueTokenForOrg(worker, cookie, "org-do-a");
    const tokOrgB = await issueTokenForOrg(worker, cookie, "org-do-b");

    // 1. Multi-turn draft building in org-do-a
    const add1 = await callTool<{ draft: { objectName: string; totalUnits: number; estimatedTotal: number; alarmScheduledAt: string } }>(
      worker,
      tokOrgA,
      "add_to_draft",
      { productId: "OIL-5L", quantity: 2 },
    );
    expect(add1.isError).toBe(false);
    expect(add1.structured.draft.objectName).toBe(`org:org-do-a:user:${userId}`);
    expect(add1.structured.draft.totalUnits).toBe(2);
    expect(add1.structured.draft.alarmScheduledAt).toBeTruthy();

    const add2 = await callTool<{ draft: { items: Array<{ productId: string; quantity: number }>; estimatedTotal: number } }>(
      worker,
      tokOrgA,
      "add_to_draft",
      { productId: "RICE-10K", quantity: 1, customerId: "CUST-A" },
    );
    expect(add2.isError).toBe(false);
    expect(add2.structured.draft.items).toHaveLength(2);
    expect(add2.structured.draft.estimatedTotal).toBe(2 * 2550 + 3300);

    // 2. Same userId in org-do-b MUST have an empty, separate Durable Object
    const viewB = await callTool<{ draft: { objectName: string; hasDraft: boolean; items: unknown[] } }>(
      worker,
      tokOrgB,
      "view_draft",
    );
    expect(viewB.structured.draft.objectName).toBe(`org:org-do-b:user:${userId}`);
    expect(viewB.structured.draft.hasDraft).toBe(false);
    expect(viewB.structured.draft.items).toHaveLength(0);

    // Adding foreign org-do-a product inside org-do-b fails cleanly before modifying DO
    const badProdB = await callTool(worker, tokOrgB, "add_to_draft", { productId: "OIL-5L", quantity: 1 });
    expect(badProdB.isError).toBe(true);
    expect(badProdB.text).toContain("not found");

    // Defense-in-depth DO owner mismatch check: calling orgA stub with orgB owner rejects cleanly inside the DO
    const userStateNs = env.USER_STATE as unknown as DurableObjectNamespace<UserState>;
    const stubA = userStateNs.getByName(`org:org-do-a:user:${userId}`);
    const mismatchMsg = await runInDurableObject(stubA, async (instance) => {
      try {
        await instance.viewDraft({ orgId: "org-do-b", userId });
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    expect(mismatchMsg).toContain("ownership mismatch");

    // 3. Failed submit_draft preserves draft intact
    const failedSubmit = await callTool(worker, tokOrgA, "submit_draft", { customerId: "CUST-UNKNOWN" });
    expect(failedSubmit.isError).toBe(true);
    expect(failedSubmit.text).toContain("draft order was preserved");

    const stillDraft = await callTool<{ draft: { hasDraft: boolean; items: unknown[] } }>(worker, tokOrgA, "view_draft");
    expect(stillDraft.structured.draft.hasDraft).toBe(true);
    expect(stillDraft.structured.draft.items).toHaveLength(2);

    // 4. Valid submit_draft persists order to DB and clears DO draft
    const submitted = await callTool<{ order: { orderId: string; orderTotal: number }; draftCleared: boolean }>(
      worker,
      tokOrgA,
      "submit_draft",
    );
    expect(submitted.isError).toBe(false);
    expect(submitted.structured.draftCleared).toBe(true);
    expect(submitted.structured.order.orderTotal).toBe(8400);
    expect(sharedDb.orders).toHaveLength(1);

    const postSubmitView = await callTool<{ draft: { hasDraft: boolean; alarmScheduledAt: string | null } }>(
      worker,
      tokOrgA,
      "view_draft",
    );
    expect(postSubmitView.structured.draft.hasDraft).toBe(false);
    expect(postSubmitView.structured.draft.alarmScheduledAt).toBeNull();

    // 5. Build a draft in org-do-b, then trigger its 24-hour alarm immediately via runDurableObjectAlarm
    const addB = await callTool<{ draft: { hasDraft: boolean; objectName: string } }>(
      worker,
      tokOrgB,
      "add_to_draft",
      { productId: "BULK-25K", quantity: 4, customerId: "CUST-B" },
    );
    expect(addB.structured.draft.hasDraft).toBe(true);

    const stubB = env.USER_STATE.getByName(`org:org-do-b:user:${userId}`);
    const ran = await runDurableObjectAlarm(stubB);
    expect(ran).toBe(true);

    const afterAlarmView = await callTool<{ draft: { hasDraft: boolean; items: unknown[]; alarmScheduledAt: string | null } }>(
      worker,
      tokOrgB,
      "view_draft",
    );
    expect(afterAlarmView.structured.draft.hasDraft).toBe(false);
    expect(afterAlarmView.structured.draft.items).toHaveLength(0);
    expect(afterAlarmView.structured.draft.alarmScheduledAt).toBeNull();
  });

  it("enforces an exact 20/min per-user write rate limit across truly concurrent calls", async () => {
    const sharedDb: DoMemDb = {
      categories: [{ org_id: "org-rl", category_id: "CAT-OIL", name: "Oils" }],
      customers: [{ org_id: "org-rl", customer_id: "CUST-1", name: "Karachi Foods", email: "c@example.invalid", city: "Karachi" }],
      products: [{ org_id: "org-rl", product_id: "OIL-5L", sku: "OIL-5L", name: "Cooking Oil 5L", category_id: "CAT-OIL", current_unit_price: 2550, is_active: true }],
      orders: [],
      orderItems: [],
      settings: [{ org_id: "org-rl", currency: "PKR", timezone: "Asia/Karachi", default_page_size: 10, low_stock_threshold: 25, updated_at: "2026-12-11T00:00:00Z" }],
    };

    const worker = createWorker({ createClient: () => createDoRlsClient(sharedDb) });
    const u1 = await signUpUserWithOrgs(worker, "rl-u1@example.invalid", "Rate User 1", [
      { orgId: "org-rl", tier: "shared", role: "admin" },
    ]);
    const u2 = await signUpUserWithOrgs(worker, "rl-u2@example.invalid", "Rate User 2", [
      { orgId: "org-rl", tier: "shared", role: "admin" },
    ]);

    const tok1 = await issueTokenForOrg(worker, u1.cookie, "org-rl");
    const tok2 = await issueTokenForOrg(worker, u2.cookie, "org-rl");

    // Truly simultaneous burst of 25 write calls from User 1
    const results = await Promise.all(
      Array.from({ length: 25 }, () =>
        callTool(worker, tok1, "add_to_draft", { productId: "OIL-5L", quantity: 1 }),
      ),
    );

    const passed = results.filter((r) => !r.isError);
    const rejected = results.filter((r) => r.isError);

    expect(passed).toHaveLength(20);
    expect(rejected).toHaveLength(5);
    expect(rejected[0]!.text).toContain("Rate limit exceeded (429)");
    expect(rejected[0]!.text).toContain("second(s)");

    // Read-only view_draft still works cleanly without hitting write limit and confirms exact 20 units stored
    const view1 = await callTool<{ draft: { totalUnits: number; rateLimit: { used: number; remaining: number } } }>(
      worker,
      tok1,
      "view_draft",
    );
    expect(view1.isError).toBe(false);
    expect(view1.structured.draft.totalUnits).toBe(20);
    expect(view1.structured.draft.rateLimit.used).toBe(20);
    expect(view1.structured.draft.rateLimit.remaining).toBe(0);

    // User 2 in the SAME company has their own independent 20/min write quota
    const u2Write = await callTool(worker, tok2, "add_to_draft", { productId: "OIL-5L", quantity: 2 });
    expect(u2Write.isError).toBe(false);

    // clear_draft also triggers rate limit when quota is exhausted for User 1
    const u1Clear = await callTool(worker, tok1, "clear_draft");
    expect(u1Clear.isError).toBe(true);
    expect(u1Clear.text).toContain("Rate limit exceeded (429)");
  });
});
