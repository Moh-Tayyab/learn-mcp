import { z } from "zod";
import type { SqlExecutor } from "./db.js";
import type { OrderStatus } from "./sales-queries.js";
import type { TenantContext } from "./tenant.js";

export const IMPORT_QUEUE_NAME = "learn-mcp-step-13-order-imports";
export const IMPORT_DLQ_NAME = "learn-mcp-step-13-order-imports-dlq";
export const MAX_REPORTED_FAILURES = 20;

export type ImportJobStatus =
  | "queued"
  | "processing"
  | "completed"
  | "completed_with_errors"
  | "refused";

export const ImportQueueRowSchema = z.object({
  rowNumber: z.number().int().positive(),
  customerId: z.string(),
  productId: z.string(),
  quantityRaw: z.string(),
  orderDateRaw: z.string(),
  statusRaw: z.string(),
  columnError: z.string().optional(),
});

export const OrderImportQueueMessageSchema = z.object({
  version: z.literal(1),
  envelope: z.object({
    orgId: z.string().min(1),
    userId: z.string().min(1),
    requestId: z.string().min(1),
  }),
  importId: z.string().min(1),
  batchIndex: z.number().int().nonnegative(),
  totalBatches: z.number().int().positive(),
  rows: z.array(ImportQueueRowSchema).min(1).max(50),
});

export type ImportQueueRowPayload = z.infer<typeof ImportQueueRowSchema>;
export type OrderImportQueueMessage = z.infer<typeof OrderImportQueueMessageSchema>;

export interface ImportRowFailure {
  readonly rowNumber: number;
  readonly reason: string;
}

export interface ImportJobSummary {
  readonly importId: string;
  readonly orgId: string;
  readonly startedByUserId: string;
  readonly requestId: string;
  readonly sourceName: string;
  readonly status: ImportJobStatus;
  readonly isFinished: boolean;
  readonly totalRows: number;
  readonly totalBatches: number;
  readonly batchesProcessed: number;
  readonly rowsSucceeded: number;
  readonly rowsFailed: number;
  readonly failureReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface ImportStatusDetail extends ImportJobSummary {
  readonly failedRows: readonly ImportRowFailure[];
  readonly totalFailedRowsCount: number;
  readonly failedRowsTruncated: boolean;
}

const VALID_STATUSES = new Set<OrderStatus>([
  "pending",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
]);

function toInt(val: unknown): number {
  return typeof val === "number" ? val : Number(val ?? 0);
}

function toNum(val: unknown): number {
  return typeof val === "number" ? val : Number(val ?? 0);
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [yStr, mStr, dStr] = value.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() + 1 === m &&
    parsed.getUTCDate() === d
  );
}

export function buildImportedOrderId(importId: string, rowNumber: number): string {
  const shortImport = importId.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return `${shortImport}-R${String(rowNumber).padStart(3, "0")}`;
}

export async function createImportJobRecord(
  tx: SqlExecutor,
  tenant: TenantContext,
  input: {
    readonly importId: string;
    readonly requestId: string;
    readonly sourceName: string;
    readonly totalRows: number;
    readonly totalBatches: number;
  },
): Promise<ImportJobSummary> {
  const res = await tx.query<{
    import_id: string;
    org_id: string;
    started_by_user_id: string;
    request_id: string;
    source_name: string;
    status: ImportJobStatus;
    total_rows: unknown;
    total_batches: unknown;
    batches_processed: unknown;
    rows_succeeded: unknown;
    rows_failed: unknown;
    failure_reason: string | null;
    created_at: string;
    updated_at: string;
    completed_at: string | null;
  }>(
    `INSERT INTO public.imports (
       org_id, import_id, started_by_user_id, request_id, source_name,
       status, total_rows, total_batches
     )
     VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7)
     RETURNING
       import_id, org_id, started_by_user_id, request_id, source_name, status,
       total_rows, total_batches, batches_processed, rows_succeeded, rows_failed,
       failure_reason,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
       to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS completed_at`,
    [
      tenant.orgId,
      input.importId,
      tenant.userId,
      input.requestId,
      input.sourceName,
      input.totalRows,
      input.totalBatches,
    ],
  );
  return mapImportRow(res.rows[0]!);
}

function mapImportRow(r: {
  import_id: string;
  org_id: string;
  started_by_user_id: string;
  request_id: string;
  source_name: string;
  status: ImportJobStatus;
  total_rows: unknown;
  total_batches: unknown;
  batches_processed: unknown;
  rows_succeeded: unknown;
  rows_failed: unknown;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}): ImportJobSummary {
  const status = r.status;
  return {
    importId: r.import_id,
    orgId: r.org_id,
    startedByUserId: r.started_by_user_id,
    requestId: r.request_id,
    sourceName: r.source_name,
    status,
    isFinished:
      status === "completed" || status === "completed_with_errors" || status === "refused",
    totalRows: toInt(r.total_rows),
    totalBatches: toInt(r.total_batches),
    batchesProcessed: toInt(r.batches_processed),
    rowsSucceeded: toInt(r.rows_succeeded),
    rowsFailed: toInt(r.rows_failed),
    failureReason: r.failure_reason,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    completedAt: r.completed_at,
  };
}

/**
 * Mark an active import job refused when runtime membership/role verification fails
 * mid-import. Never deletes already-committed rows from earlier authorized batches.
 */
export async function markImportRefusedInTx(
  tx: SqlExecutor,
  input: {
    readonly orgId: string;
    readonly importId: string;
    readonly expectedUserId: string;
    readonly batchIndex: number;
    readonly rows: readonly ImportQueueRowPayload[];
    readonly reason: string;
  },
): Promise<{ refused: boolean }> {
  const existingRes = await tx.query<{ status: ImportJobStatus; started_by_user_id: string }>(
    `SELECT status, started_by_user_id
     FROM public.imports
     WHERE org_id = $1 AND import_id = $2
     FOR UPDATE`,
    [input.orgId, input.importId],
  );
  const existing = existingRes.rows[0];
  if (!existing || existing.started_by_user_id !== input.expectedUserId) {
    return { refused: false };
  }

  for (const row of input.rows) {
    await tx.query(
      `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, error_message)
       VALUES ($1, $2, $3, 'refused', $4)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [input.orgId, input.importId, row.rowNumber, input.reason],
    );
  }

  await tx.query(
    `INSERT INTO public.import_batches (org_id, import_id, batch_index)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, import_id, batch_index) DO NOTHING`,
    [input.orgId, input.importId, input.batchIndex],
  );

  await tx.query(
    `WITH stats AS (
       SELECT
         COUNT(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
         COUNT(*) FILTER (WHERE status IN ('failed', 'refused'))::int AS failed
       FROM public.import_row_results
       WHERE org_id = $1 AND import_id = $2
     ),
     batch_stats AS (
       SELECT COUNT(*)::int AS batches
       FROM public.import_batches
       WHERE org_id = $1 AND import_id = $2
     )
     UPDATE public.imports i
     SET status = 'refused',
         failure_reason = COALESCE(i.failure_reason, $3),
         rows_succeeded = stats.succeeded,
         rows_failed = stats.failed,
         batches_processed = batch_stats.batches,
         completed_at = COALESCE(i.completed_at, now()),
         updated_at = now()
     FROM stats, batch_stats
     WHERE i.org_id = $1 AND i.import_id = $2`,
    [input.orgId, input.importId, input.reason],
  );

  return { refused: true };
}

export interface ProcessBatchOutcome {
  readonly status: "processed" | "already_processed" | "already_refused" | "not_found" | "owner_mismatch";
  readonly rowsSucceededInBatch: number;
  readonly rowsFailedInBatch: number;
}

/**
 * Idempotently validate and persist one CSV import batch inside a Forced RLS Postgres
 * transaction. Duplicate queue deliveries never create duplicate orders or skew totals.
 */
export async function processImportBatchInTx(
  tx: SqlExecutor,
  tenant: TenantContext,
  msg: OrderImportQueueMessage,
): Promise<ProcessBatchOutcome> {
  const importRes = await tx.query<{
    status: ImportJobStatus;
    started_by_user_id: string;
    total_batches: unknown;
  }>(
    `SELECT status, started_by_user_id, total_batches
     FROM public.imports
     WHERE org_id = $1 AND import_id = $2
     FOR UPDATE`,
    [tenant.orgId, msg.importId],
  );

  const importJob = importRes.rows[0];
  if (!importJob) {
    return { status: "not_found", rowsSucceededInBatch: 0, rowsFailedInBatch: 0 };
  }
  if (importJob.started_by_user_id !== msg.envelope.userId || tenant.userId !== msg.envelope.userId) {
    return { status: "owner_mismatch", rowsSucceededInBatch: 0, rowsFailedInBatch: 0 };
  }
  if (importJob.status === "refused") {
    return { status: "already_refused", rowsSucceededInBatch: 0, rowsFailedInBatch: 0 };
  }

  const batchSeenRes = await tx.query<{ present: number }>(
    `SELECT 1 AS present
     FROM public.import_batches
     WHERE org_id = $1 AND import_id = $2 AND batch_index = $3
     LIMIT 1`,
    [tenant.orgId, msg.importId, msg.batchIndex],
  );
  if (batchSeenRes.rows[0]) {
    return { status: "already_processed", rowsSucceededInBatch: 0, rowsFailedInBatch: 0 };
  }

  const rowNumbers = msg.rows.map((r) => r.rowNumber);
  const existingResultsRes = await tx.query<{ row_number: unknown }>(
    `SELECT row_number
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])`,
    [tenant.orgId, msg.importId, rowNumbers],
  );
  const recordedRows = new Set(existingResultsRes.rows.map((r) => toInt(r.row_number)));

  const candidateCustomers = [
    ...new Set(msg.rows.map((r) => r.customerId.trim()).filter(Boolean)),
  ];
  const candidateProducts = [
    ...new Set(msg.rows.map((r) => r.productId.trim()).filter(Boolean)),
  ];
  const candidateSkusUpper = [
    ...new Set(candidateProducts.map((p) => p.toUpperCase())),
  ];

  const validCustomers = new Set<string>();
  if (candidateCustomers.length > 0) {
    const custRes = await tx.query<{ customer_id: string }>(
      `SELECT customer_id
       FROM public.customers
       WHERE org_id = $1 AND customer_id = ANY($2::text[])`,
      [tenant.orgId, candidateCustomers],
    );
    for (const c of custRes.rows) {
      validCustomers.add(c.customer_id);
    }
  }

  const productById = new Map<
    string,
    { readonly productId: string; readonly unitPrice: number }
  >();
  const productByUpperSku = new Map<
    string,
    { readonly productId: string; readonly unitPrice: number }
  >();
  if (candidateProducts.length > 0) {
    const prodRes = await tx.query<{
      product_id: string;
      sku: string;
      current_unit_price: unknown;
    }>(
      `SELECT product_id, sku, current_unit_price
       FROM public.products
       WHERE org_id = $1
         AND is_active = true
         AND (product_id = ANY($2::text[]) OR UPPER(sku) = ANY($3::text[]))`,
      [tenant.orgId, candidateProducts, candidateSkusUpper],
    );
    for (const p of prodRes.rows) {
      const entry = {
        productId: p.product_id,
        unitPrice: toNum(p.current_unit_price),
      };
      productById.set(p.product_id, entry);
      productByUpperSku.set(p.sku.toUpperCase(), entry);
    }
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  let rowsSucceededInBatch = 0;
  let rowsFailedInBatch = 0;

  for (const row of msg.rows) {
    if (recordedRows.has(row.rowNumber)) {
      continue;
    }

    const rowErrors: string[] = [];
    if (row.columnError) {
      rowErrors.push(row.columnError);
    }

    const customerId = row.customerId.trim();
    if (!customerId) {
      rowErrors.push("customer_id is required");
    } else if (!validCustomers.has(customerId)) {
      rowErrors.push(`customer "${customerId}" was not found for your company`);
    }

    const rawProd = row.productId.trim();
    const matchedProd = rawProd
      ? productById.get(rawProd) ?? productByUpperSku.get(rawProd.toUpperCase())
      : undefined;
    if (!rawProd) {
      rowErrors.push("product_id/sku is required");
    } else if (!matchedProd) {
      rowErrors.push(`active product/SKU "${rawProd}" was not found for your company`);
    }

    const qtyText = row.quantityRaw.trim();
    let quantity = 0;
    if (!/^\d+$/.test(qtyText)) {
      rowErrors.push(`quantity "${qtyText || "(blank)"}" must be a positive integer`);
    } else {
      quantity = Number(qtyText);
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100_000) {
        rowErrors.push(`quantity ${quantity} must be between 1 and 100000`);
      }
    }

    const dateText = row.orderDateRaw.trim();
    const orderDate = dateText || todayIso;
    if (dateText && !isValidIsoDate(dateText)) {
      rowErrors.push(`order_date "${dateText}" is not a valid YYYY-MM-DD calendar date`);
    }

    const statusText = row.statusRaw.trim().toLowerCase();
    const orderStatus = (statusText || "confirmed") as OrderStatus;
    if (statusText && !VALID_STATUSES.has(orderStatus)) {
      rowErrors.push(
        `status "${row.statusRaw.trim()}" must be one of: pending, confirmed, shipped, delivered, cancelled`,
      );
    }

    if (rowErrors.length > 0 || !matchedProd) {
      rowsFailedInBatch++;
      await tx.query(
        `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, error_message)
         VALUES ($1, $2, $3, 'failed', $4)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [tenant.orgId, msg.importId, row.rowNumber, rowErrors.join("; ")],
      );
      continue;
    }

    const orderId = buildImportedOrderId(msg.importId, row.rowNumber);
    const orderInsert = await tx.query<{ order_id: string }>(
      `INSERT INTO public.orders (
         org_id, order_id, customer_id, order_date, status, import_id, import_row_number
       )
       VALUES ($1, $2, $3, $4::date, $5, $6, $7)
       ON CONFLICT (org_id, import_id, import_row_number)
       WHERE import_id IS NOT NULL
       DO NOTHING
       RETURNING order_id`,
      [
        tenant.orgId,
        orderId,
        customerId,
        orderDate,
        orderStatus,
        msg.importId,
        row.rowNumber,
      ],
    );

    if (orderInsert.rows[0]) {
      await tx.query(
        `INSERT INTO public.order_items (
           org_id, order_id, line_no, product_id, quantity, unit_price
         )
         VALUES ($1, $2, 1, $3, $4, $5)
         ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
        [tenant.orgId, orderId, matchedProd.productId, quantity, matchedProd.unitPrice],
      );
    }

    await tx.query(
      `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, order_id)
       VALUES ($1, $2, $3, 'succeeded', $4)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [tenant.orgId, msg.importId, row.rowNumber, orderId],
    );
    rowsSucceededInBatch++;
  }

  await tx.query(
    `INSERT INTO public.import_batches (org_id, import_id, batch_index)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, import_id, batch_index) DO NOTHING`,
    [tenant.orgId, msg.importId, msg.batchIndex],
  );

  await tx.query(
    `WITH stats AS (
       SELECT
         COUNT(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
         COUNT(*) FILTER (WHERE status IN ('failed', 'refused'))::int AS failed
       FROM public.import_row_results
       WHERE org_id = $1 AND import_id = $2
     ),
     batch_stats AS (
       SELECT COUNT(*)::int AS batches
       FROM public.import_batches
       WHERE org_id = $1 AND import_id = $2
     )
     UPDATE public.imports i
     SET rows_succeeded = stats.succeeded,
         rows_failed = stats.failed,
         batches_processed = batch_stats.batches,
         status = CASE
           WHEN i.status = 'refused' THEN 'refused'
           WHEN batch_stats.batches >= i.total_batches THEN
             CASE WHEN stats.failed > 0 THEN 'completed_with_errors' ELSE 'completed' END
           ELSE 'processing'
         END,
         completed_at = CASE
           WHEN i.status = 'refused' THEN i.completed_at
           WHEN batch_stats.batches >= i.total_batches THEN COALESCE(i.completed_at, now())
           ELSE i.completed_at
         END,
         updated_at = now()
     FROM stats, batch_stats
     WHERE i.org_id = $1 AND i.import_id = $2`,
    [tenant.orgId, msg.importId],
  );

  return {
    status: "processed",
    rowsSucceededInBatch,
    rowsFailedInBatch,
  };
}

export async function getImportStatusForUser(
  tx: SqlExecutor,
  tenant: TenantContext,
  importId: string,
): Promise<ImportStatusDetail | null> {
  const jobRes = await tx.query<{
    import_id: string;
    org_id: string;
    started_by_user_id: string;
    request_id: string;
    source_name: string;
    status: ImportJobStatus;
    total_rows: unknown;
    total_batches: unknown;
    batches_processed: unknown;
    rows_succeeded: unknown;
    rows_failed: unknown;
    failure_reason: string | null;
    created_at: string;
    updated_at: string;
    completed_at: string | null;
  }>(
    `SELECT
       import_id, org_id, started_by_user_id, request_id, source_name, status,
       total_rows, total_batches, batches_processed, rows_succeeded, rows_failed,
       failure_reason,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
       to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS completed_at
     FROM public.imports
     WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3
     LIMIT 1`,
    [tenant.orgId, importId, tenant.userId],
  );

  const jobRow = jobRes.rows[0];
  if (!jobRow) return null;

  const summary = mapImportRow(jobRow);
  const [failuresRes, countRes] = await Promise.all([
    tx.query<{ row_number: unknown; error_message: string | null }>(
      `SELECT row_number, error_message
       FROM public.import_row_results
       WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused')
       ORDER BY row_number ASC
       LIMIT $3`,
      [tenant.orgId, importId, MAX_REPORTED_FAILURES],
    ),
    tx.query<{ cnt: unknown }>(
      `SELECT COUNT(*)::int AS cnt
       FROM public.import_row_results
       WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused')`,
      [tenant.orgId, importId],
    ),
  ]);

  const totalFailedRowsCount = toInt(countRes.rows[0]?.cnt);
  return {
    ...summary,
    failedRows: failuresRes.rows.map((f) => ({
      rowNumber: toInt(f.row_number),
      reason: f.error_message ?? "Row failed validation",
    })),
    totalFailedRowsCount,
    failedRowsTruncated: totalFailedRowsCount > failuresRes.rows.length,
  };
}

export async function listUserImports(
  tx: SqlExecutor,
  tenant: TenantContext,
  limit: number,
): Promise<ImportJobSummary[]> {
  const res = await tx.query<{
    import_id: string;
    org_id: string;
    started_by_user_id: string;
    request_id: string;
    source_name: string;
    status: ImportJobStatus;
    total_rows: unknown;
    total_batches: unknown;
    batches_processed: unknown;
    rows_succeeded: unknown;
    rows_failed: unknown;
    failure_reason: string | null;
    created_at: string;
    updated_at: string;
    completed_at: string | null;
  }>(
    `SELECT
       import_id, org_id, started_by_user_id, request_id, source_name, status,
       total_rows, total_batches, batches_processed, rows_succeeded, rows_failed,
       failure_reason,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
       to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS completed_at
     FROM public.imports
     WHERE org_id = $1 AND started_by_user_id = $2
     ORDER BY created_at DESC, import_id DESC
     LIMIT $3`,
    [tenant.orgId, tenant.userId, limit],
  );
  return res.rows.map(mapImportRow);
}
