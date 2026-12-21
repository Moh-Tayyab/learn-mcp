import { maybeHandleLegacyBillingQuery } from "../helpers/billing-sql-stub.js";
import {
  applyD1Migrations,
  createExecutionContext,
  env,
  introspectWorkflow,
} from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgClientLike, QueryResultRow } from "../../src/db.js";
import { createWorker } from "../../src/index.js";
import type { SalesReportStatus } from "../../src/report-queries.js";
import { setWorkflowRouterOptionsForTests } from "../../src/sales-report-workflow.js";

interface WfMemCustomer {
  org_id: string;
  customer_id: string;
  name: string;
}

interface WfMemProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
}

interface WfMemOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
}

interface WfMemOrderItem {
  org_id: string;
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface WfMemSettings {
  org_id: string;
  currency: string;
}

interface WfMemReport {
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

interface WfMemDb {
  settings: WfMemSettings[];
  customers: WfMemCustomer[];
  products: WfMemProduct[];
  orders: WfMemOrder[];
  orderItems: WfMemOrderItem[];
  reports: WfMemReport[];
}

function createWfMemDb(): WfMemDb {
  return {
    settings: [],
    customers: [],
    products: [],
    orders: [],
    orderItems: [],
    reports: [],
  };
}

function createWfRlsClient(db: WfMemDb): PgClientLike {
  let inTx = false;
  let activeTenantId = "";
  let snapshot: WfMemDb | null = null;

  const rls = <T extends { org_id: string }>(rows: T[]): T[] =>
    activeTenantId ? rows.filter((r) => r.org_id === activeTenantId) : [];

  const cloneDb = (): WfMemDb => ({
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
            require_manager_approval: requireManagerApproval ?? true,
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

      if (sql.startsWith("UPDATE public.sales_reports SET current_step = $3, status_message = COALESCE($4")) {
        const [orgId, reportId, currentStep, statusMessage, approverId, note, approvedAt] = values as [
          string,
          string,
          string,
          string | null,
          string | null,
          string | null,
          string | null,
        ];
        const row = rls(db.reports).find((r) => r.org_id === orgId && r.report_id === reportId);
        if (row) {
          row.current_step = currentStep;
          if (statusMessage !== null) row.status_message = statusMessage;
          if (approverId !== null) row.approved_by_user_id = approverId;
          if (note !== null) row.approval_note = note;
          if (approvedAt !== null) row.approved_at = approvedAt;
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

      if (sql.includes("FROM public.sales_reports WHERE org_id = $1 AND started_by_user_id = $2 ORDER BY")) {
        const [orgId, userId, limit] = values as [string, string, number];
        const found = rls(db.reports)
          .filter((r) => r.org_id === orgId && r.started_by_user_id === userId)
          .slice(0, limit);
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

      throw new Error(`Unhandled SQL in workflows test client: ${sql}`);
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
        client_name: "Workflows Test Client",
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
      `http://localhost/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&response_type=code&scope=${encodeURIComponent("openid profile email sales:read sales:write")}&state=wf&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("http://localhost/mcp")}`,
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

async function callTool<T = Record<string, unknown>>(
  worker: ExportedHandler<Env>,
  workerEnv: Env,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{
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
    workerEnv,
    ctx,
  );
  const raw = await res.text();
  const payload = raw.startsWith("event:")
    ? JSON.parse(raw.split(/\r?\n/).find((l) => l.startsWith("data: "))!.slice(6))
    : JSON.parse(raw);
  const result = payload.result as {
    isError?: boolean;
    content?: Array<{ text: string }>;
    structuredContent?: T & {
      confirmationRequired?: boolean;
      confirmationToken?: string;
      expectedConfirmText?: string;
    };
  };
  if (
    name === "start_sales_report" &&
    result.structuredContent?.confirmationRequired === true &&
    typeof result.structuredContent.confirmationToken === "string" &&
    typeof result.structuredContent.expectedConfirmText === "string" &&
    args.confirmationToken === undefined
  ) {
    return callTool<T>(worker, workerEnv, accessToken, name, {
      ...args,
      confirmationToken: result.structuredContent.confirmationToken,
      confirmText: result.structuredContent.expectedConfirmText,
    });
  }
  return {
    isError: Boolean(result.isError),
    text: result.content?.[0]?.text ?? "",
    structured: (result.structuredContent ?? {}) as T,
  };
}

function seedMultiPageSalesData(sharedDb: WfMemDb, enterpriseDb: WfMemDb): void {
  sharedDb.settings.push({ org_id: "org-shared-a", currency: "PKR" });
  sharedDb.customers.push(
    { org_id: "org-shared-a", customer_id: "CUST-A1", name: "Karachi Foods" },
    { org_id: "org-shared-a", customer_id: "CUST-A2", name: "Lahore Mart" },
  );
  sharedDb.products.push(
    { org_id: "org-shared-a", product_id: "RICE-10K", sku: "RICE-10K", name: "Basmati Rice 10kg" },
    { org_id: "org-shared-a", product_id: "OIL-5L", sku: "OIL-5L", name: "Cooking Oil 5L" },
  );
  // 5 active orders inside [2025-12-13..2026-12-13], plus 1 cancelled and 1 out-of-window order
  sharedDb.orders.push(
    { org_id: "org-shared-a", order_id: "ORD-OLD", customer_id: "CUST-A1", order_date: "2025-11-01", status: "delivered" },
    { org_id: "org-shared-a", order_id: "ORD-001", customer_id: "CUST-A1", order_date: "2026-01-10", status: "delivered" },
    { org_id: "org-shared-a", order_id: "ORD-002", customer_id: "CUST-A2", order_date: "2026-01-22", status: "confirmed" },
    { org_id: "org-shared-a", order_id: "ORD-CANC", customer_id: "CUST-A1", order_date: "2026-01-25", status: "cancelled" },
    { org_id: "org-shared-a", order_id: "ORD-003", customer_id: "CUST-A1", order_date: "2026-02-05", status: "shipped" },
    { org_id: "org-shared-a", order_id: "ORD-004", customer_id: "CUST-A2", order_date: "2026-02-14", status: "confirmed" },
    { org_id: "org-shared-a", order_id: "ORD-005", customer_id: "CUST-A1", order_date: "2026-02-28", status: "delivered" },
  );
  sharedDb.orderItems.push(
    { org_id: "org-shared-a", order_id: "ORD-OLD", line_no: 1, product_id: "RICE-10K", quantity: 99, unit_price: 3400 },
    { org_id: "org-shared-a", order_id: "ORD-001", line_no: 1, product_id: "RICE-10K", quantity: 2, unit_price: 3400 },
    { org_id: "org-shared-a", order_id: "ORD-002", line_no: 1, product_id: "OIL-5L", quantity: 3, unit_price: 2550 },
    { org_id: "org-shared-a", order_id: "ORD-CANC", line_no: 1, product_id: "OIL-5L", quantity: 50, unit_price: 2550 },
    { org_id: "org-shared-a", order_id: "ORD-003", line_no: 1, product_id: "RICE-10K", quantity: 1, unit_price: 3400 },
    { org_id: "org-shared-a", order_id: "ORD-003", line_no: 2, product_id: "OIL-5L", quantity: 2, unit_price: 2550 },
    { org_id: "org-shared-a", order_id: "ORD-004", line_no: 1, product_id: "OIL-5L", quantity: 4, unit_price: 2550 },
    { org_id: "org-shared-a", order_id: "ORD-005", line_no: 1, product_id: "RICE-10K", quantity: 5, unit_price: 3400 },
  );

  // Enterprise DB data that must never appear in Shared reports
  enterpriseDb.settings.push({ org_id: "org-ent-beta", currency: "USD" });
  enterpriseDb.customers.push({ org_id: "org-ent-beta", customer_id: "CUST-B1", name: "Gulf Medical" });
  enterpriseDb.products.push({ org_id: "org-ent-beta", product_id: "ENT-COOL-50L", sku: "ENT-COOL-50L", name: "Ultra-Low Vaccine Cooler 50L" });
  enterpriseDb.orders.push({ org_id: "org-ent-beta", order_id: "ORD-ENT-1", customer_id: "CUST-B1", order_date: "2026-02-01", status: "confirmed" });
  enterpriseDb.orderItems.push({ org_id: "org-ent-beta", order_id: "ORD-ENT-1", line_no: 1, product_id: "ENT-COOL-50L", quantity: 10, unit_price: 420 });
}

describe("Step 13 Durable Cloudflare Workflows & Authority Re-Checks", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS ?? []);
  });

  beforeEach(async () => {
    setWorkflowRouterOptionsForTests(undefined);
    await env.AUTH_DB.exec(
      `DELETE FROM "oauthAccessToken"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthConsent"; DELETE FROM "oauthClient"; DELETE FROM "invitation"; DELETE FROM "member"; DELETE FROM "session"; DELETE FROM "account"; DELETE FROM "tenants"; DELETE FROM "organization"; DELETE FROM "user";`,
    );
  });

  it("scans one year of orders in pages, computes summaries, pauses for manager approval, and publishes on approval", async () => {
    const sharedDb = createWfMemDb();
    const entDb = createWfMemDb();
    seedMultiPageSalesData(sharedDb, entDb);

    const routerOptions = {
      createClient: (binding: string) =>
        createWfRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? entDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOptions);
    const worker = createWorker(routerOptions);

    const adminUser = await setupUserWithOrgs(worker, env, "wf-admin@example.invalid", "WF Admin", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);
    const token = await issueTokenForOrg(worker, env, adminUser.cookie, "org-shared-a");

    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
    });

    const startRes = await callTool<{
      report: { reportId: string; status: string };
      workflowInstanceId: string;
    }>(worker, env, token, "start_sales_report", {
      periodStart: "2025-12-13",
      periodEnd: "2026-12-13",
      pageSize: 2,
    });
    expect(startRes.isError, startRes.text).toBe(false);
    const reportId = startRes.structured.report.reportId;

    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "compute-and-save-summary" });

    const pausedStatus = await callTool<{
      report: {
        status: string;
        pagesScanned: number;
        totalOrders: number;
        totalUnits: number;
        totalRevenue: number;
        currency: string;
        summary: {
          byMonth: Array<{ month: string; orderCount: number; totalRevenue: number }>;
          byProduct: Array<{ sku: string; totalUnits: number; totalRevenue: number }>;
          byCustomer: Array<{ customerId: string; totalRevenue: number }>;
        };
      };
    }>(worker, env, token, "get_report_status", { reportId });

    expect(pausedStatus.isError).toBe(false);
    expect(pausedStatus.structured.report.status).toBe("awaiting_approval");
    expect(pausedStatus.structured.report.pagesScanned).toBe(3); // 5 orders across pageSize=2 => 3 pages
    expect(pausedStatus.structured.report.totalOrders).toBe(5);
    expect(pausedStatus.structured.report.totalUnits).toBe(17);
    // 2*3400 + 3*2550 + (3400+5100) + 4*2550 + 5*3400 = 6800 + 7650 + 8500 + 10200 + 17000 = 50150
    expect(pausedStatus.structured.report.totalRevenue).toBe(50150);
    expect(pausedStatus.structured.report.currency).toBe("PKR");
    expect(pausedStatus.structured.report.summary.byMonth).toEqual([
      { month: "2026-01", orderCount: 2, totalUnits: 5, totalRevenue: 14450 },
      { month: "2026-02", orderCount: 3, totalUnits: 12, totalRevenue: 35700 },
    ]);
    expect(pausedStatus.structured.report.summary.byProduct[0]!.sku).toBe("RICE-10K");
    expect(pausedStatus.structured.report.summary.byCustomer.map((c) => c.customerId)).toEqual([
      "CUST-A1",
      "CUST-A2",
    ]);

    const approveRes = await callTool(worker, env, token, "approve_report", {
      reportId,
      approved: true,
      note: "Verified by Q4 review",
    });
    expect(approveRes.isError).toBe(false);

    await instance.waitForStatus("complete");
    const output = (await instance.getOutput()) as { status: string; pagesScanned: number; totalOrders: number };
    expect(output.status).toBe("published");
    expect(output.pagesScanned).toBe(3);
    expect(output.totalOrders).toBe(5);

    const publishedStatus = await callTool<{
      report: {
        status: string;
        publishedAt: string | null;
        approvedByUserId: string | null;
        approvalNote: string | null;
      };
    }>(worker, env, token, "get_report_status", { reportId });
    expect(publishedStatus.structured.report.status).toBe("published");
    expect(publishedStatus.structured.report.publishedAt).toBeTruthy();
    expect(publishedStatus.structured.report.approvedByUserId).toBe(adminUser.userId);
    expect(publishedStatus.structured.report.approvalNote).toBe("Verified by Q4 review");
  });

  it("enforces admin role on approve_report, tenant isolation across companies, and explicit rejection", async () => {
    const sharedDb = createWfMemDb();
    const entDb = createWfMemDb();
    seedMultiPageSalesData(sharedDb, entDb);

    const routerOptions = {
      createClient: (binding: string) =>
        createWfRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? entDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOptions);
    const worker = createWorker(routerOptions);

    const starter = await setupUserWithOrgs(worker, env, "starter@example.invalid", "Starter Member", [
      { orgId: "org-shared-a", tier: "shared", role: "member" },
    ]);
    const peerMember = await setupUserWithOrgs(worker, env, "peer@example.invalid", "Peer Member", [
      { orgId: "org-shared-a", tier: "shared", role: "member" },
    ]);
    const companyAdmin = await setupUserWithOrgs(worker, env, "admin@example.invalid", "Shared Admin", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);
    const otherAdmin = await setupUserWithOrgs(worker, env, "ent-admin@example.invalid", "Enterprise Admin", [
      { orgId: "org-ent-beta", tier: "enterprise", role: "admin" },
    ]);

    const tokStarter = await issueTokenForOrg(worker, env, starter.cookie, "org-shared-a");
    const tokPeer = await issueTokenForOrg(worker, env, peerMember.cookie, "org-shared-a");
    const tokAdmin = await issueTokenForOrg(worker, env, companyAdmin.cookie, "org-shared-a");
    const tokOther = await issueTokenForOrg(worker, env, otherAdmin.cookie, "org-ent-beta");

    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
    });

    const startRes = await callTool<{ report: { reportId: string } }>(
      worker,
      env,
      tokStarter,
      "start_sales_report",
      { periodStart: "2025-12-13", periodEnd: "2026-12-13", pageSize: 10 },
    );
    const reportId = startRes.structured.report.reportId;

    const [instance] = await introspector.get();
    await instance!.waitForStepResult({ name: "compute-and-save-summary" });

    // Non-admin member cannot approve even their own company's report
    const memberApprove = await callTool(worker, env, tokStarter, "approve_report", {
      reportId,
      approved: true,
    });
    expect(memberApprove.isError).toBe(true);
    expect(memberApprove.text).toContain("Forbidden (403)");

    // Peer member cannot inspect another member's report
    const peerStatus = await callTool(worker, env, tokPeer, "get_report_status", { reportId });
    expect(peerStatus.isError).toBe(true);
    expect(peerStatus.text).toContain("was not found");

    // Different company's admin cannot read or approve Shared report
    const crossStatus = await callTool(worker, env, tokOther, "get_report_status", { reportId });
    expect(crossStatus.isError).toBe(true);
    expect(crossStatus.text).toContain("org-ent-beta");

    const crossApprove = await callTool(worker, env, tokOther, "approve_report", {
      reportId,
      approved: true,
    });
    expect(crossApprove.isError).toBe(true);
    expect(crossApprove.text).toContain("org-ent-beta");

    // Same-company admin explicitly rejects report
    const rejectRes = await callTool(worker, env, tokAdmin, "approve_report", {
      reportId,
      approved: false,
      note: "Restate February adjustments",
    });
    expect(rejectRes.isError).toBe(false);

    await instance!.waitForStatus("complete");
    const finalStatus = await callTool<{
      report: { status: string; failureReason: string | null; publishedAt: string | null };
    }>(worker, env, tokAdmin, "get_report_status", { reportId });
    expect(finalStatus.structured.report.status).toBe("refused");
    expect(finalStatus.structured.report.publishedAt).toBeNull();
    expect(finalStatus.structured.report.failureReason).toContain("Restate February adjustments");
  });

  it("retries transient step failures cleanly and marks permanent failures as failed instead of hanging", async () => {
    const sharedDb = createWfMemDb();
    const entDb = createWfMemDb();
    seedMultiPageSalesData(sharedDb, entDb);

    const routerOptions = {
      createClient: (binding: string) =>
        createWfRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? entDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOptions);
    const worker = createWorker(routerOptions);

    const admin = await setupUserWithOrgs(worker, env, "retry-admin@example.invalid", "Retry Admin", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);
    const token = await issueTokenForOrg(worker, env, admin.cookie, "org-shared-a");

    // 1. Transient failure (2 failures -> retry 3 succeeds cleanly without double-counting)
    {
      await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
      await introspector.modifyAll(async (m) => {
        await m.disableSleeps();
        await m.disableRetryDelays();
        await m.mockStepError({ name: "scan-orders-page-1" }, new Error("Simulated transient Neon hiccup"), 2);
      });

      const startRes = await callTool<{ report: { reportId: string } }>(
        worker,
        env,
        token,
        "start_sales_report",
        { periodStart: "2025-12-13", periodEnd: "2026-12-13", pageSize: 5 },
      );
      const reportId = startRes.structured.report.reportId;

      const [instance] = await introspector.get();
      await instance!.waitForStepResult({ name: "compute-and-save-summary" });
      await callTool(worker, env, token, "approve_report", { reportId, approved: true });
      await instance!.waitForStatus("complete");

      const status = await callTool<{ report: { status: string; totalOrders: number; totalRevenue: number } }>(
        worker,
        env,
        token,
        "get_report_status",
        { reportId },
      );
      expect(status.structured.report.status).toBe("published");
      expect(status.structured.report.totalOrders).toBe(5);
      expect(status.structured.report.totalRevenue).toBe(50150);
    }

    // 2. Permanent failure exhausting retries -> reaches 'failed' cleanly
    {
      await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
      await introspector.modifyAll(async (m) => {
        await m.disableSleeps();
        await m.disableRetryDelays();
        await m.mockStepError({ name: "scan-orders-page-1" }, new Error("Hard Neon schema error"));
      });

      const startRes = await callTool<{ report: { reportId: string } }>(
        worker,
        env,
        token,
        "start_sales_report",
        { periodStart: "2025-12-13", periodEnd: "2026-12-13", pageSize: 5 },
      );
      const reportId = startRes.structured.report.reportId;
      const [instance] = await introspector.get();
      await instance!.waitForStatus("errored");

      const status = await callTool<{ report: { status: string; failureReason: string | null } }>(
        worker,
        env,
        token,
        "get_report_status",
        { reportId },
      );
      expect(status.structured.report.status).toBe("failed");
      expect(status.structured.report.failureReason).toContain("Hard Neon schema error");
    }
  });

  it("marks report failed cleanly if waitForEvent times out", async () => {
    const sharedDb = createWfMemDb();
    const entDb = createWfMemDb();
    seedMultiPageSalesData(sharedDb, entDb);

    const routerOptions = {
      createClient: (binding: string) =>
        createWfRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? entDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOptions);
    const worker = createWorker(routerOptions);

    const admin = await setupUserWithOrgs(worker, env, "timeout-admin@example.invalid", "Timeout Admin", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);
    const token = await issueTokenForOrg(worker, env, admin.cookie, "org-shared-a");

    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.forceEventTimeout({ name: "wait-for-manager-approval" });
    });

    const startRes = await callTool<{ report: { reportId: string } }>(
      worker,
      env,
      token,
      "start_sales_report",
      { periodStart: "2025-12-13", periodEnd: "2026-12-13", pageSize: 5 },
    );
    const reportId = startRes.structured.report.reportId;

    const [instance] = await introspector.get();
    await instance!.waitForStatus("errored");

    const status = await callTool<{
      report: { status: string; publishedAt: string | null; failureReason: string | null };
    }>(worker, env, token, "get_report_status", { reportId });
    expect(status.structured.report.status).toBe("failed");
    expect(status.structured.report.publishedAt).toBeNull();
    expect(status.structured.report.failureReason).toBeTruthy();
  });

  it("refuses publish when approver is demoted between approval and publish", async () => {
    const sharedDb = createWfMemDb();
    const entDb = createWfMemDb();
    seedMultiPageSalesData(sharedDb, entDb);

    const routerOptions = {
      createClient: (binding: string) =>
        createWfRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? entDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOptions);
    const worker = createWorker(routerOptions);

    const starter = await setupUserWithOrgs(worker, env, "starter-dem@example.invalid", "Starter", [
      { orgId: "org-shared-a", tier: "shared", role: "member" },
    ]);
    const approver = await setupUserWithOrgs(worker, env, "approver-dem@example.invalid", "Approver", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);

    const tokStarter = await issueTokenForOrg(worker, env, starter.cookie, "org-shared-a");
    const tokApprover = await issueTokenForOrg(worker, env, approver.cookie, "org-shared-a");

    // Do NOT disableSleeps: prePublishDelaySeconds creates the real sleep window between approval and publish!
    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    const startRes = await callTool<{ report: { reportId: string } }>(
      worker,
      env,
      tokStarter,
      "start_sales_report",
      {
        periodStart: "2025-12-13",
        periodEnd: "2026-12-13",
        pageSize: 5,
        prePublishDelaySeconds: 2,
      },
    );
    const reportId = startRes.structured.report.reportId;

    const [instance] = await introspector.get();
    await instance!.waitForStepResult({ name: "compute-and-save-summary" });

    // Approver IS an admin at the moment of approval
    const approveRes = await callTool(worker, env, tokApprover, "approve_report", {
      reportId,
      approved: true,
    });
    expect(approveRes.isError).toBe(false);

    // Wait until workflow enters pre-publish settlement sleep BEFORE verify-authority-and-publish
    await instance!.waitForStepResult({ name: "record-approval-pending-publish" });

    // Demote approver -> member while workflow is paused between approval and publish!
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = 'org-shared-a'`,
    )
      .bind(approver.userId)
      .run();

    await instance!.waitForStatus("complete");
    const output = (await instance!.getOutput()) as { status: string; reason: string };
    expect(output.status).toBe("refused");
    expect(output.reason).toContain('role "member"');

    const finalStatus = await callTool<{
      report: { status: string; publishedAt: string | null; failureReason: string | null };
    }>(worker, env, tokStarter, "get_report_status", { reportId });
    expect(finalStatus.structured.report.status).toBe("refused");
    expect(finalStatus.structured.report.publishedAt).toBeNull();
    expect(finalStatus.structured.report.failureReason).toContain("no longer permitted to publish");
  });

  it("refuses publish when starter is removed from the company before publish", async () => {
    const sharedDb = createWfMemDb();
    const entDb = createWfMemDb();
    seedMultiPageSalesData(sharedDb, entDb);

    const routerOptions = {
      createClient: (binding: string) =>
        createWfRlsClient(binding === "HYPERDRIVE_ENTERPRISE" ? entDb : sharedDb),
    };
    setWorkflowRouterOptionsForTests(routerOptions);
    const worker = createWorker(routerOptions);

    const starter = await setupUserWithOrgs(worker, env, "starter-rem@example.invalid", "Starter", [
      { orgId: "org-shared-a", tier: "shared", role: "member" },
    ]);
    const approver = await setupUserWithOrgs(worker, env, "approver-rem@example.invalid", "Approver", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);

    const tokStarter = await issueTokenForOrg(worker, env, starter.cookie, "org-shared-a");
    const tokApprover = await issueTokenForOrg(worker, env, approver.cookie, "org-shared-a");

    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
    });

    const startRes = await callTool<{ report: { reportId: string } }>(
      worker,
      env,
      tokStarter,
      "start_sales_report",
      {
        periodStart: "2025-12-13",
        periodEnd: "2026-12-13",
        pageSize: 5,
        prePublishDelaySeconds: 0,
      },
    );
    const reportId = startRes.structured.report.reportId;
    const [instance] = await introspector.get();
    await instance!.waitForStepResult({ name: "compute-and-save-summary" });

    // Remove starter from company before manager approves
    await env.AUTH_DB.prepare(
      `DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = 'org-shared-a'`,
    )
      .bind(starter.userId)
      .run();

    const approveRes = await callTool(worker, env, tokApprover, "approve_report", {
      reportId,
      approved: true,
    });
    expect(approveRes.isError).toBe(false);

    await instance!.waitForStatus("complete");
    const output = (await instance!.getOutput()) as { status: string; reason: string };
    expect(output.status).toBe("refused");
    expect(output.reason).toContain("no longer an active member");

    const finalStatus = await callTool<{
      report: { status: string; publishedAt: string | null; failureReason: string | null };
    }>(worker, env, tokApprover, "get_report_status", { reportId });
    expect(finalStatus.structured.report.status).toBe("refused");
    expect(finalStatus.structured.report.publishedAt).toBeNull();
    expect(finalStatus.structured.report.failureReason).toContain("starter");
  });
});
