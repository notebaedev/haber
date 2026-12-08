import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { FORBIDDEN_UI_WORDS } from "../src";

// Architecture s8.3: "discovered"/"verified" must never appear in UI strings for anything below
// lab-confirmed. These phrases are the only permitted uses: each one denies or scopes the claim.
const ALLOWED = [/\blab-verified unless a lab report says so\b/gi, /\bunverified\b/gi, /\bverified labs on request\b/gi];
const root = join(__dirname, "../../..");

function* files(dir: string): Generator<string> {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) { if (f !== "generated" && f !== "node_modules") yield* files(p); }
    else if (/\.(html|js|ts|css)$/.test(f)) yield p;
  }
}

describe("forbidden wording", () => {
  // join.txt is excluded: it quotes the words in order to forbid them.
  for (const dir of ["site", "worker/src"]) {
    for (const p of files(join(root, dir))) {
      it(relative(root, p), () => {
        const text = ALLOWED.reduce((t, re) => t.replace(re, ""), readFileSync(p, "utf8"));
        const hit = text.split("\n").find((l) => FORBIDDEN_UI_WORDS.test(l));
        expect(hit, `forbidden word in: ${hit?.trim().slice(0, 120)}`).toBeUndefined();
      });
    }
  }
  it("catches the words it is meant to catch", () => {
    for (const s of ["New material discovered!", "Verified route", "a proven synthesis", "our discovery"]) expect(FORBIDDEN_UI_WORDS.test(s)).toBe(true);
    for (const s of ["unverified hypotheses", "novel-route-proposed", "lab-confirmed"]) expect(FORBIDDEN_UI_WORDS.test(s)).toBe(false);
  });
});
