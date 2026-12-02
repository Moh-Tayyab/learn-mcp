import { Pool, neonConfig } from "@neondatabase/serverless";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const SOURCE_ORG_ID = "demo-stockroom";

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

function parseArgs(argv) {
  let orgId = null;
  let email = null;
  let useLocalD1 = false;
  let useProdDb = false;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--org" && argv[i + 1]) {
      orgId = argv[++i];
    } else if (argv[i] === "--email" && argv[i + 1]) {
      email = argv[++i];
    } else if (argv[i] === "--local") {
      useLocalD1 = true;
    } else if (argv[i] === "--prod") {
      useProdDb = true;
    }
  }
  return { orgId, email, useLocalD1, useProdDb };
}

function lookupD1OrgIds({ email, useLocalD1 }) {
  const whereClause = email
    ? `WHERE lower(u."email") = lower('${email.replaceAll("'", "''")}')`
    : "";
  const sql =
    `SELECT DISTINCT m."organizationId" AS orgId, o."name" AS orgName, u."email" AS email ` +
    `FROM "member" m ` +
    `JOIN "organization" o ON o."id" = m."organizationId" ` +
    `JOIN "user" u ON u."id" = m."userId" ` +
    `${whereClause} ORDER BY m."createdAt" ASC`;

  const modeFlag = useLocalD1 ? "--local" : "--remote";
  const raw = execFileSync(
    "npx",
    [
      "wrangler",
      "d1",
      "execute",
      "learn-mcp-step-06-auth",
      modeFlag,
      "--json",
      "--command",
      sql,
    ],
    { cwd: projectRoot, encoding: "utf8" },
  );

  const parsed = JSON.parse(raw);
  const results = parsed?.[0]?.results ?? [];
  return results.map((r) => ({
    orgId: String(r.orgId),
    orgName: String(r.orgName ?? ""),
    email: String(r.email ?? ""),
  }));
}

async function readDemoSnapshot(client) {
  // Under FORCE ROW LEVEL SECURITY, even neondb_owner must set app.tenant_id
  // to read demo-stockroom source rows cleanly.
  await client.query("BEGIN");
  try {
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [SOURCE_ORG_ID]);
    const categories = (
      await client.query(
        `SELECT category_id, name, tax_rate_pct FROM public.categories WHERE org_id = $1`,
        [SOURCE_ORG_ID],
      )
    ).rows;
    const customers = (
      await client.query(
        `SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1`,
        [SOURCE_ORG_ID],
      )
    ).rows;
    const products = (
      await client.query(
        `SELECT product_id, sku, name, category_id, current_unit_price, is_active FROM public.products WHERE org_id = $1`,
        [SOURCE_ORG_ID],
      )
    ).rows;
    const orders = (
      await client.query(
        `SELECT order_id, customer_id, order_date, status FROM public.orders WHERE org_id = $1`,
        [SOURCE_ORG_ID],
      )
    ).rows;
    const orderItems = (
      await client.query(
        `SELECT order_id, line_no, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $1`,
        [SOURCE_ORG_ID],
      )
    ).rows;
    await client.query("COMMIT");
    return { categories, customers, products, orders, orderItems };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

async function copyDatasetForOrg(client, snapshot, targetOrgId) {
  await client.query("BEGIN");
  try {
    // Switch transaction tenant context so RLS WITH CHECK passes for targetOrgId
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [targetOrgId]);

    for (const c of snapshot.categories) {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, tax_rate_pct)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [targetOrgId, c.category_id, c.name, c.tax_rate_pct],
      );
    }

    for (const cu of snapshot.customers) {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [targetOrgId, cu.customer_id, cu.name, cu.email, cu.city],
      );
    }

    for (const p of snapshot.products) {
      await client.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, current_unit_price, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [
          targetOrgId,
          p.product_id,
          p.sku,
          p.name,
          p.category_id,
          p.current_unit_price,
          p.is_active,
        ],
      );
    }

    for (const o of snapshot.orders) {
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [targetOrgId, o.order_id, o.customer_id, o.order_date, o.status],
      );
    }

    for (const oi of snapshot.orderItems) {
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
        [
          targetOrgId,
          oi.order_id,
          oi.line_no,
          oi.product_id,
          oi.quantity,
          oi.unit_price,
        ],
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

async function main() {
  loadDevVars();
  const { orgId, email, useLocalD1, useProdDb } = parseArgs(process.argv.slice(2));
  const envKey = useProdDb ? "PROD_DATABASE_URL" : "DATABASE_URL";
  const databaseUrl = process.env[envKey];

  if (!databaseUrl || databaseUrl.includes("HOST")) {
    console.error(
      `Missing valid ${envKey}. Set it in .dev.vars or export ${envKey}=postgresql://...`,
    );
    process.exit(1);
  }

  let targets = [];
  if (orgId) {
    targets = [{ orgId, orgName: orgId, email: "(explicit --org)" }];
  } else {
    targets = lookupD1OrgIds({ email, useLocalD1 });
    if (targets.length === 0) {
      console.error(
        "No user organizations found in D1 learn-mcp-step-06-auth yet.\n" +
          "Sign in via Claude or ChatGPT once (or pass --org <orgId>) and re-run `npm run db:seed` / `npm run db:seed:prod`.",
      );
      process.exit(1);
    }
  }

  if (typeof globalThis.WebSocket !== "undefined") {
    neonConfig.webSocketConstructor = globalThis.WebSocket;
  }

  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();

  try {
    const snapshot = await readDemoSnapshot(client);
    for (const target of targets) {
      await copyDatasetForOrg(client, snapshot, target.orgId);
      console.log(
        `Seeded Stockroom sales (${snapshot.orders.length} orders) in ${useProdDb ? "PROD" : "DEV"} for org "${target.orgName}" (${target.orgId}) [user: ${target.email}]`,
      );
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Seed failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
