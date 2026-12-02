# Step 04: Adding Authorization with Better Auth and D1

**Live `/mcp` URL:** `https://learn-mcp-step-04.moh-tayyab.workers.dev/mcp`

## What Was Built

Protected the Stockroom MCP server (`learn-mcp-step-04`) with **OAuth 2.1 + OpenID Connect** via Better Auth (`1.7.28`), `@better-auth/mcp`, `@better-auth/cimd`, `@better-auth/oauth-provider`, `@better-auth/sso`, and **Cloudflare D1** (`learn-mcp-step-04-auth`):

- **Auth Database (`AUTH_DB`, D1):** stores only auth records (`user`, `session`, `account`, `verification`, `jwks`, OAuth 2.1 tables, `organization`, `member`, `invitation`, `ssoProvider`), applied via Wrangler migrations in [`migrations/0001_better_auth.sql`](migrations/0001_better_auth.sql).
- **MCP OAuth Server & Discovery ([`src/auth.ts`](src/auth.ts), [`src/index.ts`](src/index.ts)):**
  - Unauthenticated `/mcp` requests return `401 Unauthorized` with RFC 9728 `WWW-Authenticate` `resource_metadata`.
  - Serves `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, and `/.well-known/openid-configuration`.
  - **Client Registration (CIMD + DCR fallback):** supports **Client ID Metadata Documents (`cimd()` with `metadataProfile: "mcp-2026-07-28"`)** via Cloudflare-safe fetcher [`src/cimd-worker.ts`](src/cimd-worker.ts) (`client_id_metadata_document_supported: true`) while keeping Dynamic Client Registration (`/api/auth/oauth2/register`) enabled as the backward-compatible fallback for clients that still register dynamically.
  - **HTML Auth Flows ([`src/pages.ts`](src/pages.ts)):** `/login` (sign in or sign up — new accounts automatically receive a personal company with role `admin`), `/select-organization` (company chooser if a user belongs to multiple organizations), and `/consent` (verifies signed `oauth_query` parameters server-side).
- **Live Company & Role Resolution ([`src/tenant.ts`](src/tenant.ts)):**
  - `requireMcpAuth` validates the bearer JWT signature (EdDSA via JWKS), issuer, RFC 8707 audience (`resource`), and DPoP replay state.
  - `resolveTenantFromClaims` reads `userId` (`sub`) and `orgId` (`org_id`) exclusively from the verified token — **never** from tool input — and re-queries D1's `member` table on every request so member removal or role demotion takes effect immediately on the next call.
- **Per-User & Per-Company Notes + Admin Tool ([`src/notes-store.ts`](src/notes-store.ts), [`src/tools.ts`](src/tools.ts), [`src/resources.ts`](src/resources.ts)):**
  - Every KV key is prefixed with `org:<orgId>:user:<userId>:note:<noteId>` so each user only lists, reads, attaches, or deletes their own notes inside their authorized company.
  - Added admin-only `list_company_members`, returning a clear `403 Forbidden` recoverable error for regular `member` users.

## Security Review

- **Token audience & signature validation:** Enforced by `requireMcpAuth(auth, ..., { resource: env.MCP_RESOURCE })`, rejecting opaque tokens or tokens minted for another `aud` or `iss`.
- **Redirect URI & query tampering protection:** Signed OAuth redirect parameters (`sig`, `ba_param`) are verified server-side via `verifyOAuthQueryParams` before rendering `/consent` or resuming `/oauth2/authorize`, and DCR requires PKCE (`S256`).
- **CIMD SSRF protection ([`src/cimd-worker.ts`](src/cimd-worker.ts)):** Enforces `https:`, `GET`/`HEAD`, public routable hosts (`isPublicRoutableHost`), and `redirect: "manual"` (never follows 3xx redirects).
- **Secret handling:** `BETTER_AUTH_SECRET` lives only in `.dev.vars` locally (git-ignored) and as a Cloudflare Worker secret (`wrangler secret put BETTER_AUTH_SECRET`). Only `.dev.vars.example` is committed.
- **CORS scoping:** Open CORS applies only to OAuth discovery, `/api/auth/oauth2/*`, `/api/auth/jwks`, and `/mcp` (including exposing `WWW-Authenticate`), while interactive cookie-authenticated routes remain restricted to `trustedOrigins`.

## Company SSO (`@better-auth/sso`) vs. Enterprise-Managed Authorization (`ID-JAG`)

- **Better Auth SSO plugin (`@better-auth/sso`):** Registered in [`src/auth.ts`](src/auth.ts) so enterprise companies can link their own OIDC or SAML 2.0 identity provider (`ssoProvider` table in D1). When an employee signs in with their corporate IdP during the connector's `/login` browser step, SSO proves *who* the person is, while Better Auth's `organization` & `member` table (and `resolveTenantFromClaims`) still decide which company and role (`member` vs `admin`) they hold in Stockroom.
- **MCP Enterprise-Managed Authorization (`ID-JAG`):** Differs from interactive browser SSO because an admin authorizes the MCP server once at the company IdP (Okta / Entra ID). The AI app receives an **Identity Assertion Authorization Grant (`ID-JAG`)** from the IdP and exchanges it directly with our authorization server's token endpoint — without any interactive browser sign-in or per-user consent screen. To support `ID-JAG`, our auth server would need an RFC 7523 / RFC 8693 token-exchange grant endpoint that:
  1. Verifies the `ID-JAG` signature against the enterprise IdP's published JWKS.
  2. Checks `iss` (registered tenant IdP), `aud` (our auth server), `exp`/`iat`, and replay `jti`.
  3. Maps `sub` (and verified `email`) to a Stockroom `user` and `member` record inside that IdP's bound organization.
  4. Mints a scoped, audience-bound Stockroom access token (`org_id` + `resource`).
  *(Status checked against `better-auth@1.7.28`: Better Auth provides `@better-auth/sso` for interactive OIDC/SAML sign-in and `@better-auth/oauth-provider` / `@better-auth/mcp` for OAuth 2.1 + CIMD + DCR, and does not ship a dedicated MCP `ID-JAG` grant handler natively yet.)*

## Commands

Run from `step-04-auth/`:

```bash
npm ci
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run typecheck
npm test
npm run deploy
```

## Connecting & Testing in Claude and ChatGPT

1. Add connector **`Stockroom Auth`**:
   - **URL:** `https://learn-mcp-step-04.moh-tayyab.workers.dev/mcp`
   - **Authentication:** **OAuth** (in Claude choose **Sign in now**; in ChatGPT choose **OAuth** and leave Client ID/Secret empty so DCR/CIMD auto-discovers).
2. When the browser opens `/login`, click **Create account**, enter your name, email, and an 8+ char password — Stockroom auto-creates your personal company (`admin` role) and opens `/consent`.
3. Click **Allow Access** to redirect back to Claude / ChatGPT with an issued OAuth token.
4. Test in chat:
   - Create a private note (`create_note`), list notes (`list_notes`), and run `list_company_members` (succeeds as `admin`).
   - Save screenshots showing OAuth sign-in / authorized notes + company members as `step-04-auth/claude.png` and `step-04-auth/chatgpt.png`.

## Verification Summary (Verified Before Client Testing)

- `npm run typecheck` (`wrangler types && tsc && tsc -p test/tsconfig.json`): passed (exit code `0`).
- `npm test` (`vitest run`): `2/2` passed:
  - Unauthenticated `POST /mcp` returns `401` with RFC 9728 `WWW-Authenticate` and `/.well-known/oauth-protected-resource` + `/.well-known/oauth-authorization-server` metadata (`client_id_metadata_document_supported: true`, DCR fallback `/api/auth/oauth2/register`); invalid bearer JWT returns `401`.
  - Full OAuth 2.1 + PKCE flow across Alice (`admin`), Bob (`member` -> `admin` -> `member` -> removed), and Carol (separate company), verifying `org:<orgId>:user:<userId>:note:<noteId>` KV isolation, `list_company_members` `403` enforcement, and immediate D1 role/removal enforcement on existing tokens.
- Deployed via `npm run deploy` to `https://learn-mcp-step-04.moh-tayyab.workers.dev` (Version ID: `92ff6025-1471-4e36-ac9e-aa056223a7ae`), with `BETTER_AUTH_SECRET` configured as a Worker secret and remote D1 migrations applied (`39` commands on `learn-mcp-step-04-auth`).
- Live HTTPS checks confirmed `200` on `/`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-authorization-server/api/auth`, `/.well-known/openid-configuration`, `/api/auth/.well-known/openid-configuration`, `/login`, and `/api/auth/jwks`, and `401` on unauthenticated `POST /mcp`.

## Project Defence (Milestone 1 — Required for `step-04-done`)

- **Video link (<= 5 min):** _(TODO: paste unlisted YouTube / Loom / Google Drive link before tagging `step-04-done`)_
- **4 points to cover on camera:**
  1. **It works:** show OAuth sign-in and a connected Claude/ChatGPT call running `create_note` / `list_company_members`.
  2. **One tool end to end:** trace `create_note` or `list_company_members` from `createMcpHandler` -> `requireMcpAuth` (JWT + JWKS + `aud`) -> `resolveTenantFromClaims` (D1 `member` check) -> `org:<orgId>:user:<userId>:note:<noteId>` KV write.
  3. **One tenant-isolation decision:** `orgId` and `userId` come strictly from the verified JWT + live D1 `member` lookup per request (never tool inputs), so removal or role demotion takes effect immediately without waiting for token expiry.
  4. **One engineering fix made:** auto-resolving single-organization sessions in Better Auth `postLogin.shouldRedirect` (persisting `activeOrganizationId` in D1) so new personal-company sign-ups go straight to `/consent` without an unnecessary `/select-organization` hop, alongside CIMD + DCR fallback.
