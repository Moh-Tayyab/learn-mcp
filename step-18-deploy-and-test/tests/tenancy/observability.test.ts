import { applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import evalCatalog from "../../evals/prompts.json";
import type { PgClientLike, QueryResultRow } from "../../src/db.js";
import { createWorker } from "../../src/index.js";
import { getEnvironmentResourceNames } from "../../src/event-constants.js";
import {
  type EmittedStructuredLog,
  buildStructuredLogEntry,
  setObservabilityLogSinkForTests,
  withSpan,
} from "../../src/observability.js";

interface ObsCustomer {
  org_id: string;
  customer_id: string;
  name: string;
  email: string;
  city: string;
}

interface ObsProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
  category_name: string;
  current_unit_price: number;
}

interface ObsOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: "pending" | "confirmed" | "shipped" | "delivered" | "cancelled";
  note: string | null;
}

interface ObsOrderItem {
  org_id: string;
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface ObsMemDb {
  customers: ObsCustomer[];
  products: ObsProduct[];
  orders: ObsOrder[];
  orderItems: ObsOrderItem[];
  auditLogs: Array<{
    org_id: string;
    audit_id: string;
    tool_name: string;
    outcome: string;
    status_code: number;
    reason_code: string | null;
  }>;
}

function createObsMemDb(): ObsMemDb {
  return {
    customers: [],
    products: [],
    orders: [],
    orderItems: [],
    auditLogs: [],
  };
}

/**
 * In-memory Postgres test double enforcing transaction-scoped `set_config('app.tenant_id', ...)`
 * isolation so observability integration tests exercise real Worker + D1 + OAuth + RLS paths.
 */
function createObsRlsClient(db: ObsMemDb): PgClientLike {
  let inTx = false;
  let activeTenantId = "";

  const rls = <T extends { org_id: string }>(rows: T[]): T[] =>
    activeTenantId ? rows.filter((row) => row.org_id === activeTenantId) : [];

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

      if (sql.startsWith("INSERT INTO public.tool_audit_log")) {
        const [orgId, auditId, , , , toolName, , outcome, statusCode, reasonCode] = values as [
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          number,
          string | null,
        ];
        if (!activeTenantId || activeTenantId !== orgId) {
          throw Object.assign(new Error("new row violates row-level security policy"), {
            code: "42501",
          });
        }
        db.auditLogs.push({
          org_id: orgId,
          audit_id: auditId,
          tool_name: toolName,
          outcome,
          status_code: statusCode,
          reason_code: reasonCode,
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM public.company_settings WHERE org_id = $1")) {
        const orgId = String(values[0] ?? "");
        return {
          rows: [
            {
              org_id: orgId,
              currency: "PKR",
              timezone: "Asia/Karachi",
              default_page_size: 10,
              low_stock_threshold: 25,
              monthly_sales_threshold: 100000,
              updated_at: new Date().toISOString(),
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }

      if (
        sql.includes("FROM public.orders o") &&
        sql.includes("WHERE o.org_id = $1 AND o.order_id = $2")
      ) {
        const [orgId, orderId] = values as [string, string];
        const ord = rls(db.orders).find((o) => o.org_id === orgId && o.order_id === orderId);
        if (!ord) return { rows: [], rowCount: 0 };
        const cust = rls(db.customers).find(
          (c) => c.org_id === orgId && c.customer_id === ord.customer_id,
        )!;
        return {
          rows: [
            {
              order_id: ord.order_id,
              order_date: ord.order_date,
              status: ord.status,
              note: ord.note,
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
        const lines = rls(db.orderItems)
          .filter((li) => li.org_id === orgId && li.order_id === orderId)
          .map((li) => {
            const prod = rls(db.products).find((p) => p.product_id === li.product_id)!;
            return {
              line_no: li.line_no,
              product_id: prod.product_id,
              sku: prod.sku,
              product_name: prod.name,
              category_name: prod.category_name,
              quantity: li.quantity,
              unit_price: li.unit_price,
            };
          });
        return { rows: lines as unknown as R[], rowCount: lines.length };
      }

      if (sql.includes("FROM public.orders o JOIN public.customers c")) {
        const orgId = String(values[0] ?? "");
        const rows = rls(db.orders)
          .filter((o) => o.org_id === orgId)
          .map((o) => {
            const cust = rls(db.customers).find((c) => c.customer_id === o.customer_id)!;
            const lines = rls(db.orderItems).filter((li) => li.order_id === o.order_id);
            return {
              order_id: o.order_id,
              order_date: o.order_date,
              status: o.status,
              note: o.note,
              customer_id: cust.customer_id,
              customer_name: cust.name,
              customer_city: cust.city,
              line_count: lines.length,
              total_units: lines.reduce((sum, l) => sum + l.quantity, 0),
              order_total: lines.reduce((sum, l) => sum + l.quantity * l.unit_price, 0),
            };
          });
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      return { rows: [], rowCount: 0 };
    },
  };
}

function b64url(bytes: Uint8Array): string {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = b64url(bytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)) };
}

function extractSigned(loc: URL): string {
  const allowed = new Set(["sig", "ba_param", ...loc.searchParams.getAll("ba_param")]);
  const out = new URLSearchParams();
  for (const [k, v] of loc.searchParams.entries()) {
    if (allowed.has(k)) out.append(k, v);
  }
  return out.toString();
}

async function createUserAndOrg(
  worker: ExportedHandler<Env>,
  workerEnv: Env,
  opts: {
    email: string;
    name: string;
    orgId: string;
    tier: "shared" | "enterprise";
    role: "admin" | "member";
  },
): Promise<{ userId: string; cookie: string; token: string }> {
  const ctx = createExecutionContext();
  const signUp = await worker.fetch!(
    new Request("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({
        email: opts.email,
        password: "ObsTestPassword123!",
        name: opts.name,
      }),
    }),
    workerEnv,
    ctx,
  );
  expect(signUp.status).toBe(200);
  const cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
  const body = (await signUp.json()) as { user: { id: string } };
  const userId = body.user.id;

  const now = Date.now();
  await workerEnv.AUTH_DB.prepare(
    `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?1, ?2, ?3, ?4)`,
  )
    .bind(opts.orgId, opts.orgId, opts.orgId, now)
    .run();
  await workerEnv.AUTH_DB.prepare(
    `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding") VALUES (?1, ?2, ?3)`,
  )
    .bind(opts.orgId, opts.tier, opts.tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE")
    .run();
  await workerEnv.AUTH_DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)`,
  )
    .bind(crypto.randomUUID(), opts.orgId, userId, opts.role, now)
    .run();

  const token = await issueOAuthTokenForOrg(worker, workerEnv, cookie, opts.orgId);
  return { userId, cookie, token };
}

async function issueOAuthTokenForOrg(
  worker: ExportedHandler<Env>,
  workerEnv: Env,
  cookie: string,
  orgId: string,
): Promise<string> {
  const ctx = createExecutionContext();
  await worker.fetch!(
    new Request("http://localhost/api/auth/organization/set-active", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie },
      body: JSON.stringify({ organizationId: orgId }),
    }),
    workerEnv,
    ctx,
  );

  const regRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Step 18 Observability Test Client",
        redirect_uris: ["https://client.example/cb"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
    workerEnv,
    ctx,
  );
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };
  const { verifier, challenge } = await pkcePair();

  const authRes = await worker.fetch!(
    new Request(
      `http://localhost/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&response_type=code&scope=${encodeURIComponent("openid profile email sales:read sales:write")}&state=obs&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("http://localhost/mcp")}`,
      { headers: { cookie }, redirect: "manual" },
    ),
    workerEnv,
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
      workerEnv,
      ctx,
    );
    const contBody = (await contRes.json()) as { url: string };
    nextLoc = new URL(contBody.url, "http://localhost");
  }

  const consentRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie },
      body: JSON.stringify({ accept: true, oauth_query: extractSigned(nextLoc) }),
    }),
    workerEnv,
    ctx,
  );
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
    workerEnv,
    ctx,
  );
  expect(tokRes.status).toBe(200);
  const tokBody = (await tokRes.json()) as { access_token: string };
  return tokBody.access_token;
}

async function callMcp<R = unknown>(
  worker: ExportedHandler<Env>,
  workerEnv: Env,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; result: R; error?: { code: number; message: string } }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  if (method === "tools/call" && typeof params["name"] === "string") {
    headers["Mcp-Name"] = params["name"];
  }

  const requestParams = {
    ...params,
    _meta: {
      [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
      [CLIENT_CAPABILITIES_META_KEY]: {},
    },
  };

  const res = await worker.fetch!(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: requestParams }),
    }),
    workerEnv,
    createExecutionContext(),
  );
  const raw = await res.text();
  const payload =
    raw.startsWith("event:") || raw.startsWith("data:")
      ? JSON.parse(
          raw
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data: "))
            .map((line) => line.slice(6))
            .pop()!,
        )
      : JSON.parse(raw);

  return {
    status: res.status,
    result: payload.result as R,
    error: payload.error,
  };
}

describe("Step 18 Testing, Evals Catalog Parity, Structured Logs & Tracing", () => {
  beforeAll(async () => {
    const migrations = env.TEST_MIGRATIONS ?? [];
    await applyD1Migrations(env.AUTH_DB, migrations);
  });

  beforeEach(async () => {
    await env.AUTH_DB.exec(
      `DELETE FROM "oauthAccessToken"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthConsent"; DELETE FROM "oauthClient"; DELETE FROM "invitation"; DELETE FROM "member"; DELETE FROM "session"; DELETE FROM "account"; DELETE FROM "tenants"; DELETE FROM "organization"; DELETE FROM "user";`,
    );
  });

  afterEach(() => {
    setObservabilityLogSinkForTests(undefined);
  });

  it("redacts secrets in structured log entries and executes withSpan cleanly", async () => {
    const entry = buildStructuredLogEntry("warn", {
      event: "db_query_failed",
      component: "db",
      orgId: "org-obs-unit",
      tier: "shared",
      requestId: "req-unit-1",
      errorType: "pg_connection_error",
      detail:
        "connect failed postgres://stockroom:SuperSecretPass99@ep-test.neon.tech/neondb with Bearer header.payload.signaturetoken and whsec_abcdefghijklmnopqrstuvwxyz123456",
    });

    expect(entry.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(entry.orgId).toBe("org-obs-unit");
    expect(entry.detail).not.toContain("SuperSecretPass99");
    expect(entry.detail).not.toContain("header.payload.signaturetoken");
    expect(entry.detail).not.toContain("whsec_abcdefghijklmnopqrstuvwxyz");
    expect(entry.detail).toContain("whsec_[REDACTED]");
    expect(entry.detail).toContain("Bearer [REDACTED]");

    const okVal = await withSpan("obs.test.ok", { "tenant.org_id": "org-obs-unit" }, async (span) => {
      span?.setAttribute("custom.count", 3);
      return "traced-ok";
    });
    expect(okVal).toBe("traced-ok");

    await expect(
      withSpan("obs.test.err", { "tenant.org_id": "org-obs-unit" }, async () => {
        throw new Error("boom postgres://user:SecretPassword@db/neondb");
      }),
    ).rejects.toThrow("boom");
  });

  it("verifies all 30 eval prompts match live MCP tools/list and resources/list", async () => {
    const db = createObsMemDb();
    const worker = createWorker({ createClient: () => createObsRlsClient(db) });

    const healthRes = await worker.fetch!(new Request("http://localhost/health"), env, createExecutionContext());
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      ok: true,
      step: "18",
      worker: "learn-mcp-step-18",
      environment: "production",
    });

    const rootRes = await worker.fetch!(new Request("http://localhost/"), env, createExecutionContext());
    expect(rootRes.status).toBe(200);
    const meta = (await rootRes.json()) as Record<string, unknown>;
    expect(meta.name).toBe("Stockroom Multi-Tenant Observable Sales MCP");
    expect(meta.environment).toBe("production");
    expect(meta.worker).toBe("learn-mcp-step-18");

    // Staging environment isolation check: distinct worker, queue, and workflow identifiers
    const stagingHealth = await worker.fetch!(
      new Request("http://localhost/health"),
      { ...env, APP_ENV: "staging" },
      createExecutionContext(),
    );
    expect(stagingHealth.status).toBe(200);
    expect(await stagingHealth.json()).toEqual({
      ok: true,
      step: "18",
      worker: "learn-mcp-step-18-staging",
      environment: "staging",
    });
    const stagingRoot = await worker.fetch!(
      new Request("http://localhost/"),
      { ...env, APP_ENV: "staging" },
      createExecutionContext(),
    );
    expect(stagingRoot.status).toBe(200);
    const stagingMeta = (await stagingRoot.json()) as Record<string, unknown>;
    expect(stagingMeta.environment).toBe("staging");
    expect(stagingMeta.importsQueue).toBe("learn-mcp-step-18-staging-order-imports");
    expect(stagingMeta.eventsQueue).toBe("learn-mcp-step-18-staging-events");
    expect(stagingMeta.salesReportWorkflow).toBe("learn-mcp-step-18-staging-sales-report");
    const prodNames = getEnvironmentResourceNames("production");
    const stagingNames = getEnvironmentResourceNames("staging");
    expect(stagingNames.importsQueue).not.toBe(prodNames.importsQueue);
    expect(stagingNames.eventsQueue).not.toBe(prodNames.eventsQueue);
    expect(stagingNames.salesReportWorkflow).not.toBe(prodNames.salesReportWorkflow);

    const user = await createUserAndOrg(worker, env, {
      email: "obs-parity@example.invalid",
      name: "Parity User",
      orgId: "org-obs-parity",
      tier: "shared",
      role: "admin",
    });

    const toolsRes = await callMcp<{ tools: Array<{ name: string }> }>(
      worker,
      env,
      user.token,
      "tools/list",
    );
    expect(toolsRes.status).toBe(200);
    const liveTools = new Set(toolsRes.result.tools.map((t) => t.name));

    const resList = await callMcp<{ resources: Array<{ uri: string }> }>(
      worker,
      env,
      user.token,
      "resources/list",
    );
    expect(resList.status).toBe(200);
    const liveResources = new Set(resList.result.resources.map((r) => r.uri));

    expect(evalCatalog.prompts).toHaveLength(30);
    expect(evalCatalog.prompts.filter((p) => p.persona === "manager")).toHaveLength(15);
    expect(evalCatalog.prompts.filter((p) => p.persona === "staff")).toHaveLength(15);

    for (const item of evalCatalog.prompts) {
      expect(liveTools.has(item.expectedTool)).toBe(true);
      if ("allowedAlternativeTools" in item && Array.isArray(item.allowedAlternativeTools)) {
        for (const alt of item.allowedAlternativeTools) {
          expect(liveTools.has(alt)).toBe(true);
        }
      }
      if (item.expectedWidget) {
        expect(liveResources.has(item.expectedWidget)).toBe(true);
      }
    }
  });

  it("emits PII-free structured JSON logs across allowed, 202 confirm_required, 403 RBAC, 404 cross-tenant, and 401 requests", async () => {
    const capturedLogs: EmittedStructuredLog[] = [];
    setObservabilityLogSinkForTests((entry) => {
      capturedLogs.push(entry);
    });

    const db = createObsMemDb();
    db.customers.push(
      {
        org_id: "org-obs-alpha",
        customer_id: "CUST-A1",
        name: "Al-Noor Wholesale Private",
        email: "secret-buyer@alnoor.invalid",
        city: "Lahore",
      },
      {
        org_id: "org-obs-beta",
        customer_id: "CUST-B1",
        name: "Beta Confidential Corp",
        email: "ceo@beta.invalid",
        city: "Karachi",
      },
    );
    db.products.push({
      org_id: "org-obs-alpha",
      product_id: "PROD-1",
      sku: "OIL-5L",
      name: "Cooking Oil 5L",
      category_name: "Groceries",
      current_unit_price: 2550,
    });
    db.orders.push(
      {
        org_id: "org-obs-alpha",
        order_id: "ORD-A1",
        customer_id: "CUST-A1",
        order_date: "2026-12-10",
        status: "confirmed",
        note: null,
      },
      {
        org_id: "org-obs-beta",
        order_id: "ORD-B1",
        customer_id: "CUST-B1",
        order_date: "2026-12-10",
        status: "confirmed",
        note: null,
      },
    );
    db.orderItems.push({
      org_id: "org-obs-alpha",
      order_id: "ORD-A1",
      line_no: 1,
      product_id: "PROD-1",
      quantity: 2,
      unit_price: 2550,
    });

    const worker = createWorker({ createClient: () => createObsRlsClient(db) });

    // 1. Unauthenticated /mcp -> 401 structured log
    const unauth = await callMcp(worker, env, "", "tools/list");
    expect(unauth.status).toBe(401);

    // 2. Setup two companies + a shared-company staff member
    const adminA = await createUserAndOrg(worker, env, {
      email: "admin-a@obs.invalid",
      name: "Admin Alpha",
      orgId: "org-obs-alpha",
      tier: "shared",
      role: "admin",
    });
    const staffA = await createUserAndOrg(worker, env, {
      email: "staff-a@obs.invalid",
      name: "Staff Alpha",
      orgId: "org-obs-alpha",
      tier: "shared",
      role: "member",
    });

    // 3. Allowed widget call (list_orders by adminA -> 200, isWidget: true, isolated to Org A)
    const listRes = await callMcp<{ isError?: boolean; structuredContent?: { orders: Array<{ orderId: string }> } }>(
      worker,
      env,
      adminA.token,
      "tools/call",
      { name: "list_orders", arguments: {} },
    );
    expect(listRes.status).toBe(200);
    expect(listRes.result.isError).not.toBe(true);
    expect(listRes.result.structuredContent?.orders.map((o) => o.orderId)).toEqual(["ORD-A1"]);

    // 4. Staff member blocked from admin-only invite_member -> 403 errorType=forbidden_403
    const rbacRes = await callMcp<{ isError?: boolean; content: Array<{ text: string }> }>(
      worker,
      env,
      staffA.token,
      "tools/call",
      { name: "invite_member", arguments: { email: "newrep@obs.invalid", role: "member" } },
    );
    expect(rbacRes.status).toBe(200);
    expect(rbacRes.result.isError).toBe(true);
    expect(rbacRes.result.content[0]!.text).toContain("Forbidden (403)");

    // 5. Cross-tenant probe from adminA onto ORD-B1 -> not_found (404 in tool log)
    const probeRes = await callMcp<{ isError?: boolean; content: Array<{ text: string }> }>(
      worker,
      env,
      adminA.token,
      "tools/call",
      { name: "get_order", arguments: { id: "ORD-B1" } },
    );
    expect(probeRes.status).toBe(200);
    expect(probeRes.result.isError).toBe(true);
    expect(probeRes.result.content[0]!.text).toBe('Order "ORD-B1" was not found.');

    // 6. Destructive call without confirmation -> confirm_required (statusCode 202 in tool log)
    const cancelPrompt = await callMcp<{
      structuredContent?: { confirmationRequired?: boolean; confirmationToken?: string };
    }>(worker, env, adminA.token, "tools/call", {
      name: "cancel_order",
      arguments: { orderId: "ORD-A1" },
    });
    expect(cancelPrompt.status).toBe(200);
    expect(cancelPrompt.result.structuredContent?.confirmationRequired).toBe(true);
    expect(typeof cancelPrompt.result.structuredContent?.confirmationToken).toBe("string");

    // Verify captured structured logs
    expect(
      capturedLogs.some((l) => l.event === "mcp_http_request" && l.statusCode === 401 && l.outcome === "unauthorized"),
    ).toBe(true);

    const listToolLog = capturedLogs.find(
      (l) => l.event === "mcp_tool_call" && l.toolName === "list_orders",
    );
    expect(listToolLog).toBeDefined();
    expect(listToolLog!.orgId).toBe("org-obs-alpha");
    expect(listToolLog!.userId).toBe(adminA.userId);
    expect(listToolLog!.role).toBe("admin");
    expect(listToolLog!.tier).toBe("shared");
    expect(listToolLog!.isWidget).toBe(true);
    expect(listToolLog!.outcome).toBe("allowed");
    expect(listToolLog!.statusCode).toBe(200);
    expect(typeof listToolLog!.durationMs).toBe("number");

    const rbacToolLog = capturedLogs.find(
      (l) => l.event === "mcp_tool_call" && l.toolName === "invite_member",
    );
    expect(rbacToolLog?.outcome).toBe("denied_or_error");
    expect(rbacToolLog?.statusCode).toBe(403);
    expect(rbacToolLog?.errorType).toBe("forbidden_403");
    expect(rbacToolLog?.userId).toBe(staffA.userId);

    const crossTenantLog = capturedLogs.find(
      (l) => l.event === "mcp_tool_call" && l.toolName === "get_order",
    );
    expect(crossTenantLog?.outcome).toBe("denied_or_error");
    expect(crossTenantLog?.statusCode).toBe(404);
    expect(crossTenantLog?.errorType).toBe("not_found");

    const confirmLog = capturedLogs.find(
      (l) => l.event === "mcp_tool_call" && l.toolName === "cancel_order",
    );
    expect(confirmLog?.outcome).toBe("confirm_required");
    expect(confirmLog?.statusCode).toBe(202);

    // Zero leaked customer PII, bearer tokens, or server secrets across all structured logs
    const serializedAll = JSON.stringify(capturedLogs);
    expect(serializedAll).not.toContain("secret-buyer@alnoor.invalid");
    expect(serializedAll).not.toContain("ceo@beta.invalid");
    expect(serializedAll).not.toContain("Al-Noor Wholesale Private");
    expect(serializedAll).not.toContain("Beta Confidential Corp");
    expect(serializedAll).not.toContain(adminA.token);
    expect(serializedAll).not.toContain(staffA.token);
    expect(serializedAll).not.toContain("ORD-B1");
  });
});
