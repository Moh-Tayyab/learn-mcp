import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  DEFAULT_SIMILARITY_THRESHOLD,
  EMBEDDING_MODEL,
  cosineSimilarity,
  embedDeterministicTestVector,
  formatVectorLiteral,
  splitDocumentIntoPassages,
  validateVector,
} from "../src/embeddings.ts";
import {
  buildEnterpriseTenantSpec,
  buildSharedTenantSpec,
  formatCatalogEmbeddingText,
} from "../src/seed-data.ts";
import { loadDevVars } from "./lib/env.mjs";

const { Client } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

loadDevVars(rootDir);

const modeFlag = process.argv.find((a) => a.startsWith("--mode="))?.split("=")[1];
const offlineFlag = process.argv.includes("--offline");
const evalMode =
  modeFlag ??
  (!offlineFlag && process.env.CLOUDFLARE_API_TOKEN && process.env.EMBED_MODE === "real"
    ? "real"
    : "test");
const threshold = Number(process.env.SIMILARITY_THRESHOLD || DEFAULT_SIMILARITY_THRESHOLD);

async function embedQuery(text) {
  if (evalMode === "test") {
    return embedDeterministicTestVector(text);
  }
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !apiToken) {
    throw new Error("EMBED_MODE=real requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.");
  }
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: [text] }),
    },
  );
  if (!res.ok) {
    throw new Error(`Workers AI error (${res.status}): ${await res.text()}`);
  }
  const json = await res.json();
  return validateVector(json?.result?.data?.[0], 0);
}

/**
 * Pure in-memory retrieval backend for CI / offline execution (needs zero `.dev.vars` or network).
 */
function createOfflineBackend(fixture) {
  const tenantSpecs = new Map();
  for (const item of [...fixture.policyQuestions, ...fixture.productCodeQuestions]) {
    if (tenantSpecs.has(item.orgId)) continue;
    const spec =
      item.tier === "enterprise"
        ? buildEnterpriseTenantSpec(item.orgId)
        : buildSharedTenantSpec(item.orgId);
    const passages = spec.documents.flatMap((doc) =>
      splitDocumentIntoPassages(doc.content).map((p) => ({
        documentId: doc.documentId,
        line: p.line,
        content: p.content,
        embedding: embedDeterministicTestVector(p.content),
      })),
    );
    const products = spec.products.map((p) => ({
      productId: p.id,
      sku: p.sku,
      embedding: embedDeterministicTestVector(formatCatalogEmbeddingText(p)),
    }));
    tenantSpecs.set(item.orgId, { passages, products });
  }

  return {
    backendLabel: "offline-in-memory",
    async getTopPolicyPassages(orgId, _tier, queryVec) {
      const store = tenantSpecs.get(orgId);
      if (!store) return [];
      return store.passages
        .map((p) => ({
          documentId: p.documentId,
          line: p.line,
          similarity: cosineSimilarity(p.embedding, queryVec),
        }))
        .sort((a, b) =>
          b.similarity !== a.similarity
            ? b.similarity - a.similarity
            : a.documentId !== b.documentId
              ? a.documentId.localeCompare(b.documentId)
              : a.line - b.line,
        )
        .slice(0, 3);
    },
    async getProductsRanked(orgId, _tier, queryVec, queryText) {
      const store = tenantSpecs.get(orgId);
      if (!store) return { semanticTop3: [], hybridTop3: [] };
      const normalizedQuery = queryText.trim().toLowerCase();
      const scored = store.products.map((p) => ({
        sku: p.sku,
        productId: p.productId,
        similarity: cosineSimilarity(p.embedding, queryVec),
        exactSkuRank: p.sku.toLowerCase() === normalizedQuery ? 0 : 1,
      }));
      const semanticTop3 = [...scored]
        .sort((a, b) => b.similarity - a.similarity || a.productId.localeCompare(b.productId))
        .slice(0, 3);
      const hybridTop3 = [...scored]
        .sort(
          (a, b) =>
            a.exactSkuRank - b.exactSkuRank ||
            b.similarity - a.similarity ||
            a.productId.localeCompare(b.productId),
        )
        .slice(0, 3);
      return { semanticTop3, hybridTop3 };
    },
    async close() {},
  };
}

/**
 * Neon pgvector backend. In `test` mode, temporarily updates test vectors inside a single
 * rolled-back transaction per database so live `@cf/baai/bge-m3` embeddings are untouched.
 */
async function createPostgresBackend(fixture, sharedUrl, entUrl) {
  async function openSession(connStr, orgIds) {
    const client = new Client({ connectionString: connStr });
    await client.connect();
    await client.query("BEGIN");

    if (evalMode === "test") {
      for (const orgId of orgIds) {
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);

        const passRows = await client.query(
          `SELECT document_id, line, content FROM public.policy_passages WHERE org_id = $1`,
          [orgId],
        );
        for (const row of passRows.rows) {
          const vec = formatVectorLiteral(embedDeterministicTestVector(row.content));
          await client.query(
            `UPDATE public.policy_passages SET embedding = $4::vector(1024)
             WHERE org_id = $1 AND document_id = $2 AND line = $3`,
            [orgId, row.document_id, row.line, vec],
          );
        }

        const prodRows = await client.query(
          `SELECT product_id, sku, name, description FROM public.products WHERE org_id = $1`,
          [orgId],
        );
        for (const row of prodRows.rows) {
          const vec = formatVectorLiteral(
            embedDeterministicTestVector(formatCatalogEmbeddingText(row)),
          );
          await client.query(
            `UPDATE public.products SET description_embedding = $3::vector(1024)
             WHERE org_id = $1 AND product_id = $2`,
            [orgId, row.product_id, vec],
          );
        }
      }
    }
    return client;
  }

  const sharedOrgs = [
    ...new Set(
      [...fixture.policyQuestions, ...fixture.productCodeQuestions]
        .filter((x) => x.tier !== "enterprise")
        .map((x) => x.orgId),
    ),
  ];
  const entOrgs = [
    ...new Set(
      [...fixture.policyQuestions, ...fixture.productCodeQuestions]
        .filter((x) => x.tier === "enterprise")
        .map((x) => x.orgId),
    ),
  ];

  const sharedClient = await openSession(sharedUrl, sharedOrgs);
  const entClient = await openSession(entUrl, entOrgs);

  return {
    backendLabel: evalMode === "test" ? "neon-rolled-back-tx" : "neon-live",
    async getTopPolicyPassages(orgId, tier, queryVec) {
      const tx = tier === "enterprise" ? entClient : sharedClient;
      await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      const vecLit = formatVectorLiteral(queryVec);
      const res = await tx.query(
        `SELECT document_id, line, 1 - (embedding <=> $2::vector(1024)) AS similarity
         FROM public.policy_passages
         WHERE org_id = $1
         ORDER BY embedding <=> $2::vector(1024) ASC, document_id ASC, line ASC
         LIMIT 3`,
        [orgId, vecLit],
      );
      return res.rows.map((r) => ({
        documentId: r.document_id,
        line: Number(r.line),
        similarity: Number(r.similarity),
      }));
    },
    async getProductsRanked(orgId, tier, queryVec, queryText) {
      const tx = tier === "enterprise" ? entClient : sharedClient;
      await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      const vecLit = formatVectorLiteral(queryVec);
      const semRes = await tx.query(
        `SELECT sku, 1 - (description_embedding <=> $2::vector(1024)) AS similarity
         FROM public.products
         WHERE org_id = $1 AND description_embedding IS NOT NULL
         ORDER BY description_embedding <=> $2::vector(1024) ASC, product_id ASC
         LIMIT 3`,
        [orgId, vecLit],
      );
      const hybRes = await tx.query(
        `SELECT sku
         FROM public.products
         WHERE org_id = $1
         ORDER BY
           CASE WHEN LOWER(sku) = LOWER(TRIM($3)) THEN 0 ELSE 1 END ASC,
           (CASE WHEN description_embedding IS NOT NULL THEN description_embedding <=> $2::vector(1024) ELSE 1.0 END) ASC,
           product_id ASC
         LIMIT 3`,
        [orgId, vecLit, queryText],
      );
      return {
        semanticTop3: semRes.rows.map((r) => ({
          sku: r.sku,
          similarity: Number(r.similarity),
        })),
        hybridTop3: hybRes.rows.map((r) => ({ sku: r.sku })),
      };
    },
    async close() {
      for (const client of [sharedClient, entClient]) {
        if (!client) continue;
        try {
          await client.query("ROLLBACK").catch(() => undefined);
        } finally {
          await client.end().catch(() => undefined);
        }
      }
    },
  };
}

async function main() {
  const fixture = JSON.parse(
    fs.readFileSync(path.join(rootDir, "evals", "retrieval.json"), "utf8"),
  );

  const sharedUrl = evalMode === "test" ? process.env.DATABASE_URL : process.env.APP_DATABASE_URL;
  const entUrl =
    evalMode === "test"
      ? process.env.ENTERPRISE_DATABASE_URL
      : process.env.ENTERPRISE_APP_DATABASE_URL;

  if (evalMode === "real" && (!sharedUrl || !entUrl)) {
    throw new Error("EMBED_MODE=real requires APP_DATABASE_URL and ENTERPRISE_APP_DATABASE_URL.");
  }

  const useOffline = offlineFlag || (evalMode === "test" && (!sharedUrl || !entUrl));
  const backend = useOffline
    ? createOfflineBackend(fixture)
    : await createPostgresBackend(fixture, sharedUrl, entUrl);

  try {
    let answerableTotal = 0;
    let foundInTop3 = 0;
    let abstainTotal = 0;
    let correctAbstentions = 0;

    console.log(
      `\nRunning retrieval eval (mode=${evalMode}, backend=${backend.backendLabel}, threshold=${threshold.toFixed(2)})...\n`,
    );

    for (const q of fixture.policyQuestions) {
      const queryVec = await embedQuery(q.query);
      const top3 = await backend.getTopPolicyPassages(q.orgId, q.tier, queryVec);
      const topSim = top3[0]?.similarity ?? 0;
      const accepted = top3.filter((r) => r.similarity >= threshold);

      if (q.expected === "abstain") {
        abstainTotal += 1;
        const ok = accepted.length === 0;
        if (ok) correctAbstentions += 1;
        console.log(
          `  [${ok ? "PASS" : "FAIL"}] ${q.id} (expect abstain, topSim=${topSim.toFixed(3)})`,
        );
      } else {
        answerableTotal += 1;
        const hit = accepted.some(
          (r) => r.documentId === q.expected.documentId && r.line === q.expected.line,
        );
        if (hit) foundInTop3 += 1;
        console.log(
          `  [${hit ? "PASS" : "FAIL"}] ${q.id} (expect ${q.expected.documentId}:${q.expected.line}, got top=${top3[0]?.documentId}:${top3[0]?.line} @ ${topSim.toFixed(3)})`,
        );
      }
    }

    let skuSemanticHits = 0;
    let skuHybridHits = 0;
    console.log(`\nProduct-code benchmark (semantic-only vs hybrid):`);
    for (const pq of fixture.productCodeQuestions) {
      const queryVec = await embedQuery(pq.query);
      const { semanticTop3, hybridTop3 } = await backend.getProductsRanked(
        pq.orgId,
        pq.tier,
        queryVec,
        pq.query,
      );

      const semAccepted = semanticTop3.some(
        (r) => r.sku === pq.expectedSku && r.similarity >= threshold,
      );
      const semTopSim = semanticTop3[0]?.similarity ?? 0;
      const hybHit = hybridTop3[0]?.sku === pq.expectedSku;

      if (semAccepted) skuSemanticHits += 1;
      if (hybHit) skuHybridHits += 1;
      console.log(
        `  ${pq.id} (${pq.query}): semantic>=${threshold}=${semAccepted} (sim=${semTopSim.toFixed(3)}), hybrid=${hybHit}`,
      );
    }

    console.log("\n=== Retrieval Evaluation Summary ===");
    console.log(`  Found in top 3:      ${foundInTop3}/${answerableTotal}`);
    console.log(`  Correct abstentions: ${correctAbstentions}/${abstainTotal}`);
    console.log(`  SKU recall semantic: ${skuSemanticHits}/${fixture.productCodeQuestions.length}`);
    console.log(`  SKU recall hybrid:   ${skuHybridHits}/${fixture.productCodeQuestions.length}`);

    assert.equal(foundInTop3, answerableTotal, "Retrieval quality regressed below 100% top-3 recall");
    assert.equal(correctAbstentions, abstainTotal, "Abstention gate leaked an off-topic question");
    assert.equal(skuHybridHits, fixture.productCodeQuestions.length, "Hybrid SKU search failed");
  } finally {
    await backend.close();
  }
}

main().catch((err) => {
  console.error("Eval failed:", err);
  process.exit(1);
});
