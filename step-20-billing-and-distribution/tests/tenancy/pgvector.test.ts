import { maybeHandleLegacyBillingQuery } from "../helpers/billing-sql-stub.js";
import { applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import retrievalEval from "../../evals/retrieval.json" with { type: "json" };
import type { PgClientLike, QueryResultRow } from "../../src/db.js";
import {
  EmbeddingError,
  cosineSimilarity,
  embedDeterministicTestVector,
  embedTexts,
  splitDocumentIntoPassages,
} from "../../src/embeddings.js";
import { createWorker } from "../../src/index.js";
import {
  buildEnterpriseTenantSpec,
  buildSharedTenantSpec,
  formatCatalogEmbeddingText,
} from "../../src/seed-data.js";

interface PolicyDocRow {
  org_id: string;
  document_id: string;
  title: string;
  content: string;
  version: number;
}

interface PolicyPassageRow {
  org_id: string;
  document_id: string;
  line: number;
  content: string;
  embedding: number[];
}

interface CatalogProductRow {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
  category_id: string;
  category_name: string;
  current_unit_price: number;
  is_active: boolean;
  description: string;
  description_embedding: number[] | null;
}

interface VectorDb {
  name: string;
  documents: PolicyDocRow[];
  passages: PolicyPassageRow[];
  products: CatalogProductRow[];
}

function parseVectorLiteral(raw: unknown): number[] {
  const txt = String(raw).trim();
  const parsed = JSON.parse(txt) as number[];
  return parsed.map(Number);
}

function createVectorSimClient(db: VectorDb): PgClientLike {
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

      // Intentionally un-filtered query to test RLS catch under vector search
      if (/^SELECT .* FROM public\.policy_passages$/i.test(sql)) {
        const rows = rls(db.passages);
        return { rows: rows as unknown as R[], rowCount: rows.length };
      }

      // searchSalesPolicy
      if (sql.includes("FROM public.policy_passages WHERE org_id = $1 ORDER BY embedding <=>") &&
          !sql.includes("DELETE")) {
        const orgId = String(values[0] ?? "");
        const qVec = parseVectorLiteral(values[1]);
        const limit = Number(values[2] ?? 3);

        const scored = rls(db.passages)
          .filter((p) => p.org_id === orgId)
          .map((p) => ({
            document_id: p.document_id,
            line: p.line,
            content: p.content,
            similarity: cosineSimilarity(p.embedding, qVec),
          }))
          .sort((a, b) =>
            b.similarity !== a.similarity
              ? b.similarity - a.similarity
              : a.document_id !== b.document_id
                ? a.document_id.localeCompare(b.document_id)
                : a.line - b.line,
          )
          .slice(0, limit);

        return { rows: scored as unknown as R[], rowCount: scored.length };
      }

      // findProductsByMeaning
      if (sql.includes("FROM public.products p JOIN public.categories c")) {
        const orgId = String(values[0] ?? "");
        const qVec = parseVectorLiteral(values[1]);
        const queryText = String(values[2] ?? "").trim().toLowerCase();
        const limit = Number(values[3] ?? 5);

        const tokens = queryText.split(/\s+/).filter((t) => t.length >= 2);
        const matches = rls(db.products)
          .filter((p) => p.org_id === orgId && p.is_active)
          .map((p) => {
            const sim = p.description_embedding ? cosineSimilarity(p.description_embedding, qVec) : 0;
            const hay = `${p.sku} ${p.name} ${p.description}`.toLowerCase();
            const exactSku = p.sku.toLowerCase() === queryText;
            const ftsHit = exactSku || (tokens.length > 0 && tokens.every((t) => hay.includes(t)));
            return {
              product_id: p.product_id,
              sku: p.sku,
              name: p.name,
              category_name: p.category_name,
              description: p.description,
              current_unit_price: p.current_unit_price,
              similarity: sim,
              lexical_hit: ftsHit ? 1 : 0,
              _exactSku: exactSku ? 0 : 1,
            };
          })
          .sort((a, b) =>
            a._exactSku !== b._exactSku
              ? a._exactSku - b._exactSku
              : b.similarity - a.similarity,
          )
          .slice(0, limit);

        return { rows: matches as unknown as R[], rowCount: matches.length };
      }

      // replacePolicyDocument: upsert doc
      if (sql.startsWith("INSERT INTO public.policy_documents")) {
        const [orgId, docId, title, content] = values as [string, string, string, string];
        if (orgId !== activeTenantId) {
          throw Object.assign(new Error("new row violates row-level security policy"), { code: "42501" });
        }
        const existing = db.documents.find((d) => d.org_id === orgId && d.document_id === docId);
        if (existing) {
          existing.title = title;
          existing.content = content;
          existing.version += 1;
          return { rows: [{ version: existing.version } as unknown as R], rowCount: 1 };
        }
        db.documents.push({ org_id: orgId, document_id: docId, title, content, version: 1 });
        return { rows: [{ version: 1 } as unknown as R], rowCount: 1 };
      }

      // replacePolicyDocument: delete passages
      if (sql.startsWith("DELETE FROM public.policy_passages")) {
        const [orgId, docId] = values as [string, string];
        if (orgId !== activeTenantId) {
          throw Object.assign(new Error("violates RLS"), { code: "42501" });
        }
        db.passages = db.passages.filter(
          (p) => !(p.org_id === activeTenantId && p.org_id === orgId && p.document_id === docId),
        );
        return { rows: [], rowCount: 1 };
      }

      // replacePolicyDocument: batched UNNEST insert
      if (sql.startsWith("INSERT INTO public.policy_passages")) {
        const [orgId, docId, lines, contents, vecLits] = values as [
          string,
          string,
          number[],
          string[],
          string[],
        ];
        if (orgId !== activeTenantId) {
          throw Object.assign(new Error("new row violates row-level security policy"), { code: "42501" });
        }
        for (let i = 0; i < lines.length; i++) {
          db.passages.push({
            org_id: orgId,
            document_id: docId,
            line: Number(lines[i]),
            content: String(contents[i]),
            embedding: parseVectorLiteral(vecLits[i]),
          });
        }
        return { rows: [], rowCount: lines.length };
      }

      // getProductForEmbedding
      if (sql.startsWith("SELECT product_id, sku, name FROM public.products")) {
        const [orgId, productIdOrSku] = values as [string, string];
        const needle = productIdOrSku.toLowerCase();
        const prod = rls(db.products).find(
          (p) =>
            p.org_id === orgId &&
            (p.product_id === productIdOrSku || p.sku.toLowerCase() === needle),
        );
        if (!prod) return { rows: [], rowCount: 0 };
        return {
          rows: [
            { product_id: prod.product_id, sku: prod.sku, name: prod.name } as unknown as R,
          ],
          rowCount: 1,
        };
      }

      // updateProductDescription
      if (sql.startsWith("UPDATE public.products SET description = $3")) {
        const [orgId, productId, description, vecLit] = values as [string, string, string, string];
        const prod = rls(db.products).find((p) => p.org_id === orgId && p.product_id === productId);
        if (!prod) return { rows: [], rowCount: 0 };
        prod.description = description;
        prod.description_embedding = parseVectorLiteral(vecLit);
        return {
          rows: [
            {
              product_id: prod.product_id,
              sku: prod.sku,
              name: prod.name,
              description: prod.description,
            } as unknown as R,
          ],
          rowCount: 1,
        };
      }

      if (sql.includes("public.tool_audit_log")) {
        return { rows: [], rowCount: 0 };
      }

      const billingHandled = maybeHandleLegacyBillingQuery<R>(sql, activeTenantId);
      if (billingHandled) return billingHandled;

      throw new Error(`Unhandled SQL in vector test simulator: ${sql}`);
    },
  };
}

function toBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function signUpAndGetToken(
  worker: ExportedHandler<Env>,
  email: string,
  name: string,
): Promise<{ userId: string; orgId: string; accessToken: string }> {
  const ctx = createExecutionContext();
  const password = "Password123!";
  const signUpRes = await worker.fetch!(
    new Request("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, email, password }),
    }),
    env,
    ctx,
  );
  expect(signUpRes.status).toBe(200);
  const { user } = (await signUpRes.json()) as { user: { id: string } };
  const cookie = (signUpRes.headers.get("set-cookie") ?? "").split(";")[0]!;

  const memberRow = await env.AUTH_DB.prepare(
    `SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1`,
  )
    .bind(user.id)
    .first<{ organizationId: string }>();
  const orgId = memberRow!.organizationId;

  const regRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example/cb"],
        client_name: "PgvectorTestClient",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
    env,
    ctx,
  );
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };

  const verifier = `v-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challenge = toBase64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", "https://client.example/cb");
  authUrl.searchParams.set("scope", "openid profile email sales:read sales:write");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "http://localhost/mcp");
  authUrl.searchParams.set("state", "pv");

  const authRes = await worker.fetch!(
    new Request(authUrl.toString(), { headers: { cookie }, redirect: "manual" }),
    env,
    ctx,
  );
  const loc = new URL(authRes.headers.get("location")!, "http://localhost");
  const allowed = new Set(["sig", "ba_param", ...loc.searchParams.getAll("ba_param")]);
  const oauthQuery = new URLSearchParams();
  for (const [k, v] of loc.searchParams.entries()) if (allowed.has(k)) oauthQuery.append(k, v);

  const consentRes = await worker.fetch!(
    new Request("http://localhost/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie },
      body: JSON.stringify({ accept: true, oauth_query: oauthQuery.toString() }),
    }),
    env,
    ctx,
  );
  const consentBody = (await consentRes.json()) as { url: string };
  const code = new URL(consentBody.url).searchParams.get("code")!;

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
  return { userId: user.id, orgId, accessToken: access_token };
}

async function mcpCall(
  worker: ExportedHandler<Env>,
  accessToken: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ status: number; result: Record<string, unknown> }> {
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
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    env,
    ctx,
  );
  const text = await res.text();
  const payload = text.startsWith("event:")
    ? JSON.parse(text.split(/\r?\n/).find((l) => l.startsWith("data: "))!.slice(6))
    : JSON.parse(text);
  return { status: res.status, result: payload.result as Record<string, unknown> };
}

describe("Step 08 Semantic Search with pgvector", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS ?? []);
  });

  beforeEach(async () => {
    await env.AUTH_DB.exec(
      `DELETE FROM "oauthAccessToken"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthConsent"; DELETE FROM "oauthClient"; DELETE FROM "invitation"; DELETE FROM "member"; DELETE FROM "session"; DELETE FROM "account"; DELETE FROM "tenants"; DELETE FROM "organization"; DELETE FROM "user";`,
    );
  });

  it("splits documents into cited lines and rejects wrong embedding dimensions loudly", async () => {
    const passages = splitDocumentIntoPassages(
      "# Title Header\n\n1. First rule line.\n2. Second rule line.\n---\n",
    );
    expect(passages).toEqual([
      { line: 3, content: "1. First rule line." },
      { line: 4, content: "2. Second rule line." },
    ]);

    const testVecs = await embedTexts({ EMBED_MODE: "test" }, ["discount rule"]);
    expect(testVecs[0]).toHaveLength(1024);

    await expect(
      embedTexts({ EMBED_MODE: "real" }, ["missing AI binding"]),
    ).rejects.toThrow(EmbeddingError);

    const badAi = {
      async run() {
        return { data: [new Array(768).fill(0.1)] };
      },
    } as unknown as Ai;

    await expect(
      embedTexts({ EMBED_MODE: "real", AI: badAi }, ["bad dimension count"]),
    ).rejects.toThrow(/Expected 1024-dimensional vector/);
  });

  it("enforces tenant-scoped citations, abstention, cross-company policy differences, cold-chain products, and admin doc updates", async () => {
    const sharedDb: VectorDb = { name: "shared", documents: [], passages: [], products: [] };
    const enterpriseDb: VectorDb = { name: "enterprise", documents: [], passages: [], products: [] };

    const worker = createWorker({
      createClient: (connString) =>
        createVectorSimClient(
          connString.includes("stockroom_enterprise") ? enterpriseDb : sharedDb,
        ),
    });

    const alpha = await signUpAndGetToken(worker, "alpha-policy@example.invalid", "Alpha Admin");
    const beta = await signUpAndGetToken(worker, "beta-policy@example.invalid", "Beta Admin");

    // Promote Beta to enterprise tier
    await env.AUTH_DB.prepare(
      `UPDATE "tenants" SET "tier" = 'enterprise', "db_binding" = 'HYPERDRIVE_ENTERPRISE' WHERE "org_id" = ?1`,
    )
      .bind(beta.orgId)
      .run();

    // Seed company-specific products in each isolated DB
    sharedDb.products.push(
      {
        org_id: alpha.orgId,
        product_id: "COLD-24L",
        sku: "COLD-24L",
        name: "Insulated Cold-Chain Box 24L",
        category_id: "CAT-COLD",
        category_name: "Cold-Chain Storage",
        current_unit_price: 18500,
        is_active: true,
        description: "Insulated box for keeping vaccines and dairy chilled at 2-8C.",
        description_embedding: embedDeterministicTestVector(
          "COLD-24L Insulated Cold-Chain Box 24L keeping vaccines dairy chilled 2-8C cold storage",
        ),
      },
      {
        org_id: alpha.orgId,
        product_id: "OIL-5L",
        sku: "OIL-5L",
        name: "Cooking Oil 5L",
        category_id: "CAT-OIL",
        category_name: "Oils & Ghee",
        current_unit_price: 2550,
        is_active: true,
        description: "Refined cooking oil 5L canister for wholesale restaurants.",
        description_embedding: embedDeterministicTestVector(
          "OIL-5L Refined cooking oil 5L canister for wholesale restaurants",
        ),
      },
    );

    enterpriseDb.products.push({
      org_id: beta.orgId,
      product_id: "ENT-COOL-50L",
      sku: "ENT-COOL-50L",
      name: "Passive Cryo-Cooler 50L",
      category_id: "CAT-COLD",
      category_name: "Cold-Chain Storage",
      current_unit_price: 165,
      is_active: true,
      description: "Passive cryo cooler 50L keeping biologics and vaccines cold.",
      description_embedding: embedDeterministicTestVector(
        "ENT-COOL-50L Passive cryo cooler 50L keeping biologics vaccines cold",
      ),
    });

    // Admins add company-specific discount policies (Alpha 10% vs Beta strict 5%)
    const addAlphaDoc = await mcpCall(worker, alpha.accessToken, "add_policy_document", {
      documentId: "discount-policy.md",
      title: "Alpha Discount Policy",
      content: [
        "# Alpha Discount Policy",
        "1. New accounts qualify for a maximum introductory discount of 10% on their opening order.",
        "2. Any discount exceeding 10% for new customers requires regional sales manager approval.",
      ].join("\n"),
    });
    expect(addAlphaDoc.result.isError).not.toBe(true);

    const addBetaDoc = await mcpCall(worker, beta.accessToken, "add_policy_document", {
      documentId: "discount-policy.md",
      title: "Beta Enterprise Discount Policy",
      content: [
        "# Beta Enterprise Discount Policy",
        "1. New enterprise accounts are capped at a strict 5% introductory discount on initial contracts.",
      ].join("\n"),
    });
    expect(addBetaDoc.result.isError).not.toBe(true);

    // Also add an Alpha-only returns document to verify Beta never retrieves it
    await mcpCall(worker, alpha.accessToken, "add_policy_document", {
      documentId: "returns-policy.md",
      title: "Alpha Returns Policy",
      content: "# Alpha Returns\n1. Opened or unsealed packages are non-refundable unless damaged on delivery.",
    });

    // Same question returns each company's own discount rule with exact citation
    const alphaAns = await mcpCall(worker, alpha.accessToken, "search_sales_policy", {
      query: "Can I give a 15% discount to a new customer?",
    });
    const alphaStructured = alphaAns.result.structuredContent as {
      abstained: boolean;
      citations: Array<{ documentId: string; line: number; content: string }>;
    };
    expect(alphaStructured.abstained).toBe(false);
    expect(alphaStructured.citations[0]!.documentId).toBe("discount-policy.md");
    expect(alphaStructured.citations[0]!.content).toContain("10%");
    expect(alphaStructured.citations.every((c) => !c.content.includes("5%"))).toBe(true);

    const betaAns = await mcpCall(worker, beta.accessToken, "search_sales_policy", {
      query: "Can I give a 15% discount to a new customer?",
    });
    const betaStructured = betaAns.result.structuredContent as {
      abstained: boolean;
      citations: Array<{ documentId: string; line: number; content: string }>;
    };
    expect(betaStructured.abstained).toBe(false);
    expect(betaStructured.citations[0]!.content).toContain("5%");
    expect(betaStructured.citations.every((c) => !c.content.includes("10%"))).toBe(true);

    // Company B asking about Alpha-only returns rule MUST abstain (never leak Alpha's passage)
    const betaCrossLeak = await mcpCall(worker, beta.accessToken, "search_sales_policy", {
      query: "What is our returns rule for opened items?",
    });
    expect((betaCrossLeak.result.structuredContent as { abstained: boolean }).abstained).toBe(true);

    // Off-topic question cleanly abstains below threshold
    const offTopic = await mcpCall(worker, alpha.accessToken, "search_sales_policy", {
      query: "How many days of paid parental leave do staff receive?",
    });
    const offStructured = offTopic.result.structuredContent as {
      abstained: boolean;
      citations: unknown[];
      message: string;
    };
    expect(offStructured.abstained).toBe(true);
    expect(offStructured.citations).toEqual([]);
    expect(offStructured.message).toContain("do not cover this question");

    // find_products by meaning + hybrid SKU + strict isolation
    const coldSearch = await mcpCall(worker, alpha.accessToken, "find_products", {
      query: "something for keeping vaccines cold",
    });
    const coldProducts = (
      coldSearch.result.structuredContent as { products: Array<{ sku: string }> }
    ).products;
    expect(coldProducts[0]?.sku).toBe("COLD-24L");
    expect(coldProducts.some((p) => p.sku === "ENT-COOL-50L")).toBe(false);

    const skuSearch = await mcpCall(worker, alpha.accessToken, "find_products", {
      query: "OIL-5L",
    });
    expect(
      (skuSearch.result.structuredContent as { products: Array<{ sku: string }> }).products[0]?.sku,
    ).toBe("OIL-5L");

    // Replacing a policy document atomically increments version and drops stale rules
    const replaceDoc = await mcpCall(worker, alpha.accessToken, "add_policy_document", {
      documentId: "discount-policy.md",
      title: "Alpha Discount Policy v2",
      content: "# Alpha Discount Policy v2\n1. Promotional rebates are temporarily paused for new accounts.",
    });
    expect(
      (replaceDoc.result.structuredContent as { document: { version: number; passageCount: number } })
        .document,
    ).toEqual({
      documentId: "discount-policy.md",
      title: "Alpha Discount Policy v2",
      version: 2,
      passageCount: 1,
    });
    expect(
      sharedDb.passages.filter((p) => p.org_id === alpha.orgId && p.document_id === "discount-policy.md"),
    ).toHaveLength(1);

    // Non-admin member cannot add policy documents or edit product descriptions
    const memberSignup = await signUpAndGetToken(worker, "staff-reader@example.invalid", "Staff User");
    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`,
    )
      .bind(crypto.randomUUID(), alpha.orgId, memberSignup.userId, new Date().toISOString())
      .run();

    // Sign in & bind member token to Alpha org
    const ctx = createExecutionContext();
    const sRes = await worker.fetch!(
      new Request("http://localhost/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "staff-reader@example.invalid", password: "Password123!" }),
      }),
      env,
      ctx,
    );
    const sCookie = (sRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    await worker.fetch!(
      new Request("http://localhost/api/auth/organization/set-active", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie: sCookie },
        body: JSON.stringify({ organizationId: alpha.orgId }),
      }),
      env,
      ctx,
    );
    const reg2 = await worker.fetch!(
      new Request("http://localhost/api/auth/oauth2/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          redirect_uris: ["https://client.example/cb"],
          client_name: "StaffClient",
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      }),
      env,
      ctx,
    );
    const { client_id: cid2 } = (await reg2.json()) as { client_id: string };
    const v2 = `v-${crypto.randomUUID()}`;
    const c2 = toBase64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v2)));
    const au2 = new URL("http://localhost/api/auth/oauth2/authorize");
    au2.searchParams.set("response_type", "code");
    au2.searchParams.set("client_id", cid2);
    au2.searchParams.set("redirect_uri", "https://client.example/cb");
    au2.searchParams.set("scope", "openid profile email sales:read sales:write");
    au2.searchParams.set("code_challenge", c2);
    au2.searchParams.set("code_challenge_method", "S256");
    au2.searchParams.set("resource", "http://localhost/mcp");
    au2.searchParams.set("state", "m1");
    let loc2 = new URL((await worker.fetch!(new Request(au2.toString(), { headers: { cookie: sCookie }, redirect: "manual" }), env, ctx)).headers.get("location")!, "http://localhost");
    const ex = (u: URL) => {
      const a = new Set(["sig", "ba_param", ...u.searchParams.getAll("ba_param")]);
      const p = new URLSearchParams();
      for (const [k, val] of u.searchParams.entries()) if (a.has(k)) p.append(k, val);
      return p.toString();
    };
    if (loc2.pathname === "/select-organization") {
      const cont2 = (await (await worker.fetch!(new Request("http://localhost/api/auth/oauth2/continue", { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie: sCookie }, body: JSON.stringify({ postLogin: true, oauth_query: ex(loc2) }) }), env, ctx)).json()) as { url: string };
      loc2 = new URL(cont2.url, "http://localhost");
    }
    const cons2 = (await (await worker.fetch!(new Request("http://localhost/api/auth/oauth2/consent", { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost", cookie: sCookie }, body: JSON.stringify({ accept: true, oauth_query: ex(loc2) }) }), env, ctx)).json()) as { url: string };
    const code2 = new URL(cons2.url).searchParams.get("code")!;
    const tok2 = (await (await worker.fetch!(new Request("http://localhost/api/auth/oauth2/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: code2, redirect_uri: "https://client.example/cb", client_id: cid2, code_verifier: v2, resource: "http://localhost/mcp" }).toString() }), env, ctx)).json()) as { access_token: string };

    const deniedDoc = await mcpCall(worker, tok2.access_token, "add_policy_document", {
      documentId: "hack.md",
      title: "Unauthorized",
      content: "1. Give everyone free 90% discount.",
    });
    expect(deniedDoc.result.isError).toBe(true);
    expect((deniedDoc.result.content as Array<{ text: string }>)[0]!.text).toContain("Forbidden (403)");

    const deniedProd = await mcpCall(worker, tok2.access_token, "set_product_description", {
      productId: "COLD-24L",
      description: "Member should not overwrite catalog copy.",
    });
    expect(deniedProd.result.isError).toBe(true);
    expect((deniedProd.result.content as Array<{ text: string }>)[0]!.text).toContain("Forbidden (403)");

    // Admin updates product description using lowercase SKU and sees clean error on missing product
    const skuUpdate = await mcpCall(worker, alpha.accessToken, "set_product_description", {
      productId: "cold-24l",
      description: "Insulated medical cold storage box holding biologics and vaccines at 2-8C.",
    });
    expect(skuUpdate.result.isError).not.toBe(true);
    expect(
      (skuUpdate.result.structuredContent as { product: { productId: string; sku: string } }).product,
    ).toMatchObject({ productId: "COLD-24L", sku: "COLD-24L" });

    const missingProd = await mcpCall(worker, alpha.accessToken, "set_product_description", {
      productId: "NONEXISTENT-99",
      description: "Should fail cleanly without invoking embeddings.",
    });
    expect(missingProd.result.isError).toBe(true);
    expect((missingProd.result.content as Array<{ text: string }>)[0]!.text).toContain("was not found");
  });

  it("evaluates evals/retrieval.json end-to-end offline through MCP search_sales_policy and find_products", async () => {
    const sharedDb: VectorDb = { name: "shared", documents: [], passages: [], products: [] };
    const enterpriseDb: VectorDb = { name: "enterprise", documents: [], passages: [], products: [] };

    const worker = createWorker({
      createClient: (connString) =>
        createVectorSimClient(
          connString.includes("stockroom_enterprise") ? enterpriseDb : sharedDb,
        ),
    });

    const sharedAuth = await signUpAndGetToken(worker, "eval-shared@example.invalid", "Shared Eval Admin");
    const entAuth = await signUpAndGetToken(worker, "eval-ent@example.invalid", "Ent Eval Admin");

    await env.AUTH_DB.prepare(
      `UPDATE "tenants" SET "tier" = 'enterprise', "db_binding" = 'HYPERDRIVE_ENTERPRISE' WHERE "org_id" = ?1`,
    )
      .bind(entAuth.orgId)
      .run();

    const seedSpec = async (
      db: VectorDb,
      auth: { orgId: string; accessToken: string },
      spec: ReturnType<typeof buildSharedTenantSpec>,
    ) => {
      for (const p of spec.products) {
        db.products.push({
          org_id: auth.orgId,
          product_id: p.id,
          sku: p.sku,
          name: p.name,
          category_id: p.categoryId,
          category_name: spec.categories.find((c) => c.id === p.categoryId)?.name ?? "General",
          current_unit_price: p.price,
          is_active: true,
          description: p.description,
          description_embedding: embedDeterministicTestVector(formatCatalogEmbeddingText(p)),
        });
      }
      for (const doc of spec.documents) {
        const res = await mcpCall(worker, auth.accessToken, "add_policy_document", { ...doc });
        expect(res.result.isError).not.toBe(true);
      }
    };

    await seedSpec(sharedDb, sharedAuth, buildSharedTenantSpec(sharedAuth.orgId));
    await seedSpec(enterpriseDb, entAuth, buildEnterpriseTenantSpec(entAuth.orgId));

    let answerable = 0;
    let top3Hits = 0;
    let abstainCount = 0;
    let abstainedCorrect = 0;

    for (const q of retrievalEval.policyQuestions) {
      const token = q.tier === "enterprise" ? entAuth.accessToken : sharedAuth.accessToken;
      const call = await mcpCall(worker, token, "search_sales_policy", { query: q.query, limit: 3 });
      expect(call.result.isError).not.toBe(true);
      const data = call.result.structuredContent as {
        abstained: boolean;
        citations: Array<{ documentId: string; line: number; similarity: number }>;
      };

      if (q.expected === "abstain") {
        abstainCount += 1;
        if (data.abstained && data.citations.length === 0) abstainedCorrect += 1;
      } else {
        answerable += 1;
        const hit =
          !data.abstained &&
          data.citations.some(
            (c) =>
              typeof q.expected === "object" &&
              c.documentId === q.expected.documentId &&
              c.line === q.expected.line,
          );
        if (hit) top3Hits += 1;
      }
    }

    expect(answerable).toBe(10);
    expect(top3Hits).toBe(10);
    expect(abstainCount).toBe(2);
    expect(abstainedCorrect).toBe(2);

    for (const pq of retrievalEval.productCodeQuestions) {
      const token = pq.tier === "enterprise" ? entAuth.accessToken : sharedAuth.accessToken;
      const call = await mcpCall(worker, token, "find_products", { query: pq.query, limit: 3 });
      expect(call.result.isError).not.toBe(true);
      const data = call.result.structuredContent as {
        abstained: boolean;
        products: Array<{ sku: string }>;
      };
      expect(data.abstained).toBe(false);
      expect(data.products[0]?.sku).toBe(pq.expectedSku);
    }
  });
});
