export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const DOMAIN_EVENTS_QUEUE_NAME = "learn-mcp-step-17-events";
export const DOMAIN_EVENTS_DLQ_NAME = "learn-mcp-step-17-events-dlq";
export const IMPORT_QUEUE_NAME = "learn-mcp-step-17-order-imports";
export const IMPORT_DLQ_NAME = "learn-mcp-step-17-order-imports-dlq";
export const SALES_REPORT_WORKFLOW_NAME = "learn-mcp-step-17-sales-report";
export const EVENTS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const EVENTS_MAX_PAGE_SIZE = 50;
export const EVENTS_DEFAULT_HEARTBEAT_MS = 30_000;
export const MIN_SUBSCRIPTION_TTL_MS = 60_000;
export const DEFAULT_SUBSCRIPTION_TTL_MS = 3_600_000;
export const MAX_SUBSCRIPTION_TTL_MS = 86_400_000;
export const SECRET_ROTATION_GRACE_MS = 10 * 60 * 1000;

export type DomainEventName = "order.created" | "sales.threshold_reached";
export type EventDeliveryMode = "webhook" | "push" | "poll";
export type EventFilterValue = string | number | boolean;
export type EventFilterArguments = Record<string, EventFilterValue>;

export function clampSubscriptionTtlMs(ttlMs: number | undefined): number {
  if (ttlMs === undefined) return DEFAULT_SUBSCRIPTION_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs < MIN_SUBSCRIPTION_TTL_MS) {
    throw new Error(
      `Subscription ttlMs must be at least ${MIN_SUBSCRIPTION_TTL_MS} ms (1 minute).`,
    );
  }
  return Math.min(Math.floor(ttlMs), MAX_SUBSCRIPTION_TTL_MS);
}

export function generateWebhookMessageId(
  controlType?: "verification" | "terminated" | "gap",
): string {
  const rand = crypto.randomUUID().replace(/-/g, "");
  return controlType ? `msg_${controlType}_${rand}` : `msg_${rand}`;
}
