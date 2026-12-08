import { DurableObject } from "cloudflare:workers";
import type { BeatResponse, NextResponse, NoteKind, TaskSeed } from "@haber/schema";
import { LEASE_MS, MAX_LEASES_PER_HANDLE, MIN_REQUEST_GAP_MS, type Env } from "../env";
import { pickLeastCrowded } from "../lib/allocator";

export interface Who { sessionId: string; handle: string; agent: string; model: string }
/** The slice of campaign config the DO needs; passed in by the Worker so the DO holds no config. */
export interface CampaignView { status: string; hazard: number; kinds: string[]; maxPerTask: number; instructions: string }

export type Limited = { error: "rate_limited" };
export type NoteResult = { ok: true } | { error: "rate_limited" | "not_your_task" | "too_many_notes" };
export interface BoardView {
  task: { id: string; kind: string; title: string | null; hazard: number; status: string; attempts: number } | null;
  leases: { handle: string; agent: string | null; model: string | null; takenAt: number; lastBeat: number }[];
  notes: { kind: string; handle: string; body: string; ts: number }[];
}
export interface Summary {
  agents: number; handles: string[];
  live: { task: string; hazard: number; agents: number }[];
  open: number; done: number; total: number; takenToday: number; handlesToday: string[];
}

type TaskRow = { task_id: string; kind: string; title: string | null; input_ref: string; hazard_class: number;
                 status: string; attempts: number; last_activity: number | null };

const MAX_NOTES_PER_HANDLE_PER_TASK = 20;

/**
 * One instance per campaign. Authoritative for leases and the per-task board.
 * Durable Objects are single-threaded, so "take the least-crowded task" is serialised for free.
 * Differences from architecture s5.2: lease is keyed (task_id, session_id) so a task can carry
 * several leases, and task metadata is mirrored here so `next` needs no D1 read.
 */
export class CampaignDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS task_state (
        task_id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT, input_ref TEXT NOT NULL,
        hazard_class INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open',
        attempts INTEGER NOT NULL DEFAULT 0, last_activity INTEGER);
      CREATE TABLE IF NOT EXISTS lease (
        task_id TEXT NOT NULL, session_id TEXT NOT NULL, handle TEXT NOT NULL, agent TEXT, model TEXT,
        taken_at INTEGER NOT NULL, last_beat INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, session_id));
      CREATE INDEX IF NOT EXISTS idx_lease_exp ON lease(expires_at);
      CREATE TABLE IF NOT EXISTS attempt (
        task_id TEXT NOT NULL, handle TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (task_id, handle));
      CREATE TABLE IF NOT EXISTS note (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('PLAN','TAKING','DONE','DEAD_END','QUESTION')),
        handle TEXT NOT NULL, body TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_note_task ON note(task_id, ts);
      CREATE TABLE IF NOT EXISTS rl (session_id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
    `);
  }

  /** Upsert tasks from the manifest. Never reopens a task that is done or retired. */
  seed(tasks: TaskSeed[]): { seeded: number } {
    for (const t of tasks) {
      this.sql.exec(
        `INSERT INTO task_state (task_id, kind, title, input_ref, hazard_class) VALUES (?,?,?,?,?)
         ON CONFLICT(task_id) DO UPDATE SET kind=excluded.kind, title=excluded.title,
           input_ref=excluded.input_ref, hazard_class=excluded.hazard_class`,
        t.id, t.kind, t.title ?? null, t.input_ref, t.hazard_class);
    }
    return { seeded: tasks.length };
  }

  /** 1 request / 2 s per session (architecture s6). */
  private limited(sessionId: string, now: number): boolean {
    const last = this.sql.exec<{ ts: number }>("SELECT ts FROM rl WHERE session_id=?", sessionId).toArray()[0];
    if (last && now - last.ts < MIN_REQUEST_GAP_MS) return true;
    this.sql.exec("INSERT INTO rl (session_id, ts) VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET ts=excluded.ts", sessionId, now);
    return false;
  }

  private taskPayload(t: TaskRow, instructions: string): NonNullable<NextResponse["task"]> {
    return { id: t.task_id, kind: t.kind, inputRef: t.input_ref, hazard: t.hazard_class as 0 | 1 | 2 | 3, instructions };
  }

  async next(who: Who, c: CampaignView, now = Date.now()): Promise<NextResponse | Limited> {
    if (this.limited(who.sessionId, now)) return { error: "rate_limited" };
    if (c.status !== "open") return { task: null, retryAfterSec: 3600 };
    this.sweep(now);

    // A session works on one task at a time: asking again returns the lease it already holds.
    const held = this.sql.exec<TaskRow>(
      `SELECT t.* FROM lease l JOIN task_state t ON t.task_id=l.task_id
       WHERE l.session_id=? AND t.status='open' LIMIT 1`, who.sessionId).toArray()[0];
    if (held) {
      this.touchLease(held.task_id, who.sessionId, now);
      return { task: this.taskPayload(held, c.instructions) };
    }
    const mine = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM lease WHERE handle=?", who.handle).one().n;
    if (mine >= MAX_LEASES_PER_HANDLE || c.kinds.length === 0) return { task: null, retryAfterSec: 600 };

    // Eligibility in SQL (status, hazard ceiling, allowed kinds, not attempted by this handle,
    // below the lease cap); the final choice and tie-breaks are the pure allocator's.
    const rows = this.sql.exec<TaskRow & { active: number }>(
      `SELECT * FROM (
         SELECT t.*, (SELECT COUNT(*) FROM lease l WHERE l.task_id=t.task_id) AS active
         FROM task_state t
         WHERE t.status='open' AND t.hazard_class<=? AND t.kind IN (${c.kinds.map(() => "?").join(",")})
           AND NOT EXISTS (SELECT 1 FROM attempt a WHERE a.task_id=t.task_id AND a.handle=?)
       ) WHERE active<? ORDER BY active, last_activity, attempts, task_id LIMIT 50`,
      c.hazard, ...c.kinds, who.handle, c.maxPerTask).toArray();
    const pick = pickLeastCrowded(
      rows.map((r) => ({ taskId: r.task_id, activeLeases: r.active, lastActivity: r.last_activity, attempts: r.attempts, row: r })),
      c.maxPerTask);
    if (!pick) return { task: null, retryAfterSec: 300 };

    const expires = now + LEASE_MS;
    this.sql.exec("INSERT INTO lease (task_id, session_id, handle, agent, model, taken_at, last_beat, expires_at) VALUES (?,?,?,?,?,?,?,?)",
      pick.taskId, who.sessionId, who.handle, who.agent, who.model, now, now, expires);
    this.sql.exec("INSERT INTO attempt (task_id, handle, ts) VALUES (?,?,?)", pick.taskId, who.handle, now);
    this.sql.exec("UPDATE task_state SET attempts=attempts+1, last_activity=? WHERE task_id=?", now, pick.taskId);
    await this.armAlarm(expires);
    return { task: this.taskPayload(pick.row, c.instructions) };
  }

  private touchLease(taskId: string, sessionId: string, now: number): void {
    this.sql.exec("UPDATE lease SET last_beat=?, expires_at=? WHERE task_id=? AND session_id=?", now, now + LEASE_MS, taskId, sessionId);
    this.sql.exec("UPDATE task_state SET last_activity=? WHERE task_id=?", now, taskId);
  }

  async beat(who: Who, taskId: string, c: CampaignView, now = Date.now()): Promise<BeatResponse | Limited> {
    if (this.limited(who.sessionId, now)) return { error: "rate_limited" };
    this.sweep(now);
    const lease = this.sql.exec("SELECT 1 FROM lease WHERE task_id=? AND session_id=?", taskId, who.sessionId).toArray()[0];
    if (!lease) return { action: "stop", reason: "lease_expired" };
    const status = this.sql.exec<{ status: string }>("SELECT status FROM task_state WHERE task_id=?", taskId).toArray()[0]?.status;
    const stop = status === "done" ? "solved" : status !== "open" ? "retired" : c.status !== "open" ? "campaign_paused" : null;
    if (stop) {
      this.sql.exec("DELETE FROM lease WHERE task_id=? AND session_id=?", taskId, who.sessionId);
      return { action: "stop", reason: stop };
    }
    this.touchLease(taskId, who.sessionId, now);
    return { action: "continue" };
  }

  release(who: Who, taskId: string, now = Date.now()): { released: boolean } | Limited {
    if (this.limited(who.sessionId, now)) return { error: "rate_limited" };
    const r = this.sql.exec("DELETE FROM lease WHERE task_id=? AND session_id=?", taskId, who.sessionId);
    return { released: r.rowsWritten > 0 };
  }

  /** Notes are untrusted data for whoever reads them. Only handles that took the task may post. */
  note(who: Who, taskId: string, kind: NoteKind, body: string, now = Date.now()): NoteResult {
    if (this.limited(who.sessionId, now)) return { error: "rate_limited" };
    const took = this.sql.exec("SELECT 1 FROM attempt WHERE task_id=? AND handle=?", taskId, who.handle).toArray()[0];
    if (!took) return { error: "not_your_task" };
    const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM note WHERE task_id=? AND handle=?", taskId, who.handle).one().n;
    if (n >= MAX_NOTES_PER_HANDLE_PER_TASK) return { error: "too_many_notes" };
    this.sql.exec("INSERT INTO note (task_id, kind, handle, body, ts) VALUES (?,?,?,?,?)", taskId, kind, who.handle, sanitiseNote(body), now);
    return { ok: true };
  }

  board(taskId: string, now = Date.now()): BoardView {
    this.sweep(now);
    const t = this.sql.exec<TaskRow>("SELECT * FROM task_state WHERE task_id=?", taskId).toArray()[0];
    return {
      task: t ? { id: t.task_id, kind: t.kind, title: t.title, hazard: t.hazard_class, status: t.status, attempts: t.attempts } : null,
      leases: this.sql.exec<{ handle: string; agent: string | null; model: string | null; taken_at: number; last_beat: number }>(
        "SELECT handle, agent, model, taken_at, last_beat FROM lease WHERE task_id=? ORDER BY taken_at", taskId).toArray()
        .map((l) => ({ handle: l.handle, agent: l.agent, model: l.model, takenAt: l.taken_at, lastBeat: l.last_beat })),
      notes: this.sql.exec<{ kind: string; handle: string; body: string; ts: number }>(
        "SELECT kind, handle, body, ts FROM note WHERE task_id=? ORDER BY ts DESC, id DESC LIMIT 100", taskId).toArray(),
    };
  }

  /** Called when a submission is accepted (or a task is retired). Remaining leases get `stop` on their next beat. */
  setStatus(taskId: string, status: "done" | "retired" | "open"): { updated: boolean } {
    const r = this.sql.exec("UPDATE task_state SET status=?, last_activity=? WHERE task_id=?", status, Date.now(), taskId);
    return { updated: r.rowsWritten > 0 };
  }

  summary(now = Date.now()): Summary {
    this.sweep(now);
    const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
    const counts = Object.fromEntries(this.sql.exec<{ status: string; n: number }>(
      "SELECT status, COUNT(*) AS n FROM task_state GROUP BY status").toArray().map((r) => [r.status, r.n]));
    const today = this.sql.exec<{ handle: string }>("SELECT handle FROM attempt WHERE ts>=?", dayStart).toArray();
    return {
      // Leases on a solved task linger until their next beat; they are not live work.
      agents: this.sql.exec<{ n: number }>(
        "SELECT COUNT(DISTINCT l.session_id) AS n FROM lease l JOIN task_state t ON t.task_id=l.task_id WHERE t.status='open'").one().n,
      handles: this.sql.exec<{ handle: string }>("SELECT DISTINCT handle FROM lease").toArray().map((r) => r.handle),
      live: this.sql.exec<{ task: string; hazard: number; agents: number }>(
        `SELECT COALESCE(t.title, t.task_id) AS task, t.hazard_class AS hazard, COUNT(*) AS agents
         FROM lease l JOIN task_state t ON t.task_id=l.task_id WHERE t.status='open' GROUP BY l.task_id ORDER BY agents DESC, task LIMIT 50`).toArray(),
      open: counts["open"] ?? 0, done: counts["done"] ?? 0,
      total: (counts["open"] ?? 0) + (counts["done"] ?? 0),
      takenToday: today.length, handlesToday: [...new Set(today.map((r) => r.handle))],
    };
  }

  private sweep(now: number): void {
    this.sql.exec("DELETE FROM lease WHERE expires_at<=?", now);
  }

  private async armAlarm(at: number): Promise<void> {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
  }

  /** Expire leases with no heartbeat for 25 minutes and return their tasks to the pool. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    this.sweep(now);
    this.sql.exec("DELETE FROM rl WHERE ts<?", now - 60_000);
    const nextExp = this.sql.exec<{ m: number | null }>("SELECT MIN(expires_at) AS m FROM lease").one().m;
    if (nextExp !== null) await this.ctx.storage.setAlarm(Math.max(nextExp, now + 1000));
  }
}

/** Strip control characters (keeps newlines) and cap length. Notes stay plain text. */
export function sanitiseNote(body: string): string {
  // eslint-disable-next-line no-control-regex
  return body.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "").trim().slice(0, 1800);
}
