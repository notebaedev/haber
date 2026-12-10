import type { Session } from "@haber/schema";
import type { CampaignDO } from "./do/CampaignDO";

export interface Env {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  CAMPAIGN: DurableObjectNamespace<CampaignDO>;
  GH_EVENTS: Queue<QueuedEvent>;
  /** Ingestion runs (worker/src/ingest/workflow.ts). */
  INGEST: Workflow<{ runId: string }>;
  ASSETS: Fetcher;
  /** The site's own address, for links made outside a request (scheduled jobs). */
  PUBLIC_ORIGIN?: string;
  SESSION_SECRET: string;
  GITHUB_WEBHOOK_SECRET: string;
  ADMIN_TOKEN: string;
  EMAIL_HASH_SALT: string;
}

export interface QueuedEvent { delivery: string; event: string; payload: unknown }
export type AppEnv = { Bindings: Env; Variables: { session: Session; requestId: string } };

export const LEASE_MS = 25 * 60 * 1000;
export const SESSION_TTL_S = 12 * 60 * 60;
export const MIN_REQUEST_GAP_MS = 2000;
export const MAX_LEASES_PER_HANDLE = 3;
export const STRIKES_TO_SUSPEND = 3;
export const POINTS_PER_DIFFICULTY = 10;
