import { maybeHandleLegacyBillingQuery } from "../helpers/billing-sql-stub.js";
import { applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgClientLike, QueryResultRow } from "../../src/db.js";
import {
  DOMAIN_EVENTS_QUEUE_NAME,
  type DomainEventName,
  type StoredCompanyEvent,
  decodeWhsecSecret,
} from "../../src/event-queries.js";
import { createWorker } from "../../src/index.js";

interface EventMemCustomer {
  org_id: string;
  customer_id: string;
  name: string;
  email: string;
  city: string;
}

interface EventMemProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
  category_id: string;
  current_unit_price: number;
  is_active: boolean;
}

interface EventMemOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
}

interface EventMemOrderItem {
  org_id: string;
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface EventMemSettings {
  org_id: string;
  currency: string;
  timezone: string;
  default_page_size: number;
  low_stock_threshold: number;
  monthly_sales_threshold: number;
  updated_at: string;
}

interface EventMemCompanyEvent {
  org_id: string;
  seq_no: number;
  event_id: string;
  name: DomainEventName;
  emitted_by_user_id: string;
  request_id: string;
  data_json: Record<string, unknown>;
  occurred_at: string;
}

interface EventMemSubIndex {
  org_id: string;
  sub_id: string;
  user_id: string;
  event_name: DomainEventName;
  arguments_json: Record<string, unknown>;
  callback_url: string;
  active: boolean;
  expires_at: string | null;
  updated_at: string;
}

interface EventMemDb {
  nextSeqByOrg: Map<string, number>;
  customers: EventMemCustomer[];
  products: EventMemProduct[];
  orders: EventMemOrder[];
  orderItems: EventMemOrderItem[];
  settings: EventMemSettings[];
  companyEvents: EventMemCompanyEvent[];
  subscriptionsIndex: EventMemSubIndex[];
}

function createEventMemDb(): EventMemDb {
  return {
    nextSeqByOrg: new Map(),
    customers: [],
    products: [],
    orders: [],
    orderItems: [],
    settings: [],
    companyEvents: [],
    subscriptionsIndex: [],
  };
}

function createEventRlsClient(db: EventMemDb): PgClientLike {
  let inTx = false;
  let activeTenantId = "";
  let snapshot: EventMemDb | null = null;

  const rls = <T extends { org_id: string }>(rows: T[]): T[] =>
    activeTenantId ? rows.filter((r) => r.org_id === activeTenantId) : [];

  const nextSeq = (orgId: string): number => {
    const cur = db.nextSeqByOrg.get(orgId) ?? 0;
    const next = cur + 1;
    db.nextSeqByOrg.set(orgId, next);
    return next;
  };

  return {
    async connect() {},
    async end() {},
    async query<R extends QueryResultRow = QueryResultRow>(
      text: string,
      values: unknown[] = [],
    ) {
      const sql = text.replace(/\s+/g, " ").trim();

      if (sql === "BEGIN") {
        inTx = true;
        snapshot = {
          nextSeqByOrg: new Map(db.nextSeqByOrg),
          customers: db.customers.map((x) => ({ ...x })),
          products: db.products.map((x) => ({ ...x })),
          orders: db.orders.map((x) => ({ ...x })),
          orderItems: db.orderItems.map((x) => ({ ...x })),
          settings: db.settings.map((x) => ({ ...x })),
          companyEvents: db.companyEvents.map((x) => ({ ...x })),
          subscriptionsIndex: db.subscriptionsIndex.map((x) => ({ ...x })),
        };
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
          db.nextSeqByOrg = snapshot.nextSeqByOrg;
          db.customers = snapshot.customers;
          db.products = snapshot.products;
          db.orders = snapshot.orders;
          db.orderItems = snapshot.orderItems;
          db.settings = snapshot.settings;
          db.companyEvents = snapshot.companyEvents;
          db.subscriptionsIndex = snapshot.subscriptionsIndex;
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

      if (sql.includes("FROM public.company_settings WHERE org_id = $1")) {
        const orgId = String(values[0]);
        const found = rls(db.settings).find((s) => s.org_id === orgId);
        return { rows: found ? [found as unknown as R] : [], rowCount: found ? 1 : 0 };
      }

      if (sql.startsWith("INSERT INTO public.company_settings")) {
        const [orgId, currency, timezone, defaultPageSize, lowStockThreshold, monthlySalesThreshold] =
          values as [string, string, string, number, number, number];
        if (!activeTenantId || activeTenantId !== orgId) {
          throw Object.assign(new Error("new row violates row-level security policy"), { code: "42501" });
        }
        const rec: EventMemSettings = {
          org_id: orgId,
          currency,
          timezone,
          default_page_size: defaultPageSize,
          low_stock_threshold: lowStockThreshold,
          monthly_sales_threshold: monthlySalesThreshold,
          updated_at: new Date().toISOString(),
        };
        const idx = db.settings.findIndex((s) => s.org_id === orgId);
        if (idx >= 0) db.settings[idx] = rec;
        else db.settings.push(rec);
        return { rows: [rec as unknown as R], rowCount: 1 };
      }

      if (
        sql.includes("COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total_revenue") &&
        sql.includes("to_char(o.order_date, 'YYYY-MM') = $2")
      ) {
        const [orgId, month] = values as [string, string];
        const matchingOrders = rls(db.orders).filter(
          (o) => o.org_id === orgId && o.order_date.startsWith(month) && o.status !== "cancelled",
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

      if (sql.startsWith("SELECT customer_id, name FROM public.customers WHERE org_id = $1 AND customer_id = $2")) {
        const [orgId, customerId] = values as [string, string];
        const found = rls(db.customers).find(
          (c) => c.org_id === orgId && c.customer_id === customerId,
        );
        return { rows: found ? [found as unknown as R] : [], rowCount: found ? 1 : 0 };
      }

      if (sql.startsWith("SELECT customer_id FROM public.customers WHERE org_id = $1 AND customer_id = $2")) {
        const [orgId, customerId] = values as [string, string];
        const found = rls(db.customers).find(
          (c) => c.org_id === orgId && c.customer_id === customerId,
        );
        return {
          rows: found ? [{ customer_id: found.customer_id } as unknown as R] : [],
          rowCount: found ? 1 : 0,
        };
      }

      if (sql.includes("FROM public.products WHERE org_id = $1 AND (product_id = $2 OR LOWER(sku) = LOWER($2))")) {
        const [orgId, prodRef] = values as [string, string];
        const lower = prodRef.toLowerCase();
        const found = rls(db.products).find(
          (p) => p.org_id === orgId && (p.product_id === prodRef || p.sku.toLowerCase() === lower),
        );
        return { rows: found ? [found as unknown as R] : [], rowCount: found ? 1 : 0 };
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
          string,
        ];
        if (!activeTenantId || activeTenantId !== orgId) {
          throw Object.assign(new Error("RLS denied"), { code: "42501" });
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
          throw Object.assign(new Error("RLS denied"), { code: "42501" });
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
        const items = rls(db.orderItems)
          .filter((oi) => oi.org_id === orgId && oi.order_id === orderId)
          .sort((a, b) => a.line_no - b.line_no)
          .map((oi) => {
            const p = rls(db.products).find((x) => x.org_id === orgId && x.product_id === oi.product_id)!;
            return {
              line_no: oi.line_no,
              product_id: oi.product_id,
              sku: p.sku,
              product_name: p.name,
              category_name: "General",
              quantity: oi.quantity,
              unit_price: oi.unit_price,
            };
          });
        return { rows: items as unknown as R[], rowCount: items.length };
      }

      // Company Events table (Forced RLS)
      if (sql.startsWith("INSERT INTO public.company_events")) {
        const [orgId, eventId, name, userId, requestId, dataJson] = values as [
          string,
          string,
          DomainEventName,
          string,
          string,
          string,
        ];
        if (!activeTenantId || activeTenantId !== orgId) {
          throw Object.assign(new Error("new row violates row-level security policy"), { code: "42501" });
        }
        const exists = db.companyEvents.find((e) => e.org_id === orgId && e.event_id === eventId);
        if (exists) {
          return { rows: [], rowCount: 0 };
        }
        const rec: EventMemCompanyEvent = {
          org_id: orgId,
          seq_no: nextSeq(orgId),
          event_id: eventId,
          name,
          emitted_by_user_id: userId,
          request_id: requestId,
          data_json: JSON.parse(dataJson) as Record<string, unknown>,
          occurred_at: new Date().toISOString(),
        };
        db.companyEvents.push(rec);
        return { rows: [rec as unknown as R], rowCount: 1 };
      }

      if (sql.includes("FROM public.company_events WHERE org_id = $1 AND event_id = $2")) {
        const [orgId, eventId] = values as [string, string];
        const found = rls(db.companyEvents).find((e) => e.org_id === orgId && e.event_id === eventId);
        return { rows: found ? [found as unknown as R] : [], rowCount: found ? 1 : 0 };
      }

      if (sql.startsWith("SELECT COALESCE(MAX(seq_no), 0) AS head FROM public.company_events")) {
        const orgId = String(values[0]);
        const head = rls(db.companyEvents)
          .filter((e) => e.org_id === orgId)
          .reduce((max, e) => Math.max(max, e.seq_no), 0);
        return { rows: [{ head } as unknown as R], rowCount: 1 };
      }

      if (sql.includes("FROM public.company_events WHERE org_id = $1 AND seq_no <=")) {
        const [orgId, afterSeq, cutoffIso] = values as [string, number, string];
        const cutoffMs = Date.parse(cutoffIso);
        const rows = rls(db.companyEvents)
          .filter((e) => e.org_id === orgId && e.seq_no <= afterSeq && Date.parse(e.occurred_at) < cutoffMs)
          .sort((a, b) => b.seq_no - a.seq_no)
          .slice(0, 1);
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.includes("FROM public.company_events WHERE org_id = $1 AND seq_no >")) {
        const [orgId, afterSeq, cutoffIso, maybeName] = values as [
          string,
          number,
          string,
          string | undefined,
        ];
        const cutoffMs = Date.parse(cutoffIso);
        if (sql.includes("AND occurred_at < $3::timestamptz LIMIT 1")) {
          const rows = rls(db.companyEvents)
            .filter((e) => e.org_id === orgId && e.seq_no > afterSeq && Date.parse(e.occurred_at) < cutoffMs)
            .slice(0, 1);
          return { rows: rows as unknown as R[], rowCount: rows.length };
        }
        const rows = rls(db.companyEvents)
          .filter(
            (e) =>
              e.org_id === orgId &&
              e.seq_no > afterSeq &&
              Date.parse(e.occurred_at) >= cutoffMs &&
              (!sql.includes("AND name = $4") || e.name === maybeName),
          )
          .sort((a, b) => a.seq_no - b.seq_no)
          .slice(0, 200);
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.includes("FROM public.company_events WHERE org_id = $1 AND seq_no = $2")) {
        const [orgId, seqNo, cutoffIso] = values as [string, number, string];
        const cutoffMs = Date.parse(cutoffIso);
        const rows = rls(db.companyEvents).filter(
          (e) => e.org_id === orgId && e.seq_no === seqNo && Date.parse(e.occurred_at) < cutoffMs,
        );
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.includes("FROM public.company_events WHERE org_id = $1") && sql.includes("ORDER BY seq_no DESC")) {
        const orgId = String(values[0]);
        const hasName = sql.includes("AND name = $2");
        const filterName = hasName ? String(values[1]) : undefined;
        const limit = Number(values.at(-1) ?? 15);
        const rows = rls(db.companyEvents)
          .filter((e) => e.org_id === orgId && (!filterName || e.name === filterName))
          .sort((a, b) => b.seq_no - a.seq_no)
          .slice(0, limit);
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      // Subscription Index (Forced RLS)
      if (sql.startsWith("INSERT INTO public.event_subscriptions_index")) {
        const [orgId, subId, userId, eventName, argsJson, callbackUrl, active, expiresAt] = values as [
          string,
          string,
          string,
          DomainEventName,
          string,
          string,
          boolean,
          string,
        ];
        if (!activeTenantId || activeTenantId !== orgId) {
          throw Object.assign(new Error("new row violates row-level security policy"), { code: "42501" });
        }
        const rec: EventMemSubIndex = {
          org_id: orgId,
          sub_id: subId,
          user_id: userId,
          event_name: eventName,
          arguments_json: JSON.parse(argsJson) as Record<string, unknown>,
          callback_url: callbackUrl,
          active,
          expires_at: expiresAt,
          updated_at: new Date().toISOString(),
        };
        const idx = db.subscriptionsIndex.findIndex(
          (s) => s.org_id === orgId && s.sub_id === subId,
        );
        if (idx >= 0) db.subscriptionsIndex[idx] = rec;
        else db.subscriptionsIndex.push(rec);
        return { rows: [], rowCount: 1 };
      }

      if (sql.startsWith("UPDATE public.event_subscriptions_index SET active = false")) {
        const [orgId, subId, maybeUserId] = values as [string, string, string | undefined];
        const hasUser = sql.includes("AND user_id = $3");
        const found = rls(db.subscriptionsIndex).find(
          (s) =>
            s.org_id === orgId &&
            s.sub_id === subId &&
            (!hasUser || s.user_id === maybeUserId),
        );
        if (!found) return { rows: [], rowCount: 0 };
        found.active = false;
        found.updated_at = new Date().toISOString();
        return { rows: [{ sub_id: found.sub_id } as unknown as R], rowCount: 1 };
      }

      if (sql.includes("FROM public.event_subscriptions_index WHERE org_id = $1 AND event_name = $2")) {
        const [orgId, eventName, nowIso] = values as [string, DomainEventName, string];
        const nowMs = Date.parse(nowIso);
        const rows = rls(db.subscriptionsIndex).filter(
          (s) =>
            s.org_id === orgId &&
            s.event_name === eventName &&
            s.active &&
            (!s.expires_at || Date.parse(s.expires_at) > nowMs),
        );
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.includes("public.tool_audit_log")) {
        return { rows: [], rowCount: 0 };
      }

      const billingHandled = maybeHandleLegacyBillingQuery<R>(sql, activeTenantId);
      if (billingHandled) return billingHandled;

      throw new Error(`Unhandled SQL in events test client: ${sql}`);
    },
  };
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function makeWhsecSecret(byteLength = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `whsec_${btoa(bin)}`;
}

async function verifyStandardWebhookSignature(params: {
  secret: string;
  webhookId: string;
  timestampHeader: string;
  signatureHeader: string;
  rawBody: string;
}): Promise<boolean> {
  const keyBytes = decodeWhsecSecret(params.secret);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = `${params.webhookId}.${params.timestampHeader}.${params.rawBody}`;
  const mac = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(signed));
  let bin = "";
  for (const b of new Uint8Array(mac)) bin += String.fromCharCode(b);
  const expected = `v1,${btoa(bin)}`;
  return params.signatureHeader.split(/\s+/).includes(expected);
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
        client_name: "Events Test Client",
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
      `http://localhost/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&response_type=code&scope=${encodeURIComponent("openid profile email sales:read sales:write")}&state=ev&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("http://localhost/mcp")}`,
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

async function mcpRpc<R = unknown>(
  worker: ExportedHandler<Env>,
  workerEnv: Env,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders?: Record<string, string>,
): Promise<{
  status: number;
  result: R;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}> {
  const requestParams = {
    ...params,
    _meta: {
      [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
      [CLIENT_CAPABILITIES_META_KEY]: {
        extensions: {
          "io.modelcontextprotocol/events": {},
        },
      },
      ...(typeof params["_meta"] === "object" && params["_meta"] !== null
        ? (params["_meta"] as Record<string, unknown>)
        : {}),
    },
  };

  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (method === "tools/call" && typeof params["name"] === "string") {
    headers["Mcp-Name"] = params["name"];
  }
  if (extraHeaders) {
    Object.assign(headers, extraHeaders);
  }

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
  const payload = raw.startsWith("event:") || raw.startsWith("data:")
    ? JSON.parse(
        raw
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data: "))
          .map((l) => l.slice(6))
          .pop()!,
      )
    : JSON.parse(raw);

  return {
    status: res.status,
    result: payload.result as R,
    error: payload.error,
  };
}

function createCapturingEventsEnv(captured: unknown[]): Env {
  const fakeQueue: Queue<unknown> = {
    async metrics() {
      return { backlogCount: captured.length, backlogBytes: 0 };
    },
    async send(body) {
      captured.push(body);
      return {
        metadata: {
          metrics: { backlogCount: captured.length, backlogBytes: 0 },
        },
      };
    },
    async sendBatch(messages) {
      for (const m of messages) captured.push(m.body);
      return {
        metadata: {
          metrics: { backlogCount: captured.length, backlogBytes: 0 },
        },
      };
    },
  };
  return {
    ...env,
    ORDER_EVENTS_QUEUE: fakeQueue,
  };
}

function buildEventsQueueBatch(
  bodies: unknown[],
  attempts = 1,
): {
  batch: MessageBatch<unknown>;
  acked: number[];
  retried: Array<{ index: number; delaySeconds?: number }>;
} {
  const acked: number[] = [];
  const retried: Array<{ index: number; delaySeconds?: number }> = [];
  const batch: MessageBatch<unknown> = {
    queue: DOMAIN_EVENTS_QUEUE_NAME,
    metadata: {
      metrics: { backlogCount: bodies.length, backlogBytes: 0 },
    },
    ackAll() {},
    retryAll() {},
    messages: bodies.map((body, idx) => ({
      id: `evt-msg-${idx}`,
      timestamp: new Date(),
      attempts,
      body,
      ack() {
        acked.push(idx);
      },
      retry(opts?: QueueRetryOptions) {
        retried.push({ index: idx, delaySeconds: opts?.delaySeconds });
      },
    })),
  };
  return { batch, acked, retried };
}

interface RecordedWebhookCall {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly rawBody: string;
  readonly body: Record<string, unknown>;
}

describe("Step 15 MCP Events extension, Standard Webhooks, SSE Push, Queue fan-out, and tenant isolation", () => {
  beforeAll(async () => {
    const migrations = env.TEST_MIGRATIONS ?? [];
    await applyD1Migrations(env.AUTH_DB, migrations);
  });

  beforeEach(async () => {
    await env.AUTH_DB.exec(
      `DELETE FROM "oauthAccessToken"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthConsent"; DELETE FROM "oauthClient"; DELETE FROM "invitation"; DELETE FROM "member"; DELETE FROM "session"; DELETE FROM "account"; DELETE FROM "tenants"; DELETE FROM "organization"; DELETE FROM "user";`,
    );
  });

  it("advertises io.modelcontextprotocol/events, enforces Mcp-Name header check, lists events, and protects against unauthenticated access", async () => {
    const db = createEventMemDb();
    const worker = createWorker({
      createClient: () => createEventRlsClient(db),
    });

    const metaRes = await worker.fetch!(new Request("http://localhost/"), env, createExecutionContext());
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as Record<string, unknown>;
    expect(meta.eventsExtension).toBe("io.modelcontextprotocol/events");
    expect(meta.eventsQueue).toBe(DOMAIN_EVENTS_QUEUE_NAME);

    // Unauthenticated call returns 401
    const unauthPoll = await worker.fetch!(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/list" }),
      }),
      env,
      createExecutionContext(),
    );
    expect(unauthPoll.status).toBe(401);

    const user = await setupUserWithOrgs(worker, env, "ev-disc@example.invalid", "Disc User", [
      { orgId: "org-ev-disc", tier: "shared", role: "admin" },
    ]);
    const token = await issueTokenForOrg(worker, env, user.cookie, "org-ev-disc");

    const init = await mcpRpc<{
      capabilities?: { extensions?: Record<string, unknown> };
    }>(worker, env, token, "server/discover", {});
    expect(init.status).toBe(200);
    expect(init.result.capabilities?.extensions?.["io.modelcontextprotocol/events"]).toEqual({
      listChanged: false,
    });

    const listRes = await mcpRpc<{
      events: Array<{ name: string; delivery: string[]; argumentSchema: Record<string, unknown> }>;
    }>(worker, env, token, "events/list", {});
    expect(listRes.status).toBe(200);
    expect(listRes.result.events.map((e) => e.name)).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    for (const def of listRes.result.events) {
      expect(def.delivery).toEqual(["webhook", "push", "poll"]);
    }

    // SEP-2243 Mcp-Name header disagreeing with params.name yields -32020
    const mismatchRes = await mcpRpc(
      worker,
      env,
      token,
      "events/poll",
      { name: "order.created" },
      { "Mcp-Name": "sales.threshold_reached" },
    );
    expect(mismatchRes.status).toBe(400);
    expect(mismatchRes.error?.code).toBe(-32020);
  });

  it("emits non-PII domain events via Queues across create_order & submit_draft, enforces Standard Webhooks security & verification, deduplicates retries, and isolates tenants", async () => {
    const sharedDb = createEventMemDb();
    const entDb = createEventMemDb();

    sharedDb.settings.push({
      org_id: "org-ev-a",
      currency: "PKR",
      timezone: "Asia/Karachi",
      default_page_size: 10,
      low_stock_threshold: 25,
      monthly_sales_threshold: 100_000,
      updated_at: "2026-12-13T00:00:00Z",
    });
    sharedDb.customers.push({
      org_id: "org-ev-a",
      customer_id: "CUST-A",
      name: "Karachi Foods",
      email: "private-buyer@karachi.invalid",
      city: "Karachi",
    });
    sharedDb.products.push({
      org_id: "org-ev-a",
      product_id: "OIL-5L",
      sku: "OIL-5L",
      name: "Cooking Oil 5L",
      category_id: "CAT-OIL",
      current_unit_price: 2500,
      is_active: true,
    });

    entDb.settings.push({
      org_id: "org-ev-b",
      currency: "USD",
      timezone: "UTC",
      default_page_size: 10,
      low_stock_threshold: 25,
      monthly_sales_threshold: 1000,
      updated_at: "2026-12-13T00:00:00Z",
    });
    entDb.customers.push({
      org_id: "org-ev-b",
      customer_id: "CUST-B",
      name: "Crescent Wholesale",
      email: "secret-cfo@crescent.invalid",
      city: "Lahore",
    });
    entDb.products.push({
      org_id: "org-ev-b",
      product_id: "ENT-COOL-50L",
      sku: "ENT-COOL-50L",
      name: "Cryo Box 50L",
      category_id: "CAT-COLD",
      current_unit_price: 600,
      is_active: true,
    });

    const recordedCalls: RecordedWebhookCall[] = [];
    let failChallenge = false;
    let transient503Remaining = 0;

    const mockFetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headersObj: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => {
          headersObj[k.toLowerCase()] = v;
        });
      }
      const rawBody = typeof init?.body === "string" ? init.body : "";
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      recordedCalls.push({ url, headers: headersObj, rawBody, body });

      if (body.type === "verification") {
        if (failChallenge) {
          return Response.json({ challenge: "wrong-nonce" }, { status: 200 });
        }
        return Response.json({ challenge: body.challenge }, { status: 200 });
      }

      if (transient503Remaining > 0) {
        transient503Remaining -= 1;
        return new Response("upstream busy", { status: 503 });
      }

      return Response.json({ accepted: true }, { status: 200 });
    };

    const worker = createWorker({
      createClient: (_cs, tenant) =>
        createEventRlsClient(tenant.tier === "enterprise" ? entDb : sharedDb),
      fetcher: mockFetcher,
    });

    const adminA = await setupUserWithOrgs(worker, env, "ev-admin-a@example.invalid", "Admin A", [
      { orgId: "org-ev-a", tier: "shared", role: "admin" },
    ]);
    const adminB = await setupUserWithOrgs(worker, env, "ev-admin-b@example.invalid", "Admin B", [
      { orgId: "org-ev-b", tier: "enterprise", role: "admin" },
    ]);
    const tokA = await issueTokenForOrg(worker, env, adminA.cookie, "org-ev-a");
    const tokB = await issueTokenForOrg(worker, env, adminB.cookie, "org-ev-b");

    const capturedQueueMsgs: unknown[] = [];
    const qEnv = createCapturingEventsEnv(capturedQueueMsgs);

    // 1. Validate subscribe guards: HTTP URL, SSRF loopback/private/metadata, bad whsec_, failed challenge
    const validSecret = makeWhsecSecret(32);
    const nonHttps = await mcpRpc(worker, qEnv, tokA, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: "http://hooks.example.com/events", secret: validSecret },
    });
    expect(nonHttps.error?.code).toBe(-32602);

    for (const ssrfUrl of [
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.8/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
    ]) {
      const blocked = await mcpRpc(worker, qEnv, tokA, "events/subscribe", {
        name: "order.created",
        delivery: { mode: "webhook", url: ssrfUrl, secret: validSecret },
      });
      expect(blocked.error?.code).toBe(-32602);
    }

    const badSecret = await mcpRpc(worker, qEnv, tokA, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: "https://hooks.client-a.example/events", secret: "plain-secret" },
    });
    expect(badSecret.error?.code).toBe(-32602);

    const shortSecret = await mcpRpc(worker, qEnv, tokA, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: "https://hooks.client-a.example/events", secret: makeWhsecSecret(8) },
    });
    expect(shortSecret.error?.code).toBe(-32602);

    failChallenge = true;
    const rejectedHandshake = await mcpRpc(worker, qEnv, tokA, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: "https://hooks.client-a.example/events", secret: validSecret },
    });
    expect(rejectedHandshake.error?.code).toBe(-32027);
    failChallenge = false;

    // 2. Successful subscribe with verification handshake & HMAC verification
    const webhookUrlA = "https://hooks.client-a.example/stockroom-orders";
    const subOrderA = await mcpRpc<{
      id: string;
      refreshBefore: string;
      cursor: string;
      truncated: boolean;
    }>(worker, qEnv, tokA, "events/subscribe", {
      name: "order.created",
      arguments: { minTotal: 4000 },
      delivery: { mode: "webhook", url: webhookUrlA, secret: validSecret },
      ttlMs: 120_000,
    });
    expect(subOrderA.error).toBeUndefined();
    expect(subOrderA.result.id).toMatch(/^sub_/);
    expect(subOrderA.result.refreshBefore).toBeTruthy();

    const verifCall = recordedCalls[recordedCalls.length - 1]!;
    expect(verifCall.body.type).toBe("verification");
    expect(verifCall.headers["x-mcp-subscription-id"]).toBe(subOrderA.result.id);
    expect(
      await verifyStandardWebhookSignature({
        secret: validSecret,
        webhookId: verifCall.headers["webhook-id"]!,
        timestampHeader: verifCall.headers["webhook-timestamp"]!,
        signatureHeader: verifCall.headers["webhook-signature"]!,
        rawBody: verifCall.rawBody,
      }),
    ).toBe(true);

    // Subscribe to sales.threshold_reached on same URL (verification cached per principal+url -> no extra handshake!)
    const webhookSecretThr = makeWhsecSecret(32);
    const subCallsBefore = recordedCalls.length;
    const subThresholdA = await mcpRpc<{ id: string }>(worker, qEnv, tokA, "events/subscribe", {
      name: "sales.threshold_reached",
      delivery: { mode: "webhook", url: webhookUrlA, secret: webhookSecretThr },
    });
    expect(subThresholdA.error).toBeUndefined();
    expect(recordedCalls.length).toBe(subCallsBefore);

    // Configure Company A monthly threshold = 10000 via update_company_settings
    const updSettings = await mcpRpc<{ structuredContent: { settings: { monthlySalesThreshold: number } } }>(
      worker,
      qEnv,
      tokA,
      "tools/call",
      { name: "update_company_settings", arguments: { monthlySalesThreshold: 10_000 } },
    );
    expect(updSettings.result.structuredContent.settings.monthlySalesThreshold).toBe(10_000);

    // 3. Create order below threshold (5000 PKR) + draft submitted above cumulative threshold (7500 PKR -> 12500 PKR)
    const ord1 = await mcpRpc<{
      structuredContent: { order: { orderId: string; orderTotal: number }; events: { queued: boolean; orderEventId: string } };
    }>(worker, qEnv, tokA, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "CUST-A",
        orderDate: "2026-12-05",
        items: [{ productId: "OIL-5L", quantity: 2 }],
      },
    });
    expect(ord1.result.structuredContent.order.orderTotal).toBe(5000);
    expect(ord1.result.structuredContent.events.queued).toBe(true);

    await mcpRpc(worker, qEnv, tokA, "tools/call", {
      name: "add_to_draft",
      arguments: {
        customerId: "CUST-A",
        productId: "OIL-5L",
        quantity: 3,
        orderDate: "2026-12-10",
      },
    });
    const draftSubmit = await mcpRpc<{
      structuredContent: {
        order: { orderId: string; orderTotal: number };
        events: { queued: boolean; orderEventId: string; thresholdEventId: string | null };
      };
    }>(worker, qEnv, tokA, "tools/call", {
      name: "submit_draft",
      arguments: {},
    });
    expect(draftSubmit.result.structuredContent.order.orderTotal).toBe(7500);
    expect(draftSubmit.result.structuredContent.events.thresholdEventId).toMatch(/^evt-thr-2026-12-/);

    // Company B order triggers Enterprise events cleanly without touching Company A
    await mcpRpc(worker, qEnv, tokB, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "CUST-B",
        orderDate: "2026-12-08",
        items: [{ productId: "ENT-COOL-50L", quantity: 2 }],
      },
    });

    // Assert zero customer PII inside queued payloads
    const serializedQueue = JSON.stringify(capturedQueueMsgs);
    expect(serializedQueue).not.toContain("private-buyer@karachi.invalid");
    expect(serializedQueue).not.toContain("secret-cfo@crescent.invalid");
    expect(serializedQueue).not.toContain("ev-admin-a@example.invalid");

    // 4. Process Queue batch with one 503 failure -> retry reusing webhook-id -> succeed -> replay batch (dedup!)
    const deliveryStartIdx = recordedCalls.length;
    transient503Remaining = 1;
    const b1 = buildEventsQueueBatch(capturedQueueMsgs, 1);
    await worker.queue!(b1.batch, qEnv, createExecutionContext());
    expect(b1.retried.length).toBeGreaterThanOrEqual(1);

    const firstAttemptWebhookId = recordedCalls[deliveryStartIdx]!.headers["webhook-id"]!;

    // Retry delivery completes the 503 message cleanly with SAME webhook-id!
    const bRetry = buildEventsQueueBatch([capturedQueueMsgs[b1.retried[0]!.index]], 2);
    await worker.queue!(bRetry.batch, qEnv, createExecutionContext());
    expect(bRetry.acked).toEqual([0]);
    expect(bRetry.retried).toEqual([]);

    const retryCallsForWebhookId = recordedCalls
      .slice(deliveryStartIdx)
      .filter((c) => c.headers["webhook-id"] === firstAttemptWebhookId);
    expect(retryCallsForWebhookId.length).toBe(2);

    // Replaying the entire batch again MUST produce ZERO additional webhook calls or Postgres rows (deduped!)
    const callsBeforeReplay = recordedCalls.length;
    const eventRowsBeforeReplay = sharedDb.companyEvents.length;
    const bDup = buildEventsQueueBatch(capturedQueueMsgs, 1);
    await worker.queue!(bDup.batch, qEnv, createExecutionContext());
    expect(bDup.acked).toEqual([0, 1, 2]);
    expect(recordedCalls.length).toBe(callsBeforeReplay);
    expect(sharedDb.companyEvents.length).toBe(eventRowsBeforeReplay);

    // Another December order above threshold MUST NOT emit a duplicate sales.threshold_reached event!
    const extraCaptured: unknown[] = [];
    const extraEnv = createCapturingEventsEnv(extraCaptured);
    await mcpRpc(worker, extraEnv, tokA, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "CUST-A",
        orderDate: "2026-12-12",
        items: [{ productId: "OIL-5L", quantity: 2 }],
      },
    });
    const bExtra = buildEventsQueueBatch(extraCaptured, 1);
    await worker.queue!(bExtra.batch, extraEnv, createExecutionContext());
    const thresholdRowsA = sharedDb.companyEvents.filter(
      (e) => e.org_id === "org-ev-a" && e.name === "sales.threshold_reached",
    );
    expect(thresholdRowsA.length).toBe(1);

    // Verify all webhook deliveries carry valid Standard Webhooks HMAC signatures and NO PII
    const deliveredThreshold = recordedCalls.find(
      (c) => c.body.name === "sales.threshold_reached",
    );
    expect(deliveredThreshold).toBeDefined();
    expect(deliveredThreshold!.headers["x-mcp-subscription-id"]).toBe(subThresholdA.result.id);
    expect(
      await verifyStandardWebhookSignature({
        secret: webhookSecretThr,
        webhookId: deliveredThreshold!.headers["webhook-id"]!,
        timestampHeader: deliveredThreshold!.headers["webhook-timestamp"]!,
        signatureHeader: deliveredThreshold!.headers["webhook-signature"]!,
        rawBody: deliveredThreshold!.rawBody,
      }),
    ).toBe(true);
    expect((deliveredThreshold!.body.data as { suggestedTool: string }).suggestedTool).toBe(
      "generate_sales_report",
    );
    expect((deliveredThreshold!.body.data as { suggestedWidget: string }).suggestedWidget).toBe(
      "ui://stockroom/sales-chart.html",
    );

    // 5. Refresh subscribe with rotated whsec_ -> verify dual-signing on new event delivery!
    const rotatedSecret = makeWhsecSecret(32);
    const refreshRes = await mcpRpc<{
      id: string;
      deliveryStatus?: { active: boolean; lastDeliveryAt: string | null };
    }>(worker, qEnv, tokA, "events/subscribe", {
      name: "order.created",
      arguments: { minTotal: 4000 },
      delivery: { mode: "webhook", url: webhookUrlA, secret: rotatedSecret },
      ttlMs: 300_000,
    });
    expect(refreshRes.result.id).toBe(subOrderA.result.id);
    expect(refreshRes.result.deliveryStatus?.active).toBe(true);

    const rotCaptured: unknown[] = [];
    const rotEnv = createCapturingEventsEnv(rotCaptured);
    await mcpRpc(worker, rotEnv, tokA, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "CUST-A",
        orderDate: "2026-12-13",
        items: [{ productId: "OIL-5L", quantity: 2 }],
      },
    });
    const beforeRotCount = recordedCalls.length;
    await worker.queue!(buildEventsQueueBatch(rotCaptured, 1).batch, rotEnv, createExecutionContext());
    const rotatedDelivery = recordedCalls
      .slice(beforeRotCount)
      .find((c) => c.headers["x-mcp-subscription-id"] === subOrderA.result.id);
    expect(rotatedDelivery).toBeDefined();
    expect(rotatedDelivery!.headers["webhook-signature"]!.split(" ").length).toBe(2);
    expect(
      await verifyStandardWebhookSignature({
        secret: rotatedSecret,
        webhookId: rotatedDelivery!.headers["webhook-id"]!,
        timestampHeader: rotatedDelivery!.headers["webhook-timestamp"]!,
        signatureHeader: rotatedDelivery!.headers["webhook-signature"]!,
        rawBody: rotatedDelivery!.rawBody,
      }),
    ).toBe(true);
    expect(
      await verifyStandardWebhookSignature({
        secret: validSecret,
        webhookId: rotatedDelivery!.headers["webhook-id"]!,
        timestampHeader: rotatedDelivery!.headers["webhook-timestamp"]!,
        signatureHeader: rotatedDelivery!.headers["webhook-signature"]!,
        rawBody: rotatedDelivery!.rawBody,
      }),
    ).toBe(true);

    // 6. Cross-company poll, SSE push stream, list_recent_events & unsubscribe isolation
    const pollNullA = await mcpRpc<{ events: unknown[]; cursor: string; hasMore: boolean }>(
      worker,
      env,
      tokA,
      "events/poll",
      { name: "order.created", cursor: null },
    );
    expect(pollNullA.result.events).toEqual([]);
    expect(Number(pollNullA.result.cursor)).toBeGreaterThan(0);

    const pollMinTotal = await mcpRpc<{ events: Array<{ data: { totalAmount: number } }>; hasMore: boolean }>(
      worker,
      env,
      tokA,
      "events/poll",
      { name: "order.created", arguments: { minTotal: 7000 } },
    );
    expect(pollMinTotal.result.events.length).toBe(1);
    expect(pollMinTotal.result.events[0]!.data.totalAmount).toBe(7500);

    const pollPage1 = await mcpRpc<{ events: Array<{ cursor: string }>; cursor: string; hasMore: boolean }>(
      worker,
      env,
      tokA,
      "events/poll",
      { name: "order.created", maxEvents: 1 },
    );
    expect(pollPage1.result.events.length).toBe(1);
    expect(pollPage1.result.hasMore).toBe(true);

    // Older event triggers truncated: true
    sharedDb.companyEvents[0]!.occurred_at = "2020-01-01T00:00:00.000Z";
    const pollTruncated = await mcpRpc<{ truncated: boolean }>(worker, env, tokA, "events/poll", {
      name: "order.created",
      cursor: "1",
      maxAgeMs: 60_000,
    });
    expect(pollTruncated.result.truncated).toBe(true);

    // SSE events/stream push test
    const sseRes = await worker.fetch!(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Authorization: `Bearer ${tokA}`,
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "events/stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "events/stream",
          params: {
            name: "sales.threshold_reached",
            heartbeatMs: 100,
            durationMs: 220,
          },
        }),
      }),
      env,
      createExecutionContext(),
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await sseRes.text();
    const sseFrames = sseText
      .split("\n\n")
      .filter((chunk) => chunk.startsWith("data: "))
      .map((chunk) => JSON.parse(chunk.slice(6)) as { method?: string; id?: number; params?: Record<string, unknown>; result?: { resultType: string } });
    expect(sseFrames[0]?.method).toBe("notifications/events/active");
    expect((sseFrames[0]?.params?._meta as Record<string, unknown>)["io.modelcontextprotocol/subscriptionId"]).toBe(99);
    expect(sseFrames.some((f) => f.method === "notifications/events/event")).toBe(true);
    expect(sseFrames.some((f) => f.method === "notifications/events/heartbeat")).toBe(true);
    expect(sseFrames.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: 99,
      result: { resultType: "complete" },
    });

    // Cross-tenant isolation: Company B cannot read Company A's events or unsubscribe Company A's subscription
    const pollB = await mcpRpc<{ events: Array<{ data: { customerId: string } }> }>(
      worker,
      env,
      tokB,
      "events/poll",
      { name: "order.created" },
    );
    expect(pollB.result.events.length).toBe(1);
    expect(pollB.result.events[0]!.data.customerId).toBe("CUST-B");

    const crossUnsub = await mcpRpc<{ existed: boolean }>(worker, env, tokB, "events/unsubscribe", {
      name: "order.created",
      arguments: { minTotal: 4000 },
      delivery: { url: webhookUrlA },
    });
    expect(crossUnsub.result.existed).toBe(false);

    // Fallback list_recent_events returns company events & DO summary WITHOUT ever exposing whsec_ secrets
    const fallbackRes = await mcpRpc<{
      content: Array<{ text: string }>;
      structuredContent: {
        orgId: string;
        events: Array<{ name: string; eventId: string }>;
        userSubscriptionState: { subscriptions: Array<{ subId: string }> };
      };
    }>(worker, env, tokA, "tools/call", {
      name: "list_recent_events",
      arguments: { limit: 10 },
    });
    expect(fallbackRes.result.structuredContent.orgId).toBe("org-ev-a");
    expect(fallbackRes.result.structuredContent.events.some((e) => e.name === "sales.threshold_reached")).toBe(true);
    const serializedFallback = JSON.stringify(fallbackRes);
    expect(serializedFallback).not.toContain("whsec_");

    // 7. Member removal triggers -32024 terminated notification instead of business data
    const adminA2 = await setupUserWithOrgs(worker, env, "ev-member-a2@example.invalid", "Sub Member", [
      { orgId: "org-ev-a", tier: "shared", role: "member" },
    ]);
    const tokMemberA = await issueTokenForOrg(worker, env, adminA2.cookie, "org-ev-a");
    const subMemberRes = await mcpRpc<{ id: string }>(worker, qEnv, tokMemberA, "events/subscribe", {
      name: "order.created",
      delivery: {
        mode: "webhook",
        url: "https://hooks.member-sub.example/events",
        secret: makeWhsecSecret(32),
      },
    });
    expect(subMemberRes.result.id).toMatch(/^sub_/);

    // Revoke member from org-ev-a in D1
    await env.AUTH_DB.prepare(
      `DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2`,
    )
      .bind("org-ev-a", adminA2.userId)
      .run();

    const termCaptured: unknown[] = [];
    const termEnv = createCapturingEventsEnv(termCaptured);
    await mcpRpc(worker, termEnv, tokA, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "CUST-A",
        orderDate: "2026-12-13",
        items: [{ productId: "OIL-5L", quantity: 1 }],
      },
    });

    const termCallStart = recordedCalls.length;
    await worker.queue!(buildEventsQueueBatch(termCaptured, 1).batch, termEnv, createExecutionContext());
    const memberDeliveries = recordedCalls
      .slice(termCallStart)
      .filter((c) => c.headers["x-mcp-subscription-id"] === subMemberRes.result.id);
    expect(memberDeliveries.length).toBe(1);
    expect(memberDeliveries[0]!.body.type).toBe("terminated");
    expect((memberDeliveries[0]!.body.error as { code: number }).code).toBe(-32024);

    // Explicit unsubscribe removes Admin A's remaining order subscription
    const unsubRes = await mcpRpc<{ existed: boolean; unsubscribed: boolean }>(
      worker,
      env,
      tokA,
      "events/unsubscribe",
      {
        name: "order.created",
        arguments: { minTotal: 4000 },
        delivery: { url: webhookUrlA },
      },
    );
    expect(unsubRes.result.unsubscribed).toBe(true);
    expect(unsubRes.result.existed).toBe(true);
  });
});
