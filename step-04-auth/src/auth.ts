import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-worker.js";

/**
 * Create a per-request Better Auth instance bound to Cloudflare D1 (`env.AUTH_DB`).
 *
 * Uses:
 * - `jwt({ disableSettingJwtHeader: true })` for JWKS signing keys in D1
 * - `mcp()` for OAuth 2.1 authorization server + RFC 9728 protected-resource metadata,
 *   including DCR fallback (`allowDynamicClientRegistration`) alongside CIMD
 * - `cimd()` for MCP 2026-07-28 Client ID Metadata Document discovery
 * - `organization({ creatorRole: "admin" })` so every user belongs to a company with a role
 * - `sso()` for optional company-level OIDC/SAML sign-in
 */
export function createAuth(env: Env) {
  const baseURL = env.BETTER_AUTH_URL;
  const resource = env.MCP_RESOURCE;

  return betterAuth({
    database: env.AUTH_DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL,
    // Disabled per Better Auth MCP docs so jwt() serves /jwks cleanly alongside mcp().
    disabledPaths: ["/token"],
    emailAndPassword: {
      enabled: true,
    },
    trustedOrigins: [
      baseURL,
      "https://claude.ai",
      "https://chatgpt.com",
      "http://localhost:6274",
      "http://localhost:8787",
      "http://localhost",
    ],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            // Provision a personal company on first sign-up so every user immediately
            // has a tenant (`orgId`) and `admin` role in D1.
            const existing = await env.AUTH_DB.prepare(
              `SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1`,
            )
              .bind(user.id)
              .first<{ organizationId: string }>();

            if (existing) return;

            const orgId = crypto.randomUUID();
            const memberId = crypto.randomUUID();
            const nowIso = new Date().toISOString();
            const cleanName =
              typeof user.name === "string" && user.name.trim()
                ? user.name.trim()
                : "Personal";
            const orgName = `${cleanName}'s Company`;
            const slug = `company-${user.id.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8)}-${crypto.randomUUID().slice(0, 6)}`;

            await env.AUTH_DB.batch([
              env.AUTH_DB.prepare(
                `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?1, ?2, ?3, ?4)`,
              ).bind(orgId, orgName, slug, nowIso),
              env.AUTH_DB.prepare(
                `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)`,
              ).bind(memberId, orgId, user.id, "admin", nowIso),
            ]);
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const currentActiveOrgId = (
              session as { activeOrganizationId?: string | null }
            ).activeOrganizationId;
            if (currentActiveOrgId) {
              return { data: session };
            }

            const firstOrg = await env.AUTH_DB.prepare(
              `SELECT "organizationId" FROM "member" WHERE "userId" = ?1 ORDER BY "createdAt" ASC LIMIT 1`,
            )
              .bind(session.userId)
              .first<{ organizationId: string }>();

            if (!firstOrg?.organizationId) {
              return { data: session };
            }

            return {
              data: {
                ...session,
                activeOrganizationId: firstOrg.organizationId,
              },
            };
          },
        },
      },
    },
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
      }),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource,
        // CIMD is preferred (2026-07-28); keep DCR enabled as fallback for legacy clients.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "notes:read",
          "notes:write",
        ],
        clientRegistrationDefaultScopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "notes:read",
          "notes:write",
        ],
        clientRegistrationAllowedScopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "notes:read",
          "notes:write",
        ],
        postLogin: {
          page: "/select-organization",
          shouldRedirect: async ({ session, isContinuation }) => {
            const userId = session.userId;
            const rows = await env.AUTH_DB.prepare(
              `SELECT "organizationId" FROM "member" WHERE "userId" = ?1 ORDER BY "createdAt" ASC`,
            )
              .bind(userId)
              .all<{ organizationId: string }>();

            const orgIds = rows.results.map((r) => r.organizationId);
            const mutableSession = session as {
              id: string;
              activeOrganizationId?: string | null;
            };
            const activeOrgId = mutableSession.activeOrganizationId;

            if (orgIds.length === 1) {
              if (activeOrgId !== orgIds[0]) {
                await env.AUTH_DB.prepare(
                  `UPDATE "session" SET "activeOrganizationId" = ?1 WHERE "id" = ?2`,
                )
                  .bind(orgIds[0], mutableSession.id)
                  .run();
                mutableSession.activeOrganizationId = orgIds[0];
              }
              return false;
            }

            if (orgIds.length === 0) {
              return false;
            }

            if (!activeOrgId || !orgIds.includes(activeOrgId)) {
              return true;
            }
            return !isContinuation;
          },
          consentReferenceId: async ({ user, session }) => {
            const activeOrgId = (
              session as { activeOrganizationId?: string | null }
            ).activeOrganizationId;
            if (activeOrgId) {
              return activeOrgId;
            }

            const firstOrg = await env.AUTH_DB.prepare(
              `SELECT "organizationId" FROM "member" WHERE "userId" = ?1 ORDER BY "createdAt" ASC LIMIT 1`,
            )
              .bind(user.id)
              .first<{ organizationId: string }>();
            return firstOrg?.organizationId ?? undefined;
          },
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user?.id) return {};

          let orgId = typeof referenceId === "string" ? referenceId : "";
          if (!orgId) {
            const firstOrg = await env.AUTH_DB.prepare(
              `SELECT "organizationId" FROM "member" WHERE "userId" = ?1 ORDER BY "createdAt" ASC LIMIT 1`,
            )
              .bind(user.id)
              .first<{ organizationId: string }>();
            orgId = firstOrg?.organizationId ?? "";
          }

          if (!orgId) {
            throw new Error("User does not belong to any company.");
          }

          const membership = await env.AUTH_DB.prepare(
            `SELECT role FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2 LIMIT 1`,
          )
            .bind(orgId, user.id)
            .first<{ role: string }>();

          if (!membership) {
            throw new Error("User is not a member of the authorized company.");
          }

          // Company identity travels in the verified JWT; role is always re-checked live in D1.
          return { org_id: orgId };
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
      organization({
        creatorRole: "admin",
      }),
      sso(),
    ],
  });
}

export type AppAuth = ReturnType<typeof createAuth>;
