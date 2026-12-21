import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { loadDevVars } from "./lib/env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

loadDevVars(rootDir);

const args = process.argv.slice(2);
const offlineFlag = args.includes("--offline");
const liveFlag = args.includes("--live");
const catalogArg = args.find((a) => a.startsWith("--catalog="))?.split("=")[1] ?? "evals/prompts.json";
const limitArg = args.find((a) => a.startsWith("--limit="))?.split("=")[1];
const idFilter = args.find((a) => a.startsWith("--id="))?.split("=")[1];
const envArg = args.find((a) => a.startsWith("--env="))?.split("=")[1];
const minPassRateArg = args.find((a) => a.startsWith("--min-pass-rate="))?.split("=")[1];
const minPassRate = minPassRateArg !== undefined ? Number(minPassRateArg) : 1.0;
const defaultUrl = "https://learn-mcp-step-20.tayyab110603.workers.dev/mcp";
const serverUrl =
  args.find((a) => a.startsWith("--url="))?.split("=")[1] ??
  process.env.EVAL_SERVER_URL ??
  defaultUrl;
const model =
  args.find((a) => a.startsWith("--model="))?.split("=")[1] ??
  process.env.EVAL_MODEL ??
  "claude-sonnet-4-20250514";

function extractRegisteredTools() {
  const toolsSrc = fs.readFileSync(path.join(rootDir, "src", "tools.ts"), "utf8");
  const tools = new Set();
  for (const match of toolsSrc.matchAll(
    /(?:server\.registerTool\(\s*|registerAppTool\(\s*server,\s*)"([a-z0-9_]+)"/g,
  )) {
    tools.add(match[1]);
  }
  return tools;
}

function extractRegisteredWidgetUris() {
  const resSrc = fs.readFileSync(path.join(rootDir, "src", "resources.ts"), "utf8");
  const uris = new Set();
  for (const match of resSrc.matchAll(/"(ui:\/\/stockroom\/[a-z0-9-]+\.html)"/g)) {
    uris.add(match[1]);
  }
  return uris;
}

function loadPrompts() {
  const fullPath = path.resolve(rootDir, catalogArg);
  const raw = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  assert.ok(Array.isArray(raw.prompts), `${catalogArg} must contain a prompts array`);
  return raw.prompts;
}

function validateCatalogOffline(prompts) {
  const registeredTools = extractRegisteredTools();
  const registeredWidgets = extractRegisteredWidgetUris();

  if (catalogArg.endsWith("dashboard-eval.json")) {
    assert.equal(prompts.length, 20, `Expected 20 dashboard eval prompts, found ${prompts.length}`);
  } else {
    assert.equal(prompts.length, 30, `Expected 30 eval prompts, found ${prompts.length}`);
    const managerCount = prompts.filter((p) => p.persona === "manager").length;
    const staffCount = prompts.filter((p) => p.persona === "staff").length;
    assert.equal(managerCount, 15, `Expected 15 manager prompts, found ${managerCount}`);
    assert.equal(staffCount, 15, `Expected 15 staff prompts, found ${staffCount}`);
  }

  const seenIds = new Set();
  for (const p of prompts) {
    assert.ok(p.id && !seenIds.has(p.id), `Duplicate or missing eval id: ${p.id}`);
    seenIds.add(p.id);
    assert.ok(typeof p.prompt === "string" && p.prompt.trim().length >= 12, `Prompt too short: ${p.id}`);
    assert.ok(
      registeredTools.has(p.expectedTool),
      `${p.id}: expectedTool "${p.expectedTool}" not registered in src/tools.ts`,
    );
    if (Array.isArray(p.allowedAlternativeTools)) {
      for (const alt of p.allowedAlternativeTools) {
        assert.ok(
          registeredTools.has(alt),
          `${p.id}: alternative tool "${alt}" not registered in src/tools.ts`,
        );
      }
    }
    if (p.expectedWidget) {
      assert.ok(
        registeredWidgets.has(p.expectedWidget),
        `${p.id}: expectedWidget "${p.expectedWidget}" not registered in src/resources.ts`,
      );
    }
  }

  return {
    registeredTools: registeredTools.size,
    registeredWidgets: registeredWidgets.size,
    managerCount: prompts.filter((p) => p.persona === "manager").length,
    staffCount: prompts.filter((p) => p.persona === "staff").length,
  };
}

function extractCalledTools(content) {
  if (!Array.isArray(content)) return [];
  const called = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block.type === "mcp_tool_use" || block.type === "tool_use") &&
      typeof block.name === "string"
    ) {
      called.push({
        name: block.name,
        input: block.input ?? {},
      });
    }
  }
  return called;
}

async function runLiveEvals(prompts) {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "ANTHROPIC_API_KEY is missing. Set it in .dev.vars or pass --offline to run structural eval verification.",
    );
  }

  let selected = prompts;
  if (idFilter) {
    selected = selected.filter((p) => p.id === idFilter);
    assert.ok(selected.length > 0, `No eval prompt matched --id=${idFilter}`);
  }
  if (limitArg) {
    const limit = Number(limitArg);
    assert.ok(Number.isInteger(limit) && limit > 0, "--limit must be a positive integer");
    selected = selected.slice(0, limit);
  }

  const bearerToken = process.env.EVAL_BEARER_TOKEN?.trim();
  if (!bearerToken) {
    console.warn(
      "Warning: EVAL_BEARER_TOKEN is empty. Protected Step 19 /mcp endpoints require a valid OAuth Bearer token via authorization_token.",
    );
  }

  const client = new Anthropic({ apiKey });
  const results = [];
  let passed = 0;

  for (const item of selected) {
    const startedAt = Date.now();
    try {
      const response = await client.beta.messages.create({
        model,
        max_tokens: 1024,
        system:
          "You are evaluating tool selection for Stockroom Sales MCP. Pick and invoke the single most appropriate Stockroom MCP tool for the user's request.",
        messages: [
          {
            role: "user",
            content: `[Role: ${item.persona}] ${item.prompt}`,
          },
        ],
        mcp_servers: [
          {
            type: "url",
            name: "stockroom",
            url: serverUrl,
            ...(bearerToken ? { authorization_token: bearerToken } : {}),
          },
        ],
        tools: [
          {
            type: "mcp_toolset",
            mcp_server_name: "stockroom",
          },
        ],
        betas: ["mcp-client-2025-11-20"],
      });

      const called = extractCalledTools(response.content);
      const acceptable = new Set([
        item.expectedTool,
        ...(item.allowedAlternativeTools ?? []),
      ]);
      const matched = called.some((c) => acceptable.has(c.name));
      if (matched) passed += 1;

      results.push({
        id: item.id,
        persona: item.persona,
        expectedTool: item.expectedTool,
        expectedWidget: item.expectedWidget ?? null,
        calledTools: called.map((c) => c.name),
        passed: matched,
        durationMs: Date.now() - startedAt,
        inputTokens: response.usage?.input_tokens ?? 0,
        outputTokens: response.usage?.output_tokens ?? 0,
      });
      console.log(
        `[${matched ? "PASS" : "FAIL"}] ${item.id} (${item.persona}) expected=${item.expectedTool} called=${called.map((c) => c.name).join(",") || "none"} (${Date.now() - startedAt}ms)`,
      );
    } catch (err) {
      results.push({
        id: item.id,
        persona: item.persona,
        expectedTool: item.expectedTool,
        expectedWidget: item.expectedWidget ?? null,
        calledTools: [],
        passed: false,
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
      console.error(
        `[ERROR] ${item.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const passRate = results.length > 0 ? Number((passed / results.length).toFixed(4)) : 0;
  assert.ok(
    Number.isFinite(minPassRate) && minPassRate >= 0 && minPassRate <= 1,
    `--min-pass-rate must be between 0 and 1 (got ${minPassRateArg})`,
  );

  const report = {
    mode: "live",
    serverUrl,
    model,
    ranAt: new Date().toISOString(),
    total: results.length,
    passed,
    failed: results.length - passed,
    passRate,
    minPassRate,
    results,
  };
  const outFile = catalogArg.endsWith("dashboard-eval.json")
    ? "dashboard-results.json"
    : "results.json";
  fs.writeFileSync(
    path.join(rootDir, "evals", outFile),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  console.log(
    `\nLive MCP Connector Eval Summary: ${passed}/${results.length} passed (${(passRate * 100).toFixed(1)}%, threshold ${(minPassRate * 100).toFixed(1)}%).`,
  );
  if (passRate < minPassRate) {
    console.error(
      `Release gate failed: pass rate ${(passRate * 100).toFixed(1)}% is below required threshold ${(minPassRate * 100).toFixed(1)}%.`,
    );
    process.exitCode = 1;
  }
}

async function main() {
  const prompts = loadPrompts();
  const stats = validateCatalogOffline(prompts);
  console.log(
    `Offline eval catalog verified: ${prompts.length} prompts (${stats.managerCount} manager, ${stats.staffCount} staff) mapped cleanly against ${stats.registeredTools} registered MCP tools and ${stats.registeredWidgets} UI widgets.`,
  );

  if (offlineFlag || !liveFlag) {
    if (!offlineFlag && !liveFlag && !process.env.ANTHROPIC_API_KEY?.trim()) {
      console.log("Skipping live Claude API run (no --live flag and ANTHROPIC_API_KEY not set).");
    }
    return;
  }

  await runLiveEvals(prompts);
}

main().catch((err) => {
  console.error("Eval runner failed:", err);
  process.exit(1);
});
