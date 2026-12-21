/**
 * Tenant identity, key scoping, Durable Object naming, background envelopes,
 * and live membership/tier verification on every authenticated /mcp request.
 */

export type TenantTier = "shared" | "enterprise";
export type TenantDbBinding = "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";

export interface TenantContext {
  readonly orgId: string;
  readonly userId: string;
  readonly role: string;
  readonly tier: TenantTier;
  readonly dbBinding: TenantDbBinding;
}

export interface TenantEnvelope {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
}

export class TenantAccessError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "TenantAccessError";
    this.status = status;
    this.code = code;
  }
}

const VALID_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSegment(value: string, label: string): string {
  if (typeof value !== "string" || !VALID_SEGMENT_RE.test(value)) {
    throw new TenantAccessError(
      400,
      "invalid_tenant_segment",
      `Invalid ${label}: must match ${VALID_SEGMENT_RE.source}`,
    );
  }
  return value;
}

/** Build a strictly tenant-prefixed key for Workers KV or cache entries. */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) {
    throw new TenantAccessError(400, "invalid_tenant_key", "tenantKey requires at least one key part.");
  }
  const orgId = assertSegment(ctx.orgId, "orgId");
  const normalizedParts = parts.map((part, idx) => assertSegment(part, `key part #${idx + 1}`));
  return `org:${orgId}:${normalizedParts.join(":")}`;
}

/** Build a deterministic tenant-scoped Durable Object name. */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope?: string,
): string {
  const orgId = assertSegment(ctx.orgId, "orgId");
  if (scope !== undefined) {
    const cleanScope = assertSegment(scope, "object scope");
    return `org:${orgId}:${cleanScope}`;
  }
  const userId = assertSegment(ctx.userId, "userId");
  return `org:${orgId}:user:${userId}`;
}

/** Build a deterministic company-only Durable Object name (`org:<orgId>`). */
export function tenantCompanyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  const orgId = assertSegment(ctx.orgId, "orgId");
  return `org:${orgId}`;
}

/** Create an auditable envelope for queues, Workflows, Tasks, and Events. */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId?: string,
): TenantEnvelope {
  const orgId = assertSegment(ctx.orgId, "orgId");
  const userId = assertSegment(ctx.userId, "userId");
  const resolvedRequestId =
    requestId && requestId.trim().length > 0 ? requestId.trim() : crypto.randomUUID();
  return Object.freeze({
    orgId,
    userId,
    requestId: resolvedRequestId,
  });
}

export function isAdminRole(role: string): boolean {
  return role === "admin" || role === "owner";
}

/**
 * Only company admins or owners can start or continue bulk CSV order imports, so
 * a mid-run demotion to `member` (or removal) halts queued batches.
 */
export function canImportOrders(role: string): boolean {
  return isAdminRole(role);
}

export interface OrgRoutingInfo {
  readonly orgId: string;
  readonly tier: TenantTier;
  readonly dbBinding: TenantDbBinding;
}

interface MembershipRow {
  role: string;
  tier: string;
  dbBinding: string;
}

function validateOrgRouting(
  orgId: string,
  tier: string,
  dbBinding: string,
): OrgRoutingInfo {
  if (tier !== "shared" && tier !== "enterprise") {
    throw new TenantAccessError(500, "invalid_tenant_tier", `Unsupported tenant tier: ${tier}`);
  }

  const expectedBinding: TenantDbBinding =
    tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
  if (dbBinding !== expectedBinding) {
    throw new TenantAccessError(
      500,
      "tenant_binding_mismatch",
      `Tenant tier "${tier}" must use binding "${expectedBinding}", found "${dbBinding}".`,
    );
  }

  return Object.freeze({ orgId, tier, dbBinding });
}

/**
 * Resolve tenant routing (`shared` vs `enterprise`) for an existing organization in D1,
 * used by background handlers when auditing a refusal after member removal.
 */
export async function resolveOrgRoutingInfo(
  authDb: D1Database,
  rawOrgId: string,
): Promise<OrgRoutingInfo | null> {
  const orgId = assertSegment(rawOrgId, "orgId");
  const row = await authDb
    .prepare(
      `SELECT COALESCE(t."tier", 'shared') AS tier,
              COALESCE(t."db_binding", 'HYPERDRIVE') AS dbBinding
       FROM "organization" o
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE o."id" = ?
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{ tier: string; dbBinding: string }>();

  if (!row) return null;
  return validateOrgRouting(orgId, row.tier, row.dbBinding);
}

/**
 * Re-check live membership, role, and tenant tier directly against D1 for a verified
 * `(orgId, userId)` pair (shared by `/mcp` requests and background Queue consumers).
 */
export async function resolveLiveTenantContext(
  authDb: D1Database,
  rawOrgId: string,
  rawUserId: string,
): Promise<TenantContext | null> {
  const orgId = assertSegment(rawOrgId, "orgId");
  const userId = assertSegment(rawUserId, "userId");

  const row = await authDb
    .prepare(
      `SELECT m."role" AS role,
              COALESCE(t."tier", 'shared') AS tier,
              COALESCE(t."db_binding", 'HYPERDRIVE') AS dbBinding
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       LEFT JOIN "tenants" t ON t."org_id" = o."id"
       WHERE m."organizationId" = ? AND m."userId" = ?
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<MembershipRow>();

  if (!row) return null;
  const routing = validateOrgRouting(orgId, row.tier, row.dbBinding);
  return Object.freeze({
    orgId: routing.orgId,
    userId,
    role: row.role,
    tier: routing.tier,
    dbBinding: routing.dbBinding,
  });
}

/**
 * Resolve tenant context exclusively from verified JWT claims plus live D1 membership/tier rows.
 * Removals and role demotions stored in D1 take effect on the very next request.
 */
export async function resolveTenantFromClaims(
  authDb: D1Database,
  claims: Record<string, unknown>,
): Promise<TenantContext> {
  const rawSub = typeof claims.sub === "string" ? claims.sub.trim() : "";
  const rawOrgId = typeof claims.org_id === "string" ? claims.org_id.trim() : "";

  if (!rawSub) {
    throw new TenantAccessError(401, "missing_subject", "Verified token is missing user identity (sub).");
  }
  if (!rawOrgId) {
    throw new TenantAccessError(
      403,
      "missing_org",
      "Token is not bound to a company (org_id). Reconnect and choose an active company.",
    );
  }

  const live = await resolveLiveTenantContext(authDb, rawOrgId, rawSub);
  if (!live) {
    throw new TenantAccessError(
      403,
      "membership_revoked",
      "Your access to this company has been revoked or you are not a member. Reconnect with an active company.",
    );
  }

  return live;
}
