import fs from "node:fs";
import path from "node:path";

/**
 * Populate missing keys in `process.env` from `<rootDir>/.dev.vars.<envName>` (when `--env=`
 * or `APP_ENV` is set) and `<rootDir>/.dev.vars` when running local CLI scripts.
 * Existing environment variables always take precedence (safe for CI).
 */
export function loadDevVars(rootDir, requestedEnv) {
  const cliEnvArg = process.argv.find((a) => a.startsWith("--env="))?.split("=")[1]?.trim();
  const envName = (requestedEnv || cliEnvArg || process.env.APP_ENV || "").trim();

  const candidates = [];
  if (envName && envName !== "default") {
    candidates.push(path.join(rootDir, `.dev.vars.${envName}`));
  }
  candidates.push(path.join(rootDir, ".dev.vars"));

  for (const varsPath of candidates) {
    if (!fs.existsSync(varsPath)) continue;
    for (const rawLine of fs.readFileSync(varsPath, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (!(key in process.env)) {
        process.env[key] = value;
      }
    }
  }
}
