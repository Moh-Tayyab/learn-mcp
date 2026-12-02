import { Pool, neonConfig } from "@neondatabase/serverless";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const SOURCE_ORG_ID = "demo-stockroom";

function loadDevVarsIfNeeded() {
  if (process.env.DATABASE_URL) return;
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

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--org" && argv[i + 1]) {
      orgId = argv[++i];
    } else if (argv[i] === "--email" && argv[i + 1]) {
      email = argv[++i];
    } else if (argv[i] === "--local") {
      useLocalD1 = true;
    }
  }
  return { orgId, email, useLocalD1 };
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
      "learn-mcp-step-05-auth",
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

async function copyDatasetForOrg(client, targetOrgId) {
  await client.query("BEGIN");
  try {
    // Copy messy flat spreadsheet rows too so compare_designs runs per tenant cleanly
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_id, order_date, status,
         customer_id, customer_name, customer_email, customer_city,
         product_sku, product_name, category_code, category_name, category_tax_rate_text,
         quantity_text, unit_price_text, line_note
       )
       SELECT
         $1, order_id, order_date, status,
         customer_id, customer_name, customer_email, customer_city,
         product_sku, product_name, category_code, category_name, category_tax_rate_text,
         quantity_text, unit_price_text, line_note
       FROM staging.flat_sales s
       WHERE s.org_id = $2
         AND NOT EXISTS (
           SELECT 1 FROM staging.flat_sales existing WHERE existing.org_id = $1
         )`,
      [targetOrgId, SOURCE_ORG_ID],
    );

    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, tax_rate_pct)
       SELECT $1, category_id, name, tax_rate_pct
       FROM public.categories
       WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId, SOURCE_ORG_ID],
    );

    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM public.customers
       WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId, SOURCE_ORG_ID],
    );

    await client.query(
      `INSERT INTO public.products (org_id, product_id, sku, name, category_id, current_unit_price, is_active)
       SELECT $1, product_id, sku, name, category_id, current_unit_price, is_active
       FROM public.products
       WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId, SOURCE_ORG_ID],
    );

    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status
       FROM public.orders
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId, SOURCE_ORG_ID],
    );

    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, order_id, line_no, product_id, quantity, unit_price
       FROM public.order_items
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
      [targetOrgId, SOURCE_ORG_ID],
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

async function main() {
  loadDevVarsIfNeeded();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl || databaseUrl.includes("USER:PASSWORD@HOST")) {
    console.error(
      "Missing valid DATABASE_URL. Set it in .dev.vars or export DATABASE_URL=postgresql://...",
    );
    process.exit(1);
  }

  const { orgId, email, useLocalD1 } = parseArgs(process.argv.slice(2));
  let targets = [];
  if (orgId) {
    targets = [{ orgId, orgName: orgId, email: "(explicit --org)" }];
  } else {
    targets = lookupD1OrgIds({ email, useLocalD1 });
    if (targets.length === 0) {
      console.error(
        "No user organizations found in D1 learn-mcp-step-05-auth yet.\n" +
          "Sign in via Claude or ChatGPT once (or pass --org <orgId>) and re-run `npm run db:seed`.",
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
    for (const target of targets) {
      await copyDatasetForOrg(client, target.orgId);
      console.log(
        `Seeded Stockroom sales & staging dataset for org "${target.orgName}" (${target.orgId}) [user: ${target.email}]`,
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
