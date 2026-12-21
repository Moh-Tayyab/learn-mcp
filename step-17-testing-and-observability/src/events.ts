import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { recordAuditEventInTx } from "./audit-queries.js";
import type { TenantRunner } from "./db.js";
import {
  type DomainEventName,
  EVENT_DEFINITIONS,
  EVENTS_DEFAULT_HEARTBEAT_MS,
  EVENTS_EXTENSION_ID,
  EVENTS_MAX_AGE_MS,
  EVENTS_MAX_PAGE_SIZE,
  type EventFilterArguments,
  EventProtocolError,
  type StoredCompanyEvent,
  type WebhookFetcher,
  computeDeterministicSubscriptionId,
  deactivateEventSubscriptionIndexInTx,
  decodeWhsecSecret,
  parseCursorSeq,
  queryCompanyEventsSinceCursorInTx,
  upsertEventSubscriptionIndexInTx,
  validateFilterArguments,
  validateWebhookEndpointUrl,
  verifyWebhookEndpointHandshake,
} from "./event-queries.js";
import { redactSecrets } from "./security.js";
import type { TenantContext } from "./tenant.js";
import { getUserStateStub } from "./user-state.js";

export interface EventsRuntimeDependencies {
  readonly getTenant: () => TenantContext;
  readonly getEnv: () => Env;
  readonly forTenant: TenantRunner;
  readonly getFetcher?: () => WebhookFetcher | undefined;
}

const KNOWN_EVENT_NAMES = new Set<string>(["order.created", "sales.threshold_reached"]);

function assertEventName(rawName: unknown): DomainEventName {
  if (typeof rawName !== "string" || !KNOWN_EVENT_NAMES.has(rawName)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Unknown or unsupported event name "${String(rawName)}". Supported events: order.created, sales.threshold_reached.`,
    );
  }
  return rawName as DomainEventName;
}

function toProtocolError(err: unknown): ProtocolError {
  if (err instanceof ProtocolError) {
    return new ProtocolError(err.code, redactSecrets(err.message), err.data);
  }
  if (err instanceof EventProtocolError) {
    return new ProtocolError(err.code, redactSecrets(err.message), err.data);
  }
  return new ProtocolError(
    ProtocolErrorCode.InternalError,
    redactSecrets(err instanceof Error ? err.message : String(err)),
  );
}

export function toWireEventOccurrence(evt: StoredCompanyEvent): {
  eventId: string;
  name: DomainEventName;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: string;
} {
  return {
    eventId: evt.eventId,
    name: evt.name,
    timestamp: evt.occurredAt,
    data: evt.data,
    cursor: evt.cursor,
  };
}

const ListEventsParamsSchema = z
  .object({
    cursor: z.string().optional(),
  })
  .loose();

const PollEventsParamsSchema = z
  .object({
    name: z.string().optional(),
    arguments: z.record(z.string(), z.unknown()).optional(),
    cursor: z.string().nullable().optional(),
    maxEvents: z.number().int().min(1).max(EVENTS_MAX_PAGE_SIZE).optional(),
    maxAgeMs: z.number().int().positive().max(EVENTS_MAX_AGE_MS).optional(),
    timeoutMs: z.number().int().min(0).max(5_000).optional(),
  })
  .loose();

const SubscribeEventParamsSchema = z
  .object({
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).optional(),
    delivery: z.object({
      mode: z.literal("webhook"),
      url: z.string().min(1),
      secret: z.string().min(1),
    }),
    cursor: z.string().nullable().optional(),
    maxAgeMs: z.number().int().positive().max(EVENTS_MAX_AGE_MS).optional(),
    ttlMs: z.number().int().positive().nullable().optional(),
  })
  .loose();

const UnsubscribeEventParamsSchema = z
  .object({
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).optional(),
    delivery: z.object({
      url: z.string().min(1),
    }),
  })
  .loose();

const StreamEventsParamsSchema = z
  .object({
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).optional(),
    cursor: z.string().nullable().optional(),
    maxAgeMs: z.number().int().positive().max(EVENTS_MAX_AGE_MS).optional(),
    maxEvents: z.number().int().min(1).max(EVENTS_MAX_PAGE_SIZE).optional(),
    heartbeatMs: z.number().int().min(100).max(60_000).optional(),
    durationMs: z.number().int().min(0).max(10_000).optional(),
  })
  .loose();

async function getLatestCompanySeqCursor(
  forTenant: TenantRunner,
  tenant: TenantContext,
): Promise<string> {
  return forTenant(tenant, async (tx) => {
    const res = await tx.query<{ head: unknown }>(
      `SELECT COALESCE(MAX(seq_no), 0) AS head FROM public.company_events WHERE org_id = $1`,
      [tenant.orgId],
    );
    const raw = res.rows[0]?.head ?? 0;
    const num = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
    return String(Number.isFinite(num) ? num : 0);
  });
}

/**
 * Validate SEP-2243 `Mcp-Name` standard header when supplied on `events/*` methods:
 * header must agree with `params.name` (`-32020` HeaderMismatch otherwise).
 */
export function checkEventsMcpNameHeader(
  request: Request,
  body: Record<string, unknown>,
): Response | null {
  const method = body.method;
  if (
    method !== "events/poll" &&
    method !== "events/subscribe" &&
    method !== "events/unsubscribe" &&
    method !== "events/stream"
  ) {
    return null;
  }

  const rawHeader = request.headers.get("Mcp-Name");
  if (rawHeader === null) return null;

  const params = body.params;
  const paramName =
    params && typeof params === "object" && !Array.isArray(params)
      ? (params as { name?: unknown }).name
      : undefined;

  if (typeof paramName === "string" && rawHeader.trim() !== paramName) {
    const rpcId =
      typeof body.id === "string" || typeof body.id === "number" ? body.id : null;
    return Response.json(
      {
        jsonrpc: "2.0",
        id: rpcId,
        error: {
          code: -32020,
          message: `Bad Request: Mcp-Name header ("${rawHeader.trim()}") disagrees with params.name ("${paramName}").`,
        },
      },
      {
        status: 400,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  }

  return null;
}

/**
 * Register the SEP-3415 `io.modelcontextprotocol/events` capability and
 * `events/list`, `events/poll`, `events/subscribe`, and `events/unsubscribe`
 * JSON-RPC handlers on the MCP Server.
 */
export function registerSalesEventsExtension(
  server: McpServer,
  deps: EventsRuntimeDependencies,
): void {
  const { getTenant, getEnv, forTenant, getFetcher } = deps;

  server.server.registerCapabilities({
    extensions: {
      [EVENTS_EXTENSION_ID]: {
        listChanged: false,
      },
    },
  });

  server.server.setRequestHandler(
    "events/list",
    {
      params: ListEventsParamsSchema,
      result: z.unknown(),
    },
    async () => {
      return {
        resultType: "complete",
        events: EVENT_DEFINITIONS.map((def) => ({
          name: def.name,
          title: def.title,
          description: def.description,
          delivery: [...def.delivery],
          argumentSchema: def.argumentSchema,
        })),
      };
    },
  );

  server.server.setRequestHandler(
    "events/poll",
    {
      params: PollEventsParamsSchema,
      result: z.unknown(),
    },
    async (params) => {
      try {
        const tenant = getTenant();
        const eventName =
          params.name !== undefined ? assertEventName(params.name) : undefined;
        const filterArgs =
          eventName !== undefined
            ? validateFilterArguments(eventName, params.arguments)
            : {};

        if (params.cursor === null) {
          const headCursor = await getLatestCompanySeqCursor(forTenant, tenant);
          return {
            resultType: "complete",
            events: [],
            cursor: headCursor,
            truncated: false,
            hasMore: false,
            nextPollMs: 5_000,
          };
        }

        const polled = await forTenant(tenant, (tx) =>
          queryCompanyEventsSinceCursorInTx(tx, tenant, {
            eventName,
            filterArgs,
            cursor: params.cursor ?? undefined,
            maxEvents: params.maxEvents,
            maxAgeMs: params.maxAgeMs,
          }),
        );

        return {
          resultType: "complete",
          events: polled.events.map(toWireEventOccurrence),
          cursor: polled.nextCursor ?? params.cursor ?? "0",
          truncated: polled.truncated,
          hasMore: polled.hasMore,
          nextPollMs: 5_000,
        };
      } catch (err) {
        throw toProtocolError(err);
      }
    },
  );

  server.server.setRequestHandler(
    "events/subscribe",
    {
      params: SubscribeEventParamsSchema,
      result: z.unknown(),
    },
    async (params) => {
      try {
        const tenant = getTenant();
        const env = getEnv();
        const { stub } = getUserStateStub(env, tenant);
        const quota = await stub.consumeWriteQuota({
          orgId: tenant.orgId,
          userId: tenant.userId,
        });
        if (!quota.allowed) {
          await forTenant(tenant, (tx) =>
            recordAuditEventInTx(tx, {
              orgId: tenant.orgId,
              actorUserId: tenant.userId,
              actorRole: tenant.role,
              toolName: "events/subscribe",
              outcome: "denied",
              statusCode: 429,
              reasonCode: "rate_limit_exceeded",
            }),
          );
          throw new ProtocolError(
            -32029,
            `Rate limit exceeded (429): Maximum ${quota.limit} write/subscribe calls per ${quota.windowSeconds}s reached.`,
          );
        }

        const eventName = assertEventName(params.name);
        const filterArgs = validateFilterArguments(eventName, params.arguments);

        const validatedUrl = validateWebhookEndpointUrl(params.delivery.url);
        const normalizedUrl = validatedUrl.toString();
        decodeWhsecSecret(params.delivery.secret);

        const subId = await computeDeterministicSubscriptionId({
          orgId: tenant.orgId,
          userId: tenant.userId,
          callbackUrl: normalizedUrl,
          eventName,
          arguments: filterArgs,
        });

        const existingState = await stub.listUserEventState({
          orgId: tenant.orgId,
          userId: tenant.userId,
        });
        const priorSub = existingState.subscriptions.find((s) => s.subId === subId);
        const alreadyVerifiedUrl = existingState.subscriptions.some(
          (s) => s.callbackUrl === normalizedUrl && s.active,
        );

        if (!alreadyVerifiedUrl) {
          await verifyWebhookEndpointHandshake({
            callbackUrl: normalizedUrl,
            subscriptionId: subId,
            secret: params.delivery.secret,
            fetcher: getFetcher?.(),
          });
        }

        const upserted = await stub.upsertWebhookSubscription(
          { orgId: tenant.orgId, userId: tenant.userId },
          {
            subId,
            eventName,
            arguments: filterArgs,
            callbackUrl: normalizedUrl,
            secret: params.delivery.secret,
            ttlMs: params.ttlMs ?? undefined,
          },
        );

        await forTenant(tenant, async (tx) => {
          await upsertEventSubscriptionIndexInTx(tx, tenant, {
            subId: upserted.subId,
            eventName,
            arguments: filterArgs,
            callbackUrl: normalizedUrl,
            active: true,
            expiresAtMs: upserted.expiresAtMs,
          });
          await recordAuditEventInTx(tx, {
            orgId: tenant.orgId,
            actorUserId: tenant.userId,
            actorRole: tenant.role,
            toolName: "events/subscribe",
            outcome: "allowed",
            statusCode: 200,
          });
        });

        let watermarkCursor = "0";
        let truncated = false;
        if (params.cursor === null) {
          watermarkCursor = await getLatestCompanySeqCursor(forTenant, tenant);
        } else if (typeof params.cursor === "string") {
          const replayProbe = await forTenant(tenant, (tx) =>
            queryCompanyEventsSinceCursorInTx(tx, tenant, {
              eventName,
              filterArgs,
              cursor: params.cursor ?? undefined,
              maxEvents: 1,
              maxAgeMs: params.maxAgeMs,
            }),
          );
          truncated = replayProbe.truncated;
          watermarkCursor =
            upserted.lastCursor ??
            (parseCursorSeq(params.cursor) > 0
              ? params.cursor
              : await getLatestCompanySeqCursor(forTenant, tenant));
        } else {
          watermarkCursor =
            upserted.lastCursor ?? (await getLatestCompanySeqCursor(forTenant, tenant));
        }

        return {
          resultType: "complete",
          id: upserted.subId,
          refreshBefore: upserted.expiresAt,
          cursor: watermarkCursor,
          truncated,
          ...(priorSub
            ? {
                deliveryStatus: {
                  active: priorSub.active,
                  lastDeliveryAt: priorSub.lastDeliveryAt,
                  lastError: priorSub.lastError,
                },
              }
            : {}),
        };
      } catch (err) {
        throw toProtocolError(err);
      }
    },
  );

  server.server.setRequestHandler(
    "events/unsubscribe",
    {
      params: UnsubscribeEventParamsSchema,
      result: z.unknown(),
    },
    async (params) => {
      try {
        const tenant = getTenant();
        const env = getEnv();
        const eventName = assertEventName(params.name);
        const filterArgs = validateFilterArguments(eventName, params.arguments);
        const normalizedUrl = validateWebhookEndpointUrl(params.delivery.url).toString();

        const subId = await computeDeterministicSubscriptionId({
          orgId: tenant.orgId,
          userId: tenant.userId,
          callbackUrl: normalizedUrl,
          eventName,
          arguments: filterArgs,
        });

        const { stub } = getUserStateStub(env, tenant);
        const doRemoved = await stub.removeWebhookSubscription(
          { orgId: tenant.orgId, userId: tenant.userId },
          subId,
        );
        const dbDeactivated = await forTenant(tenant, (tx) =>
          deactivateEventSubscriptionIndexInTx(tx, {
            orgId: tenant.orgId,
            subId,
            expectedUserId: tenant.userId,
          }),
        );

        return {
          resultType: "complete",
          id: subId,
          unsubscribed: true,
          existed: doRemoved.removed || dbDeactivated,
        };
      } catch (err) {
        throw toProtocolError(err);
      }
    },
  );
}

function encodeSseFrame(payload: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function jsonRpcErrorResponse(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    },
    {
      status,
      headers: { "Cache-Control": "private, no-store" },
    },
  );
}

/**
 * Handle SEP-3415 `events/stream` push delivery over Streamable HTTP SSE (`text/event-stream`).
 * Runs inside authenticated `/mcp` after `requireMcpAuth` + `resolveTenantFromClaims`.
 */
export async function handleEventsStreamHttpRequest(input: {
  request: Request;
  body: Record<string, unknown>;
  tenant: TenantContext;
  forTenant: TenantRunner;
}): Promise<Response> {
  const rpcId =
    typeof input.body.id === "string" || typeof input.body.id === "number"
      ? input.body.id
      : null;

  const parsed = StreamEventsParamsSchema.safeParse(input.body.params ?? {});
  if (!parsed.success) {
    return jsonRpcErrorResponse(
      rpcId,
      ProtocolErrorCode.InvalidParams,
      `Invalid params for events/stream: ${parsed.error.issues[0]?.message ?? "validation failed"}`,
    );
  }

  let eventName: DomainEventName;
  let filterArgs: EventFilterArguments;
  let initialReplay:
    | {
        events: StoredCompanyEvent[];
        nextCursor: string | undefined;
        truncated: boolean;
      }
    | undefined;
  let initialCursor: string;
  let truncated = false;

  try {
    eventName = assertEventName(parsed.data.name);
    filterArgs = validateFilterArguments(eventName, parsed.data.arguments);

    if (parsed.data.cursor === null) {
      initialCursor = await getLatestCompanySeqCursor(input.forTenant, input.tenant);
    } else {
      initialReplay = await input.forTenant(input.tenant, (tx) =>
        queryCompanyEventsSinceCursorInTx(tx, input.tenant, {
          eventName,
          filterArgs,
          cursor: parsed.data.cursor ?? undefined,
          maxEvents: parsed.data.maxEvents,
          maxAgeMs: parsed.data.maxAgeMs,
        }),
      );
      truncated = initialReplay.truncated;
      initialCursor =
        parsed.data.cursor ??
        (initialReplay.events.length > 0
          ? "0"
          : await getLatestCompanySeqCursor(input.forTenant, input.tenant));
    }
  } catch (err) {
    const proto = toProtocolError(err);
    return jsonRpcErrorResponse(rpcId, proto.code, proto.message);
  }

  const heartbeatMs = parsed.data.heartbeatMs ?? EVENTS_DEFAULT_HEARTBEAT_MS;
  const durationMs = parsed.data.durationMs ?? 500;
  const subMeta = {
    "io.modelcontextprotocol/subscriptionId": rpcId,
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(
          encodeSseFrame({
            jsonrpc: "2.0",
            method: "notifications/events/active",
            params: {
              cursor: initialCursor,
              truncated,
              heartbeatMs,
              _meta: subMeta,
            },
          }),
        );

        let currentCursor = initialCursor;
        if (initialReplay && initialReplay.events.length > 0) {
          for (const evt of initialReplay.events) {
            controller.enqueue(
              encodeSseFrame({
                jsonrpc: "2.0",
                method: "notifications/events/event",
                params: {
                  ...toWireEventOccurrence(evt),
                  _meta: subMeta,
                },
              }),
            );
            currentCursor = evt.cursor;
          }
        }

        const startedAt = Date.now();
        let lastHeartbeatAt = startedAt;
        while (!input.request.signal.aborted && Date.now() - startedAt < durationMs) {
          const remaining = durationMs - (Date.now() - startedAt);
          const waitStep = Math.min(200, Math.max(25, remaining));
          await new Promise((resolve) => setTimeout(resolve, waitStep));
          if (input.request.signal.aborted) break;

          const polled = await input.forTenant(input.tenant, (tx) =>
            queryCompanyEventsSinceCursorInTx(tx, input.tenant, {
              eventName,
              filterArgs,
              cursor: currentCursor,
              maxEvents: parsed.data.maxEvents,
              maxAgeMs: parsed.data.maxAgeMs,
            }),
          );
          for (const evt of polled.events) {
            controller.enqueue(
              encodeSseFrame({
                jsonrpc: "2.0",
                method: "notifications/events/event",
                params: {
                  ...toWireEventOccurrence(evt),
                  _meta: subMeta,
                },
              }),
            );
            currentCursor = evt.cursor;
          }

          if (Date.now() - lastHeartbeatAt >= heartbeatMs) {
            controller.enqueue(
              encodeSseFrame({
                jsonrpc: "2.0",
                method: "notifications/events/heartbeat",
                params: {
                  cursor: currentCursor,
                  _meta: subMeta,
                },
              }),
            );
            lastHeartbeatAt = Date.now();
          }
        }

        if (!input.request.signal.aborted) {
          controller.enqueue(
            encodeSseFrame({
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                resultType: "complete",
              },
            }),
          );
        }
      } catch (err) {
        if (!input.request.signal.aborted) {
          controller.enqueue(
            encodeSseFrame({
              jsonrpc: "2.0",
              id: rpcId,
              error: {
                code: ProtocolErrorCode.InternalError,
                message: redactSecrets(err instanceof Error ? err.message : String(err)),
              },
            }),
          );
        }
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "private, no-store, no-transform",
      Vary: "Authorization",
    },
  });
}
