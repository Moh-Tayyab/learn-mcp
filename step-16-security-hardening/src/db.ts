import { Client } from "pg";
import type { TenantContext } from "./tenant.js";

export interface QueryResultRow {
  [column: string]: unknown;
}

export interface SqlExecutor {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface PgClientLike extends SqlExecutor {
  connect(): Promise<void>;
  end(): Promise<void>;
}

export interface TenantRouterEnv {
  readonly HYPERDRIVE: { readonly connectionString: string };
  readonly HYPERDRIVE_ENTERPRISE?: { readonly connectionString: string };
}

export type TenantRunner = <T>(
  tenant: TenantContext,
  fn: (tx: SqlExecutor, tenant: TenantContext) => Promise<T>,
) => Promise<T>;

export interface CreateTenantRouterOptions {
  readonly createClient?: (
    connectionString: string,
    tenant: TenantContext,
  ) => Promise<PgClientLike> | PgClientLike;
}

export class TenantRoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantRoutingError";
  }
}

/**
 * Route each tenant transaction to the right database (`shared -> HYPERDRIVE`,
 * `enterprise -> HYPERDRIVE_ENTERPRISE`), fail closed if misconfigured, and bind
 * `app.tenant_id` transaction-locally inside `BEGIN ... COMMIT` for Forced RLS.
 */
export function createTenantRouter(
  env: TenantRouterEnv,
  options?: CreateTenantRouterOptions,
): TenantRunner {
  const createClient =
    options?.createClient ??
    ((connectionString: string): PgClientLike => new Client({ connectionString }) as unknown as PgClientLike);

  return async function forTenant<T>(
    tenant: TenantContext,
    fn: (tx: SqlExecutor, ctx: TenantContext) => Promise<T>,
  ): Promise<T> {
    if (!tenant.orgId) {
      throw new TenantRoutingError("Refusing database query without an authenticated orgId.");
    }

    const hyperdrive =
      tenant.tier === "enterprise" ? env.HYPERDRIVE_ENTERPRISE : env.HYPERDRIVE;

    if (!hyperdrive?.connectionString) {
      throw new TenantRoutingError(
        tenant.tier === "enterprise"
          ? `Enterprise tenant "${tenant.orgId}" requires HYPERDRIVE_ENTERPRISE binding.`
          : `Shared tenant "${tenant.orgId}" requires HYPERDRIVE binding.`,
      );
    }

    const client = await createClient(hyperdrive.connectionString, tenant);
    await client.connect();

    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);
      const result = await fn(client, tenant);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original failure when connection drops mid-rollback.
      }
      throw err;
    } finally {
      await client.end();
    }
  };
}
