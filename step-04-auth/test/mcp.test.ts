/**
 * Step 04 integration tests — Better Auth OAuth 2.1 (DCR + CIMD discovery) + D1 + per-user/org KV isolation.
 *
 * Tests execute real HTTP OAuth + PKCE + consent + JWT verification flows inside Cloudflare `workerd`
 * with D1 migrations and isolated KV.
 */

import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

interface ToolCallResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  const verifier = base64Url(random);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

function extractSignedOAuthQuery(locationOrUrl: string): string {
  const url = new URL(locationOrUrl, "http://localhost");
  const params = url.searchParams;
  const allowed = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
  const out = new URLSearchParams();
  for (const [k, v] of params.entries()) {
    if (allowed.has(k)) out.append(k, v);
  }
  return out.toString();
}

function mergeCookies(existing: string, setCookieHeaders: string[]): string {
  const map = new Map<string, string>();
  if (existing) {
    for (const part of existing.split("; ")) {
      const idx = part.indexOf("=");
      if (idx > 0) map.set(part.slice(0, idx), part.slice(idx + 1));
    }
  }
  for (const header of setCookieHeaders) {
    const first = header.split(";")[0]?.trim();
    if (!first) continue;
    const idx = first.indexOf("=");
    if (idx > 0) map.set(first.slice(0, idx), first.slice(idx + 1));
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function getSetCookies(headers: Headers): string[] {
  const typed = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof typed.getSetCookie === "function") {
    return typed.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

async function registerDcrClient(redirectUri: string): Promise<{ client_id: string }> {
  const res = await SELF.fetch("http://localhost/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Step 04 Vitest Client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const bodyText = await res.text();
  expect(res.status, `DCR failed (${res.status}): ${bodyText}`).toBe(201);
  return JSON.parse(bodyText) as { client_id: string };
}

async function runOAuthPkceFlow(options: {
  clientId: string;
  redirectUri: string;
  email: string;
  password: string;
  name?: string;
  mode: "signup" | "signin";
}): Promise<{ accessToken: string }> {
  const { verifier, challenge } = await createPkcePair();
  const state = crypto.randomUUID();
  const authUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", options.clientId);
  authUrl.searchParams.set("redirect_uri", options.redirectUri);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", "openid profile email notes:read notes:write");
  authUrl.searchParams.set("resource", "http://localhost/mcp");
  authUrl.searchParams.set("state", state);

  // 1. /authorize redirects unauthenticated browser to /login?sig=...
  const authRes = await SELF.fetch(authUrl.toString(), { redirect: "manual" });
  expect(authRes.status).toBe(302);
  const loginLocation = authRes.headers.get("location") ?? "";
  expect(loginLocation).toContain("/login");

  const loginOAuthQuery = extractSignedOAuthQuery(loginLocation);
  expect(loginOAuthQuery).toContain("sig=");

  // 2. Sign up or sign in with oauth_query attached
  const authEndpoint =
    options.mode === "signup"
      ? "http://localhost/api/auth/sign-up/email"
      : "http://localhost/api/auth/sign-in/email";
  const signRes = await SELF.fetch(authEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: "http://localhost",
    },
    body: JSON.stringify({
      email: options.email,
      password: options.password,
      ...(options.mode === "signup"
        ? { name: options.name ?? "Test User" }
        : {}),
      oauth_query: loginOAuthQuery,
    }),
  });
  expect(signRes.status).toBe(200);
  let cookies = mergeCookies("", getSetCookies(signRes.headers));
  const signBody = (await signRes.json()) as { redirect?: boolean; url?: string };
  expect(signBody.redirect).toBe(true);
  expect(signBody.url).toContain("/consent");

  // 3. Render consent HTML page & accept
  const consentPageUrl = new URL(signBody.url!, "http://localhost").toString();
  const consentPageRes = await SELF.fetch(consentPageUrl, {
    headers: { Cookie: cookies },
  });
  expect(consentPageRes.status).toBe(200);
  expect(await consentPageRes.text()).toContain("Authorize Stockroom MCP");

  const consentOAuthQuery = extractSignedOAuthQuery(signBody.url!);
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
      oauth_query: consentOAuthQuery,
    }),
  });
  expect(consentRes.status).toBe(200);
  const consentBody = (await consentRes.json()) as { url?: string };
  expect(consentBody.url?.startsWith(options.redirectUri)).toBe(true);

  const callbackUrl = new URL(consentBody.url!);
  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  // 4. Exchange authorization code + PKCE verifier for access token
  const tokenRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      code_verifier: verifier,
      resource: "http://localhost/mcp",
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  expect(tokenJson.access_token).toBeTruthy();
  return { accessToken: tokenJson.access_token! };
}

async function mcpPost<T>(
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  if (
    (method === "tools/call" || method === "prompts/get") &&
    typeof params.name === "string"
  ) {
    headers["Mcp-Name"] = params.name;
  } else if (method === "resources/read" && typeof params.uri === "string") {
    headers["Mcp-Name"] = params.uri;
  }

  const response = await SELF.fetch("http://localhost/mcp", {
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

  const body = (await response.json()) as JsonRpcResponse<T>;
  return { status: response.status, headers: response.headers, body };
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCallResult> {
  const { status, body } = await mcpPost<ToolCallResult>(
    "tools/call",
    { name, arguments: args },
    token,
  );
  expect(status).toBe(200);
  expect(body.error).toBeUndefined();
  expect(body.result).toBeDefined();
  return body.result!;
}

describe("Step 04: Better Auth OAuth, D1 Organizations & Per-User/Org KV Isolation", () => {
  beforeAll(async () => {
    if (env.TEST_MIGRATIONS) {
      await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
    }
  });

  it("challenges unauthenticated /mcp calls with 401 + RFC 9728 discovery metadata (CIMD + DCR)", async () => {
    const unauth = await mcpPost("tools/list");
    expect(unauth.status).toBe(401);
    const wwwAuth = unauth.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain("oauth-protected-resource");

    const prmRes = await SELF.fetch("http://localhost/.well-known/oauth-protected-resource");
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(prm.resource).toBe("http://localhost/mcp");
    expect(prm.authorization_servers.length).toBeGreaterThan(0);

    const asmRes = await SELF.fetch("http://localhost/.well-known/oauth-authorization-server");
    expect(asmRes.status).toBe(200);
    const asm = (await asmRes.json()) as {
      client_id_metadata_document_supported?: boolean;
      registration_endpoint?: string;
      authorization_endpoint?: string;
      token_endpoint?: string;
    };
    expect(asm.client_id_metadata_document_supported).toBe(true);
    expect(asm.registration_endpoint).toContain("/oauth2/register");
    expect(asm.authorization_endpoint).toContain("/oauth2/authorize");
    expect(asm.token_endpoint).toContain("/oauth2/token");

    // Bad token is rejected cleanly with 401
    const badAuth = await mcpPost("tools/list", {}, "invalid.jwt.token");
    expect(badAuth.status).toBe(401);
  });

  it("enforces per-user note keys, cross-user/cross-org isolation, admin-only role checks, and live role/removal checks in D1", async () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const { client_id: clientId } = await registerDcrClient(redirectUri);

    // 1. Alice signs up & completes OAuth (personal company auto-created with role 'admin')
    const { accessToken: aliceToken } = await runOAuthPkceFlow({
      clientId,
      redirectUri,
      email: "alice@karachifoods.pk",
      password: "Password123!",
      name: "Alice Admin",
      mode: "signup",
    });

    // Alice creates a private note
    const created = await callTool(aliceToken, "create_note", {
      title: "Alice Private Call",
      body: "Confidential Q4 rebate negotiation with Karachi Foods.",
      category: "call",
    });
    expect(created.isError).toBeFalsy();
    const aliceNoteId = (created.structuredContent as { id: string }).id;

    // Look up Alice & her personal company in D1, verify KV key format org:<orgId>:user:<userId>:note:<noteId>
    const aliceRow = await env.AUTH_DB.prepare(
      `SELECT m."organizationId" AS orgId, u."id" AS userId, m."role" AS role ` +
        `FROM "user" u JOIN "member" m ON m."userId" = u."id" WHERE u."email" = ?1 LIMIT 1`,
    )
      .bind("alice@karachifoods.pk")
      .first<{ orgId: string; userId: string; role: string }>();
    expect(aliceRow?.role).toBe("admin");

    const kvKeys = await env.NOTES.list({
      prefix: `org:${aliceRow!.orgId}:user:${aliceRow!.userId}:note:`,
    });
    expect(kvKeys.keys.some((k) => k.name.endsWith(aliceNoteId))).toBe(true);

    // Alice (admin) can list company members
    const aliceMembers = await callTool(aliceToken, "list_company_members");
    expect(aliceMembers.isError).toBeFalsy();
    expect(
      (aliceMembers.structuredContent as { members: Array<{ email: string }> })
        .members[0]?.email,
    ).toBe("alice@karachifoods.pk");

    // 2. Create Bob and move him into Alice's company as a regular 'member'
    const bobSignUp = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "bob@karachifoods.pk",
        password: "Password123!",
        name: "Bob Member",
      }),
    });
    expect(bobSignUp.status).toBe(200);
    const bobUser = await env.AUTH_DB.prepare(
      `SELECT "id" FROM "user" WHERE "email" = ?1`,
    )
      .bind("bob@karachifoods.pk")
      .first<{ id: string }>();
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "organizationId" = ?1, "role" = 'member' WHERE "userId" = ?2`,
    )
      .bind(aliceRow!.orgId, bobUser!.id)
      .run();

    const { accessToken: bobToken } = await runOAuthPkceFlow({
      clientId,
      redirectUri,
      email: "bob@karachifoods.pk",
      password: "Password123!",
      mode: "signin",
    });

    // Bob (same company, different user) CANNOT list, read, resource-read, or delete Alice's note
    const bobList = await callTool(bobToken, "list_notes");
    expect(
      (bobList.structuredContent as { notes: unknown[] }).notes,
    ).toHaveLength(0);

    const bobGet = await callTool(bobToken, "get_note", { id: aliceNoteId });
    expect(bobGet.isError).toBe(true);

    const bobDelete = await callTool(bobToken, "delete_note", {
      id: aliceNoteId,
    });
    expect(bobDelete.isError).toBe(true);

    const bobResourceRead = await mcpPost(
      "resources/read",
      { uri: `note://${aliceNoteId}` },
      bobToken,
    );
    expect(bobResourceRead.body.error).toBeDefined();

    // Bob ('member') gets a clear 403-style error calling admin tool
    const bobAdminAttempt = await callTool(bobToken, "list_company_members");
    expect(bobAdminAttempt.isError).toBe(true);
    expect(bobAdminAttempt.content[0]?.text).toContain("403");

    // 3. Live D1 authority check: promote Bob -> admin, call succeeds with EXISTING token;
    //    demote Bob -> member, call immediately fails; remove Bob -> HTTP 403 immediately
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'admin' WHERE "organizationId" = ?1 AND "userId" = ?2`,
    )
      .bind(aliceRow!.orgId, bobUser!.id)
      .run();
    const bobPromoted = await callTool(bobToken, "list_company_members");
    expect(bobPromoted.isError).toBeFalsy();

    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ?1 AND "userId" = ?2`,
    )
      .bind(aliceRow!.orgId, bobUser!.id)
      .run();
    const bobDemoted = await callTool(bobToken, "list_company_members");
    expect(bobDemoted.isError).toBe(true);
    expect(bobDemoted.content[0]?.text).toContain("403");

    await env.AUTH_DB.prepare(
      `DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2`,
    )
      .bind(aliceRow!.orgId, bobUser!.id)
      .run();
    const bobRemoved = await mcpPost("tools/list", {}, bobToken);
    expect(bobRemoved.status).toBe(403);

    // 4. Separate company user (Carol) is completely isolated from Alice's company
    const { accessToken: carolToken } = await runOAuthPkceFlow({
      clientId,
      redirectUri,
      email: "carol@lahoremart.pk",
      password: "Password123!",
      name: "Carol Owner",
      mode: "signup",
    });
    const carolMembers = await callTool(carolToken, "list_company_members");
    expect(carolMembers.isError).toBeFalsy();
    const carolScoped = carolMembers.structuredContent as {
      organizationId: string;
      members: Array<{ email: string }>;
    };
    expect(carolScoped.organizationId).not.toBe(aliceRow!.orgId);
    expect(carolScoped.members.map((m) => m.email)).toEqual([
      "carol@lahoremart.pk",
    ]);
  });
});
