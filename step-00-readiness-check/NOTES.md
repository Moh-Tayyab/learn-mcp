# Step 00: Readiness Check Notes

Route: FDE Hackathon
Hours: in class 3 · at home 4 · total 7

## Environment & Tool Versions

Verified on December 27, 2026 in `/home/muhammadtayyab/FDE_Hackathon` (fork: `https://github.com/Moh-Tayyab/learn-mcp`):

- **Node.js:** `v24.22.3` (`nvm` default `24`; `~/.bashrc` now puts the Node 24.22.3 bin directory first)
- **npm:** `11.19.1`
- **Git:** `git version 2.43.0`
- **Cloudflare CLI:** `cf 1.4.0` (`npx cf --version` and `cf --version`)
- **Remotes:**
  - `origin`: `https://github.com/Moh-Tayyab/learn-mcp.git`
  - `upstream`: `https://github.com/panaversity/learn-mcp.git`
- **Zero-cost AI workflow:** OpenCode with the free `opencode/deepseek-v4.1-flash-free` model, reading `AGENTS.md`, with human-in-the-loop Git review (AI never commits or pushes). Free plans: Cloudflare Free, Neon Free, Claude Free, ChatGPT Free.

## Skills Verification

Installed the bootcamp's two skills from `upstream/main` into `~/.agents/skills/` so OpenCode can use them without a paid Claude plan:

- **work-checker:** `~/.agents/skills/work-checker/SKILL.md` — ran `python3 ~/.agents/skills/work-checker/scripts/check.py selftest`: **38 of 38 tests passed.**
- **practice-questions:** `~/.agents/skills/practice-questions/SKILL.md` — ran `python3 ~/.agents/skills/practice-questions/scripts/practice.py selftest`: **37 of 37 tests passed.**
- **Built-in MCP skills:** `build-mcp-server`, `build-mcp-app`, and `build-mcpb` are available from `.claude/skills/`.

## Readiness Check Results

| Check | Passed? | What I read / Notes |
| --- | --- | --- |
| 1. Git and GitHub | Yes | Forked `panaversity/learn-mcp` to `Moh-Tayyab/learn-mcp` and cloned locally; earlier commit `46e21e6` was tagged `step-00-done` and pushed. This refreshed `NOTES.md` is uncommitted: review it, commit/push in GitHub Desktop, and update the tag there. |
| 2. The terminal | Yes | Verified in a fresh shell: `node v24.22.3` (>= 24.22.1), `npm 11.19.1`, `git 2.43.0`, and `npx cf 1.4.0`. Fixed `.bashrc`, which had pinned Node 22 ahead of the nvm default. |
| 3. Reading TypeScript | Yes | Ran the README `checkStock` function and confirmed all three answers: (1) `checkStock({ sku: "A-1", quantity: 2.5 }, url)` returns `{ ok: false, message: "sku and a positive whole quantity are required" }` because Zod `.int()` rejects 2.5 at `safeParse`, before any request is sent (verified: zero fetch calls); (2) `await` is needed because `fetch` returns a promise, so `await` waits for the response before the next line uses it; (3) a 404 from the stock service returns `{ ok: false, message: "Stock service answered 404" }` because `res.ok` is false for any status outside 200–299. |
| 4. HTTP, JSON and APIs | Yes (verified locally) | Verified `https://api.github.com/repos/panaversity/learn-mcp` returns `HTTP/2 200`, `content-type: application/json; charset=utf-8`, `"default_branch": "main"` (missing repo returns `404`). |
| 5. SQL basics | Yes | Predicted the result, then ran the README query against the sample tables: exactly one row: Karachi Foods with sales 500. `WHERE o.total > 100` removes order 12 (total 50) before grouping, so Lahore Traders has no rows left and does not appear; Karachi Foods' 300 + 200 sum to 500. `orders.customer_id` is a foreign key pointing at the primary key `customers.id`. |
| 6. Keeping secrets safe | Yes (verified `.gitignore`) | Verified `.gitignore` excludes `.dev.vars`, `.dev.vars.*`, `.env`, `.env.*`, `node_modules/`, and local state; deployed secrets belong in Cloudflare's secret store or ignored `.dev.vars*` files, never in git. Leaked keys must be rotated immediately. |
| 7. Working with AI coding partner | Yes (OpenCode zero-cost workflow) | OpenCode with a free model reads `AGENTS.md` and follows human-in-the-loop rules. `work-checker` and `practice-questions` are installed in `~/.agents/skills/`, both self-tests pass, and the built-in MCP skills are available. I review diffs and perform all Git commits, tags, and pushes myself in GitHub Desktop. |

## Reflection

- **What I learned:** PATH precedence decides which installed tool actually runs, even when a newer version is installed and set as the nvm default.
- **What was hard and how I got past it:** My Node 24 install was hidden by a hardcoded Node 22 PATH in `~/.bashrc`; after checking a fresh shell I fixed the PATH order and installed `cf` 1.4.0 under Node 24.
- **What I will learn next on my own:** How Cloudflare's `cf` CLI and typed `cloudflare.config.ts` configure Workers and Durable Objects, starting from the Cloudflare docs and Step 01.
