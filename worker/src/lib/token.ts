import type { Session } from "@haber/schema";
import { b64url, hmacSign, hmacVerify, unb64url } from "./crypto";

// Stateless session tokens: v1.<payload>.<hmac>. Nothing is stored server-side, so issuing a
// session costs no D1 write. Tokens carry no privileges beyond the desk API: credit always comes
// from the GitHub PR author, never from the declared handle.
export async function issueToken(secret: string, s: Session): Promise<string> {
  const payload = b64url(new TextEncoder().encode(JSON.stringify(s)));
  return `v1.${payload}.${b64url(await hmacSign(secret, `v1.${payload}`))}`;
}

export async function verifyToken(secret: string, token: string, now = Date.now()): Promise<Session | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || token.length > 2000) return null;
  try {
    if (!(await hmacVerify(secret, `v1.${parts[1]}`, unb64url(parts[2]!)))) return null;
    const s = JSON.parse(new TextDecoder().decode(unb64url(parts[1]!))) as Session;
    if (typeof s.id !== "string" || typeof s.handle !== "string" || typeof s.issuedAt !== "number") return null;
    if (now > s.issuedAt + s.ttl * 1000 || s.issuedAt > now + 60_000) return null;
    return s;
  } catch {
    return null;
  }
}
