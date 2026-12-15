import fs from "node:fs";
import path from "node:path";

/**
 * Populate missing keys in `process.env` from `<rootDir>/.dev.vars` when running
 * local CLI scripts. Existing environment variables take precedence (safe for CI).
 */
export function loadDevVars(rootDir) {
  const varsPath = path.join(rootDir, ".dev.vars");
  if (!fs.existsSync(varsPath)) return;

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
