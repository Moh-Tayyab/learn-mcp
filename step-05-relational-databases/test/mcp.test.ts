import {
  applyD1Migrations,
  createExecutionContext,
  env,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type { DbExecutor, SqlParam } from "../src/db.js";
import { createWorkerApp } from "../src/index.js";
import {
  BUSINESS_QUESTIONS,
  COMPARISON_CHECKS,
} from "../src/sales-queries.js";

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

interface RecordedQuery {
  sql: string;
  params: SqlParam[];
}

function createFakeNeonDb(): { db: DbExecutor; recorded: RecordedQuery[] } {
  const recorded: RecordedQuery[] = [];
  const db: DbExecutor = {
    async query<Row extends Record<string, unknown>>(
      sql: string,
      params: SqlParam[] = [],
    ): Promise<Row[]> {
      recorded.push({ sql, params });

      if (sql.includes("FROM information_schema.columns")) {
        return [
          {
            table_name: "categories",
            column_name: "org_id",
            data_type: "text",
            is_nullable: "NO",
            ordinal_position: 1,
          },
          {
            table_name: "orders",
            column_name: "org_id",
            data_type: "text",
            is_nullable: "NO",
            ordinal_position: 1,
          },
        ] as unknown as Row[];
      }

      if (sql.includes("FROM information_schema.table_constraints")) {
        return [
          {
            table_name: "orders",
            constraint_name: "orders_pkey",
            constraint_type: "PRIMARY KEY",
            columns: "org_id, order_id",
          },
          {
            table_name: "orders",
            constraint_name: "orders_org_id_customer_id_fkey",
            constraint_type: "FOREIGN KEY",
            columns: "org_id, customer_id",
          },
        ] as unknown as Row[];
      }

      if (sql.includes("FROM staging.flat_sales") && sql.includes("HAVING COUNT(DISTINCT customer_city)")) {
        return [
          {
            customer_id: "CUST-001",
            customer_name: "Karachi Foods",
            conflicting_flat_cities: "{Hyderabad,Karachi}",
            flat_row_count: 6,
          },
        ] as unknown as Row[];
      }

      if (sql.includes("COUNT(*)::int AS flat_rows")) {
        return [{ flat_rows: 23 }] as unknown as Row[];
      }

      if (sql.includes("AS orders_count")) {
        return [{ orders_count: 15, line_count: 25 }] as unknown as Row[];
      }

      return [
        {
          org_id_used: params[0] ?? "",
          sample_metric: "152400.00",
        },
      ] as unknown as Row[];
    },
  };
  return { db, recorded };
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
  const signedNames = new Set([
    "sig",
    "ba_param",
    ...url.searchParams.getAll("ba_param"),
  ]);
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
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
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
      scope: "openid profile email offline_access sales:read",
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
  const state = crypto.randomUUID();
  const authUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", options.clientId);
  authUrl.searchParams.set("redirect_uri", options.redirectUri);
  authUrl.searchParams.set("scope", "openid profile email sales:read");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "http://localhost/mcp");

  const initRes = await SELF.fetch(authUrl.toString(), { redirect: "manual" });
  expect(initRes.status).toBe(302);
  const loginLocation = initRes.headers.get("location")!;
  const loginOAuthQuery = extractSignedOAuthQuery(loginLocation);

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
  expect(signBody.redirect).toBe(true);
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
  expect(code).toBeTruthy();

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
  expect(tokenJson.access_token).toBeTruthy();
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

describe("Step 05: Relational Databases (Neon Postgres, 3NF, Read-Only Sales Tools)", () => {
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

    const prm = await SELF.fetch("http://localhost/.well-known/oauth-protected-resource");
    expect(prm.status).toBe(200);
    expect((await prm.json() as { resource: string }).resource).toBe("http://localhost/mcp");
  });

  it("exposes only read-only fixed-SQL sales tools scoped to verified orgId in D1", async () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const { client_id: clientId } = await registerDcrClient(redirectUri);

    const aliceToken = await signUpAndGetOAuthToken({
      clientId,
      redirectUri,
      email: "alice-step05@karachifoods.pk",
      password: "Password123!",
      name: "Alice Sales",
    });

    const aliceRow = await env.AUTH_DB.prepare(
      `SELECT m."organizationId" AS orgId, u."id" AS userId FROM "user" u JOIN "member" m ON m."userId" = u."id" WHERE u."email" = ?1 LIMIT 1`,
    )
      .bind("alice-step05@karachifoods.pk")
      .first<{ orgId: string; userId: string }>();
    expect(aliceRow?.orgId).toBeTruthy();

    const { db, recorded } = createFakeNeonDb();
    const app = createWorkerApp(() => db);

    // 1. Verify exact 3 read-only tools are registered
    const listRes = await appMcpPost<{
      tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
    }>(app, "tools/list", {}, aliceToken);
    expect(listRes.status).toBe(200);
    const toolNames = listRes.body.result!.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
    ]);
    for (const t of listRes.body.result!.tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
    }

    // 2. describe_schema inspects 5 business tables via information_schema
    const schemaRes = await appMcpPost<ToolCallResult>(
      app,
      "tools/call",
      { name: "describe_schema", arguments: {} },
      aliceToken,
    );
    expect(schemaRes.status).toBe(200);
    expect(schemaRes.body.result?.isError).toBeFalsy();
    expect(schemaRes.body.result?.content[0]?.text).toContain("Stockroom 3NF Sales Schema");

    // 3. Every one of the 10 fixed questions binds Alice's verified orgId as $1
    for (const question of BUSINESS_QUESTIONS) {
      const before = recorded.length;
      const qRes = await appMcpPost<ToolCallResult>(
        app,
        "tools/call",
        { name: "answer_business_question", arguments: { question, limit: 5 } },
        aliceToken,
      );
      expect(qRes.status).toBe(200);
      expect(qRes.body.result?.isError).toBeFalsy();
      const query = recorded[before]!;
      expect(query.params[0]).toBe(aliceRow!.orgId);
      expect(query.sql).toContain("org_id = $1");
      expect(query.sql.toUpperCase()).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER)\b/);
    }

    // 4. Reject invalid/arbitrary question inputs via Zod validation
    const badRes = await appMcpPost<ToolCallResult>(
      app,
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "SELECT * FROM users" },
      },
      aliceToken,
    );
    expect(badRes.body.error || badRes.body.result?.isError).toBeTruthy();

    // 5. compare_designs binds verified orgId on every staging and 3NF query
    for (const check of COMPARISON_CHECKS) {
      const before = recorded.length;
      const cmpRes = await appMcpPost<ToolCallResult>(
        app,
        "tools/call",
        { name: "compare_designs", arguments: { check } },
        aliceToken,
      );
      expect(cmpRes.status).toBe(200);
      expect(cmpRes.body.result?.isError).toBeFalsy();
      for (const q of recorded.slice(before)) {
        expect(q.params[0]).toBe(aliceRow!.orgId);
        expect(q.sql).toContain("org_id = $1");
      }
    }

    // 6. Removing Alice from D1 company immediately blocks /mcp calls (403)
    await env.AUTH_DB.prepare(
      `DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2`,
    )
      .bind(aliceRow!.orgId, aliceRow!.userId)
      .run();
    const removedRes = await appMcpPost(app, "tools/list", {}, aliceToken);
    expect(removedRes.status).toBe(403);
  });
});
