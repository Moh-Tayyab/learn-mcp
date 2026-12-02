import { AsyncLocalStorage } from "node:async_hooks";
import type { JWTPayload } from "jose";

/** Verified caller identity and current company role for a single request. */
export interface TenantContext {
  userId: string;
  orgId: string;
  role: string;
}

export class TenantAccessError extends Error {
  readonly status: number;

  constructor(message: string, status = 403) {
    super(message);
    this.name = "TenantAccessError";
    this.status = status;
  }
}

const tenantStorage = new AsyncLocalStorage<TenantContext>();

export function runWithTenant<T>(
  tenant: TenantContext,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  return tenantStorage.run(tenant, fn);
}

/** Return the authenticated caller's tenant context or throw if missing. */
export function requireTenantContext(): TenantContext {
  const ctx = tenantStorage.getStore();
  if (!ctx) {
    throw new TenantAccessError("Missing authenticated tenant context.", 401);
  }
  return ctx;
}

/**
 * Resolve `{ userId, orgId, role }` strictly from the verified JWT payload and
 * re-verify active membership + current role against D1 on every request.
 *
 * The company (`orgId`) comes exclusively from the verified token's `org_id`
 * claim (chosen during OAuth authorization), never from any tool input.
 */
export async function resolveTenantFromClaims(
  env: Env,
  claims: JWTPayload,
): Promise<TenantContext> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";

  if (!userId || !orgId) {
    throw new TenantAccessError(
      "Access token is missing verified user or organization claims.",
      403,
    );
  }

  const membership = await env.AUTH_DB.prepare(
    `SELECT role FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2 LIMIT 1`,
  )
    .bind(orgId, userId)
    .first<{ role: string }>();

  if (!membership) {
    throw new TenantAccessError(
      "Caller is no longer a member of the authorized company.",
      403,
    );
  }

  return {
    userId,
    orgId,
    role: membership.role,
  };
}
