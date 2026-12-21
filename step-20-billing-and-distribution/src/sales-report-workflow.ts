import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowSleepDuration,
  type WorkflowStep,
  type WorkflowTimeoutDuration,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { recordAuditEventInTx } from "./audit-queries.js";
import { calculateSharePercent, isSubscriptionActive } from "./billing-constants.js";
import { getCompanyPlanAndSubscriptionInTx } from "./billing-queries.js";
import { type CreateTenantRouterOptions, createTenantRouter } from "./db.js";
import { getEnvironmentResourceNames } from "./event-constants.js";
import { logStructuredEvent, withSpan } from "./observability.js";
import {
  type SalesReportCursor,
  type SalesReportPageAggregate,
  type SalesReportSummary,
  estimateSalesReportScopeInTx,
  initSalesReportInTx,
  markSalesReportCancelledInTx,
  markSalesReportFailedInTx,
  markSalesReportPublishedInTx,
  markSalesReportRefusedInTx,
  mergeSalesReportPages,
  recordLargeScopeConfirmationInTx,
  recordReportStepPhaseInTx,
  saveSalesReportSummaryInTx,
  scanSalesReportOrdersPageInTx,
  setReportAwaitingConfirmationInTx,
} from "./report-queries.js";
import { createServiceActorContext, safeErrorMessage } from "./security.js";
import {
  type TenantEnvelope,
  isAdminRole,
  resolveLiveTenantContext,
  resolveOrgRoutingInfo,
} from "./tenant.js";

export interface SalesReportWorkflowParams {
  readonly reportId: string;
  readonly envelope: TenantEnvelope;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly pageSize: number;
  readonly approvalTimeout?: WorkflowTimeoutDuration | number;
  readonly largeScopeConfirmTimeout?: WorkflowTimeoutDuration | number;
  readonly prePublishDelaySeconds?: number;
  readonly requireManagerApproval?: boolean;
  readonly confirmLargeScope?: boolean;
  readonly ttlMs?: number;
}

export interface ReportApprovalEventPayload {
  readonly approved: boolean;
  readonly approverUserId: string;
  readonly note?: string | null;
  readonly approvedAt: string;
}

export interface LargeScopeConfirmEventPayload {
  readonly confirmed: boolean;
  readonly responderUserId: string;
  readonly responderOrgId: string;
  readonly action: "accept" | "decline" | "cancel";
  readonly note?: string | null;
  readonly rawInputResponseJson?: string | null;
  readonly respondedAt: string;
}

export interface SalesReportWorkflowOutput {
  readonly reportId: string;
  readonly orgId: string;
  readonly status: "published" | "refused" | "failed" | "cancelled";
  readonly pagesScanned: number;
  readonly totalOrders: number;
  readonly totalRevenue: number;
  readonly reason?: string;
}

type PageScanStepOutput = {
  readonly refused: boolean;
  readonly reason: string | null;
  readonly aggregate: SalesReportPageAggregate | null;
};

const DEFAULT_STEP_CONFIG = {
  retries: {
    limit: 3,
    delay: "2 seconds",
    backoff: "exponential",
  },
  timeout: "2 minutes",
} as const;

const MAX_SCAN_PAGES = 200;

let testRouterOptions: CreateTenantRouterOptions | undefined;

/**
 * Registers an in-memory/test tenant DB router inside Vitest's `workerd` isolate
 * so Cloudflare Workflows tests execute without external PostgreSQL sockets.
 */
export function setWorkflowRouterOptionsForTests(options?: CreateTenantRouterOptions): void {
  testRouterOptions = options;
}

function buildLargeScopeInputRequests(input: {
  periodStart: string;
  periodEnd: string;
  estimatedOrders: number;
  estimatedPages: number;
  monthlyReportLimit?: number;
  planName?: string;
}): {
  key: string;
  message: string;
  inputRequests: Record<string, unknown>;
} {
  const startMs = Date.parse(`${input.periodStart}T00:00:00Z`);
  const endMs = Date.parse(`${input.periodEnd}T00:00:00Z`);
  const spanDays = Math.max(0, Math.round((endMs - startMs) / 86_400_000));
  const quotaNote =
    input.monthlyReportLimit && input.monthlyReportLimit > 0
      ? ` This run uses 1 of ${input.monthlyReportLimit} monthly report(s) (${calculateSharePercent(1, input.monthlyReportLimit)}% of ${input.planName ?? "current"} plan limit).`
      : "";
  const message =
    `This sales report covers ${spanDays} days (${input.periodStart}..${input.periodEnd}), ` +
    `exceeding the 1-year single-pass threshold (~${input.estimatedOrders} non-cancelled order(s) ` +
    `across ${input.estimatedPages} page(s)).${quotaNote} Confirm before scanning.`;

  return {
    key: "confirm_large_scope",
    message,
    inputRequests: {
      confirm_large_scope: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message,
          requestedSchema: {
            type: "object",
            properties: {
              confirm: {
                type: "boolean",
                title: "Confirm multi-year report scan",
                description: "Set true to continue scanning all matching company orders.",
              },
              note: {
                type: "string",
                title: "Optional note",
                maxLength: 280,
              },
            },
            required: ["confirm"],
          },
        },
      },
    },
  };
}

/**
 * Durable multi-stage sales report workflow backed by Cloudflare Workflows and exposed
 * both through the standard MCP Tasks extension (`io.modelcontextprotocol/tasks`) and
 * through plain fallback tools (`start_sales_report`, `get_report_status`, `approve_report`).
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportWorkflowParams
> {
  override async run(
    event: WorkflowEvent<SalesReportWorkflowParams>,
    step: WorkflowStep,
  ): Promise<SalesReportWorkflowOutput> {
    const params = event.payload;
    const { reportId, envelope, periodStart, periodEnd, pageSize } = params;
    const approvalTimeout = params.approvalTimeout ?? "24 hours";
    const largeScopeConfirmTimeout = params.largeScopeConfirmTimeout ?? "24 hours";
    const prePublishDelaySeconds = Math.max(0, Math.min(60, params.prePublishDelaySeconds ?? 2));
    const requireManagerApproval = params.requireManagerApproval ?? true;
    const confirmLargeScope = params.confirmLargeScope ?? false;
    const ttlMs = params.ttlMs ?? 86_400_000;
    const forTenant = createTenantRouter(this.env, testRouterOptions);

    const startedAt = Date.now();
    const { salesReportWorkflow } = getEnvironmentResourceNames(this.env.APP_ENV);
    return withSpan(
      "workflow.sales_report.run",
      {
        "workflow.name": salesReportWorkflow,
        "workflow.instance_id": event.instanceId,
        "tenant.org_id": envelope.orgId,
        "mcp.request_id": envelope.requestId,
        "report.id": reportId,
      },
      async () => {
        const recordRefusal = async (reason: string, approvedByUserId?: string | null, note?: string | null) => {
          const routing = await resolveOrgRoutingInfo(this.env.AUTH_DB, envelope.orgId);
          if (routing) {
            const serviceCtx = createServiceActorContext(routing, "workflow-refusal");
            await forTenant(serviceCtx, async (tx) => {
              await markSalesReportRefusedInTx(tx, envelope.orgId, reportId, {
                reason,
                currentStep: "refused",
                approvedByUserId: approvedByUserId ?? null,
                approvalNote: note ?? null,
              });
              await recordAuditEventInTx(tx, {
                orgId: envelope.orgId,
                actorUserId: serviceCtx.userId,
                actorRole: serviceCtx.role,
                actorType: serviceCtx.actorType,
                toolName: "workflow:sales_report",
                requestId: envelope.requestId,
                outcome: "denied",
                statusCode: 403,
                reasonCode: "workflow_authority_or_approval_refused",
              });
            });
          }
          logStructuredEvent("warn", {
            event: "sales_report_refused",
            component: "workflow-sales-report",
            workflow: salesReportWorkflow,
            orgId: envelope.orgId,
            userId: envelope.userId,
            requestId: envelope.requestId,
            durationMs: Date.now() - startedAt,
            outcome: "denied",
            statusCode: 403,
            reasonCode: reason,
            detail: reportId,
          });
        };

        const recordCancellation = async (
          reason: string,
          inputResponse?: Record<string, unknown> | null,
        ) => {
          const routing = await resolveOrgRoutingInfo(this.env.AUTH_DB, envelope.orgId);
          if (routing) {
            const serviceCtx = createServiceActorContext(routing, "workflow-refusal");
            await forTenant(serviceCtx, async (tx) => {
              await markSalesReportCancelledInTx(tx, envelope.orgId, reportId, {
                reason,
                inputResponse: inputResponse ?? null,
              });
              await recordAuditEventInTx(tx, {
                orgId: envelope.orgId,
                actorUserId: serviceCtx.userId,
                actorRole: serviceCtx.role,
                actorType: serviceCtx.actorType,
                toolName: "workflow:sales_report",
                requestId: envelope.requestId,
                outcome: "denied",
                statusCode: 403,
                reasonCode: "workflow_cancelled_or_declined",
              });
            });
          }
          logStructuredEvent("warn", {
            event: "sales_report_cancelled",
            component: "workflow-sales-report",
            workflow: salesReportWorkflow,
            orgId: envelope.orgId,
            userId: envelope.userId,
            requestId: envelope.requestId,
            durationMs: Date.now() - startedAt,
            outcome: "cancelled",
            reasonCode: reason,
            detail: reportId,
          });
        };

        const recordFailure = async (reason: string, stepName: string) => {
          try {
            const routing = await resolveOrgRoutingInfo(this.env.AUTH_DB, envelope.orgId);
            if (routing) {
              await forTenant(
                {
                  orgId: routing.orgId,
                  userId: envelope.userId,
                  role: "service",
                  tier: routing.tier,
                  dbBinding: routing.dbBinding,
                },
                (tx) =>
                  markSalesReportFailedInTx(tx, envelope.orgId, reportId, {
                    reason,
                    currentStep: stepName,
                  }),
              );
            }
          } catch (persistErr) {
            logStructuredEvent("error", {
              event: "sales_report_failure_persist_error",
              component: "workflow-sales-report",
              workflow: salesReportWorkflow,
              orgId: envelope.orgId,
              requestId: envelope.requestId,
              outcome: "error",
              errorType: persistErr instanceof Error ? persistErr.name : "WorkflowPersistError",
              detail: `${reportId}: ${persistErr instanceof Error ? persistErr.message : String(persistErr)}`,
            });
          }
        };

    let pages: SalesReportPageAggregate[] = [];
    let summary: SalesReportSummary | null = null;
    let currentStepName = "resolve-tenant-and-init";

    try {
      const initResult = await step.do(
        "resolve-tenant-and-init",
        DEFAULT_STEP_CONFIG,
        async () => {
          const starter = await resolveLiveTenantContext(
            this.env.AUTH_DB,
            envelope.orgId,
            envelope.userId,
          );
          if (!starter) {
            const reason = `Report refused: starter ${envelope.userId} is no longer an active member of company ${envelope.orgId}.`;
            await recordRefusal(reason);
            return { refused: true as const, reason, currency: "PKR" };
          }

          const record = await forTenant(starter, (tx) =>
            initSalesReportInTx(tx, starter, {
              reportId,
              workflowInstanceId: event.instanceId,
              requestId: envelope.requestId,
              periodStart,
              periodEnd,
              currentStep: "resolve-tenant-and-init",
              requireManagerApproval,
              ttlMs,
            }),
          );

          console.info(
            JSON.stringify({
              event: "sales_report_initialized",
              workflowInstanceId: event.instanceId,
              orgId: envelope.orgId,
              userId: envelope.userId,
              requestId: envelope.requestId,
              reportId,
              periodStart,
              periodEnd,
              pageSize,
              confirmLargeScope,
              requireManagerApproval,
            }),
          );

          return {
            refused: false as const,
            reason: undefined,
            currency: record.currency,
          };
        },
      );

      if (initResult.refused) {
        return {
          reportId,
          orgId: envelope.orgId,
          status: "refused",
          pagesScanned: 0,
          totalOrders: 0,
          totalRevenue: 0,
          reason: initResult.reason,
        };
      }

      currentStepName = "estimate-report-scope";
      const scopeResult = await step.do(
        "estimate-report-scope",
        DEFAULT_STEP_CONFIG,
        async () => {
          const starter = await resolveLiveTenantContext(
            this.env.AUTH_DB,
            envelope.orgId,
            envelope.userId,
          );
          if (!starter) {
            const reason = `Report refused before scope estimation: starter ${envelope.userId} is no longer an active member of company ${envelope.orgId}.`;
            await recordRefusal(reason);
            return {
              refused: true as const,
              reason,
              estimatedOrders: 0,
              estimatedPages: 0,
            };
          }

          const estimate = await forTenant(starter, (tx) =>
            estimateSalesReportScopeInTx(tx, starter, {
              reportId,
              periodStart,
              periodEnd,
              pageSize,
            }),
          );

          return {
            refused: false as const,
            reason: undefined,
            estimatedOrders: estimate.estimatedOrders,
            estimatedPages: estimate.estimatedPages,
          };
        },
      );

      if (scopeResult.refused) {
        return {
          reportId,
          orgId: envelope.orgId,
          status: "refused",
          pagesScanned: 0,
          totalOrders: 0,
          totalRevenue: 0,
          reason: scopeResult.reason,
        };
      }

      if (confirmLargeScope) {
        currentStepName = "prepare-large-scope-confirmation";
        await step.do(
          "prepare-large-scope-confirmation",
          DEFAULT_STEP_CONFIG,
          async () => {
            const routing = await resolveOrgRoutingInfo(this.env.AUTH_DB, envelope.orgId);
            if (!routing) {
              throw new NonRetryableError(`Unknown company ${envelope.orgId}.`);
            }
            const billingForPrompt = await forTenant(
              {
                orgId: routing.orgId,
                userId: envelope.userId,
                role: "service",
                tier: routing.tier,
                dbBinding: routing.dbBinding,
              },
              (tx) => getCompanyPlanAndSubscriptionInTx(tx, envelope.orgId),
            );
            const promptPayload = buildLargeScopeInputRequests({
              periodStart,
              periodEnd,
              estimatedOrders: scopeResult.estimatedOrders,
              estimatedPages: scopeResult.estimatedPages,
              monthlyReportLimit: billingForPrompt.plan.monthlyReports,
              planName: billingForPrompt.plan.displayName,
            });
            await forTenant(
              {
                orgId: routing.orgId,
                userId: envelope.userId,
                role: "service",
                tier: routing.tier,
                dbBinding: routing.dbBinding,
              },
              (tx) =>
                setReportAwaitingConfirmationInTx(tx, envelope.orgId, reportId, {
                  statusMessage: promptPayload.message,
                  inputRequestKey: promptPayload.key,
                  inputRequests: promptPayload.inputRequests,
                }),
            );
            console.info(
              JSON.stringify({
                event: "sales_report_input_required",
                workflowInstanceId: event.instanceId,
                orgId: envelope.orgId,
                starterUserId: envelope.userId,
                reportId,
                estimatedOrders: scopeResult.estimatedOrders,
                estimatedPages: scopeResult.estimatedPages,
              }),
            );
          },
        );

        currentStepName = "wait-for-large-scope-confirm";
        const confirmEvent = await step.waitForEvent<LargeScopeConfirmEventPayload>(
          "wait-for-large-scope-confirm",
          {
            type: "large-scope-confirm",
            timeout: largeScopeConfirmTimeout,
          },
        );

        currentStepName = "verify-starter-and-large-scope-confirm";
        const confirmCheck = await step.do(
          "verify-starter-and-large-scope-confirm",
          DEFAULT_STEP_CONFIG,
          async () => {
            const parsedInputResponse = confirmEvent.payload.rawInputResponseJson
              ? (JSON.parse(confirmEvent.payload.rawInputResponseJson) as Record<string, unknown>)
              : null;

            const starterLive = await resolveLiveTenantContext(
              this.env.AUTH_DB,
              envelope.orgId,
              envelope.userId,
            );
            if (!starterLive) {
              const reason =
                `Task cancelled after confirmation wait: starter ${envelope.userId} ` +
                `is no longer an active member of company ${envelope.orgId}.`;
              await recordCancellation(reason, parsedInputResponse);
              return { cancelled: true as const, reason };
            }

            if (
              confirmEvent.payload.responderOrgId !== envelope.orgId ||
              confirmEvent.payload.responderUserId !== envelope.userId
            ) {
              const reason =
                `Task cancelled: confirmation response identity mismatch (expected ${envelope.userId} in ${envelope.orgId}).`;
              await recordCancellation(reason, parsedInputResponse);
              return { cancelled: true as const, reason };
            }

            if (!confirmEvent.payload.confirmed || confirmEvent.payload.action !== "accept") {
              const noteSuffix = confirmEvent.payload.note
                ? `: ${confirmEvent.payload.note}`
                : ".";
              const actionVerb =
                confirmEvent.payload.action === "decline"
                  ? "declined"
                  : confirmEvent.payload.action === "cancel"
                    ? "cancelled"
                    : `${confirmEvent.payload.action}ed`;
              const reason =
                `Large-scope report (${periodStart}..${periodEnd}) was ${actionVerb} by caller ${envelope.userId}${noteSuffix}`;
              await recordCancellation(reason, parsedInputResponse);
              return { cancelled: true as const, reason };
            }

            await forTenant(starterLive, (tx) =>
              recordLargeScopeConfirmationInTx(tx, envelope.orgId, reportId, {
                statusMessage: `Large-scope confirmation accepted; scanning ${scopeResult.estimatedOrders} order(s)...`,
                inputResponse: parsedInputResponse ?? { confirmed: true },
              }),
            );

            return { cancelled: false as const, reason: undefined };
          },
        );

        if (confirmCheck.cancelled) {
          return {
            reportId,
            orgId: envelope.orgId,
            status: "cancelled",
            pagesScanned: 0,
            totalOrders: 0,
            totalRevenue: 0,
            reason: confirmCheck.reason,
          };
        }
      }

      let cursor: SalesReportCursor | null = null;
      let hasMore = true;
      let pageNumber = 1;
      let runningOrders = 0;
      let runningUnits = 0;
      let runningRevenue = 0;

      while (hasMore) {
        if (pageNumber > MAX_SCAN_PAGES) {
          throw new NonRetryableError(
            `Exceeded maximum report scan limit of ${MAX_SCAN_PAGES} pages.`,
          );
        }

        const stepName = `scan-orders-page-${pageNumber}`;
        currentStepName = stepName;
        const afterCursor: SalesReportCursor | null = cursor;
        const priorTotals = {
          totalOrders: runningOrders,
          totalUnits: runningUnits,
          totalRevenue: runningRevenue,
        };

        const stepOut = await step.do<PageScanStepOutput>(
          stepName,
          DEFAULT_STEP_CONFIG,
          async (): Promise<PageScanStepOutput> => {
            const starterLive = await resolveLiveTenantContext(
              this.env.AUTH_DB,
              envelope.orgId,
              envelope.userId,
            );
            if (!starterLive) {
              const reason = `Report refused during scan: starter ${envelope.userId} is no longer an active member of company ${envelope.orgId}.`;
              await recordRefusal(reason);
              return { refused: true, reason, aggregate: null };
            }

            const billing = await forTenant(starterLive, (tx) =>
              getCompanyPlanAndSubscriptionInTx(tx, envelope.orgId),
            );
            if (!isSubscriptionActive(billing.subscription.status)) {
              const reason = `Report refused during scan: company ${envelope.orgId} subscription status is "${billing.subscription.status}" (plan "${billing.plan.planId}").`;
              await recordRefusal(reason);
              return { refused: true, reason, aggregate: null };
            }

            const aggregate = await forTenant(starterLive, (tx) =>
              scanSalesReportOrdersPageInTx(tx, starterLive, {
                reportId,
                periodStart,
                periodEnd,
                pageNumber,
                pageSize,
                afterCursor,
                priorTotals,
              }),
            );

            return { refused: false, reason: null, aggregate };
          },
        );

        if (stepOut.refused || !stepOut.aggregate) {
          return {
            reportId,
            orgId: envelope.orgId,
            status: "refused",
            pagesScanned: pages.length,
            totalOrders: runningOrders,
            totalRevenue: runningRevenue,
            reason: stepOut.reason ?? undefined,
          };
        }

        pages.push(stepOut.aggregate);
        runningOrders += stepOut.aggregate.orderCount;
        runningUnits += stepOut.aggregate.totalUnits;
        runningRevenue = Math.round((runningRevenue + stepOut.aggregate.totalRevenue) * 100) / 100;
        cursor = stepOut.aggregate.nextCursor;
        hasMore = stepOut.aggregate.hasMore;
        pageNumber += 1;
      }

      currentStepName = "compute-and-save-summary";
      const summaryStep = await step.do(
        "compute-and-save-summary",
        DEFAULT_STEP_CONFIG,
        async () => {
          const starter = await resolveLiveTenantContext(
            this.env.AUTH_DB,
            envelope.orgId,
            envelope.userId,
          );
          if (!starter) {
            const reason = `Report refused before summary save: starter ${envelope.userId} is no longer an active member of company ${envelope.orgId}.`;
            await recordRefusal(reason);
            return { refused: true as const, reason, summary: null };
          }

          const computed = mergeSalesReportPages(pages, {
            currency: initResult.currency,
            periodStart,
            periodEnd,
          });

          await forTenant(starter, (tx) =>
            saveSalesReportSummaryInTx(tx, starter, {
              reportId,
              pagesScanned: pages.length,
              summary: computed,
              requireManagerApproval,
            }),
          );

          console.info(
            JSON.stringify({
              event: requireManagerApproval
                ? "sales_report_awaiting_approval"
                : "sales_report_summary_ready",
              workflowInstanceId: event.instanceId,
              orgId: envelope.orgId,
              reportId,
              pagesScanned: pages.length,
              totalOrders: computed.totalOrders,
              totalRevenue: computed.totalRevenue,
            }),
          );

          return { refused: false as const, reason: undefined, summary: computed };
        },
      );

      if (summaryStep.refused || !summaryStep.summary) {
        return {
          reportId,
          orgId: envelope.orgId,
          status: "refused",
          pagesScanned: pages.length,
          totalOrders: runningOrders,
          totalRevenue: runningRevenue,
          reason: summaryStep.reason,
        };
      }

      summary = summaryStep.summary;

      if (!requireManagerApproval) {
        if (prePublishDelaySeconds > 0) {
          currentStepName = "pre-publish-settlement";
          await step.sleep(
            "pre-publish-settlement",
            `${prePublishDelaySeconds} seconds` as WorkflowSleepDuration,
          );
        }

        currentStepName = "verify-authority-and-publish";
        return await step.do(
          "verify-authority-and-publish",
          DEFAULT_STEP_CONFIG,
          async (): Promise<SalesReportWorkflowOutput> => {
            const starterLive = await resolveLiveTenantContext(
              this.env.AUTH_DB,
              envelope.orgId,
              envelope.userId,
            );
            if (!starterLive) {
              const reason = `Task cancelled before completion: starter ${envelope.userId} is no longer an active member of company ${envelope.orgId}.`;
              await recordCancellation(reason);
              return {
                reportId,
                orgId: envelope.orgId,
                status: "cancelled",
                pagesScanned: pages.length,
                totalOrders: summary!.totalOrders,
                totalRevenue: summary!.totalRevenue,
                reason,
              };
            }

            const billingAtPublish = await forTenant(starterLive, (tx) =>
              getCompanyPlanAndSubscriptionInTx(tx, envelope.orgId),
            );
            if (!isSubscriptionActive(billingAtPublish.subscription.status)) {
              const reason = `Publication refused: company ${envelope.orgId} subscription status is "${billingAtPublish.subscription.status}" (plan "${billingAtPublish.plan.planId}").`;
              await recordRefusal(reason);
              return {
                reportId,
                orgId: envelope.orgId,
                status: "refused",
                pagesScanned: pages.length,
                totalOrders: summary!.totalOrders,
                totalRevenue: summary!.totalRevenue,
                reason,
              };
            }

            const statusMessage =
              `Completed sales report ${periodStart}..${periodEnd}: ${summary!.totalOrders} order(s), ` +
              `${summary!.totalUnits} unit(s), ${summary!.currency} ${summary!.totalRevenue.toFixed(2)}.`;
            await forTenant(starterLive, (tx) =>
              markSalesReportPublishedInTx(tx, envelope.orgId, reportId, {
                approvedByUserId: null,
                approvalNote: null,
                approvedAt: null,
                statusMessage,
              }),
            );

            console.info(
              JSON.stringify({
                event: "sales_report_completed",
                workflowInstanceId: event.instanceId,
                orgId: envelope.orgId,
                starterUserId: starterLive.userId,
                reportId,
                pagesScanned: pages.length,
                totalOrders: summary!.totalOrders,
                totalRevenue: summary!.totalRevenue,
              }),
            );

            return {
              reportId,
              orgId: envelope.orgId,
              status: "published",
              pagesScanned: pages.length,
              totalOrders: summary!.totalOrders,
              totalRevenue: summary!.totalRevenue,
            };
          },
        );
      }

      currentStepName = "wait-for-manager-approval";
      const approvalEvent = await step.waitForEvent<ReportApprovalEventPayload>(
        "wait-for-manager-approval",
        {
          type: "report-approval",
          timeout: approvalTimeout,
        },
      );

      if (!approvalEvent.payload.approved) {
        const denyReason = approvalEvent.payload.note
          ? `Report rejected by admin ${approvalEvent.payload.approverUserId}: ${approvalEvent.payload.note}`
          : `Report rejected by admin ${approvalEvent.payload.approverUserId}.`;
        currentStepName = "record-denial";
        await step.do("record-denial", DEFAULT_STEP_CONFIG, async () => {
          await recordRefusal(
            denyReason,
            approvalEvent.payload.approverUserId,
            approvalEvent.payload.note ?? null,
          );
        });
        return {
          reportId,
          orgId: envelope.orgId,
          status: "refused",
          pagesScanned: pages.length,
          totalOrders: summary.totalOrders,
          totalRevenue: summary.totalRevenue,
          reason: denyReason,
        };
      }

      if (prePublishDelaySeconds > 0) {
        currentStepName = "record-approval-pending-publish";
        await step.do("record-approval-pending-publish", DEFAULT_STEP_CONFIG, async () => {
          const routing = await resolveOrgRoutingInfo(this.env.AUTH_DB, envelope.orgId);
          if (routing) {
            await forTenant(
              {
                orgId: routing.orgId,
                userId: envelope.userId,
                role: "service",
                tier: routing.tier,
                dbBinding: routing.dbBinding,
              },
              (tx) =>
                recordReportStepPhaseInTx(tx, envelope.orgId, reportId, {
                  currentStep: "pre-publish-settlement",
                  statusMessage: "Manager approved; settling verification before publish...",
                  approvedByUserId: approvalEvent.payload.approverUserId,
                  approvalNote: approvalEvent.payload.note ?? null,
                  approvedAt: approvalEvent.payload.approvedAt,
                }),
            );
          }
        });

        currentStepName = "pre-publish-settlement";
        await step.sleep(
          "pre-publish-settlement",
          `${prePublishDelaySeconds} seconds` as WorkflowSleepDuration,
        );
      }

      currentStepName = "verify-authority-and-publish";
      const finalResult = await step.do(
        "verify-authority-and-publish",
        DEFAULT_STEP_CONFIG,
        async (): Promise<SalesReportWorkflowOutput> => {
          // Runtime authority invariant: verify right at publish time that BOTH
          // the starter is still a company member AND the approver is still an admin/owner.
          const [starterLive, approverLive] = await Promise.all([
            resolveLiveTenantContext(this.env.AUTH_DB, envelope.orgId, envelope.userId),
            resolveLiveTenantContext(
              this.env.AUTH_DB,
              envelope.orgId,
              approvalEvent.payload.approverUserId,
            ),
          ]);

          if (!starterLive) {
            const reason = `Publication refused: starter ${envelope.userId} is no longer an active member of company ${envelope.orgId}.`;
            await recordRefusal(
              reason,
              approvalEvent.payload.approverUserId,
              approvalEvent.payload.note ?? null,
            );
            return {
              reportId,
              orgId: envelope.orgId,
              status: "refused",
              pagesScanned: pages.length,
              totalOrders: summary!.totalOrders,
              totalRevenue: summary!.totalRevenue,
              reason,
            };
          }

          const billingAtApprovedPublish = await forTenant(starterLive, (tx) =>
            getCompanyPlanAndSubscriptionInTx(tx, envelope.orgId),
          );
          if (!isSubscriptionActive(billingAtApprovedPublish.subscription.status)) {
            const reason = `Publication refused: company ${envelope.orgId} subscription status is "${billingAtApprovedPublish.subscription.status}" (plan "${billingAtApprovedPublish.plan.planId}").`;
            await recordRefusal(
              reason,
              approvalEvent.payload.approverUserId,
              approvalEvent.payload.note ?? null,
            );
            return {
              reportId,
              orgId: envelope.orgId,
              status: "refused",
              pagesScanned: pages.length,
              totalOrders: summary!.totalOrders,
              totalRevenue: summary!.totalRevenue,
              reason,
            };
          }

          if (!approverLive) {
            const reason = `Publication refused: approver ${approvalEvent.payload.approverUserId} is no longer an active member of company ${envelope.orgId}.`;
            await recordRefusal(
              reason,
              approvalEvent.payload.approverUserId,
              approvalEvent.payload.note ?? null,
            );
            return {
              reportId,
              orgId: envelope.orgId,
              status: "refused",
              pagesScanned: pages.length,
              totalOrders: summary!.totalOrders,
              totalRevenue: summary!.totalRevenue,
              reason,
            };
          }

          if (!isAdminRole(approverLive.role)) {
            const reason = `Publication refused: approver ${approvalEvent.payload.approverUserId} role "${approverLive.role}" is no longer permitted to publish sales reports.`;
            await recordRefusal(
              reason,
              approvalEvent.payload.approverUserId,
              approvalEvent.payload.note ?? null,
            );
            return {
              reportId,
              orgId: envelope.orgId,
              status: "refused",
              pagesScanned: pages.length,
              totalOrders: summary!.totalOrders,
              totalRevenue: summary!.totalRevenue,
              reason,
            };
          }

          const statusMessage =
            `Published sales report ${periodStart}..${periodEnd}: ${summary!.totalOrders} order(s), ` +
            `${summary!.totalUnits} unit(s), ${summary!.currency} ${summary!.totalRevenue.toFixed(2)}.`;
          await forTenant(starterLive, (tx) =>
            markSalesReportPublishedInTx(tx, envelope.orgId, reportId, {
              approvedByUserId: approverLive.userId,
              approvalNote: approvalEvent.payload.note ?? null,
              approvedAt: approvalEvent.payload.approvedAt,
              statusMessage,
            }),
          );

          logStructuredEvent("info", {
            event: "sales_report_published",
            component: "workflow-sales-report",
            workflow: salesReportWorkflow,
            orgId: envelope.orgId,
            userId: starterLive.userId,
            role: approverLive.role,
            tier: starterLive.tier,
            requestId: envelope.requestId,
            durationMs: Date.now() - startedAt,
            outcome: "published",
            targetCount: summary!.totalOrders,
            detail: `${reportId} pages=${pages.length}`,
          });

          return {
            reportId,
            orgId: envelope.orgId,
            status: "published",
            pagesScanned: pages.length,
            totalOrders: summary!.totalOrders,
            totalRevenue: summary!.totalRevenue,
          };
        },
      );

      return finalResult;
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : `Workflow failed unexpectedly: ${String(err)}`;
      await step.do("record-workflow-failure", async () => {
        await recordFailure(reason, currentStepName);
      });
      logStructuredEvent("error", {
        event: "sales_report_failed",
        component: "workflow-sales-report",
        workflow: salesReportWorkflow,
        orgId: envelope.orgId,
        userId: envelope.userId,
        requestId: envelope.requestId,
        durationMs: Date.now() - startedAt,
        outcome: "error",
        errorType: err instanceof Error ? err.name : "WorkflowError",
        reasonCode: currentStepName,
        detail: `${reportId}: ${reason}`,
      });
      throw err;
    }
      },
    );
  }
}
