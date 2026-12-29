import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";

import { createOperationRegistry, OPERATION_TOOLS } from "../dist/operations.js";
import { coordinateTool } from "../dist/toolCoordination.js";
import { text } from "../dist/util/mcp.js";
import { isWriteNotApplied, writeNotApplied } from "../dist/util/writeOutcome.js";
import { withToolErrors } from "../dist/util/mcp.js";

// Fictional fixtures only. No AFFiNE server, network or live data is used.
const scope = "fixture-endpoint-and-identity";
const tool = "append_markdown";
const secret = "fixture body that must not reach durable state";

if (!process.getuid) {
  console.log("skip: operation receipts require POSIX ownership checks");
  process.exit(0);
}

const root = await mkdtemp(path.join(tmpdir(), "affine-operation-receipts-"));
const directory = path.join(root, "operations");
const registry = (dir = directory, s = scope) => createOperationRegistry({ directory: dir, scope: s, fingerprintContext: [] });
// Mirror index.ts: operations wrap the coordinated handler, then errors are normalized.
const register = (operations, handler, name = tool) => {
  const wrapped = operations.wrap(name, { docId: z.string(), markdown: z.string() }, handler);
  return { schema: wrapped.inputSchema, call: withToolErrors(wrapped.handler, { toolName: name, authMode: "bearer", readOnly: false }) };
};

try {
  // Tool list stays inside this fork's existing write surface.
  for (const name of ["append_markdown", "append_block", "create_doc_from_markdown", "add_database_row"]) {
    assert.ok(OPERATION_TOOLS.has(name), name);
  }
  assert.ok(!OPERATION_TOOLS.has("read_doc"));
  assert.equal(registry().wrap("read_doc", {}, () => {}).inputSchema.operationId, undefined);

  // 1. Without operationId the handler runs exactly as before and nothing is stored.
  let applied = 0;
  const { schema, call } = register(registry(), async args => {
    assert.ok(!("operationId" in args), "operationId never reaches the handler");
    applied += 1;
    return text({ ok: true, docId: args.docId, blockIds: ["blockAAAAA1"], revision: "a".repeat(64) });
  });
  assert.ok(schema.operationId, "selected writes advertise the optional ID");
  await call({ docId: "docAAAAAA1", markdown: secret }, {});
  assert.equal(applied, 1);
  await assert.rejects(stat(directory), { code: "ENOENT" });

  // 2. Applied write, then an identical repeat (lost reply) never runs again.
  const args = { operationId: "11111111-1111-4111-8111-111111111111", docId: "docAAAAAA1", markdown: secret };
  const first = await call(args, {});
  assert.equal(applied, 2);
  assert.equal(first.structuredContent.operation.state, "applied");
  assert.deepEqual(first.structuredContent.operation.receipt, { docId: "docAAAAAA1", blockIds: ["blockAAAAA1"], revision: "a".repeat(64) });
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const [file] = await readdir(directory);
  assert.equal((await stat(path.join(directory, file))).mode & 0o777, 0o600);
  const raw = await readFile(path.join(directory, file), "utf8");
  for (const hidden of [secret, args.operationId, scope, "markdown"]) assert.ok(!raw.includes(hidden), hidden);

  const afterRestart = register(registry(), () => assert.fail("an applied operation must not run again")).call;
  const replay = await afterRestart(args, {});
  assert.equal(replay.isError, true);
  assert.equal(replay.structuredContent.code, "operation_already_applied");
  assert.equal(replay.structuredContent.retryable, false);
  assert.equal(applied, 2);

  // Same ID with different content is a conflict, not a second write.
  const conflict = await afterRestart({ ...args, markdown: "another body" }, {});
  assert.equal(conflict.structuredContent.code, "operation_id_conflict");

  // 3. Simulated proxy 502 in the middle of a write: the write lands, the reply is lost.
  let landed = 0;
  const midWrite = register(registry(), async () => {
    landed += 1; // AFFiNE accepted the update...
    throw new Error("HTTP 502 Bad Gateway"); // ...then the response path failed.
  }).call;
  const lost = { operationId: "22222222-2222-4222-8222-222222222222", docId: "docBBBBBB1", markdown: "fixture" };
  const outcome = await midWrite(lost, {});
  assert.equal(outcome.structuredContent.operation.state, "uncertain");
  assert.equal(outcome.structuredContent.retryable, false);
  assert.match(outcome.structuredContent.recoveryGuidance, /Inspect the target/);
  const blindRetry = await register(registry(), () => { landed += 1; return text({ ok: true }); }).call(lost, {});
  assert.equal(blindRetry.structuredContent.code, "operation_outcome_uncertain");
  assert.equal(landed, 1, "a repeat after an unknown outcome never writes twice");

  // 4. Pre-dispatch rejection is recorded as not_applied.
  const rejected = { operationId: "33333333-3333-4333-8333-333333333333", docId: "docCCCCCC1", markdown: "fixture" };
  const stale = await register(registry(), () => writeNotApplied("Document content changed.", { code: "STALE_DOCUMENT_REVISION" })).call(rejected, {});
  assert.equal(stale.structuredContent.operation.state, "not_applied");
  const again = await register(registry(), () => assert.fail("must not run")).call(rejected, {});
  assert.equal(again.structuredContent.code, "operation_not_applied");

  // 5. A backend error that only claims "not applied" is still uncertain.
  const claimed = { operationId: "44444444-4444-4444-8444-444444444444", docId: "docDDDDDD1", markdown: "fixture" };
  const forged = await register(registry(), () => text({ ok: false, error: "not applied", code: "WRITE_QUEUE_FULL" })).call(claimed, {});
  assert.equal(forged.structuredContent.operation.state, "uncertain");

  // 6. The write queue rejection from coordinateTool is trusted as not applied.
  const coordinated = coordinateTool("append_markdown", { docId: z.string(), markdown: z.string() }, async () => {
    throw Object.assign(new Error("unused"), {});
  }, { gql: {}, endpoint: "http://127.0.0.1:9", workspaceId: "wsAAAAAAA1" });
  const controller = new AbortController();
  controller.abort();
  const direct = await coordinated.handler({ docId: "docEEEEEE1", markdown: "x" }, { signal: controller.signal });
  assert.equal(direct.structuredContent.code, "WRITE_QUEUE_ABORTED");
  assert.ok(isWriteNotApplied(direct.structuredContent), "coordinator rejection is marked not applied");
  const queued = registry().wrap("append_markdown", coordinated.inputSchema, coordinated.handler);
  const cancelled = await queued.handler({ operationId: "55555555-5555-4555-8555-555555555555", docId: "docEEEEEE1", markdown: "x" }, { signal: controller.signal });
  assert.equal(cancelled.structuredContent.operation.state, "not_applied");

  // 7. Receipts are scoped: another identity sees unknown.
  assert.equal((await registry(directory, "another-identity").status(args.operationId)).state, "unknown");
  assert.equal((await registry().status(args.operationId)).state, "applied");

  // 8. No configured directory: a write with operationId is refused before it runs.
  const disabled = register(createOperationRegistry({ directory: "", scope, fingerprintContext: [] }), () => assert.fail("must not run")).call;
  const refused = await disabled({ operationId: "66666666-6666-4666-8666-666666666666", docId: "docFFFFFF1", markdown: "x" }, {});
  assert.equal(refused.structuredContent.code, "operation_store_disabled");
  // ...and a write without operationId still works unchanged.
  let plain = 0;
  await register(createOperationRegistry({ directory: "", scope, fingerprintContext: [] }), () => { plain += 1; return text({ ok: true }); }).call({ docId: "docFFFFFF1", markdown: "x" }, {});
  assert.equal(plain, 1);

  console.log("operation receipts: all checks passed");
} finally {
  await rm(root, { recursive: true, force: true });
}
