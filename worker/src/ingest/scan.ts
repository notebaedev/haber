// Parsers that never execute or evaluate what they read: a byte-level splitter for huge JSON
// arrays, a CSV reader, a values-only XLSX reader and a tolerant XML tokenizer.
import { IngestError } from "./util";

/**
 * Finds the elements of the record array in a JSON document without parsing the document:
 * the first array at depth 0 or 1 (`[...]` or `{"reactions": [...]}`). Memory use is constant,
 * so a 200 MB file can be split inside a Worker.
 */
export class ElementScanner {
  private depth = 0; private inStr = false; private esc = false; private arrayDepth: number; private found: boolean;
  private start = -1; private done = false; pos = 0;
  /** fragment=true: the input is a run of elements (a byte range cut from the array), not a whole document. */
  constructor(fragment = false) { this.arrayDepth = -1; this.found = fragment; }

  feed(chunk: Uint8Array, emit: (start: number, end: number) => void): void {
    for (let i = 0; i < chunk.length; i++, this.pos++) {
      const b = chunk[i]!;
      if (this.inStr) {
        if (this.esc) this.esc = false;
        else if (b === 92) this.esc = true;
        else if (b === 34) this.inStr = false;
        continue;
      }
      if (b === 34) { this.inStr = true; continue; }
      if (b === 123 || b === 91) {
        if (!this.found && b === 91 && this.depth <= 1) { this.found = true; this.arrayDepth = this.depth; }
        else if (this.found && !this.done && this.depth === this.arrayDepth + 1 && this.start < 0 && b === 123) this.start = this.pos;
        this.depth++;
      } else if (b === 125 || b === 93) {
        this.depth--;
        if (this.start >= 0 && this.depth === this.arrayDepth + 1) { emit(this.start, this.pos + 1); this.start = -1; }
        else if (this.found && this.arrayDepth >= 0 && this.depth === this.arrayDepth && b === 93) this.done = true;
      }
    }
  }
}

/** Split a fragment (bytes holding whole elements) into parsed values. A malformed element is reported, not thrown. */
export function parseFragment(bytes: Uint8Array): { values: unknown[]; malformed: number } {
  const dec = new TextDecoder();
  const values: unknown[] = [];
  let malformed = 0;
  new ElementScanner(true).feed(bytes, (s, e) => {
    try { values.push(JSON.parse(dec.decode(bytes.subarray(s, e)))); } catch { malformed++; values.push(undefined); }
  });
  return { values, malformed };
}

export function parseCsv(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  const t = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]!;
    if (q) {
      if (ch === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"' && cell === "") q = true;
    else if (ch === delimiter) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && t[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// --- XLSX: stored cell values only. Formulas are not evaluated and macro parts are never opened. ---
const u16 = (b: Uint8Array, o: number): number => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number): number => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;

async function zipMember(zip: Uint8Array, name: string, maxBytes: number): Promise<Uint8Array | null> {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) if (u32(zip, i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new IngestError("bad_archive", "no zip directory");
  let o = u32(zip, eocd + 16);
  for (let n = u16(zip, eocd + 10); n > 0 && o + 46 <= zip.length && u32(zip, o) === 0x02014b50; n--) {
    const method = u16(zip, o + 10), csize = u32(zip, o + 20), usize = u32(zip, o + 24), nlen = u16(zip, o + 28), xlen = u16(zip, o + 30), clen = u16(zip, o + 32), local = u32(zip, o + 42);
    const entry = new TextDecoder().decode(zip.subarray(o + 46, o + 46 + nlen));
    o += 46 + nlen + xlen + clen;
    // Members are looked up by exact name and only ever held in memory, so entry paths cannot escape anywhere.
    if (entry !== name) continue;
    if (usize > maxBytes) throw new IngestError("size_limit_exceeded", `${name} unpacks to more than ${maxBytes} bytes`);
    const dataStart = local + 30 + u16(zip, local + 26) + u16(zip, local + 28);
    const raw = zip.subarray(dataStart, dataStart + csize);
    if (method === 0) return raw;
    if (method !== 8) throw new IngestError("bad_archive", "unsupported compression method");
    const out: Uint8Array[] = [];
    let total = 0;
    const reader = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      // The declared size is not trusted: the limit is enforced on what actually comes out.
      if (total > maxBytes) { await reader.cancel(); throw new IngestError("size_limit_exceeded", `${name} unpacks to more than ${maxBytes} bytes`); }
      out.push(value);
    }
    const buf = new Uint8Array(total);
    let p = 0;
    for (const c of out) { buf.set(c, p); p += c.byteLength; }
    return buf;
  }
  return null;
}

const unxml = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, "&");

export async function parseXlsx(bytes: Uint8Array, maxBytes: number): Promise<string[][]> {
  const dec = new TextDecoder();
  const sheet = await zipMember(bytes, "xl/worksheets/sheet1.xml", maxBytes);
  if (!sheet) throw new IngestError("bad_archive", "no first worksheet");
  const sst = await zipMember(bytes, "xl/sharedStrings.xml", maxBytes);
  const shared = sst ? [...dec.decode(sst).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => [...m[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => unxml(t[1]!)).join("")) : [];
  const rows: string[][] = [];
  for (const rm of dec.decode(sheet).matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const cm of rm[1]!.matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /r="([A-Z]+)\d+"/.exec(cm[1]!)?.[1] ?? "";
      const col = [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
      const type = /t="(\w+)"/.exec(cm[1]!)?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(cm[2] ?? "")?.[1] ?? /<t[^>]*>([\s\S]*?)<\/t>/.exec(cm[2] ?? "")?.[1] ?? "";
      while (row.length < col) row.push("");
      row[col < 0 ? row.length : col] = type === "s" ? shared[Number(v)] ?? "" : unxml(v);
    }
    rows.push(row);
  }
  return rows;
}

export interface XmlToken { type: "open" | "close" | "text"; name: string; text: string }
/** Tag/text tokens of an XML document. Comments, CDATA wrappers, doctype and processing instructions are dropped. */
export function* xmlTokens(xml: string): Generator<XmlToken> {
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[!?][^>]*>|<\/([A-Za-z][\w:.-]*)\s*>|<([A-Za-z][\w:.-]*)(?:\s[^>]*?)?(\/?)>|([^<]+)/g;
  for (const m of xml.matchAll(re)) {
    if (m[1] !== undefined) yield { type: "text", name: "", text: m[1] };
    else if (m[2]) yield { type: "close", name: m[2].toLowerCase(), text: "" };
    else if (m[3]) {
      yield { type: "open", name: m[3].toLowerCase(), text: "" };
      if (m[4]) yield { type: "close", name: m[3].toLowerCase(), text: "" };
    } else if (m[5] !== undefined) yield { type: "text", name: "", text: unxml(m[5]) };
  }
}
