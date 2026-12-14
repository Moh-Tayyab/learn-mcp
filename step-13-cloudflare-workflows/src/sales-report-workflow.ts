import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowSleepDuration,
  type WorkflowStep,
  type WorkflowTimeoutDuration,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { type CreateTenantRouterOptions, createTenantRouter } from "./db.js";
import {
  type SalesReportCursor,
  type SalesReportPageAggregate,
  type SalesReportSummary,
  initSalesReportInTx,
  markSalesReportFailedInTx,
  markSalesReportPublishedInTx,
  markSalesReportRefusedInTx,
  mergeSalesReportPages,
  recordReportStepPhaseInTx,
  saveSalesReportSummaryInTx,
  scanSalesReportOrdersPageInTx,
} from "./report-queries.js";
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
  readonly prePublishDelaySeconds?: number;
}

export interface ReportApprovalEventPayload {
  readonly approved: boolean;
  readonly approverUserId: string;
  readonly note?: string | null;
  readonly approvedAt: string;
}

export interface SalesReportWorkflowOutput {
  readonly reportId: string;
  readonly orgId: string;
  readonly status: "published" | "refused" | "failed";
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

/**
 * Durable multi-stage sales report workflow backed by Cloudflare Workflows:
 * 1. Initialize per-tenant report state (`status = 'running'`).
 * 2. Scan 1 year of company orders in idempotent keyset pages (`scan-orders-page-<N>`).
 * 3. Aggregate monthly, product, and customer breakdowns (`compute-and-save-summary`).
 * 4. Pause durably with zero idle CPU waiting for manager approval (`step.waitForEvent`).
 * 5. Sleep briefly (`pre-publish-settlement`) and re-verify starter + approver live
 *    membership and admin role in `AUTH_DB` right before publishing.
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
    const prePublishDelaySeconds = Math.max(0, Math.min(60, params.prePublishDelaySeconds ?? 2));
    const forTenant = createTenantRouter(this.env, testRouterOptions);

    const recordRefusal = async (reason: string, approvedByUserId?: string | null, note?: string | null) => {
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
            markSalesReportRefusedInTx(tx, envelope.orgId, reportId, {
              reason,
              currentStep: "refused",
              approvedByUserId: approvedByUserId ?? null,
              approvalNote: note ?? null,
            }),
        );
      }
      console.warn(
        JSON.stringify({
          event: "sales_report_refused",
          workflowInstanceId: event.instanceId,
          orgId: envelope.orgId,
          userId: envelope.userId,
          requestId: envelope.requestId,
          reportId,
          reason,
        }),
      );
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
        console.error(
          JSON.stringify({
            event: "sales_report_failure_persist_error",
            workflowInstanceId: event.instanceId,
            orgId: envelope.orgId,
            reportId,
            error: persistErr instanceof Error ? persistErr.message : String(persistErr),
          }),
        );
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
            const starter = await resolveLiveTenantContext(
              this.env.AUTH_DB,
              envelope.orgId,
              envelope.userId,
            );
            if (!starter) {
              const reason = `Report refused during scan: starter ${envelope.userId} is no longer an active member of company ${envelope.orgId}.`;
              await recordRefusal(reason);
              return { refused: true, reason, aggregate: null };
            }

            const aggregate = await forTenant(starter, (tx) =>
              scanSalesReportOrdersPageInTx(tx, starter, {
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
            }),
          );

          console.info(
            JSON.stringify({
              event: "sales_report_awaiting_approval",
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

          await forTenant(starterLive, (tx) =>
            markSalesReportPublishedInTx(tx, envelope.orgId, reportId, {
              approvedByUserId: approverLive.userId,
              approvalNote: approvalEvent.payload.note ?? null,
              approvedAt: approvalEvent.payload.approvedAt,
            }),
          );

          console.info(
            JSON.stringify({
              event: "sales_report_published",
              workflowInstanceId: event.instanceId,
              orgId: envelope.orgId,
              starterUserId: starterLive.userId,
              approverUserId: approverLive.userId,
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

      return finalResult;
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : `Workflow failed unexpectedly: ${String(err)}`;
      await step.do("record-workflow-failure", async () => {
        await recordFailure(reason, currentStepName);
      });
      console.error(
        JSON.stringify({
          event: "sales_report_failed",
          workflowInstanceId: event.instanceId,
          orgId: envelope.orgId,
          reportId,
          step: currentStepName,
          error: reason,
        }),
      );
      throw err;
    }
  }
}
