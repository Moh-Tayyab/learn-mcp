import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth.js";
import { createHyperdriveForTenant, type ForTenantFn } from "./db.js";
import { handleAuthPages } from "./pages.js";
import { resolveTenantFromClaims, runWithTenant, TenantAccessError } from "./tenant.js";
import { registerTools, runWithForTenant } from "./tools.js";

/** Build a fresh, stateless MCP server instance for each incoming request. */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });
  registerTools(server);
  return server;
}

const mcpHandler = createMcpHandler(() => createServer(), {
  onerror(error) {
    console.error(
      JSON.stringify({
        event: "mcp_handler_error",
        message: error.message,
      }),
    );
  },
});

const CORS_PATHS_PREFIXES = ["/.well-known/", "/api/auth/oauth2/", "/api/auth/jwks", "/mcp"];

function shouldApplyOpenCors(pathname: string): boolean {
  return CORS_PATHS_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(prefix),
  );
}

function withCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, DPoP, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  );
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, mcp-session-id");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function forbiddenResponse(message: string, status = 403): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message,
      },
      id: null,
    },
    { status },
  );
}

export function createWorkerApp(
  resolveForTenant?: (env: Env, ctx: ExecutionContext) => ForTenantFn,
): {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;
} {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);

      if (request.method === "OPTIONS" && shouldApplyOpenCors(url.pathname)) {
        return withCorsHeaders(new Response(null, { status: 204 }));
      }

      if (request.method === "GET" && url.pathname === "/") {
        return Response.json({
          name: "learn-mcp-step-06",
          status: "ok",
          mcpEndpoint: "/mcp",
          auth: "Better Auth OAuth 2.1 + D1",
          database: "Neon Postgres via Hyperdrive (no query cache) + Forced RLS",
        });
      }

      const auth = createAuth(env);

      const pageResponse = await handleAuthPages(request, env, auth);
      if (pageResponse) {
        return pageResponse;
      }

      if (
        (request.method === "GET" || request.method === "HEAD") &&
        (url.pathname === "/.well-known/oauth-authorization-server" ||
          url.pathname === "/.well-known/oauth-authorization-server/api/auth")
      ) {
        const res = await oauthProviderAuthServerMetadata(auth)(request);
        return withCorsHeaders(res);
      }

      if (
        (request.method === "GET" || request.method === "HEAD") &&
        (url.pathname === "/.well-known/openid-configuration" ||
          url.pathname === "/api/auth/.well-known/openid-configuration")
      ) {
        const res = await oauthProviderOpenIdConfigMetadata(auth)(request);
        return withCorsHeaders(res);
      }

      if (url.pathname === "/mcp") {
        const forTenant = resolveForTenant
          ? resolveForTenant(env, ctx)
          : createHyperdriveForTenant(env.HYPERDRIVE.connectionString, ctx);

        const protectedMcp = requireMcpAuth(
          auth,
          async (authedRequest, claims) => {
            try {
              const tenant = await resolveTenantFromClaims(env, claims);
              return await runWithTenant(tenant, () =>
                runWithForTenant(forTenant, () =>
                  mcpHandler(authedRequest, env, ctx),
                ),
              );
            } catch (error) {
              if (error instanceof TenantAccessError) {
                return forbiddenResponse(error.message, error.status);
              }
              throw error;
            }
          },
          {
            resource: env.MCP_RESOURCE,
          },
        );

        const res = await protectedMcp(request);
        return withCorsHeaders(res);
      }

      if (
        url.pathname.startsWith("/api/auth/") ||
        url.pathname === "/api/auth" ||
        url.pathname.startsWith("/.well-known/oauth-protected-resource")
      ) {
        const res = await auth.handler(request);
        return shouldApplyOpenCors(url.pathname) ? withCorsHeaders(res) : res;
      }

      return new Response("Not Found", { status: 404 });
    },
  };
}

export default createWorkerApp() satisfies ExportedHandler<Env>;
