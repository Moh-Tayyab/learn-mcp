import { Client } from "pg";
import { logStructuredEvent, withSpan } from "./observability.js";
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

    return withSpan(
      "pg.forTenant",
      {
        "db.system": "postgresql",
        "tenant.org_id": tenant.orgId,
        "tenant.tier": tenant.tier,
        "db.binding": tenant.dbBinding,
      },
      async (span) => {
        const startedAt = Date.now();
        const client = await createClient(hyperdrive.connectionString, tenant);
        await client.connect();

        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);
          const result = await fn(client, tenant);
          await client.query("COMMIT");
          const durationMs = Date.now() - startedAt;
          span?.setAttribute("db.duration_ms", durationMs);
          if (durationMs >= 1000) {
            logStructuredEvent("warn", {
              event: "slow_db_transaction",
              component: "pg-router",
              orgId: tenant.orgId,
              userId: tenant.userId,
              tier: tenant.tier,
              durationMs,
              outcome: "slow_ok",
            });
          }
          return result;
        } catch (err) {
          const durationMs = Date.now() - startedAt;
          span?.setAttribute("db.duration_ms", durationMs);
          logStructuredEvent("error", {
            event: "db_transaction_failed",
            component: "pg-router",
            orgId: tenant.orgId,
            userId: tenant.userId,
            tier: tenant.tier,
            durationMs,
            outcome: "error",
            errorType: err instanceof Error ? err.name : "PgError",
            detail: err instanceof Error ? err.message : String(err),
          });
          try {
            await client.query("ROLLBACK");
          } catch {
            // Preserve the original failure when connection drops mid-rollback.
          }
          throw err;
        } finally {
          await client.end();
        }
      },
    );
  };
}

export interface ResolvedBillingOrg {
  readonly orgId: string;
  readonly planId: string;
  readonly status: string;
}

/**
 * Resolve the owning company for an unauthenticated Stripe webhook strictly by stored
 * Checkout session ID or subscription ID using narrowly scoped SECURITY DEFINER lookups.
 * Checks shared (`HYPERDRIVE`) first, then enterprise (`HYPERDRIVE_ENTERPRISE`).
 */
export async function resolveBillingOrgByStripeId(
  env: TenantRouterEnv,
  lookup: { readonly sessionId?: string; readonly subscriptionId?: string },
  options?: CreateTenantRouterOptions,
): Promise<ResolvedBillingOrg | null> {
  const fnName = lookup.sessionId
    ? "public.resolve_billing_org_by_session"
    : lookup.subscriptionId
      ? "public.resolve_billing_org_by_subscription"
      : null;
  const targetId = lookup.sessionId ?? lookup.subscriptionId;
  if (!fnName || !targetId) return null;

  const createClient =
    options?.createClient ??
    ((connectionString: string): PgClientLike =>
      new Client({ connectionString }) as unknown as PgClientLike);

  const candidates: Array<{
    readonly binding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
    readonly tier: "shared" | "enterprise";
    readonly connectionString: string;
  }> = [];

  if (env.HYPERDRIVE?.connectionString) {
    candidates.push({
      binding: "HYPERDRIVE",
      tier: "shared",
      connectionString: env.HYPERDRIVE.connectionString,
    });
  }
  if (env.HYPERDRIVE_ENTERPRISE?.connectionString) {
    candidates.push({
      binding: "HYPERDRIVE_ENTERPRISE",
      tier: "enterprise",
      connectionString: env.HYPERDRIVE_ENTERPRISE.connectionString,
    });
  }

  for (const candidate of candidates) {
    const client = await createClient(candidate.connectionString, {
      orgId: "__webhook_lookup__",
      userId: "service:stripe-webhook",
      role: "service",
      tier: candidate.tier,
      dbBinding: candidate.binding,
    });
    await client.connect();
    try {
      const res = await client.query<{ org_id: unknown; plan_id: unknown; status: unknown }>(
        `SELECT org_id, plan_id, status FROM ${fnName}($1)`,
        [targetId],
      );
      if (res.rows.length > 0 && typeof res.rows[0]?.org_id === "string") {
        return {
          orgId: res.rows[0].org_id,
          planId: String(res.rows[0].plan_id ?? "free"),
          status: String(res.rows[0].status ?? "active"),
        };
      }
    } finally {
      await client.end();
    }
  }

  return null;
}
