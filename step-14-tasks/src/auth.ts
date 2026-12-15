import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-worker.js";
import type { TenantContext } from "./tenant.js";

/**
 * Create a per-request Better Auth instance bound to Cloudflare D1 (`env.AUTH_DB`).
 *
 * Includes:
 * - `jwt({ disableSettingJwtHeader: true })` for JWKS signing keys in D1
 * - `mcp()` for OAuth 2.1 authorization server + RFC 9728 protected-resource metadata
 * - `cimd()` for MCP 2026-07-28 Client ID Metadata Document discovery
 * - `organization({ creatorRole: "admin" })` + `tenants` default row sync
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
                `INSERT INTO "tenants" ("org_id", "tier", "db_binding") VALUES (?1, 'shared', 'HYPERDRIVE') ON CONFLICT ("org_id") DO NOTHING`,
              ).bind(orgId),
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
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "sales:read",
          "sales:write",
        ],
        clientRegistrationDefaultScopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "sales:read",
          "sales:write",
        ],
        clientRegistrationAllowedScopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "sales:read",
          "sales:write",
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

          return { org_id: orgId };
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
      organization({
        creatorRole: "admin",
        organizationHooks: {
          afterCreateOrganization: async ({ organization: org }) => {
            await env.AUTH_DB.prepare(
              `INSERT INTO "tenants" ("org_id", "tier", "db_binding") VALUES (?1, 'shared', 'HYPERDRIVE') ON CONFLICT ("org_id") DO NOTHING`,
            )
              .bind(org.id)
              .run();
          },
        },
      }),
      sso(),
    ],
  });
}

export type AppAuth = ReturnType<typeof createAuth>;

async function signBetterAuthCookieValue(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  const base64Sig = btoa(String.fromCharCode(...new Uint8Array(sig)));
  return encodeURIComponent(`${value}.${base64Sig}`);
}

/**
 * Run a Better Auth organization plugin action (`auth.api.createInvitation` or
 * `auth.api.removeMember`) backed by a short-lived signed session bound to the
 * verified MCP caller (`tenant.userId` + `tenant.orgId`), cleaning up immediately.
 */
export async function withOrgMemberSession<T>(
  auth: AppAuth,
  env: Env,
  tenant: TenantContext,
  fn: (headers: Headers) => Promise<T>,
): Promise<T> {
  const authCtx = await auth.$context;
  const sessionId = crypto.randomUUID();
  const sessionToken = crypto.randomUUID().replaceAll("-", "");
  const nowIso = new Date().toISOString();
  const expiresIso = new Date(Date.now() + 60_000).toISOString();

  await env.AUTH_DB.prepare(
    `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId", "activeOrganizationId")
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  )
    .bind(sessionId, expiresIso, sessionToken, nowIso, nowIso, tenant.userId, tenant.orgId)
    .run();

  try {
    const cookieName = authCtx.authCookies.sessionToken.name;
    const signedCookie = await signBetterAuthCookieValue(sessionToken, authCtx.secret);
    const headers = new Headers({
      cookie: `${cookieName}=${signedCookie}`,
    });
    return await fn(headers);
  } finally {
    await env.AUTH_DB.prepare(`DELETE FROM "session" WHERE "id" = ?1`)
      .bind(sessionId)
      .run()
      .catch(() => undefined);
  }
}
