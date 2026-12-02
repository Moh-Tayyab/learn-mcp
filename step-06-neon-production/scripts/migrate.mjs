import { Pool, neonConfig } from "@neondatabase/serverless";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

function loadDevVars() {
  const devVarsPath = path.join(projectRoot, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return;

  for (const rawLine of fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

async function main() {
  loadDevVars();
  const useProd = process.argv.includes("--prod");
  const envKey = useProd ? "PROD_DATABASE_URL" : "DATABASE_URL";
  const databaseUrl = process.env[envKey];

  if (!databaseUrl || databaseUrl.includes("HOST")) {
    console.error(
      `Missing valid ${envKey}. Set it in .dev.vars or export ${envKey}=postgresql://...`,
    );
    process.exit(1);
  }

  if (typeof globalThis.WebSocket !== "undefined") {
    neonConfig.webSocketConstructor = globalThis.WebSocket;
  }

  const migrationsDir = path.join(projectRoot, "db", "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const targetHost = new URL(databaseUrl).host;
  console.log(
    `Applying migrations to ${useProd ? "PROD (step-06)" : "DEV (step-06-dev)"} -> ${targetHost}`,
  );

  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version    TEXT PRIMARY KEY,
        filename   TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const appliedRes = await client.query(
      `SELECT version FROM public.schema_migrations ORDER BY version ASC`,
    );
    const applied = new Set(appliedRes.rows.map((r) => String(r.version)));

    for (const filename of files) {
      const version = filename.split("_")[0] ?? filename;
      if (applied.has(version)) {
        console.log(`skip  ${filename} (already applied)`);
        continue;
      }

      const sqlText = fs.readFileSync(path.join(migrationsDir, filename), "utf8");
      console.log(`apply ${filename} ...`);
      await client.query("BEGIN");
      try {
        await client.query(sqlText);
        await client.query(
          `INSERT INTO public.schema_migrations (version, filename) VALUES ($1, $2)`,
          [version, filename],
        );
        await client.query("COMMIT");
        console.log(`done  ${filename}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    console.log("All Neon migrations are up to date.");
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
