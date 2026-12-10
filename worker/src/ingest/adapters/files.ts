// File adapters: benchmark splits, concrete mixtures and curated article full text.
import type { Material, Quantity } from "@haber/schema";
import { emptyOutcome, material, normDoi, quantity } from "../normalize";
import { parseCsv, parseXlsx, xmlTokens } from "../scan";
import { arr, clean, IngestError, isObj } from "../util";
import type { AdapterCtx, Draft, FileAdapter, Parsed } from "./types";

const text = (b: Uint8Array): string => new TextDecoder().decode(b);

/**
 * PrecursorSelector-style benchmark files: a JSON array or JSONL of {id?, doi?, target, precursors}.
 * The split comes from the file name via adapter_options.splits and is never re-drawn. For
 * evaluation splits the precursors are the answer: they go to the held-out store, not the record.
 */
export const synthesisSimilarity: FileAdapter = {
  version: "synthesis_similarity-1", mode: "file",
  async parseFile(bytes, ctx: AdapterCtx): Promise<Parsed[]> {
    const splits = isObj(ctx.cfg.adapter_options?.splits) ? (ctx.cfg.adapter_options!.splits as Record<string, unknown>) : {};
    const split = Object.entries(splits).find(([, pat]) => typeof pat === "string" && ctx.artifact.name.toLowerCase().includes(pat.toLowerCase()))?.[0];
    if (!split) throw new IngestError("split_unknown", `no split pattern matches ${ctx.artifact.name}`);
    const t = text(bytes).trim();
    let items: unknown[];
    try { items = t.startsWith("[") ? (JSON.parse(t) as unknown[]) : t.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as unknown); }
    catch { throw new IngestError("bad_benchmark_file", ctx.artifact.name); }
    return items.map((it, i): Parsed => {
      if (!isObj(it)) return { skip: "not_an_object" };
      const pointer = `/${i}`;
      const target = material(it.target, it.target, `${pointer}/target`);
      const precursors = arr(it.precursors).map((p, j) => material(p, p, `${pointer}/precursors/${j}`));
      const held = split !== "train";
      const doi = normDoi(it.doi);
      const draft: Draft = {
        source_pointer: pointer, source_native_id: clean(it.id, 80), paper_doi: doi, kind: "benchmark_example",
        synthesis_type: { raw: null, route: "solid-state" }, targets: [target], precursors: held ? [] : precursors,
        quantities: [], operations: [], operation_order: "absent", conditions: [], outcomes: emptyOutcome(), equations: [], citations: doi ? [{ doi }] : [],
        benchmark: { split, original_id: clean(it.id, 80) }, flags: held ? ["answer_held_out"] : [],
      };
      return held ? { draft, private: { precursors }, answer: { precursors: precursors.map((p) => p.formula ?? p.raw) } } : { draft };
    });
  },
};

/**
 * Concrete mixture tables (CSV or XLSX). Layout comes from adapter_options: which rows form the
 * header, where data starts, the id column, and which columns are calculated rather than reported.
 * Units are read from the header ("Water, kg/m3"). Cells are kept verbatim; a missing-value
 * marker becomes an explicit `absent`, never zero. No balanced equation is involved.
 */
export const concreteScc: FileAdapter = {
  version: "concrete_scc-1", mode: "file",
  async parseFile(bytes, ctx: AdapterCtx): Promise<Parsed[]> {
    const o = ctx.cfg.adapter_options ?? {};
    const name = ctx.artifact.name.toLowerCase();
    if (name.endsWith(".xlsm")) throw new IngestError("macro_workbook_refused", ctx.artifact.name);
    const rows = name.endsWith(".xlsx") ? await parseXlsx(bytes, ctx.cfg.limits.max_unpacked_bytes) : parseCsv(text(bytes), typeof o.delimiter === "string" ? o.delimiter : ",");
    const headerRows = arr(o.header_rows).filter((n): n is number => typeof n === "number").map((n) => rows[n - 1] ?? []);
    if (!headerRows.length) throw new IngestError("adapter_options_missing", "header_rows");
    const width = Math.max(...headerRows.map((r) => r.length));
    // Multi-row headers: group names span several columns, so each header row is filled rightwards.
    const filled = headerRows.map((r, depth) => {
      let last = "";
      return Array.from({ length: width }, (_, c) => {
        const v = (r[c] ?? "").trim();
        if (v) last = v;
        else if (depth === headerRows.length - 1) return "";
        return v || last;
      });
    });
    const labels = Array.from({ length: width }, (_, c) => [...new Set(filled.map((r) => r[c]!).filter(Boolean))].join(" / "));
    const find = (want: unknown): number => labels.findIndex((l) => typeof want === "string" && l.split(" / ").some((p) => p.trim() === want));
    const idCol = find(o.id_column), refCol = find(o.reference_column);
    if (idCol < 0) throw new IngestError("adapter_options_mismatch", `id column ${String(o.id_column)} not found in the header`);
    const missing = new Set(arr(o.missing_values ?? [""]).map(String));
    const calculated = arr(o.calculated_columns).map((p) => new RegExp(String(p), "i"));
    const start = typeof o.data_start_row === "number" ? o.data_start_row - 1 : 0;
    const out: Parsed[] = [];
    rows.slice(start).forEach((row, i) => {
      const rowNo = start + i + 1;
      const id = (row[idCol] ?? "").trim();
      if (row.every((c) => c.trim() === "")) return;
      if (!id) { out.push({ skip: "no_mixture_id" }); return; }
      const quantities: Quantity[] = [], ingredients: Material[] = [];
      labels.forEach((label, c) => {
        if (!label || c === idCol || c === refCol) return;
        const cell = (row[c] ?? "").trim();
        const leaf = label.split(" / ").pop()!;
        const unit = /,\s*([^,]+)$/.exec(leaf)?.[1]?.trim() ?? null;
        const pointer = `/row/${rowNo}/col/${c + 1}`;
        const isCalc = calculated.some((re) => re.test(leaf));
        const isMass = unit !== null && /^kg\/m/.test(unit) && !isCalc;
        const q = quantity(isMass ? "mixture_fraction" : "property", missing.has(cell) ? null : cell, unit, pointer, { label, origin: isCalc ? "calculated" : "reported" });
        if (isMass && q.normalization_status !== "absent") ingredients.push({ raw: label, formula: null, formula_status: "absent", elements: [], phase_identity: "unresolved", amount: q, source_pointer: pointer });
        else quantities.push(q);
      });
      const reference = refCol >= 0 ? clean(row[refCol], 300) : null;
      out.push({ draft: {
        source_pointer: `/row/${rowNo}`, source_native_id: `${reference ?? "?"}#${id}`.slice(0, 80), paper_doi: normDoi(reference), kind: "mixture",
        synthesis_type: { raw: null, route: "concrete-mixture" }, targets: [], precursors: ingredients, quantities, operations: [], operation_order: "absent", conditions: [],
        outcomes: emptyOutcome(), equations: [], citations: [], extra: { mixture_id: id, source_reference: reference },
      } });
    });
    return out;
  },
};

interface Para { locator: string; text: string }
interface Section { locator: string; title: string | null; paragraphs: Para[] }

/**
 * Article full text from the curated manifest: JATS XML when the publisher provides it, else
 * plain text. Sections, tables and figure captions keep stable locators ("sec[2]/p[3]") so a
 * citation can point back into the article.
 */
export const papers: FileAdapter = {
  version: "papers-1", mode: "file",
  async parseFile(bytes, ctx: AdapterCtx): Promise<Parsed[]> {
    const raw = text(bytes);
    const sections: Section[] = [], tables: { locator: string; caption: string; text: string }[] = [], figures: { locator: string; caption: string }[] = [];
    let title: string | null = null;
    if (/<(article|body|sec)[\s>]/i.test(raw)) {
      const stack: string[] = [];
      let sec: Section | null = null, buf = "", nSec = 0, nTab = 0, nFig = 0, cap = "", tab = "";
      const within = (n: string): boolean => stack.includes(n);
      for (const t of xmlTokens(raw)) {
        if (t.type === "open") {
          if (t.name === "sec" && !within("table-wrap") && !within("fig")) { sec = { locator: `sec[${++nSec}]`, title: null, paragraphs: [] }; sections.push(sec); }
          if (t.name === "p" || t.name === "title" || t.name === "article-title") buf = "";
          if (t.name === "table-wrap") { nTab++; cap = ""; tab = ""; }
          if (t.name === "fig") { nFig++; cap = ""; }
          if (t.name === "td" || t.name === "th") tab += tab && !tab.endsWith("\n") ? " | " : "";
          stack.push(t.name);
        } else if (t.type === "close") {
          const s = buf.replace(/\s+/g, " ").trim();
          if (t.name === "article-title" && !title && !within("ref")) title = s.slice(0, 300);
          else if (within("table-wrap") || within("fig")) { if ((t.name === "p" || t.name === "title") && within("caption")) cap += `${s} `; if (t.name === "tr") tab += "\n"; }
          else if (t.name === "title" && sec && !sec.title) sec.title = s.slice(0, 200);
          else if (t.name === "p" && s && within("body")) {
            if (!sec) { sec = { locator: `sec[${++nSec}]`, title: null, paragraphs: [] }; sections.push(sec); }
            sec.paragraphs.push({ locator: `${sec.locator}/p[${sec.paragraphs.length + 1}]`, text: s.slice(0, 8000) });
          }
          if (t.name === "table-wrap") tables.push({ locator: `table[${nTab}]`, caption: cap.trim().slice(0, 600), text: tab.trim().slice(0, 8000) });
          if (t.name === "fig") figures.push({ locator: `fig[${nFig}]`, caption: cap.trim().slice(0, 600) });
          const at = stack.lastIndexOf(t.name);
          if (at >= 0) stack.length = at;
        } else {
          buf += t.text;
          if (within("td") || within("th")) tab += t.text.replace(/\s+/g, " ");
        }
      }
    } else {
      const paras = raw.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
      sections.push({ locator: "sec[1]", title: null, paragraphs: paras.map((p, i) => ({ locator: `sec[1]/p[${i + 1}]`, text: p.slice(0, 8000) })) });
    }
    if (!sections.some((s) => s.paragraphs.length)) return [{ skip: "no_body_text" }];
    const doi = normDoi(ctx.artifact.doi);
    return [{ draft: {
      source_pointer: "/", source_native_id: doi, paper_doi: doi, kind: "paper", synthesis_type: { raw: null, route: "literature" },
      targets: [], precursors: [], quantities: [], operations: [], operation_order: "absent", conditions: [], outcomes: emptyOutcome(), equations: [],
      citations: doi ? [{ doi }] : [], extra: { title, sections, tables, figures },
    } }];
  },
};
