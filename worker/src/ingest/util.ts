import type { Env } from "../env";

/** A failure that retrying cannot fix (licence gate, size limit, changed artifact). */
export class IngestError extends Error {
  constructor(readonly code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "IngestError";
  }
}

export interface Ctx { env: Env; fetcher: typeof fetch; now: () => number }
export const liveCtx = (env: Env): Ctx => ({ env, fetcher: (i, init) => fetch(i, init), now: () => Date.now() });

const hex = (b: ArrayBuffer): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}
export { hex };

/** Stable JSON: object keys sorted, so equal values always hash equally. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
/** Source text is data. Control characters are dropped and length is bounded wherever it is stored. */
export const clean = (v: unknown, max = 2000): string | null => {
  const s = typeof v === "number" ? String(v) : str(v);
  // eslint-disable-next-line no-control-regex
  return s === null ? null : s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f​-‏‪-‮⁦-⁩]/g, "").slice(0, max);
};

export async function inChunks<T>(items: T[], n: number, fn: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += n) await fn(items.slice(i, i + n));
}
