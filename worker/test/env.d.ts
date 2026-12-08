import type { D1Migration } from "cloudflare:test";
import type { Env as HaberEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends HaberEnv { TEST_MIGRATIONS: D1Migration[] }
  }
}
