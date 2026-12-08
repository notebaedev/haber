import { describe, expect, it } from "vitest";
import { pickLeastCrowded, type Candidate } from "../src/lib/allocator";
import { githubSignature, safeEqual, verifyGithubSignature } from "../src/lib/crypto";
import { issueToken, verifyToken } from "../src/lib/token";
import { sanitiseNote } from "../src/do/CampaignDO";

const cand = (taskId: string, activeLeases: number, lastActivity: number | null = null, attempts = 0): Candidate =>
  ({ taskId, activeLeases, lastActivity, attempts });

// Small deterministic PRNG so property tests are reproducible.
function rng(seed: number) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

describe("allocator", () => {
  it("picks the least-crowded task, then oldest activity, then fewest attempts", () => {
    expect(pickLeastCrowded([cand("a", 1), cand("b", 0), cand("c", 1)], 2)?.taskId).toBe("b");
    expect(pickLeastCrowded([cand("a", 0, 500), cand("b", 0, 100)], 2)?.taskId).toBe("b");
    expect(pickLeastCrowded([cand("a", 0, 100), cand("b", 0, null)], 2)?.taskId).toBe("b");
    expect(pickLeastCrowded([cand("a", 0, 100, 3), cand("b", 0, 100, 1)], 2)?.taskId).toBe("b");
    expect(pickLeastCrowded([cand("b", 0), cand("a", 0)], 2)?.taskId).toBe("a");
  });
  it("returns null when everything is full, attempted or absent", () => {
    expect(pickLeastCrowded([], 2)).toBeNull();
    expect(pickLeastCrowded([cand("a", 2)], 2)).toBeNull();
    expect(pickLeastCrowded([cand("a", 0)], 2, new Set(["a"]))).toBeNull();
  });
  it("property: never grants beyond the cap, never repeats a handle, and keeps leases balanced", () => {
    const rand = rng(42);
    for (let round = 0; round < 200; round++) {
      const cap = 1 + Math.floor(rand() * 3);
      const tasks = Array.from({ length: 1 + Math.floor(rand() * 8) }, (_, i) => cand(`t${i}`, 0));
      const attempted = new Map<string, Set<string>>();
      for (let step = 0; step < 60; step++) {
        const handle = `h${Math.floor(rand() * 10)}`;
        const mine = attempted.get(handle) ?? new Set<string>();
        attempted.set(handle, mine);
        const pick = pickLeastCrowded(tasks, cap, mine);
        const eligible = tasks.filter((t) => t.activeLeases < cap && !mine.has(t.taskId));
        if (!pick) { expect(eligible).toHaveLength(0); continue; }
        expect(mine.has(pick.taskId)).toBe(false);
        expect(pick.activeLeases).toBe(Math.min(...eligible.map((t) => t.activeLeases)));
        pick.activeLeases++; pick.attempts++; pick.lastActivity = step;
        mine.add(pick.taskId);
        for (const t of tasks) expect(t.activeLeases).toBeLessThanOrEqual(cap);
        if (rand() < 0.3) { const t = tasks[Math.floor(rand() * tasks.length)]!; if (t.activeLeases > 0) t.activeLeases--; }
      }
    }
  });
});

describe("session tokens", () => {
  const s = { id: "sid", handle: "octocat", agent: "a", model: "m", issuedAt: 1_000_000, ttl: 60 };
  it("round-trips and rejects tampering, wrong secrets and expiry", async () => {
    const t = await issueToken("k1", s);
    expect(await verifyToken("k1", t, s.issuedAt + 1000)).toEqual(s);
    expect(await verifyToken("k2", t, s.issuedAt + 1000)).toBeNull();
    expect(await verifyToken("k1", t, s.issuedAt + 61_000)).toBeNull();
    const [v, p, sig] = t.split(".");
    const forged = btoa(JSON.stringify({ ...s, handle: "someone-else" })).replace(/=+$/, "");
    expect(await verifyToken("k1", `${v}.${forged}.${sig}`, s.issuedAt + 1000)).toBeNull();
    expect(await verifyToken("k1", `${v}.${p}.`, s.issuedAt + 1000)).toBeNull();
    for (const junk of ["", "a.b.c", "v1..", "v1.!!!.???", "x".repeat(3000)]) expect(await verifyToken("k1", junk)).toBeNull();
  });
  it("refuses to sign without a secret", async () => {
    await expect(issueToken("", s)).rejects.toThrow();
  });
});

describe("signatures", () => {
  it("verifies GitHub-style HMAC signatures over the raw body", async () => {
    const body = '{"a":1}';
    const raw = new TextEncoder().encode(body);
    const sig = await githubSignature("secret", body);
    expect(await verifyGithubSignature("secret", raw, sig)).toBe(true);
    expect(await verifyGithubSignature("other", raw, sig)).toBe(false);
    expect(await verifyGithubSignature("secret", new TextEncoder().encode('{"a":2}'), sig)).toBe(false);
    for (const h of [null, "", "sha256=", "sha256=zz", "sha1=" + sig.slice(7), sig.slice(0, -2)]) {
      expect(await verifyGithubSignature("secret", raw, h)).toBe(false);
    }
  });
  it("safeEqual", async () => {
    expect(await safeEqual("abc", "abc")).toBe(true);
    expect(await safeEqual("abc", "abd")).toBe(false);
    expect(await safeEqual("abc", "abcd")).toBe(false);
  });
});

describe("notes", () => {
  it("strips control and bidi characters, keeps newlines, caps length", () => {
    expect(sanitiseNote("  a\u0000b‮c\nd​ ")).toBe("abc\nd");
    expect(sanitiseNote("x".repeat(5000))).toHaveLength(1800);
  });
});
