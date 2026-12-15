import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import type { AppAuth } from "./auth.js";
import type { TenantRunner } from "./db.js";
import type { WebhookFetcher } from "./event-queries.js";
import { registerSalesEventsExtension } from "./events.js";
import { registerSalesResources, registerWidgetResources } from "./resources.js";
import { createStockroomSkillsExtension } from "./skills.js";
import { registerSalesTasksExtension } from "./tasks.js";
import type { TenantContext } from "./tenant.js";
import { registerSalesAndTenantTools } from "./tools.js";

export interface McpRequestProps {
  readonly tenant: TenantContext;
  readonly env: Env;
  readonly auth: AppAuth;
  readonly forTenant: TenantRunner;
  readonly fetcher?: WebhookFetcher;
}

/**
 * Stateless MCP handler built once at module level inside this lazily imported
 * chunk so Worker startup validation does not pay for Better Auth, MCP SDK schemas,
 * or bundled HTML widgets before the first /mcp request arrives.
 */
export const mcpHandler = createMcpHandler(
  () => {
    const server = new McpServer({
      name: "Stockroom Multi-Tenant Sales & Events",
      version: "0.15.0",
    });

    const getProps = (): McpRequestProps => {
      const ctx = getMcpAuthContext()?.props as McpRequestProps | undefined;
      if (!ctx) {
        throw new Error("Missing verified tenant MCP request context.");
      }
      return ctx;
    };

    const forTenant: TenantRunner = (tenant, fn) => getProps().forTenant(tenant, fn);

    registerSalesEventsExtension(server, {
      getTenant: () => getProps().tenant,
      getEnv: () => getProps().env,
      forTenant,
      getFetcher: () => getProps().fetcher,
    });

    registerSalesTasksExtension(server, {
      getTenant: () => getProps().tenant,
      getEnv: () => getProps().env,
      forTenant,
    });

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
