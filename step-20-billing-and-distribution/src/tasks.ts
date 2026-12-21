import {
  CLIENT_CAPABILITIES_META_KEY_V2,
  type CancelTaskResultV2,
  type CreateTaskResultV2,
  type DetailedTaskV2,
  type GetTaskResultV2,
  type InputRequestsV2,
  InputResponsesV2Schema,
  TASKS_EXTENSION_ID_V2,
  type UpdateTaskResultV2,
  hasTaskClientCapabilityV2,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import {
  type JSONValue,
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { recordAuditEventInTx } from "./audit-queries.js";
import type { TenantRunner } from "./db.js";
import {
  type SalesReportRecord,
  getSalesReportForCaller,
  markSalesReportCancelledInTx,
} from "./report-queries.js";
import type { LargeScopeConfirmEventPayload } from "./sales-report-workflow.js";
import type { TenantContext } from "./tenant.js";

export interface TasksRuntimeDependencies {
  readonly getTenant: () => TenantContext;
  readonly getEnv: () => Env;
  readonly forTenant: TenantRunner;
}

const GetOrCancelTaskParamsSchema = z
  .object({
    taskId: z.string().trim().min(1).max(64),
  })
  .loose();

const UpdateTaskParamsSchema = z
  .object({
    taskId: z.string().trim().min(1).max(64),
    // On 2026-07-28, the SDK lifts retry-channel `inputResponses` onto `ctx.mcpReq.inputResponses`;
    // keep it optional here so both 2026 lifted metadata and direct param shapes pass cleanly.
    inputResponses: InputResponsesV2Schema.optional(),
  })
  .loose();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Determine whether the caller declared support for the 2026-07-28 MCP Tasks extension
 * (`extensions["io.modelcontextprotocol/tasks"]`), checking per-request envelope metadata
 * first and falling back to session-level client capabilities.
 */
export function clientSupportsMcpTasks(server: McpServer, ctx?: unknown): boolean {
  const ctxRecord = isPlainRecord(ctx) ? ctx : undefined;
  const mcpReq = isPlainRecord(ctxRecord?.mcpReq) ? ctxRecord.mcpReq : undefined;
  const envelope = isPlainRecord(mcpReq?.envelope) ? mcpReq.envelope : undefined;

  const candidates = [
    envelope?.[CLIENT_CAPABILITIES_META_KEY_V2],
    envelope?.clientCapabilities,
    server.server.getClientCapabilities(),
  ];

  for (const candidate of candidates) {
    if (!isPlainRecord(candidate)) continue;
    if (
      hasTaskClientCapabilityV2({
        _meta: {
          [CLIENT_CAPABILITIES_META_KEY_V2]: candidate,
        },
      })
    ) {
      return true;
    }
    const extensions = isPlainRecord(candidate.extensions) ? candidate.extensions : undefined;
    if (
      extensions &&
      Object.prototype.hasOwnProperty.call(extensions, TASKS_EXTENSION_ID_V2) &&
      isPlainRecord(extensions[TASKS_EXTENSION_ID_V2])
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Build consistent human-readable text + structured JSON for both completed MCP Tasks
 * (`CompletedTask.result`) and plain fallback tools (`get_report_status`).
 */
export function formatReportToolPayload(
  report: SalesReportRecord,
  workflowStatus?: { status: string; error?: string } | null,
): { text: string; structuredContent: Record<string, unknown> } {
  const summarySnippet = report.summary
    ? ` Summary (${report.periodStart}..${report.periodEnd}): ${report.summary.byMonth.length} month(s), ${report.summary.byProduct.length} product(s), ${report.summary.byCustomer.length} customer(s)${
        report.summary.byProduct[0]
          ? `; top product=${report.summary.byProduct[0].sku} (${report.currency} ${report.summary.byProduct[0].totalRevenue.toFixed(2)})`
          : ""
      }${
        report.summary.byCustomer[0]
          ? `; top customer=${report.summary.byCustomer[0].customerName} (${report.currency} ${report.summary.byCustomer[0].totalRevenue.toFixed(2)})`
          : ""
      }.`
    : "";

  const noteSuffix = report.failureReason
    ? ` Reason: ${report.failureReason}`
    : report.status === "awaiting_confirmation"
      ? ` Large-scope confirmation required (${report.estimatedOrders} estimated orders across ${report.estimatedPages} page(s)). Respond via tasks/update (or confirm_sales_report).`
      : report.status === "awaiting_approval"
        ? ` Ready for manager review via approve_report(reportId="${report.reportId}").`
        : "";

  const text =
    `Report ${report.reportId}: status=${report.status}, step=${report.currentStep}, ` +
    `pagesScanned=${report.pagesScanned}, orders=${report.totalOrders}, units=${report.totalUnits}, ` +
    `revenue=${report.currency} ${report.totalRevenue.toFixed(2)}.${summarySnippet}${noteSuffix}`;

  return {
    text,
    structuredContent: {
      report,
      workflowStatus: workflowStatus ?? null,
    },
  };
}

export function buildCreateTaskResultV2(report: SalesReportRecord): CreateTaskResultV2 {
  return {
    resultType: "task",
    taskId: report.reportId,
    status: "working",
    statusMessage:
      report.statusMessage ??
      `Started sales report task ${report.reportId} (${report.periodStart}..${report.periodEnd}).`,
    createdAt: report.createdAt,
    lastUpdatedAt: report.updatedAt,
    ttlMs: report.ttlMs,
    pollIntervalMs: 1500,
    _meta: {
      "stockroom/reportId": report.reportId,
      "stockroom/orgId": report.orgId,
      "stockroom/periodStart": report.periodStart,
      "stockroom/periodEnd": report.periodEnd,
    },
  };
}

export function buildTaskProgressMeta(
  report: SalesReportRecord,
  workflowStatus?: { status: string; error?: string } | null,
): Record<string, JSONValue> {
  return {
    "stockroom/progress": {
      orgId: report.orgId,
      reportId: report.reportId,
      internalStatus: report.status,
      currentStep: report.currentStep,
      pagesScanned: report.pagesScanned,
      totalPages: report.totalPages,
      estimatedOrders: report.estimatedOrders,
      estimatedPages: report.estimatedPages,
      totalOrders: report.totalOrders,
      totalUnits: report.totalUnits,
      totalRevenue: report.totalRevenue,
      currency: report.currency,
      periodStart: report.periodStart,
      periodEnd: report.periodEnd,
      requireManagerApproval: report.requireManagerApproval,
      workflowStatus: workflowStatus ? { ...workflowStatus } : null,
    },
  };
}

export function mapSalesReportToDetailedTask(
  report: SalesReportRecord,
  workflowStatus?: { status: string; error?: string } | null,
): DetailedTaskV2 {
  const base = {
    taskId: report.reportId,
    createdAt: report.createdAt,
    lastUpdatedAt: report.updatedAt,
    ttlMs: report.ttlMs,
  };

  if (report.status === "awaiting_confirmation" && report.inputRequests) {
    return {
      ...base,
      status: "input_required",
      statusMessage:
        report.statusMessage ??
        `Report ${report.reportId} spans > 1 year (~${report.estimatedOrders} order(s)) and requires confirmation via tasks/update.`,
      pollIntervalMs: 1500,
      inputRequests: report.inputRequests as unknown as InputRequestsV2,
    };
  }

  if (report.status === "published") {
    const payload = formatReportToolPayload(report, workflowStatus);
    return {
      ...base,
      status: "completed",
      statusMessage:
        report.statusMessage ??
        `Completed sales report ${report.reportId} (${report.totalOrders} orders, ${report.currency} ${report.totalRevenue.toFixed(2)}).`,
      result: {
        content: [{ type: "text", text: payload.text }],
        structuredContent: payload.structuredContent as unknown as JSONValue,
      } as unknown as Extract<DetailedTaskV2, { status: "completed" }>["result"],
    };
  }

  if (report.status === "cancelled") {
    return {
      ...base,
      status: "cancelled",
      statusMessage:
        report.statusMessage ??
        report.failureReason ??
        `Task ${report.reportId} was cancelled.`,
    };
  }

  if (report.status === "failed" || report.status === "refused") {
    return {
      ...base,
      status: "failed",
      statusMessage:
        report.statusMessage ??
        report.failureReason ??
        `Task ${report.reportId} ${report.status}.`,
      error: {
        code: -32000,
        message: report.failureReason ?? `Report ${report.reportId} ${report.status}.`,
      },
    };
  }

  const workingMessage =
    report.status === "awaiting_approval"
      ? report.statusMessage ??
        `Report ${report.reportId} scanned ${report.totalOrders} order(s) and is awaiting manager approval via approve_report.`
      : report.statusMessage ??
        `Running ${report.currentStep} (${report.pagesScanned}/${report.totalPages || "?"} page(s), ${report.totalOrders} order(s))...`;

  return {
    ...base,
    status: "working",
    statusMessage: workingMessage,
    pollIntervalMs: 1500,
  };
}

async function readLiveWorkflowStatus(
  env: Env,
  workflowInstanceId: string,
): Promise<{ status: string; error?: string } | null> {
  if (!env.SALES_REPORT_WORKFLOW?.get) return null;
  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(workflowInstanceId);
    const raw = await instance.status();
    return {
      status: raw.status,
      ...(raw.error ? { error: raw.error.message } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Shared company-scoped + starter-enforced confirmation handler used by `tasks/update`
 * and plain non-Tasks fallback confirmation tools.
 */
export async function submitLargeScopeConfirmation(input: {
  env: Env;
  forTenant: TenantRunner;
  tenant: TenantContext;
  reportId: string;
  inputResponses: Record<string, unknown>;
}): Promise<{ report: SalesReportRecord; confirmed: boolean; action: "accept" | "decline" | "cancel" }> {
  const report = await input.forTenant(input.tenant, (tx) =>
    getSalesReportForCaller(tx, input.tenant, input.reportId),
  );
  if (!report) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${input.reportId}" was not found for your company.`,
    );
  }

  if (report.startedByUserId !== input.tenant.userId) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Only the user who started task "${report.reportId}" may answer its confirmation prompt.`,
    );
  }

  if (report.status !== "awaiting_confirmation") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${report.reportId}" is in status "${report.status}" and is not waiting for input.`,
    );
  }

  const expectedKey = report.inputRequestKey ?? "confirm_large_scope";
  const responseEntry = input.inputResponses[expectedKey];
  if (!isPlainRecord(responseEntry) || typeof responseEntry.action !== "string") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${report.reportId}" expects an elicitation response under inputResponses["${expectedKey}"].`,
    );
  }

  const action = responseEntry.action;
  if (action !== "accept" && action !== "decline" && action !== "cancel") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Unsupported elicitation action "${action}" for task "${report.reportId}".`,
    );
  }

  const content = isPlainRecord(responseEntry.content) ? responseEntry.content : undefined;
  if (action === "accept" && typeof content?.confirm !== "boolean") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Accepted response for "${expectedKey}" must include boolean content.confirm.`,
    );
  }

  const confirmed = action === "accept" && content?.confirm === true;
  const note = typeof content?.note === "string" ? content.note.trim().slice(0, 280) : null;

  if (!input.env.SALES_REPORT_WORKFLOW?.get) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Workflow binding SALES_REPORT_WORKFLOW is unavailable.",
    );
  }

  const payload: LargeScopeConfirmEventPayload = {
    confirmed,
    responderUserId: input.tenant.userId,
    responderOrgId: input.tenant.orgId,
    action,
    note: note || null,
    rawInputResponseJson: JSON.stringify({ [expectedKey]: responseEntry }),
    respondedAt: new Date().toISOString(),
  };

  const instance = await input.env.SALES_REPORT_WORKFLOW.get(report.workflowInstanceId);
  await instance.sendEvent({
    type: "large-scope-confirm",
    payload,
  });

  return { report, confirmed, action };
}

/**
 * Shared company-scoped cancellation handler used by `tasks/cancel` and plain fallback tools.
 * Terminates the underlying Cloudflare Workflow instance before persisting `status = 'cancelled'`.
 */
export async function cancelSalesReportTask(input: {
  env: Env;
  forTenant: TenantRunner;
  tenant: TenantContext;
  reportId: string;
  reason?: string;
  auditRequestId?: string;
}): Promise<SalesReportRecord> {
  const report = await input.forTenant(input.tenant, (tx) =>
    getSalesReportForCaller(tx, input.tenant, input.reportId),
  );
  if (!report) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${input.reportId}" was not found for your company.`,
    );
  }

  if (report.isFinished) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Cannot cancel task "${report.reportId}" because it is already in terminal status "${report.status}".`,
    );
  }

  if (input.env.SALES_REPORT_WORKFLOW?.get) {
    try {
      const instance = await input.env.SALES_REPORT_WORKFLOW.get(report.workflowInstanceId);
      const wfStatus = await instance.status().catch(() => null);
      if (
        !wfStatus ||
        (wfStatus.status !== "complete" &&
          wfStatus.status !== "terminated" &&
          wfStatus.status !== "errored")
      ) {
        await instance.terminate();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/not_found|not found|terminated|complete/i.test(msg)) {
        throw err;
      }
    }
  }

  const cancelReason =
    input.reason ?? `Cancelled by ${input.tenant.userId} via tasks/cancel.`;
  const updated = await input.forTenant(input.tenant, async (tx) => {
    const cancelled = await markSalesReportCancelledInTx(tx, input.tenant.orgId, report.reportId, {
      reason: cancelReason,
    });
    await recordAuditEventInTx(tx, {
      orgId: input.tenant.orgId,
      actorUserId: input.tenant.userId,
      actorRole: input.tenant.role,
      toolName: input.auditRequestId ? "cancel_report" : "tasks/cancel",
      requestId: input.auditRequestId ?? report.requestId,
      outcome: "allowed",
      statusCode: 200,
    });
    return cancelled;
  });

  console.info(
    JSON.stringify({
      event: "sales_report_task_cancelled",
      orgId: input.tenant.orgId,
      userId: input.tenant.userId,
      requestId: report.requestId,
      taskId: report.reportId,
      workflowInstanceId: report.workflowInstanceId,
    }),
  );

  return updated ?? {
    ...report,
    status: "cancelled",
    currentStep: "cancelled",
    statusMessage: cancelReason,
    failureReason: cancelReason,
    isFinished: true,
  };
}

/**
 * Register the standard 2026-07-28 MCP Tasks capability (`io.modelcontextprotocol/tasks`)
 * and `tasks/get`, `tasks/update`, and `tasks/cancel` JSON-RPC handlers on the MCP Server.
 */
export function registerSalesTasksExtension(
  server: McpServer,
  deps: TasksRuntimeDependencies,
): void {
  const { getTenant, getEnv, forTenant } = deps;

  server.server.registerCapabilities({
    extensions: {
      [TASKS_EXTENSION_ID_V2]: {},
    },
  });

  server.server.setRequestHandler(
    "tasks/get",
    {
      params: GetOrCancelTaskParamsSchema,
      result: z.unknown(),
    },
    async (params): Promise<GetTaskResultV2> => {
      const tenant = getTenant();
      const env = getEnv();
      const report = await forTenant(tenant, (tx) =>
        getSalesReportForCaller(tx, tenant, params.taskId),
      );
      if (!report) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task "${params.taskId}" was not found for your company.`,
        );
      }

      const workflowStatus = await readLiveWorkflowStatus(env, report.workflowInstanceId);
      const detailed = mapSalesReportToDetailedTask(report, workflowStatus);
      return {
        resultType: "complete",
        ...detailed,
        _meta: buildTaskProgressMeta(report, workflowStatus),
      } as GetTaskResultV2;
    },
  );

  server.server.setRequestHandler(
    "tasks/update",
    {
      params: UpdateTaskParamsSchema,
      result: z.unknown(),
    },
    async (params, ctx): Promise<UpdateTaskResultV2> => {
      const tenant = getTenant();
      const env = getEnv();
      const rawResponses = ctx.mcpReq?.inputResponses ?? params.inputResponses;
      const parsedResponses = InputResponsesV2Schema.safeParse(rawResponses);
      if (!parsedResponses.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Invalid or missing inputResponses for tasks/update: ${parsedResponses.error.message}`,
        );
      }

      const { report, confirmed, action } = await submitLargeScopeConfirmation({
        env,
        forTenant,
        tenant,
        reportId: params.taskId,
        inputResponses: parsedResponses.data as Record<string, unknown>,
      });

      return {
        resultType: "complete",
        _meta: {
          "stockroom/taskId": report.reportId,
          "stockroom/confirmed": confirmed,
          "stockroom/action": action,
        },
      };
    },
  );

  server.server.setRequestHandler(
    "tasks/cancel",
    {
      params: GetOrCancelTaskParamsSchema,
      result: z.unknown(),
    },
    async (params): Promise<CancelTaskResultV2> => {
      const tenant = getTenant();
      const env = getEnv();
      const cancelled = await cancelSalesReportTask({
        env,
        forTenant,
        tenant,
        reportId: params.taskId,
      });

      return {
        resultType: "complete",
        _meta: {
          "stockroom/taskId": cancelled.reportId,
          "stockroom/status": cancelled.status,
        },
      };
    },
  );
}
