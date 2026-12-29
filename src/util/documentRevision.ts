import { createHash } from "node:crypto";
import * as Y from "yjs";
import { loadDoc, type WorkspaceSocket } from "../ws.js";
import { ToolFailure } from "./mcp.js";
import { disposeSnapshotDoc } from "./disposeDoc.js";

/** Include delete sets and registration: AFFiNE can retain deleted snapshots. */
export function documentRevision(doc: Y.Doc, registered = true): string {
  return createHash("sha256")
    .update(registered ? "registered\0" : "unregistered\0")
    .update(Y.encodeStateAsUpdate(doc)).digest("hex");
}

export function isDocumentRegistered(workspaceDoc: Y.Doc, docId: string): boolean {
  const pages = workspaceDoc.getMap("meta").get("pages");
  return pages instanceof Y.Array && pages.toArray().some(
    page => page instanceof Y.Map && page.get("id") === docId,
  );
}

export class StaleDocumentRevisionError extends Error {
  constructor(readonly details: { workspaceId: string; docId: string; expectedRevision: string; currentRevision: string | null }) {
    super("Document content changed. Read it again and reconcile your edit before retrying.");
  }
}

/** For explicitly opted-in mutation handlers: validate the exact snapshot that
 * will be edited while the workspace lock covers the entire tool call. Roots
 * are not cached or reused for post-write metadata; no cross-call socket reuse.
 * Direct AFFiNE writers outside this MCP process still cannot be atomically
 * excluded by a client-side revision check. */
export async function loadRevisionCheckedDocument(
  socket: WorkspaceSocket, workspaceId: string, docId: string, expectedRevision?: string,
): Promise<Y.Doc | null> {
  let registered = true;
  if (expectedRevision !== undefined) {
    const snapshot = await loadDoc(socket, workspaceId, workspaceId);
    if (!snapshot.missing) throw new ToolFailure("Workspace root unavailable; revision cannot be confirmed.", "workspace_root_unavailable", "Read the workspace and document again before editing.");
    const root = new Y.Doc();
    try {
      Y.applyUpdate(root, Buffer.from(snapshot.missing, "base64"));
      if (root.store.pendingStructs || root.store.pendingDs) throw new ToolFailure("Workspace registration snapshot incomplete; revision cannot be confirmed.", "workspace_doc_ack_invalid", "Read the workspace and document again before editing.");
      const pages = root.getMap("meta").get("pages");
      if (!(pages instanceof Y.Array)) throw new ToolFailure("Workspace registration snapshot unavailable; revision cannot be confirmed.", "workspace_root_unavailable", "Read the workspace and document again before editing.");
      const matches = pages.toArray().filter(page => page instanceof Y.Map && page.get("id") === docId);
      if (matches.length > 1) throw new ToolFailure("Workspace registration is ambiguous; revision cannot be confirmed.", "workspace_doc_ack_invalid", "Reconcile duplicate registrations before editing.");
      registered = matches.length === 1;
    } finally { disposeSnapshotDoc(root); }
  }
  const snapshot = await loadDoc(socket, workspaceId, docId);
  if (!snapshot.missing) {
    if (expectedRevision !== undefined) throw new StaleDocumentRevisionError({workspaceId, docId, expectedRevision, currentRevision:null});
    return null;
  }
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
    if (doc.store.pendingStructs || doc.store.pendingDs) throw new ToolFailure("Document snapshot incomplete; no mutation attempted.", "workspace_doc_ack_invalid", "Read the document again before editing.");
    if (expectedRevision !== undefined) {
      const currentRevision = documentRevision(doc, registered);
      if (currentRevision !== expectedRevision) throw new StaleDocumentRevisionError({workspaceId, docId, expectedRevision, currentRevision});
    }
    return doc;
  } catch(error) { disposeSnapshotDoc(doc); throw error; }
}
