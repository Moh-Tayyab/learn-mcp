import { Pool, neonConfig } from "@neondatabase/serverless";
import assert from "node:assert/strict";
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

const BUSINESS_TABLES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
];

const ORG_A = "demo-stockroom";
const ORG_B = "rls-matrix-tenant-b";

async function main() {
  loadDevVars();
  const ownerUrl = process.env.DATABASE_URL;
  const appUrl = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE;
  if (!ownerUrl || !appUrl || ownerUrl.includes("HOST") || appUrl.includes("HOST")) {
    console.error("Missing dev owner DATABASE_URL or app HYPERDRIVE local connection string in .dev.vars.");
    process.exit(1);
  }

  if (typeof globalThis.WebSocket !== "undefined") {
    neonConfig.webSocketConstructor = globalThis.WebSocket;
  }

  const ownerPool = new Pool({ connectionString: ownerUrl });
  const appPool = new Pool({ connectionString: appUrl });
  const owner = await ownerPool.connect();
  const app = await appPool.connect();

  try {
    console.log("1. Checking role privileges, TRUNCATE lockouts, and Forced RLS metadata...");
    const roleRow = (
      await owner.query(
        `SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = 'stockroom_app'`,
      )
    ).rows[0];
    assert.ok(roleRow, "stockroom_app role must exist");
    assert.equal(roleRow.rolsuper, false, "stockroom_app must not be superuser");
    assert.equal(roleRow.rolbypassrls, false, "stockroom_app must not have BYPASSRLS");
    assert.equal(roleRow.rolcreatedb, false, "stockroom_app must not have CREATEDB");
    assert.equal(roleRow.rolcreaterole, false, "stockroom_app must not have CREATEROLE");

    for (const table of [...BUSINESS_TABLES, "staging.flat_sales"]) {
      const qual = table.includes(".") ? table : `public.${table}`;
      const [schema, rel] = qual.split(".");
      const rlsRow = (
        await owner.query(
          `SELECT c.relrowsecurity, c.relforcerowsecurity
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = $2`,
          [schema, rel],
        )
      ).rows[0];
      assert.equal(rlsRow?.relrowsecurity, true, `${qual} must enable RLS`);
      assert.equal(rlsRow?.relforcerowsecurity, true, `${qual} must FORCE RLS`);

      const privs = (
        await owner.query(
          `SELECT
             has_table_privilege('stockroom_app', $1, 'TRUNCATE') AS app_trunc,
             has_table_privilege('neondb_owner', $1, 'TRUNCATE') AS owner_trunc`,
          [qual],
        )
      ).rows[0];
      assert.equal(privs.app_trunc, false, `stockroom_app must NOT hold TRUNCATE on ${qual}`);
      assert.equal(privs.owner_trunc, false, `neondb_owner must NOT hold TRUNCATE on ${qual}`);
    }

    const hiddenPriv = (
      await owner.query(
        `SELECT
           has_schema_privilege('stockroom_app', 'staging', 'USAGE') AS staging_usage,
           has_table_privilege('stockroom_app', 'public.schema_migrations', 'SELECT') AS migrations_read`,
      )
    ).rows[0];
    assert.equal(hiddenPriv.staging_usage, false, "stockroom_app cannot access staging schema");
    assert.equal(hiddenPriv.migrations_read, false, "stockroom_app cannot read schema_migrations");
    console.log("   PASS: Role hardening, Forced RLS, and Lesson 19.10 gap closures verified.");

    console.log("2. Provisioning temporary Tenant B fixture cleanly under FORCE RLS...");
    await owner.query("BEGIN");
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [ORG_B]);
    await owner.query(
      `INSERT INTO public.categories (org_id, category_id, name, tax_rate_pct)
       VALUES ($1, 'CAT-B', 'Tenant B Category', 10.00)
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [ORG_B],
    );
    await owner.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       VALUES ($1, 'CUST-B1', 'Tenant B Retail', 'buyer@tenantb.example', 'Peshawar')
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [ORG_B],
    );
    await owner.query(
      `INSERT INTO public.products (org_id, product_id, sku, name, category_id, current_unit_price)
       VALUES ($1, 'PROD-B1', 'PROD-B1', 'Tenant B Product', 'CAT-B', 999.00)
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [ORG_B],
    );
    await owner.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       VALUES ($1, 'ORD-B1', 'CUST-B1', '2026-11-20', 'confirmed')
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [ORG_B],
    );
    await owner.query(
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, 'ORD-B1', 1, 'PROD-B1', 2, 999.00)
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
      [ORG_B],
    );
    await owner.query("COMMIT");

    console.log("3. Running Data Matrix as stockroom_app acting as Tenant B across all 5 tables...");
    await app.query("BEGIN");
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [ORG_B]);

    for (const table of BUSINESS_TABLES) {
      const rows = (await app.query(`SELECT DISTINCT org_id FROM public.${table}`)).rows;
      assert.deepEqual(
        rows.map((r) => r.org_id),
        [ORG_B],
        `Tenant B SELECT on ${table} without WHERE clause must still see ONLY Tenant B`,
      );
    }

    // Attempt cross-tenant INSERT into orders and order_items as Tenant B with org_id = ORG_A
    await assert.rejects(
      async () => {
        await app.query("SAVEPOINT sp_ins_order");
        try {
          await app.query(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, 'ORD-CROSS', 'CUST-001', '2026-11-27', 'confirmed')`,
            [ORG_A],
          );
        } catch (err) {
          await app.query("ROLLBACK TO SAVEPOINT sp_ins_order");
          throw err;
        }
      },
      (err) => err && err.code === "42501",
      "Cross-tenant INSERT into public.orders must fail with RLS 42501",
    );

    await assert.rejects(
      async () => {
        await app.query("SAVEPOINT sp_ins_item");
        try {
          await app.query(
            `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
             VALUES ($1, 'ORD-1001', 99, 'OIL-5L', 1, 1.00)`,
            [ORG_A],
          );
        } catch (err) {
          await app.query("ROLLBACK TO SAVEPOINT sp_ins_item");
          throw err;
        }
      },
      (err) => err && err.code === "42501",
      "Cross-tenant INSERT into public.order_items must fail with RLS 42501",
    );

    // Attempt cross-tenant UPDATE as Tenant B targeting ORG_A's order
    const upd = await app.query(
      `UPDATE public.orders SET status = 'cancelled' WHERE org_id = $1`,
      [ORG_A],
    );
    assert.equal(upd.rowCount, 0, "Tenant B cannot UPDATE any Tenant A rows");

    // Attempt cross-tenant staging read as stockroom_app
    await assert.rejects(
      async () => {
        await app.query("SAVEPOINT sp_staging");
        try {
          await app.query(`SELECT count(*) FROM staging.flat_sales`);
        } catch (err) {
          await app.query("ROLLBACK TO SAVEPOINT sp_staging");
          throw err;
        }
      },
      (err) => err && err.code === "42501",
      "stockroom_app must be denied access to staging.flat_sales",
    );

    await app.query("COMMIT");
    console.log("   PASS: Tenant B matrix passed across all 5 business tables and writes.");

    console.log("4. Verifying fail-closed behavior on stockroom_app when app.tenant_id is unset/empty...");
    const ownerFlags = (
      await owner.query(
        `SELECT rolbypassrls FROM pg_roles WHERE rolname = 'neondb_owner'`,
      )
    ).rows[0];
    console.log(
      `   (Confirmed neondb_owner.rolbypassrls=${String(ownerFlags?.rolbypassrls)} — which is why runtime Hyperdrive connects strictly as stockroom_app)`,
    );
    for (const emptyTenant of [null, ""]) {
      await app.query("BEGIN");
      if (emptyTenant !== null) {
        await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [emptyTenant]);
      }
      for (const table of BUSINESS_TABLES) {
        const res = await app.query(`SELECT count(*)::int AS cnt FROM public.${table}`);
        assert.equal(res.rows[0].cnt, 0, `${table} must return 0 rows when app.tenant_id=${String(emptyTenant)}`);
      }
      await app.query("COMMIT");
    }
    console.log("   PASS: Unset and empty app.tenant_id fail closed cleanly on stockroom_app.");

    console.log("5. Verifying Data Matrix catches all 3 planted bugs (Lesson 19.12) cleanly...");
    // Planted Bug 1: Tool query with NO WHERE org_id clause run inside forTenant(ORG_B)
    await app.query("BEGIN");
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [ORG_B]);
    const bug1Rows = (await app.query(`SELECT org_id, order_id FROM public.orders`)).rows;
    assert.ok(
      bug1Rows.length >= 1 && bug1Rows.every((r) => r.org_id === ORG_B),
      "Planted Bug 1 (missing WHERE clause): RLS kept Tenant B isolated to its own rows only",
    );
    await app.query("COMMIT");
    console.log("   - Planted Bug 1 caught/contained: missing WHERE inside forTenant still yields 0 Tenant A rows.");

    // Planted Bug 2: Temporarily replace policy with read-only USING guard + permissive INSERT WITH CHECK (true)
    // (simulates forgetting WITH CHECK tenant enforcement on writes while SELECT still looks isolated).
    try {
      await owner.query(`DROP POLICY tenant_isolation ON public.orders`);
      await owner.query(`
        CREATE POLICY tenant_select_only ON public.orders
          FOR SELECT
          USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
      `);
      await owner.query(`
        CREATE POLICY tenant_insert_no_check ON public.orders
          FOR INSERT
          WITH CHECK (true)
      `);

      await app.query("BEGIN");
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [ORG_B]);
      const bug2Insert = await app.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ($1, 'ORD-BUG2-LEAK', 'CUST-001', '2026-11-27', 'confirmed')`,
        [ORG_A],
      );
      assert.equal(
        bug2Insert.rowCount,
        1,
        "Expected missing WITH CHECK tenant guard to allow cross-tenant INSERT before detection",
      );
      await app.query("ROLLBACK");
    } finally {
      await owner.query(`DROP POLICY IF EXISTS tenant_select_only ON public.orders`);
      await owner.query(`DROP POLICY IF EXISTS tenant_insert_no_check ON public.orders`);
      await owner.query(`DROP POLICY IF EXISTS tenant_isolation ON public.orders`);
      await owner.query(`
        CREATE POLICY tenant_isolation ON public.orders
          FOR ALL
          USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
          WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
      `);
    }

    // Confirm restored WITH CHECK blocks cross-tenant INSERT again
    await app.query("BEGIN");
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [ORG_B]);
    await assert.rejects(
      async () => {
        await app.query("SAVEPOINT sp_bug2_fixed");
        try {
          await app.query(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, 'ORD-BUG2-LEAK', 'CUST-001', '2026-11-27', 'confirmed')`,
            [ORG_A],
          );
        } catch (err) {
          await app.query("ROLLBACK TO SAVEPOINT sp_bug2_fixed");
          throw err;
        }
      },
      (err) => err && err.code === "42501",
    );
    await app.query("COMMIT");
    console.log(
      "   - Planted Bug 2 caught & fixed: missing WITH CHECK allowed ORG_B -> ORG_A insert; restored policy raises 42501.",
    );

    // Planted Bug 3: Query outside forTenant (no set_config) returns 0 rows and fails matrix tenant-context check
    await app.query("BEGIN");
    const setting = (
      await app.query(`SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tid`)
    ).rows[0].tid;
    const bug3Rows = (await app.query(`SELECT order_id FROM public.orders`)).rows;
    assert.equal(setting, null, "Outside forTenant, app.tenant_id must be NULL");
    assert.equal(bug3Rows.length, 0, "Planted Bug 3 (query outside forTenant) must return 0 rows");
    await app.query("COMMIT");
    console.log("   - Planted Bug 3 caught: query outside forTenant sees app.tenant_id=NULL and 0 rows.");
  } finally {
    // Clean up temporary Tenant B fixture cleanly
    await owner.query("BEGIN").catch(() => {});
    await owner.query(`SELECT set_config('app.tenant_id', $1, true)`, [ORG_B]).catch(() => {});
    await owner.query(`DELETE FROM public.order_items WHERE org_id = $1`, [ORG_B]).catch(() => {});
    await owner.query(`DELETE FROM public.orders WHERE org_id = $1`, [ORG_B]).catch(() => {});
    await owner.query(`DELETE FROM public.products WHERE org_id = $1`, [ORG_B]).catch(() => {});
    await owner.query(`DELETE FROM public.customers WHERE org_id = $1`, [ORG_B]).catch(() => {});
    await owner.query(`DELETE FROM public.categories WHERE org_id = $1`, [ORG_B]).catch(() => {});
    await owner.query("COMMIT").catch(() => {});

    owner.release();
    app.release();
    await ownerPool.end();
    await appPool.end();
  }

  console.log("ALL RLS DATA MATRIX AND PLANTED BUG CHECKS PASSED.");
}

main().catch((err) => {
  console.error("RLS matrix failed:", err);
  process.exit(1);
});
