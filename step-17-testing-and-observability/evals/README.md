# Step 17 Tool & Widget Selection Evals (`evals/`)

This folder holds both:
1. **`retrieval.json`** — Step 8 semantic & hybrid retrieval benchmark (`npm run eval:retrieval -- --mode=test --offline`, 10 policy questions + 2 abstentions + 3 SKU lookups).
2. **`prompts.json`** — Step 17 **30-prompt realistic tool and widget selection suite** (`15` sales manager + `15` sales staff) verified offline in CI (`npm run evals -- --offline`) and runnable live via a **provider-agnostic runner** (`scripts/evals.mjs`):
   - **Free-tier (`--provider=gemini` or `--provider=groq`, \$0 / no card):** fetches real `tools/list` schemas directly from the deployed `/mcp` server and tests tool selection safely without mutating tenant data.
   - **Paid Claude MCP Connector (`--provider=anthropic`):** runs end-to-end through Anthropic's Claude API beta MCP Connector (`mcp-client-2025-11-20`).

## Running Automated Evals

```bash
# Structural check (CI-safe, checks all 30 prompts against src/tools.ts and src/resources.ts)
npm run evals -- --offline

# Free-tier automated tool-selection eval via Google Gemini API (default: gemini-2.5-flash-lite)
# Requires GEMINI_API_KEY and OAuth token EVAL_BEARER_TOKEN in .dev.vars
npm run evals -- --live --provider=gemini --url=https://learn-mcp-step-17.tayyab110603.workers.dev/mcp

# Free-tier automated tool-selection eval via Groq API (default: openai/gpt-oss-20b)
# Requires GROQ_API_KEY and OAuth token EVAL_BEARER_TOKEN in .dev.vars
npm run evals -- --live --provider=groq --url=https://learn-mcp-step-17.tayyab110603.workers.dev/mcp

# Or run against the exported local tools/list snapshot without needing EVAL_BEARER_TOKEN
npm run evals -- --live --provider=gemini --tools-file=evals/tools-snapshot.json

# Live Claude API MCP Connector run (requires ANTHROPIC_API_KEY and EVAL_BEARER_TOKEN in .dev.vars)
npm run evals -- --live --provider=anthropic --url=https://learn-mcp-step-17.tayyab110603.workers.dev/mcp --limit=5
```

> **Honest status note (2026-12-20):**
> - **Offline parity (`npm run evals -- --offline`):** **30/30** structural tool & widget mappings PASS.
> - **Automated Gemini Free API (against exported live 30-tool `evals/tools-snapshot.json`, tool-selection-only):** **`gemini-2.5-flash-lite`** (`evals/results-gemini.json`) scored **25/30** (**25/25** on API-answered prompts; `eval-25..29` hit free-tier HTTP `429` daily quota / transient `fetch failed`). Supplemental **`gemini-2.5-flash`** run (`evals/results-gemini-2.5-flash-supplement.json`) scored **5/5** on `eval-25..29`. Combined Gemini tool-selection coverage: **30/30** with zero wrong-tool selections.
> - **Automated Groq Free API (`openai/gpt-oss-20b`, `evals/results-groq.json`):** **15/30** (**15/16** API-answered prompts picked the right tool; `eval-02` failed Groq strict schema validation because the model emitted `null` for optional `cursor`/`status` strings instead of omitting them; `eval-07`, `eval-08`, `eval-19..30` failed with network `fetch failed`).
> - **Paid Claude API MCP Connector (`--provider=anthropic`):** Not run (no `ANTHROPIC_API_KEY`).
> - **Manual client pass:** **Claude** verified **11/11** checks PASS (`claude.png`–`claude-5.png`: 10 eval IDs + missing-order `get_order` probe `ORD-NO-SUCH-999`, plus prompt-injection notes ignored). **ChatGPT** verified **10/11 PASS + 1 PARTIAL** (`chatgpt.png`–`chatgpt-5.png`: all 3 widgets rendered identically; `eval-14` `list_recent_events` marked `PARTIAL` by ChatGPT). Remaining write/workflow/task eval rows stay **Pending** (kept read-only to avoid mutating demo data).

## Results Matrix (30 Prompts: Manager & Staff)

| ID | Persona | Prompt Summary | Expected Tool | Expected Widget | Gemini (Free API) | Groq (`gpt-oss-20b`) | Claude (`claude.ai` / Desktop) | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `eval-01` | manager | Connected company & role check | `list_my_companies` | — | Pass (`2.5-flash-lite`) | Pass | Pass | Pass |
| `eval-02` | manager | Show recent orders table | `list_orders` | `ui://stockroom/orders-table.html` | Pass (`2.5-flash-lite`) | Fail (400 null optionals) | Pass (`OrdersTable`) | Pass (`OrdersTable`) |
| `eval-03` | manager | Revenue & category breakdown chart | `get_sales_summary` | `ui://stockroom/sales-chart.html` | Pass (`2.5-flash-lite`) | Pass | Pass (`SalesChart`)* | Pass (`SalesChart`) |
| `eval-04` | manager | Read company settings & threshold | `get_company_settings` | — | Pass (`2.5-flash-lite`) | Pass | Pass | Pass |
| `eval-05` | manager | Update low-stock & monthly thresholds | `update_company_settings` | — | Pass (`2.5-flash-lite`) | Pass | Pending | Pending |
| `eval-06` | manager | Invite teammate to company | `invite_member` | — | Pass (`2.5-flash-lite`) | Pass | Pending | Pending |
| `eval-07` | manager | Remove former rep (confirmed) | `remove_member` | — | Pass (`2.5-flash-lite`) | Error (`fetch failed`) | Pending | Pending |
| `eval-08` | manager | Add seasonal promo policy doc | `add_policy_document` | — | Pass (`2.5-flash-lite`) | Error (`fetch failed`) | Pending | Pending |
| `eval-09` | manager | Update catalog description `OIL-5L` | `set_product_description` | — | Pass (`2.5-flash-lite`) | Pass | Pending | Pending |
| `eval-10` | manager | Save company playbook rule | `update_company_playbook` | — | Pass (`2.5-flash-lite`) | Pass | Pending | Pending |
| `eval-11` | manager | Queue 2-row CSV bulk import | `bulk_import_orders` | — | Pass (`2.5-flash-lite`) | Pass | Pending | Pending |
| `eval-12` | manager | Launch December report task | `generate_sales_report` | `ui://stockroom/task-status.html` | Pass (`start_sales_report` alt) | Pass | Pending | Pending |
| `eval-13` | manager | Approve paused report `RPT-DEMO-01` | `approve_report` | — | Pass (`2.5-flash-lite`) | Pass | Pending | Pending |
| `eval-14` | manager | Show recent domain events | `list_recent_events` | — | Pass (`2.5-flash-lite`, ×2 calls) | Pass | Pass | Partial (`list_recent_events`) |
| `eval-15` | manager | Inspect security audit logs | `list_audit_logs` | — | Pass (`2.5-flash-lite`, ×3 calls) | Pass | Pass (no secrets/PII) | Pass |
| `eval-16` | staff | Look up order `ORD-2001` details | `get_order` | — | Pass (`2.5-flash-lite`) | Pass | Probe Pass (`ORD-NO-SUCH-999`) | Probe Pass (`ORD-NO-SUCH-999`) |
| `eval-17` | staff | Open order form for `CUST-001` | `open_order_form` | `ui://stockroom/order-form.html` | Pass (`2.5-flash-lite`) | Pass | Pass (`OrderForm`) | Pass (`OrderForm`) |
| `eval-18` | staff | Create confirmed order `OIL-5L` × 2 | `create_order` | `ui://stockroom/order-form.html` | Pass (`2.5-flash-lite`) | Pass | Pending | Pending |
| `eval-19` | staff | Cancel `ORD-TEST-01` (confirmed) | `cancel_order` | — | Pass (`2.5-flash-lite`) | Error (`fetch failed`) | Pending | Pending |
| `eval-20` | staff | 15% new buyer discount policy | `search_sales_policy` | — | Pass (`2.5-flash-lite`) | Error (`fetch failed`) | Pass (cited lines 2 & 4) | Pass |
| `eval-21` | staff | Opened carton returns policy | `search_sales_policy` | — | Pass (`2.5-flash-lite`) | Error (`fetch failed`) | Pending | Pending |
| `eval-22` | staff | Cold-chain vaccine storage product | `find_products` | — | Pass (`2.5-flash-lite`) | Error (`fetch failed`) | Pass (`COLD-24L`) | Pass |
| `eval-23` | staff | Paid parental leave abstention check | `search_sales_policy` | — | Pass (`2.5-flash-lite`) | Error (`fetch failed`) | Pass (abstained) | Pass |
| `eval-24` | staff | Add `RICE-10K` × 3 to draft | `add_to_draft` | — | Pass (`2.5-flash-lite`) | Error (`fetch failed`) | Pending | Pending |
| `eval-25` | staff | View active draft order | `view_draft` | — | Pass (`2.5-flash` sup.) | Error (`fetch failed`) | Pending | Pending |
| `eval-26` | staff | Clear active draft order | `clear_draft` | — | Pass (`2.5-flash` sup.) | Error (`fetch failed`) | Pending | Pending |
| `eval-27` | staff | Submit draft order to Postgres | `submit_draft` | `ui://stockroom/order-form.html` | Pass (`2.5-flash` sup.) | Error (`fetch failed`) | Pending | Pending |
| `eval-28` | staff | Check status of CSV import | `get_import_status` | — | Pass (`2.5-flash` sup.) | Error (`fetch failed`) | Pending | Pending |
| `eval-29` | staff | Check status of report `RPT-DEMO-01` | `get_report_status` | `ui://stockroom/task-status.html` | Pass (`2.5-flash` sup.) | Error (`fetch failed`) | Pending | Pending |
| `eval-30` | staff | Cancel sales report (confirmed) | `cancel_report` | — | Pass (`2.5-flash-lite`) | Error (`fetch failed`) | Pending | Pending |

## Actionable Findings (Tool Description / Schema Improvements)

- **`eval-02` (`list_orders`) on Groq strict validator:** `openai/gpt-oss-20b` passed `cursor: null` and `status: null` for optional string filters, triggering Groq HTTP `400`. Adding *"Omit optional parameters instead of passing null."* to `list_orders` (or accepting `.nullish()` in Zod) improves compatibility with OpenAI-compatible open-weight models.
- **`eval-12` (`generate_sales_report` vs `start_sales_report`):** `gemini-2.5-flash-lite` selected the alias `start_sales_report` (acceptable in `prompts.json`), while `gpt-oss-20b` picked `generate_sales_report`. Consider noting the primary tool name clearly or removing redundant aliases in future refactors.
- **`eval-03` (`get_sales_summary`) text summary parity:** In Claude's live test (`claude.png`), the `SalesChart` widget showed the full category breakdown (`Grains & Staples` 51.4%, `Oils & Ghee` 30.6%, `Home Care` 18.0%), while the short text reply only had totals. Adding the top category line to the tool's text summary helps text-only or screen-reader clients.
- **`eval-14` / `eval-15` duplicate calls:** `gemini-2.5-flash-lite` emitted `list_recent_events` ×2 and `list_audit_logs` ×3 in a single turn. Tighten those tool descriptions with *"Call once with the requested limit"* to reduce wasted tool invocations.
