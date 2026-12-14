https://learn-mcp-step-10.moh-tayyab.workers.dev/mcp

# Step 10 Notes — Skills over MCP: Shared Workflows & Per-Company Playbooks

- **Live MCP Endpoint:** `https://learn-mcp-step-10.moh-tayyab.workers.dev/mcp`
- **Live Worker Version:** `9daaf08b-d2f2-4da3-baff-923c0068561b`
- **OAuth Login / Company Picker:** `https://learn-mcp-step-10.moh-tayyab.workers.dev/login`
- **Cloudflare Tooling & Config:** Cloudflare CLI `cf@1.0.0`, [cloudflare.config.ts](cloudflare.config.ts), [vite.config.ts](vite.config.ts) (`@cloudflare/vite-plugin@2.0.3`), `compatibilityDate: "2026-12-11"` (no `nodejs_compat`)
- **Cloudflare Bindings (Dedicated to Step 10):**
  - `AI`: Workers AI (`@cf/baai/bge-m3`, `1,024` dimensions)
  - `AUTH_DB`: D1 `learn-mcp-step-10-auth` (`a2b144c5-d469-47b6-96b5-0decb719c33d`)
  - `TENANT_KV`: KV `TENANT_KV_STEP_10` (`62ab7f5523fc4733b1219e3a3a6d2922`)
  - `HYPERDRIVE`: `learn-mcp-step-10-shared` (`9103beda1694459d83a5d84ed3cfb11f` -> Neon branch `step-10`, DB `neondb`, role `stockroom_app`, `caching.disabled = true`)
  - `HYPERDRIVE_ENTERPRISE`: `learn-mcp-step-10-enterprise` (`4862994f18f44ffb8daaae60a35a3732` -> Neon branch `step-10`, DB `stockroom_enterprise`, role `stockroom_app`, `caching.disabled = true`)
- **Neon Branch:** `step-10` (`br-odd-forest-be95x8p0`, endpoint `ep-raspy-flower-be1wou6r.c-9.us-east-2.aws.neon.tech`), branched from `step-09`

---

## 1. Official MCP Skills Extension (`@modelcontextprotocol/server/ext/skills`)

[src/skills.ts](src/skills.ts) wires `SkillsExtension` and `skillEntry` from `@modelcontextprotocol/server/ext/skills` directly into the `McpServer` created inside `createMcpHandler` ([src/index.ts](src/index.ts)), avoiding any hand-rolled `skills/list` or `skills/get` handlers:

- **What `SkillsExtension` handles automatically:**
  - Advertises the `io.modelcontextprotocol/skills` capability during both modern 2026-07-28 `server/discover` and legacy 2025-11-25 `initialize` handshakes.
  - Registers `skills/list`, `skills/get`, and the `skill://{+path}` resource template (`resources/list` + `resources/read`).
  - Validates `SKILL.md` YAML frontmatter rules and directory alignment via `skillEntry(...)`, and computes WebCrypto `sha256:{hex}` digests and exact UTF-8 byte `size` values for every file listed in `resources`. When any byte changes, the digest changes immediately so clients invalidate cached approvals and re-prompt before reusing the modified skill.
- **Shared workflow skill (`skill://monthly-sales-review/SKILL.md` + `references/KPI_FORMULAS.md`):**
  - Source files live cleanly in [src/skills/monthly-sales-review/SKILL.md](src/skills/monthly-sales-review/SKILL.md) and [src/skills/monthly-sales-review/references/KPI_FORMULAS.md](src/skills/monthly-sales-review/references/KPI_FORMULAS.md), compiled into [src/generated/skills.ts](src/generated/skills.ts) by `npm run build:skills` ([scripts/build-skills.mjs](scripts/build-skills.mjs)).
  - Contains **zero company-specific figures**. Orchestrates `get_company_settings`, `company-playbook`, `get_sales_summary` (`SalesChart`), `list_orders` (`OrdersTable`), `get_order`, `search_sales_policy`, `find_products`, `open_order_form` (`OrderForm`), and `create_order` into a repeatable 4-section closeout report.
- **Tool vs. Skill description refinement ([src/tools.ts](src/tools.ts)):** Multi-tool workflow sequences (when to call `get_sales_summary` vs `list_orders`, or preferring `open_order_form` before `create_order`) moved into `monthly-sales-review/SKILL.md`, while individual tool schemas and descriptions stay concise and retain strict single-tool invariants (page limits `1-50`, Forced RLS tenant scope, policy abstention rules, and `403` admin checks).

---

## 2. Per-Company Playbook Isolation, Caller Visibility & Quoting

- **Schema & Forced RLS ([db/migrations/008_company_playbooks.sql](db/migrations/008_company_playbooks.sql)):** Added `public.company_playbooks` (`org_id`, `sales_targets`, `product_terms`, `sign_off_steps`, `updated_at`) across both `neondb` and `stockroom_enterprise`, with `CHECK (char_length(...) BETWEEN 1 AND 500)`, `TRUNCATE` revoked, `stockroom_app` granted `SELECT, INSERT, UPDATE` only, and Forced RLS (`USING` and `WITH CHECK` on `NULLIF(current_setting('app.tenant_id', true), '')`). Distinct realistic playbooks are seeded via [scripts/seed.mjs](scripts/seed.mjs) for `demo-stockroom`, `org-shared-bazaar`, and `org-ent-crescent`.
- **Admin updates & digest rotation:** `update_company_playbook` ([src/tools.ts](src/tools.ts), [src/playbook-queries.ts](src/playbook-queries.ts)) rejects non-admin callers with `Forbidden (403)`, enforces strict Zod `.min(3).max(500)` bounds on `salesTargets`, `productTerms`, and `signOffSteps`, persists through `forTenant` Forced RLS, and returns the newly computed `skill://company-playbook/SKILL.md` SHA-256 digest and byte size.
- **Quoted plain data against prompt injection:** `renderCompanyPlaybookMarkdown` in [src/skills.ts](src/skills.ts) keeps YAML frontmatter fixed and static (never interpolating admin text into frontmatter keys), adds an explicit non-instruction boundary notice, and formats every line of admin text through `formatQuotedPlaybookData` (`> ...` Markdown blockquote lines), keeping embedded `---` separators or `# Heading` strings inside the quoted data block.
- **Caller-scoped caching & `-32602` error semantics:** Because `skills/list` and `company-playbook` vary by authenticated caller, `SkillsExtension` is configured with `cacheHint: { ttlMs: 0, cacheScope: "private" }` (emitting `cacheScope: "private"`, `ttlMs: 0` on 2026-07-28 `skills/list`, `skills/get`, and `resources/read` results alongside HTTP `Cache-Control: private, no-store` and `Vary: Authorization`). `listResources()` returns static metadata without touching Postgres, and `skills/get` on any unknown or guessed cross-tenant URI (e.g. `skill://org-ent-crescent/company-playbook/SKILL.md`) returns `undefined`, which `SkillsExtension` translates into JSON-RPC `-32602` without disclosing tenant existence.

---

## 3. Client Support Status (`io.modelcontextprotocol/skills`)

Per the official MCP [Extension Support Matrix](https://modelcontextprotocol.io/extensions/client-matrix) and live client testing on December 11, 2026:
- Support for `io.modelcontextprotocol/skills` is still rolling out across clients: Anthropic enabled public beta support in `Claude` / `Claude Code`, while `ChatGPT` lists partial support (skill import during plugin setup on MCP servers, rather than live dynamic `skills/list` / `resources/read` lookups inside standard custom MCP chats), alongside partial support in `MCP Inspector` (`--verify`) and `Cherry Studio`.
- Accordingly, `company-playbook` and `monthly-sales-review` are also exposed through standard MCP `resources/list` + `resources/read` (`skill://...`) alongside `update_company_playbook`, and full extension negotiation (`skills/list`, `skills/get`, `resources/read`, digests, and `cacheScope: "private"`) was verified in Claude (`claude.png`), the Workers Vitest harness, and the live Cloudflare edge endpoint.

---

## 4. Verification & Client Testing Status

**Automated & Local Checks (verified clean after final edits):**
- `npm run build:skills && npm run build:widgets`: bundled `monthly-sales-review` (`3768 B` `SKILL.md` + `1013 B` `references/KPI_FORMULAS.md`) and all 3 single-file React widgets (`463.1 KiB`, `461.2 KiB`, `464.4 KiB`).
- `npm run typecheck`: clean (`cf workers types`, `tsc`, `tsc -p test/tsconfig.json`, `tsc -p widgets/tsconfig.json`).
- `npm test` (`workerd`, `EMBED_MODE=test`): **4 files, 11 / 11 tests passed** (`isolation.test.ts`, `pgvector.test.ts`, `widgets.test.ts`, and [tests/tenancy/skills.test.ts](tests/tenancy/skills.test.ts)), plus [.github/workflows/step-10-ci.yml](../.github/workflows/step-10-ci.yml).
- `npm run eval:retrieval -- --mode=test --offline`: `10 / 10` top-3 policy matches, `2 / 2` abstentions, `3 / 3` SKU recall.
- `npm run db:verify-tenancy`: `PASS` on both `neondb` and `stockroom_enterprise` on Neon branch `step-10` (all 10 public tables, including `company_playbooks` Forced RLS + `42501` cross-tenant insert block).
- `npm run build && npx cf deploy --prebuilt --dry-run`: clean build (`6329.39 KiB` upload / `1553.57 KiB` gzip).

**Live Edge Verification (`https://learn-mcp-step-10.moh-tayyab.workers.dev`):**
- `/health` -> `{"ok":true,"step":"10","worker":"learn-mcp-step-10"}`; unauthenticated `/mcp` -> `401`; `/.well-known/oauth-protected-resource` points to `https://learn-mcp-step-10.moh-tayyab.workers.dev/mcp`.
- End-to-end live PKCE OAuth check across `org-shared-bazaar` (Shared `HYPERDRIVE`) and `org-ent-crescent` (Enterprise `HYPERDRIVE_ENTERPRISE`) verified `server/discover` capability (`io.modelcontextprotocol/skills`), `skills/list` (`Cache-Control: private, no-store`, `cacheScope: "private"`), `resources/read` content isolation (`600,000 PKR` vs `$50,000 USD`), SHA-256 digest rotation via `update_company_playbook` on Shared without affecting Enterprise, and `-32602` on guessed cross-tenant URIs. Seeded playbook text was restored and temporary D1 test records were cleaned up afterwards.

**Client Testing Status:**
- **Claude ([claude.png](claude.png), [claude-chart.png](claude-chart.png)):** Verified `demo-stockroom` (`shared`, `PKR`) end-to-end. Claude followed the 4-section workflow from `skill://monthly-sales-review/SKILL.md` (`1. Executive summary`, `2. Category and product performance`, `3. Policy and operational exceptions`, `4. Next actions`), loaded `skill://company-playbook/SKILL.md` (`750,000 PKR` monthly target), rendered `SalesChart` (`Grains & Staples` 61.8%, `Home Care` 38.2% for November 2026: `55,000 PKR` from `ORD-1015`) and `OrdersTable`, cited `discount-policy.md:2`, `discount-policy.md:4`, `credit-and-shipping.md:2`, and `credit-and-shipping.md:3`, updated `salesTargets` with `update_company_playbook`, and verified the re-read `skill://company-playbook/SKILL.md` SHA-256 hash rotated (`869f7db4...` / `1389` bytes -> `0f6a999c...` / `1508` bytes).
- **ChatGPT ([chatgpt.png](chatgpt.png), [chatgpt-chart.png](chatgpt-chart.png)):** Verified `demo-stockroom` (`shared`, `PKR`, `Admin`) in ChatGPT custom MCP mode. `SalesChart` (November 2026 product breakdown: `RICE-10K` `PKR 34,000` / `61.8%`, `DET-3K` `PKR 21,000` / `38.2%`), `OrdersTable` (`ORD-DC4DC0`..`ORD-1001`), `get_company_settings`, and `search_sales_policy` (`discount-policy.md`, line 4) worked end-to-end, while ChatGPT reported `Blocked — source skill unavailable` for reading `skill://monthly-sales-review/SKILL.md` and `skill://company-playbook/SKILL.md` directly in chat (matching ChatGPT's partial import-time `io.modelcontextprotocol/skills` support in the extension matrix) and exposed `update_company_playbook` cleanly without overwriting existing playbook targets.

---

## 5. Project Defence Video (Milestone 3)

- **Video link (<= 5 min):** https://drive.google.com/file/d/1WxtZnRzSRVwggnvl_FyOHvKAdxM0aVBT/view?usp=drive_link

---

## 6. Reflection

- **What I learned:** Implementing skills through `@modelcontextprotocol/server/ext/skills` (`SkillsExtension` + `skillEntry`) handles YAML validation, canonical `skill://` resource templates, `-32602` errors on unlisted URIs, and WebCrypto SHA-256 digests consistently across workers, while isolating admin-managed text inside line-prefixed `>` blockquote data sections prevents untrusted inputs from breaking frontmatter or acting as instructions.
- **What was hard and how I got past it:** `@modelcontextprotocol/server@2.4.0` strictly enforces SEP-2243 standard headers (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`) and 2026-07-28 per-request `_meta` envelopes before attaching `cacheScope: "private"`, while calling Postgres inside `listResources()` initially broke mocked widget tests; keeping `listResources()` purely metadata-driven and adding spec-compliant 2026 headers + modern envelopes cleanly resolved both while preserving legacy 2025 handshake support.
- **What I will learn next on my own:** Exercising `monthly-sales-review` and `company-playbook` interactively in MCP Inspector, Claude, and ChatGPT to record the Milestone 3 defence before building per-user Durable Objects (`draft orders` and rate limits) in Step 11.
