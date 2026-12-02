import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth.js";
import { handleAuthPages } from "./pages.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import { resolveTenantFromClaims, runWithTenant, TenantAccessError } from "./tenant.js";
import { registerTools } from "./tools.js";

/** Build a fresh, stateless MCP server instance for each incoming request. */
function createServer(onResourceListChanged: () => void): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });
  registerTools(server, onResourceListChanged);
  registerResources(server);
  registerPrompts(server);
  return server;
}

const mcpHandler: ReturnType<typeof createMcpHandler> = createMcpHandler(
  () => createServer(() => mcpHandler.notify.resourcesChanged()),
  {
    onerror(error) {
      console.error(
        JSON.stringify({
          event: "mcp_handler_error",
          message: error.message,
        }),
      );
    },
  },
);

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

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    // Handle preflight CORS cleanly for web MCP clients (claude.ai, chatgpt.com, Inspector).
    if (request.method === "OPTIONS" && shouldApplyOpenCors(url.pathname)) {
      return withCorsHeaders(new Response(null, { status: 204 }));
    }

    if (request.method === "GET" && url.pathname === "/") {
      return Response.json({
        name: "learn-mcp-step-04",
        status: "ok",
        mcpEndpoint: "/mcp",
        auth: "Better Auth OAuth 2.1 (CIMD + DCR fallback) + D1",
      });
    }

    const auth = createAuth(env);

    // HTML sign-in, company selection, and consent UI
    const pageResponse = await handleAuthPages(request, env, auth);
    if (pageResponse) {
      return pageResponse;
    }

    // RFC 8414 Authorization Server Metadata (root and issuer-suffixed aliases)
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      (url.pathname === "/.well-known/oauth-authorization-server" ||
        url.pathname === "/.well-known/oauth-authorization-server/api/auth")
    ) {
      const res = await oauthProviderAuthServerMetadata(auth)(request);
      return withCorsHeaders(res);
    }

    // OpenID Connect Discovery (root and issuer-suffixed aliases)
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      (url.pathname === "/.well-known/openid-configuration" ||
        url.pathname === "/api/auth/.well-known/openid-configuration")
    ) {
      const res = await oauthProviderOpenIdConfigMetadata(auth)(request);
      return withCorsHeaders(res);
    }

    // Protected MCP endpoint: verifies JWT signature, audience, issuer, and DPoP,
    // then resolves live company membership & role from D1 before dispatching.
    if (url.pathname === "/mcp") {
      const protectedMcp = requireMcpAuth(
        auth,
        async (authedRequest, claims) => {
          try {
            const tenant = await resolveTenantFromClaims(env, claims);
            return await runWithTenant(tenant, () =>
              mcpHandler(authedRequest, env, ctx),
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

    // Better Auth endpoints (/api/auth/*) AND RFC 9728 /.well-known/oauth-protected-resource*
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
} satisfies ExportedHandler<Env>;
