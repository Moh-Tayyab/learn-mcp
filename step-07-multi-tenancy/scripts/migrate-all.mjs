import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const migrationsDir = path.join(rootDir, "db", "migrations");

function loadDevVars() {
  const varsPath = path.join(rootDir, ".dev.vars");
  if (!fs.existsSync(varsPath)) return;
  const content = fs.readFileSync(varsPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

loadDevVars();

const targetArg = process.argv.find((arg) => arg.startsWith("--target="))?.split("=")[1] ?? "all";

const targets = [
  { name: "shared (neondb)", key: "shared", envVar: "DATABASE_URL" },
  { name: "enterprise (stockroom_enterprise)", key: "enterprise", envVar: "ENTERPRISE_DATABASE_URL" },
].filter((t) => targetArg === "all" || t.key === targetArg);

if (targets.length === 0) {
  console.error(`Unknown --target=${targetArg}. Expected all, shared, or enterprise.`);
  process.exit(1);
}

const files = fs
  .readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort();

async function migrateTarget(target) {
  const connectionString = process.env[target.envVar];
  if (!connectionString) {
    throw new Error(`Missing ${target.envVar} in environment or .dev.vars`);
  }

  const parsed = new URL(connectionString);
  console.log(`\n=== Migrating ${target.name} (${parsed.hostname}${parsed.pathname}) ===`);

  const client = new Client({ connectionString });
  await client.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const appliedRes = await client.query(`SELECT version, filename FROM public.schema_migrations`);
    const appliedVersions = new Set(appliedRes.rows.map((r) => r.version));
    const appliedFiles = new Set(appliedRes.rows.map((r) => r.filename));

    for (const file of files) {
      const version = file.split("_")[0];
      if (appliedVersions.has(version) || appliedFiles.has(file)) {
        console.log(`  [skip] ${file}`);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      console.log(`  [apply] ${file}`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          `INSERT INTO public.schema_migrations (version, filename) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING`,
          [version, file],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    const total = await client.query(
      `SELECT version FROM public.schema_migrations ORDER BY version ASC`,
    );
    console.log(
      `  Done (${total.rows.length} migrations recorded: ${total.rows.map((r) => r.version).join(", ")})`,
    );
  } finally {
    await client.end();
  }
}

async function main() {
  for (const target of targets) {
    await migrateTarget(target);
  }
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
