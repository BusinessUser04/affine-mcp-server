import * as Y from "yjs";
import { isDeepStrictEqual } from "node:util";
import { ToolFailure } from "../util/mcp.js";
import { disposeSnapshotDoc } from "../util/disposeDoc.js";
import { documentRevision } from "../util/documentRevision.js";

type Snapshot = { missing?: string; state?: string; notFound?: true };
type Blocks = Y.Map<any>;
export type Projection = { blockIds?: string[]; fields?: string[] };
export type ExactLookup = { keyColumnId: string; keys: string[] };

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new ToolFailure("Cannot verify a complete scoped snapshot.", "incomplete_snapshot");
}

function literal(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function decode(snapshot: Snapshot, doc: Y.Doc) {
  requireValid(!snapshot.notFound && snapshot.missing);
  const bytes = Buffer.from(snapshot.missing, "base64");
  requireValid(bytes.toString("base64") === snapshot.missing);
  Y.applyUpdate(doc, bytes);
  requireValid(!doc.store.pendingStructs && !doc.store.pendingDs);
  if (snapshot.state !== undefined) {
    const vector = Buffer.from(snapshot.state, "base64");
    requireValid(vector.toString("base64") === snapshot.state &&
      isDeepStrictEqual(Y.decodeStateVector(vector), Y.decodeStateVector(Y.encodeStateVector(doc))));
  }
}

// Registration and document loads are separate observations. Recheck both
// before releasing an answer. Never combine rows from different snapshots.
export async function compactSnapshot<T extends object>(
  load: (id: string) => Promise<Snapshot>, workspaceId: string, docId: string,
  project: (blocks: Blocks) => T,
) {
  const root = new Y.Doc();
  const doc = new Y.Doc();
  try {
    const registration = await load(workspaceId);
    decode(registration, root);
    const pages = root.getMap("meta").get("pages");
    requireValid(pages instanceof Y.Array);
    const entries = pages.toArray().filter(p => {
      requireValid(p instanceof Y.Map && literal(p.get("id")));
      return p.get("id") === docId;
    });
    requireValid(entries.length === 1);
    const page = entries[0];
    requireValid(!page.get("trash") && !page.get("inTrash") && !page.get("trashDate"));
    const snapshot = await load(docId);
    decode(snapshot, doc);
    const revision = documentRevision(doc, true);
    const blocks = doc.getMap("blocks");
    requireValid(blocks.size > 0);
    const result = project(blocks);
    // Compare the complete update, including deletes which a state vector misses.
    for (const [id, before] of [[docId, snapshot], [workspaceId, registration]] as const) {
      const after = await load(id);
      if (after.notFound || after.missing !== before.missing || after.state !== before.state) {
        throw new ToolFailure("Snapshot changed during compact read.", "stale_snapshot");
      }
    }
    return { ...result, revision };
  } finally {
    disposeSnapshotDoc(doc);
    disposeSnapshotDoc(root);
  }
}

function children(value: unknown): string[] {
  requireValid(value instanceof Y.Array);
  const entries = value.toArray();
  requireValid(entries.every(entry => !Array.isArray(entry) || entry.length > 0));
  const ids = entries.flat();
  requireValid(ids.every(literal));
  return ids;
}

function deltas(value: unknown): any[] {
  const parts = value instanceof Y.Text ? value.toDelta()
    : typeof value === "string" ? [{ insert: value }] : value;
  requireValid(Array.isArray(parts));
  for (const part of parts) {
    requireValid(typeof part?.insert === "string");
    const attrs = part.attributes;
    requireValid(attrs === undefined || (attrs && typeof attrs === "object" && !Array.isArray(attrs)));
    if (attrs?.reference !== undefined) requireValid(literal(attrs.reference?.type));
  }
  return parts;
}

function links(parts: any[]): string[] {
  const ids: string[] = [];
  for (const part of parts) {
    const ref = part.attributes?.reference;
    if (ref?.type === "LinkedPage") {
      requireValid(literal(ref.pageId));
      ids.push(ref.pageId);
    }
  }
  return ids;
}

export function projectBlocks(blocks: Blocks, options: Projection) {
  const fields = new Set(options.fields ?? ["text", "linkedDocIds"]);
  const missing = options.blockIds && new Set(options.blockIds);
  const rows: object[] = [];
  const visited = new Set<string>();
  const roots: string[] = [];
  let page: string | undefined;
  let note: string | undefined;
  for (const [id, block] of blocks) {
    requireValid(literal(id) && block instanceof Y.Map && block.get("sys:id") === id);
    if (block.get("sys:flavour") === "affine:page") page ??= id;
    if (block.get("sys:flavour") === "affine:note") note ??= id;
    roots.push(id);
  }
  // Match the legacy depth-first traversal, including detached blocks.
  requireValid(page || note);
  const stack = roots.reverse();
  stack.push((page ?? note)!);
  while (stack.length) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const block = blocks.get(id);
    requireValid(block instanceof Y.Map);
    if (block.has("sys:children")) {
      for (const child of children(block.get("sys:children")).reverse()) stack.push(child);
    }
    if (missing && !missing.delete(id)) continue;
    const value = block.get("prop:text");
    const parts = value == null ? [] : deltas(value);
    const linkedDocIds = links(parts);
    rows.push({
      id,
      ...(fields.has("text") && { text: parts.map(p => p.insert).join("") || null }),
      ...(fields.has("linkedDocIds") && { linkedDocIds }),
      ...(fields.has("deltas") && { deltas: parts }),
    });
  }
  return { blocks: rows, blockCount: rows.length, missingBlockIds: [...(missing ?? [])], complete: !missing?.size };
}

function property(record: any, key: string) {
  return record instanceof Y.Map ? record.get(key) : record?.[key];
}

export function exactRows(blocks: Blocks, databaseId: string, lookup: ExactLookup) {
  const db = blocks.get(databaseId);
  requireValid(db instanceof Y.Map && db.get("sys:id") === databaseId && db.get("sys:flavour") === "affine:database");
  const columns = db.get("prop:columns");
  const cells = db.get("prop:cells");
  requireValid(columns instanceof Y.Array && cells instanceof Y.Map);
  const target = columns.toArray().filter(c => property(c, "id") === lookup.keyColumnId);
  requireValid(target.length === 1 && property(target[0], "type") === "rich-text");
  const ids = children(db.get("sys:children"));
  const membership = new Set(ids);
  requireValid(membership.size === ids.length);
  for (const id of cells.keys()) requireValid(membership.has(id));
  for (const [id, block] of blocks) {
    requireValid(block instanceof Y.Map);
    if (block.get("sys:parent") === databaseId) requireValid(membership.has(id));
    if (id !== databaseId && block.get("sys:flavour") === "affine:database") {
      for (const other of children(block.get("sys:children"))) requireValid(!membership.has(other));
    }
  }
  const keys = new Set(lookup.keys);
  const rows = [];
  for (const rowBlockId of ids) {
    const row = blocks.get(rowBlockId);
    requireValid(row instanceof Y.Map && row.get("sys:id") === rowBlockId &&
      row.get("sys:flavour") === "affine:paragraph" &&
      (!row.has("sys:parent") || row.get("sys:parent") === databaseId));
    const rowCells = cells.get(rowBlockId);
    requireValid(rowCells instanceof Y.Map);
    const cell = rowCells.get(lookup.keyColumnId);
    const column = property(cell, "columnId");
    requireValid(column === undefined || column === lookup.keyColumnId);
    const parts = deltas(property(cell, "value"));
    requireValid(parts.every(p => !p.attributes?.reference));
    const key = parts.map(p => p.insert).join("");
    requireValid(literal(key));
    if (!keys.has(key)) continue;
    const title = row.get("prop:text");
    const refs = new Set(title == null ? [] : links(deltas(title)));
    if (refs.size > 1) throw new ToolFailure("Matching row links to distinct documents.", "linked_doc_conflict");
    rows.push({ key, rowBlockId, linkedDocId: refs.values().next().value ?? null });
  }
  return { rows, populationCount: ids.length, matchCount: rows.length, complete: true };
}
