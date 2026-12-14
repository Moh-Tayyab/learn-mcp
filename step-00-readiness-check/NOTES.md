# Step 00: Readiness Check Notes

## Environment & Tool Versions

Verified on November 27, 2026 in `/home/muhammadtayyab/FDE_Hackathon` (fork: `https://github.com/Moh-Tayyab/learn-mcp`):

- **Node.js:** `v24.22.3` (`nvm` default set to `24`)
- **npm:** `11.19.1`
- **Git:** `git version 2.43.0`
- **Wrangler:** `4.168.0` (`npx wrangler --version`) — authenticated via `wrangler login` (OAuth)
- **Remotes:**
  - `origin`: `https://github.com/Moh-Tayyab/learn-mcp.git`
  - `upstream`: `https://github.com/panaversity/learn-mcp.git`
- **Accounts & Plan Strategy:** Free accounts (Cloudflare Free, Neon Free, Claude Free, ChatGPT Free). Using Antigravity as the coding agent while enforcing human-in-the-loop Git review (`AGENTS.md`).

## Readiness Check Results

| Check | Passed? | What I read / Notes |
| --- | --- | --- |
| 1. Git and GitHub | Yes | Forked `panaversity/learn-mcp` to `Moh-Tayyab/learn-mcp` and cloned locally; committed `step-00: readiness check` (`46e21e6`), tagged `step-00-done`, and pushed both to `origin` (tag verified on the fork). This closing `NOTES.md` update is committed and the tag moved in GitHub Desktop. |
| 2. The terminal | Yes | Verified `node v24.22.3` (>= 24), `npm 11.19.1`, `git 2.43.0`, and `wrangler 4.168.0`. |
| 3. Reading TypeScript | Yes | Ran the README `checkStock` function and confirmed all three answers: (1) `checkStock({ sku: "A-1", quantity: 2.5 }, url)` returns `{ ok: false, message: "sku and a positive whole quantity are required" }` because Zod `.int()` rejects 2.5 at `safeParse`, before any request is sent (verified: zero fetch calls); (2) `await` is needed because `fetch` returns a promise, so `await` waits for the response before the next line uses it; (3) a 404 from the stock service returns `{ ok: false, message: "Stock service answered 404" }` because `res.ok` is false for any status outside 200–299. |
| 4. HTTP, JSON and APIs | Yes (verified locally) | Verified `https://api.github.com/repos/panaversity/learn-mcp` returns `HTTP/2 200`, `content-type: application/json; charset=utf-8`, `"default_branch": "main"` (missing repo returns `404`). |
| 5. SQL basics | Yes | Predicted the result, then ran the README query against the sample tables: exactly one row: Karachi Foods with sales 500. `WHERE o.total > 100` removes order 12 (total 50) before grouping, so Lahore Traders has no rows left and does not appear; Karachi Foods' 300 + 200 sum to 500. `orders.customer_id` is a foreign key pointing at the primary key `customers.id`. |
| 6. Keeping secrets safe | Yes (verified `.gitignore`) | Verified `.gitignore` excludes `.dev.vars`, `.dev.vars.*`, `.env`, `.env.*`, `node_modules/`, and `.wrangler/`; production secrets use `wrangler secret put`; leaked keys must be rotated immediately. |
| 7. Working with AI coding partner | Yes (Antigravity workflow) | Using Antigravity locally with `AGENTS.md` / `CLAUDE.md` rules and `.claude/skills/` (`build-mcp-server`, `build-mcp-app`, `build-mcpb`) under human-in-the-loop Git control (AI never commits or pushes). |
