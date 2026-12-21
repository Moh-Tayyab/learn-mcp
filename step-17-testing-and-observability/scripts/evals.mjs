import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { loadDevVars } from "./lib/env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

loadDevVars(rootDir);

const SYSTEM_PROMPT =
  "You are evaluating tool selection for Stockroom Sales MCP. Pick and invoke the single most appropriate Stockroom MCP tool for the user's request.";

const DEFAULT_MODELS = {
  anthropic: "claude-sonnet-4-20250514",
  gemini: "gemini-2.5-flash-lite",
  groq: "openai/gpt-oss-20b",
};

const DEFAULT_DELAY_MS = {
  anthropic: 0,
  gemini: 4200,
  groq: 2200,
};

const SUPPORTED_PROVIDERS = new Set(["anthropic", "gemini", "groq"]);

const args = process.argv.slice(2);
const offlineFlag = args.includes("--offline");
const liveFlag = args.includes("--live");
const limitArg = args.find((a) => a.startsWith("--limit="))?.split("=")[1];
const idFilter = args.find((a) => a.startsWith("--id="))?.split("=")[1];
const providerArg = args.find((a) => a.startsWith("--provider="))?.split("=")[1]?.trim().toLowerCase();
const delayArg = args.find((a) => a.startsWith("--delay-ms="))?.split("=")[1];
const toolsFileArg = args.find((a) => a.startsWith("--tools-file="))?.split("=")[1];
const outArg = args.find((a) => a.startsWith("--out="))?.split("=")[1];
const serverUrl =
  args.find((a) => a.startsWith("--url="))?.split("=")[1] ??
  process.env.EVAL_SERVER_URL ??
  "https://learn-mcp-step-17.tayyab110603.workers.dev/mcp";

function resolveProvider() {
  if (providerArg) {
    if (!SUPPORTED_PROVIDERS.has(providerArg)) {
      throw new Error(
        `Unsupported --provider="${providerArg}". Choose one of: anthropic, gemini, groq.`,
      );
    }
    return providerArg;
  }
  const envProvider = process.env.EVAL_PROVIDER?.trim().toLowerCase();
  if (envProvider) {
    if (!SUPPORTED_PROVIDERS.has(envProvider)) {
      throw new Error(
        `Unsupported EVAL_PROVIDER="${envProvider}". Choose one of: anthropic, gemini, groq.`,
      );
    }
    return envProvider;
  }
  if (process.env.ANTHROPIC_API_KEY?.trim()) return "anthropic";
  if (process.env.GEMINI_API_KEY?.trim()) return "gemini";
  if (process.env.GROQ_API_KEY?.trim()) return "groq";
  return "anthropic";
}

function resolveModel(provider) {
  return (
    args.find((a) => a.startsWith("--model="))?.split("=")[1] ??
    (process.env.EVAL_MODEL?.trim() || DEFAULT_MODELS[provider])
  );
}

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
  const raw = JSON.parse(fs.readFileSync(path.join(rootDir, "evals", "prompts.json"), "utf8"));
  assert.ok(Array.isArray(raw.prompts), "evals/prompts.json must contain a prompts array");
  return raw.prompts;
}

function validateCatalogOffline(prompts) {
  const registeredTools = extractRegisteredTools();
  const registeredWidgets = extractRegisteredWidgetUris();

  assert.equal(prompts.length, 30, `Expected 30 eval prompts, found ${prompts.length}`);
  const managerCount = prompts.filter((p) => p.persona === "manager").length;
  const staffCount = prompts.filter((p) => p.persona === "staff").length;
  assert.equal(managerCount, 15, `Expected 15 manager prompts, found ${managerCount}`);
  assert.equal(staffCount, 15, `Expected 15 staff prompts, found ${staffCount}`);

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

  return { registeredTools: registeredTools.size, registeredWidgets: registeredWidgets.size };
}

function extractCalledToolsAnthropic(content) {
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

function sanitizeJsonSchema(schema, isSchemaNode = true) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return isSchemaNode ? { type: "object", properties: {} } : schema;
  }
  const MAP_KEYS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
  const clone = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$schema") continue;
    if (MAP_KEYS.has(key) && value && typeof value === "object" && !Array.isArray(value)) {
      const mapClone = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        mapClone[propName] = sanitizeJsonSchema(propSchema, true);
      }
      clone[key] = mapClone;
    } else if (Array.isArray(value)) {
      clone[key] = value.map((item) =>
        item && typeof item === "object" ? sanitizeJsonSchema(item, key !== "enum" && key !== "required") : item,
      );
    } else if (value && typeof value === "object") {
      clone[key] = sanitizeJsonSchema(value, key === "items" || key === "additionalProperties" || key === "not");
    } else {
      clone[key] = value;
    }
  }
  if (isSchemaNode && !("type" in clone) && !("anyOf" in clone) && !("oneOf" in clone) && !("allOf" in clone) && !("$ref" in clone)) {
    clone.type = "object";
  }
  return clone;
}

function parseJsonOrSse(rawText, contentType) {
  const trimmed = rawText.trim();
  if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line && line !== "[DONE]");
    for (let i = dataLines.length - 1; i >= 0; i--) {
      const parsed = JSON.parse(dataLines[i]);
      if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
        return parsed;
      }
    }
    throw new Error(`No JSON-RPC result found in SSE response: ${trimmed.slice(0, 200)}`);
  }
  return JSON.parse(trimmed);
}

async function fetchLiveMcpTools(url, bearerToken) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (bearerToken) {
    headers.authorization = `Bearer ${bearerToken}`;
  }
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  });
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(
      `Failed to fetch live tools/list from ${url} (HTTP ${res.status}). Provide a valid EVAL_BEARER_TOKEN for protected /mcp endpoints. Body: ${bodyText.slice(0, 200)}`,
    );
  }
  const rpc = parseJsonOrSse(bodyText, res.headers.get("content-type") ?? "");
  if (rpc.error) {
    throw new Error(`MCP tools/list RPC error: ${JSON.stringify(rpc.error)}`);
  }
  const tools = rpc.result?.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new Error(`MCP tools/list returned no tools from ${url}.`);
  }
  return tools;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchWithRateLimitRetry(url, init) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, init);
    if ((res.status !== 429 && res.status !== 503) || attempt === 2) return res;
    const retryAfterSec = Number(res.headers.get("retry-after"));
    const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.min(retryAfterSec * 1000 + 500, 65_000)
      : 15_000 * (attempt + 1);
    console.warn(`Transient HTTP ${res.status}; retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt + 2}/3)...`);
    await sleep(waitMs);
  }
}

async function callGeminiToolSelection(apiKey, model, mcpTools, item) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const payload = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [
      {
        role: "user",
        parts: [{ text: `[Role: ${item.persona}] ${item.prompt}` }],
      },
    ],
    tools: [
      {
        functionDeclarations: mcpTools.map((t) => ({
          name: t.name,
          description: t.description ?? "",
          parametersJsonSchema: sanitizeJsonSchema(t.inputSchema),
        })),
      },
    ],
    toolConfig: {
      functionCallingConfig: { mode: "ANY" },
    },
  };

  const res = await fetchWithRateLimitRetry(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Gemini API HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const data = JSON.parse(text);
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const called = parts
    .filter((p) => p && typeof p === "object" && p.functionCall && typeof p.functionCall.name === "string")
    .map((p) => ({
      name: p.functionCall.name,
      input: p.functionCall.args ?? {},
    }));
  return {
    called,
    inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
    outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
  };
}

async function callGroqToolSelection(apiKey, model, mcpTools, item) {
  const payload = {
    model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: `[Role: ${item.persona}] ${item.prompt}` },
    ],
    tools: mcpTools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: sanitizeJsonSchema(t.inputSchema),
      },
    })),
    tool_choice: "required",
  };

  const res = await fetchWithRateLimitRetry("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Groq API HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const data = JSON.parse(text);
  const toolCalls = data.choices?.[0]?.message?.tool_calls ?? [];
  const called = toolCalls
    .filter((tc) => tc && typeof tc === "object" && tc.function && typeof tc.function.name === "string")
    .map((tc) => {
      let parsedArgs = {};
      if (typeof tc.function.arguments === "string") {
        try {
          parsedArgs = JSON.parse(tc.function.arguments);
        } catch {
          parsedArgs = { _raw: tc.function.arguments };
        }
      }
      return { name: tc.function.name, input: parsedArgs };
    });
  return {
    called,
    inputTokens: data.usage?.prompt_tokens ?? 0,
    outputTokens: data.usage?.completion_tokens ?? 0,
  };
}

async function runLiveEvals(prompts, provider, model) {
  const keyEnvName =
    provider === "gemini"
      ? "GEMINI_API_KEY"
      : provider === "groq"
        ? "GROQ_API_KEY"
        : "ANTHROPIC_API_KEY";
  const apiKey = process.env[keyEnvName]?.trim();
  if (!apiKey) {
    throw new Error(
      `${keyEnvName} is missing for --provider=${provider}. Set it in .dev.vars or pass --offline to run structural eval verification.`,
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
  if (!toolsFileArg && !bearerToken) {
    console.warn(
      "Warning: EVAL_BEARER_TOKEN is empty. Protected Step 17 /mcp endpoints require a valid OAuth Bearer token.",
    );
  }

  const delayMs = delayArg !== undefined ? Number(delayArg) : DEFAULT_DELAY_MS[provider];
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new Error("--delay-ms must be a non-negative number.");
  }

  const anthropicClient = provider === "anthropic" ? new Anthropic({ apiKey }) : null;
  let mcpTools = null;
  if (provider !== "anthropic") {
    if (toolsFileArg) {
      const resolvedToolsPath = path.resolve(rootDir, toolsFileArg);
      const rawTools = JSON.parse(fs.readFileSync(resolvedToolsPath, "utf8"));
      mcpTools = Array.isArray(rawTools) ? rawTools : rawTools.tools;
      assert.ok(Array.isArray(mcpTools) && mcpTools.length > 0, `No tools array found in ${toolsFileArg}`);
    } else {
      mcpTools = await fetchLiveMcpTools(serverUrl, bearerToken);
    }
  }
  const executionMode =
    provider === "anthropic"
      ? "mcp-connector-live"
      : toolsFileArg
        ? "tool-selection-only (local tools/list snapshot)"
        : "tool-selection-only (live tools/list)";

  console.log(
    `Running ${selected.length} eval prompt(s) via provider=${provider} model=${model} mode="${executionMode}"${mcpTools ? ` (${mcpTools.length} tools loaded)` : ""}...`,
  );

  const results = [];
  let passed = 0;

  for (let i = 0; i < selected.length; i++) {
    const item = selected[i];
    if (i > 0 && delayMs > 0) {
      await sleep(delayMs);
    }

    const startedAt = Date.now();
    try {
      let called = [];
      let inputTokens = 0;
      let outputTokens = 0;

      if (provider === "anthropic") {
        const response = await anthropicClient.beta.messages.create({
          model,
          max_tokens: 1024,
          system: SYSTEM_PROMPT,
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
        called = extractCalledToolsAnthropic(response.content);
        inputTokens = response.usage?.input_tokens ?? 0;
        outputTokens = response.usage?.output_tokens ?? 0;
      } else if (provider === "gemini") {
        ({ called, inputTokens, outputTokens } = await callGeminiToolSelection(
          apiKey,
          model,
          mcpTools,
          item,
        ));
      } else {
        ({ called, inputTokens, outputTokens } = await callGroqToolSelection(
          apiKey,
          model,
          mcpTools,
          item,
        ));
      }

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
        inputTokens,
        outputTokens,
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

  const report = {
    mode: "live",
    provider,
    executionMode,
    serverUrl: toolsFileArg ? `snapshot:${toolsFileArg}` : serverUrl,
    model,
    ranAt: new Date().toISOString(),
    total: results.length,
    passed,
    failed: results.length - passed,
    results,
  };
  const outputPath = outArg
    ? path.resolve(rootDir, outArg)
    : path.join(rootDir, "evals", "results.json");
  fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\nLive Eval Summary (${provider}/${model}): ${passed}/${results.length} passed -> ${path.relative(rootDir, outputPath)}`);
  if (passed < results.length) {
    process.exitCode = 1;
  }
}

async function main() {
  const provider = resolveProvider();
  const model = resolveModel(provider);
  const prompts = loadPrompts();
  const stats = validateCatalogOffline(prompts);
  console.log(
    `Offline eval catalog verified: ${prompts.length} prompts (15 manager, 15 staff) mapped cleanly against ${stats.registeredTools} registered MCP tools and ${stats.registeredWidgets} UI widgets.`,
  );

  if (offlineFlag || !liveFlag) {
    const hasAnyKey = Boolean(
      process.env.ANTHROPIC_API_KEY?.trim() ||
        process.env.GEMINI_API_KEY?.trim() ||
        process.env.GROQ_API_KEY?.trim(),
    );
    if (!offlineFlag && !liveFlag && !hasAnyKey) {
      console.log(
        "Skipping live eval run (no --live flag and no ANTHROPIC_API_KEY / GEMINI_API_KEY / GROQ_API_KEY set).",
      );
    }
    return;
  }

  await runLiveEvals(prompts, provider, model);
}

main().catch((err) => {
  console.error("Eval runner failed:", err);
  process.exit(1);
});
