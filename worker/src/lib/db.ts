import { evidenceFromChecks, labelFor, type TaskSeed, type VerdictEvent } from "@haber/schema";
import { POINTS_PER_DIFFICULTY, STRIKES_TO_SUSPEND, type Env } from "../env";
import type { Campaign } from "./campaigns";

export const audit = (db: D1Database, actor: string, action: string, ref: string | null, detail: string | null = null) =>
  db.prepare("INSERT INTO audit_log (ts, actor, action, ref, detail) VALUES (?,?,?,?,?)").bind(Date.now(), actor, action, ref, detail);

export async function isSuspended(db: D1Database, handle: string): Promise<boolean> {
  const r = await db.prepare("SELECT suspended FROM contributor WHERE github_login=?").bind(handle.toLowerCase()).first<{ suspended: number }>();
  return r?.suspended === 1;
}

const taskCampaign = new Map<string, string>(); // per-isolate cache; tasks never change campaign
export async function campaignOfTask(db: D1Database, taskId: string): Promise<string | null> {
  const hit = taskCampaign.get(taskId);
  if (hit) return hit;
  const r = await db.prepare("SELECT campaign_id FROM task WHERE id=?").bind(taskId).first<{ campaign_id: string }>();
  if (r) taskCampaign.set(taskId, r.campaign_id);
  return r?.campaign_id ?? null;
}

export async function syncCampaigns(db: D1Database, campaigns: Campaign[]): Promise<void> {
  const now = Date.now();
  await db.batch(campaigns.map((c) => db.prepare(
    `INSERT INTO campaign (id, title, hazard_class, status, config_hash, updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET title=excluded.title, hazard_class=excluded.hazard_class, status=excluded.status,
       config_hash=excluded.config_hash, updated_at=excluded.updated_at WHERE config_hash<>excluded.config_hash`)
    .bind(c.id, c.title, c.hazard_class, c.status, c.config_hash, now)));
}

export async function seedTasks(db: D1Database, campaignId: string, tasks: TaskSeed[]): Promise<void> {
  const now = Date.now();
  for (let i = 0; i < tasks.length; i += 50) {
    await db.batch(tasks.slice(i, i + 50).map((t) => db.prepare(
      `INSERT INTO task (id, campaign_id, kind, title, input_ref, hazard_class, difficulty, status, created_at)
       VALUES (?,?,?,?,?,?,?, 'open', ?)
       ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, title=excluded.title, input_ref=excluded.input_ref,
         hazard_class=excluded.hazard_class, difficulty=excluded.difficulty WHERE campaign_id=excluded.campaign_id`)
      .bind(t.id, campaignId, t.kind, t.title ?? null, t.input_ref, t.hazard_class, t.difficulty ?? 1, now)));
  }
}

export type ApplyResult = "applied" | "duplicate" | "unknown_task" | "identity_conflict";

/**
 * Record one verdict: submission row, claim evidence, credit, strikes. Idempotent: replaying the
 * same event changes nothing, and points or strikes are only ever granted on a verdict transition.
 */
export async function applyVerdict(env: Env, ev: VerdictEvent): Promise<ApplyResult> {
  const db = env.DB;
  const v = ev.verdict;
  const login = ev.author_login.toLowerCase();
  const now = Date.now();
  const task = v.task_id
    ? await db.prepare("SELECT id, campaign_id, kind, difficulty, status FROM task WHERE id=? AND campaign_id=?")
        .bind(v.task_id, v.campaign ?? "").first<{ id: string; campaign_id: string; kind: string; difficulty: number; status: string }>()
    : null;

  // Contributor identity is the GitHub numeric id; a login can be renamed or reused.
  const byId = await db.prepare("SELECT github_login FROM contributor WHERE github_id=?").bind(ev.author_id).first<{ github_login: string }>();
  const byLogin = await db.prepare("SELECT github_id FROM contributor WHERE github_login=?").bind(login).first<{ github_id: number }>();
  if (byLogin && byLogin.github_id !== ev.author_id) return "identity_conflict";
  if (byId && byId.github_login !== login) return "identity_conflict";
  if (!byId) {
    await db.prepare("INSERT INTO contributor (github_login, github_id, first_seen) VALUES (?,?,?)").bind(login, ev.author_id, now).run();
  }

  // A safety rejection is a strike even when the artifact names no real task.
  if (!task) {
    if (v.verdict !== "safety_rejected") return "unknown_task";
    const fresh = await db.prepare("INSERT OR IGNORE INTO webhook_delivery (id, ts) VALUES (?,?)").bind(`strike:pr${ev.pr_number}:${v.submission}`, now).run();
    if (fresh.meta.changes === 0) return "duplicate";
    await strike(db, login, `pr${ev.pr_number}`);
    return "applied";
  }

  const id = `pr${ev.pr_number}-${v.submission}`;
  const prev = await db.prepare("SELECT verdict FROM submission WHERE id=?").bind(id).first<{ verdict: string }>();
  if (prev?.verdict === v.verdict) return "duplicate";
  // A decided verdict is final; only pending/fault may move on (fault is retried, never a strike).
  if (prev && prev.verdict !== "pending" && prev.verdict !== "fault") return "duplicate";

  const evidence = evidenceFromChecks(task.kind, v.checks);
  const label = v.verdict === "accepted" ? labelFor(evidence) : null;
  const decided = v.verdict === "pending" ? null : now;
  // The queue delivers at least once and may deliver the same event twice at the same time, so the
  // check above is not enough. The batch is one transaction: credit is granted only while the
  // submission is still undecided, and the upsert that decides it comes after.
  const undecided = "NOT EXISTS (SELECT 1 FROM submission WHERE id=? AND verdict NOT IN ('pending','fault'))";
  const stmts: D1PreparedStatement[] = [];
  if (v.verdict === "accepted") {
    stmts.push(db.prepare(`UPDATE contributor SET points=points+? WHERE github_login=? AND ${undecided}`)
      .bind(POINTS_PER_DIFFICULTY * task.difficulty, login, id));
  }
  const upsertAt = stmts.length;
  stmts.push(
    db.prepare(
      `INSERT INTO submission (id, task_id, github_login, agent, model, pr_number, pr_url, artifact_hash, tier_reached, verdict, label, created_at, decided_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET tier_reached=excluded.tier_reached, verdict=excluded.verdict, label=excluded.label, decided_at=excluded.decided_at
       WHERE submission.verdict IN ('pending','fault') AND submission.verdict <> excluded.verdict`)
      .bind(id, task.id, login, ev.agent ?? null, ev.model ?? null, ev.pr_number, ev.pr_url, v.submission, v.tier_reached, v.verdict, label, now, decided),
  );
  if (v.verdict === "accepted") {
    stmts.push(
      db.prepare(
        `INSERT OR REPLACE INTO claim (id, submission_id, campaign_id, target, summary, structural_ok, balance_ok, citations_ok, recompute_ok, retro_score, novelty, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, id, task.campaign_id, v.target ?? task.id, `${task.kind} for ${task.id}`,
          +evidence.structural_ok, +evidence.balance_ok, +evidence.citations_ok, +evidence.recompute_ok,
          evidence.retro_score, evidence.novelty, now),
      db.prepare("UPDATE task SET status='done' WHERE id=?").bind(task.id),
    );
  }
  const done = await db.batch(stmts);
  if ((done[upsertAt]?.meta.changes ?? 0) === 0) return "duplicate"; // another delivery decided it first
  if (v.verdict === "safety_rejected") await strike(db, login, id);
  if (v.verdict === "accepted") {
    await env.CAMPAIGN.get(env.CAMPAIGN.idFromName(task.campaign_id)).setStatus(task.id, "done");
  }
  return "applied";
}

async function strike(db: D1Database, login: string, ref: string): Promise<void> {
  const r = await db.prepare(
    `UPDATE contributor SET strikes=strikes+1, suspended=CASE WHEN strikes+1>=? THEN 1 ELSE suspended END
     WHERE github_login=? RETURNING strikes, suspended`).bind(STRIKES_TO_SUSPEND, login).first<{ strikes: number; suspended: number }>();
  await db.batch([
    audit(db, "pipeline", "safety_strike", login, `${ref} strikes=${r?.strikes ?? "?"}`),
    ...(r?.suspended ? [audit(db, "pipeline", "suspended", login, ref)] : []),
  ]);
}

/** Recompute leaderboard snapshots (overall + per campaign; by contributor and by model). */
export async function recomputeLeaderboard(db: D1Database): Promise<void> {
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM leaderboard_snapshot"),
    db.prepare(
      `INSERT INTO leaderboard_snapshot (scope, dimension, key, score, n, computed_at)
       SELECT 'overall', 'contributor', s.github_login, SUM(t.difficulty)*?1, COUNT(*), ?2
       FROM submission s JOIN task t ON t.id=s.task_id JOIN contributor c ON c.github_login=s.github_login
       WHERE s.verdict='accepted' AND c.suspended=0 GROUP BY s.github_login`).bind(POINTS_PER_DIFFICULTY, now),
    db.prepare(
      `INSERT INTO leaderboard_snapshot (scope, dimension, key, score, n, computed_at)
       SELECT 'overall', 'model', COALESCE(s.model,'unknown'), SUM(t.difficulty)*?1, COUNT(*), ?2
       FROM submission s JOIN task t ON t.id=s.task_id WHERE s.verdict='accepted' GROUP BY COALESCE(s.model,'unknown')`).bind(POINTS_PER_DIFFICULTY, now),
    db.prepare(
      `INSERT INTO leaderboard_snapshot (scope, dimension, key, score, n, computed_at)
       SELECT t.campaign_id, 'contributor', s.github_login, SUM(t.difficulty)*?1, COUNT(*), ?2
       FROM submission s JOIN task t ON t.id=s.task_id JOIN contributor c ON c.github_login=s.github_login
       WHERE s.verdict='accepted' AND c.suspended=0 GROUP BY t.campaign_id, s.github_login`).bind(POINTS_PER_DIFFICULTY, now),
    db.prepare(
      `INSERT INTO leaderboard_snapshot (scope, dimension, key, score, n, computed_at)
       SELECT t.campaign_id, 'model', COALESCE(s.model,'unknown'), SUM(t.difficulty)*?1, COUNT(*), ?2
       FROM submission s JOIN task t ON t.id=s.task_id WHERE s.verdict='accepted' GROUP BY t.campaign_id, COALESCE(s.model,'unknown')`).bind(POINTS_PER_DIFFICULTY, now),
  ]);
}
