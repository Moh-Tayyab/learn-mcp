import { DurableObject } from "cloudflare:workers";
import type { UsageKind } from "./billing-constants.js";
import { type TenantContext, tenantCompanyObjectName } from "./tenant.js";

export interface MonthlyUsageCounts {
  readonly objectName: string;
  readonly period: string;
  readonly tool_call: number;
  readonly semantic_search: number;
  readonly bulk_import: number;
  readonly report: number;
}

export interface UsageReservationCheck {
  readonly kind: UsageKind;
  readonly amount: number;
  readonly limit: number;
}

export type ReserveUsageResult =
  | {
      readonly allowed: true;
      readonly usage: MonthlyUsageCounts;
    }
  | {
      readonly allowed: false;
      readonly exceededKind: UsageKind;
      readonly used: number;
      readonly limit: number;
      readonly remaining: number;
      readonly usage: MonthlyUsageCounts;
    };

/**
 * Strongly consistent, company-scoped Durable Object named exclusively `org:<orgId>`.
 * Serializes monthly quota checks and increments atomically via synchronous SQLite writes
 * so concurrent tool calls can never exceed a company's plan limits.
 */
export class CompanyUsage extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS monthly_usage (
        period TEXT NOT NULL,
        kind TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (period, kind)
      )
    `);
  }

  private readCounts(objectName: string, period: string): MonthlyUsageCounts {
    const counts: Record<UsageKind, number> = {
      tool_call: 0,
      semantic_search: 0,
      bulk_import: 0,
      report: 0,
    };

    const rows = this.sql
      .exec(`SELECT kind, used FROM monthly_usage WHERE period = ?`, period)
      .toArray() as Array<{ kind?: unknown; used?: unknown }>;

    for (const row of rows) {
      if (
        (row.kind === "tool_call" ||
          row.kind === "semantic_search" ||
          row.kind === "bulk_import" ||
          row.kind === "report") &&
        typeof row.used === "number"
      ) {
        counts[row.kind] = row.used;
      }
    }

    return {
      objectName,
      period,
      ...counts,
    };
  }

  getUsageSnapshot(orgId: string, period: string): MonthlyUsageCounts {
    const objectName = tenantCompanyObjectName({ orgId });
    return this.readCounts(objectName, period);
  }

  /**
   * Check every requested quota counter before incrementing any of them.
   * No `await` occurs between SELECT and INSERT/UPDATE, so the Durable Object's
   * single-threaded execution guarantees concurrent callers cannot overshoot limits.
   */
  reserveUsage(input: {
    readonly orgId: string;
    readonly period: string;
    readonly checks: readonly UsageReservationCheck[];
  }): ReserveUsageResult {
    const objectName = tenantCompanyObjectName({ orgId: input.orgId });
    const current = this.readCounts(objectName, input.period);

    for (const check of input.checks) {
      const amount = Math.max(1, Math.floor(check.amount));
      const limit = Math.max(0, Math.floor(check.limit));
      const used = current[check.kind];
      if (used + amount > limit) {
        return {
          allowed: false,
          exceededKind: check.kind,
          used,
          limit,
          remaining: Math.max(0, limit - used),
          usage: current,
        };
      }
    }

    const nowMs = Date.now();
    for (const check of input.checks) {
      const amount = Math.max(1, Math.floor(check.amount));
      this.sql.exec(
        `INSERT INTO monthly_usage (period, kind, used, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(period, kind) DO UPDATE SET
           used = monthly_usage.used + excluded.used,
           updated_at = excluded.updated_at`,
        input.period,
        check.kind,
        amount,
        nowMs,
      );
    }

    return {
      allowed: true,
      usage: this.readCounts(objectName, input.period),
    };
  }
}

export interface CompanyUsageStubLike {
  getUsageSnapshot(orgId: string, period: string): Promise<MonthlyUsageCounts>;
  reserveUsage(input: {
    readonly orgId: string;
    readonly period: string;
    readonly checks: readonly UsageReservationCheck[];
  }): Promise<ReserveUsageResult>;
}

export function getCompanyUsageStub(
  env: Env,
  ctx: Pick<TenantContext, "orgId">,
): CompanyUsageStubLike {
  const objectName = tenantCompanyObjectName(ctx);
  const id = env.COMPANY_USAGE.idFromName(objectName);
  return env.COMPANY_USAGE.get(id) as unknown as CompanyUsageStubLike;
}
