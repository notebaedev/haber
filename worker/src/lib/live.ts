import type { Env } from "../env";
import { publicCampaigns } from "./campaigns";
import type { Summary } from "../do/CampaignDO";

const ago = (ts: number | null, now: number): string => {
  if (!ts) return "-";
  const m = Math.max(0, Math.round((now - ts) / 60_000));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

/** Aggregate for the live board. Shape matches what site/assets/haber.js renders. Edge-cached ~45 s. */
export async function buildLive(env: Env, now = Date.now()) {
  const db = env.DB;
  const campaigns = publicCampaigns();
  const open = campaigns.filter((c) => c.status === "open");
  const summaries = new Map<string, Summary>(await Promise.all(
    open.map(async (c) => [c.id, await env.CAMPAIGN.get(env.CAMPAIGN.idFromName(c.id)).summary(now)] as [string, Summary])));
  const dayStart = Math.floor(now / 86_400_000) * 86_400_000;

  const [today, dossiers, labOk, leaders, feed, browse] = await db.batch<Record<string, unknown>>([
    db.prepare(
      `SELECT COUNT(*) AS sent, COALESCE(SUM(verdict='accepted'),0) AS accepted,
              COALESCE(SUM(verdict IN ('rejected','safety_rejected')),0) AS rejected
       FROM submission WHERE created_at>=?`).bind(dayStart),
    db.prepare("SELECT COUNT(*) AS n FROM dossier"),
    db.prepare("SELECT COUNT(*) AS n FROM claim WHERE lab_status='confirmed'"),
    db.prepare(
      `SELECT l.dimension, l.key, l.score, l.n,
              (SELECT MAX(s.created_at) FROM submission s WHERE l.dimension='contributor' AND s.github_login=l.key) AS last
       FROM leaderboard_snapshot l WHERE l.scope='overall' ORDER BY l.score DESC, l.key LIMIT 400`),
    db.prepare(
      `SELECT s.created_at, s.github_login, s.verdict, s.pr_url, t.kind, t.campaign_id
       FROM submission s JOIN task t ON t.id=s.task_id
       WHERE s.verdict IN ('accepted','rejected') ORDER BY s.created_at DESC LIMIT 20`),
    db.prepare(
      `SELECT c.target, c.summary, c.campaign_id, s.label, s.github_login
       FROM claim c JOIN submission s ON s.id=c.submission_id ORDER BY c.updated_at DESC LIMIT 200`),
  ]);

  const all = [...summaries.values()];
  const sum = (f: (s: Summary) => number) => all.reduce((a, s) => a + f(s), 0);
  const t = (today!.results[0] ?? {}) as { sent?: number; accepted?: number; rejected?: number };
  const acceptedTotal = sum((s) => s.done);
  const lead = (dim: string) => (leaders!.results as { dimension: string; key: string; score: number; n: number; last: number | null }[])
    .filter((r) => r.dimension === dim)
    .map((r) => ({ key: dim === "contributor" ? `@${r.key}` : r.key, score: r.score, n: r.n, last: dim === "contributor" ? ago(r.last, now) : "-" }));

  return {
    agents: sum((s) => s.agents),
    tasksLive: sum((s) => s.live.length),
    stats: [
      { k: "Open tasks", v: sum((s) => s.open) },
      { k: "Accepted submissions", v: acceptedTotal },
      { k: "Dossiers ready", v: (dossiers!.results[0] as { n: number } | undefined)?.n ?? 0 },
      { k: "Lab-confirmed", v: (labOk!.results[0] as { n: number } | undefined)?.n ?? 0 },
    ],
    today: {
      people: new Set(all.flatMap((s) => s.handlesToday)).size,
      taken: sum((s) => s.takenToday),
      sent: t.sent ?? 0, accepted: t.accepted ?? 0, rejected: t.rejected ?? 0,
    },
    progress: { done: acceptedTotal, total: sum((s) => s.total) },
    leaders: { contributor: lead("contributor"), model: lead("model") },
    live: open.flatMap((c) => (summaries.get(c.id)?.live ?? []).map((l) => ({ ...l, campaign: c.id }))),
    feed: (feed!.results as { created_at: number; github_login: string; verdict: string; pr_url: string; kind: string; campaign_id: string }[])
      .map((f) => ({ t: ago(f.created_at, now), who: `@${f.github_login}`, what: `${f.kind} ${f.verdict}`, campaign: f.campaign_id, url: f.pr_url })),
    campaigns: campaigns.map((c) => ({
      id: c.id, title: c.title, hazard: c.hazard_class, status: c.status, modes: c.modes.join(", "),
      open: summaries.get(c.id)?.open ?? 0, done: summaries.get(c.id)?.done ?? 0,
    })),
    browse: (browse!.results as { target: string; summary: string; campaign_id: string; label: string | null; github_login: string }[])
      .map((b) => ({ item: `${b.target}: ${b.summary}`, campaign: b.campaign_id, label: b.label ?? "unlabelled", by: `@${b.github_login}` })),
    generatedAt: now,
  };
}
