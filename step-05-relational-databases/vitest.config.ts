import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");

  return {
    test: {
      testTimeout: 30000,
    },
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
            BETTER_AUTH_URL: "http://localhost",
            MCP_RESOURCE: "http://localhost/mcp",
            DATABASE_URL: "postgresql://test:test@localhost.invalid/neondb?sslmode=require",
          },
        },
      }),
    ],
  };
});
