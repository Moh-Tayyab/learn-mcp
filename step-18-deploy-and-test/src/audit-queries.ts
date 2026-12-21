import type { SqlExecutor } from "./db.js";
import { redactSecrets } from "./security.js";
import type { TenantContext } from "./tenant.js";

export type AuditOutcome = "allowed" | "denied" | "confirm_required" | "error";
export type AuditActorType = "user" | "service";

export interface ToolAuditEntry {
  readonly auditId: string;
  readonly orgId: string;
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly actorType: AuditActorType;
  readonly toolName: string;
  readonly requestId: string;
  readonly outcome: AuditOutcome;
  readonly statusCode: number;
  readonly reasonCode: string | null;
  readonly occurredAt: string;
}

export interface RecordAuditEventInput {
  readonly orgId: string;
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly actorType?: AuditActorType;
  readonly toolName: string;
  readonly requestId?: string;
  readonly outcome: AuditOutcome;
  readonly statusCode: number;
  readonly reasonCode?: string | null;
}

/**
 * Append an immutable metadata-only security audit record inside a Forced-RLS
 * tenant transaction. Secrets and PII are never stored in `tool_audit_log`.
 */
export async function recordAuditEventInTx(
  tx: SqlExecutor,
  input: RecordAuditEventInput,
): Promise<ToolAuditEntry> {
  const auditId = `AUD-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
  const actorType: AuditActorType =
    input.actorType ?? (input.actorRole === "service" ? "service" : "user");
  const requestId =
    input.requestId && input.requestId.trim().length > 0
      ? input.requestId.trim().slice(0, 96)
      : crypto.randomUUID();
  const reasonCode = input.reasonCode
    ? redactSecrets(input.reasonCode).trim().slice(0, 120)
    : null;
  const occurredAt = new Date().toISOString();

  await tx.query(
    `INSERT INTO public.tool_audit_log (
       org_id, audit_id, actor_user_id, actor_role, actor_type,
       tool_name, request_id, outcome, status_code, reason_code
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      input.orgId,
      auditId,
      input.actorUserId.slice(0, 128),
      input.actorRole.slice(0, 64),
      actorType,
      input.toolName.slice(0, 96),
      requestId,
      input.outcome,
      input.statusCode,
      reasonCode,
    ],
  );

  return {
    auditId,
    orgId: input.orgId,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    actorType,
    toolName: input.toolName,
    requestId,
    outcome: input.outcome,
    statusCode: input.statusCode,
    reasonCode,
    occurredAt,
  };
}

export async function listAuditLogsInTx(
  tx: SqlExecutor,
  tenant: Pick<TenantContext, "orgId">,
  opts: {
    readonly toolName?: string;
    readonly outcome?: AuditOutcome;
    readonly limit: number;
  },
): Promise<ToolAuditEntry[]> {
  const values: unknown[] = [tenant.orgId];
  const conditions: string[] = ["org_id = $1"];

  if (opts.toolName) {
    values.push(opts.toolName);
    conditions.push(`tool_name = $${values.length}`);
  }
  if (opts.outcome) {
    values.push(opts.outcome);
    conditions.push(`outcome = $${values.length}`);
  }
  values.push(opts.limit);
  const limitParam = `$${values.length}`;

  const res = await tx.query<{
    audit_id: string;
    org_id: string;
    actor_user_id: string;
    actor_role: string;
    actor_type: AuditActorType;
    tool_name: string;
    request_id: string;
    outcome: AuditOutcome;
    status_code: unknown;
    reason_code: string | null;
    occurred_at: string;
  }>(
    `SELECT
       audit_id,
       org_id,
       actor_user_id,
       actor_role,
       actor_type,
       tool_name,
       request_id,
       outcome,
       status_code,
       reason_code,
       to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at
     FROM public.tool_audit_log
     WHERE ${conditions.join(" AND ")}
     ORDER BY occurred_at DESC, audit_id DESC
     LIMIT ${limitParam}`,
    values,
  );

  return res.rows.map((r) => ({
    auditId: r.audit_id,
    orgId: r.org_id,
    actorUserId: r.actor_user_id,
    actorRole: r.actor_role,
    actorType: r.actor_type,
    toolName: r.tool_name,
    requestId: r.request_id,
    outcome: r.outcome,
    statusCode: Number(r.status_code ?? 200),
    reasonCode: r.reason_code ?? null,
    occurredAt: r.occurred_at,
  }));
}
