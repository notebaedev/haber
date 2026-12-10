import type { NormalizedRecord, SourceConfig } from "@haber/schema";

export interface AdapterCtx { cfg: SourceConfig; artifact: { name: string; sha256: string; doi?: string } }
export type Draft = Omit<NormalizedRecord, "id" | "schema_version" | "source_release_id" | "source_artifact_sha256" | "licence_refs" | "provenance" | "screening" | "relations" | "quality_flags"> & { flags?: string[] };
export type Parsed =
  | { skip: string }
  /** `private` never leaves the catalog (source paragraphs). `answer` is a held-out benchmark answer. */
  | { draft: Draft; private?: Record<string, unknown>; answer?: unknown; warnings?: string[] };

interface Base { version: string }
/** One record per element of a large JSON array, parsed chunk by chunk. */
export interface ElementAdapter extends Base { mode: "elements"; parse(elem: unknown, pointer: string, ctx: AdapterCtx): Parsed }
/** A small file parsed in one go. */
export interface FileAdapter extends Base { mode: "file"; parseFile(bytes: Uint8Array, ctx: AdapterCtx): Promise<Parsed[]> }
export type Adapter = ElementAdapter | FileAdapter;
