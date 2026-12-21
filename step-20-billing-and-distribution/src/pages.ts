import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { AppAuth } from "./auth.js";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function extractSignedOAuthQuery(searchParams: URLSearchParams): string {
  if (!searchParams.has("sig")) return "";
  const signedNames = new Set([
    "sig",
    "ba_param",
    ...searchParams.getAll("ba_param"),
  ]);
  const out = new URLSearchParams();
  for (const [key, value] of searchParams.entries()) {
    if (signedNames.has(key)) out.append(key, value);
  }
  return out.toString();
}

function htmlPage(title: string, body: string): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Stockroom MCP</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #e2e8f0; padding: 16px; }
    main { width: 100%; max-width: 440px; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,.35); }
    h1 { margin: 0 0 6px; font-size: 1.35rem; color: #f8fafc; }
    p.sub { margin: 0 0 20px; font-size: 0.92rem; color: #94a3b8; line-height: 1.45; }
    label { display: block; font-size: 0.85rem; margin: 12px 0 4px; color: #cbd5e1; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
    button { width: 100%; margin-top: 16px; padding: 11px 14px; border: 0; border-radius: 8px; font-weight: 600; font-size: 0.95rem; cursor: pointer; background: #3b82f6; color: white; }
    button.secondary { background: #334155; color: #e2e8f0; margin-top: 10px; }
    .tabs { display: flex; gap: 8px; margin-bottom: 16px; }
    .tabs button { margin-top: 0; flex: 1; background: #0f172a; border: 1px solid #334155; color: #94a3b8; }
    .tabs button.active { background: #1d4ed8; border-color: #3b82f6; color: #ffffff; }
    .box { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 14px; margin: 14px 0; font-size: 0.9rem; }
    .pill { display: inline-block; padding: 2px 8px; margin: 2px 4px 2px 0; border-radius: 999px; background: #1e3a8a; color: #bfdbfe; font-size: 0.8rem; }
    .error { color: #fca5a5; background: #450a0a; border: 1px solid #7f1d1d; padding: 10px 12px; border-radius: 8px; margin-top: 12px; font-size: 0.88rem; display: none; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <main>${body}</main>
</body>
</html>`,
    {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}

/** Handle interactive HTML routes (`/login`, `/consent`, `/select-organization`, `/account`). */
export async function handleAuthPages(
  request: Request,
  env: Env,
  auth: AppAuth,
): Promise<Response | null> {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);

  if (url.pathname === "/login") {
    return htmlPage(
      "Sign in",
      `<h1>Stockroom MCP Sign-In</h1>
      <p class="sub">Sign in or create an account to connect Claude or ChatGPT to your company's Stockroom sales data.</p>
      <div class="tabs">
        <button id="tab-in" class="active" type="button">Sign in</button>
        <button id="tab-up" type="button">Create account</button>
      </div>
      <form id="auth-form">
        <div id="name-wrap" class="hidden">
          <label for="name">Full name (personal company will be created automatically)</label>
          <input id="name" name="name" type="text" autocomplete="name" placeholder="Ali Raza" />
        </div>
        <label for="email">Email</label>
        <input id="email" name="email" type="email" required autocomplete="email" placeholder="ali@company.com" />
        <label for="password">Password (min 8 chars)</label>
        <input id="password" name="password" type="password" required minlength="8" autocomplete="current-password" />
        <button id="submit-btn" type="submit">Sign in & Continue</button>
      </form>
      <div id="err" class="error"></div>
      <script>
        let mode = "signin";
        const tabIn = document.getElementById("tab-in");
        const tabUp = document.getElementById("tab-up");
        const nameWrap = document.getElementById("name-wrap");
        const nameInput = document.getElementById("name");
        const submitBtn = document.getElementById("submit-btn");
        const errBox = document.getElementById("err");

        function setMode(next) {
          mode = next;
          tabIn.classList.toggle("active", mode === "signin");
          tabUp.classList.toggle("active", mode === "signup");
          nameWrap.classList.toggle("hidden", mode === "signin");
          nameInput.required = mode === "signup";
          submitBtn.textContent = mode === "signin" ? "Sign in & Continue" : "Create account & Continue";
          errBox.style.display = "none";
        }
        tabIn.onclick = () => setMode("signin");
        tabUp.onclick = () => setMode("signup");

        function getOAuthQuery() {
          const params = new URLSearchParams(window.location.search);
          if (!params.has("sig")) return "";
          const allowed = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
          const out = new URLSearchParams();
          for (const [k, v] of params.entries()) if (allowed.has(k)) out.append(k, v);
          return out.toString();
        }

        document.getElementById("auth-form").addEventListener("submit", async (e) => {
          e.preventDefault();
          errBox.style.display = "none";
          submitBtn.disabled = true;
          try {
            const oauthQuery = getOAuthQuery();
            const payload = {
              email: document.getElementById("email").value.trim(),
              password: document.getElementById("password").value,
              ...(mode === "signup" ? { name: nameInput.value.trim() || "Stockroom User" } : {}),
              ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
            };
            const endpoint = mode === "signin" ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email";
            const res = await fetch(endpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json", "Accept": "application/json" },
              credentials: "include",
              body: JSON.stringify(payload),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
              throw new Error(data.message || data.error_description || data.error || "Authentication failed");
            }
            if (data.redirect && data.url) {
              window.location.assign(data.url);
              return;
            }
            window.location.assign("/account");
          } catch (err) {
            errBox.textContent = err.message || String(err);
            errBox.style.display = "block";
          } finally {
            submitBtn.disabled = false;
          }
        });
      </script>`,
    );
  }

  if (url.pathname === "/select-organization") {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) {
      return Response.redirect(`${url.origin}/login${url.search}`, 302);
    }

    const orgRows = await env.AUTH_DB.prepare(
      `SELECT o."id" AS id, o."name" AS name, m."role" AS role ` +
        `FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" ` +
        `WHERE m."userId" = ?1 ORDER BY m."createdAt" ASC`,
    )
      .bind(session.user.id)
      .all<{ id: string; name: string; role: string }>();

    const buttons = orgRows.results
      .map(
        (org) =>
          `<button class="org-btn" type="button" data-org-id="${escapeHtml(org.id)}">${escapeHtml(org.name)} (${escapeHtml(org.role)})</button>`,
      )
      .join("");

    return htmlPage(
      "Choose Company",
      `<h1>Choose Company</h1>
      <p class="sub">Select which Stockroom company this MCP connection should act for. You cannot switch companies mid-session.</p>
      <div id="org-list">${buttons || "<p>No companies found for this account.</p>"}</div>
      <div id="err" class="error"></div>
      <script>
        const errBox = document.getElementById("err");
        function getOAuthQuery() {
          const params = new URLSearchParams(window.location.search);
          if (!params.has("sig")) return "";
          const allowed = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
          const out = new URLSearchParams();
          for (const [k, v] of params.entries()) if (allowed.has(k)) out.append(k, v);
          return out.toString();
        }
        const oauthQuery = getOAuthQuery();
        for (const btn of document.querySelectorAll(".org-btn")) {
          btn.addEventListener("click", async () => {
            errBox.style.display = "none";
            try {
              const res = await fetch("/api/auth/organization/set-active", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Accept": "application/json" },
                credentials: "include",
                body: JSON.stringify({ organizationId: btn.dataset.orgId }),
              });
              if (!res.ok) throw new Error("Failed to select company");
              const contRes = await fetch("/api/auth/oauth2/continue", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Accept": "application/json" },
                credentials: "include",
                body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
              });
              const contData = await contRes.json().catch(() => ({}));
              if (!contRes.ok || !contData.url) {
                throw new Error(contData.message || contData.error_description || "Failed to resume authorization");
              }
              window.location.assign(contData.url);
            } catch (err) {
              errBox.textContent = err.message || String(err);
              errBox.style.display = "block";
            }
          });
        }
      </script>`,
    );
  }

  if (url.pathname === "/consent") {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) {
      return Response.redirect(`${url.origin}/login${url.search}`, 302);
    }

    const oauthQuery = extractSignedOAuthQuery(url.searchParams);
    const { secret } = await auth.$context;
    const verified = oauthQuery
      ? await verifyOAuthQueryParams(oauthQuery, secret)
      : false;
    if (!verified) {
      return htmlPage(
        "Invalid Request",
        `<h1>Invalid Authorization Request</h1>
        <p class="sub">Missing or invalid signed OAuth query parameters. Please restart the connection from Claude or ChatGPT.</p>`,
      );
    }

    const activeOrgId = (
      session.session as { activeOrganizationId?: string | null }
    ).activeOrganizationId;
    const orgRow = activeOrgId
      ? await env.AUTH_DB.prepare(
          `SELECT o."name" AS name, m."role" AS role FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" WHERE m."organizationId" = ?1 AND m."userId" = ?2 LIMIT 1`,
        )
          .bind(activeOrgId, session.user.id)
          .first<{ name: string; role: string }>()
      : null;

    const clientId = url.searchParams.get("client_id") ?? "MCP Client";
    const scopes = (url.searchParams.get("scope") ?? "openid profile email")
      .split(/\s+/)
      .filter(Boolean);
    const scopePills = scopes
      .map((s) => `<span class="pill">${escapeHtml(s)}</span>`)
      .join("");

    return htmlPage(
      "Authorize Connection",
      `<h1>Authorize Stockroom MCP</h1>
      <p class="sub">Signed in as <strong>${escapeHtml(session.user.email)}</strong></p>
      <div class="box">
        <div><strong>Client:</strong> ${escapeHtml(clientId)}</div>
        <div style="margin-top:8px;"><strong>Company:</strong> ${escapeHtml(orgRow?.name ?? "Personal Company")} (${escapeHtml(orgRow?.role ?? "admin")})</div>
        <div style="margin-top:8px;"><strong>Requested scopes:</strong><br/>${scopePills}</div>
      </div>
      <button id="allow-btn" type="button">Allow Access</button>
      <button id="deny-btn" class="secondary" type="button">Deny</button>
      <div id="err" class="error"></div>
      <script>
        const oauthQuery = ${JSON.stringify(oauthQuery)};
        const errBox = document.getElementById("err");
        async function submitConsent(accept) {
          errBox.style.display = "none";
          try {
            const res = await fetch("/api/auth/oauth2/consent", {
              method: "POST",
              headers: { "Content-Type": "application/json", "Accept": "application/json" },
              credentials: "include",
              body: JSON.stringify({ accept, oauth_query: oauthQuery }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
              throw new Error(data.message || data.error_description || data.error || "Consent submission failed");
            }
            if (data.url) {
              window.location.assign(data.url);
              return;
            }
            throw new Error("Missing redirect URL from authorization server.");
          } catch (err) {
            errBox.textContent = err.message || String(err);
            errBox.style.display = "block";
          }
        }
        document.getElementById("allow-btn").onclick = () => submitConsent(true);
        document.getElementById("deny-btn").onclick = () => submitConsent(false);
      </script>`,
    );
  }

  if (url.pathname === "/account") {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) {
      return Response.redirect(`${url.origin}/login`, 302);
    }
    const activeOrgId = (
      session.session as { activeOrganizationId?: string | null }
    ).activeOrganizationId;
    return htmlPage(
      "Account",
      `<h1>Signed In</h1>
      <p class="sub">Email: <strong>${escapeHtml(session.user.email)}</strong></p>
      <div class="box">Active company ID: <code>${escapeHtml(activeOrgId ?? "none")}</code></div>
      <section id="billing" class="box">
        <strong>Plan &amp; Billing</strong>
        <p class="sub" style="margin-top:6px;">
          Plans (Free, Pro, Team) and monthly usage are enforced per company on the server.
          Payment happens strictly on Stripe's hosted Checkout page (test mode), never inside the chat or a widget.
          Ask a company owner or admin to run <code>get_my_plan</code> or <code>upgrade_plan</code> in Claude or ChatGPT to open a fresh Stripe Checkout link.
        </p>
      </section>
      <p class="sub">You can close this tab and connect from Claude or ChatGPT to <code>/mcp</code>.</p>`,
    );
  }

  return null;
}
