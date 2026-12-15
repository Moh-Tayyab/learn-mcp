import { recordAuditEventInTx } from "./audit-queries.js";
import { type CreateTenantRouterOptions, createTenantRouter } from "./db.js";
import {
  DOMAIN_EVENTS_DLQ_NAME,
  DOMAIN_EVENTS_QUEUE_NAME,
  EVENTS_EXTENSION_ID,
  IMPORT_DLQ_NAME,
  IMPORT_QUEUE_NAME,
  SALES_REPORT_WORKFLOW_NAME,
} from "./event-constants.js";
import type { WebhookFetcher } from "./event-queries.js";
import {
  MCP_SCOPES,
  buildInsufficientScopeResponse,
  buildInvalidTokenResponse,
  checkMcpRequestScopes,
  verifyTokenClaimsSecurity,
} from "./security.js";
import { TenantAccessError, type TenantContext, resolveTenantFromClaims } from "./tenant.js";
export { GenerateSalesReportWorkflow } from "./sales-report-workflow.js";
export { UserState } from "./user-state.js";

export interface CreateWorkerOptions extends CreateTenantRouterOptions {
  readonly fetcher?: WebhookFetcher;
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
        return Response.json(
          {
            ok: true,
            step: "16",
            worker: "learn-mcp-step-16",
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      if (url.pathname === "/") {
        return Response.json(
          {
            name: "Stockroom Multi-Tenant Security-Hardened Sales MCP",
            mcpEndpoint: `${url.origin}/mcp`,
            importsQueue: IMPORT_QUEUE_NAME,
            importsDlq: IMPORT_DLQ_NAME,
            eventsQueue: DOMAIN_EVENTS_QUEUE_NAME,
            eventsDlq: DOMAIN_EVENTS_DLQ_NAME,
            salesReportWorkflow: SALES_REPORT_WORKFLOW_NAME,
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

        const protectedMcp = requireMcpAuth(
          auth,
          async (authedRequest, accessTokenClaims) => {
            const claimsRecord = accessTokenClaims as Record<string, unknown>;
            const parsedBody = await tryParseJsonObject(authedRequest);
            const rpcId =
              parsedBody && (typeof parsedBody.id === "string" || typeof parsedBody.id === "number")
                ? parsedBody.id
                : null;

            const claimCheck = verifyTokenClaimsSecurity(claimsRecord, env);
            if (!claimCheck.ok) {
              console.warn(
                JSON.stringify({
                  event: "mcp_token_rejected",
                  error: claimCheck.error,
                  reason: claimCheck.description,
                }),
              );
              return buildInvalidTokenResponse({
                betterAuthUrl: env.BETTER_AUTH_URL,
                rpcId,
                description: claimCheck.description,
              });
            }

            let tenant: TenantContext;
            try {
              tenant = await resolveTenantFromClaims(
                env.AUTH_DB,
                claimsRecord,
              );
            } catch (err) {
              if (err instanceof TenantAccessError) {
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

            if (parsedBody) {
              const scopeCheck = checkMcpRequestScopes(claimCheck.scopes, parsedBody);
              if (!scopeCheck.allowed) {
                await forTenant(tenant, (tx) =>
                  recordAuditEventInTx(tx, {
                    orgId: tenant.orgId,
                    actorUserId: tenant.userId,
                    actorRole: tenant.role,
                    toolName: scopeCheck.targetLabel,
                    outcome: "denied",
                    statusCode: 403,
                    reasonCode: `insufficient_scope:${scopeCheck.missingScopes.join(",")}`,
                  }),
                );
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
                return withPrivateResponseHeaders(headerMismatch);
              }
              if (parsedBody.method === "events/stream") {
                const streamResp = await handleEventsStreamHttpRequest({
                  request: authedRequest,
                  body: parsedBody,
                  tenant,
                  forTenant,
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
              protocolVersion: authedRequest.headers.get("mcp-protocol-version") ?? undefined,
              grantedScopes: [...claimCheck.scopes],
            };

            const mcpCtx = {
              waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
              passThroughOnException: () => ctx.passThroughOnException(),
              props,
            } as unknown as ExecutionContext;

            const mcpResponse = await mcpHandler(authedRequest, env, mcpCtx);
            return withPrivateResponseHeaders(mcpResponse);
          },
          {
            resource: env.MCP_RESOURCE,
            challengeScopes: [MCP_SCOPES.READ, MCP_SCOPES.WRITE],
          },
        );

        return protectedMcp(request);
      }

      return new Response("Not Found", { status: 404 });
    },

    async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
      if (batch.queue === DOMAIN_EVENTS_QUEUE_NAME) {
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
  };
}

export default createWorker();
