import './require-destructive-test-safety.mjs';
import assert from "node:assert/strict";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import { setTimeout as delay } from "node:timers/promises";
import { registerDocTools } from "../dist/tools/docs.js";
import { coordinateTool } from "../dist/toolCoordination.js";
import { documentRevision } from "../dist/util/documentRevision.js";
const candidate = !process.argv.includes("--baseline");
const W="synthetic-workspace", D="synthetic-doc", root=new Y.Doc(), page=new Y.Doc();
const pages=new Y.Array();root.getMap("meta").set("pages",pages);
pages.push(Array.from({length:5000},(_,i)=>new Y.Map([["id",i===0?D:"doc-"+i],["title","Synthetic page "+i],["updatedDate",1]])));
const blocks=page.getMap("blocks");
for(const [id,flavour,children] of [["page","affine:page",["note"]],["note","affine:note",[]]]){
 const block=new Y.Map([["sys:id",id],["sys:flavour",flavour],["sys:version",1]]);
 const list=new Y.Array();list.push(children);block.set("sys:children",list);blocks.set(id,block);
}
const enc=d=>Buffer.from(Y.encodeStateAsUpdate(d)).toString("base64");
const count=()=>({connections:0,joins:0,rootLoads:0,targetLoads:0,rootPushes:0,targetPushes:0,auth:0});
let counts=count(),ts=100;
const wss=new WebSocketServer({host:"127.0.0.1",port:0});
wss.on("connection",socket=>{
 counts.connections++;
 let joined=false;
 socket.send("0"+JSON.stringify({sid:"fixture",upgrades:[],pingInterval:25000,pingTimeout:20000,maxPayload:5_000_000}));
 socket.on("message",async message=>{
  const packet=String(message);
  if(packet==="2"){socket.send("3");return;}
  if(packet.startsWith("40")){socket.send("40"+JSON.stringify({sid:"fixture"}));return;}
  if(!packet.startsWith("42"))return;
  const at=packet.indexOf("[");const ackId=packet.slice(2,at);const [evt,p]=JSON.parse(packet.slice(at));
  assert.equal(p.spaceId,W);
  let ack;
  if(evt==="space:join"){counts.joins++;joined=true;ack={data:{success:true,clientId:"fixture"}};}
  else{
   assert.equal(joined,true);assert.ok([W,D].includes(p.docId));
   const isRoot=p.docId===W;const doc=isRoot?root:page;
   if(evt==="space:load-doc"){
    counts[isRoot?"rootLoads":"targetLoads"]++;
    ack={data:{missing:enc(doc),timestamp:ts}};
   }else if(evt==="space:push-doc-update"){
    counts[isRoot?"rootPushes":"targetPushes"]++;
    Y.applyUpdate(doc,Buffer.from(p.update,"base64"));ack={data:{accepted:true,timestamp:++ts}};
   }else throw Error("unexpected "+evt);
  }
  await delay(25);
  if(socket.readyState===1) socket.send("43"+ackId+JSON.stringify([ack]));
 });
});
await new Promise((resolve,reject)=>{wss.once("listening",resolve);wss.once("error",reject)});
const endpoint="http://127.0.0.1:"+wss.address().port+"/api/graphql";
const gql={endpoint,baseUrl:endpoint,async getConnectionAuth(){counts.auth++; return {endpoint,cookie:"",bearer:"",headers:{}}},async request(query){assert.match(query,/currentUser/);return {currentUser:{id:"fictional-user"}}}};
const registry=new Map();
registerDocTools({registerTool(name,definition,handler){registry.set(name,coordinateTool(name,definition.inputSchema,handler,{gql,endpoint,workspaceId:W}));}},gql,{workspaceId:W});
const call=(name,args)=>registry.get(name).handler({workspaceId:W,docId:D,...args});
const payload=r=>r.structuredContent??JSON.parse(r.content[0].text);
const revision=()=>documentRevision(page,true);
const expectCounts={connections:candidate?1:2,joins:candidate?1:2,rootLoads:2,targetLoads:candidate?1:2,rootPushes:1,targetPushes:1,auth:candidate?1:2};
const results=[];
try{
 const db=payload(await call("append_block",{type:"database"})).blockId;
 assert.ok(db);
 for(const name of ["append_block","add_database_row","update_database_row"]){
  let row;
  if(name==="update_database_row") row=payload(await call("add_database_row",{databaseBlockId:db,cells:{title:"Initial"}})).rowBlockId;
  for(let i=0;i<3;i++){
   const args=name==="append_block"?{type:"paragraph",text:"synthetic "+i}:name==="add_database_row"?{databaseBlockId:db,cells:{title:"synthetic row "+i}}:{databaseBlockId:db,rowBlockId:row,cells:{title:"updated "+i}};
   counts=count();const start=performance.now();
   const result=await call(name,{...args,expectedRevision:revision()});
   const elapsed=performance.now()-start;
   assert.equal(result.isError,undefined,JSON.stringify(payload(result)));
   assert.deepEqual(counts,expectCounts);
   results.push({name,elapsed_ms:Math.round(elapsed),...counts});
  }
 }
 counts=count();const before=enc(page);const stale=await call("append_block",{type:"paragraph",text:"must not exist",expectedRevision:"a".repeat(64)});
 assert.equal(stale.isError,true);assert.equal(payload(stale).code,"STALE_DOCUMENT_REVISION");assert.equal(payload(stale).retryable,false);assert.equal(payload(stale).details.currentRevision,revision());assert.equal(counts.targetPushes,0);assert.equal(enc(page),before);
 counts=count();const x=revision();
 const pair=await Promise.all([call("append_block",{type:"paragraph",text:"first",expectedRevision:x}),call("append_block",{type:"paragraph",text:"second",expectedRevision:x})]);
 assert.equal(pair.filter(r=>!r.isError).length,1);assert.equal(pair.filter(r=>r.isError&&payload(r).code==="STALE_DOCUMENT_REVISION").length,1);assert.equal(counts.targetPushes,1);assert.equal(counts.rootPushes,1);
 // A handler with the same tool name but without the explicit identity marker
 // still takes the generic revision path and never runs on a stale token.
 let called=false;counts=count();
 const unmarked=coordinateTool("append_block",registry.get("append_block").inputSchema,async()=>{called=true;return {}},{gql,endpoint,workspaceId:W});
 const old=await unmarked.handler({workspaceId:W,docId:D,expectedRevision:"a".repeat(64)});
 assert.equal(payload(old).code,"STALE_DOCUMENT_REVISION");assert.equal(called,false);assert.equal(counts.connections,1);
 counts=count();
 const unconditional=await call("append_block",{type:"paragraph",text:"no revision provided"});
 assert.equal(unconditional.isError,undefined);assert.equal(counts.connections,1);assert.equal(counts.targetLoads,1);assert.equal(counts.targetPushes,1);
 const previous=revision();pages.delete(0,1);counts=count();
 const unregistered=await call("add_database_row",{databaseBlockId:db,cells:{title:"not inserted"},expectedRevision:previous});
 assert.equal(payload(unregistered).code,"STALE_DOCUMENT_REVISION");assert.equal(counts.targetPushes,0);
 console.log(JSON.stringify({candidate,scope:"synthetic 5000-document workspace, 25ms deterministic per ACK",results,safety:{stale:true,concurrentSameRevision:true,registrationRemoval:true,unmarkedGenericCheck:true,unconditionalCompatibility:true}},null,2));
}finally{
 for(const client of wss.clients)client.close();
 await new Promise(resolve=>wss.close(resolve));root.destroy();page.destroy();
}
