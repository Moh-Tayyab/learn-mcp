import { recordAuditEventInTx } from "./audit-queries.js";
import { type CreateTenantRouterOptions, createTenantRouter } from "./db.js";
import {
  EVENTS_EXTENSION_ID,
  getEnvironmentResourceNames,
} from "./event-constants.js";
import type { WebhookFetcher } from "./event-queries.js";
import { logStructuredEvent, withSpan } from "./observability.js";
import {
  MCP_SCOPES,
  buildInsufficientScopeResponse,
  buildInvalidTokenResponse,
  checkMcpRequestScopes,
  verifyTokenClaimsSecurity,
} from "./security.js";
import type { StripeFetchLike } from "./stripe.js";
import { handleStripeWebhookRequest } from "./stripe-webhook.js";
import { TenantAccessError, type TenantContext, resolveTenantFromClaims } from "./tenant.js";
export { CompanyUsage } from "./company-usage.js";
export { GenerateSalesReportWorkflow } from "./sales-report-workflow.js";
export { UserState } from "./user-state.js";

export interface CreateWorkerOptions extends CreateTenantRouterOptions {
  readonly fetcher?: WebhookFetcher;
  readonly stripeFetcher?: StripeFetchLike;
}

let authAndPagesPromise:
  | Promise<[typeof import("./auth.js"), typeof import("./pages.js")]>
  | undefined;
let mcpAndBetterAuthPromise:
  | Promise<[typeof import("@better-auth/mcp"), typeof import("./mcp-handler.js")]>
  | undefined;
let eventsModulePromise: Promise<typeof import("./events.js")> | undefined;
let queueEventsPromise: Promise<typeof import("./queue-events.js")> | undefined;
let queueImportsPromise: Promise<typeof import("./queue-imports.js")> | undefined;

function loadAuthAndPages() {
  authAndPagesPromise ??= Promise.all([import("./auth.js"), import("./pages.js")]);
  return authAndPagesPromise;
}

function loadMcpDeps() {
  mcpAndBetterAuthPromise ??= Promise.all([
    import("@better-auth/mcp"),
    import("./mcp-handler.js"),
  ]);
  return mcpAndBetterAuthPromise;
}

function loadEventsModule() {
  eventsModulePromise ??= import("./events.js");
  return eventsModulePromise;
}

function withPrivateResponseHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.append("Vary", "Authorization");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function tryParseJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  if (request.method !== "POST") return null;
  try {
    const raw = await request.clone().json();
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Create the Worker fetch handler with optional database client and webhook fetcher overrides
 * for isolated runtime tests (`tests/tenancy/`).
 *
 * Heavy dependencies (Better Auth + SSO, MCP SDK schemas, React widgets, Queue consumers)
 * load on demand inside fetch/queue handlers so script startup stays well within Workers CPU limits.
 */
export function createWorker(routerOptions?: CreateWorkerOptions): ExportedHandler<Env> {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);

      if (url.pathname === "/health") {
        const names = getEnvironmentResourceNames(env.APP_ENV);
        return Response.json(
          {
            ok: true,
            step: "20",
            worker: names.worker,
            environment: names.appEnv,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      if (url.pathname === "/webhooks/stripe") {
        return handleStripeWebhookRequest(request, env, routerOptions);
      }

      if (url.pathname === "/") {
        const names = getEnvironmentResourceNames(env.APP_ENV);
        return Response.json(
          {
            name: "Stockroom Multi-Tenant Observable Sales MCP",
            environment: names.appEnv,
            worker: names.worker,
            mcpEndpoint: `${url.origin}/mcp`,
            importsQueue: names.importsQueue,
            importsDlq: names.importsDlq,
            eventsQueue: names.eventsQueue,
            eventsDlq: names.eventsDlq,
            salesReportWorkflow: names.salesReportWorkflow,
            tasksExtension: "io.modelcontextprotocol/tasks",
            eventsExtension: EVENTS_EXTENSION_ID,
            loginUrl: `${url.origin}/login`,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      const [{ createAuth }, { handleAuthPages }] = await loadAuthAndPages();
      const auth = createAuth(env);

      // Interactive browser pages (/login, /select-organization, /consent, /account)
      const pageResponse = await handleAuthPages(request, env, auth);
      if (pageResponse) {
        return pageResponse;
      }

      // Better Auth OAuth, JWKS, CIMD, Organization, SSO, and RFC 9728 metadata endpoints
      if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
        return auth.handler(request);
      }

      if (url.pathname === "/mcp") {
        const [{ requireMcpAuth }, { mcpHandler }] = await loadMcpDeps();

        if (request.method === "OPTIONS") {
          return mcpHandler(request, env, ctx);
        }

        const forTenant = createTenantRouter(env, routerOptions);
        let enteredAuthedHandler = false;

        const protectedMcp = requireMcpAuth(
          auth,
          async (authedRequest, accessTokenClaims) => {
            enteredAuthedHandler = true;
            const startedAt = Date.now();
            const requestId = authedRequest.headers.get("cf-ray") || crypto.randomUUID();
            const claimsRecord = accessTokenClaims as Record<string, unknown>;
            const parsedBody = await tryParseJsonObject(authedRequest);
            const rpcId =
              parsedBody && (typeof parsedBody.id === "string" || typeof parsedBody.id === "number")
                ? parsedBody.id
                : null;
            const rpcMethod =
              parsedBody && typeof parsedBody.method === "string" ? parsedBody.method : authedRequest.method;
            const rpcParams =
              parsedBody?.params && typeof parsedBody.params === "object" && !Array.isArray(parsedBody.params)
                ? (parsedBody.params as { name?: unknown })
                : undefined;
            const rpcToolName =
              rpcMethod === "tools/call" && typeof rpcParams?.name === "string" ? rpcParams.name : undefined;

            return withSpan(
              "mcp.http.request",
              {
                "mcp.request_id": requestId,
                "mcp.method": rpcMethod,
                "mcp.tool.name": rpcToolName,
              },
              async (reqSpan) => {
                const claimCheck = await withSpan("mcp.auth.verify_claims", { "mcp.request_id": requestId }, () =>
                  verifyTokenClaimsSecurity(claimsRecord, env),
                );
                if (!claimCheck.ok) {
                  logStructuredEvent("warn", {
                    event: "mcp_token_rejected",
                    component: "mcp-auth",
                    requestId,
                    method: rpcMethod,
                    outcome: "denied",
                    statusCode: 401,
                    durationMs: Date.now() - startedAt,
                    errorType: claimCheck.error,
                    reasonCode: claimCheck.description,
                  });
                  return buildInvalidTokenResponse({
                    betterAuthUrl: env.BETTER_AUTH_URL,
                    rpcId,
                    description: claimCheck.description,
                  });
                }

                let tenant: TenantContext;
                try {
                  tenant = await withSpan("mcp.tenant.resolve", { "mcp.request_id": requestId }, () =>
                    resolveTenantFromClaims(env.AUTH_DB, claimsRecord),
                  );
                } catch (err) {
                  if (err instanceof TenantAccessError) {
                    logStructuredEvent("warn", {
                      event: "mcp_tenant_rejected",
                      component: "mcp-tenant",
                      requestId,
                      method: rpcMethod,
                      outcome: "denied",
                      statusCode: err.status,
                      durationMs: Date.now() - startedAt,
                      errorType: err.code,
                      reasonCode: err.message,
                    });
                    return Response.json(
                      {
                        error: err.code,
                        error_description: err.message,
                      },
                      {
                        status: err.status,
                        headers: { "Cache-Control": "no-store" },
                      },
                    );
                  }
                  throw err;
                }

                reqSpan?.setAttribute("tenant.org_id", tenant.orgId);
                reqSpan?.setAttribute("tenant.tier", tenant.tier);
                reqSpan?.setAttribute("auth.role", tenant.role);

                if (parsedBody) {
                  const scopeCheck = checkMcpRequestScopes(claimCheck.scopes, parsedBody);
                  if (!scopeCheck.allowed) {
                    await forTenant(tenant, (tx) =>
                      recordAuditEventInTx(tx, {
                        orgId: tenant.orgId,
                        actorUserId: tenant.userId,
                        actorRole: tenant.role,
                        toolName: scopeCheck.targetLabel,
                        requestId,
                        outcome: "denied",
                        statusCode: 403,
                        reasonCode: `insufficient_scope:${scopeCheck.missingScopes.join(",")}`,
                      }),
                    );
                    logStructuredEvent("warn", {
                      event: "mcp_scope_denied",
                      component: "mcp-auth",
                      orgId: tenant.orgId,
                      userId: tenant.userId,
                      role: tenant.role,
                      tier: tenant.tier,
                      requestId,
                      method: rpcMethod,
                      toolName: scopeCheck.targetLabel,
                      outcome: "denied",
                      statusCode: 403,
                      durationMs: Date.now() - startedAt,
                      errorType: "insufficient_scope",
                      reasonCode: scopeCheck.missingScopes.join(","),
                    });
                    return withPrivateResponseHeaders(
                      buildInsufficientScopeResponse({
                        betterAuthUrl: env.BETTER_AUTH_URL,
                        rpcId,
                        requiredScopes: scopeCheck.requiredScopes,
                        missingScopes: scopeCheck.missingScopes,
                        targetLabel: scopeCheck.targetLabel,
                      }),
                    );
                  }

                  const { checkEventsMcpNameHeader, handleEventsStreamHttpRequest } =
                    await loadEventsModule();
                  const headerMismatch = checkEventsMcpNameHeader(authedRequest, parsedBody);
                  if (headerMismatch) {
                    logStructuredEvent("warn", {
                      event: "mcp_events_header_rejected",
                      component: "mcp-events",
                      orgId: tenant.orgId,
                      userId: tenant.userId,
                      role: tenant.role,
                      tier: tenant.tier,
                      requestId,
                      method: rpcMethod,
                      outcome: "denied",
                      statusCode: headerMismatch.status,
                      durationMs: Date.now() - startedAt,
                      errorType: "invalid_mcp_name_header",
                    });
                    return withPrivateResponseHeaders(headerMismatch);
                  }
                  if (parsedBody.method === "events/stream") {
                    const streamResp = await handleEventsStreamHttpRequest({
                      request: authedRequest,
                      body: parsedBody,
                      tenant,
                      forTenant,
                    });
                    logStructuredEvent("info", {
                      event: "mcp_events_stream_opened",
                      component: "mcp-events",
                      orgId: tenant.orgId,
                      userId: tenant.userId,
                      role: tenant.role,
                      tier: tenant.tier,
                      requestId,
                      method: rpcMethod,
                      outcome: streamResp.ok ? "allowed" : "error",
                      statusCode: streamResp.status,
                      durationMs: Date.now() - startedAt,
                    });
                    return withPrivateResponseHeaders(streamResp);
                  }
                }

                const props = {
                  tenant,
                  env,
                  auth,
                  forTenant,
                  fetcher: routerOptions?.fetcher,
                  stripeFetcher: routerOptions?.stripeFetcher,
                  protocolVersion: authedRequest.headers.get("mcp-protocol-version") ?? undefined,
                  grantedScopes: [...claimCheck.scopes],
                  requestId,
                };

                const mcpCtx = {
                  waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
                  passThroughOnException: () => ctx.passThroughOnException(),
                  props,
                } as unknown as ExecutionContext;

                const mcpResponse = await mcpHandler(authedRequest, env, mcpCtx);
                const durationMs = Date.now() - startedAt;
                reqSpan?.setAttribute("http.status_code", mcpResponse.status);
                reqSpan?.setAttribute("mcp.duration_ms", durationMs);
                logStructuredEvent(mcpResponse.status >= 400 ? "warn" : "info", {
                  event: "mcp_http_request",
                  component: "mcp-transport",
                  orgId: tenant.orgId,
                  userId: tenant.userId,
                  role: tenant.role,
                  tier: tenant.tier,
                  requestId,
                  method: rpcMethod,
                  toolName: rpcToolName,
                  outcome: mcpResponse.status >= 400 ? "error" : "ok",
                  statusCode: mcpResponse.status,
                  durationMs,
                });
                return withPrivateResponseHeaders(mcpResponse);
              },
            );
          },
          {
            resource: env.MCP_RESOURCE,
            challengeScopes: [MCP_SCOPES.READ, MCP_SCOPES.WRITE],
          },
        );

        const mcpHttpResponse = await protectedMcp(request);
        if (!enteredAuthedHandler && mcpHttpResponse.status === 401) {
          logStructuredEvent("warn", {
            event: "mcp_http_request",
            component: "mcp-auth",
            requestId: request.headers.get("cf-ray") || crypto.randomUUID(),
            method: request.method,
            outcome: "unauthorized",
            statusCode: 401,
            errorType: "unauthorized_401",
          });
        }
        return mcpHttpResponse;
      }

      return new Response("Not Found", { status: 404 });
    },

    async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
      return withSpan(
        "queue.consume",
        {
          "queue.name": batch.queue,
          "queue.batch_size": batch.messages.length,
        },
        async () => {
          const names = getEnvironmentResourceNames(env.APP_ENV);
          if (batch.queue === names.eventsQueue || batch.queue.endsWith("-events")) {
            queueEventsPromise ??= import("./queue-events.js");
            const { handleDomainEventQueue } = await queueEventsPromise;
            await handleDomainEventQueue(batch, env, ctx, {
              routerOptions,
              fetcher: routerOptions?.fetcher,
            });
            return;
          }
          queueImportsPromise ??= import("./queue-imports.js");
          const { handleOrderImportQueue } = await queueImportsPromise;
          await handleOrderImportQueue(batch, env, ctx, routerOptions);
        },
      );
    },
  };
}

export default createWorker();
