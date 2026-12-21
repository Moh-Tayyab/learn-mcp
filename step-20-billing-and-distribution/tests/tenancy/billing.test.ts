import {
  applyD1Migrations,
  createExecutionContext,
  env,
  introspectWorkflow,
} from "cloudflare:test";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type BillingPlan,
  DEFAULT_BILLING_PLANS,
  type PlanId,
  type SubscriptionStatus,
  currentBillingPeriod,
} from "../../src/billing-constants.js";
import type { PgClientLike, QueryResultRow } from "../../src/db.js";
import { createWorker } from "../../src/index.js";
import { handleOrderImportQueue } from "../../src/queue-imports.js";
import { setWorkflowRouterOptionsForTests } from "../../src/sales-report-workflow.js";
import { assertStripeTestModeKey, signStripeWebhookPayload } from "../../src/stripe.js";

interface MemSubscription {
  org_id: string;
  plan_id: PlanId;
  status: SubscriptionStatus;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  last_stripe_event_created: number;
  updated_at: string;
}

interface MemCheckoutSession {
  session_id: string;
  org_id: string;
  plan_id: PlanId;
  created_by_user_id: string;
  status: "open" | "complete" | "expired";
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  checkout_url: string;
}

interface MemWebhookEvent {
  event_id: string;
  org_id: string;
  event_type: string;
  stripe_created: number;
  outcome: string;
}

interface MemBillingDb {
  plans: Record<PlanId, BillingPlan>;
  subscriptions: MemSubscription[];
  sessions: MemCheckoutSession[];
  webhookEvents: MemWebhookEvent[];
  settings: Array<{ org_id: string; currency: string; monthly_sales_threshold: number }>;
  auditLogs: Array<{
    org_id: string;
    audit_id: string;
    tool_name: string;
    outcome: string;
    status_code: number;
    reason_code: string | null;
  }>;
  imports: Array<{
    org_id: string;
    import_id: string;
    started_by_user_id: string;
    status: string;
    last_error: string | null;
  }>;
  importRows: Array<{ org_id: string; import_id: string; row_number: number; status: string }>;
  reports: Array<{
    org_id: string;
    report_id: string;
    status: string;
    current_step: string;
    status_message: string | null;
    last_error: string | null;
  }>;
  overrideToolCallLimitByOrg: Record<string, number>;
}

function createMemBillingDb(): MemBillingDb {
  return {
    plans: {
      free: { ...DEFAULT_BILLING_PLANS.free },
      pro: { ...DEFAULT_BILLING_PLANS.pro },
      team: { ...DEFAULT_BILLING_PLANS.team },
    },
    subscriptions: [],
    sessions: [],
    webhookEvents: [],
    settings: [],
    auditLogs: [],
    imports: [],
    importRows: [],
    reports: [],
    overrideToolCallLimitByOrg: {},
  };
}

function createBillingRlsClient(db: MemBillingDb): PgClientLike {
  let activeTenantId = "";

  const planRow = (planId: PlanId, orgId: string) => {
    const p = db.plans[planId];
    return {
      plan_id: p.planId,
      display_name: p.displayName,
      monthly_price_usd_cents: p.monthlyPriceUsdCents,
      monthly_tool_calls: db.overrideToolCallLimitByOrg[orgId] ?? p.monthlyToolCalls,
      monthly_semantic_searches: p.monthlySemanticSearches,
      monthly_bulk_imports: p.monthlyBulkImports,
      monthly_reports: p.monthlyReports,
      max_report_span_days: p.maxReportSpanDays,
      allow_custom_company_skills: p.allowCustomCompanySkills,
      stripe_price_env_key: p.stripePriceEnvKey,
    };
  };

  return {
    async connect() {},
    async end() {},
    async query<R extends QueryResultRow = QueryResultRow>(
      rawSql: string,
      values: readonly unknown[] = [],
    ): Promise<{ rows: R[]; rowCount: number | null }> {
      const sql = rawSql.replace(/\s+/g, " ").trim();

      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql === "COMMIT" || sql === "ROLLBACK") {
        activeTenantId = "";
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("set_config('app.tenant_id'")) {
        activeTenantId = String(values[0] ?? "");
        return { rows: [], rowCount: 1 };
      }

      // Narrowly scoped SECURITY DEFINER lookup functions (no activeTenantId required).
      if (sql.includes("public.resolve_billing_org_by_session(")) {
        const sid = String(values[0]);
        const row = db.sessions.find((s) => s.session_id === sid);
        return {
          rows: row
            ? ([{ org_id: row.org_id, plan_id: row.plan_id, status: row.status }] as unknown as R[])
            : [],
          rowCount: row ? 1 : 0,
        };
      }
      if (sql.includes("public.resolve_billing_org_by_subscription(")) {
        const subId = String(values[0]);
        const row = db.subscriptions.find((s) => s.stripe_subscription_id === subId);
        return {
          rows: row
            ? ([{ org_id: row.org_id, plan_id: row.plan_id, status: row.status }] as unknown as R[])
            : [],
          rowCount: row ? 1 : 0,
        };
      }

      if (sql.includes("FROM public.billing_plans") && !sql.includes("JOIN")) {
        const rows = Object.values(db.plans)
          .sort((a, b) => a.monthlyPriceUsdCents - b.monthlyPriceUsdCents)
          .map((p) => planRow(p.planId, activeTenantId));
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.includes("INSERT INTO public.company_subscriptions")) {
        const orgId = String(values[0]);
        if (orgId === activeTenantId && !db.subscriptions.some((s) => s.org_id === orgId)) {
          db.subscriptions.push({
            org_id: orgId,
            plan_id: "free",
            status: "active",
            stripe_customer_id: null,
            stripe_subscription_id: null,
            current_period_end: null,
            cancel_at_period_end: false,
            last_stripe_event_created: 0,
            updated_at: new Date().toISOString(),
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM public.company_subscriptions s") && sql.includes("JOIN public.billing_plans p")) {
        const orgId = String(values[0]);
        if (orgId !== activeTenantId) return { rows: [], rowCount: 0 };
        const sub = db.subscriptions.find((s) => s.org_id === orgId);
        if (!sub) return { rows: [], rowCount: 0 };
        return {
          rows: [{ ...sub, ...planRow(sub.plan_id, orgId) } as unknown as R],
          rowCount: 1,
        };
      }

      if (sql.includes("UPDATE public.company_subscriptions")) {
        const orgId = String(values[0]);
        if (orgId !== activeTenantId) return { rows: [], rowCount: 0 };
        const sub = db.subscriptions.find((s) => s.org_id === orgId);
        if (!sub) return { rows: [], rowCount: 0 };
        sub.plan_id = values[1] as PlanId;
        sub.status = values[2] as SubscriptionStatus;
        sub.stripe_customer_id = (values[3] as string | null) ?? null;
        sub.stripe_subscription_id = (values[4] as string | null) ?? null;
        sub.current_period_end = (values[5] as string | null) ?? null;
        sub.cancel_at_period_end = Boolean(values[6]);
        sub.last_stripe_event_created = Number(values[7]);
        sub.updated_at = new Date().toISOString();
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("INSERT INTO public.stripe_checkout_sessions")) {
        const orgId = String(values[1]);
        if (orgId !== activeTenantId) throw new Error("RLS WITH CHECK violation");
        db.sessions.push({
          session_id: String(values[0]),
          org_id: orgId,
          plan_id: values[2] as PlanId,
          created_by_user_id: String(values[3]),
          status: "open",
          stripe_customer_id: null,
          stripe_subscription_id: null,
          checkout_url: String(values[4]),
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM public.stripe_checkout_sessions")) {
        const sid = String(values[0]);
        const orgId = String(values[1]);
        if (orgId !== activeTenantId) return { rows: [], rowCount: 0 };
        const row = db.sessions.find((s) => s.session_id === sid && s.org_id === orgId);
        return { rows: row ? ([row] as unknown as R[]) : [], rowCount: row ? 1 : 0 };
      }

      if (sql.includes("UPDATE public.stripe_checkout_sessions")) {
        const sid = String(values[0]);
        const orgId = String(values[1]);
        if (orgId !== activeTenantId) return { rows: [], rowCount: 0 };
        const row = db.sessions.find((s) => s.session_id === sid && s.org_id === orgId);
        if (row) {
          row.status = "complete";
          row.stripe_customer_id = (values[2] as string | null) ?? row.stripe_customer_id;
          row.stripe_subscription_id = (values[3] as string | null) ?? row.stripe_subscription_id;
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.includes("SELECT outcome FROM public.stripe_webhook_events")) {
        const eventId = String(values[0]);
        const row = db.webhookEvents.find((e) => e.event_id === eventId && e.org_id === activeTenantId);
        return {
          rows: row ? ([{ outcome: row.outcome }] as unknown as R[]) : [],
          rowCount: row ? 1 : 0,
        };
      }

      if (sql.includes("INSERT INTO public.stripe_webhook_events")) {
        const eventId = String(values[0]);
        const orgId = String(values[1]);
        if (orgId !== activeTenantId) throw new Error("RLS WITH CHECK violation");
        if (db.webhookEvents.some((e) => e.event_id === eventId)) {
          return { rows: [], rowCount: 0 };
        }
        const outcome = sql.includes("'ignored_stale'") ? "ignored_stale" : String(values[4]);
        db.webhookEvents.push({
          event_id: eventId,
          org_id: orgId,
          event_type: String(values[2]),
          stripe_created: Number(values[3]),
          outcome,
        });
        return { rows: [{ event_id: eventId } as unknown as R], rowCount: 1 };
      }

      if (sql.includes("FROM public.company_settings")) {
        const row = db.settings.find((s) => s.org_id === activeTenantId);
        return { rows: row ? ([row] as unknown as R[]) : [], rowCount: row ? 1 : 0 };
      }

      if (sql.includes("INSERT INTO public.company_settings")) {
        if (!db.settings.some((s) => s.org_id === activeTenantId)) {
          db.settings.push({
            org_id: activeTenantId,
            currency: "PKR",
            monthly_sales_threshold: 500000,
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("INSERT INTO public.tool_audit_log")) {
        db.auditLogs.push({
          org_id: String(values[0]),
          audit_id: String(values[1]),
          tool_name: String(values[5]),
          outcome: String(values[7]),
          status_code: Number(values[8]),
          reason_code: values[9] ? String(values[9]) : null,
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM public.tool_audit_log")) {
        const rows = db.auditLogs.filter((a) => a.org_id === activeTenantId);
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.includes("FROM public.imports")) {
        const orgId = String(values[0]);
        const importId = String(values[1]);
        if (orgId !== activeTenantId) return { rows: [], rowCount: 0 };
        const row = db.imports.find((i) => i.org_id === orgId && i.import_id === importId);
        return { rows: row ? ([row] as unknown as R[]) : [], rowCount: row ? 1 : 0 };
      }

      if (sql.includes("INSERT INTO public.imports") || sql.includes("UPDATE public.imports")) {
        const orgId = String(values[0]);
        const importId = String(values[1]);
        if (orgId !== activeTenantId) return { rows: [], rowCount: 0 };
        const row = db.imports.find((i) => i.org_id === orgId && i.import_id === importId);
        if (row) {
          row.status = sql.includes("'refused'") ? "refused" : row.status;
          row.last_error =
            typeof values[values.length - 1] === "string" ? String(values[values.length - 1]) : row.last_error;
        } else {
          db.imports.push({
            org_id: orgId,
            import_id: importId,
            started_by_user_id: "unknown",
            status: sql.includes("'refused'") ? "refused" : "queued",
            last_error:
              typeof values[values.length - 1] === "string" ? String(values[values.length - 1]) : null,
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("public.import_row_results") || sql.includes("public.import_batches")) {
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM public.sales_reports")) {
        const orgId = String(values[0]);
        const reportId = String(values[1]);
        if (orgId !== activeTenantId) return { rows: [], rowCount: 0 };
        const row = db.reports.find((r) => r.org_id === orgId && r.report_id === reportId);
        if (!row) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              org_id: row.org_id,
              report_id: row.report_id,
              workflow_instance_id: row.report_id,
              started_by_user_id: "starter",
              request_id: "req-wf-cancel",
              period_start: "2026-12-01",
              period_end: "2026-12-15",
              status: row.status,
              current_step: row.current_step,
              status_message: row.status_message,
              estimated_orders: 0,
              estimated_pages: 0,
              total_pages: 0,
              pages_scanned: 0,
              total_orders: 0,
              total_units: 0,
              total_revenue: 0,
              currency: "PKR",
              summary_json: null,
              failure_reason: row.last_error,
              require_manager_approval: false,
              ttl_ms: 86400000,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }

      if (sql.includes("INSERT INTO public.sales_reports")) {
        const reportId = String(values[1]);
        const row = {
          org_id: activeTenantId,
          report_id: reportId,
          status: "queued",
          current_step: "queued",
          status_message: "Queued",
          last_error: null,
        };
        db.reports.push(row);
        return {
          rows: [
            {
              org_id: activeTenantId,
              report_id: reportId,
              workflow_instance_id: reportId,
              started_by_user_id: String(values[3]),
              request_id: String(values[4]),
              period_start: String(values[5]),
              period_end: String(values[6]),
              status: "queued",
              current_step: "queued",
              status_message: "Queued",
              estimated_orders: 0,
              estimated_pages: 0,
              total_pages: 0,
              pages_scanned: 0,
              total_orders: 0,
              total_units: 0,
              total_revenue: 0,
              currency: "PKR",
              require_manager_approval: Boolean(values[9]),
              ttl_ms: 86400000,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }

      if (sql.includes("UPDATE public.sales_reports")) {
        const reportId = String(values[1] ?? "");
        const row = db.reports.find((r) => r.org_id === activeTenantId && r.report_id === reportId);
        if (row) {
          if (sql.includes("'refused'")) {
            row.status = "refused";
            row.current_step = "refused";
            row.last_error = typeof values[2] === "string" ? String(values[2]) : null;
          } else if (sql.includes("'failed'")) {
            row.status = "failed";
          }
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }

      if (sql.includes("COUNT(*)") && sql.includes("public.orders")) {
        return { rows: [{ cnt: "2" } as unknown as R], rowCount: 1 };
      }

      if (sql.includes("FROM public.orders")) {
        return { rows: [], rowCount: 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };
}

function toBase64Url(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]!);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = toBase64Url(bytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

function extractSigned(url: URL): string {
  const copy = new URLSearchParams(url.searchParams);
  copy.delete("postLogin");
  return copy.toString();
}

async function createOrgUserToken(
  worker: ExportedHandler<Env>,
  opts: { email: string; name: string; orgId: string; role: "admin" | "member"; tier?: "shared" | "enterprise" },
): Promise<{ token: string; userId: string }> {
  const ctx = createExecutionContext();
  const signUp = await worker.fetch!(
    new Request("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({ email: opts.email, password: "BillPassword123!", name: opts.name }),
    }),
    env,
    ctx,
  );
  expect(signUp.status).toBe(200);
  const cookie = signUp.headers.get("set-cookie")!.split(";")[0]!;
  const body = (await signUp.json()) as { user: { id: string } };
  const now = Date.now();
  const tier = opts.tier ?? "shared";

  await env.AUTH_DB.prepare(
    `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?1, ?2, ?3, ?4)`,
  )
    .bind(opts.orgId, opts.orgId, opts.orgId, now)
    .run();
  await env.AUTH_DB.prepare(
    `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding") VALUES (?1, ?2, ?3)`,
  )
    .bind(opts.orgId, tier, tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE")
    .run();
  await env.AUTH_DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)`,
  )
    .bind(crypto.randomUUID(), opts.orgId, body.user.id, opts.role, now)
    .run();

  await worker.fetch!(
    new Request("http://localhost/api/auth/organization/set-active", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie },
      body: JSON.stringify({ organizationId: opts.orgId }),
    }),
    env,
    ctx,
  );

  const regRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Step 20 Billing Test Client",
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
      `http://localhost/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&response_type=code&scope=${encodeURIComponent("openid profile email sales:read sales:write")}&state=b20&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("http://localhost/mcp")}`,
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
  expect(tokRes.status).toBe(200);
  const tokBody = (await tokRes.json()) as { access_token: string };
  return { token: tokBody.access_token, userId: body.user.id };
}

async function mcpCallTool<R = Record<string, unknown>>(
  worker: ExportedHandler<Env>,
  token: string,
  toolName: string,
  args: Record<string, unknown> = {},
  caps?: Record<string, unknown>,
): Promise<{ status: number; result: R }> {
  const res = await worker.fetch!(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": toolName,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: toolName,
          arguments: args,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_CAPABILITIES_META_KEY]: caps ?? {},
          },
        },
      }),
    }),
    env,
    createExecutionContext(),
  );
  const raw = await res.text();
  const payload =
    raw.startsWith("event:") || raw.startsWith("data:")
      ? JSON.parse(
          raw
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data: "))
            .map((l) => l.slice(6))
            .pop()!,
        )
      : JSON.parse(raw);
  return { status: res.status, result: payload.result as R };
}

async function postSignedWebhook(
  worker: ExportedHandler<Env>,
  event: Record<string, unknown>,
  opts?: { secret?: string; timestampSeconds?: number; tamperBody?: boolean },
): Promise<Response> {
  const rawBody = JSON.stringify(event);
  const secret = opts?.secret ?? env.STRIPE_WEBHOOK_SECRET;
  const sig = await signStripeWebhookPayload(
    rawBody,
    secret,
    opts?.timestampSeconds ?? Math.floor(Date.now() / 1000),
  );
  return worker.fetch!(
    new Request("http://localhost/webhooks/stripe", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": sig,
      },
      body: opts?.tamperBody ? rawBody.replace("pro", "team") : rawBody,
    }),
    env,
    createExecutionContext(),
  );
}

describe("Step 20 Billing Security, Stripe Webhooks & Durable Object Metering", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS ?? []);
  });

  beforeEach(async () => {
    setWorkflowRouterOptionsForTests(undefined);
    await env.AUTH_DB.exec(
      `DELETE FROM "oauthAccessToken"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthConsent"; DELETE FROM "oauthClient"; DELETE FROM "invitation"; DELETE FROM "member"; DELETE FROM "session"; DELETE FROM "account"; DELETE FROM "tenants"; DELETE FROM "organization"; DELETE FROM "user";`,
    );
  });

  it("refuses non-admin upgrade attempts, rejects live Stripe keys, and returns URL-mode elicitation only for admins", async () => {
    expect(() => assertStripeTestModeKey("sk_live_forbidden")).toThrow(/test mode/i);

    const db = createMemBillingDb();
    let stripeCalls = 0;
    const worker = createWorker({
      createClient: () => createBillingRlsClient(db),
      stripeFetcher: async () => {
        stripeCalls += 1;
        return Response.json({
          id: "cs_test_admin_001",
          url: "https://checkout.stripe.com/c/pay/cs_test_admin_001",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
        });
      },
    });

    const member = await createOrgUserToken(worker, {
      email: "member-bill@example.invalid",
      name: "Staff Member",
      orgId: "org-bill-role",
      role: "member",
    });
    const admin = await createOrgUserToken(worker, {
      email: "admin-bill@example.invalid",
      name: "Org Admin",
      orgId: "org-bill-role",
      role: "admin",
    });

    // 1. Non-admin refusal: zero Stripe calls, zero Checkout rows created.
    const denied = await mcpCallTool<{ isError?: boolean; content: Array<{ text: string }> }>(
      worker,
      member.token,
      "upgrade_plan",
      { planId: "pro" },
    );
    expect(denied.result.isError).toBe(true);
    expect(denied.result.content[0]!.text).toMatch(/Forbidden \(403\)/);
    expect(stripeCalls).toBe(0);
    expect(db.sessions).toHaveLength(0);

    // 2. Admin with URL-mode elicitation gets input_required (mode: "url", no form/card fields).
    const elicited = await mcpCallTool<{
      resultType?: string;
      requestState?: string;
      inputRequests?: { checkout?: { params?: { mode?: string; url?: string } } };
    }>(worker, admin.token, "upgrade_plan", { planId: "pro" }, { elicitation: { url: {} } });
    expect(elicited.result.resultType).toBe("input_required");
    expect(elicited.result.inputRequests?.checkout?.params?.mode).toBe("url");
    expect(elicited.result.inputRequests?.checkout?.params?.url).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_admin_001",
    );
    expect(typeof elicited.result.requestState).toBe("string");
    expect(stripeCalls).toBe(1);

    // Plan MUST NOT change before Stripe's signed webhook arrives.
    const planBeforeWebhook = await mcpCallTool<{
      structuredContent: { plan: { planId: string } };
    }>(worker, admin.token, "get_my_plan");
    expect(planBeforeWebhook.result.structuredContent.plan.planId).toBe("free");

    // 3. Fallback client without URL elicitation receives plain checkoutUrl link.
    const fallback = await mcpCallTool<{
      structuredContent: { checkoutRequired: boolean; planChanged: boolean; checkoutUrl: string };
    }>(worker, admin.token, "upgrade_plan", { planId: "team" }, {});
    expect(fallback.result.structuredContent.checkoutRequired).toBe(true);
    expect(fallback.result.structuredContent.planChanged).toBe(false);
    expect(fallback.result.structuredContent.checkoutUrl).toContain("https://checkout.stripe.com/");
  });

  it("defends Stripe webhooks against bad signatures, metadata spoofing, duplicates, and stale out-of-order events", async () => {
    const db = createMemBillingDb();
    const worker = createWorker({
      createClient: () => createBillingRlsClient(db),
      stripeFetcher: async () =>
        Response.json({
          id: "cs_test_company_a",
          url: "https://checkout.stripe.com/c/pay/cs_test_company_a",
          expires_at: Math.floor(Date.now() / 1000) + 1800,
        }),
    });

    const adminA = await createOrgUserToken(worker, {
      email: "admin-a-wh@example.invalid",
      name: "Admin A",
      orgId: "org-bill-a",
      role: "admin",
    });
    const adminB = await createOrgUserToken(worker, {
      email: "admin-b-wh@example.invalid",
      name: "Admin B",
      orgId: "org-bill-b",
      role: "admin",
    });

    await mcpCallTool(worker, adminA.token, "upgrade_plan", { planId: "pro" });
    expect(db.sessions[0]!.org_id).toBe("org-bill-a");

    const nowSec = Math.floor(Date.now() / 1000);

    // Invalid signature / stale timestamp rejected with HTTP 400.
    const badSig = await postSignedWebhook(
      worker,
      { id: "evt_bad", type: "checkout.session.completed", created: nowSec, data: { object: { id: "cs_test_company_a" } } },
      { secret: "whsec_wrong_secret_value" },
    );
    expect(badSig.status).toBe(400);

    const staleSig = await postSignedWebhook(
      worker,
      { id: "evt_old_ts", type: "checkout.session.completed", created: nowSec - 600, data: { object: { id: "cs_test_company_a" } } },
      { timestampSeconds: nowSec - 600 },
    );
    expect(staleSig.status).toBe(400);

    // Tampered metadata naming Company B MUST update Company A only — NEVER Company B.
    const spoofEvt = {
      id: "evt_dup_1",
      type: "checkout.session.completed",
      created: nowSec,
      data: {
        object: {
          id: "cs_test_company_a",
          customer: "cus_test_a",
          subscription: "sub_test_a",
          metadata: { org_id: "org-bill-b", plan_id: "team" },
        },
      },
    };
    const spoofRes = await postSignedWebhook(worker, spoofEvt);
    expect(spoofRes.status).toBe(200);
    const spoofJson = (await spoofRes.json()) as {
      outcome: string;
      orgId: string;
      planId: string;
      metadataMismatchIgnored: boolean;
    };
    expect(spoofJson.outcome).toBe("applied");
    expect(spoofJson.orgId).toBe("org-bill-a");
    expect(spoofJson.planId).toBe("pro"); // stored plan, never spoofed metadata "team"
    expect(spoofJson.metadataMismatchIgnored).toBe(true);

    const planB = await mcpCallTool<{ structuredContent: { plan: { planId: string } } }>(
      worker,
      adminB.token,
      "get_my_plan",
    );
    expect(planB.result.structuredContent.plan.planId).toBe("free");

    // Duplicate delivery of evt_dup_1 changes nothing.
    const dupRes = await postSignedWebhook(worker, spoofEvt);
    expect(dupRes.status).toBe(200);
    expect(((await dupRes.json()) as { outcome: string }).outcome).toBe("duplicate");
    expect(db.webhookEvents.filter((e) => e.event_id === "evt_dup_1")).toHaveLength(1);

    // Newer cancellation arrives (nowSec + 10).
    const cancelRes = await postSignedWebhook(worker, {
      id: "evt_cancel_new",
      type: "customer.subscription.deleted",
      created: nowSec + 10,
      data: { object: { id: "sub_test_a", customer: "cus_test_a" } },
    });
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as { status: string }).status).toBe("cancelled");

    // Older update event (nowSec + 5) arrives late -> ignored_stale, does NOT reactivate.
    const outOfOrderRes = await postSignedWebhook(worker, {
      id: "evt_late_reactivate",
      type: "customer.subscription.updated",
      created: nowSec + 5,
      data: { object: { id: "sub_test_a", customer: "cus_test_a", status: "active" } },
    });
    expect(outOfOrderRes.status).toBe(200);
    expect(((await outOfOrderRes.json()) as { outcome: string }).outcome).toBe("ignored_stale");

    const planAAfter = await mcpCallTool<{
      structuredContent: { plan: { planId: string }; subscription: { status: string } };
    }>(worker, adminA.token, "get_my_plan");
    expect(planAAfter.result.structuredContent.subscription.status).toBe("cancelled");
    expect(planAAfter.result.structuredContent.plan.planId).toBe("free");
  });

  it("serializes 20 concurrent calls in CompanyUsage DO (org:<orgId>) without exceeding limits and isolates companies", async () => {
    const db = createMemBillingDb();
    db.overrideToolCallLimitByOrg["org-bill-race-a"] = 5;

    const worker = createWorker({
      createClient: () => createBillingRlsClient(db),
    });
    const adminA = await createOrgUserToken(worker, {
      email: "race-a@example.invalid",
      name: "Race A",
      orgId: "org-bill-race-a",
      role: "admin",
    });
    const adminB = await createOrgUserToken(worker, {
      email: "race-b@example.invalid",
      name: "Race B",
      orgId: "org-bill-race-b",
      role: "admin",
    });

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        mcpCallTool<{ isError?: boolean; structuredContent?: { code?: string; upgradeUrl?: string } }>(
          worker,
          adminA.token,
          "get_company_settings",
        ),
      ),
    );

    const allowed = results.filter((r) => !r.result.isError);
    const blocked = results.filter(
      (r) => r.result.isError && r.result.structuredContent?.code === "plan_limit_exceeded",
    );
    expect(allowed).toHaveLength(5);
    expect(blocked).toHaveLength(15);
    expect(blocked[0]!.result.structuredContent?.upgradeUrl).toContain("/account#billing");

    // Exempt recovery tool `get_my_plan` still works at 5/5.
    const planA = await mcpCallTool<{
      structuredContent: { period: string; usageMeters: Array<{ kind: string; used: number; limit: number }> };
    }>(worker, adminA.token, "get_my_plan");
    expect(planA.result.structuredContent.period).toBe(currentBillingPeriod());
    const callMeterA = planA.result.structuredContent.usageMeters.find((m) => m.kind === "tool_call")!;
    expect(callMeterA.used).toBe(5);
    expect(callMeterA.limit).toBe(5);

    // Company B's Durable Object counter is untouched.
    const planB = await mcpCallTool<{
      structuredContent: { usageMeters: Array<{ kind: string; used: number }> };
    }>(worker, adminB.token, "get_my_plan");
    expect(planB.result.structuredContent.usageMeters.find((m) => m.kind === "tool_call")!.used).toBe(0);
  });

  it("prompts for form-mode cost confirmation on costly reports without consuming quota, and halts queued imports & reports after cancellation", async () => {
    const db = createMemBillingDb();
    const routerOpts = { createClient: () => createBillingRlsClient(db) };
    setWorkflowRouterOptionsForTests(routerOpts);
    const worker = createWorker(routerOpts);

    const admin = await createOrgUserToken(worker, {
      email: "cancel-flow@example.invalid",
      name: "Cancel Tester",
      orgId: "org-bill-cancel",
      role: "admin",
    });

    // On Free plan (1/1 monthly report = 100%), start_sales_report pauses with cost share confirmation.
    const confirmPrompt = await mcpCallTool<{
      resultType?: string;
      inputRequests?: { confirm?: { params?: { message?: string } } };
    }>(
      worker,
      admin.token,
      "start_sales_report",
      { periodStart: "2026-01-01", periodEnd: "2026-12-15", pageSize: 25, prePublishDelaySeconds: 0 },
      { elicitation: { form: {} } },
    );
    expect(confirmPrompt.result.resultType).toBe("input_required");
    expect(confirmPrompt.result.inputRequests?.confirm?.params?.message).toContain("100%");

    // Declining/unconfirmed costly action must consume 0 monthly reports.
    const planBefore = await mcpCallTool<{
      structuredContent: { usageMeters: Array<{ kind: string; used: number }> };
    }>(worker, admin.token, "get_my_plan");
    expect(planBefore.result.structuredContent.usageMeters.find((m) => m.kind === "report")!.used).toBe(0);

    // Simulate subscription cancellation arriving while import & report jobs are queued.
    const existingSub = db.subscriptions.find((s) => s.org_id === "org-bill-cancel");
    if (existingSub) {
      existingSub.plan_id = "free";
      existingSub.status = "cancelled";
      existingSub.stripe_customer_id = "cus_c";
      existingSub.stripe_subscription_id = "sub_c";
      existingSub.last_stripe_event_created = Math.floor(Date.now() / 1000);
    } else {
      db.subscriptions.push({
        org_id: "org-bill-cancel",
        plan_id: "free",
        status: "cancelled",
        stripe_customer_id: "cus_c",
        stripe_subscription_id: "sub_c",
        current_period_end: null,
        cancel_at_period_end: false,
        last_stripe_event_created: Math.floor(Date.now() / 1000),
        updated_at: new Date().toISOString(),
      });
    }
    db.imports.push({
      org_id: "org-bill-cancel",
      import_id: "IMP-CANCEL-1",
      started_by_user_id: admin.userId,
      status: "queued",
      last_error: null,
    });

    let acked = false;
    await handleOrderImportQueue(
      {
        queue: "learn-mcp-step-20-order-imports",
        messages: [
          {
            id: "m1",
            timestamp: new Date(),
            attempts: 1,
            body: {
              version: 1,
              importId: "IMP-CANCEL-1",
              envelope: { orgId: "org-bill-cancel", userId: admin.userId, requestId: "req-cancel-1" },
              batchIndex: 0,
              totalBatches: 1,
              rows: [
                {
                  rowNumber: 1,
                  customerId: "CUST-001",
                  productId: "OIL-5L",
                  quantityRaw: "2",
                  orderDateRaw: "2026-12-10",
                  statusRaw: "confirmed",
                },
              ],
            },
            ack: () => {
              acked = true;
            },
            retry: () => {},
          },
        ],
      } as unknown as MessageBatch<unknown>,
      env,
      createExecutionContext(),
      routerOpts,
    );
    expect(acked).toBe(true);
    expect(db.imports[0]!.status).toBe("refused");
    expect(
      db.auditLogs.some((a) => a.reason_code === "subscription_cancelled_or_inactive"),
    ).toBe(true);

    // Durable sales report Workflow stops at runtime when subscription is cancelled.
    const reportId = "RPT-CANCEL-WF1";
    db.reports.push({
      org_id: "org-bill-cancel",
      report_id: reportId,
      status: "queued",
      current_step: "queued",
      status_message: "Queued",
      last_error: null,
    });
    await using introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    await env.SALES_REPORT_WORKFLOW.create({
      id: reportId,
      params: {
        reportId,
        envelope: { orgId: "org-bill-cancel", userId: admin.userId, requestId: "req-wf-cancel" },
        periodStart: "2026-12-01",
        periodEnd: "2026-12-15",
        pageSize: 25,
        prePublishDelaySeconds: 0,
        requireManagerApproval: false,
      },
    });
    const instances = await introspector.get();
    const wfInstance = instances[0]!;
    await wfInstance.waitForStatus("complete");
    const output = (await wfInstance.getOutput()) as { status: string; reason?: string };
    expect(output.status).toBe("refused");
    expect(output.reason).toMatch(/cancelled/i);
    expect(db.reports[0]!.status).toBe("refused");
  });
});
