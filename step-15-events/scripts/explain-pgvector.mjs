import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { embedDeterministicTestVector, formatVectorLiteral } from "../src/embeddings.ts";
import { loadDevVars } from "./lib/env.mjs";

const { Client } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

loadDevVars(rootDir);

async function main() {
  const appUrl = process.env.APP_DATABASE_URL;
  if (!appUrl) throw new Error("APP_DATABASE_URL missing.");

  const client = new Client({ connectionString: appUrl });
  await client.connect();
  const sampleVec = formatVectorLiteral(embedDeterministicTestVector("15% discount new customer"));

  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);

    const defaultPlan = await client.query(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT document_id, line, 1 - (embedding <=> $2::vector(1024)) AS similarity
       FROM public.policy_passages
       WHERE org_id = $1
       ORDER BY embedding <=> $2::vector(1024) ASC
       LIMIT 3`,
      ["org-shared-bazaar", sampleVec],
    );

    await client.query(`SET LOCAL enable_seqscan = off`);
    const indexPlan = await client.query(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT document_id, line, 1 - (embedding <=> $2::vector(1024)) AS similarity
       FROM public.policy_passages
       WHERE org_id = $1
       ORDER BY embedding <=> $2::vector(1024) ASC
       LIMIT 3`,
      ["org-shared-bazaar", sampleVec],
    );

    const stats = await client.query(
      `SELECT COUNT(*) AS row_count,
              pg_size_pretty(pg_relation_size('public.policy_passages')) AS heap_size,
              pg_size_pretty(pg_total_relation_size('public.policy_passages')) AS total_size_with_indexes
       FROM public.policy_passages`,
    );

    await client.query("COMMIT");

    console.log("=== Default Planner EXPLAIN (small table) ===");
    for (const r of defaultPlan.rows) console.log(" ", r["QUERY PLAN"]);

    console.log("\n=== Forced Index EXPLAIN (enable_seqscan = off, proves HNSW validity) ===");
    for (const r of indexPlan.rows) console.log(" ", r["QUERY PLAN"]);

    console.log("\n=== Table Storage & Cost Metrics ===");
    console.log(" ", stats.rows[0]);
    console.log("  Per 1,000 passages raw vector payload (1,024 x 4B): ~4.1 MB (+ ~2-3 MB HNSW + heap/TOAST = ~7 MB total).");
    console.log("  Workers AI @cf/baai/bge-m3 (~0.012 USD / 1M tokens, 10,000 free neurons/day): 1,000 short passages (~30 tokens each = 30K tokens) cost < USD 0.001 / within free daily tier.");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("EXPLAIN failed:", err);
  process.exit(1);
});
