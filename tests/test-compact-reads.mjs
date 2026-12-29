// Offline only. Substitute the snapshot boundary before importing either build.
import './require-destructive-test-safety.mjs';
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { z } from "zod";
import * as Y from "yjs";
import { withToolErrors } from "../dist/util/mcp.js";
import { toolOutputSchemaFor } from "../dist/toolOutputSchemas.js";
import { createToolFilter, toolAnnotationsFor } from "../dist/toolSurface.js";

const loader = `
export async function load(url, context, next) {
  if (!url.endsWith("/dist/ws.js")) return next(url, context);
  return {format:"module",shortCircuit:true,source:
    'export * from '+JSON.stringify(url+"?original")+';'+
    'export const connectWorkspaceSocket = async () => ({ disconnect() {} }), joinWorkspace = async () => {}, loadDoc = (...args) => globalThis.fixtureLoad(...args);'+
    'export const pushDocUpdate = fail, pushPageDocUpdate = fail, deleteDoc = fail; function fail(){ throw Error("unexpected mutation") }'};
}`;
register("data:text/javascript," + encodeURIComponent(loader));
const { documentRevision } = await import("../dist/util/documentRevision.js");
const base = process.env.COMPACT_BASE_DIST;
async function handlers(dir) {
  const { registerDocTools } = await import(new URL("tools/docs.js", dir));
  const tools = {};
  registerDocTools({ registerTool(name, config, handler) {
    if (!["read_doc", "read_database_cells"].includes(name)) return;
    const input = z.object(config.inputSchema);
    const call = withToolErrors(handler, { toolName:name, readOnly:true, authMode:"bearer" });
    tools[name] = args => call(input.parse({docId:"d", ...args}));
  }}, {getConnectionAuth: async () => ({endpoint:"https://offline.invalid/graphql"})}, { workspaceId:"w" });
  return tools;
}
const candidate = await handlers(new URL("../dist/", import.meta.url));
const baseline = base ? await handlers(pathToFileURL(resolve(base) + "/")) : candidate;
const db = "read_database_cells", read = "read_doc";
const keys = ["A","dup","é","e\u0301","東京","🧭","a","no-hit","missing","last"];
const lookup = {databaseBlockId:"db",exactLookup:{keyColumnId:"k",keys}};
const modes = {full:{databaseBlockId:"db"}, column:{databaseBlockId:"db",columns:["k"]}, compact:lookup};
const map = values => new Y.Map(Object.entries(values));
const array = values => Y.Array.from(values);
function linked(ids) {
  const t = new Y.Text();
  t.applyDelta(ids.map(pageId => ({insert:" ",attributes:{reference:{type:"LinkedPage",pageId}}})));
  return t;
}
function fixture(n=12, large=false) {
  const root = new Y.Doc(), doc = new Y.Doc();
  root.clientID = 11; doc.clientID = 22;
  root.getMap("meta").set("pages", array([map({id:"d"})]));
  const blocks = doc.getMap("blocks"), cells = new Y.Map(), expected = [];
  const rows = Array.from({length:n},(_,i)=> "r"+i);
  const block = (id,flavour,kids,props={}) => blocks.set(id,map({"sys:id":id,"sys:flavour":"affine:"+flavour,"sys:children":array(kids),...props}));
  block("p","page",["db"],{"prop:title":new Y.Text("Fixture")});
  block("db","database",rows,{"prop:cells":cells,"prop:columns":array([
    {id:"k",type:"rich-text",name:"Canonical key"},{id:"other",type:"rich-text",name:"Other"}])});
  doc.transact(()=>{
    rows.forEach((id,i)=>{
      const key = i === n-1 ? "last" : ["dup","A","é","e\u0301","東京","dup","🧭","a"][i] ?? "item-"+i;
      const link = i === 1 ? null : "page-"+i;
      block(id,"paragraph",[],{"sys:parent":"db","prop:text":link ? linked([link]) : new Y.Text("missing")});
      cells.set(id,map({k:map({columnId:"k",value:new Y.Text(key)}),
        other:map({columnId:"other",value:new Y.Text("unrelated-"+i+"x".repeat(large?1024:4))})}));
      if (keys.includes(key)) expected.push({key,rowBlockId:id,linkedDocId:link});
    });
  });
  return {doc,root,cells,blocks,expected};
}
const encode = bytes => Buffer.from(bytes).toString("base64");
const snapshot = doc => ({missing:encode(Y.encodeStateAsUpdate(doc)),state:encode(Y.encodeStateVector(doc))});
let calls;
function serve(f, override) {
  const data = {w:snapshot(f.root),d:snapshot(f.doc)};
  calls = 0;
  globalThis.fixtureLoad = async (_,workspace,id) => {
    assert.equal(workspace,"w");
    assert.ok(Object.hasOwn(data,id));
    calls++;
    return override?.(id,calls,data[id]) ?? data[id];
  };
}
async function check(name,args,code) {
  const result = await candidate[name](args);
  const body = result.structuredContent;
  toolOutputSchemaFor(name).parse(body);
  if (code) {
    assert.equal(result.isError,true,JSON.stringify(body).slice(0,150));
    if (code !== true) assert.equal(body.code,code);
    for (const field of ["rows","complete","matchCount","blocks","missingBlockIds"]) assert.ok(!(field in body));
  } else {
    assert.ok(!result.isError,JSON.stringify(body).slice(0,150));
    assert.deepEqual(JSON.parse(result.content[0].text),body);
  }
  return body;
}
async function sdkContract() {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { registerDocTools } = await import("../dist/tools/docs.js");
  const server = new McpServer({name:"fixture",version:"1"});
  const client = new Client({name:"fixture-client",version:"1"});
  const [a,b] = InMemoryTransport.createLinkedPair();
  const registerTool = server.registerTool.bind(server);
  server.registerTool = (name, config, handler) => {
    if (name !== db && name !== read) return;
    return registerTool(name, {...config,outputSchema:toolOutputSchemaFor(name)},
      withToolErrors(handler,{toolName:name,readOnly:true,authMode:"bearer"}));
  };
  registerDocTools(server,{getConnectionAuth:async()=>({endpoint:"https://offline.invalid/graphql"})},{workspaceId:"w"});
  try {
    await Promise.all([server.connect(b),client.connect(a)]);
    const {tools} = await client.listTools();
    for (const [name,args] of [[db,lookup],[read,{blockIds:["r2"],fields:["text"]}]]) {
      const spec=tools.find(t=>t.name===name);
      assert.ok(spec.inputSchema.properties[name===db?"exactLookup":"blockIds"]);
      assert.ok(spec.outputSchema.properties.complete);
      const response=await client.callTool({name,arguments:{docId:"d",...args}});
      assert.deepEqual(response,await candidate[name](args));
    }
  } finally {
    await client.close();
    await server.close();
  }
}
async function regression() {
  for (const name of [db,read]) {
    assert.ok(createToolFilter({AFFINE_TOOL_PROFILE:"read_only"}).isEnabled(name));
    assert.ok(!createToolFilter({AFFINE_DISABLED_TOOLS:name}).isEnabled(name));
    assert.ok(toolAnnotationsFor(name).readOnlyHint);
  }
  const f=fixture(), before=snapshot(f.doc);
  serve(f);
  await sdkContract();
  for (const [name,args] of [[read,{}],[read,{includeMarkdown:true}],[db,modes.full],[db,modes.column],[db,{...modes.full,rowBlockIds:["r2"]}]]) {
    const legacy=await baseline[name](args);
    assert.ok(!legacy.isError);
    assert.deepEqual(await candidate[name](args),legacy);
  }
  const legacy=await check(read,{});
  assert.ok(legacy.plainText && legacy.blocks[0].childIds);
  const rev=legacy.revision;
  assert.equal(rev,documentRevision(f.doc,true));
  const projection=await check(read,{blockIds:["r1","r0","none","r0"]});
  assert.deepEqual(projection,{docId:"d",exists:true,revision:rev,complete:false,missingBlockIds:["none"],blockCount:2,
    blocks:legacy.blocks.filter(b=>["r0","r1"].includes(b.id)).map(({id,text,linkedDocIds})=>({id,text,linkedDocIds}))});
  assert.deepEqual((await check(read,{blockIds:[]})).blocks,[]);
  assert.deepEqual((await check(read,{fields:["id"]})).blocks,legacy.blocks.map(({id})=>({id})));
  assert.deepEqual((await check(read,{fields:["deltas"],blockIds:["r0"]})).blocks,[{id:"r0",deltas:legacy.blocks.find(b=>b.id==="r0").deltas}]);
  await check(read,{fields:[],includeMarkdown:true},"invalid_projection");
  assert.throws(()=>candidate[read]({fields:["bad"]}));
  assert.throws(()=>candidate[db]({...lookup,exactLookup:{keyColumnId:"k",keys:[" A"]}}));
  const result=await check(db,lookup);
  assert.deepEqual(result,{rows:f.expected,matchCount:9,populationCount:12,revision:rev,complete:true});
  assert.deepEqual((await check(db,{...lookup,exactLookup:{keyColumnId:"k",keys:["dup","dup"]}})).rows,f.expected.filter(r=>r.key==="dup"));
  assert.equal((await check(db,{...lookup,exactLookup:{keyColumnId:"k",keys:["NO-HIT","missing"]}})).matchCount,0);
  await check(db,{...lookup,columns:[]},"invalid_exact_lookup");
  await check(db,{...lookup,exactLookup:{...lookup.exactLookup,keyColumnId:"Canonical key"}},"incomplete_snapshot");
  assert.deepEqual(snapshot(f.doc),before);
  serve(fixture(0)); assert.equal((await check(db,lookup)).populationCount,0);
  for (const damage of [
    x=>x.blocks.get("db").get("sys:children").push(["r0"]),
    x=>x.blocks.get("db").get("sys:children").push([1]),
    x=>x.blocks.get("db").delete("sys:children"),
    x=>x.blocks.delete("r9"),
    x=>x.blocks.get("r9").set("sys:parent","foreign"),
    x=>x.blocks.get("r9").set("sys:flavour","affine:note"),
    x=>x.cells.get("r9").delete("k"),
    x=>x.cells.get("r9").get("k").set("value",[{insert:"bad",attributes:42}]),
    x=>x.root.getMap("meta").get("pages").push([map({id:"d"})]),
    x=>x.cells.get("r9").get("k").set("value",[{insert:"a"},{insert:42}]),
    x=>x.cells.get("r9").get("k").set("value"," "),
    x=>x.root.getMap("meta").delete("pages"),
    x=>x.root.getMap("meta").get("pages").get(0).set("trash",true),
  ]) {
    const broken=fixture(); damage(broken); serve(broken);
    await check(db,lookup,"incomplete_snapshot");
  }
  const scoped=fixture();
  scoped.blocks.set("foreign",map({"sys:id":"foreign","sys:flavour":"affine:database",
    "sys:children":array(["outside"]),"prop:columns":array([{id:"k",type:"rich-text"}]),
    "prop:cells":map({outside:map({k:map({value:"missing"})})})}));
  scoped.blocks.set("outside",map({"sys:id":"outside","sys:flavour":"affine:paragraph","sys:parent":"foreign"}));
  serve(scoped);
  assert.deepEqual((await check(db,lookup)).rows,scoped.expected);
  scoped.blocks.get("foreign").get("sys:children").push(["r0"]);
  serve(scoped);
  await check(db,lookup,"incomplete_snapshot");
  const conflict=fixture();
  conflict.blocks.get("r0").set("prop:text",linked(["one","two"])); serve(conflict);
  await check(db,lookup,"linked_doc_conflict");
  conflict.blocks.get("r0").set("prop:text",linked(["one","one"])); serve(conflict);
  assert.equal((await check(db,lookup)).rows[0].linkedDocId,"one");
  serve(f,id=>id==="d"?{notFound:true}:undefined);
  assert.equal((await check(read,{})).exists,false);
  await check(read,{blockIds:["none"]},"incomplete_snapshot");
  serve(f,(id,n,s)=>id==="d"?{...s,state:"AA=="}:undefined);
  await check(db,lookup,"incomplete_snapshot");
  serve(f,(id,n)=>{if(n===3) throw Error("interrupted")});
  await check(db,lookup,true);
  serve(f,(id,n,s)=>id==="w"?{...s,missing:"!"}:undefined);
  await check(db,lookup,"incomplete_snapshot");
  const sv=Y.encodeStateVector(f.doc);
  const unrelated=f.cells.get("r9").get("other").get("value");
  unrelated.delete(0,1);
  assert.deepEqual(Y.encodeStateVector(f.doc),sv);
  serve(f);
  const { coordinateTool } = await import("../dist/toolCoordination.js");
  const endpoint="https://offline.invalid/graphql";
  const guard=coordinateTool("append_block",{docId:z.string()},()=>assert.fail("stale write reached mutation"),{
    endpoint,workspaceId:"w",gql:{getConnectionAuth:async()=>({endpoint})}
  });
  const afterDelete=snapshot(f.doc);
  const denied=await guard.handler({docId:"d",expectedRevision:projection.revision},{});
  assert.equal(denied.structuredContent.code,"STALE_DOCUMENT_REVISION");
  assert.deepEqual(snapshot(f.doc),afterDelete);
  const changed=await check(read,{blockIds:["r0"]});
  assert.notEqual(changed.revision,rev);
  assert.equal((await check(db,lookup)).revision,changed.revision);
  const otherDoc=new Y.Doc();
  otherDoc.getText("t").insert(0,"a");
  const earlier=Y.encodeStateVector(otherDoc);
  otherDoc.getText("t").insert(1,"b");
  serve(f,id=>id==="d"?{missing:encode(Y.encodeStateAsUpdate(otherDoc,earlier))}:undefined);
  await check(db,lookup,"incomplete_snapshot");
  const delta=Y.encodeStateAsUpdate(f.doc,sv);
  serve(f,id=>id==="d"?{missing:encode(delta)}:undefined);
  await check(db,lookup,"incomplete_snapshot");
  serve(f,(id,n)=>{
    if(n===3) {
      f.cells.get("r9").get("k").set("value","missing");
      return snapshot(f.doc);
    }
  });
  await check(db,lookup,"stale_snapshot");
  serve(f);
  assert.equal((await check(db,lookup)).rows.find(r=>r.key==="missing").rowBlockId,"r9");
  serve(f,(id,n)=>n===4?{notFound:true}:undefined);
  await check(db,lookup,"stale_snapshot");
  console.log("PASS compact reads, defaults, scope, conflicts, malformed snapshots, deletion and concurrent change",base?"vs pinned build":"");
}

async function sample(mode) {
  const f=fixture(1284,true);
  serve(f);
  const tool=mode==="compact"?candidate:baseline;
  const start=performance.now();
  const result=await tool[db](modes[mode]);
  const json=JSON.stringify(result);
  const ms=performance.now()-start;
  const body=result.structuredContent;
  assert.ok(!result.isError);
  const matches=mode==="compact"?body.rows:body.rows.map(r=>({
    key:r.cells["Canonical key"].value,rowBlockId:r.rowBlockId,linkedDocId:r.linkedDocId
  })).filter(r=>keys.includes(r.key));
  assert.deepEqual(matches,f.expected);
  if(mode==="compact"){
    assert.equal(body.populationCount,1284);
    assert.equal(body.matchCount,9);
    assert.equal(body.revision,documentRevision(f.doc,true));
    assert.ok(body.complete);
  } else assert.equal(body.rows.length,1284);
  return {mode,ms,loads:calls,mcp:Buffer.byteLength(json),structured:Buffer.byteLength(JSON.stringify(body))};
}
async function benchmark() {
  assert.ok(base,"Set COMPACT_BASE_DIST to the built pinned dist directory");
  const results=[];
  const order=Object.keys(modes);
  for(let i=0;i<11;i++){
    for(const mode of order){
      const run=await sample(mode);
      if(i>=2)results.push({phase:"warm",...run});
    }
    order.push(order.shift());
  }
  console.log(JSON.stringify({node:process.version,results},null,2));
}
if(process.argv[2]==="--sample") console.log(JSON.stringify(await sample(process.argv[3])));
else if(process.argv[2]==="--warm") await benchmark();
else await regression();
