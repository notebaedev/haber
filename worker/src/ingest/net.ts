// Outbound access for ingestion: allowlisted https hosts only, redirects re-checked hop by hop,
// bounded sizes, and bytes streamed straight to private R2 keys (never served by any route).
import { hex, IngestError, type Ctx } from "./util";

const USER_AGENT = "haber-ingest";
const PART = 8 * 1024 * 1024;

export function hostAllowed(url: URL, hosts: readonly string[]): boolean {
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const h = url.hostname.toLowerCase();
  return hosts.some((a) => (a.startsWith("*.") ? h.endsWith(a.slice(1)) && h.length > a.length - 1 : h === a));
}

/** fetch() that follows at most five redirects, each validated against the source's hosts. */
export async function guardedFetch(ctx: Ctx, url: string, hosts: readonly string[], init: { headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<Response> {
  let current = new URL(url);
  for (let hop = 0; hop <= 5; hop++) {
    if (!hostAllowed(current, hosts)) throw new IngestError("host_not_allowed", current.hostname);
    const res = await ctx.fetcher(current.toString(), {
      redirect: "manual", headers: { "User-Agent": USER_AGENT, ...init.headers }, signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
    });
    // Query strings can carry signed download tokens, so only host and path are logged.
    console.log(JSON.stringify({ msg: "ingest_fetch", host: current.hostname, path: current.pathname, status: res.status }));
    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      const loc = res.headers.get("Location");
      await res.body?.cancel();
      if (!loc) throw new IngestError("bad_redirect", current.hostname);
      current = new URL(loc, current);
      continue;
    }
    return res;
  }
  throw new IngestError("too_many_redirects", new URL(url).hostname);
}

export async function fetchMetadata(ctx: Ctx, url: string, hosts: readonly string[], maxBytes = 4 * 1024 * 1024): Promise<{ json: unknown; bytes: Uint8Array }> {
  const res = await guardedFetch(ctx, url, hosts, { headers: { Accept: "application/json" } });
  if (res.status === 429 || res.status >= 500) throw new Error(`metadata request failed with HTTP ${res.status}`); // retryable
  if (!res.ok) throw new IngestError("metadata_unavailable", `HTTP ${res.status} from ${new URL(url).hostname}`);
  const bytes = await readBounded(res.body, maxBytes);
  try { return { json: JSON.parse(new TextDecoder().decode(bytes)), bytes }; } catch { throw new IngestError("metadata_not_json", new URL(url).hostname); }
}

export async function readBounded(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let n = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > maxBytes) { await reader.cancel(); throw new IngestError("size_limit_exceeded", `more than ${maxBytes} bytes`); }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}

export interface Stored { size: number; sha256: string; md5: string }

/**
 * Stream a body into R2 with a hard byte limit, hashing as it goes. Uses a multipart upload so
 * the length need not be known (decompressed data, chunked responses). On any failure nothing is left behind.
 */
export async function storeStream(bucket: R2Bucket, key: string, body: ReadableStream<Uint8Array>, maxBytes: number, meta: Record<string, string> = {}): Promise<Stored> {
  const sha = new crypto.DigestStream("SHA-256"), md5 = new crypto.DigestStream("MD5");
  const shaW = sha.getWriter(), md5W = md5.getWriter();
  const upload = await bucket.createMultipartUpload(key, { customMetadata: meta });
  const parts: R2UploadedPart[] = [];
  let buf = new Uint8Array(PART), fill = 0, size = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new IngestError("size_limit_exceeded", `more than ${maxBytes} bytes`);
      await Promise.all([shaW.write(value), md5W.write(value)]);
      for (let o = 0; o < value.byteLength;) {
        const take = Math.min(PART - fill, value.byteLength - o);
        buf.set(value.subarray(o, o + take), fill);
        fill += take; o += take;
        if (fill === PART) { parts.push(await upload.uploadPart(parts.length + 1, buf)); buf = new Uint8Array(PART); fill = 0; }
      }
    }
    if (size === 0) {
      await upload.abort();
      await bucket.put(key, new Uint8Array(), { customMetadata: meta });
    } else {
      if (fill > 0) parts.push(await upload.uploadPart(parts.length + 1, buf.subarray(0, fill)));
      await upload.complete(parts);
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    await upload.abort().catch(() => undefined);
    throw e;
  }
  await Promise.all([shaW.close(), md5W.close()]);
  return { size, sha256: hex(await sha.digest), md5: hex(await md5.digest) };
}

export async function hashObject(bucket: R2Bucket, key: string): Promise<{ sha256: string; size: number } | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  const sha = new crypto.DigestStream("SHA-256");
  await obj.body.pipeTo(sha);
  return { sha256: hex(await sha.digest), size: obj.size };
}
