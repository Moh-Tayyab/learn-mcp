import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  createNote,
  deleteNote,
  getNote,
  listNotes,
  MAX_PAGE_SIZE,
  NoteCategorySchema,
  NoteIdSchema,
  NoteSummarySchema,
  noteUri,
} from "./notes-store.js";
import { requireTenantContext } from "./tenant.js";

const ListNotesInputSchema = z.object({
  category: NoteCategorySchema.optional().describe(
    "Optional category filter ('call', 'follow_up', 'order', or 'general'). Omit to include all categories.",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(20)
    .describe(`Maximum number of notes to return (1–${MAX_PAGE_SIZE}). Defaults to 20.`),
  cursor: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .optional()
    .describe(
      "Opaque pagination cursor from a previous list_notes response. Omit to start from the first page.",
    ),
});

const ListNotesOutputSchema = z.object({
  notes: z.array(NoteSummarySchema),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});

const GetNoteInputSchema = z.object({
  id: NoteIdSchema.describe(
    "Unique ID of the note to retrieve (obtained from create_note, list_notes, or a note://{id} resource URI).",
  ),
});

const GetNoteOutputSchema = z.object({
  id: z.string(),
  uri: z.string(),
  title: z.string(),
  category: NoteCategorySchema,
  body: z.string(),
  createdAt: z.string(),
});

const CreateNoteInputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, "Title must not be empty.")
    .max(100, "Title must be 100 characters or fewer.")
    .describe("Short, searchable title for the account note (1–100 characters)."),
  body: z
    .string()
    .trim()
    .min(1, "Body must not be empty.")
    .max(2000, "Body must be 2000 characters or fewer.")
    .describe("Full text details of the account note (1–2000 characters)."),
  category: NoteCategorySchema.default("general").describe(
    "Category for the account note: 'call', 'follow_up', 'order', or 'general'. Defaults to 'general'.",
  ),
});

const CreateNoteOutputSchema = z.object({
  id: z.string(),
  uri: z.string(),
  title: z.string(),
  category: NoteCategorySchema,
  createdAt: z.string(),
});

const DeleteNoteInputSchema = z.object({
  id: NoteIdSchema.describe(
    "Unique ID of the note to permanently delete (obtained from create_note or list_notes).",
  ),
});

const DeleteNoteOutputSchema = z.object({
  deleted: z.boolean(),
  id: z.string(),
});

const ListCompanyMembersInputSchema = z.object({});

const CompanyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

const ListCompanyMembersOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  members: z.array(CompanyMemberSchema),
});

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Register Step 04 tools scoped strictly to the authenticated caller's company
 * and user ID (from `requireTenantContext()`, never from tool parameters).
 */
export function registerTools(
  server: McpServer,
  onResourceListChanged?: () => void,
): void {
  server.registerTool(
    "list_notes",
    {
      title: "List My Notes",
      description:
        "List note summaries (ID, title, category, creation timestamp) owned by the signed-in user inside their active company. " +
        "Does not return full note bodies or other users' notes — call get_note with an ID or read its note://{id} resource when details are needed.",
      inputSchema: ListNotesInputSchema,
      outputSchema: ListNotesOutputSchema,
      annotations: {
        title: "List My Notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ category, limit, cursor }) => {
      const tenant = requireTenantContext();
      const output = await listNotes(tenant, { category, limit, cursor });
      const filterText = category ? ` in category "${category}"` : "";
      const text =
        output.notes.length === 0
          ? `No personal notes found${filterText}. Use create_note to save a new account note.`
          : `Found ${output.notes.length} note(s)${filterText}${output.hasMore ? " (more available via nextCursor)" : ""}.`;

      return {
        content: [{ type: "text", text }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get My Note",
      description:
        "Retrieve the full title, category, body, URI, and creation timestamp of one note owned by the signed-in user by ID. " +
        "Returns a recoverable not-found error if the note does not exist or belongs to another user or company.",
      inputSchema: GetNoteInputSchema,
      outputSchema: GetNoteOutputSchema,
      annotations: {
        title: "Get My Note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const tenant = requireTenantContext();
      let note;
      try {
        note = await getNote(tenant, id);
      } catch {
        return toolError(
          `Note "${id}" is unreadable in storage. Verify its ID with list_notes or create a replacement note.`,
        );
      }

      if (!note) {
        return toolError(
          `Note "${id}" was not found for your account. Call list_notes to see your note IDs.`,
        );
      }

      const output = {
        id: note.id,
        uri: noteUri(note.id),
        title: note.title,
        category: note.category,
        body: note.body,
        createdAt: note.createdAt,
      };

      return {
        content: [
          {
            type: "text",
            text: `[${note.category}] ${note.title} (${output.uri})\nCreated: ${note.createdAt}\n\n${note.body}`,
          },
        ],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create Note",
      description:
        "Create and persist a new Stockroom account note owned by the signed-in user in their active company. " +
        "Publishes the note as a private note://{id} resource and returns its ID and URI.",
      inputSchema: CreateNoteInputSchema,
      outputSchema: CreateNoteOutputSchema,
      annotations: {
        title: "Create Note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body, category }) => {
      const tenant = requireTenantContext();
      const note = await createNote(tenant, { title, body, category });
      onResourceListChanged?.();

      const output = {
        id: note.id,
        uri: noteUri(note.id),
        title: note.title,
        category: note.category,
        createdAt: note.createdAt,
      };

      return {
        content: [
          {
            type: "text",
            text: `Created ${note.category} note "${note.title}" (ID: ${note.id}, Resource: ${output.uri}).`,
          },
        ],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete Note",
      description:
        "Permanently delete a note owned by the signed-in user by ID. Cannot delete another user's or company's notes. " +
        "Cannot be undone; returns a recoverable error if the note does not exist.",
      inputSchema: DeleteNoteInputSchema,
      outputSchema: DeleteNoteOutputSchema,
      annotations: {
        title: "Delete Note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const tenant = requireTenantContext();
      const removed = await deleteNote(tenant, id);
      if (!removed) {
        return toolError(
          `Cannot delete note "${id}" because it does not exist for your account. Call list_notes to check your notes.`,
        );
      }

      onResourceListChanged?.();

      const output = { deleted: true, id };
      return {
        content: [{ type: "text", text: `Permanently deleted note "${id}".` }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "List all members and their roles in the signed-in user's active company. " +
        "Admin-only: requires the 'admin' (or 'owner') role verified live from the auth database; members receive a 403 permission error.",
      inputSchema: ListCompanyMembersInputSchema,
      outputSchema: ListCompanyMembersOutputSchema,
      annotations: {
        title: "List Company Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const tenant = requireTenantContext();
      if (tenant.role !== "admin" && tenant.role !== "owner") {
        return toolError(
          `403 Forbidden: list_company_members requires the 'admin' role in your company. Your current role is '${tenant.role}'.`,
        );
      }

      const rows = await env.AUTH_DB.prepare(
        `SELECT m."userId" AS userId, m."role" AS role, m."createdAt" AS joinedAt, ` +
          `u."name" AS name, u."email" AS email, o."name" AS organizationName ` +
          `FROM "member" m ` +
          `JOIN "user" u ON u."id" = m."userId" ` +
          `JOIN "organization" o ON o."id" = m."organizationId" ` +
          `WHERE m."organizationId" = ?1 ` +
          `ORDER BY m."createdAt" ASC`,
      )
        .bind(tenant.orgId)
        .all<{
          userId: string;
          role: string;
          joinedAt: string;
          name: string;
          email: string;
          organizationName: string;
        }>();

      const orgName = rows.results[0]?.organizationName ?? tenant.orgId;
      const members = rows.results.map((r) => ({
        userId: r.userId,
        name: r.name,
        email: r.email,
        role: r.role,
        joinedAt: String(r.joinedAt),
      }));

      const output = {
        organizationId: tenant.orgId,
        organizationName: orgName,
        members,
      };

      const summaryLines = members.map(
        (m) => `- ${m.name} (${m.email}) — ${m.role}`,
      );

      return {
        content: [
          {
            type: "text",
            text: `Company "${orgName}" (${members.length} member(s)):\n${summaryLines.join("\n")}`,
          },
        ],
        structuredContent: output,
      };
    },
  );
}
