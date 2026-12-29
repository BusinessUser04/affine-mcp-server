#!/usr/bin/env node
import "./require-destructive-test-safety.mjs";
// Fork compatibility on upstream 3.22.1, offline against an in-process fake AFFiNE:
// 1. AFFINE_PUBLIC_URL changes only human-facing links, never the API/WebSocket endpoint.
// 2. list_workspace_tree omits trashed docs by default; includeTrash restores them.
//    get_orphan_docs and list_children keep upstream behavior.
import assert from "node:assert/strict";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import { z } from "zod/v3";
import { registerDocTools } from "../dist/tools/docs.js";
import { validateAffinePublicUrl } from "../dist/affineLinks.js";
import { GraphQLClient } from "../dist/graphqlClient.js";

// ── validation ────────────────────────────────────────────────────────────────
assert.equal(validateAffinePublicUrl(" https://kb.example.test/ "), "https://kb.example.test");
assert.equal(validateAffinePublicUrl("https://kb.example.test/affine//"), "https://kb.example.test/affine");
assert.equal(validateAffinePublicUrl("http://localhost:3010"), "http://localhost:3010");
for (const bad of ["not a url", "ftp://kb.example.test", "https://user:pw@kb.example.test",
  "https://kb.example.test/?a=1", "https://kb.example.test/#x", "http://kb.example.test"]) {
  assert.throws(() => validateAffinePublicUrl(bad), /AFFINE_PUBLIC_URL/, bad);
}

// Malformed credentials must not be echoed when URL parsing itself fails.
const malformedSecret = "fictional-secret-not-for-logs";
assert.throws(() => validateAffinePublicUrl(`https://fixture-user:${malformedSecret}@[broken`),
  error => error.message === "AFFINE_PUBLIC_URL is not a valid URL." && !error.message.includes(malformedSecret));

// ── client: link origin is separate, transport origin unchanged ──────────────
const internal = "http://affine.internal.invalid:3010";
const client = new GraphQLClient({ endpoint: `${internal}/graphql`, baseUrl: internal, linkBaseUrl: "https://kb.example.test/" });
assert.equal(client.linkBaseUrl, "https://kb.example.test");
assert.equal(client.baseUrl, internal, "API base must not follow AFFINE_PUBLIC_URL");
assert.equal(client.endpoint, `${internal}/graphql`);
assert.equal(new GraphQLClient({ endpoint: `${internal}/graphql`, baseUrl: internal }).linkBaseUrl, internal,
  "without AFFINE_PUBLIC_URL links are unchanged");

// ── fake AFFiNE for the tree ──────────────────────────────────────────────────
const workspaceId = "compat-workspace";
function root(pages) {
  const doc = new Y.Doc();
  const list = new Y.Array();
  for (const page of pages) {
    const entry = new Y.Map();
    entry.set("id", page.id);
    entry.set("title", page.title);
    entry.set("createDate", 1);
    entry.set("updatedDate", 1);
    if (page.trash) entry.set("trash", true);
    list.push([entry]);
  }
  doc.getMap("meta").set("pages", list);
  return doc;
}
function docWithLinks(linkedIds) {
  const doc = new Y.Doc();
  const blocks = doc.getMap("blocks");
  const page = new Y.Map();
  page.set("sys:flavour", "affine:page");
  page.set("sys:id", "page-block");
  page.set("sys:children", Y.Array.from(linkedIds.map((_, i) => `link-${i}`)));
  blocks.set("page-block", page);
  linkedIds.forEach((pageId, i) => {
    const link = new Y.Map();
    link.set("sys:flavour", "affine:embed-linked-doc");
    link.set("sys:id", `link-${i}`);
    link.set("prop:pageId", pageId);
    link.set("sys:children", new Y.Array());
    blocks.set(`link-${i}`, link);
  });
  return doc;
}
// P links to live L and trashed T; T links to live U (U's only parent is trashed).
const docs = new Map([
  [workspaceId, root([
    { id: "P", title: "Parent" },
    { id: "L", title: "Live child" },
    { id: "T", title: "Trashed child", trash: true },
    { id: "U", title: "Child of trashed" },
  ])],
  ["P", docWithLinks(["L", "T"])],
  ["L", docWithLinks([])],
  ["T", docWithLinks(["U"])],
  ["U", docWithLinks([])],
]);
const loaded = [];
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("connection", socket => {
  socket.send(`0${JSON.stringify({ sid: "compat-engine", upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1000000 })}`);
  socket.on("message", message => {
    const packet = String(message);
    if (packet === "2") { socket.send("3"); return; }
    if (packet.startsWith("40")) { socket.send('40{"sid":"compat-socket"}'); return; }
    if (!packet.startsWith("42")) return;
    const index = packet.indexOf("[");
    const ackId = packet.slice(2, index);
    const [event, payload = {}] = JSON.parse(packet.slice(index));
    let ack;
    if (event === "space:join") ack = undefined;
    else if (event === "space:load-doc") {
      loaded.push(payload.docId);
      const doc = docs.get(payload.docId);
      ack = { data: doc ? { missing: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64") } : {} };
    } else throw new Error(`Unexpected event ${event}`);
    socket.send(`43${ackId}${JSON.stringify(ack === undefined ? [] : [ack])}`);
  });
});
await new Promise((resolve, reject) => { wss.once("listening", resolve); wss.once("error", reject); });
const endpoint = `http://127.0.0.1:${wss.address().port}/graphql`;
const tools = new Map();
registerDocTools({ registerTool(name, definition, handler) { tools.set(name, { definition, handler }); } }, {
  baseUrl: new URL(endpoint).origin,
  linkBaseUrl: "https://kb.example.test",
  async getConnectionAuth() { return { endpoint, cookie: "", bearer: "fixture", headers: {} }; },
}, { workspaceId });
async function call(name, args = {}) {
  const { definition, handler } = tools.get(name);
  const result = await handler(z.object(definition.inputSchema).parse({ workspaceId, ...args }));
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}
const ids = nodes => nodes.flatMap(node => [node.docId, ...ids(node.children)]);
function find(nodes, id) {
  for (const node of nodes) {
    if (node.docId === id) return node;
    const child = find(node.children, id);
    if (child) return child;
  }
}
try {
  assert.ok(tools.get("list_workspace_tree").definition.inputSchema.includeTrash, "includeTrash is advertised");

  loaded.length = 0;
  const tree = await call("list_workspace_tree", { depth: 5 });
  assert.equal(tree.trashedExcluded, 1);
  assert.equal(tree.totalDocs, 3);
  assert.ok(!ids(tree.tree).includes("T"), "trashed doc omitted by default");
  assert.ok(!loaded.includes("T"), "trashed doc snapshot is not loaded");
  assert.deepEqual(tree.tree.map(node => node.docId).sort(), ["P", "U"], "doc whose only parent is trashed becomes a root");
  assert.deepEqual(find(tree.tree, "P").children.map(node => node.docId), ["L"]);
  assert.equal(find(tree.tree, "L").url, `https://kb.example.test/workspace/${workspaceId}/L`, "links use AFFINE_PUBLIC_URL");
  assert.ok(!JSON.stringify(tree).includes("127.0.0.1"), "no transport host in human-facing output");

  const withTrash = await call("list_workspace_tree", { depth: 5, includeTrash: true });
  assert.equal(withTrash.trashedExcluded, 0);
  assert.equal(withTrash.totalDocs, 4);
  assert.equal(find(withTrash.tree, "T")?.inTrash, true, "includeTrash restores the trashed doc with its flag");
  assert.deepEqual(find(withTrash.tree, "T").children.map(node => node.docId), ["U"]);

  // Upstream behavior unchanged for the other hierarchy tools.
  const orphans = await call("get_orphan_docs");
  assert.deepEqual(orphans.orphans.map(o => o.docId), ["P"], "orphans still see the trashed parent link");
  assert.ok(orphans.orphans.every(o => o.url.startsWith("https://kb.example.test/")));
  const children = await call("list_children", { docId: "P" });
  assert.deepEqual(children.children.map(c => [c.docId, c.inTrash]), [["L", false], ["T", true]]);

  console.log("fork compatibility: public links and tree trash omission ok");
} finally {
  await new Promise(resolve => wss.close(resolve));
}
