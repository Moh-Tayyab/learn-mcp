import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNeonDb, type DbExecutor } from "./db.js";
import {
  BUSINESS_QUESTIONS,
  BusinessQuestionSchema,
  COMPARISON_CHECKS,
  ComparisonCheckSchema,
  compareDesigns,
  describeSchema,
  runBusinessQuestion,
} from "./sales-queries.js";
import { requireTenantContext } from "./tenant.js";

const DescribeSchemaInputSchema = z.object({});

const AnswerBusinessQuestionInputSchema = z.object({
  question: BusinessQuestionSchema.describe(
    `Named sales analytics question to run via fixed parameterized SQL: ${BUSINESS_QUESTIONS.join(", ")}.`,
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .default(10)
    .describe("Maximum number of rows to return (1–25). Defaults to 10."),
});

const CompareDesignsInputSchema = z.object({
  check: ComparisonCheckSchema.default("all_anomalies").describe(
    `Which schema comparison to run between staging.flat_sales and the 3NF tables: ${COMPARISON_CHECKS.join(", ")}.`,
  ),
});

function formatRowsAsText(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return "(0 rows returned)";
  const keys = Object.keys(rows[0] ?? {});
  const lines = rows.map((row) =>
    keys.map((k) => `${k}: ${String(row[k] ?? "")}`).join(" | "),
  );
  return lines.join("\n");
}

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Register Step 05's three read-only Neon Postgres sales tools.
 *
 * Every data query binds `orgId` solely from `requireTenantContext()`, never from tool input,
 * and uses fixed parameterized SQL statements (never model-generated SQL).
 */
export function registerTools(
  server: McpServer,
  resolveDb: () => DbExecutor = () => createNeonDb(env.DATABASE_URL),
): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Database Schema",
      description:
        "Inspect Stockroom's normalized 3NF sales tables (categories, customers, products, orders, order_items) " +
        "including columns, types, composite org_id keys, foreign keys, and 1NF/2NF/3NF design notes. " +
        "Use this before answering schema-design questions.",
      inputSchema: DescribeSchemaInputSchema,
      annotations: {
        title: "Describe Sales Database Schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      requireTenantContext();
      let schemaInfo;
      try {
        schemaInfo = await describeSchema(resolveDb());
      } catch (err) {
        return toolError(
          `Database unavailable while reading schema: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const byTable = new Map<string, string[]>();
      for (const col of schemaInfo.columns) {
        const list = byTable.get(col.table_name) ?? [];
        list.push(
          `${col.column_name} (${col.data_type}${col.is_nullable === "NO" ? ", NOT NULL" : ""})`,
        );
        byTable.set(col.table_name, list);
      }

      const constraintLines = schemaInfo.constraints.map(
        (c) => `- ${c.table_name}: ${c.constraint_type} (${c.columns ?? ""})`,
      );

      const tableSections = schemaInfo.tables.map(
        (t) => `### public.${t}\n${(byTable.get(t) ?? []).join(", ")}`,
      );

      const textSummary = [
        "Stockroom 3NF Sales Schema (Neon Postgres):",
        "",
        ...tableSections,
        "",
        "Key & Tenant Isolation Constraints:",
        ...constraintLines,
        "",
        `Copy on purpose: ${schemaInfo.normalizationNotes.copyOnPurpose}`,
      ].join("\n");

      return {
        content: [{ type: "text", text: textSummary }],
        structuredContent: schemaInfo,
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description:
        "Run one of 10 fixed, parameterized read-only SQL queries against the normalized 3NF sales tables for your active company " +
        "(monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, order_status_breakdown, " +
        "average_order_value, price_history_drift, repeat_vs_single_customers, unpurchased_catalog). " +
        "Never executes arbitrary SQL.",
      inputSchema: AnswerBusinessQuestionInputSchema,
      annotations: {
        title: "Answer Sales Business Question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      const tenant = requireTenantContext();
      let result;
      try {
        result = await runBusinessQuestion(
          resolveDb(),
          tenant.orgId,
          question,
          limit,
        );
      } catch (err) {
        return toolError(
          `Failed to run "${question}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const body =
        result.rows.length === 0
          ? `No matching sales rows found for company "${tenant.orgId}". Run \`npm run db:seed\` in step-05-relational-databases/ to load Stockroom's sample dataset into your company.`
          : formatRowsAsText(result.rows);

      const textSummary = [
        `${result.title} (${result.rowCount} row(s))`,
        result.summary,
        "",
        body,
      ].join("\n");

      return {
        content: [{ type: "text", text: textSummary }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat Spreadsheet vs 3NF Design",
      description:
        "Run side-by-side read-only queries against staging.flat_sales (the unnormalized spreadsheet) and the normalized 3NF tables " +
        "for your active company to expose concrete anomalies: conflicting customer cities (Karachi vs Hyderabad for Karachi Foods), " +
        "comma-separated 1NF multi-product rows, and category name drift.",
      inputSchema: CompareDesignsInputSchema,
      annotations: {
        title: "Compare Flat Spreadsheet vs 3NF Design",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ check }) => {
      const tenant = requireTenantContext();
      let comparison;
      try {
        comparison = await compareDesigns(resolveDb(), tenant.orgId, check);
      } catch (err) {
        return toolError(
          `Comparison query failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const emptyNotice =
        comparison.counts.stagingFlatRows === 0 &&
        comparison.counts.normalizedOrders === 0
          ? `\nNo sales or staging rows found for company "${tenant.orgId}". Run \`npm run db:seed\` to seed this company.`
          : "";

      const lines = [
        `Design Comparison (${comparison.check}) for company ${tenant.orgId}:`,
        `- staging.flat_sales rows: ${comparison.counts.stagingFlatRows}`,
        `- 3NF orders: ${comparison.counts.normalizedOrders}, order_items: ${comparison.counts.normalizedOrderItems}`,
      ];

      if (comparison.customerCityConflicts.flatConflicts.length > 0) {
        lines.push(
          "",
          "Customer City Conflicts in staging.flat_sales:",
          formatRowsAsText(comparison.customerCityConflicts.flatConflicts),
          "",
          "Canonical 3NF customers table:",
          formatRowsAsText(comparison.customerCityConflicts.normalizedCustomers),
        );
      }

      if (comparison.bundleLineRevenue.flatBundleRows.length > 0) {
        lines.push(
          "",
          "1NF Multi-Product Bundle Rows in staging.flat_sales:",
          formatRowsAsText(comparison.bundleLineRevenue.flatBundleRows),
          "",
          "Normalized 3NF order_items rows for those orders:",
          formatRowsAsText(comparison.bundleLineRevenue.normalizedSplitLines),
        );
      }

      if (comparison.categoryLabelDrift.flatDrift.length > 0) {
        lines.push(
          "",
          "Category Name Drift in staging.flat_sales:",
          formatRowsAsText(comparison.categoryLabelDrift.flatDrift),
          "",
          "Canonical 3NF categories table:",
          formatRowsAsText(comparison.categoryLabelDrift.normalizedCategories),
        );
      }

      return {
        content: [{ type: "text", text: `${lines.join("\n")}${emptyNotice}` }],
        structuredContent: comparison,
      };
    },
  );
}
