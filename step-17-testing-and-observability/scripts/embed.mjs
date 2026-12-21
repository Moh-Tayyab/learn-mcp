import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  EMBEDDING_MODEL,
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
const embedMode =
  modeFlag ??
  (process.env.CLOUDFLARE_API_TOKEN && process.env.EMBED_MODE === "real" ? "real" : "test");
const orgArg = process.argv.find((a) => a.startsWith("--org="))?.split("=")[1]?.trim();
const tierArg = process.argv.find((a) => a.startsWith("--tier="))?.split("=")[1]?.trim() ?? "shared";

async function embedBatch(texts) {
  if (texts.length === 0) return [];
  if (embedMode === "test") {
    return texts.map((t) => embedDeterministicTestVector(t));
  }
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !apiToken) {
    throw new Error(
      "EMBED_MODE=real requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (or run with --mode=test).",
    );
  }
  const out = [];
  for (let i = 0; i < texts.length; i += 50) {
    const chunk = texts.slice(i, i + 50);
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: chunk }),
      },
    );
    if (!res.ok) {
      throw new Error(`Workers AI REST error (${res.status}): ${await res.text()}`);
    }
    const payload = await res.json();
    const vectors = payload?.result?.data;
    if (!Array.isArray(vectors) || vectors.length !== chunk.length) {
      throw new Error("Unexpected Workers AI REST response shape.");
    }
    for (let j = 0; j < vectors.length; j++) {
      out.push(validateVector(vectors[j], i + j));
    }
  }
  return out;
}

async function applySpec(connectionString, spec) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [spec.orgId]);

    for (const cat of spec.categories) {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, tax_rate_pct)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [spec.orgId, cat.id, cat.name, cat.taxRate],
      );
    }

    const productTexts = spec.products.map((p) => formatCatalogEmbeddingText(p));
    const productVectors = await embedBatch(productTexts);

    for (let i = 0; i < spec.products.length; i++) {
      const p = spec.products[i];
      const vecLit = formatVectorLiteral(productVectors[i]);
      await client.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, current_unit_price, description, description_embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector(1024))
         ON CONFLICT (org_id, product_id) DO UPDATE SET
           description = EXCLUDED.description,
           description_embedding = EXCLUDED.description_embedding`,
        [spec.orgId, p.id, p.sku, p.name, p.categoryId, p.price, p.description, vecLit],
      );
    }

    let passageTotal = 0;
    for (const doc of spec.documents) {
      await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, content, version, updated_at)
         VALUES ($1, $2, $3, $4, 1, now())
         ON CONFLICT (org_id, document_id) DO UPDATE SET
           title = EXCLUDED.title,
           content = EXCLUDED.content,
           updated_at = now()`,
        [spec.orgId, doc.documentId, doc.title, doc.content],
      );

      await client.query(
        `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
        [spec.orgId, doc.documentId],
      );

      const passages = splitDocumentIntoPassages(doc.content);
      const vectors = await embedBatch(passages.map((p) => p.content));
      if (passages.length > 0) {
        const params = [spec.orgId, doc.documentId];
        const valueClauses = [];
        for (let i = 0; i < passages.length; i++) {
          const offset = params.length;
          params.push(passages[i].line, passages[i].content, formatVectorLiteral(vectors[i]));
          valueClauses.push(
            `($1, $2, $${offset + 1}::integer, $${offset + 2}::text, $${offset + 3}::vector(1024))`,
          );
        }
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ${valueClauses.join(", ")}`,
          params,
        );
        passageTotal += passages.length;
      }
    }

    await client.query("COMMIT");
    console.log(
      `Embedded ${spec.orgId} (${spec.tier}, mode=${embedMode}): ${spec.products.length} products, ${passageTotal} policy passages`,
    );
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}

async function main() {
  const sharedUrl = process.env.DATABASE_URL;
  const enterpriseUrl = process.env.ENTERPRISE_DATABASE_URL;
  if (!sharedUrl || !enterpriseUrl) {
    throw new Error("Both DATABASE_URL and ENTERPRISE_DATABASE_URL are required.");
  }

  if (orgArg) {
    const spec =
      tierArg === "enterprise"
        ? buildEnterpriseTenantSpec(orgArg)
        : buildSharedTenantSpec(orgArg);
    const url = tierArg === "enterprise" ? enterpriseUrl : sharedUrl;
    await applySpec(url, spec);
    return;
  }

  await applySpec(sharedUrl, buildSharedTenantSpec("org-shared-bazaar"));
  await applySpec(sharedUrl, buildSharedTenantSpec("demo-stockroom"));
  await applySpec(enterpriseUrl, buildEnterpriseTenantSpec("org-ent-crescent"));
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error("Embed script failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
