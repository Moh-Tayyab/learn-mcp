import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadDevVars } from "./lib/env.mjs";

const { Client } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

loadDevVars(rootDir);

async function seedTenant(client, spec) {
  await client.query("BEGIN");
  try {
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [spec.orgId]);

    await client.query(
      `INSERT INTO public.tenants (org_id, tier, db_binding)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, db_binding = EXCLUDED.db_binding, updated_at = now()`,
      [spec.orgId, spec.tier, spec.dbBinding],
    );

    await client.query(
      `INSERT INTO public.company_settings (org_id, currency, timezone, default_page_size, low_stock_threshold)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id) DO NOTHING`,
      [
        spec.orgId,
        spec.settings.currency,
        spec.settings.timezone,
        spec.settings.defaultPageSize,
        spec.settings.lowStockThreshold,
      ],
    );

    if (spec.playbook) {
      await client.query(
        `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id) DO NOTHING`,
        [
          spec.orgId,
          spec.playbook.salesTargets,
          spec.playbook.productTerms,
          spec.playbook.signOffSteps,
        ],
      );
    }

    for (const c of spec.categories) {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, tax_rate_pct)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [spec.orgId, c.id, c.name, c.taxRate],
      );
    }

    for (const cu of spec.customers) {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [spec.orgId, cu.id, cu.name, cu.email, cu.city],
      );
    }

    for (const p of spec.products) {
      await client.query(
        `INSERT INTO public.products (org_id, product_id, sku, name, category_id, current_unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [spec.orgId, p.id, p.sku, p.name, p.categoryId, p.price],
      );
    }

    for (const o of spec.orders) {
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [spec.orgId, o.id, o.customerId, o.orderDate, o.status],
      );
      for (const line of o.lines) {
        await client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
          [spec.orgId, o.id, line.lineNo, line.productId, line.quantity, line.unitPrice],
        );
      }
    }

    await client.query("COMMIT");
    console.log(`  Seeded ${spec.orgId} (${spec.tier} -> ${spec.dbBinding})`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

async function main() {
  const sharedUrl = process.env.DATABASE_URL;
  const enterpriseUrl = process.env.ENTERPRISE_DATABASE_URL;
  if (!sharedUrl || !enterpriseUrl) {
    throw new Error("Both DATABASE_URL and ENTERPRISE_DATABASE_URL must be set.");
  }

  const orgArg = process.argv.find((a) => a.startsWith("--org="))?.split("=")[1]?.trim();
  const tierArg = process.argv.find((a) => a.startsWith("--tier="))?.split("=")[1]?.trim() ?? "shared";

  if (orgArg) {
    if (tierArg !== "shared" && tierArg !== "enterprise") {
      throw new Error(`Invalid --tier=${tierArg}. Expected shared or enterprise.`);
    }
    const targetUrl = tierArg === "enterprise" ? enterpriseUrl : sharedUrl;
    const dbBinding = tierArg === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
    const client = new Client({ connectionString: targetUrl });
    await client.connect();
    try {
      await seedTenant(client, {
        orgId: orgArg,
        tier: tierArg,
        dbBinding,
        settings:
          tierArg === "enterprise"
            ? { currency: "USD", timezone: "Asia/Dubai", defaultPageSize: 15, lowStockThreshold: 40 }
            : { currency: "PKR", timezone: "Asia/Karachi", defaultPageSize: 10, lowStockThreshold: 25 },
        categories: [
          { id: "CAT-OIL", name: "Oils & Ghee", taxRate: 17 },
          { id: "CAT-GRAIN", name: "Grains & Staples", taxRate: 5 },
        ],
        customers: [
          { id: "CUST-001", name: "Karachi Foods", email: "orders@karachifoods.pk", city: "Karachi" },
          { id: "CUST-002", name: "Lahore Mart", email: "purchasing@lahoremart.pk", city: "Lahore" },
        ],
        products: [
          { id: "OIL-5L", sku: "OIL-5L", name: "Cooking Oil 5L", categoryId: "CAT-OIL", price: 2550 },
          { id: "RICE-10K", sku: "RICE-10K", name: "Basmati Rice 10kg", categoryId: "CAT-GRAIN", price: 3300 },
        ],
        orders: [
          {
            id: "ORD-2001",
            customerId: "CUST-001",
            orderDate: "2026-11-28",
            status: "confirmed",
            lines: [
              { lineNo: 1, productId: "OIL-5L", quantity: 4, unitPrice: 2550 },
              { lineNo: 2, productId: "RICE-10K", quantity: 2, unitPrice: 3300 },
            ],
          },
          {
            id: "ORD-2002",
            customerId: "CUST-002",
            orderDate: "2026-11-29",
            status: "delivered",
            lines: [{ lineNo: 1, productId: "OIL-5L", quantity: 6, unitPrice: 2550 }],
          },
        ],
      });
    } finally {
      await client.end();
    }
    return;
  }

  const sharedClient = new Client({ connectionString: sharedUrl });
  await sharedClient.connect();
  try {
    console.log("Seeding shared database (neondb)...");
    await seedTenant(sharedClient, {
      orgId: "demo-stockroom",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
      settings: { currency: "PKR", timezone: "Asia/Karachi", defaultPageSize: 10, lowStockThreshold: 25 },
      playbook: {
        salesTargets:
          "Reach 750,000 PKR confirmed wholesale sales per month across Karachi and Islamabad retail accounts.",
        productTerms:
          "Quote standard retail cartons using SKU prefixes OIL-5L, RICE-10K, COLD-24L; 5-carton minimum dispatch.",
        signOffSteps:
          "Apply Net 15 terms for verified buyers; any introductory discount over 10% requires regional sales manager approval.",
      },
      categories: [],
      customers: [],
      products: [],
      orders: [],
    });
    await seedTenant(sharedClient, {
      orgId: "org-shared-bazaar",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
      settings: { currency: "PKR", timezone: "Asia/Karachi", defaultPageSize: 15, lowStockThreshold: 20 },
      playbook: {
        salesTargets:
          "Hit 600,000 PKR monthly wholesale volume in Lahore bazaar routes with <2% late-payment receivables.",
        productTerms:
          "Prioritize OIL-5L fast-moving grocery bundles; rush local dispatch closes at 14:00 PKT.",
        signOffSteps:
          "Confirm stock allocation with Lahore hub lead before granting above-policy multi-carton discounts.",
      },
      categories: [{ id: "CAT-OIL", name: "Oils & Ghee", taxRate: 17 }],
      customers: [{ id: "CUST-SH-01", name: "Lahore Bazaar", email: "buy@lahorebazaar.pk", city: "Lahore" }],
      products: [{ id: "OIL-5L", sku: "OIL-5L", name: "Cooking Oil 5L", categoryId: "CAT-OIL", price: 2550 }],
      orders: [
        {
          id: "ORD-SH-2001",
          customerId: "CUST-SH-01",
          orderDate: "2026-11-28",
          status: "confirmed",
          lines: [{ lineNo: 1, productId: "OIL-5L", quantity: 4, unitPrice: 2550 }],
        },
      ],
    });
  } finally {
    await sharedClient.end();
  }

  const entClient = new Client({ connectionString: enterpriseUrl });
  await entClient.connect();
  try {
    console.log("Seeding enterprise database (stockroom_enterprise)...");
    // Keep enterprise DB free of the legacy shared demo org added by staging SQL
    await entClient.query("BEGIN");
    await entClient.query(`SELECT set_config('app.tenant_id', 'demo-stockroom', true)`);
    await entClient.query(`DELETE FROM public.orders WHERE org_id = 'demo-stockroom'`);
    await entClient.query(`DELETE FROM public.products WHERE org_id = 'demo-stockroom'`);
    await entClient.query(`DELETE FROM public.customers WHERE org_id = 'demo-stockroom'`);
    await entClient.query(`DELETE FROM public.categories WHERE org_id = 'demo-stockroom'`);
    await entClient.query("COMMIT");

    await seedTenant(entClient, {
      orgId: "org-ent-crescent",
      tier: "enterprise",
      dbBinding: "HYPERDRIVE_ENTERPRISE",
      settings: { currency: "USD", timezone: "Asia/Dubai", defaultPageSize: 20, lowStockThreshold: 50 },
      playbook: {
        salesTargets:
          "Deliver $50,000 USD monthly hypermarket contract volume and 99% cold-chain SLA compliance across UAE hubs.",
        productTerms:
          "Quote palletized bulk drums and cryo-coolers (ENT-OIL-20L, ENT-COOL-50L) strictly on Net 30 USD export terms.",
        signOffSteps:
          "Written finance director sign-off is required prior to offering any discount above the 5% enterprise cap.",
      },
      categories: [
        { id: "CAT-BULK", name: "Bulk Grains", taxRate: 5 },
        { id: "CAT-PACK", name: "Cooking Oils", taxRate: 5 },
      ],
      customers: [
        { id: "CUST-ENT-01", name: "Gulf Hypermarket LLC", email: "procurement@gulfhyper.ae", city: "Dubai" },
        { id: "CUST-ENT-02", name: "Al-Noor Cash & Carry", email: "orders@alnoorcc.ae", city: "Sharjah" },
      ],
      products: [
        { id: "ENT-OIL-20L", sku: "ENT-OIL-20L", name: "Commercial Oil Drum 20L", categoryId: "CAT-PACK", price: 32 },
        { id: "ENT-RICE-25K", sku: "ENT-RICE-25K", name: "Export Basmati Sack 25kg", categoryId: "CAT-BULK", price: 44 },
      ],
      orders: [
        {
          id: "ORD-ENT-9001",
          customerId: "CUST-ENT-01",
          orderDate: "2026-11-30",
          status: "delivered",
          lines: [
            { lineNo: 1, productId: "ENT-OIL-20L", quantity: 10, unitPrice: 32 },
            { lineNo: 2, productId: "ENT-RICE-25K", quantity: 5, unitPrice: 44 },
          ],
        },
      ],
    });
  } finally {
    await entClient.end();
  }
}

main().catch((err) => {
  console.error("Seed failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
