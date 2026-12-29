#!/usr/bin/env node
// Regression: disposing a snapshot Y.Doc must not run yjs's per-subdoc
// teardown. Y.Doc.destroy() destroys each subdoc, and every subdoc destroy
// opens a transaction on the parent doc that recomputes its state vector —
// O(subdocs x store clients). On a workspace root with thousands of page
// subdocs this blocked the event loop for 10s+ per tool call, starving
// Kubernetes liveness probes until the server was SIGKILLed.

import "./require-destructive-test-safety.mjs";

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

import * as Y from "yjs";

const { disposeSnapshotDoc } = await import("../dist/util/disposeDoc.js");

const SUBDOC_COUNT = 500;

function buildRootWithSubdocs() {
  const root = new Y.Doc();
  const map = root.getMap("meta");
  for (let i = 0; i < SUBDOC_COUNT; i += 1) {
    map.set(`page-${i}`, new Y.Doc());
  }
  return root;
}

function countTransactionsDuring(doc, run) {
  let transactions = 0;
  const onTransaction = () => { transactions += 1; };
  doc.on("beforeTransaction", onTransaction);
  run();
  return transactions;
}

// Baseline: plain destroy() opens one parent transaction per subdoc. If a yjs
// upgrade removes this behavior, the workaround can be retired.
const plainRoot = buildRootWithSubdocs();
const plainTransactions = countTransactionsDuring(plainRoot, () => plainRoot.destroy());
assert.ok(
  plainTransactions >= SUBDOC_COUNT,
  `expected destroy() to open >= ${SUBDOC_COUNT} parent transactions, saw ${plainTransactions}; ` +
  "yjs may have fixed subdoc teardown — re-evaluate disposeSnapshotDoc",
);

// disposeSnapshotDoc must skip that teardown entirely.
const root = buildRootWithSubdocs();
const disposeTransactions = countTransactionsDuring(root, () => disposeSnapshotDoc(root));
assert.equal(disposeTransactions, 0, "disposeSnapshotDoc must not open parent transactions");
assert.equal(root.isDestroyed, true, "doc must still be marked destroyed");

// Destroy still detaches event handlers.
let fired = false;
const handlerRoot = buildRootWithSubdocs();
handlerRoot.on("update", () => { fired = true; });
disposeSnapshotDoc(handlerRoot);
assert.equal(fired, false);

// This fix was lost once in an upstream sync. Fail when a Yjs document is destroyed directly.
const direct = readdirSync(new URL("../src/", import.meta.url), { recursive: true })
  .filter(name => name.endsWith(".ts") && !name.endsWith("disposeDoc.ts"))
  .flatMap(name => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8").split("\n")
    .filter(line => /\.destroy\(\)/.test(line) && !/\b(client|body|fileBody|mutation)\??\.destroy\(\)/.test(line))
    .map(line => `${name}: ${line.trim()}`));
assert.deepEqual(direct, [], "use disposeSnapshotDoc for Yjs documents");

console.log("doc dispose: ok");
