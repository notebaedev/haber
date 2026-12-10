import type { Env } from "../env";

export interface NewTask { id: string; campaign: string; kind: string; title: string; hazard_class: number; difficulty: number; source_text: string; import_id?: string | null }

/**
 * Create one task with its source text: R2 holds the durable copy, D1 the index, and the
 * campaign's Durable Object the live state. Returns false if the id is already taken.
 */
export async function createTaskWithSource(env: Env, origin: string, t: NewTask, now: number): Promise<{ created: boolean; input_ref: string }> {
  const sourceKey = `sources/${t.campaign}/${t.id}.txt`;
  const inputRef = `${origin}/api/tasks/${t.id}/source`;
  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO task (id, campaign_id, kind, title, input_ref, hazard_class, difficulty, status, created_at, source_key, import_id)
     VALUES (?,?,?,?,?,?,?, 'open', ?, ?, ?)`)
    .bind(t.id, t.campaign, t.kind, t.title, inputRef, t.hazard_class, t.difficulty, now, sourceKey, t.import_id ?? null).run();
  if (ins.meta.changes === 0) return { created: false, input_ref: inputRef };
  const record = { id: t.id, campaign: t.campaign, kind: t.kind, title: t.title, input_ref: inputRef, hazard_class: t.hazard_class, difficulty: t.difficulty, created_at: now, ...(t.import_id ? { import_id: t.import_id } : {}) };
  await Promise.all([
    env.ARTIFACTS.put(sourceKey, t.source_text, { httpMetadata: { contentType: "text/plain; charset=utf-8" } }),
    env.ARTIFACTS.put(`tasks/${t.campaign}/${t.id}.json`, JSON.stringify(record)),
  ]);
  await env.CAMPAIGN.get(env.CAMPAIGN.idFromName(t.campaign)).seed([{ id: t.id, kind: t.kind as never, title: t.title, input_ref: inputRef, hazard_class: t.hazard_class as never }]);
  return { created: true, input_ref: inputRef };
}
