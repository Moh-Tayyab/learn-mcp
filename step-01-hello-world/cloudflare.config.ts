import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-01",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-11-27",
    workersDev: true,
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
      },
      traces: {
        enabled: true,
        headSamplingRate: 1,
      },
    },
  },
});
