import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { type AppAuth, createAuth } from "./auth.js";
import { type CreateTenantRouterOptions, type TenantRunner, createTenantRouter } from "./db.js";
import { handleAuthPages } from "./pages.js";
import { registerSalesResources, registerWidgetResources } from "./resources.js";
import { createStockroomSkillsExtension } from "./skills.js";
import { TenantAccessError, type TenantContext, resolveTenantFromClaims } from "./tenant.js";
import { registerSalesAndTenantTools } from "./tools.js";
export { UserState } from "./user-state.js";

interface McpRequestProps {
  readonly tenant: TenantContext;
  readonly env: Env;
  readonly auth: AppAuth;
  readonly forTenant: TenantRunner;
}

/**
 * Stateless MCP handler built once at module level per Cloudflare Workers best practices.
 * Per-request tenant identity and DB router arrive via AsyncLocalStorage (`getMcpAuthContext()`),
 * never stored on module-level globals.
 */
const mcpHandler = createMcpHandler(
  () => {
    const server = new McpServer({
      name: "Stockroom Multi-Tenant Sales & State",
      version: "0.11.0",
    });

    const getProps = (): McpRequestProps => {
      const ctx = getMcpAuthContext()?.props as McpRequestProps | undefined;
      if (!ctx) {
        throw new Error("Missing verified tenant MCP request context.");
      }
      return ctx;
    };

    const forTenant: TenantRunner = (tenant, fn) => getProps().forTenant(tenant, fn);

    registerSalesAndTenantTools(server, {
      getTenant: () => getProps().tenant,
      getEnv: () => getProps().env,
      getAuth: () => getProps().auth,
      forTenant,
    });

    registerSalesResources(server, () => getProps().tenant, forTenant);
    registerWidgetResources(server);

    createStockroomSkillsExtension({
      getTenant: () => getProps().tenant,
      forTenant,
    }).attach(server);

    return server;
  },
  {
    route: "/mcp",
    allowedOriginHostnames: "*",
  },
);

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

/**
 * Create the Worker fetch handler with optional database client factory override
 * for isolated runtime tests (`tests/tenancy/`).
 */
export function createWorker(routerOptions?: CreateTenantRouterOptions): ExportedHandler<Env> {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);

      if (url.pathname === "/health") {
        return Response.json(
          {
            ok: true,
            step: "11",
            worker: "learn-mcp-step-11",
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      if (url.pathname === "/") {
        return Response.json(
          {
            name: "Stockroom Multi-Tenant Sales & State MCP",
            mcpEndpoint: `${url.origin}/mcp`,
            loginUrl: `${url.origin}/login`,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }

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
        if (request.method === "OPTIONS") {
          return mcpHandler(request, env, ctx);
        }

        const forTenant = createTenantRouter(env, routerOptions);

        const protectedMcp = requireMcpAuth(
          auth,
          async (authedRequest, accessTokenClaims) => {
            let tenant: TenantContext;
            try {
              tenant = await resolveTenantFromClaims(
                env.AUTH_DB,
                accessTokenClaims as Record<string, unknown>,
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

            const props: McpRequestProps = {
              tenant,
              env,
              auth,
              forTenant,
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
          },
        );

        return protectedMcp(request);
      }

      return new Response("Not Found", { status: 404 });
    },
  };
}

export default createWorker();
