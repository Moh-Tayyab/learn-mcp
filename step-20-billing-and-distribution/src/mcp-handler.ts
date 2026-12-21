import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import type { AppAuth } from "./auth.js";
import { applyBillingUsageGate } from "./billing-gate.js";
import type { TenantRunner } from "./db.js";
import type { WebhookFetcher } from "./event-queries.js";
import { registerSalesEventsExtension } from "./events.js";
import { instrumentMcpToolServer } from "./observability.js";
import { registerSalesResources, registerWidgetResources } from "./resources.js";
import { assertValidRequestStateEnvelope } from "./security.js";
import { createStockroomSkillsExtension } from "./skills.js";
import type { StripeFetchLike } from "./stripe.js";
import { registerSalesTasksExtension } from "./tasks.js";
import type { TenantContext } from "./tenant.js";
import { registerSalesAndTenantTools } from "./tools.js";

export interface McpRequestProps {
  readonly tenant: TenantContext;
  readonly env: Env;
  readonly auth: AppAuth;
  readonly forTenant: TenantRunner;
  readonly fetcher?: WebhookFetcher;
  readonly stripeFetcher?: StripeFetchLike;
  readonly protocolVersion?: string;
  readonly grantedScopes?: readonly string[];
  readonly requestId?: string;
}

/**
 * Stateless MCP handler built once at module level inside this lazily imported
 * chunk so Worker startup validation does not pay for Better Auth, MCP SDK schemas,
 * or bundled HTML widgets before the first /mcp request arrives.
 */
export const mcpHandler = createMcpHandler(
  () => {
    const getProps = (): McpRequestProps => {
      const ctx = getMcpAuthContext()?.props as McpRequestProps | undefined;
      if (!ctx) {
        throw new Error("Missing verified tenant MCP request context.");
      }
      return ctx;
    };

    const server = new McpServer(
      {
        name: "Stockroom Multi-Tenant Billing & Sales",
        version: "0.20.0",
      },
      {
        requestState: {
          verify: async (rawState: string) => {
            const props = getProps();
            await assertValidRequestStateEnvelope(
              props.env.REQUEST_STATE_HMAC_SECRET,
              rawState,
              {
                orgId: props.tenant.orgId,
                userId: props.tenant.userId,
              },
            );
          },
        },
      },
    );

    instrumentMcpToolServer(server, () => {
      const p = getProps();
      return {
        orgId: p.tenant.orgId,
        userId: p.tenant.userId,
        role: p.tenant.role,
        tier: p.tenant.tier,
        requestId: p.requestId,
      };
    });

    const forTenant: TenantRunner = (tenant, fn) => getProps().forTenant(tenant, fn);

    // Runs inside `instrumentMcpToolServer` so quota refusals are logged & traced too.
    applyBillingUsageGate(server, () => {
      const p = getProps();
      return {
        tenant: p.tenant,
        env: p.env,
        forTenant,
        requestId: p.requestId,
      };
    });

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
      getProtocolVersion: () => getProps().protocolVersion,
      getStripeFetcher: () => getProps().stripeFetcher,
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
