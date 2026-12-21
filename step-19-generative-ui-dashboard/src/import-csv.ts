export const IMPORT_MAX_CSV_BYTES = 96 * 1024;
export const IMPORT_MAX_ROWS = 500;
export const IMPORT_BATCH_SIZE = 50;

export interface ParsedCsvOrderRow {
  readonly rowNumber: number;
  readonly customerId: string;
  readonly productId: string;
  readonly quantityRaw: string;
  readonly orderDateRaw: string;
  readonly statusRaw: string;
  readonly columnError?: string;
}

export interface ParsedOrderCsv {
  readonly headers: readonly string[];
  readonly rows: readonly ParsedCsvOrderRow[];
  readonly byteLength: number;
}

export class CsvValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CsvValidationError";
  }
}

const REQUIRED_HEADERS = ["customer_id", "product_id", "quantity"] as const;
const OPTIONAL_HEADERS = ["order_date", "status"] as const;
const HEADER_ALIASES: Readonly<Record<string, string>> = {
  customer_id: "customer_id",
  customerid: "customer_id",
  product_id: "product_id",
  productid: "product_id",
  sku: "product_id",
  quantity: "quantity",
  qty: "quantity",
  order_date: "order_date",
  orderdate: "order_date",
  status: "status",
};

/** Parse CSV records cleanly according to RFC 4180 while preserving 1-based line numbers. */
function tokenizeCsvRecords(input: string): Array<{ lineNumber: number; fields: string[] }> {
  const clean = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const records: Array<{ lineNumber: number; fields: string[] }> = [];

  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  let lineNumber = 1;
  let recordStartLine = 1;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") lineNumber++;
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length > 0) {
        throw new CsvValidationError(
          `Malformed CSV quote on line ${lineNumber}. Wrap the entire field in double quotes and escape quotes as "".`,
        );
      }
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") {
        i++;
      }
      fields.push(field);
      const isBlankLine = fields.length === 1 && fields[0]!.trim() === "";
      if (!isBlankLine) {
        records.push({ lineNumber: recordStartLine, fields });
      }
      fields = [];
      field = "";
      lineNumber++;
      recordStartLine = lineNumber;
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new CsvValidationError(`Unclosed double quote starting on CSV line ${recordStartLine}.`);
  }

  fields.push(field);
  const trailingBlank = fields.length === 1 && fields[0]!.trim() === "";
  if (!trailingBlank) {
    records.push({ lineNumber: recordStartLine, fields });
  }

  return records;
}

/**
 * Validate header columns and size constraints synchronously before queuing background batches.
 * Individual cell errors (invalid SKU/customer/quantity/date/status) are left for the queue consumer
 * so valid rows succeed while bad rows are recorded with per-row reasons.
 */
export function parseOrderImportCsv(csvText: string): ParsedOrderCsv {
  const byteLength = new TextEncoder().encode(csvText).byteLength;
  if (byteLength === 0 || csvText.trim().length === 0) {
    throw new CsvValidationError(
      "CSV payload is empty. Provide a header (customer_id,product_id,quantity,order_date,status) and at least 1 data row.",
    );
  }
  if (byteLength > IMPORT_MAX_CSV_BYTES) {
    throw new CsvValidationError(
      `CSV size (${byteLength} bytes) exceeds the ${IMPORT_MAX_CSV_BYTES}-byte limit. Split large spreadsheets into smaller imports until MCP file uploads are supported.`,
    );
  }

  const records = tokenizeCsvRecords(csvText);
  if (records.length < 2) {
    throw new CsvValidationError(
      "CSV must include a header line plus at least 1 order row.",
    );
  }

  const headerRecord = records[0]!;
  const canonicalHeaders: string[] = [];
  const seen = new Set<string>();
  const indexByHeader = new Map<string, number>();

  for (let i = 0; i < headerRecord.fields.length; i++) {
    const rawCol = headerRecord.fields[i]!.trim().toLowerCase();
    const mapped = HEADER_ALIASES[rawCol];
    if (!mapped) {
      throw new CsvValidationError(
        `Unrecognized CSV column "${headerRecord.fields[i]!.trim()}". Allowed columns: ${[...REQUIRED_HEADERS, ...OPTIONAL_HEADERS].join(", ")} (sku/qty aliases also accepted).`,
      );
    }
    if (seen.has(mapped)) {
      throw new CsvValidationError(`Duplicate CSV column "${mapped}".`);
    }
    seen.add(mapped);
    canonicalHeaders.push(mapped);
    indexByHeader.set(mapped, i);
  }

  const missingRequired = REQUIRED_HEADERS.filter((req) => !seen.has(req));
  if (missingRequired.length > 0) {
    throw new CsvValidationError(
      `Missing required CSV header column(s): ${missingRequired.join(", ")}. Expected header: customer_id,product_id,quantity,order_date,status`,
    );
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length > IMPORT_MAX_ROWS) {
    throw new CsvValidationError(
      `CSV has ${dataRecords.length} data rows, exceeding the ${IMPORT_MAX_ROWS}-row per-call limit. Split the file into batches of up to ${IMPORT_MAX_ROWS} rows.`,
    );
  }

  const headerLen = canonicalHeaders.length;
  const custIdx = indexByHeader.get("customer_id")!;
  const prodIdx = indexByHeader.get("product_id")!;
  const qtyIdx = indexByHeader.get("quantity")!;
  const dateIdx = indexByHeader.get("order_date");
  const statusIdx = indexByHeader.get("status");

  const rows: ParsedCsvOrderRow[] = dataRecords.map((rec) => {
    const colMismatch =
      rec.fields.length !== headerLen
        ? `Expected ${headerLen} column(s) to match CSV header, found ${rec.fields.length}.`
        : undefined;

    return {
      rowNumber: rec.lineNumber,
      customerId: (rec.fields[custIdx] ?? "").trim(),
      productId: (rec.fields[prodIdx] ?? "").trim(),
      quantityRaw: (rec.fields[qtyIdx] ?? "").trim(),
      orderDateRaw: dateIdx !== undefined ? (rec.fields[dateIdx] ?? "").trim() : "",
      statusRaw: statusIdx !== undefined ? (rec.fields[statusIdx] ?? "").trim() : "",
      ...(colMismatch ? { columnError: colMismatch } : {}),
    };
  });

  return {
    headers: canonicalHeaders,
    rows,
    byteLength,
  };
}

/** Partition validated rows into fixed-size batches (default 50 rows per queue message). */
export function chunkOrderRows<T>(items: readonly T[], size = IMPORT_BATCH_SIZE): T[][] {
  if (size <= 0) {
    throw new Error("Chunk size must be positive.");
  }
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}
