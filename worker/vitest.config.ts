import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          SESSION_SECRET: "test-session-secret",
          GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
          ADMIN_TOKEN: "test-admin-token",
          EMAIL_HASH_SALT: "test-salt",
        },
      },
    })),
  ],
  // Test files share one local D1 and Durable Object store and each test resets it, so files must
  // not run at the same time: one file's reset wipes another's rows mid-test.
  test: { include: ["test/**/*.test.ts"], fileParallelism: false },
});
