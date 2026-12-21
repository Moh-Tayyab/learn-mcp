import { maybeHandleLegacyBillingQuery } from "../helpers/billing-sql-stub.js";
import {
  applyD1Migrations,
  createExecutionContext,
  env,
  introspectWorkflow,
} from "cloudflare:test";
import {
  TASKS_EXTENSION_ID_V2,
  isDetailedTaskV2,
  isToolCallTaskResultV2,
  withTaskCapabilityV2,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgClientLike, QueryResultRow } from "../../src/db.js";
import { createWorker } from "../../src/index.js";
import type { SalesReportStatus } from "../../src/report-queries.js";
import { setWorkflowRouterOptionsForTests } from "../../src/sales-report-workflow.js";

interface TaskMemCustomer {
  org_id: string;
  customer_id: string;
  name: string;
}

interface TaskMemProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
}

interface TaskMemOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
}

interface TaskMemOrderItem {
  org_id: string;
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface TaskMemSettings {
  org_id: string;
  currency: string;
}

interface TaskMemReport {
  org_id: string;
  report_id: string;
  workflow_instance_id: string;
  started_by_user_id: string;
  request_id: string;
  period_start: string;
  period_end: string;
  status: SalesReportStatus;
  current_step: string;
  status_message: string | null;
  estimated_orders: number;
  estimated_pages: number;
  total_pages: number;
  pages_scanned: number;
  total_orders: number;
  total_units: number;
  total_revenue: number;
  currency: string;
  require_manager_approval: boolean;
  input_request_key: string | null;
  input_request_json: unknown;
  input_response_json: unknown;
  ttl_ms: number;
  summary_json: unknown;
  approved_by_user_id: string | null;
  approval_note: string | null;
  approved_at: string | null;
  published_at: string | null;
  cancelled_at: string | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
}

interface TaskMemDb {
  settings: TaskMemSettings[];
  customers: TaskMemCustomer[];
  products: TaskMemProduct[];
  orders: TaskMemOrder[];
  orderItems: TaskMemOrderItem[];
  reports: TaskMemReport[];
}

function createTaskMemDb(): TaskMemDb {
  return {
    settings: [],
    customers: [],
    products: [],
    orders: [],
    orderItems: [],
    reports: [],
  };
}

function createTaskRlsClient(db: TaskMemDb): PgClientLike {
  let inTx = false;
  let activeTenantId = "";
  let snapshot: TaskMemDb | null = null;

  const rls = <T extends { org_id: string }>(rows: T[]): T[] =>
    activeTenantId ? rows.filter((r) => r.org_id === activeTenantId) : [];

  const cloneDb = (): TaskMemDb => ({
    settings: db.settings.map((r) => ({ ...r })),
    customers: db.customers.map((r) => ({ ...r })),
    products: db.products.map((r) => ({ ...r })),
    orders: db.orders.map((r) => ({ ...r })),
    orderItems: db.orderItems.map((r) => ({ ...r })),
    reports: db.reports.map((r) => ({ ...r })),
  });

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
        snapshot = cloneDb();
        return { rows: [], rowCount: 0 };
      }
      if (sql === "COMMIT") {
        inTx = false;
        activeTenantId = "";
        snapshot = null;
        return { rows: [], rowCount: 0 };
      }
      if (sql === "ROLLBACK") {
        if (snapshot) {
          db.settings = snapshot.settings;
          db.customers = snapshot.customers;
          db.products = snapshot.products;
          db.orders = snapshot.orders;
          db.orderItems = snapshot.orderItems;
          db.reports = snapshot.reports;
        }
        inTx = false;
        activeTenantId = "";
        snapshot = null;
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith("SELECT set_config('app.tenant_id'")) {
        activeTenantId = String(values[0] ?? "");
        return { rows: [{ set_config: activeTenantId } as unknown as R], rowCount: 1 };
      }
      if (!inTx) activeTenantId = "";

      if (sql.includes("FROM public.company_settings")) {
        const orgId = String(values[0]);
        const row = rls(db.settings).find((s) => s.org_id === orgId);
        return {
          rows: (row
            ? [
                {
                  org_id: row.org_id,
                  currency: row.currency,
                  timezone: "Asia/Karachi",
                  default_page_size: 10,
                  low_stock_threshold: 25,
                  monthly_sales_threshold: 100000,
                  updated_at: "2026-12-13T00:00:00Z",
                },
              ]
            : []) as unknown as R[],
          rowCount: row ? 1 : 0,
        };
      }

      if (sql.startsWith("INSERT INTO public.sales_reports ")) {
        const [
          orgId,
          reportId,
          wfId,
          userId,
          reqId,
          pStart,
          pEnd,
          currentStep,
          statusMessage,
          currency,
          requireManagerApproval,
          ttlMs,
        ] = values as [
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          boolean,
          number,
        ];
        if (!activeTenantId || activeTenantId !== orgId) throw new Error("RLS insert denied");
        const exists = db.reports.some((r) => r.org_id === orgId && r.report_id === reportId);
        if (!exists) {
          const now = "2026-12-13T00:00:00Z";
          db.reports.push({
            org_id: orgId,
            report_id: reportId,
            workflow_instance_id: wfId,
            started_by_user_id: userId,
            request_id: reqId,
            period_start: pStart,
            period_end: pEnd,
            status: "running",
            current_step: currentStep,
            status_message: statusMessage ?? null,
            estimated_orders: 0,
            estimated_pages: 0,
            total_pages: 0,
            pages_scanned: 0,
            total_orders: 0,
            total_units: 0,
            total_revenue: 0,
            currency,
            require_manager_approval: requireManagerApproval ?? false,
            input_request_key: null,
            input_request_json: null,
            input_response_json: null,
            ttl_ms: ttlMs ?? 86_400_000,
            summary_json: null,
            approved_by_user_id: null,
            approval_note: null,
            approved_at: null,
            published_at: null,
            cancelled_at: null,
            failure_reason: null,
            created_at: now,
            updated_at: now,
          });
        }
        return { rows: [], rowCount: exists ? 0 : 1 };
      }

      if (sql.startsWith("SELECT COUNT(*)::int AS cnt FROM public.orders o")) {
        const [orgId, periodStart, periodEnd] = values as [string, string, string];
        const cnt = rls(db.orders).filter(
          (o) =>
            o.org_id === orgId &&
            o.order_date >= periodStart &&
            o.order_date <= periodEnd &&
            o.status !== "cancelled",
        ).length;
        return { rows: [{ cnt } as unknown as R], rowCount: 1 };
      }

      if (sql.startsWith("UPDATE public.sales_reports SET estimated_orders = $3")) {
        const [orgId, reportId, estimatedOrders, estimatedPages, statusMessage] = values as [
          string,
          string,
          number,
          number,
          string,
        ];
        const row = rls(db.reports).find((r) => r.org_id === orgId && r.report_id === reportId);
        if (row) {
          row.estimated_orders = estimatedOrders;
          row.estimated_pages = estimatedPages;
          row.total_pages = estimatedPages;
          row.current_step = "estimate-report-scope";
          row.status_message = statusMessage;
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("UPDATE public.sales_reports SET status = 'awaiting_confirmation'")) {
        const [orgId, reportId, statusMessage, key, reqJson] = values as [
          string,
          string,
          string,
          string,
          string,
        ];
        const row = rls(db.reports).find((r) => r.org_id === orgId && r.report_id === reportId);
        if (row && (row.status === "running" || row.status === "awaiting_confirmation")) {
          row.status = "awaiting_confirmation";
          row.current_step = "wait-for-large-scope-confirm";
          row.status_message = statusMessage;
          row.input_request_key = key;
          row.input_request_json = JSON.parse(reqJson);
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("UPDATE public.sales_reports SET status = 'running', current_step = 'scan-orders-confirmed'")) {
        const [orgId, reportId, statusMessage, respJson] = values as [string, string, string, string];
        const row = rls(db.reports).find((r) => r.org_id === orgId && r.report_id === reportId);
        if (row && (row.status === "running" || row.status === "awaiting_confirmation")) {
          row.status = "running";
          row.current_step = "scan-orders-confirmed";
          row.status_message = statusMessage;
          row.input_response_json = JSON.parse(respJson);
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.includes("FROM public.orders o") && sql.includes("JOIN public.customers c")) {
        const orgId = String(values[0]);
        const periodStart = String(values[1]);
        const periodEnd = String(values[2]);
        const hasCursor = values.length === 6;
        const cursorDate = hasCursor ? String(values[3]) : null;
        const cursorOrderId = hasCursor ? String(values[4]) : null;
        const limit = Number(hasCursor ? values[5] : values[3]);

        const matching = rls(db.orders)
          .filter(
            (o) =>
              o.org_id === orgId &&
              o.order_date >= periodStart &&
              o.order_date <= periodEnd &&
              o.status !== "cancelled" &&
              (!hasCursor ||
                o.order_date > cursorDate! ||
                (o.order_date === cursorDate! && o.order_id > cursorOrderId!)),
          )
          .sort((a, b) => a.order_date.localeCompare(b.order_date) || a.order_id.localeCompare(b.order_id))
          .slice(0, limit)
          .map((o) => {
            const cust = rls(db.customers).find((c) => c.org_id === o.org_id && c.customer_id === o.customer_id);
            return {
              order_id: o.order_id,
              order_date: o.order_date,
              customer_id: o.customer_id,
              customer_name: cust?.name ?? o.customer_id,
            };
          });
        return { rows: matching as unknown as R[], rowCount: matching.length };
      }

      if (sql.includes("FROM public.order_items oi") && sql.includes("JOIN public.products p")) {
        const orgId = String(values[0]);
        const orderIds = new Set(values[1] as string[]);
        const rows = rls(db.orderItems)
          .filter((oi) => oi.org_id === orgId && orderIds.has(oi.order_id))
          .sort((a, b) => a.order_id.localeCompare(b.order_id) || a.line_no - b.line_no)
          .map((oi) => {
            const prod = rls(db.products).find((p) => p.org_id === oi.org_id && p.product_id === oi.product_id);
            return {
              order_id: oi.order_id,
              product_id: oi.product_id,
              sku: prod?.sku ?? oi.product_id,
              product_name: prod?.name ?? oi.product_id,
              quantity: oi.quantity,
              unit_price: oi.unit_price,
            };
          });
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.startsWith("UPDATE public.sales_reports SET pages_scanned = GREATEST")) {
        const [
          orgId,
          reportId,
          pageNo,
          totalOrders,
          totalUnits,
          totalRevenue,
          stepName,
          currency,
          hasMore,
          progressMessage,
        ] = values as [string, string, number, number, number, number, string, string, boolean, string];
        const row = rls(db.reports).find((r) => r.org_id === orgId && r.report_id === reportId);
        if (row) {
          row.pages_scanned = Math.max(row.pages_scanned, pageNo);
          row.total_pages = hasMore ? Math.max(row.total_pages, pageNo) : pageNo;
          row.total_orders = totalOrders;
          row.total_units = totalUnits;
          row.total_revenue = totalRevenue;
          row.current_step = stepName;
          row.currency = currency;
          row.status_message = progressMessage;
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("UPDATE public.sales_reports SET status = $9, current_step = $10")) {
        const [
          orgId,
          reportId,
          pagesScanned,
          totalOrders,
          totalUnits,
          totalRevenue,
          currency,
          summaryRaw,
          nextStatus,
          nextStep,
          nextMessage,
        ] = values as [
          string,
          string,
          number,
          number,
          number,
          number,
          string,
          string,
          SalesReportStatus,
          string,
          string,
        ];
        const row = rls(db.reports).find((r) => r.org_id === orgId && r.report_id === reportId);
        if (row) {
          row.status = nextStatus;
          row.current_step = nextStep;
          row.status_message = nextMessage;
          row.pages_scanned = pagesScanned;
          row.total_pages = Math.max(row.total_pages, pagesScanned);
          row.total_orders = totalOrders;
          row.total_units = totalUnits;
          row.total_revenue = totalRevenue;
          row.currency = currency;
          row.summary_json = JSON.parse(summaryRaw);
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("UPDATE public.sales_reports SET status = 'published'")) {
        const [orgId, reportId, approverId, note, approvedAt, statusMessage] = values as [
          string,
          string,
          string | null,
          string | null,
          string | null,
          string | null,
        ];
        const row = rls(db.reports).find((r) => r.org_id === orgId && r.report_id === reportId);
        if (row) {
          row.status = "published";
          row.current_step = "published";
          row.status_message = statusMessage ?? "Report completed and published.";
          if (approverId !== null) row.approved_by_user_id = approverId;
          if (note !== null) row.approval_note = note;
          if (approvedAt !== null) row.approved_at ??= approvedAt;
          row.published_at = "2026-12-13T00:05:00Z";
          row.failure_reason = null;
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("UPDATE public.sales_reports SET status = 'refused'")) {
        const [orgId, reportId, currentStep, reason, approverId, note] = values as [
          string,
          string,
          string,
          string,
          string | null,
          string | null,
        ];
        const row = rls(db.reports).find((r) => r.org_id === orgId && r.report_id === reportId);
        if (row) {
          row.status = "refused";
          row.current_step = currentStep;
          row.status_message = reason;
          row.failure_reason = reason;
          if (approverId !== null) row.approved_by_user_id = approverId;
          if (note !== null) row.approval_note = note;
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("UPDATE public.sales_reports SET status = 'failed'")) {
        const [orgId, reportId, currentStep, reason] = values as [string, string, string, string];
        const row = rls(db.reports).find((r) => r.org_id === orgId && r.report_id === reportId);
        if (row) {
          row.status = "failed";
          row.current_step = currentStep;
          row.status_message = reason;
          row.failure_reason = reason;
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("UPDATE public.sales_reports SET status = 'cancelled'")) {
        const [orgId, reportId, reason, inputRespRaw] = values as [
          string,
          string,
          string,
          string | null,
        ];
        const row = rls(db.reports).find((r) => r.org_id === orgId && r.report_id === reportId);
        if (
          row &&
          (row.status === "running" ||
            row.status === "awaiting_confirmation" ||
            row.status === "awaiting_approval")
        ) {
          row.status = "cancelled";
          row.current_step = "cancelled";
          row.status_message = reason;
          row.failure_reason = reason;
          row.cancelled_at = row.cancelled_at ?? "2026-12-13T00:05:00Z";
          if (inputRespRaw !== null) row.input_response_json = JSON.parse(inputRespRaw);
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.includes("FROM public.sales_reports WHERE org_id = $1 AND report_id = $2 AND started_by_user_id = $3")) {
        const [orgId, reportId, userId] = values as [string, string, string];
        const found = rls(db.reports).filter(
          (r) => r.org_id === orgId && r.report_id === reportId && r.started_by_user_id === userId,
        );
        return { rows: found as unknown as R[], rowCount: found.length };
      }

      if (sql.includes("FROM public.sales_reports WHERE org_id = $1 AND report_id = $2")) {
        const [orgId, reportId] = values as [string, string];
        const found = rls(db.reports).filter((r) => r.org_id === orgId && r.report_id === reportId);
        return { rows: found as unknown as R[], rowCount: found.length };
      }

      if (sql.includes("FROM public.sales_reports WHERE org_id = $1 ORDER BY")) {
        const [orgId, limit] = values as [string, number];
        const found = rls(db.reports)
          .filter((r) => r.org_id === orgId)
          .slice(0, limit);
        return { rows: found as unknown as R[], rowCount: found.length };
      }

      if (sql.includes("public.tool_audit_log")) {
        return { rows: [], rowCount: 0 };
      }

      const billingHandled = maybeHandleLegacyBillingQuery<R>(sql, activeTenantId);
      if (billingHandled) return billingHandled;

      throw new Error(`Unhandled SQL in tasks test client: ${sql}`);
    },
  };
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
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
  for (const [k, v] of loc.searchParams.entries()) if (allowed.has(k)) out.append(k, v);
  return out.toString();
}

async function setupUserWithOrgs(
  worker: ExportedHandler<Env>,
  workerEnv: Env,
  email: string,
  name: string,
  orgs: Array<{ orgId: string; tier: "shared" | "enterprise"; role: "admin" | "member" }>,
): Promise<{ userId: string; cookie: string }> {
  const ctx = createExecutionContext();
  const signUp = await worker.fetch!(
    new Request("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({ email, password: "TestPassword123!", name }),
    }),
    workerEnv,
    ctx,
  );
  expect(signUp.status).toBe(200);
  const cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
  const body = (await signUp.json()) as { user: { id: string } };
  const userId = body.user.id;

  const now = Date.now();
  for (const o of orgs) {
    await workerEnv.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?1, ?2, ?3, ?4)`,
    )
      .bind(o.orgId, o.orgId, o.orgId, now)
      .run();
    await workerEnv.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding") VALUES (?1, ?2, ?3)`,
    )
      .bind(o.orgId, o.tier, o.tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE")
      .run();
    await workerEnv.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)`,
    )
      .bind(crypto.randomUUID(), o.orgId, userId, o.role, now)
      .run();
  }

  return { userId, cookie };
}

async function issueTokenForOrg(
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
        client_name: "Tasks Test Client",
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
      `http://localhost/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&response_type=code&scope=${encodeURIComponent("openid profile email sales:read sales:write")}&state=tk&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("http://localhost/mcp")}`,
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
  const { access_token } = (await tokRes.json()) as { access_token: string };
  return access_token;
}

async function mcpModernRpc<T = Record<string, unknown>>(
  worker: ExportedHandler<Env>,
  workerEnv: Env,
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
  options: { declareTasks?: boolean } = { declareTasks: true },
): Promise<{
  status: number;
  result?: T;
  error?: { code: number; message: string };
}> {
  const ctx = createExecutionContext();
  const baseParams =
    options.declareTasks === false
      ? {
          ...params,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_CAPABILITIES_META_KEY]: { extensions: {} },
          },
        }
      : withTaskCapabilityV2({
          ...params,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            ...(typeof params["_meta"] === "object" && params["_meta"] !== null
              ? (params["_meta"] as Record<string, unknown>)
              : {}),
          },
        });

  const headers: Record<string, string> = {
    Host: "localhost",
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (method === "tools/call" && typeof params["name"] === "string") {
    headers["Mcp-Name"] = params["name"];
  } else if (typeof params["taskId"] === "string") {
    headers["Mcp-Name"] = params["taskId"];
  }

  const res = await worker.fetch!(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: baseParams }),
    }),
    workerEnv,
    ctx,
  );
  const text = await res.text();
  const payload = text.startsWith("event:")
    ? JSON.parse(text.split(/\r?\n/).find((l) => l.startsWith("data: "))!.slice(6))
    : JSON.parse(text);
  const sc = payload.result?.structuredContent as
    | { confirmationRequired?: boolean; confirmationToken?: string; expectedConfirmText?: string }
    | undefined;
  const origArgs =
    typeof params["arguments"] === "object" && params["arguments"] !== null
      ? (params["arguments"] as Record<string, unknown>)
      : {};
  if (
    method === "tools/call" &&
    (params["name"] === "generate_sales_report" || params["name"] === "start_sales_report") &&
    sc?.confirmationRequired === true &&
    typeof sc.confirmationToken === "string" &&
    typeof sc.expectedConfirmText === "string" &&
    origArgs.confirmationToken === undefined
  ) {
    return mcpModernRpc<T>(
      worker,
      workerEnv,
      accessToken,
      method,
      {
        ...params,
        arguments: {
          ...origArgs,
          confirmationToken: sc.confirmationToken,
          confirmText: sc.expectedConfirmText,
        },
      },
      options,
    );
  }
  return {
    status: res.status,
    result: payload.result as T | undefined,
    error: payload.error as { code: number; message: string } | undefined,
  };
}

function seedMultiYearSalesData(sharedDb: TaskMemDb, enterpriseDb: TaskMemDb): void {
  sharedDb.settings.push({ org_id: "org-shared-a", currency: "PKR" });
  sharedDb.customers.push(
    { org_id: "org-shared-a", customer_id: "CUST-A1", name: "Karachi Foods" },
    { org_id: "org-shared-a", customer_id: "CUST-A2", name: "Lahore Mart" },
  );
  sharedDb.products.push(
    { org_id: "org-shared-a", product_id: "RICE-10K", sku: "RICE-10K", name: "Basmati Rice 10kg" },
    { org_id: "org-shared-a", product_id: "OIL-5L", sku: "OIL-5L", name: "Cooking Oil 5L" },
  );
  // 2 orders inside <= 1 year window, plus 1 order in early 2025 (> 1 year span) + 1 cancelled order
  sharedDb.orders.push(
    { org_id: "org-shared-a", order_id: "ORD-2025", customer_id: "CUST-A1", order_date: "2025-03-15", status: "delivered" },
    { org_id: "org-shared-a", order_id: "ORD-2026-1", customer_id: "CUST-A1", order_date: "2026-06-10", status: "delivered" },
    { org_id: "org-shared-a", order_id: "ORD-2026-2", customer_id: "CUST-A2", order_date: "2026-09-22", status: "confirmed" },
    { org_id: "org-shared-a", order_id: "ORD-CANC", customer_id: "CUST-A1", order_date: "2026-09-25", status: "cancelled" },
  );
  sharedDb.orderItems.push(
    { org_id: "org-shared-a", order_id: "ORD-2025", line_no: 1, product_id: "RICE-10K", quantity: 3, unit_price: 3400 },
    { org_id: "org-shared-a", order_id: "ORD-2026-1", line_no: 1, product_id: "RICE-10K", quantity: 2, unit_price: 3400 },
    { org_id: "org-shared-a", order_id: "ORD-2026-2", line_no: 1, product_id: "OIL-5L", quantity: 4, unit_price: 2550 },
    { org_id: "org-shared-a", order_id: "ORD-CANC", line_no: 1, product_id: "OIL-5L", quantity: 10, unit_price: 2550 },
  );

  enterpriseDb.settings.push({ org_id: "org-ent-beta", currency: "USD" });
  enterpriseDb.customers.push({ org_id: "org-ent-beta", customer_id: "CUST-B1", name: "Gulf Medical" });
  enterpriseDb.products.push({ org_id: "org-ent-beta", product_id: "ENT-50L", sku: "ENT-50L", name: "Vaccine Cooler 50L" });
  enterpriseDb.orders.push({ org_id: "org-ent-beta", order_id: "ORD-ENT-1", customer_id: "CUST-B1", order_date: "2026-08-01", status: "confirmed" });
  enterpriseDb.orderItems.push({ org_id: "org-ent-beta", order_id: "ORD-ENT-1", line_no: 1, product_id: "ENT-50L", quantity: 5, unit_price: 420 });
}

describe("Step 14 MCP Tasks Extension, Large-Scope Confirmation & Tenant Isolation", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS ?? []);
  });

  beforeEach(async () => {
    await env.AUTH_DB.exec(
      `DELETE FROM "oauthAccessToken"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthConsent"; DELETE FROM "oauthClient"; DELETE FROM "invitation"; DELETE FROM "member"; DELETE FROM "session"; DELETE FROM "account"; DELETE FROM "tenants"; DELETE FROM "organization"; DELETE FROM "user";`,
    );
    setWorkflowRouterOptionsForTests(undefined);
  });

  it("advertises io.modelcontextprotocol/tasks, returns CreateTaskResultV2 handle, and polls tasks/get to completion", async () => {
    const sharedDb = createTaskMemDb();
    const enterpriseDb = createTaskMemDb();
    seedMultiYearSalesData(sharedDb, enterpriseDb);

    const routerOpts = {
      createClient: (binding?: string) =>
        createTaskRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? enterpriseDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOpts);
    const worker = createWorker(routerOpts);

    const alice = await setupUserWithOrgs(worker, env, "tasks-alice@example.invalid", "Alice", [
      { orgId: "org-shared-a", tier: "shared", role: "member" },
    ]);
    const token = await issueTokenForOrg(worker, env, alice.cookie, "org-shared-a");

    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
    });

    // 1. Discover Tasks capability on 2026-07-28 without deprecated 2025 fields
    const discoverRes = await mcpModernRpc<{
      capabilities?: { extensions?: Record<string, unknown>; tasks?: unknown };
    }>(worker, env, token, "server/discover", {});
    expect(discoverRes.status).toBe(200);
    expect(discoverRes.result?.capabilities?.extensions?.[TASKS_EXTENSION_ID_V2]).toEqual({});
    expect(discoverRes.result?.capabilities?.tasks).toBeUndefined();

    // 2. Call generate_sales_report WITH client Tasks capability -> immediate CreateTaskResultV2
    const createRes = await mcpModernRpc<Record<string, unknown>>(
      worker,
      env,
      token,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: {
          periodStart: "2026-01-01",
          periodEnd: "2026-12-13",
          pageSize: 1,
          prePublishDelaySeconds: 0,
        },
      },
      { declareTasks: true },
    );
    expect(createRes.error).toBeUndefined();
    expect(isToolCallTaskResultV2("tools/call", createRes.result)).toBe(true);
    const taskId = String(createRes.result!.taskId);

    // 3. Drive workflow and verify tasks/get reaches completed with structured report payload
    const instancesAfterFirst = await introspector.get();
    expect(instancesAfterFirst).toHaveLength(1);
    const instance = instancesAfterFirst[0]!;
    await instance.waitForStatus("complete");

    const getRes = await mcpModernRpc<Record<string, unknown>>(
      worker,
      env,
      token,
      "tasks/get",
      { taskId },
    );
    expect(getRes.error).toBeUndefined();
    expect(isDetailedTaskV2(getRes.result)).toBe(true);
    expect(getRes.result?.status).toBe("completed");
    const completedResult = getRes.result?.result as {
      structuredContent?: {
        report?: {
          orgId: string;
          totalOrders: number;
          totalRevenue: number;
          pagesScanned: number;
        };
      };
    };
    expect(completedResult.structuredContent?.report?.orgId).toBe("org-shared-a");
    expect(completedResult.structuredContent?.report?.totalOrders).toBe(2);
    expect(completedResult.structuredContent?.report?.totalRevenue).toBe(17_000);
    expect(completedResult.structuredContent?.report?.pagesScanned).toBe(2);

    // 4. Non-Tasks client receives normal CallToolResult fallback instead of CreateTaskResultV2
    const fallbackRes = await mcpModernRpc<{
      structuredContent?: { report?: { reportId: string }; tasksSupported?: boolean };
    }>(
      worker,
      env,
      token,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: {
          periodStart: "2026-01-01",
          periodEnd: "2026-12-13",
          prePublishDelaySeconds: 0,
        },
      },
      { declareTasks: false },
    );
    expect(fallbackRes.result?.structuredContent?.tasksSupported).toBe(false);
    const instancesAfterSecond = await introspector.get();
    expect(instancesAfterSecond).toHaveLength(2);
    const fbWf = instancesAfterSecond[1]!;
    await fbWf.waitForStatus("complete");
  });

  it("pauses >1-year reports in input_required, enforces starter-only tasks/update, and completes on accept", async () => {
    const sharedDb = createTaskMemDb();
    const enterpriseDb = createTaskMemDb();
    seedMultiYearSalesData(sharedDb, enterpriseDb);

    const routerOpts = {
      createClient: (binding?: string) =>
        createTaskRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? enterpriseDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOpts);
    const worker = createWorker(routerOpts);

    const alice = await setupUserWithOrgs(worker, env, "large-alice@example.invalid", "Alice", [
      { orgId: "org-shared-a", tier: "shared", role: "member" },
    ]);
    const colleagueAdmin = await setupUserWithOrgs(
      worker,
      env,
      "large-bob@example.invalid",
      "Bob",
      [{ orgId: "org-shared-a", tier: "shared", role: "admin" }],
    );
    const aliceToken = await issueTokenForOrg(worker, env, alice.cookie, "org-shared-a");
    const bobToken = await issueTokenForOrg(worker, env, colleagueAdmin.cookie, "org-shared-a");

    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
    });

    const createRes = await mcpModernRpc<Record<string, unknown>>(
      worker,
      env,
      aliceToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: {
          periodStart: "2025-01-01",
          periodEnd: "2026-12-13",
          pageSize: 2,
          prePublishDelaySeconds: 0,
        },
      },
      { declareTasks: true },
    );
    const taskId = String(createRes.result!.taskId);
    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "prepare-large-scope-confirmation" });

    const paused = await mcpModernRpc<{
      status: string;
      statusMessage?: string;
      inputRequests?: Record<string, { method: string; params: { message: string } }>;
    }>(worker, env, aliceToken, "tasks/get", { taskId });
    expect(isDetailedTaskV2(paused.result)).toBe(true);
    expect(paused.result?.status).toBe("input_required");
    expect(paused.result?.inputRequests?.["confirm_large_scope"]?.method).toBe("elicitation/create");
    expect(paused.result?.inputRequests?.["confirm_large_scope"]?.params.message).toContain(
      "~3 non-cancelled order(s)",
    );

    // Colleague admin in the same company cannot answer another caller's confirmation prompt
    const intruderUpdate = await mcpModernRpc(
      worker,
      env,
      bobToken,
      "tasks/update",
      {
        taskId,
        inputResponses: {
          confirm_large_scope: {
            action: "accept",
            content: { confirm: true },
          },
        },
      },
    );
    expect(intruderUpdate.error?.code).toBe(-32602);
    expect(intruderUpdate.error?.message).toContain("Only the user who started task");

    // Starter answers confirm: true via tasks/update -> resumes and includes 2025 + 2026 orders
    const updateRes = await mcpModernRpc<{ resultType: string }>(
      worker,
      env,
      aliceToken,
      "tasks/update",
      {
        taskId,
        inputResponses: {
          confirm_large_scope: {
            action: "accept",
            content: { confirm: true, note: "2-year fiscal review" },
          },
        },
      },
    );
    expect(updateRes.error).toBeUndefined();
    expect(updateRes.result?.resultType).toBe("complete");

    await instance.waitForStatus("complete");

    const finished = await mcpModernRpc<{
      status: string;
      result?: {
        structuredContent?: {
          report?: { totalOrders: number; totalRevenue: number };
        };
      };
    }>(worker, env, aliceToken, "tasks/get", { taskId });
    expect(finished.result?.status).toBe("completed");
    expect(finished.result?.result?.structuredContent?.report?.totalOrders).toBe(3);
    expect(finished.result?.result?.structuredContent?.report?.totalRevenue).toBe(27_200);
  });

  it("cancels cleanly when starter is removed from the company during input_required wait", async () => {
    const sharedDb = createTaskMemDb();
    const enterpriseDb = createTaskMemDb();
    seedMultiYearSalesData(sharedDb, enterpriseDb);

    const routerOpts = {
      createClient: (binding?: string) =>
        createTaskRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? enterpriseDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOpts);
    const worker = createWorker(routerOpts);

    const alice = await setupUserWithOrgs(worker, env, "removed-starter@example.invalid", "Alice", [
      { orgId: "org-shared-a", tier: "shared", role: "member" },
    ]);
    const aliceToken = await issueTokenForOrg(worker, env, alice.cookie, "org-shared-a");

    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
    });

    const createRes = await mcpModernRpc<Record<string, unknown>>(
      worker,
      env,
      aliceToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: {
          periodStart: "2025-01-01",
          periodEnd: "2026-12-13",
          prePublishDelaySeconds: 0,
        },
      },
      { declareTasks: true },
    );
    const taskId = String(createRes.result!.taskId);
    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "prepare-large-scope-confirmation" });

    // Remove starter from AUTH_DB before waking the Workflow
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2`)
      .bind("org-shared-a", alice.userId)
      .run();

    const wfInstance = await env.SALES_REPORT_WORKFLOW.get(taskId);
    await wfInstance.sendEvent({
      type: "large-scope-confirm",
      payload: {
        confirmed: true,
        responderUserId: alice.userId,
        responderOrgId: "org-shared-a",
        action: "accept",
        respondedAt: new Date().toISOString(),
      },
    });

    await instance.waitForStatus("complete");
    const output = (await instance.getOutput()) as {
      status: string;
      totalOrders: number;
      reason?: string;
    };
    expect(output.status).toBe("cancelled");
    expect(output.totalOrders).toBe(0);
    expect(output.reason).toContain("no longer an active member");
  });

  it("refuses cross-company tasks/get, tasks/update, and tasks/cancel, and terminates Workflows on tasks/cancel", async () => {
    const sharedDb = createTaskMemDb();
    const enterpriseDb = createTaskMemDb();
    seedMultiYearSalesData(sharedDb, enterpriseDb);

    const routerOpts = {
      createClient: (binding?: string) =>
        createTaskRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? enterpriseDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOpts);
    const worker = createWorker(routerOpts);

    const alice = await setupUserWithOrgs(worker, env, "iso-alice@example.invalid", "Alice", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);
    const beta = await setupUserWithOrgs(worker, env, "iso-beta@example.invalid", "Beta", [
      { orgId: "org-ent-beta", tier: "enterprise", role: "admin" },
    ]);
    const aliceToken = await issueTokenForOrg(worker, env, alice.cookie, "org-shared-a");
    const betaToken = await issueTokenForOrg(worker, env, beta.cookie, "org-ent-beta");

    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
    });

    const createRes = await mcpModernRpc<Record<string, unknown>>(
      worker,
      env,
      aliceToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: {
          periodStart: "2025-01-01",
          periodEnd: "2026-12-13",
          prePublishDelaySeconds: 0,
        },
      },
      { declareTasks: true },
    );
    const taskId = String(createRes.result!.taskId);
    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "prepare-large-scope-confirmation" });

    // Cross-company caller gets identical not-found error on tasks/get, tasks/update, tasks/cancel
    const crossGet = await mcpModernRpc(worker, env, betaToken, "tasks/get", { taskId });
    const missingGet = await mcpModernRpc(worker, env, betaToken, "tasks/get", { taskId: "RPT-NOPE" });
    expect(crossGet.error?.code).toBe(-32602);
    expect(crossGet.error?.message).toBe(`Task "${taskId}" was not found for your company.`);
    expect(missingGet.error?.message).toBe(`Task "RPT-NOPE" was not found for your company.`);

    const crossUpdate = await mcpModernRpc(worker, env, betaToken, "tasks/update", {
      taskId,
      inputResponses: {
        confirm_large_scope: { action: "accept", content: { confirm: true } },
      },
    });
    expect(crossUpdate.error?.code).toBe(-32602);
    expect(crossUpdate.error?.message).toBe(`Task "${taskId}" was not found for your company.`);

    const crossCancel = await mcpModernRpc(worker, env, betaToken, "tasks/cancel", { taskId });
    expect(crossCancel.error?.code).toBe(-32602);
    expect(crossCancel.error?.message).toBe(`Task "${taskId}" was not found for your company.`);

    // Same-company caller cancels via tasks/cancel -> terminates Workflow instance & sets DB status=cancelled
    const cancelRes = await mcpModernRpc<{ resultType: string }>(
      worker,
      env,
      aliceToken,
      "tasks/cancel",
      { taskId },
    );
    expect(cancelRes.error).toBeUndefined();
    expect(cancelRes.result?.resultType).toBe("complete");

    await instance.waitForStatus("terminated");

    const afterCancel = await mcpModernRpc<{ status: string; statusMessage?: string }>(
      worker,
      env,
      aliceToken,
      "tasks/get",
      { taskId },
    );
    expect(afterCancel.result?.status).toBe("cancelled");
    expect(afterCancel.result?.statusMessage).toContain("Cancelled by");

    // Second cancel on already-cancelled terminal task refuses cleanly
    const secondCancel = await mcpModernRpc(worker, env, aliceToken, "tasks/cancel", { taskId });
    expect(secondCancel.error?.code).toBe(-32602);
    expect(secondCancel.error?.message).toContain("terminal status");
  });

  it("cancels cleanly on tasks/update decline and supports fallback confirm_large_report and cancel_report", async () => {
    const sharedDb = createTaskMemDb();
    const enterpriseDb = createTaskMemDb();
    seedMultiYearSalesData(sharedDb, enterpriseDb);

    const routerOpts = {
      createClient: (binding?: string) =>
        createTaskRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? enterpriseDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOpts);
    const worker = createWorker(routerOpts);

    const alice = await setupUserWithOrgs(worker, env, "decline-alice@example.invalid", "Alice", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);
    const aliceToken = await issueTokenForOrg(worker, env, alice.cookie, "org-shared-a");

    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
    });

    // 1. Decline via tasks/update cancels cleanly without scanning
    const firstRes = await mcpModernRpc<Record<string, unknown>>(
      worker,
      env,
      aliceToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: {
          periodStart: "2025-01-01",
          periodEnd: "2026-12-13",
          prePublishDelaySeconds: 0,
        },
      },
      { declareTasks: true },
    );
    const firstId = String(firstRes.result!.taskId);
    const inst1 = (await introspector.get())[0]!;
    await inst1.waitForStepResult({ name: "prepare-large-scope-confirmation" });

    const declineRes = await mcpModernRpc<{ resultType: string }>(
      worker,
      env,
      aliceToken,
      "tasks/update",
      {
        taskId: firstId,
        inputResponses: {
          confirm_large_scope: { action: "decline", content: { note: "Window too wide" } },
        },
      },
    );
    expect(declineRes.result?.resultType).toBe("complete");
    await inst1.waitForStatus("complete");
    const declineStatus = await mcpModernRpc<{ status: string }>(
      worker,
      env,
      aliceToken,
      "tasks/get",
      { taskId: firstId },
    );
    expect(declineStatus.result?.status).toBe("cancelled");

    // 2. Fallback non-Tasks confirm_large_report -> completed + cancel_report
    const fbCreate = await mcpModernRpc<{
      structuredContent?: { report?: { reportId: string }; tasksSupported?: boolean };
    }>(
      worker,
      env,
      aliceToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: {
          periodStart: "2025-01-01",
          periodEnd: "2026-12-13",
          prePublishDelaySeconds: 0,
        },
      },
      { declareTasks: false },
    );
    expect(fbCreate.result?.structuredContent?.tasksSupported).toBe(false);
    const fbId = fbCreate.result!.structuredContent!.report!.reportId;
    const inst2 = (await introspector.get())[1]!;
    await inst2.waitForStepResult({ name: "prepare-large-scope-confirmation" });

    const confirmToolRes = await mcpModernRpc<{
      isError?: boolean;
      structuredContent?: { confirmed?: boolean };
    }>(
      worker,
      env,
      aliceToken,
      "tools/call",
      {
        name: "confirm_large_report",
        arguments: { reportId: fbId, confirmed: true, note: "Fallback confirm" },
      },
      { declareTasks: false },
    );
    expect(confirmToolRes.result?.isError).not.toBe(true);
    expect(confirmToolRes.result?.structuredContent?.confirmed).toBe(true);
    await inst2.waitForStatus("complete");

    const cancelCreate = await mcpModernRpc<{
      structuredContent?: { report?: { reportId: string } };
    }>(
      worker,
      env,
      aliceToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: {
          periodStart: "2025-01-01",
          periodEnd: "2026-12-13",
          prePublishDelaySeconds: 0,
        },
      },
      { declareTasks: false },
    );
    const cancelId = cancelCreate.result!.structuredContent!.report!.reportId;
    const inst3 = (await introspector.get())[2]!;
    await inst3.waitForStepResult({ name: "prepare-large-scope-confirmation" });

    const fbCancelPrompt = await mcpModernRpc<{
      isError?: boolean;
      structuredContent?: {
        confirmationRequired?: boolean;
        confirmationToken?: string;
        expectedConfirmText?: string;
      };
    }>(
      worker,
      env,
      aliceToken,
      "tools/call",
      {
        name: "cancel_report",
        arguments: { reportId: cancelId, reason: "Fallback cancel check" },
      },
      { declareTasks: false },
    );
    expect(fbCancelPrompt.result?.structuredContent?.confirmationRequired).toBe(true);
    expect(fbCancelPrompt.result?.structuredContent?.expectedConfirmText).toBe(cancelId);

    const fbCancel = await mcpModernRpc<{
      isError?: boolean;
      structuredContent?: { cancelled?: boolean };
    }>(
      worker,
      env,
      aliceToken,
      "tools/call",
      {
        name: "cancel_report",
        arguments: {
          reportId: cancelId,
          reason: "Fallback cancel check",
          confirmationToken: fbCancelPrompt.result!.structuredContent!.confirmationToken,
          confirmText: cancelId,
        },
      },
      { declareTasks: false },
    );
    expect(fbCancel.result?.isError).not.toBe(true);
    expect(fbCancel.result?.structuredContent?.cancelled).toBe(true);
    await inst3.waitForStatus("terminated");
  });
});
