import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
    "postgresql://test:test@127.0.0.1:5432/neondb";
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
    "postgresql://test:test@127.0.0.1:5432/stockroom_enterprise";
  const migrations = await readD1Migrations("./migrations");

  return {
    test: {
      include: ["test/**/*.test.ts", "tests/**/*.test.ts"],
      testTimeout: 120000,
      hookTimeout: 120000,
      fileParallelism: false,
    },
    plugins: [
      cloudflareTest({
        config: true,
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            APP_ENV: "production",
            BETTER_AUTH_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
            REQUEST_STATE_HMAC_SECRET: "test-hmac-secret-0123456789abcdef0123456789abcdef",
            BETTER_AUTH_URL: "http://localhost",
            MCP_RESOURCE: "http://localhost/mcp",
            EMBED_MODE: "test",
            SIMILARITY_THRESHOLD: "0.58",
            STRIPE_SECRET_KEY: "sk_test_00000000000000000000000000",
            STRIPE_WEBHOOK_SECRET: "whsec_test_000000000000000000000000",
            STRIPE_PRICE_PRO: "price_test_pro_stockroom",
            STRIPE_PRICE_TEAM: "price_test_team_stockroom",
          },
        },
      }),
    ],
  };
});
