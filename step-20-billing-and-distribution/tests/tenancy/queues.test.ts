import { maybeHandleLegacyBillingQuery } from "../helpers/billing-sql-stub.js";
import { applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgClientLike, QueryResultRow } from "../../src/db.js";
import type { ImportJobStatus, OrderImportQueueMessage } from "../../src/import-queries.js";
import { createWorker } from "../../src/index.js";

interface QueueMemCustomer {
  org_id: string;
  customer_id: string;
  name: string;
}

interface QueueMemProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
  current_unit_price: number;
  is_active: boolean;
}

interface QueueMemOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
  import_id: string | null;
  import_row_number: number | null;
}

interface QueueMemOrderItem {
  org_id: string;
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface QueueMemImport {
  org_id: string;
  import_id: string;
  started_by_user_id: string;
  request_id: string;
  source_name: string;
  status: ImportJobStatus;
  total_rows: number;
  total_batches: number;
  batches_processed: number;
  rows_succeeded: number;
  rows_failed: number;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface QueueMemImportBatch {
  org_id: string;
  import_id: string;
  batch_index: number;
}

interface QueueMemImportRowResult {
  org_id: string;
  import_id: string;
  row_number: number;
  status: "succeeded" | "failed" | "refused";
  order_id: string | null;
  error_message: string | null;
}

interface QueueMemDb {
  customers: QueueMemCustomer[];
  products: QueueMemProduct[];
  orders: QueueMemOrder[];
  orderItems: QueueMemOrderItem[];
  imports: QueueMemImport[];
  importBatches: QueueMemImportBatch[];
  importRowResults: QueueMemImportRowResult[];
  failTransientNext?: Error | null;
}

function createQueueMemDb(): QueueMemDb {
  return {
    customers: [],
    products: [],
    orders: [],
    orderItems: [],
    imports: [],
    importBatches: [],
    importRowResults: [],
    failTransientNext: null,
  };
}

function createQueueRlsClient(db: QueueMemDb): PgClientLike {
  let inTx = false;
  let activeTenantId = "";
  let snapshot: QueueMemDb | null = null;

  const rls = <T extends { org_id: string }>(rows: T[]): T[] =>
    activeTenantId ? rows.filter((r) => r.org_id === activeTenantId) : [];

  const cloneDb = (): QueueMemDb => ({
    customers: db.customers.map((r) => ({ ...r })),
    products: db.products.map((r) => ({ ...r })),
    orders: db.orders.map((r) => ({ ...r })),
    orderItems: db.orderItems.map((r) => ({ ...r })),
    imports: db.imports.map((r) => ({ ...r })),
    importBatches: db.importBatches.map((r) => ({ ...r })),
    importRowResults: db.importRowResults.map((r) => ({ ...r })),
  });

  return {
    async connect() {
      if (db.failTransientNext) {
        const err = db.failTransientNext;
        db.failTransientNext = null;
        throw err;
      }
    },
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
          db.customers = snapshot.customers;
          db.products = snapshot.products;
          db.orders = snapshot.orders;
          db.orderItems = snapshot.orderItems;
          db.imports = snapshot.imports;
          db.importBatches = snapshot.importBatches;
          db.importRowResults = snapshot.importRowResults;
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

      if (sql.startsWith("INSERT INTO public.imports ")) {
        const [orgId, importId, userId, requestId, sourceName, totalRows, totalBatches] = values as [
          string,
          string,
          string,
          string,
          string,
          number,
          number,
        ];
        if (!activeTenantId || activeTenantId !== orgId) throw new Error("RLS insert denied");
        const now = "2026-12-13T00:00:00Z";
        const row: QueueMemImport = {
          org_id: orgId,
          import_id: importId,
          started_by_user_id: userId,
          request_id: requestId,
          source_name: sourceName,
          status: "queued",
          total_rows: totalRows,
          total_batches: totalBatches,
          batches_processed: 0,
          rows_succeeded: 0,
          rows_failed: 0,
          failure_reason: null,
          created_at: now,
          updated_at: now,
          completed_at: null,
        };
        db.imports.push(row);
        return { rows: [row as unknown as R], rowCount: 1 };
      }

      if (
        sql.startsWith("SELECT status, started_by_user_id, total_batches FROM public.imports") ||
        sql.startsWith("SELECT status, started_by_user_id FROM public.imports")
      ) {
        const [orgId, importId] = values as [string, string];
        const found = rls(db.imports).find((i) => i.org_id === orgId && i.import_id === importId);
        return { rows: found ? [found as unknown as R] : [], rowCount: found ? 1 : 0 };
      }

      if (sql.startsWith("SELECT 1 AS present FROM public.import_batches")) {
        const [orgId, importId, batchIndex] = values as [string, string, number];
        const found = rls(db.importBatches).find(
          (b) => b.org_id === orgId && b.import_id === importId && b.batch_index === batchIndex,
        );
        return { rows: found ? [{ present: 1 } as unknown as R] : [], rowCount: found ? 1 : 0 };
      }

      if (sql.startsWith("SELECT row_number FROM public.import_row_results")) {
        const [orgId, importId, rowNumbers] = values as [string, string, number[]];
        const set = new Set(rowNumbers);
        const rows = rls(db.importRowResults)
          .filter((r) => r.org_id === orgId && r.import_id === importId && set.has(r.row_number))
          .map((r) => ({ row_number: r.row_number }));
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.startsWith("SELECT customer_id FROM public.customers WHERE org_id = $1 AND customer_id = ANY($2::text[])")) {
        const [orgId, ids] = values as [string, string[]];
        const set = new Set(ids);
        const rows = rls(db.customers)
          .filter((c) => c.org_id === orgId && set.has(c.customer_id))
          .map((c) => ({ customer_id: c.customer_id }));
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.includes("FROM public.products WHERE org_id = $1 AND is_active = true")) {
        const [orgId, ids, upperSkus] = values as [string, string[], string[]];
        const idSet = new Set(ids);
        const skuSet = new Set(upperSkus);
        const rows = rls(db.products).filter(
          (p) =>
            p.org_id === orgId &&
            p.is_active &&
            (idSet.has(p.product_id) || skuSet.has(p.sku.toUpperCase())),
        );
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.startsWith("INSERT INTO public.orders ( org_id, order_id, customer_id, order_date, status, import_id, import_row_number )")) {
        const [orgId, orderId, customerId, orderDate, status, importId, rowNum] = values as [
          string,
          string,
          string,
          string,
          string,
          string,
          number,
        ];
        if (!activeTenantId || activeTenantId !== orgId) throw new Error("RLS insert denied");
        const dup = db.orders.some(
          (o) =>
            o.org_id === orgId &&
            o.import_id === importId &&
            o.import_row_number === rowNum,
        );
        if (dup) {
          return { rows: [], rowCount: 0 };
        }
        db.orders.push({
          org_id: orgId,
          order_id: orderId,
          customer_id: customerId,
          order_date: orderDate,
          status,
          import_id: importId,
          import_row_number: rowNum,
        });
        return { rows: [{ order_id: orderId } as unknown as R], rowCount: 1 };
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
        if (!activeTenantId || activeTenantId !== orgId) throw new Error("RLS insert denied");
        const dup = db.orderItems.some(
          (oi) => oi.org_id === orgId && oi.order_id === orderId && oi.line_no === lineNo,
        );
        if (!dup) {
          db.orderItems.push({
            org_id: orgId,
            order_id: orderId,
            line_no: lineNo,
            product_id: productId,
            quantity,
            unit_price: unitPrice,
          });
        }
        return { rows: [], rowCount: dup ? 0 : 1 };
      }

      if (sql.startsWith("INSERT INTO public.import_row_results ")) {
        const [orgId, importId, rowNum] = values as [string, string, number];
        if (!activeTenantId || activeTenantId !== orgId) throw new Error("RLS insert denied");
        const dup = db.importRowResults.some(
          (r) => r.org_id === orgId && r.import_id === importId && r.row_number === rowNum,
        );
        if (!dup) {
          const isSucceeded = sql.includes("'succeeded'");
          const isRefused = sql.includes("'refused'");
          db.importRowResults.push({
            org_id: orgId,
            import_id: importId,
            row_number: rowNum,
            status: isSucceeded ? "succeeded" : isRefused ? "refused" : "failed",
            order_id: isSucceeded ? String(values[3]) : null,
            error_message: isSucceeded ? null : String(values[3]),
          });
        }
        return { rows: [], rowCount: dup ? 0 : 1 };
      }

      if (sql.startsWith("INSERT INTO public.import_batches ")) {
        const [orgId, importId, batchIndex] = values as [string, string, number];
        if (!activeTenantId || activeTenantId !== orgId) throw new Error("RLS insert denied");
        const dup = db.importBatches.some(
          (b) => b.org_id === orgId && b.import_id === importId && b.batch_index === batchIndex,
        );
        if (!dup) {
          db.importBatches.push({ org_id: orgId, import_id: importId, batch_index: batchIndex });
        }
        return { rows: [], rowCount: dup ? 0 : 1 };
      }

      if (sql.startsWith("WITH stats AS (") && sql.includes("UPDATE public.imports i")) {
        const orgId = String(values[0]);
        const importId = String(values[1]);
        const job = rls(db.imports).find((i) => i.org_id === orgId && i.import_id === importId);
        if (!job) return { rows: [], rowCount: 0 };

        const succeeded = rls(db.importRowResults).filter(
          (r) => r.import_id === importId && r.status === "succeeded",
        ).length;
        const failed = rls(db.importRowResults).filter(
          (r) => r.import_id === importId && (r.status === "failed" || r.status === "refused"),
        ).length;
        const batches = rls(db.importBatches).filter((b) => b.import_id === importId).length;

        job.rows_succeeded = succeeded;
        job.rows_failed = failed;
        job.batches_processed = batches;
        if (sql.includes("SET status = 'refused'")) {
          const reason = String(values[2]);
          job.status = "refused";
          job.failure_reason ??= reason;
          job.completed_at ??= "2026-12-13T00:01:00Z";
        } else if (job.status !== "refused") {
          if (batches >= job.total_batches) {
            job.status = failed > 0 ? "completed_with_errors" : "completed";
            job.completed_at ??= "2026-12-13T00:01:00Z";
          } else {
            job.status = "processing";
          }
        }
        job.updated_at = "2026-12-13T00:01:00Z";
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM public.imports WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3")) {
        const [orgId, importId, userId] = values as [string, string, string];
        const job = rls(db.imports).find(
          (i) => i.org_id === orgId && i.import_id === importId && i.started_by_user_id === userId,
        );
        return { rows: job ? [job as unknown as R] : [], rowCount: job ? 1 : 0 };
      }

      if (sql.includes("SELECT row_number, error_message FROM public.import_row_results")) {
        const [orgId, importId, limit] = values as [string, string, number];
        const rows = rls(db.importRowResults)
          .filter((r) => r.org_id === orgId && r.import_id === importId && (r.status === "failed" || r.status === "refused"))
          .sort((a, b) => a.row_number - b.row_number)
          .slice(0, limit)
          .map((r) => ({ row_number: r.row_number, error_message: r.error_message }));
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.includes("SELECT COUNT(*)::int AS cnt FROM public.import_row_results")) {
        const [orgId, importId] = values as [string, string];
        const cnt = rls(db.importRowResults).filter(
          (r) => r.org_id === orgId && r.import_id === importId && (r.status === "failed" || r.status === "refused"),
        ).length;
        return { rows: [{ cnt } as unknown as R], rowCount: 1 };
      }

      if (sql.includes("FROM public.imports WHERE org_id = $1 AND started_by_user_id = $2")) {
        const [orgId, userId, limit] = values as [string, string, number];
        const rows = rls(db.imports)
          .filter((i) => i.org_id === orgId && i.started_by_user_id === userId)
          .slice(0, limit);
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      if (sql.includes("public.tool_audit_log")) {
        return { rows: [], rowCount: 0 };
      }

      const billingHandled = maybeHandleLegacyBillingQuery<R>(sql, activeTenantId);
      if (billingHandled) return billingHandled;

      throw new Error(`Unexpected SQL in Queue RLS test double: ${sql}`);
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

async function setupUserWithOrgs(
  worker: ExportedHandler<Env>,
  workerEnv: Env,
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
    workerEnv,
    ctx,
  );
  expect(signRes.status).toBe(200);
  const cookie = signRes.headers.get("set-cookie")!.split(";")[0]!;
  const { user } = (await signRes.json()) as { user: { id: string } };

  for (const org of orgs) {
    await workerEnv.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?1, ?2, ?3, ?4)`,
    )
      .bind(org.orgId, org.orgId, org.orgId, Date.now())
      .run();
    await workerEnv.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding") VALUES (?1, ?2, ?3)`,
    )
      .bind(org.orgId, org.tier, org.tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE")
      .run();
    await workerEnv.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)`,
    )
      .bind(`mem-${crypto.randomUUID().slice(0, 8)}`, org.orgId, user.id, org.role, Date.now())
      .run();
  }

  return { userId: user.id, cookie };
}

async function issueTokenForOrg(
  worker: ExportedHandler<Env>,
  workerEnv: Env,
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
    workerEnv,
    ctx,
  );
  expect(setActiveRes.status).toBe(200);

  const regRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Queue Test Client",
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
      `http://localhost/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&response_type=code&scope=${encodeURIComponent("openid profile email sales:read sales:write")}&state=q&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("http://localhost/mcp")}`,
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
    structuredContent?: T;
  };
  return {
    isError: Boolean(result.isError),
    text: (result.content ?? []).map((c) => c.text).join("\n"),
    structured: (result.structuredContent ?? {}) as T,
  };
}

interface CapturedBatchDelivery {
  body: OrderImportQueueMessage;
}

function createFakeQueueEnv(captured: CapturedBatchDelivery[]): Env {
  return {
    ...env,
    ORDER_IMPORTS_QUEUE: {
      async send(body: OrderImportQueueMessage) {
        captured.push({ body });
      },
      async sendBatch(messages: Iterable<MessageSendRequest<OrderImportQueueMessage>>) {
        for (const m of messages) captured.push({ body: m.body });
      },
    } as unknown as Queue<OrderImportQueueMessage>,
  };
}

function makeMessageBatch(
  messages: Array<{ body: unknown; attempts?: number }>,
): {
  batch: MessageBatch<unknown>;
  acked: number[];
  retried: Array<{ index: number; delaySeconds?: number }>;
} {
  const acked: number[] = [];
  const retried: Array<{ index: number; delaySeconds?: number }> = [];
  const batch: MessageBatch<unknown> = {
    queue: "learn-mcp-step-20-order-imports",
    metadata: {
      metrics: {
        backlogCount: messages.length,
        backlogBytes: 0,
      },
    },
    ackAll() {},
    retryAll() {},
    messages: messages.map((m, idx) => ({
      id: `msg-${idx}`,
      timestamp: new Date(),
      attempts: m.attempts ?? 1,
      body: m.body,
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

describe("Step 12 Cloudflare Queues bulk CSV order imports", () => {
  beforeAll(async () => {
    const migrations = env.TEST_MIGRATIONS ?? [];
    await applyD1Migrations(env.AUTH_DB, migrations);
  });

  beforeEach(async () => {
    await env.AUTH_DB.exec(
      `DELETE FROM "oauthAccessToken"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthConsent"; DELETE FROM "oauthClient"; DELETE FROM "invitation"; DELETE FROM "member"; DELETE FROM "session"; DELETE FROM "account"; DELETE FROM "tenants"; DELETE FROM "organization"; DELETE FROM "user";`,
    );
  });

  it("exposes a real ORDER_IMPORTS_QUEUE binding, validates CSV headers/limits, enforces RBAC, processes batches idempotently, and isolates import status", async () => {
    expect(typeof env.ORDER_IMPORTS_QUEUE.sendBatch).toBe("function");

    const sharedDb = createQueueMemDb();
    const entDb = createQueueMemDb();

    sharedDb.customers.push({ org_id: "org-shared-a", customer_id: "CUST-A1", name: "Lahore Mart" });
    sharedDb.products.push({
      org_id: "org-shared-a",
      product_id: "PROD-RICE",
      sku: "RICE-10K",
      name: "Basmati Rice 10kg",
      current_unit_price: 3400,
      is_active: true,
    });
    entDb.customers.push({ org_id: "org-ent-a", customer_id: "CUST-ENT-1", name: "Crescent Clinic" });
    entDb.products.push({
      org_id: "org-ent-a",
      product_id: "PROD-COOL",
      sku: "ENT-COOL-50L",
      name: "Vaccine Cooler 50L",
      current_unit_price: 290,
      is_active: true,
    });

    const worker = createWorker({
      createClient: (_cs, tenant) =>
        createQueueRlsClient(tenant.tier === "enterprise" ? entDb : sharedDb),
    });

    const adminA = await setupUserWithOrgs(worker, env, "admin-a@example.invalid", "Admin A", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);
    const memberA = await setupUserWithOrgs(worker, env, "member-a@example.invalid", "Member A", [
      { orgId: "org-shared-a", tier: "shared", role: "member" },
    ]);
    const otherAdminA = await setupUserWithOrgs(worker, env, "admin-a2@example.invalid", "Admin A2", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);
    const entAdmin = await setupUserWithOrgs(worker, env, "admin-ent@example.invalid", "Ent Admin", [
      { orgId: "org-ent-a", tier: "enterprise", role: "admin" },
    ]);

    const tokAdminA = await issueTokenForOrg(worker, env, adminA.cookie, "org-shared-a");
    const tokMemberA = await issueTokenForOrg(worker, env, memberA.cookie, "org-shared-a");
    const tokOtherAdminA = await issueTokenForOrg(worker, env, otherAdminA.cookie, "org-shared-a");
    const tokEntAdmin = await issueTokenForOrg(worker, env, entAdmin.cookie, "org-ent-a");

    const captured: CapturedBatchDelivery[] = [];
    const qEnv = createFakeQueueEnv(captured);

    // Non-admin member cannot queue bulk imports
    const denied = await callTool(worker, qEnv, tokMemberA, "bulk_import_orders", {
      csv: "customer_id,product_id,quantity\nCUST-A1,RICE-10K,2",
    });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("403");

    // Missing required header rejected synchronously
    const badHeader = await callTool(worker, qEnv, tokAdminA, "bulk_import_orders", {
      csv: "customer_id,quantity\nCUST-A1,2",
    });
    expect(badHeader.isError).toBe(true);
    expect(badHeader.text).toContain("Missing required CSV header");

    // Over-limit row count (> 500) rejected synchronously
    const tooManyRows = [
      "customer_id,sku,quantity",
      ...Array.from({ length: 501 }, () => "CUST-A1,RICE-10K,1"),
    ].join("\n");
    const overLimit = await callTool(worker, qEnv, tokAdminA, "bulk_import_orders", {
      csv: tooManyRows,
    });
    expect(overLimit.isError).toBe(true);
    expect(overLimit.text).toContain("500");

    // Build 55-row CSV (splits into 2 batches: 50 + 5), mixing valid SKUs and deliberate errors
    const rows55 = [
      "customer_id,sku,quantity,order_date,status",
      "CUST-A1,RICE-10K,2,2026-12-01,delivered",
      "CUST-ENT-1,RICE-10K,1,2026-12-01,confirmed", // cross-tenant customer fails RLS lookup
      "CUST-A1,NOPE-SKU,3,2026-12-01,confirmed", // bad SKU
      "CUST-A1,RICE-10K,-4,2026-12-01,confirmed", // bad quantity
      "CUST-A1,RICE-10K,1,2026-02-30,shipped", // invalid calendar date
      ...Array.from({ length: 50 }, (_, i) => `CUST-A1,RICE-10K,${(i % 5) + 1},2026-12-02,confirmed`),
    ];

    const queuedRes = await callTool<{
      importJob: { importId: string; totalRows: number; totalBatches: number; status: string };
    }>(worker, qEnv, tokAdminA, "bulk_import_orders", {
      csv: rows55.join("\n"),
      sourceName: "dec-backfill.csv",
    });
    expect(queuedRes.isError).toBe(false);
    expect(queuedRes.structured.importJob.status).toBe("queued");
    expect(queuedRes.structured.importJob.totalRows).toBe(55);
    expect(queuedRes.structured.importJob.totalBatches).toBe(2);
    expect(captured).toHaveLength(2);
    expect(captured[0]!.body.rows).toHaveLength(50);
    expect(captured[1]!.body.rows).toHaveLength(5);
    // Security: envelope only contains orgId/userId/requestId — never pre-trusted role or tier
    expect("role" in captured[0]!.body.envelope).toBe(false);

    const importId = queuedRes.structured.importJob.importId;

    // Simulate at-least-once duplicate queue delivery (Batch 0 twice + Batch 1 twice)
    const delivery1 = makeMessageBatch([
      { body: captured[0]!.body },
      { body: captured[1]!.body },
      { body: captured[0]!.body },
    ]);
    await worker.queue!(delivery1.batch, qEnv, createExecutionContext());
    expect(delivery1.acked).toEqual([0, 1, 2]);
    expect(delivery1.retried).toEqual([]);

    expect(sharedDb.orders).toHaveLength(51); // 1 valid in first 5 + 50 trailing
    expect(sharedDb.orderItems).toHaveLength(51);

    // Original starter sees exact status + 4 failed rows with reasons
    const statusSelf = await callTool<{
      importJob: {
        status: string;
        isFinished: boolean;
        rowsSucceeded: number;
        rowsFailed: number;
        batchesProcessed: number;
        failedRows: Array<{ rowNumber: number; reason: string }>;
      };
    }>(worker, qEnv, tokAdminA, "get_import_status", { importId });
    expect(statusSelf.isError).toBe(false);
    expect(statusSelf.structured.importJob.status).toBe("completed_with_errors");
    expect(statusSelf.structured.importJob.isFinished).toBe(true);
    expect(statusSelf.structured.importJob.rowsSucceeded).toBe(51);
    expect(statusSelf.structured.importJob.rowsFailed).toBe(4);
    expect(statusSelf.structured.importJob.batchesProcessed).toBe(2);
    expect(statusSelf.structured.importJob.failedRows.map((f) => f.rowNumber)).toEqual([3, 4, 5, 6]);

    // Same-company different user AND enterprise tenant cannot read adminA's import
    const statusSameOrgOtherUser = await callTool(worker, qEnv, tokOtherAdminA, "get_import_status", {
      importId,
    });
    const statusCrossOrg = await callTool(worker, qEnv, tokEntAdmin, "get_import_status", {
      importId,
    });
    expect(statusSameOrgOtherUser.isError).toBe(true);
    expect(statusCrossOrg.isError).toBe(true);
    expect(statusSameOrgOtherUser.text).toContain("not found");
    expect(statusCrossOrg.text).toContain("not found");
  });

  it("refuses remaining batches when the initiator is removed OR demoted mid-import, and retries transient infra failures toward DLQ", async () => {
    const sharedDb = createQueueMemDb();
    sharedDb.customers.push({ org_id: "org-shared-a", customer_id: "CUST-A1", name: "Lahore Mart" });
    sharedDb.products.push({
      org_id: "org-shared-a",
      product_id: "PROD-RICE",
      sku: "RICE-10K",
      name: "Basmati Rice 10kg",
      current_unit_price: 3400,
      is_active: true,
    });

    const worker = createWorker({
      createClient: () => createQueueRlsClient(sharedDb),
    });

    // Case A: User removed mid-import after Batch 0
    const adminRemovable = await setupUserWithOrgs(worker, env, "remove-mid@example.invalid", "Removable Admin", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);
    const tokRemovable = await issueTokenForOrg(worker, env, adminRemovable.cookie, "org-shared-a");
    const capturedA: CapturedBatchDelivery[] = [];
    const qEnvA = createFakeQueueEnv(capturedA);

    const rows52 = [
      "customer_id,product_id,quantity",
      ...Array.from({ length: 52 }, () => "CUST-A1,RICE-10K,1"),
    ].join("\n");
    const qResA = await callTool<{ importJob: { importId: string } }>(
      worker,
      qEnvA,
      tokRemovable,
      "bulk_import_orders",
      { csv: rows52 },
    );
    expect(qResA.isError).toBe(false);
    expect(capturedA).toHaveLength(2);

    // Batch 0 runs while user is still admin
    const b0A = makeMessageBatch([{ body: capturedA[0]!.body }]);
    await worker.queue!(b0A.batch, qEnvA, createExecutionContext());
    expect(b0A.acked).toEqual([0]);
    expect(sharedDb.orders).toHaveLength(50);

    // Admin is REMOVED from D1 before Batch 1 arrives
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = 'org-shared-a'`)
      .bind(adminRemovable.userId)
      .run();

    const b1A = makeMessageBatch([{ body: capturedA[1]!.body }]);
    await worker.queue!(b1A.batch, qEnvA, createExecutionContext());
    expect(b1A.acked).toEqual([0]);
    expect(b1A.retried).toEqual([]);
    expect(sharedDb.orders).toHaveLength(50); // Batch 1 did NOT write orders 51..52

    const refusedRowA = sharedDb.imports.find((i) => i.import_id === qResA.structured.importJob.importId)!;
    expect(refusedRowA.status).toBe("refused");
    expect(refusedRowA.failure_reason).toContain("no longer an active member");

    // Case B: User demoted from admin -> member mid-import + transient outage retry check
    const adminDemotable = await setupUserWithOrgs(worker, env, "demote-mid@example.invalid", "Demotable Admin", [
      { orgId: "org-shared-a", tier: "shared", role: "admin" },
    ]);
    const tokDemotable = await issueTokenForOrg(worker, env, adminDemotable.cookie, "org-shared-a");
    const capturedB: CapturedBatchDelivery[] = [];
    const qEnvB = createFakeQueueEnv(capturedB);

    const qResB = await callTool<{ importJob: { importId: string } }>(
      worker,
      qEnvB,
      tokDemotable,
      "bulk_import_orders",
      { csv: rows52 },
    );
    expect(qResB.isError).toBe(false);

    // Transient Postgres connection outage during Batch 0 attempt 1 -> retries (NOT acked or refused!)
    sharedDb.failTransientNext = Object.assign(new Error("Hyperdrive connection terminated"), {
      code: "57P01",
    });
    const b0Transient = makeMessageBatch([{ body: capturedB[0]!.body, attempts: 1 }]);
    await worker.queue!(b0Transient.batch, qEnvB, createExecutionContext());
    expect(b0Transient.acked).toEqual([]);
    expect(b0Transient.retried).toEqual([{ index: 0, delaySeconds: 5 }]);
    expect(sharedDb.orders).toHaveLength(50);

    // Retry attempt 2 recovers and commits Batch 0's 50 rows
    const b0Retry = makeMessageBatch([{ body: capturedB[0]!.body, attempts: 2 }]);
    await worker.queue!(b0Retry.batch, qEnvB, createExecutionContext());
    expect(b0Retry.acked).toEqual([0]);
    expect(sharedDb.orders).toHaveLength(100);

    // Demote admin -> member in D1 before Batch 1 runs
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = 'org-shared-a'`,
    )
      .bind(adminDemotable.userId)
      .run();

    const b1Demoted = makeMessageBatch([{ body: capturedB[1]!.body }]);
    await worker.queue!(b1Demoted.batch, qEnvB, createExecutionContext());
    expect(b1Demoted.acked).toEqual([0]);
    expect(sharedDb.orders).toHaveLength(100); // Batch 1 did NOT write

    const refusedRowB = sharedDb.imports.find((i) => i.import_id === qResB.structured.importJob.importId)!;
    expect(refusedRowB.status).toBe("refused");
    expect(refusedRowB.failure_reason).toContain('role "member"');
  });
});
