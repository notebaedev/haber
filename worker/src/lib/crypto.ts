const enc = new TextEncoder();

export function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const c of b) s += String.fromCharCode(c);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
export function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function unhex(s: string): Uint8Array | null {
  if (!/^(?:[0-9a-f]{2})+$/i.test(s)) return null;
  return Uint8Array.from(s.match(/../g)!, (h) => parseInt(h, 16));
}

async function hmacKey(secret: string, usage: ("sign" | "verify")[]): Promise<CryptoKey> {
  if (!secret) throw new Error("secret is not configured");
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usage);
}
export async function hmacSign(secret: string, data: string | Uint8Array): Promise<ArrayBuffer> {
  return crypto.subtle.sign("HMAC", await hmacKey(secret, ["sign"]), typeof data === "string" ? enc.encode(data) : data);
}
/** Constant-time HMAC check (crypto.subtle.verify does the comparison). */
export async function hmacVerify(secret: string, data: string | Uint8Array, sig: Uint8Array): Promise<boolean> {
  return crypto.subtle.verify("HMAC", await hmacKey(secret, ["verify"]), sig, typeof data === "string" ? enc.encode(data) : data);
}
export async function sha256Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}
/** Constant-time string equality: compares HMACs of both values under a throwaway key. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const key = crypto.randomUUID();
  return hmacVerify(key, a, new Uint8Array(await hmacSign(key, b)));
}

/** GitHub-style `X-Hub-Signature-256: sha256=<hex>` verification over the raw body. */
export async function verifyGithubSignature(secret: string, body: Uint8Array, header: string | null | undefined): Promise<boolean> {
  if (!header?.startsWith("sha256=")) return false;
  const sig = unhex(header.slice(7));
  if (!sig || sig.length !== 32) return false;
  return hmacVerify(secret, body, sig);
}
export async function githubSignature(secret: string, body: string): Promise<string> {
  return "sha256=" + hex(await hmacSign(secret, body));
}
