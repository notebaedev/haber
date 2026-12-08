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
  test: { include: ["test/**/*.test.ts"] },
});
