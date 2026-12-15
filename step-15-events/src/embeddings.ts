export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
export const DEFAULT_SIMILARITY_THRESHOLD = 0.58;

export interface PolicyPassage {
  readonly line: number;
  readonly content: string;
}

export class EmbeddingError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EmbeddingError";
    this.code = code;
  }
}

export function getSimilarityThreshold(env?: { readonly SIMILARITY_THRESHOLD?: string }): number {
  const raw = env?.SIMILARITY_THRESHOLD;
  if (!raw) return DEFAULT_SIMILARITY_THRESHOLD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) {
    return DEFAULT_SIMILARITY_THRESHOLD;
  }
  return parsed;
}

/**
 * Split a policy document into one passage per non-heading, non-empty line,
 * preserving the 1-based source line number for exact citations.
 */
export function splitDocumentIntoPassages(markdownOrText: string): PolicyPassage[] {
  const rawLines = markdownOrText.split(/\r?\n/);
  const passages: PolicyPassage[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    passages.push({
      line: i + 1,
      content: trimmed,
    });
  }

  return passages;
}

export function validateVector(vector: unknown, index = 0): number[] {
  if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
    const actualLen = Array.isArray(vector) ? vector.length : typeof vector;
    throw new EmbeddingError(
      "invalid_embedding_dimensions",
      `Expected ${EMBEDDING_DIMENSIONS}-dimensional vector for item #${index}, received length ${String(actualLen)}.`,
    );
  }
  const out = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    const v = Number(vector[i]);
    if (!Number.isFinite(v)) {
      throw new EmbeddingError(
        "non_finite_embedding",
        `Embedding vector #${index} contains non-finite value at dimension ${i}.`,
      );
    }
    out[i] = v;
  }
  return out;
}

export function formatVectorLiteral(vector: readonly number[]): string {
  const validated = validateVector(vector, 0);
  return `[${validated.join(",")}]`;
}

// Concept clusters shared across query paraphrases and policy rules so deterministic
// test/CI embeddings behave like semantic vectors without network calls.
const CONCEPT_GROUPS: ReadonlyArray<readonly [number, readonly string[], number]> = [
  [0, ["discount", "discounts", "rebate", "rebates", "markdown", "concession", "promo", "off", "reduction", "allowance"], 4.0],
  [8, ["new", "first", "firsttime", "onboarding", "welcome", "initial", "prospect", "signup", "opening"], 3.5],
  [16, ["return", "returns", "refund", "refunds", "exchange", "exchanges", "creditnote", "sendback"], 4.0],
  [24, ["open", "opened", "unsealed", "broken", "seal", "tampered", "used", "partial"], 4.0],
  [32, ["defective", "damaged", "spoiled", "faulty", "leaking", "expired"], 3.5],
  [40, ["cold", "chilled", "chill", "cool", "cooler", "cooling", "refrigerated", "refrigeration", "freezer", "vaccine", "vaccines", "insulated", "thermal", "ice", "dairy", "2to8", "28c"], 4.5],
  [48, ["credit", "invoice", "invoices", "payment", "payments", "pay", "net", "overdue", "late", "interest", "terms", "balance", "settlement"], 4.0],
  [56, ["deliver", "delivery", "shipping", "ship", "dispatch", "same", "sameday", "cutoff", "route", "rush", "express", "lead", "hours", "freight"], 4.0],
  [64, ["cancel", "cancelled", "cancellation", "restock", "restocking", "fee", "penalty"], 4.0],
  [72, ["minimum", "min", "moq", "minimums", "order", "quantity", "carton", "cartons", "bulk", "wholesale", "case", "pallet"], 3.5],
  [80, ["approve", "approval", "approvals", "manager", "regional", "director", "signoff", "authorize", "override"], 3.0],
  [88, ["cooking", "oil", "ghee", "frying", "canister", "5l", "tin", "drum"], 3.5],
  [96, ["rice", "basmati", "grain", "grains", "flour", "wheat", "staple", "staples", "lentils", "pulses", "sugar"], 3.5],
  [104, ["detergent", "laundry", "powder", "cleaning", "soap", "hygiene", "sanitizer"], 3.5],
  [112, ["tea", "beverage", "beverages", "blacktea", "carton", "drink"], 3.5],
  [120, ["customer", "customers", "account", "accounts", "buyer", "buyers", "client", "clients", "tier", "enterprise", "vip"], 2.0],
  [128, ["storage", "store", "keeping", "keep", "preserve", "preservation", "pharmaceutical", "medical", "clinic", "hospital"], 3.5],
  [136, ["warranty", "guarantee", "claim", "claims", "report", "within"], 3.0],
  [144, ["tax", "vat", "gst", "exempt", "exemption", "certificate"], 4.0],
];

function fnv1aHash(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

/**
 * Deterministic 1,024-dimensional embedder for offline unit tests and CI.
 * Maps curated Stockroom concept groups onto low dimensions and hashes tokens/ngrams
 * across the remaining 1,024-dimensional unit hypersphere.
 */
export function embedDeterministicTestVector(text: string): number[] {
  const vec = new Float64Array(EMBEDDING_DIMENSIONS);
  const normalized = text
    .toLowerCase()
    .replaceAll("%", " percent ")
    .replace(/[^a-z0-9\s]/g, " ")
    .trim();

  const words = normalized.split(/\s+/).filter(Boolean);
  const joined = words.join("");

  // 1. Project semantic concept axes onto dedicated sub-spaces (0..255)
  for (const [baseIdx, keywords, weight] of CONCEPT_GROUPS) {
    let hits = 0;
    for (const kw of keywords) {
      if (words.includes(kw) || joined.includes(kw)) {
        hits += 1;
      }
    }
    if (hits > 0) {
      const scaled = weight * Math.min(hits, 2);
      for (let offset = 0; offset < 6; offset++) {
        vec[(baseIdx + offset) % 256] += scaled;
      }
    }
  }

  // 2. Project exact token and character 3-gram features onto orthogonal high dims (256..1023)
  for (const word of words) {
    if (word.length <= 2) continue;
    const idx = 256 + (fnv1aHash(word, 17) % (EMBEDDING_DIMENSIONS - 256));
    const sign = fnv1aHash(word, 97) % 2 === 0 ? 1 : -1;
    vec[idx] += sign * 0.75;

    if (word.length >= 4) {
      for (let i = 0; i <= word.length - 3; i++) {
        const tri = word.slice(i, i + 3);
        const triIdx = 256 + (fnv1aHash(tri, 53) % (EMBEDDING_DIMENSIONS - 256));
        const triSign = fnv1aHash(tri, 131) % 2 === 0 ? 1 : -1;
        vec[triIdx] += triSign * 0.35;
      }
    }
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    normSq += vec[i]! * vec[i]!;
  }
  const norm = Math.sqrt(normSq);
  const out = new Array<number>(EMBEDDING_DIMENSIONS);
  if (norm === 0) {
    out[0] = 1;
    for (let i = 1; i < EMBEDDING_DIMENSIONS; i++) out[i] = 0;
    return out;
  }

  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    out[i] = Math.round((vec[i]! / norm) * 1e6) / 1e6;
  }
  return out;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const va = validateVector(a, 0);
  const vb = validateVector(b, 1);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    dot += va[i]! * vb[i]!;
    normA += va[i]! * va[i]!;
    normB += vb[i]! * vb[i]!;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export interface EmbeddingEnv {
  readonly AI?: Ai;
  readonly EMBED_MODE?: string;
}

/**
 * Generate 1,024-dimensional bge-m3 embeddings for one or more texts.
 * Uses the deterministic test embedder when `EMBED_MODE === "test"`,
 * and fails loudly if any vector does not have exactly 1,024 finite numbers.
 */
export async function embedTexts(
  env: EmbeddingEnv,
  texts: readonly string[],
): Promise<number[][]> {
  if (texts.length === 0) return [];
  for (let i = 0; i < texts.length; i++) {
    if (!texts[i] || !texts[i]!.trim()) {
      throw new EmbeddingError("empty_input", `Cannot embed empty text at index ${i}.`);
    }
  }

  if (env.EMBED_MODE === "test") {
    return texts.map((t) => embedDeterministicTestVector(t));
  }

  if (!env.AI) {
    throw new EmbeddingError(
      "missing_ai_binding",
      "Workers AI binding `AI` is required when EMBED_MODE is not set to 'test'.",
    );
  }

  const rawResult = (await env.AI.run(EMBEDDING_MODEL, {
    text: [...texts],
  })) as { data?: unknown };

  if (!rawResult || !Array.isArray(rawResult.data) || rawResult.data.length !== texts.length) {
    throw new EmbeddingError(
      "invalid_ai_response",
      `Expected ${texts.length} embeddings from ${EMBEDDING_MODEL}, received ${Array.isArray(rawResult?.data) ? rawResult.data.length : "invalid payload"}.`,
    );
  }

  return rawResult.data.map((vec, i) => validateVector(vec, i));
}

export async function embedSingle(env: EmbeddingEnv, text: string): Promise<number[]> {
  const [vec] = await embedTexts(env, [text]);
  return vec!;
}
