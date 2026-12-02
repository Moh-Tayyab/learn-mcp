import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NOTE_CATEGORIES } from "./notes-store.js";

const SummarizeNotesArgsSchema = z.object({
  tag: z
    .string()
    .trim()
    .max(64)
    .optional()
    .describe(
      `Optional category or keyword tag (${NOTE_CATEGORIES.join(", ")}, or customer/topic name) to focus the summary.`,
    ),
});

/** Register the Step 03 prompt template alongside Step 04's authenticated notes tools. */
export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize My Notes",
      description:
        "Prepare a structured weekly briefing of the signed-in user's Stockroom account notes, optionally filtered by tag.",
      argsSchema: SummarizeNotesArgsSchema,
    },
    ({ tag }) => {
      const normalizedTag = tag?.trim();
      const isCategory = normalizedTag
        ? (NOTE_CATEGORIES as readonly string[]).includes(normalizedTag)
        : false;

      const scopeLine = normalizedTag
        ? isCategory
          ? `Focus specifically on notes in the "${normalizedTag}" category (pass category="${normalizedTag}" when calling list_notes).`
          : `Focus specifically on notes related to "${normalizedTag}".`
        : "Include notes across all categories (call, follow_up, order, general).";

      return {
        description: normalizedTag
          ? `Summarize your account notes for "${normalizedTag}".`
          : "Summarize all your Stockroom account notes.",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "Prepare a concise sales briefing from my Stockroom account notes.",
                scopeLine,
                "",
                "How to gather the data:",
                "1. Inspect any `note://{id}` resources attached to this chat.",
                "2. Call `list_notes` (and `get_note` or `resources/read` on `note://{id}`) to load full details for my notes.",
                "",
                "Structure the summary under **Action Items & Follow-Ups**, **Orders & Quotes**, and **Recent Customer Calls**, citing each note's title and ID.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );
}
