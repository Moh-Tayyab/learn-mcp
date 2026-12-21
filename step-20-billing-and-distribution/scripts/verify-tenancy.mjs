import assert from "node:assert/strict";
import dns from "node:dns";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadDevVars } from "./lib/env.mjs";

dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily?.(false);

const { Client } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

loadDevVars(rootDir);

async function verifyDatabase(label, connectionString, checks) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const roleRes = await client.query(
      `SELECT current_user AS usr, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    const role = roleRes.rows[0];
    assert.equal(role.usr, "stockroom_app", `${label}: expected stockroom_app role`);
    assert.equal(role.rolbypassrls, false, `${label}: stockroom_app must NOT have BYPASSRLS`);
    assert.equal(role.rolsuper, false, `${label}: stockroom_app must NOT be superuser`);

    const rlsRes = await client.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname IN ('categories','customers','products','orders','order_items','company_settings','company_playbooks','tenants','policy_documents','policy_passages','imports','import_batches','import_row_results','sales_reports','company_events','event_subscriptions_index','tool_audit_log','company_subscriptions','stripe_checkout_sessions','stripe_webhook_events')
       ORDER BY c.relname`,
    );
    assert.equal(rlsRes.rows.length, 20, `${label}: all 20 RLS public tables must exist`);
    for (const row of rlsRes.rows) {
      assert.equal(row.relrowsecurity, true, `${label}: ${row.relname} RLS disabled`);
      assert.equal(row.relforcerowsecurity, true, `${label}: ${row.relname} FORCE RLS disabled`);
    }

    // Fail closed with empty tenant context even when query omits WHERE org_id
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', '', true)`);
    const unsetOrders = await client.query(`SELECT order_id FROM public.orders`);
    const unsetSettings = await client.query(`SELECT org_id FROM public.company_settings`);
    const unsetPlaybooks = await client.query(`SELECT org_id FROM public.company_playbooks`);
    const unsetImports = await client.query(`SELECT import_id FROM public.imports`);
    const unsetReports = await client.query(`SELECT report_id FROM public.sales_reports`);
    const unsetEvents = await client.query(`SELECT event_id FROM public.company_events`);
    const unsetSubs = await client.query(`SELECT sub_id FROM public.event_subscriptions_index`);
    const unsetAudit = await client.query(`SELECT audit_id FROM public.tool_audit_log`);
    const unsetBillingSubs = await client.query(`SELECT org_id FROM public.company_subscriptions`);
    const unsetSessions = await client.query(`SELECT session_id FROM public.stripe_checkout_sessions`);
    const unsetEventsLog = await client.query(`SELECT event_id FROM public.stripe_webhook_events`);
    await client.query("COMMIT");
    assert.equal(unsetOrders.rows.length, 0, `${label}: empty tenant context leaked orders`);
    assert.equal(unsetSettings.rows.length, 0, `${label}: empty tenant context leaked settings`);
    assert.equal(unsetPlaybooks.rows.length, 0, `${label}: empty tenant context leaked playbooks`);
    assert.equal(unsetImports.rows.length, 0, `${label}: empty tenant context leaked imports`);
    assert.equal(unsetReports.rows.length, 0, `${label}: empty tenant context leaked sales_reports`);
    assert.equal(unsetEvents.rows.length, 0, `${label}: empty tenant context leaked company_events`);
    assert.equal(unsetSubs.rows.length, 0, `${label}: empty tenant context leaked event_subscriptions_index`);
    assert.equal(unsetAudit.rows.length, 0, `${label}: empty tenant context leaked tool_audit_log`);
    assert.equal(unsetBillingSubs.rows.length, 0, `${label}: empty tenant context leaked company_subscriptions`);
    assert.equal(unsetSessions.rows.length, 0, `${label}: empty tenant context leaked stripe_checkout_sessions`);
    assert.equal(unsetEventsLog.rows.length, 0, `${label}: empty tenant context leaked stripe_webhook_events`);

    const plansRes = await client.query(`SELECT plan_id FROM public.billing_plans ORDER BY plan_id`);
    assert.equal(plansRes.rows.length, 3, `${label}: expected 3 billing plans`);
    const lookupRes = await client.query(
      `SELECT org_id FROM public.resolve_billing_org_by_session('cs_nonexistent_check')`,
    );
    assert.equal(lookupRes.rows.length, 0, `${label}: SECURITY DEFINER lookup must return 0 for unknown session`);

    await checks(client);
    console.log(`PASS: ${label}`);
  } finally {
    await client.end();
  }
}

async function main() {
  const sharedAppUrl = process.env.APP_DATABASE_URL;
  const entAppUrl = process.env.ENTERPRISE_APP_DATABASE_URL;
  if (!sharedAppUrl || !entAppUrl) {
    throw new Error("APP_DATABASE_URL and ENTERPRISE_APP_DATABASE_URL are required.");
  }

  await verifyDatabase("Shared DB (neondb)", sharedAppUrl, async (client) => {
    // Missing WHERE clause returns ONLY active tenant rows
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);
    const rows = await client.query(`SELECT org_id, order_id FROM public.orders`);
    await client.query("COMMIT");
    assert.ok(rows.rows.length >= 1, "Shared tenant org-shared-bazaar should see its own orders");
    for (const r of rows.rows) {
      assert.equal(r.org_id, "org-shared-bazaar", "Missing WHERE leaked another tenant row!");
    }

    // Cross-tenant INSERT blocked by WITH CHECK (SQLSTATE 42501)
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);
    await assert.rejects(
      client.query(
        `INSERT INTO public.company_settings (org_id) VALUES ('demo-stockroom')`,
      ),
      (err) => err && err.code === "42501",
    );
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);
    await assert.rejects(
      client.query(
        `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps) VALUES ('demo-stockroom', 't', 'p', 's')`,
      ),
      (err) => err && err.code === "42501",
    );
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);
    await assert.rejects(
      client.query(
        `INSERT INTO public.imports (org_id, import_id, started_by_user_id, request_id, status, total_rows, total_batches) VALUES ('demo-stockroom', 'IMP-RLS', 'u1', 'req-1', 'queued', 1, 1)`,
      ),
      (err) => err && err.code === "42501",
    );
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);
    await assert.rejects(
      client.query(
        `INSERT INTO public.sales_reports (org_id, report_id, workflow_instance_id, started_by_user_id, request_id, period_start, period_end, status, current_step) VALUES ('demo-stockroom', 'RPT-RLS', 'RPT-RLS', 'u1', 'req-1', '2026-01-01', '2026-12-31', 'running', 'init')`,
      ),
      (err) => err && err.code === "42501",
    );
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);
    await assert.rejects(
      client.query(
        `INSERT INTO public.company_events (org_id, event_id, name, emitted_by_user_id, request_id, data_json) VALUES ('demo-stockroom', 'evt-rls-1', 'order.created', 'u1', 'req-1', '{}'::jsonb)`,
      ),
      (err) => err && err.code === "42501",
    );
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);
    await assert.rejects(
      client.query(
        `INSERT INTO public.event_subscriptions_index (org_id, sub_id, user_id, event_name, callback_url) VALUES ('demo-stockroom', 'sub-rls-1', 'u1', 'order.created', 'https://example.com/hook')`,
      ),
      (err) => err && err.code === "42501",
    );
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);
    await assert.rejects(
      client.query(
        `INSERT INTO public.tool_audit_log (org_id, audit_id, actor_user_id, actor_role, actor_type, tool_name, request_id, outcome, status_code) VALUES ('demo-stockroom', 'aud-rls-1', 'u1', 'admin', 'user', 'cancel_order', 'req-1', 'denied', 403)`,
      ),
      (err) => err && err.code === "42501",
    );
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);
    await assert.rejects(
      client.query(`DELETE FROM public.tool_audit_log WHERE org_id = 'org-shared-bazaar'`),
      (err) => err && err.code === "42501",
    );
    await client.query("ROLLBACK");

    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-shared-bazaar', true)`);
    await assert.rejects(
      client.query(`UPDATE public.tool_audit_log SET outcome = 'allowed' WHERE org_id = 'org-shared-bazaar'`),
      (err) => err && err.code === "42501",
    );
    await client.query("ROLLBACK");
  });

  await verifyDatabase("Enterprise DB (stockroom_enterprise)", entAppUrl, async (client) => {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', 'org-ent-crescent', true)`);
    const orders = await client.query(`SELECT org_id, order_id FROM public.orders`);
    const settings = await client.query(`SELECT currency FROM public.company_settings`);
    await client.query("COMMIT");
    assert.ok(orders.rows.length >= 1, "Enterprise tenant should see its dedicated orders");
    assert.equal(orders.rows[0].org_id, "org-ent-crescent");
    assert.equal(settings.rows[0]?.currency, "USD");
  });
}

main().catch((err) => {
  console.error("Tenancy verification failed:", err);
  process.exit(1);
});
