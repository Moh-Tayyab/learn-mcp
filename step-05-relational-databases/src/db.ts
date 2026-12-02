import { neon } from "@neondatabase/serverless";

export type SqlParam = string | number | boolean | null | readonly string[];

/** Minimal parameterized SQL interface over Neon Postgres (`@neondatabase/serverless`). */
export interface DbExecutor {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: SqlParam[],
  ): Promise<Row[]>;
}

/**
 * Create a per-request HTTP SQL executor bound to Neon (`DATABASE_URL`).
 *
 * Uses Neon's serverless HTTP `fetch()` driver so Cloudflare Workers execute
 * parameterized queries cleanly without holding open TCP/WebSocket sockets across requests.
 */
export function createNeonDb(databaseUrl: string): DbExecutor {
  if (!databaseUrl || databaseUrl.includes("USER:PASSWORD@HOST")) {
    throw new Error(
      "DATABASE_URL is not configured. Set your Neon Postgres connection string in .dev.vars or via wrangler secret put DATABASE_URL.",
    );
  }

  const sql = neon(databaseUrl);
  return {
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(
      statement: string,
      params: SqlParam[] = [],
    ): Promise<Row[]> {
      const rows = await sql.query(statement, params);
      return rows as unknown as Row[];
    },
  };
}
