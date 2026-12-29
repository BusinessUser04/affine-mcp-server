import { io, Socket } from "socket.io-client";
import { setTimeout as delay } from "node:timers/promises";
import * as Y from "yjs";
import { ToolFailure } from "./util/mcp.js";
import { disposeSnapshotDoc } from "./util/disposeDoc.js";

export type WorkspaceSocket = Socket<any, any>;
const DEFAULT_WS_CLIENT_VERSION = process.env.AFFINE_WS_CLIENT_VERSION || process.env.AFFINE_CLIENT_VERSION || '0.26.0';
const WS_CONNECT_TIMEOUT_MS = Number(process.env.AFFINE_WS_CONNECT_TIMEOUT_MS || 10000);
const WS_ACK_TIMEOUT_MS = Number(process.env.AFFINE_WS_ACK_TIMEOUT_MS || 10000);
const WORKSPACE_METADATA_RETRY_DELAYS_MS = [500, 1000, 2000];

function ackErrorMessage(ack: any, fallback: string): string | null {
  const message = ack?.error?.message;
  if (typeof message === "string" && message.trim()) return message;
  return ack?.error ? fallback : null;
}

function deleteAcknowledged(ack: any): boolean {
  return ack === true
    || ack?.deleted === true
    || ack?.success === true
    || ack?.data === true
    || ack?.data?.deleted === true
    || ack?.data?.success === true;
}

function deleteRejected(ack: any): boolean {
  return ack === false
    || ack?.deleted === false
    || ack?.success === false
    || ack?.data === false
    || ack?.data?.deleted === false
    || ack?.data?.success === false;
}

class WorkspaceUpdateRejected extends Error {}

class WorkspaceAckFailure extends Error {
  constructor(
    readonly event: string,
    readonly sent: boolean,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceAckFailure";
  }
}

function emitWithAck<T>(
  socket: WorkspaceSocket,
  event: string,
  payload: Record<string, any>,
  onAck: (ack: any) => T,
  timeoutMs: number = WS_ACK_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let sent = false;
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off?.("disconnect", onDisconnect);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onDisconnect = () => {
      fail(new WorkspaceAckFailure(event, sent, `${event} failed: socket disconnected before acknowledgement`));
    };
    const timeout = setTimeout(() => {
      fail(new WorkspaceAckFailure(event, sent, `${event} timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.on?.("disconnect", onDisconnect);
    // A per-call socket must never queue a packet for a lost join session.
    if (socket.connected === false) {
      onDisconnect();
      return;
    }
    try {
      sent = true;
      socket.emit(event, payload, (ack: any) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          resolve(onAck(ack));
        } catch (err) {
          if (err instanceof Error && ack?.error && !(err instanceof WorkspaceAckFailure) && !(err instanceof ToolFailure)) {
            if (typeof ack.error.name === "string" && ack.error.name.trim()) err.name = ack.error.name;
            if (ack.error.code !== undefined) Object.assign(err, { code: ack.error.code });
            if (ack.error.status !== undefined) Object.assign(err, { status: ack.error.status });
            if (ack.error.type !== undefined) Object.assign(err, { type: ack.error.type });
          }
          reject(err);
        }
      });
    } catch {
      // The transport may have emitted before throwing; do not infer non-delivery.
      fail(new WorkspaceAckFailure(event, sent, `${event} failed while emitting before acknowledgement`));
    }
  });
}

export function wsUrlFromGraphQLEndpoint(endpoint: string): string {
  const url = new URL(endpoint);
  if (url.protocol === 'https:') {
    url.protocol = 'wss:';
  } else if (url.protocol === 'http:') {
    url.protocol = 'ws:';
  } else {
    throw new Error(`Unsupported GraphQL endpoint scheme for workspace socket: ${url.protocol}`);
  }
  // Socket.IO uses a fixed /socket.io/ transport path. Keeping the GraphQL
  // pathname here would turn a custom GraphQL route into a Socket.IO namespace.
  return url.origin;
}

export async function connectWorkspaceSocket(wsUrl: string, cookie?: string, bearer?: string): Promise<WorkspaceSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const extraHeaders: Record<string, string> = {};
    if (cookie) extraHeaders['Cookie'] = cookie;
    if (bearer) extraHeaders['Authorization'] = `Bearer ${bearer}`;
    const socket = io(wsUrl, {
      transports: ['websocket'],
      path: '/socket.io/',
      extraHeaders: Object.keys(extraHeaders).length ? extraHeaders : undefined,
      autoConnect: true,
      // Every tool call opens, joins and finally disconnects its own socket, so
      // connections must never be shared or silently replaced.
      // - forceNew keeps each call on its own Manager instead of the client's
      //   per-URL cache.
      // - reconnection must stay off: the server tracks space:join per
      //   connection, so a transparently reconnected socket has lost its join
      //   state and every later emit fails with "You should join in Space ...".
      //   Failing the call fast beats emitting on a joinless connection.
      forceNew: true,
      reconnection: false
    });
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.disconnect();
      reject(new Error(`socket connect timeout after ${WS_CONNECT_TIMEOUT_MS}ms`));
    }, WS_CONNECT_TIMEOUT_MS);
    const onError = (err: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.disconnect();
      reject(err);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off('connect', onConnect);
      socket.off('connect_error', onError);
    };
    socket.on('connect', onConnect);
    socket.on('connect_error', onError);
  });
}

export async function joinWorkspace(socket: WorkspaceSocket, workspaceId: string, clientVersion: string = DEFAULT_WS_CLIENT_VERSION) {
  return emitWithAck<void>(
    socket,
    'space:join',
    { spaceType: 'workspace', spaceId: workspaceId, clientVersion },
    (ack) => {
      const message = ackErrorMessage(ack, "join failed");
      if (message) throw new Error(message);
      if (ack?.data?.success !== true || typeof ack.data.clientId !== "string" || !ack.data.clientId) {
        throw new WorkspaceAckFailure("space:join", true, "space:join did not return an explicit success acknowledgement");
      }
    },
  );
}

type LoadDocResult = { missing?: string; state?: string; timestamp?: number; notFound?: true };

function isCanonicalBase64(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
    && Buffer.from(value, "base64").toString("base64") === value;
}

function invalidLoadAck(): ToolFailure {
  return new ToolFailure(
    "space:load-doc returned neither a valid document snapshot nor an explicit DOC_NOT_FOUND acknowledgement.",
    "workspace_doc_ack_invalid",
    "Read the same document again after checking AFFiNE connectivity. This is an unconfirmed read, not proof that the document is absent.",
  );
}

export async function loadDoc(socket: WorkspaceSocket, workspaceId: string, docId: string): Promise<LoadDocResult> {
  return emitWithAck<LoadDocResult>(
    socket,
    'space:load-doc',
    { spaceType: 'workspace', spaceId: workspaceId, docId },
    (ack) => {
      if (ack?.error) {
        if (ack.error.name === 'DOC_NOT_FOUND') {
          if (ack.data !== undefined) throw invalidLoadAck();
          return { notFound: true };
        }
        throw new Error(ackErrorMessage(ack, "load-doc failed") || "load-doc failed");
      }
      const data = ack?.data;
      if (!data || !isCanonicalBase64(data.missing)
        || (data.state !== undefined && !isCanonicalBase64(data.state))
        || (data.timestamp !== undefined && (typeof data.timestamp !== "number" || !Number.isFinite(data.timestamp) || data.timestamp < 0))) {
        throw invalidLoadAck();
      }
      return data;
    },
  );
}

function findWorkspacePage(doc: Y.Doc, docId: string): Y.Map<any> | undefined {
  const pages = doc.getMap("meta").get("pages");
  if (!(pages instanceof Y.Array)) return undefined;

  let match: Y.Map<any> | undefined;
  for (const page of pages) {
    if (page instanceof Y.Map && page.get("id") === docId) {
      if (match) throw new Error("Document registration is ambiguous: duplicate workspace page IDs.");
      match = page;
    }
  }
  return match;
}

function updateHasChanges(updateBase64: string): boolean {
  try {
    const update = Y.decodeUpdate(Buffer.from(updateBase64, "base64"));
    return update.structs.length > 0 || update.ds.clients.size > 0;
  } catch {
    return true;
  }
}

function isAmbiguousPushError(error: unknown): boolean {
  if (error instanceof WorkspaceAckFailure) return true;
  if (!(error instanceof Error)) return true;
  // The gateway may persist before returning any error ACK. Only explicitly
  // refused writes are authoritative; internal or storage failures, and
  // unfamiliar/untyped errors, cannot prove that data did not persist.
  if (error instanceof WorkspaceUpdateRejected) return false;
  const name = error.name;
  const { code, status, type } = error as Error & { code?: unknown; status?: unknown; type?: unknown };
  const denialType = /^(SPACE_ACCESS_DENIED|DOC_ACTION_DENIED|ACCESS_DENIED)$/.test(name) ? "NO_PERMISSION"
    : /^(NOT_IN_SPACE|DOC_UPDATE_BLOCKED)$/.test(name) ? "ACTION_FORBIDDEN" : undefined;
  if (denialType !== undefined
      && (code === undefined || code === "Forbidden")
      && (status === undefined || status === 403)
      && (type === undefined || type === denialType)) return false;
  return true;
}

async function verifyAppliedUpdate(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  updateBase64: string,
): Promise<number | undefined> {
  // One fresh readback on the still-joined socket only. Never replay the update
  // to AFFiNE; the following merge occurs on a local disposable document.
  if (socket.connected === false) return undefined;
  const doc = new Y.Doc();
  try {
    const snapshot = await loadDoc(socket, workspaceId, docId);
    if (!snapshot.missing || typeof snapshot.timestamp !== "number"
      || !Number.isFinite(snapshot.timestamp) || snapshot.timestamp <= 0) return undefined;
    Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
    if (doc.store.pendingStructs || doc.store.pendingDs) return undefined;
    const before = Buffer.from(Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(doc, Buffer.from(updateBase64, "base64"));
    if (doc.store.pendingStructs || doc.store.pendingDs) return undefined;
    // Compare full state, not a state vector (deletion-only updates are invisible
    // to state vectors). A changed local merge proves readback is incomplete.
    return before.equals(Buffer.from(Y.encodeStateAsUpdate(doc))) ? snapshot.timestamp : undefined;
  } catch {
    return undefined;
  } finally {
    disposeSnapshotDoc(doc);
  }
}

async function pushDocUpdateRaw(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  updateBase64: string,
  confirmAmbiguous = true,
): Promise<number> {
  try {
    return await emitWithAck<number>(
      socket,
      'space:push-doc-update',
      { spaceType: 'workspace', spaceId: workspaceId, docId, update: updateBase64 },
      (ack) => {
        const message = ackErrorMessage(ack, "push-doc-update failed");
        if (message) {
          if (ack.data !== undefined) throw new WorkspaceAckFailure("space:push-doc-update", true, "space:push-doc-update acknowledgement contained conflicting error and data");
          throw new Error(message);
        }
        if (ack?.data?.accepted === false) throw new WorkspaceUpdateRejected("AFFiNE did not accept the document update.");
        const timestamp = ack?.data?.timestamp;
        if (ack?.data?.accepted !== true || typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) {
          throw new WorkspaceAckFailure("space:push-doc-update", true, "space:push-doc-update acknowledgement did not explicitly accept the update with a server timestamp");
        }
        return timestamp;
      },
    );
  } catch (error) {
    if (!isAmbiguousPushError(error)) throw error;
    if (error instanceof WorkspaceAckFailure && !error.sent) {
      throw new ToolFailure(
        `Document ${docId} update was not sent because its socket was disconnected.`,
        "workspace_write_not_sent",
        "Read the current document and recheck the intended edit before taking further action.",
      );
    }
    if (confirmAmbiguous) {
      const confirmed = await verifyAppliedUpdate(socket, workspaceId, docId, updateBase64);
      if (confirmed !== undefined) return confirmed;
    }
    throw new ToolFailure(
      `Document ${docId} write outcome unknown: the server acknowledgement or exact readback was not confirmed.`,
      "workspace_write_outcome_unknown",
      `Do not retry the write. Read document ${docId} in workspace ${workspaceId} and reconcile the intended change first.`,
    );
  }
}

async function workspacePageHasUpdatedDate(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  updatedDate: number,
): Promise<boolean> {
  const snapshot = await loadDoc(socket, workspaceId, workspaceId);
  if (typeof snapshot.missing !== "string") return false;

  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
    if (doc.store.pendingStructs || doc.store.pendingDs) return false;
    const page = findWorkspacePage(doc, docId);
    const currentDate = page?.get("updatedDate");
    return typeof currentDate === "number" && currentDate >= updatedDate;
  } finally {
    disposeSnapshotDoc(doc);
  }
}

/** Keep permanent acknowledgement identities authoritative over message fallbacks. */
class WorkspaceMetadataPushFailure extends Error {}

function isTransientWorkspaceMetadataError(error: unknown): boolean {
  if (error instanceof WorkspaceMetadataPushFailure) return false;
  if (error instanceof WorkspaceAckFailure) {
    return error.event === "space:load-doc" && /^space:load-doc timeout after \d+ms$/.test(error.message);
  }
  if (!(error instanceof Error)) return false;
  let transientIdentity = false;
  for (const identity of [error.name, (error as { code?: unknown }).code]) {
    if (identity === undefined) continue;
    if (typeof identity !== "string") return false;
    if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)$/i.test(identity)) {
      transientIdentity = true;
    } else if (!/^(Error|INTERNAL_SERVER_ERROR|Internal Server Error)$/i.test(identity)) {
      return false;
    }
  }
  return transientIdentity
    || /^space:load-doc timeout after \d+ms$/.test(error.message);
}

async function updateWorkspacePageUpdatedDate(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  updatedDate: number,
): Promise<void> {
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const snapshot = await loadDoc(socket, workspaceId, workspaceId);
        if (typeof snapshot.missing !== "string") {
          throw new Error("Workspace root document was unavailable.");
        }

        const doc = new Y.Doc();
        try {
          Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
          if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("Workspace root snapshot contains unresolved Yjs dependencies.");
          const page = findWorkspacePage(doc, docId);
          if (!page) throw new Error("Document is not registered in workspace page metadata.");

          const currentDate = page.get("updatedDate");
          if (typeof currentDate === "number" && currentDate >= updatedDate) return;

          const previousState = Y.encodeStateVector(doc);
          page.set("updatedDate", updatedDate);
          const update = Buffer.from(Y.encodeStateAsUpdate(doc, previousState)).toString("base64");
          try {
            await pushDocUpdateRaw(socket, workspaceId, workspaceId, update, false);
            return;
          } catch (error) {
            try {
              if (await workspacePageHasUpdatedDate(socket, workspaceId, docId, updatedDate)) return;
            } catch {
              // Preserve the write error when readback cannot confirm it.
            }
            // This is a metadata push outcome, not a read failure; no retry.
            throw new WorkspaceMetadataPushFailure(error instanceof Error ? error.message : "Workspace metadata update was not confirmed.");
          }
        } finally {
          disposeSnapshotDoc(doc);
        }
      } catch (error) {
        const retryDelay = WORKSPACE_METADATA_RETRY_DELAYS_MS[attempt];
        if (retryDelay === undefined || !isTransientWorkspaceMetadataError(error)) {
          throw error;
        }
        // Retry only metadata, reloading the root after the server has had time to recover.
        await delay(retryDelay);
      }
    }
  } catch (error) {
    const cause = error instanceof Error ? ` ${error.message}` : "";
    throw new ToolFailure(
      `Document ${docId} was saved, but its workspace updatedDate could not be confirmed.${cause}`,
      "workspace_page_updated_date_failed",
      `Read document ${docId} in workspace ${workspaceId} before taking further action. Do not retry the page mutation; repair its workspace updatedDate separately.`,
    );
  }
}

/** Push an update to any workspace document without side effects on other documents. */
export async function pushDocUpdate(socket: WorkspaceSocket, workspaceId: string, docId: string, updateBase64: string): Promise<number> {
  return pushDocUpdateRaw(socket, workspaceId, docId, updateBase64);
}

/** Push page content and mirror its acknowledgement timestamp to root page metadata. */
export async function pushPageDocUpdate(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  updateBase64: string,
): Promise<number> {
  const timestamp = await pushDocUpdateRaw(socket, workspaceId, docId, updateBase64);
  if (docId !== workspaceId && updateHasChanges(updateBase64)) {
    await updateWorkspacePageUpdatedDate(socket, workspaceId, docId, timestamp);
  }
  return timestamp;
}

export type DeleteDocResult = {
  acknowledged: boolean;
  verifiedAbsent: boolean;
};

export type DeleteDocOptions = {
  timeoutMs?: number;
  verificationIntervalMs?: number;
};

/**
 * Request document deletion and verify content absence separately.
 *
 * AFFiNE versions may return no successful acknowledgement, `{ deleted: true }`,
 * or `{ data: { success: true } }`. Some versions acknowledge deletion while
 * retaining readable content. Only a follow-up DOC_NOT_FOUND proves absence.
 */
export function deleteDoc(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  options: DeleteDocOptions = {},
): Promise<DeleteDocResult> {
  const timeoutMs = options.timeoutMs ?? WS_ACK_TIMEOUT_MS;
  const verificationIntervalMs = options.verificationIntervalMs ?? Math.min(250, timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new Error(`space:delete-doc timeout must be positive. Received: ${timeoutMs}`));
  }
  if (!Number.isFinite(verificationIntervalMs) || verificationIntervalMs <= 0) {
    return Promise.reject(
      new Error(`space:delete-doc verification interval must be positive. Received: ${verificationIntervalMs}`),
    );
  }

  const payload = { spaceType: 'workspace', spaceId: workspaceId, docId };

  return new Promise<DeleteDocResult>((resolve, reject) => {
    let settled = false;
    let acknowledged = false;
    let verificationTimer: NodeJS.Timeout | undefined;
    const deadline = Date.now() + timeoutMs;

    const cleanup = () => {
      clearTimeout(operationTimer);
      if (verificationTimer) clearTimeout(verificationTimer);
      socket.off('disconnect', onDisconnect);
    };
    const resolveOnce = (result: DeleteDocResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onDisconnect = () => {
      if (acknowledged) {
        resolveOnce({ acknowledged: true, verifiedAbsent: false });
        return;
      }
      rejectOnce(new Error('space:delete-doc failed because the socket disconnected before completion.'));
    };
    const operationTimer = setTimeout(() => {
      if (acknowledged) {
        resolveOnce({ acknowledged: true, verifiedAbsent: false });
        return;
      }
      rejectOnce(
        new Error(
          `space:delete-doc was not acknowledged and deletion could not be verified within ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);

    const verifyDeletion = async () => {
      if (settled) return;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return;
      const acknowledgedBeforeRead = acknowledged;

      try {
        const absent = await emitWithAck<boolean>(
          socket,
          'space:load-doc',
          payload,
          (ack) => {
            if (ack?.error) {
              if (ack.error.name === 'DOC_NOT_FOUND') return true;
              throw new Error(ackErrorMessage(ack, 'load-doc verification failed') || 'load-doc verification failed');
            }
            return false;
          },
          Math.max(1, Math.min(remainingMs, verificationIntervalMs)),
        );
        if (absent) {
          resolveOnce({ acknowledged, verifiedAbsent: true });
          return;
        }
        if (acknowledgedBeforeRead) {
          resolveOnce({ acknowledged: true, verifiedAbsent: false });
          return;
        }
      } catch (error) {
        if (settled) return;
        const message = error instanceof Error ? error.message : String(error);
        if (!message.startsWith('space:load-doc timeout after ')) {
          if (acknowledged) {
            resolveOnce({ acknowledged: true, verifiedAbsent: false });
            return;
          }
          rejectOnce(error instanceof Error ? error : new Error(message));
          return;
        }
      }

      if (!settled) {
        verificationTimer = setTimeout(verifyDeletion, Math.min(verificationIntervalMs, Math.max(1, deadline - Date.now())));
      }
    };

    socket.once('disconnect', onDisconnect);
    socket.emit('space:delete-doc', payload, (ack: any) => {
      if (settled) return;
      const message = ackErrorMessage(ack, 'delete-doc failed');
      if (message) {
        rejectOnce(new Error(message));
        return;
      }
      if (deleteAcknowledged(ack)) {
        acknowledged = true;
        return;
      }
      if (deleteRejected(ack)) {
        rejectOnce(new Error('AFFiNE did not confirm document deletion.'));
      }
    });
    verificationTimer = setTimeout(verifyDeletion, 0);
  });
}
