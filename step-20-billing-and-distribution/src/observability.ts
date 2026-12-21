import { tracing } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { redactSecrets } from "./security.js";

export type LogLevel = "info" | "warn" | "error";

export type SpanAttributeValue = string | number | boolean;
export type SpanAttributes = Record<string, SpanAttributeValue | undefined>;

export interface SpanLike {
  setAttribute(key: string, value: SpanAttributeValue): unknown;
  recordException(err: unknown): void;
  setStatus?(status: { code: "unset" | "ok" | "error"; message?: string }): unknown;
}

export interface StructuredLogPayload {
  readonly event: string;
  readonly component: string;
  readonly orgId?: string;
  readonly userId?: string;
  readonly role?: string;
  readonly tier?: string;
  readonly requestId?: string;
  readonly toolName?: string;
  readonly method?: string;
  readonly queue?: string;
  readonly workflow?: string;
  readonly outcome?: string;
  readonly statusCode?: number;
  readonly durationMs?: number;
  readonly errorType?: string;
  readonly reasonCode?: string;
  readonly isWidget?: boolean;
  readonly targetCount?: number;
  readonly detail?: string;
}

export interface EmittedStructuredLog extends StructuredLogPayload {
  readonly ts: string;
  readonly level: LogLevel;
}

type LogSink = (entry: EmittedStructuredLog) => void;

let testLogSink: LogSink | undefined;

/**
 * Optional in-memory log observer used exclusively by Workers runtime tests to assert
 * structured JSON log shapes and absence of leaked secrets/PII alongside console output.
 */
export function setObservabilityLogSinkForTests(sink?: LogSink): void {
  testLogSink = sink;
}

function sanitizeOptionalText(value: string | undefined, maxLen = 240): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = redactSecrets(value).replace(/[\r\n\t]+/g, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 3)}...` : trimmed;
}

/** Build a redacted, PII-free structured log entry safe for Cloudflare Workers Logs. */
export function buildStructuredLogEntry(
  level: LogLevel,
  payload: StructuredLogPayload,
): EmittedStructuredLog {
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    event: payload.event,
    component: payload.component,
  };

  if (payload.orgId) entry.orgId = payload.orgId;
  if (payload.userId) entry.userId = payload.userId;
  if (payload.role) entry.role = payload.role;
  if (payload.tier) entry.tier = payload.tier;
  if (payload.requestId) entry.requestId = payload.requestId;
  if (payload.toolName) entry.toolName = payload.toolName;
  if (payload.method) entry.method = payload.method;
  if (payload.queue) entry.queue = payload.queue;
  if (payload.workflow) entry.workflow = payload.workflow;
  if (payload.outcome) entry.outcome = payload.outcome;
  if (typeof payload.statusCode === "number") entry.statusCode = payload.statusCode;
  if (typeof payload.durationMs === "number") {
    entry.durationMs = Math.max(0, Math.round(payload.durationMs));
  }
  if (typeof payload.isWidget === "boolean") entry.isWidget = payload.isWidget;
  if (typeof payload.targetCount === "number") entry.targetCount = payload.targetCount;

  const cleanErrorType = sanitizeOptionalText(payload.errorType, 80);
  if (cleanErrorType) entry.errorType = cleanErrorType;

  const cleanReason = sanitizeOptionalText(payload.reasonCode, 120);
  if (cleanReason) entry.reasonCode = cleanReason;

  const cleanDetail = sanitizeOptionalText(payload.detail, 240);
  if (cleanDetail) entry.detail = cleanDetail;

  return entry as unknown as EmittedStructuredLog;
}

export function logStructuredEvent(
  level: LogLevel,
  payload: StructuredLogPayload,
): EmittedStructuredLog {
  const entry = buildStructuredLogEntry(level, payload);
  if (testLogSink) {
    testLogSink(entry);
  }
  const serialized = JSON.stringify(entry);
  if (level === "error") {
    console.error(serialized);
  } else if (level === "warn") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
  return entry;
}

function applySpanAttributes(span: SpanLike | undefined, attributes: SpanAttributes): void {
  if (!span) return;
  for (const [key, val] of Object.entries(attributes)) {
    if (val !== undefined) {
      span.setAttribute(key, typeof val === "string" ? redactSecrets(val) : val);
    }
  }
}

function recordSafeSpanException(span: SpanLike | undefined, err: unknown): void {
  if (!span) return;
  const errName = err instanceof Error ? err.name : "Error";
  const errMsg = sanitizeOptionalText(err instanceof Error ? err.message : String(err), 200) ?? "Unexpected error";
  try {
    span.recordException({ name: errName, message: errMsg });
    span.setStatus?.({ code: "error", message: errMsg });
  } catch {
    // Ignore span status failures after span closure or in minimal runtime shims.
  }
}

/**
 * Execute an operation inside a Cloudflare Workers OpenTelemetry span (`tracing.enterSpan`)
 * with redacted attributes and safe exception tagging, degrading cleanly if tracing is absent.
 */
export async function withSpan<T>(
  name: string,
  attributes: SpanAttributes,
  fn: (span?: SpanLike) => Promise<T> | T,
): Promise<T> {
  const enter = typeof tracing?.enterSpan === "function" ? tracing.enterSpan.bind(tracing) : null;
  if (!enter) {
    return await fn(undefined);
  }

  return enter(name, async (span) => {
    applySpanAttributes(span, attributes);
    try {
      const value = await fn(span);
      span.setStatus?.({ code: "ok" });
      return value;
    } catch (err) {
      recordSafeSpanException(span, err);
      throw err;
    }
  });
}

export interface ToolTelemetryContext {
  readonly orgId?: string;
  readonly userId?: string;
  readonly role?: string;
  readonly tier?: string;
  readonly requestId?: string;
}

function classifyErrorType(text: string): string {
  if (/Forbidden \(403\)|insufficient_scope/i.test(text)) return "forbidden_403";
  if (/Unauthorized \(401\)|invalid_token/i.test(text)) return "unauthorized_401";
  if (/Rate limit exceeded|Monthly plan limit reached|Plan inactive|Subscription cancelled/i.test(text)) {
    return "rate_limited_429";
  }
  if (/not found/i.test(text)) return "not_found";
  if (/confirmation|confirmText|requestState|expired/i.test(text)) return "confirmation_rejected";
  if (/Invalid|Expected|must be|required/i.test(text)) return "validation_error";
  return "tool_error";
}

function extractResultOutcome(result: unknown): {
  readonly outcome: string;
  readonly statusCode: number;
  readonly errorType?: string;
} {
  if (!result || typeof result !== "object") {
    return { outcome: "allowed", statusCode: 200 };
  }
  const rec = result as {
    resultType?: unknown;
    isError?: unknown;
    content?: Array<{ type?: unknown; text?: unknown }>;
    structuredContent?: { confirmationRequired?: unknown };
  };
  if (rec.resultType === "input_required") {
    return { outcome: "confirm_required", statusCode: 202 };
  }
  if (rec.structuredContent?.confirmationRequired === true) {
    return { outcome: "confirm_required", statusCode: 202 };
  }
  if (rec.isError === true) {
    const firstText =
      Array.isArray(rec.content) && typeof rec.content[0]?.text === "string"
        ? rec.content[0].text
        : "";
    const errorType = classifyErrorType(firstText);
    const statusCode =
      errorType === "forbidden_403"
        ? 403
        : errorType === "unauthorized_401"
          ? 401
          : errorType === "rate_limited_429"
            ? 429
            : errorType === "not_found"
              ? 404
              : 400;
    return { outcome: "denied_or_error", statusCode, errorType };
  }
  return { outcome: "allowed", statusCode: 200 };
}

/**
 * Wrap `server.registerTool` once so both plain MCP tools and `registerAppTool` UI widgets
 * emit unified `mcp.tool.<name>` trace spans and structured JSON logs with duration and outcome.
 */
export function instrumentMcpToolServer(
  server: McpServer,
  getContext: () => ToolTelemetryContext,
): McpServer {
  const originalRegisterTool = server.registerTool.bind(server);

  server.registerTool = ((
    name: string,
    config: Record<string, unknown>,
    cb: (...cbArgs: unknown[]) => unknown,
  ) => {
    const isWidget = Boolean(
      (config?._meta as { ui?: { resourceUri?: unknown } } | undefined)?.ui?.resourceUri,
    );

    const wrappedCb = async (...cbArgs: unknown[]) => {
      const startedAt = Date.now();
      let ctxInfo: ToolTelemetryContext = {};
      try {
        ctxInfo = getContext();
      } catch {
        ctxInfo = {};
      }
      const requestId = ctxInfo.requestId ?? crypto.randomUUID();

      return withSpan(
        `mcp.tool.${name}`,
        {
          "mcp.tool.name": name,
          "mcp.tool.is_widget": isWidget,
          "mcp.request_id": requestId,
          "tenant.org_id": ctxInfo.orgId,
          "tenant.tier": ctxInfo.tier,
          "auth.role": ctxInfo.role,
        },
        async (span) => {
          try {
            const result = await cb(...cbArgs);
            const durationMs = Date.now() - startedAt;
            const summary = extractResultOutcome(result);
            span?.setAttribute("mcp.tool.outcome", summary.outcome);
            span?.setAttribute("mcp.tool.status_code", summary.statusCode);
            span?.setAttribute("mcp.tool.duration_ms", durationMs);
            if (summary.errorType) {
              span?.setAttribute("mcp.tool.error_type", summary.errorType);
            }

            logStructuredEvent(
              summary.outcome === "denied_or_error" ? "warn" : "info",
              {
                event: "mcp_tool_call",
                component: "mcp-tools",
                toolName: name,
                isWidget,
                orgId: ctxInfo.orgId,
                userId: ctxInfo.userId,
                role: ctxInfo.role,
                tier: ctxInfo.tier,
                requestId,
                durationMs,
                outcome: summary.outcome,
                statusCode: summary.statusCode,
                errorType: summary.errorType,
              },
            );
            return result;
          } catch (err) {
            const durationMs = Date.now() - startedAt;
            const errorType = err instanceof Error ? err.name : "UnhandledToolError";
            span?.setAttribute("mcp.tool.outcome", "exception");
            span?.setAttribute("mcp.tool.error_type", errorType);
            span?.setAttribute("mcp.tool.duration_ms", durationMs);
            logStructuredEvent("error", {
              event: "mcp_tool_call",
              component: "mcp-tools",
              toolName: name,
              isWidget,
              orgId: ctxInfo.orgId,
              userId: ctxInfo.userId,
              role: ctxInfo.role,
              tier: ctxInfo.tier,
              requestId,
              durationMs,
              outcome: "exception",
              statusCode: 500,
              errorType,
              detail: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        },
      );
    };

    return originalRegisterTool(name as never, config as never, wrappedCb as never);
  }) as typeof server.registerTool;

  return server;
}
