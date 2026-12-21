import { recordAuditEventInTx } from "./audit-queries.js";
import { isSubscriptionActive } from "./billing-constants.js";
import { getCompanyPlanAndSubscriptionInTx } from "./billing-queries.js";
import { type CreateTenantRouterOptions, TenantRoutingError, createTenantRouter } from "./db.js";
import { getEnvironmentResourceNames } from "./event-constants.js";
import {
  OrderImportQueueMessageSchema,
  markImportRefusedInTx,
  processImportBatchInTx,
} from "./import-queries.js";
import { logStructuredEvent, withSpan } from "./observability.js";
import { createServiceActorContext } from "./security.js";
import {
  canImportOrders,
  resolveLiveTenantContext,
  resolveOrgRoutingInfo,
} from "./tenant.js";

const RETRYABLE_PG_CODES = new Set([
  "40001", // serialization_failure
  "40P01", // deadlock_detected
  "08000",
  "08003",
  "08006",
  "53000", // insufficient_resources
  "53300", // too_many_connections
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);

/**
 * Classify transient infrastructure failures (Postgres/Hyperdrive outages, deadlocks,
 * D1 hiccups, network timeouts) for queue retry + DLQ, vs permanent validation/auth refusals.
 */
export function isRetryableQueueError(err: unknown): boolean {
  if (err instanceof TenantRoutingError) {
    return true;
  }
  if (!err || typeof err !== "object") {
    return false;
  }
  const candidate = err as { code?: unknown; message?: unknown };
  if (typeof candidate.code === "string" && RETRYABLE_PG_CODES.has(candidate.code)) {
    return true;
  }
  const msg = typeof candidate.message === "string" ? candidate.message : String(err);
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|timeout|Hyperdrive|D1_ERROR|connection terminated|network/i.test(
    msg,
  );
}

export function retryDelaySeconds(attempts: number): number {
  const exponent = Math.max(0, Math.min(4, attempts - 1));
  return Math.min(60, 5 * 2 ** exponent);
}

/**
 * Process batched bulk-order CSV import messages from Cloudflare Queues.
 *
 * Security invariants enforced per message:
 * - Never trusts pre-queued role or DB tier: re-checks live membership and role in `AUTH_DB`.
 * - Stops and marks the import `refused` when the initiator was removed or demoted mid-import.
 * - Executes all business writes inside `forTenant(...)` with Forced RLS (`set_config`).
 * - Idempotent across at-least-once duplicate deliveries via `(org_id, import_id, row_number)`.
 */
export async function handleOrderImportQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  _ctx: ExecutionContext,
  routerOptions?: CreateTenantRouterOptions,
): Promise<void> {
  const queueName = batch.queue || getEnvironmentResourceNames(env.APP_ENV).importsQueue;
  const forTenant = createTenantRouter(env, routerOptions);

  for (const msg of batch.messages) {
    const parsed = OrderImportQueueMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      logStructuredEvent("error", {
        event: "order_import_invalid_message",
        component: "queue-imports",
        queue: queueName,
        outcome: "denied_or_error",
        errorType: "invalid_message_schema",
        detail: parsed.error.issues[0]?.message ?? "Malformed queue message schema",
      });
      msg.ack();
      continue;
    }

    const job = parsed.data;
    const { orgId, userId, requestId } = job.envelope;
    const startedAt = Date.now();

    try {
      await withSpan(
        "queue.order_import.message",
        {
          "queue.name": queueName,
          "tenant.org_id": orgId,
          "mcp.request_id": requestId,
          "import.id": job.importId,
          "import.batch_index": job.batchIndex,
        },
        async () => {
          const liveTenant = await resolveLiveTenantContext(env.AUTH_DB, orgId, userId);

          if (!liveTenant || !canImportOrders(liveTenant.role)) {
            const reason = !liveTenant
              ? `Import refused: user ${userId} is no longer an active member of company ${orgId}.`
              : `Import refused: user ${userId} role "${liveTenant.role}" is no longer permitted to import orders.`;

            const routing = liveTenant
              ? { orgId: liveTenant.orgId, tier: liveTenant.tier, dbBinding: liveTenant.dbBinding }
              : await resolveOrgRoutingInfo(env.AUTH_DB, orgId);

            if (routing) {
              const serviceCtx = createServiceActorContext(routing, "import-refusal");
              await forTenant(serviceCtx, async (tx) => {
                await markImportRefusedInTx(tx, {
                  orgId,
                  importId: job.importId,
                  expectedUserId: userId,
                  batchIndex: job.batchIndex,
                  rows: job.rows,
                  reason,
                });
                await recordAuditEventInTx(tx, {
                  orgId,
                  actorUserId: serviceCtx.userId,
                  actorRole: serviceCtx.role,
                  actorType: serviceCtx.actorType,
                  toolName: "queue:order_import",
                  requestId,
                  outcome: "denied",
                  statusCode: 403,
                  reasonCode: !liveTenant ? "stale_membership_removed" : "stale_role_demoted",
                });
              });
            }

            logStructuredEvent("warn", {
              event: "order_import_refused",
              component: "queue-imports",
              queue: queueName,
              orgId,
              userId,
              requestId,
              durationMs: Date.now() - startedAt,
              outcome: "denied",
              statusCode: 403,
              reasonCode: !liveTenant ? "stale_membership_removed" : "stale_role_demoted",
              detail: reason,
            });
            msg.ack();
            return;
          }

          const subscriptionState = await forTenant(liveTenant, (tx) =>
            getCompanyPlanAndSubscriptionInTx(tx, orgId),
          );
          if (!isSubscriptionActive(subscriptionState.subscription.status)) {
            const reason =
              `Import refused: company ${orgId} subscription status is "${subscriptionState.subscription.status}" ` +
              `(plan "${subscriptionState.plan.planId}"). Active subscription required before importing queued batches.`;
            const serviceCtx = createServiceActorContext(
              { orgId: liveTenant.orgId, tier: liveTenant.tier, dbBinding: liveTenant.dbBinding },
              "billing-refusal",
            );
            await forTenant(serviceCtx, async (tx) => {
              await markImportRefusedInTx(tx, {
                orgId,
                importId: job.importId,
                expectedUserId: userId,
                batchIndex: job.batchIndex,
                rows: job.rows,
                reason,
              });
              await recordAuditEventInTx(tx, {
                orgId,
                actorUserId: serviceCtx.userId,
                actorRole: serviceCtx.role,
                actorType: serviceCtx.actorType,
                toolName: "queue:order_import",
                requestId,
                outcome: "denied",
                statusCode: 403,
                reasonCode: "subscription_cancelled_or_inactive",
              });
            });
            logStructuredEvent("warn", {
              event: "order_import_refused_billing",
              component: "queue-imports",
              queue: queueName,
              orgId,
              userId,
              requestId,
              durationMs: Date.now() - startedAt,
              outcome: "denied",
              statusCode: 403,
              reasonCode: "subscription_cancelled_or_inactive",
              detail: reason,
            });
            msg.ack();
            return;
          }

          const outcome = await forTenant(liveTenant, (tx) =>
            processImportBatchInTx(tx, liveTenant, job),
          );

          logStructuredEvent("info", {
            event: "order_import_batch_handled",
            component: "queue-imports",
            queue: queueName,
            orgId,
            userId,
            role: liveTenant.role,
            tier: liveTenant.tier,
            requestId,
            durationMs: Date.now() - startedAt,
            outcome: outcome.status,
            targetCount: outcome.rowsSucceededInBatch,
            detail: `import=${job.importId} batch=${job.batchIndex}/${job.totalBatches} failed=${outcome.rowsFailedInBatch}`,
          });
          msg.ack();
        },
      );
    } catch (err) {
      if (isRetryableQueueError(err)) {
        const delaySeconds = retryDelaySeconds(msg.attempts ?? 1);
        logStructuredEvent("warn", {
          event: "order_import_batch_retry",
          component: "queue-imports",
          queue: queueName,
          orgId,
          userId,
          requestId,
          durationMs: Date.now() - startedAt,
          outcome: "retry",
          errorType: err instanceof Error ? err.name : "RetryableQueueError",
          reasonCode: `attempt_${msg.attempts ?? 1}_delay_${delaySeconds}s`,
          detail: err instanceof Error ? err.message : String(err),
        });
        msg.retry({ delaySeconds });
      } else {
        logStructuredEvent("error", {
          event: "order_import_batch_non_retryable",
          component: "queue-imports",
          queue: queueName,
          orgId,
          userId,
          requestId,
          durationMs: Date.now() - startedAt,
          outcome: "error",
          errorType: err instanceof Error ? err.name : "QueueError",
          detail: err instanceof Error ? err.message : String(err),
        });
        msg.ack();
      }
    }
  }
}
