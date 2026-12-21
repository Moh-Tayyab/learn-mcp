import { type CreateTenantRouterOptions, createTenantRouter } from "./db.js";
import { getEnvironmentResourceNames } from "./event-constants.js";
import {
  type DomainEventName,
  DomainEventQueueMessageSchema,
  type StoredCompanyEvent,
  type WebhookFetcher,
  buildSalesThresholdReachedData,
  deactivateEventSubscriptionIndexInTx,
  deliverSignedWebhookPost,
  generateWebhookMessageId,
  insertCompanyEventInTx,
  listActiveCompanySubscriptionsInTx,
  matchesEventArguments,
} from "./event-queries.js";
import { logStructuredEvent, withSpan } from "./observability.js";
import { isRetryableQueueError, retryDelaySeconds } from "./queue-imports.js";
import { resolveLiveTenantContext } from "./tenant.js";
import { getUserStateStub } from "./user-state.js";

export interface DomainEventQueueOptions {
  readonly routerOptions?: CreateTenantRouterOptions;
  readonly fetcher?: WebhookFetcher;
}

/**
 * Consume Stockroom domain events asynchronously from the environment's events Queue (`learn-mcp-step-18[-staging]-events`).
 *
 * Security & durability invariants:
 * - Re-checks live emitter membership in `AUTH_DB` before recording company events.
 * - Atomically inserts into Forced-RLS `public.company_events` with `ON CONFLICT DO NOTHING`.
 * - Deduplicates threshold notifications per `(orgId, month, threshold)` and per-user DO state.
 * - Re-checks every subscriber's live membership in `AUTH_DB` right before HTTP POST delivery;
 *   if removed, revokes subscription and sends a signed `-32024` termination notice.
 * - Deduplicates at-least-once Queue retries per `(subId, eventId)` in subscriber `UserState` DO.
 */
export async function handleDomainEventQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  _ctx: ExecutionContext,
  options?: DomainEventQueueOptions,
): Promise<void> {
  const queueName = batch.queue || getEnvironmentResourceNames(env.APP_ENV).eventsQueue;
  const forTenant = createTenantRouter(env, options?.routerOptions);

  for (const msg of batch.messages) {
    const parsed = DomainEventQueueMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      logStructuredEvent("error", {
        event: "invalid_message_schema",
        component: "queue-events",
        queue: queueName,
        outcome: "denied_or_error",
        errorType: "invalid_message_schema",
        detail: parsed.error.issues[0]?.message ?? "schema mismatch",
      });
      msg.ack();
      continue;
    }

    const payload = parsed.data;
    const { orgId, userId, requestId } = payload.envelope;
    const startedAt = Date.now();

    try {
      await withSpan(
        "queue.domain_event.message",
        {
          "queue.name": queueName,
          "tenant.org_id": orgId,
          "mcp.request_id": requestId,
          "event.id": payload.orderEventId,
        },
        async () => {
          const liveEmitter = await resolveLiveTenantContext(env.AUTH_DB, orgId, userId);
          if (!liveEmitter) {
            logStructuredEvent("warn", {
              event: "emitter_membership_revoked",
              component: "queue-events",
              queue: queueName,
              orgId,
              userId,
              requestId,
              durationMs: Date.now() - startedAt,
              outcome: "denied",
              reasonCode: "emitter_membership_revoked",
              detail: payload.orderEventId,
            });
            msg.ack();
            return;
          }

      if (payload.thresholdCandidate) {
        try {
          const emitterStub = getUserStateStub(env, liveEmitter).stub;
          await emitterStub.recordThresholdIfCrossed(
            { orgId: liveEmitter.orgId, userId: liveEmitter.userId },
            {
              month: payload.thresholdCandidate.month,
              threshold: payload.thresholdCandidate.threshold,
              totalRevenue: payload.thresholdCandidate.totalRevenue,
              eventId: payload.thresholdCandidate.eventId,
            },
          );
        } catch (err) {
          console.warn("Threshold DO state write warning:", err instanceof Error ? err.message : err);
        }
      }

      const eventsAndSubs = await forTenant(liveEmitter, async (tx) => {
        const orderInserted = await insertCompanyEventInTx(tx, {
          orgId: liveEmitter.orgId,
          eventId: payload.orderEventId,
          name: "order.created",
          emittedByUserId: liveEmitter.userId,
          requestId,
          data: payload.orderData,
        });

        const committedEvents: StoredCompanyEvent[] = [orderInserted.event];

        if (payload.thresholdCandidate) {
          const thresholdData = buildSalesThresholdReachedData({
            month: payload.thresholdCandidate.month,
            totalRevenue: payload.thresholdCandidate.totalRevenue,
            threshold: payload.thresholdCandidate.threshold,
            currency: payload.thresholdCandidate.currency,
            orderCount: payload.thresholdCandidate.orderCount,
            triggerOrderId: payload.thresholdCandidate.triggerOrderId,
          });
          const thresholdInserted = await insertCompanyEventInTx(tx, {
            orgId: liveEmitter.orgId,
            eventId: payload.thresholdCandidate.eventId,
            name: "sales.threshold_reached",
            emittedByUserId: liveEmitter.userId,
            requestId,
            data: thresholdData,
          });
          committedEvents.push(thresholdInserted.event);
        }

        const subsByEvent = new Map<
          DomainEventName,
          Awaited<ReturnType<typeof listActiveCompanySubscriptionsInTx>>
        >();
        for (const evt of committedEvents) {
          if (!subsByEvent.has(evt.name)) {
            subsByEvent.set(
              evt.name,
              await listActiveCompanySubscriptionsInTx(tx, liveEmitter.orgId, evt.name),
            );
          }
        }

        return { committedEvents, subsByEvent };
      });

      let hasRetryableFailure = false;
      const expiredOrGoneSubIds = new Set<string>();

      for (const evt of eventsAndSubs.committedEvents) {
        const subscribers = eventsAndSubs.subsByEvent.get(evt.name) ?? [];
        for (const sub of subscribers) {
          if (!matchesEventArguments(evt.name, sub.arguments, evt.data)) {
            continue;
          }

          const liveSubscriber = await resolveLiveTenantContext(env.AUTH_DB, sub.orgId, sub.userId);
          const subStub = getUserStateStub(env, {
            orgId: sub.orgId,
            userId: sub.userId,
          }).stub;

          if (!liveSubscriber) {
            expiredOrGoneSubIds.add(sub.subId);
            const signing = await subStub.getSubscriptionSigningForTermination(
              { orgId: sub.orgId, userId: sub.userId },
              sub.subId,
            );
            if (signing) {
              await deliverSignedWebhookPost({
                callbackUrl: signing.callbackUrl,
                subscriptionId: sub.subId,
                secret: signing.secret,
                webhookId: generateWebhookMessageId("terminated"),
                payload: {
                  type: "terminated",
                  error: {
                    code: -32024,
                    message: "Subscription terminated because company membership was revoked.",
                    data: {
                      subscriptionId: sub.subId,
                      reason: "membership_revoked",
                    },
                  },
                },
                fetcher: options?.fetcher,
              });
            }
            continue;
          }

          const claim = await subStub.claimWebhookDelivery(
            { orgId: sub.orgId, userId: sub.userId },
            { subId: sub.subId, eventId: evt.eventId, cursor: evt.cursor },
          );

          if (claim.expired) {
            expiredOrGoneSubIds.add(sub.subId);
            continue;
          }
          if (!claim.shouldDeliver || !claim.subscription || !claim.webhookId) {
            continue;
          }

          const delivery = await deliverSignedWebhookPost({
            callbackUrl: claim.subscription.callbackUrl,
            subscriptionId: sub.subId,
            secret: claim.subscription.secret,
            prevSecret: claim.subscription.prevSecret,
            prevSecretExpiresAtMs: claim.subscription.prevSecretExpiresAtMs,
            webhookId: claim.webhookId,
            payload: {
              eventId: evt.eventId,
              name: evt.name,
              timestamp: evt.occurredAt,
              data: evt.data,
              cursor: evt.cursor,
            },
            fetcher: options?.fetcher,
          });

          if (delivery.ok) {
            await subStub.markWebhookDeliveryResult(
              { orgId: sub.orgId, userId: sub.userId },
              {
                subId: sub.subId,
                eventId: evt.eventId,
                cursor: evt.cursor,
                ok: true,
              },
            );
            continue;
          }

          const deliveryRejected =
            delivery.status === 410 || delivery.status === 413;
          const permanentSubFailure =
            delivery.status === 404 ||
            delivery.status === 400 ||
            delivery.status === 401 ||
            delivery.status === 403;

          if (deliveryRejected || permanentSubFailure) {
            if (permanentSubFailure) {
              expiredOrGoneSubIds.add(sub.subId);
            }
            await subStub.markWebhookDeliveryResult(
              { orgId: sub.orgId, userId: sub.userId },
              {
                subId: sub.subId,
                eventId: evt.eventId,
                cursor: evt.cursor,
                ok: false,
                errorMessage: deliveryRejected ? "http_4xx" : delivery.errorMessage,
                allowRetry: false,
                deactivate: permanentSubFailure,
              },
            );
            continue;
          }

          hasRetryableFailure = true;
          await subStub.markWebhookDeliveryResult(
            { orgId: sub.orgId, userId: sub.userId },
            {
              subId: sub.subId,
              eventId: evt.eventId,
              cursor: evt.cursor,
              ok: false,
              errorMessage: delivery.errorMessage,
              allowRetry: true,
              deactivate: false,
            },
          );
        }
      }

      if (expiredOrGoneSubIds.size > 0) {
        await forTenant(liveEmitter, async (tx) => {
          for (const subId of expiredOrGoneSubIds) {
            await deactivateEventSubscriptionIndexInTx(tx, {
              orgId: liveEmitter.orgId,
              subId,
            });
          }
        });
      }

          if (hasRetryableFailure) {
            logStructuredEvent("warn", {
              event: "domain_event_delivery_retry",
              component: "queue-events",
              queue: queueName,
              orgId,
              userId,
              role: liveEmitter.role,
              tier: liveEmitter.tier,
              requestId,
              durationMs: Date.now() - startedAt,
              outcome: "retry",
              targetCount: eventsAndSubs.committedEvents.length,
            });
            msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
          } else {
            logStructuredEvent("info", {
              event: "domain_event_batch_handled",
              component: "queue-events",
              queue: queueName,
              orgId,
              userId,
              role: liveEmitter.role,
              tier: liveEmitter.tier,
              requestId,
              durationMs: Date.now() - startedAt,
              outcome: "allowed",
              targetCount: eventsAndSubs.committedEvents.length,
              detail: eventsAndSubs.committedEvents.map((e) => e.eventId).join(","),
            });
            msg.ack();
          }
        },
      );
    } catch (err) {
      if (isRetryableQueueError(err)) {
        logStructuredEvent("warn", {
          event: "domain_event_queue_retry",
          component: "queue-events",
          queue: queueName,
          orgId,
          userId,
          requestId,
          durationMs: Date.now() - startedAt,
          outcome: "retry",
          errorType: err instanceof Error ? err.name : "RetryableQueueError",
          detail: err instanceof Error ? err.message : String(err),
        });
        msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
      } else {
        logStructuredEvent("error", {
          event: "domain_event_queue_error",
          component: "queue-events",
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
