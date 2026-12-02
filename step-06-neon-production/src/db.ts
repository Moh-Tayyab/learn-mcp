import { Client } from "pg";
import type { TenantContext } from "./tenant.js";

export type SqlParam = string | number | boolean | null | readonly string[];

/** Minimal parameterized query handle active inside a single tenant transaction. */
export interface TenantDb {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: SqlParam[],
  ): Promise<Row[]>;
}

/** Function that opens one transaction bound to `tenant.orgId` (`app.tenant_id`). */
export type ForTenantFn = <T>(
  tenant: TenantContext,
  fn: (tx: TenantDb) => Promise<T>,
) => Promise<T>;

/**
 * Build a request-scoped `forTenant` runner over Cloudflare Hyperdrive (`pg.Client`).
 *
 * Every query runs inside a transaction (`BEGIN` -> `set_config('app.tenant_id', $1, true)` ->
 * work -> `COMMIT` / `ROLLBACK`), so pooled Postgres connections never retain an earlier
 * tenant's session setting (Book Lesson 19.9).
 */
export function createHyperdriveForTenant(
  connectionString: string,
  ctx?: ExecutionContext,
): ForTenantFn {
  return async <T>(
    tenant: TenantContext,
    fn: (tx: TenantDb) => Promise<T>,
  ): Promise<T> => {
    if (!tenant.orgId) {
      throw new Error("Refusing database transaction without an authenticated tenant orgId.");
    }

    const client = new Client({ connectionString });
    await client.connect();

    let result!: T;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        tenant.orgId,
      ]);

      const tx: TenantDb = {
        async query<Row extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params: SqlParam[] = [],
        ): Promise<Row[]> {
          const res = await client.query(sql, params as unknown[]);
          return res.rows as Row[];
        },
      };

      result = await fn(tx);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      const cleanup = client.end().catch(() => {});
      if (ctx) {
        ctx.waitUntil(cleanup);
      } else {
        await cleanup;
      }
    }

    return result;
  };
}
