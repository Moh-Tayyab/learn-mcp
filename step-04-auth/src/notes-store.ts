import { env } from "cloudflare:workers";
import { z } from "zod";
import type { TenantContext } from "./tenant.js";

export const MAX_PAGE_SIZE = 50;
const MAX_FILTERED_SCAN_PAGES = 10;

export const NOTE_CATEGORIES = ["call", "follow_up", "order", "general"] as const;
export const NoteCategorySchema = z.enum(NOTE_CATEGORIES);
export type NoteCategory = z.infer<typeof NoteCategorySchema>;

export const NoteIdSchema = z
  .string()
  .trim()
  .min(1, "Note ID must not be empty.")
  .max(64, "Note ID must be 64 characters or fewer.")
  .regex(
    /^[A-Za-z0-9_-]+$/,
    "Note ID must contain only letters, numbers, hyphens, or underscores.",
  );

export const NoteSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  category: NoteCategorySchema,
  createdAt: z.string(),
});
export type NoteSummary = z.infer<typeof NoteSummarySchema>;

export interface StoredNote {
  id: string;
  orgId: string;
  userId: string;
  title: string;
  category: NoteCategory;
  body: string;
  createdAt: string;
}

/**
 * Every KV key in Step 04 is scoped to both the verified company (`orgId`) and
 * the signed-in owner (`userId`) so callers can never read or mutate another user's notes.
 */
function notePrefix(tenant: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${tenant.orgId}:user:${tenant.userId}:note:`;
}

export function noteKey(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  id: string,
): string {
  return `${notePrefix(tenant)}${id}`;
}

export function noteUri(id: string): string {
  return `note://${id}`;
}

/** Format a stored note cleanly as markdown for resource reads. */
export function formatNoteMarkdown(note: StoredNote): string {
  return [
    `# ${note.title}`,
    "",
    `- **ID:** ${note.id}`,
    `- **Category:** ${note.category}`,
    `- **Company:** ${note.orgId}`,
    `- **Created:** ${note.createdAt}`,
    "",
    note.body,
  ].join("\n");
}

/** List only the authenticated caller's own notes within their active company. */
export async function listNotes(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  options: {
    category?: NoteCategory;
    limit?: number;
    cursor?: string;
  } = {},
): Promise<{
  notes: NoteSummary[];
  nextCursor: string | null;
  hasMore: boolean;
}> {
  const prefix = notePrefix(tenant);
  const limit = options.limit ?? 20;
  const notes: NoteSummary[] = [];
  let currentCursor = options.cursor;
  let hasMore = false;
  let nextCursor: string | null = null;

  const maxPages = options.category ? MAX_FILTERED_SCAN_PAGES : 1;

  for (let page = 0; page < maxPages; page++) {
    const result = await env.NOTES.list<NoteSummary>({
      prefix,
      limit,
      cursor: currentCursor,
    });

    for (const key of result.keys) {
      const meta = key.metadata;
      const summary: NoteSummary = {
        id: key.name.slice(prefix.length),
        title: meta?.title ?? "(untitled)",
        category: meta?.category ?? "general",
        createdAt: meta?.createdAt ?? "",
      };

      if (!options.category || summary.category === options.category) {
        notes.push(summary);
      }
    }

    if (result.list_complete) {
      hasMore = false;
      nextCursor = null;
      break;
    }

    currentCursor = result.cursor;
    nextCursor = result.cursor;
    hasMore = true;

    if (!options.category || notes.length >= limit) {
      break;
    }
  }

  return {
    notes: notes.slice(0, limit),
    nextCursor,
    hasMore,
  };
}

/** Read a single note belonging to `(tenant.orgId, tenant.userId)`. */
export async function getNote(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  id: string,
): Promise<StoredNote | null> {
  const note = await env.NOTES.get<StoredNote>(noteKey(tenant, id), "json");
  if (!note) return null;
  return {
    id: note.id,
    orgId: note.orgId,
    userId: note.userId,
    title: note.title,
    category: note.category ?? "general",
    body: note.body,
    createdAt: note.createdAt,
  };
}

/** Persist a new note owned by `(tenant.orgId, tenant.userId)`. */
export async function createNote(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: {
    title: string;
    body: string;
    category: NoteCategory;
  },
): Promise<StoredNote> {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const note: StoredNote = {
    id,
    orgId: tenant.orgId,
    userId: tenant.userId,
    title: input.title,
    category: input.category,
    body: input.body,
    createdAt,
  };
  const metadata: NoteSummary = {
    id,
    title: input.title,
    category: input.category,
    createdAt,
  };

  await env.NOTES.put(noteKey(tenant, id), JSON.stringify(note), { metadata });
  return note;
}

/** Delete a note belonging to `(tenant.orgId, tenant.userId)`. */
export async function deleteNote(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  id: string,
): Promise<boolean> {
  const key = noteKey(tenant, id);
  const existing = await env.NOTES.get(key);
  if (!existing) return false;
  await env.NOTES.delete(key);
  return true;
}
