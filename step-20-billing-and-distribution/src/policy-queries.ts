import type { SqlExecutor } from "./db.js";
import { formatVectorLiteral } from "./embeddings.js";
import type { TenantContext } from "./tenant.js";

export interface PolicyCitation {
  readonly documentId: string;
  readonly line: number;
  readonly content: string;
  readonly similarity: number;
}

export interface PolicySearchResult {
  readonly abstained: boolean;
  readonly threshold: number;
  readonly topSimilarity: number;
  readonly citations: PolicyCitation[];
  readonly message: string;
}

export interface ProductSearchMatch {
  readonly productId: string;
  readonly sku: string;
  readonly name: string;
  readonly categoryName: string;
  readonly description: string;
  readonly currentUnitPrice: number;
  readonly similarity: number;
  readonly matchedBy: "semantic" | "lexical_or_sku" | "hybrid";
}

export interface ProductSearchResult {
  readonly abstained: boolean;
  readonly mode: "semantic" | "hybrid";
  readonly threshold: number;
  readonly topSimilarity: number;
  readonly products: ProductSearchMatch[];
  readonly message: string;
}

function toScore(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 10000) / 10000 : 0;
}

function toMoney(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
}

export async function searchSalesPolicy(
  tx: SqlExecutor,
  tenant: TenantContext,
  opts: {
    readonly queryEmbedding: readonly number[];
    readonly threshold: number;
    readonly limit?: number;
  },
): Promise<PolicySearchResult> {
  const limit = Math.min(Math.max(opts.limit ?? 3, 1), 3);
  const vectorLit = formatVectorLiteral(opts.queryEmbedding);

  const res = await tx.query<{
    document_id: string;
    line: unknown;
    content: string;
    similarity: unknown;
  }>(
    `SELECT
       document_id,
       line,
       content,
       1 - (embedding <=> $2::vector(1024)) AS similarity
     FROM public.policy_passages
     WHERE org_id = $1
     ORDER BY embedding <=> $2::vector(1024) ASC, document_id ASC, line ASC
     LIMIT $3`,
    [tenant.orgId, vectorLit, limit],
  );

  const scored: PolicyCitation[] = res.rows.map((r) => ({
    documentId: r.document_id,
    line: Math.trunc(Number(r.line)),
    content: r.content,
    similarity: toScore(r.similarity),
  }));

  const topSimilarity = scored[0]?.similarity ?? 0;
  const accepted = scored.filter((c) => c.similarity >= opts.threshold);

  if (accepted.length === 0) {
    return {
      abstained: true,
      threshold: opts.threshold,
      topSimilarity,
      citations: [],
      message:
        `The company's policy documents do not cover this question (top similarity ${topSimilarity.toFixed(3)} is below threshold ${opts.threshold.toFixed(2)}). Tell the user clearly that this is not covered in the policies and they should check with their manager.`,
    };
  }

  return {
    abstained: false,
    threshold: opts.threshold,
    topSimilarity,
    citations: accepted,
    message:
      `Found ${accepted.length} matching policy passage(s) for company ${tenant.orgId}: ` +
      accepted.map((c) => `[${c.documentId}:${c.line}] (${c.similarity.toFixed(3)}) "${c.content}"`).join("; "),
  };
}

export async function findProductsByMeaning(
  tx: SqlExecutor,
  tenant: TenantContext,
  opts: {
    readonly queryText: string;
    readonly queryEmbedding: readonly number[];
    readonly threshold: number;
    readonly limit?: number;
    readonly mode?: "semantic" | "hybrid";
  },
): Promise<ProductSearchResult> {
  const limit = Math.min(Math.max(opts.limit ?? 5, 1), 10);
  const mode = opts.mode ?? "hybrid";
  const vectorLit = formatVectorLiteral(opts.queryEmbedding);

  // Semantic distance over product descriptions (+ optional lexical/SKU boost in hybrid mode)
  const semanticRes = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
    description: string;
    current_unit_price: unknown;
    similarity: unknown;
    lexical_hit: unknown;
  }>(
    `SELECT
       p.product_id,
       p.sku,
       p.name,
       c.name AS category_name,
       p.description,
       p.current_unit_price,
       CASE
         WHEN p.description_embedding IS NOT NULL
         THEN 1 - (p.description_embedding <=> $2::vector(1024))
         ELSE 0
       END AS similarity,
       CASE
         WHEN LOWER(p.sku) = LOWER(TRIM($3))
           OR p.search_tsv @@ websearch_to_tsquery('english', $3)
         THEN 1
         ELSE 0
       END AS lexical_hit
     FROM public.products p
     JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND p.is_active = TRUE
     ORDER BY
       CASE WHEN LOWER(p.sku) = LOWER(TRIM($3)) THEN 0 ELSE 1 END ASC,
       (CASE WHEN p.description_embedding IS NOT NULL THEN p.description_embedding <=> $2::vector(1024) ELSE 1.0 END) ASC,
       p.product_id ASC
     LIMIT $4`,
    [tenant.orgId, vectorLit, opts.queryText, limit],
  );

  const candidates: ProductSearchMatch[] = semanticRes.rows.map((r) => {
    const similarity = toScore(r.similarity);
    const lexicalHit = Number(r.lexical_hit) === 1;
    const matchedBy: ProductSearchMatch["matchedBy"] =
      similarity >= opts.threshold && lexicalHit
        ? "hybrid"
        : lexicalHit
          ? "lexical_or_sku"
          : "semantic";
    return {
      productId: r.product_id,
      sku: r.sku,
      name: r.name,
      categoryName: r.category_name,
      description: r.description,
      currentUnitPrice: toMoney(r.current_unit_price),
      similarity,
      matchedBy,
    };
  });

  const accepted = candidates.filter((p) => {
    if (mode === "semantic") return p.similarity >= opts.threshold;
    return p.similarity >= opts.threshold || p.matchedBy !== "semantic";
  });

  const topSimilarity = candidates[0]?.similarity ?? 0;

  if (accepted.length === 0) {
    return {
      abstained: true,
      mode,
      threshold: opts.threshold,
      topSimilarity,
      products: [],
      message:
        `No matching active products found in your catalog (top semantic similarity ${topSimilarity.toFixed(3)} < threshold ${opts.threshold.toFixed(2)}). Tell the user no catalog items match.`,
    };
  }

  return {
    abstained: false,
    mode,
    threshold: opts.threshold,
    topSimilarity,
    products: accepted,
    message:
      `Found ${accepted.length} product match(es) (${mode} mode): ` +
      accepted
        .map(
          (p) =>
            `${p.sku} (${p.name}, price ${p.currentUnitPrice.toFixed(2)}, score ${p.similarity.toFixed(3)}, via ${p.matchedBy}): ${p.description}`,
        )
        .join("; "),
  };
}

export async function replacePolicyDocument(
  tx: SqlExecutor,
  tenant: TenantContext,
  input: {
    readonly documentId: string;
    readonly title: string;
    readonly content: string;
    readonly passages: ReadonlyArray<{
      readonly line: number;
      readonly content: string;
      readonly embedding: readonly number[];
    }>;
  },
): Promise<{
  readonly documentId: string;
  readonly title: string;
  readonly version: number;
  readonly passageCount: number;
}> {
  const docRes = await tx.query<{ version: unknown }>(
    `INSERT INTO public.policy_documents (org_id, document_id, title, content, version, updated_at)
     VALUES ($1, $2, $3, $4, 1, now())
     ON CONFLICT (org_id, document_id) DO UPDATE SET
       title = EXCLUDED.title,
       content = EXCLUDED.content,
       version = public.policy_documents.version + 1,
       updated_at = now()
     RETURNING version`,
    [tenant.orgId, input.documentId, input.title, input.content],
  );

  await tx.query(
    `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
    [tenant.orgId, input.documentId],
  );

  if (input.passages.length > 0) {
    const lines = input.passages.map((p) => p.line);
    const contents = input.passages.map((p) => p.content);
    const vectors = input.passages.map((p) => formatVectorLiteral(p.embedding));

    await tx.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
       SELECT $1, $2, u.line, u.content, u.embedding::vector(1024)
       FROM UNNEST($3::integer[], $4::text[], $5::text[]) AS u(line, content, embedding)`,
      [tenant.orgId, input.documentId, lines, contents, vectors],
    );
  }

  return {
    documentId: input.documentId,
    title: input.title,
    version: Math.trunc(Number(docRes.rows[0]?.version ?? 1)),
    passageCount: input.passages.length,
  };
}

export async function getProductForEmbedding(
  tx: SqlExecutor,
  tenant: TenantContext,
  productIdOrSku: string,
): Promise<{ readonly productId: string; readonly sku: string; readonly name: string } | null> {
  const res = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
  }>(
    `SELECT product_id, sku, name
     FROM public.products
     WHERE org_id = $1 AND (product_id = $2 OR LOWER(sku) = LOWER($2))
     LIMIT 1`,
    [tenant.orgId, productIdOrSku],
  );

  const row = res.rows[0];
  if (!row) return null;
  return {
    productId: row.product_id,
    sku: row.sku,
    name: row.name,
  };
}

export async function updateProductDescription(
  tx: SqlExecutor,
  tenant: TenantContext,
  input: {
    readonly productId: string;
    readonly description: string;
    readonly embedding: readonly number[];
  },
): Promise<{ readonly productId: string; readonly sku: string; readonly name: string; readonly description: string } | null> {
  const res = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    description: string;
  }>(
    `UPDATE public.products
     SET description = $3,
         description_embedding = $4::vector(1024)
     WHERE org_id = $1 AND product_id = $2
     RETURNING product_id, sku, name, description`,
    [tenant.orgId, input.productId, input.description, formatVectorLiteral(input.embedding)],
  );

  const row = res.rows[0];
  if (!row) return null;
  return {
    productId: row.product_id,
    sku: row.sku,
    name: row.name,
    description: row.description,
  };
}
