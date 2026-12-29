import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import * as Y from "yjs";
process.env.AFFINE_WS_ACK_TIMEOUT_MS="100";
const {pushDocUpdate,pushPageDocUpdate,loadDoc}=await import("../dist/ws.js");
const W="fixture-workspace",D="fixture-page";
const enc=d=>Buffer.from(Y.encodeStateAsUpdate(d)).toString("base64");
class Socket extends EventEmitter{
 connected=true; packets=[];
 constructor(handler){super();this.handler=handler}
 emit(event,payload,ack){if(!event.startsWith("space:"))return super.emit(event,payload,ack);this.packets.push([event,payload.docId]);this.handler(event,payload,ack,this);return true;}
}
const page=new Y.Doc();page.getText("fictional").insert(0,"page");const update=enc(page);
const snap = d=>({data:{missing:enc(d),timestamp:99,state:Buffer.from(Y.encodeStateVector(d)).toString("base64")}});
const unknown=e=>e.code==="workspace_write_outcome_unknown"&&/Do not retry/i.test(e.recoveryGuidance);
test("internal error after simulated commit must reconcile without replay",async()=>{
 const s=new Socket((e,p,ack)=>ack(e==="space:load-doc"?snap(page):{error:{name:"INTERNAL_SERVER_ERROR",code:"Internal Server Error",message:"broadcast delivery failed"}}));
 assert.equal(await pushDocUpdate(s,W,D,update),99);assert.deepEqual(s.packets,[["space:push-doc-update",D],["space:load-doc",D]]);
});
test("internal error without persisted update is unknown, never ordinary retryable error",async()=>{
 const blank=new Y.Doc();
 const s=new Socket((e,p,ack)=>ack(e==="space:load-doc"?snap(blank):{error:{name:"INTERNAL_SERVER_ERROR",code:"Internal Server Error",message:"broadcast delivery failed"}}));
 try{await assert.rejects(pushDocUpdate(s,W,D,update),unknown);assert.equal(s.packets.length,2);}finally{blank.destroy()}
});
function rootWithDate(date){
 const root=new Y.Doc();const pages=new Y.Array();root.getMap("meta").set("pages",pages);pages.push([new Y.Map([["id",D],["updatedDate",date]])]);return root;
}
function pendingDiff(deleteOnly){
 const foreign=new Y.Doc();foreign.getText("foreign").insert(0,"a");const state=Y.encodeStateVector(foreign);
 if(deleteOnly)foreign.getText("foreign").delete(0,1);
 else foreign.getText("foreign").insert(1,"b");
 const delta=Y.encodeStateAsUpdate(foreign,state);foreign.destroy();return delta;
}
for(const kind of ["struct","delete"]){
 test("pending "+kind+" in page readback must not prove commit",async()=>{
  const merged=Y.mergeUpdates([Buffer.from(update,"base64"),pendingDiff(kind==="delete")]);
  const probe=new Y.Doc();Y.applyUpdate(probe,merged);assert.ok(kind==="delete"?probe.store.pendingDs:probe.store.pendingStructs);probe.destroy();
  const s=new Socket((e,p,ack)=>ack(e==="space:load-doc"?{data:{missing:Buffer.from(merged).toString("base64"),timestamp:99}}:undefined));
  await assert.rejects(pushDocUpdate(s,W,D,update),unknown);assert.equal(s.packets.length,2);
 });
 test("pending "+kind+" in root readback cannot establish metadata success or authorize root edit",async()=>{
  const root=rootWithDate(99);
  const merged=Y.mergeUpdates([Y.encodeStateAsUpdate(root),pendingDiff(kind==="delete")]);
  const probe=new Y.Doc();Y.applyUpdate(probe,merged);assert.ok(kind==="delete"?probe.store.pendingDs:probe.store.pendingStructs);probe.destroy();
  const s=new Socket((e,p,ack)=>ack(e==="space:load-doc"?{data:{missing:Buffer.from(merged).toString("base64"),timestamp:99}}:{data:{accepted:true,timestamp:99}}));
  try{await assert.rejects(pushPageDocUpdate(s,W,D,update),e=>e.code==="workspace_page_updated_date_failed");assert.deepEqual(s.packets,[["space:push-doc-update",D],["space:load-doc",W]]);}finally{root.destroy();}
 });
}
test("concurrent valid CRDT edit survives idempotent reapply proof",async()=>{
 const merged=new Y.Doc();Y.applyUpdate(merged,Buffer.from(update,"base64"));merged.getText("other").insert(0,"independent");
 const s=new Socket((e,p,ack)=>ack(e==="space:load-doc"?snap(merged):undefined));
 try{assert.equal(await pushDocUpdate(s,W,D,update),99);assert.equal(s.packets.length,2);}finally{merged.destroy()}
});
test("timeout and late callback remove disconnect listener and never re-emit",async()=>{
 let late;const s=new Socket((e,p,ack)=>{if(e==="space:push-doc-update")late=ack;else ack(snap(page))});
 assert.equal(await pushDocUpdate(s,W,D,update),99);assert.equal(s.listenerCount("disconnect"),0);late({data:{accepted:true,timestamp:1}});assert.equal(s.listenerCount("disconnect"),0);assert.equal(s.packets.length,2);
});
for (const error of [
  {name:"FAILED_TO_SAVE_UPDATES",status:500,code:"Internal Server Error",message:"post-insert queue failure"},
  {name:"INTERNAL_SERVER_ERROR",status:500,message:"Too many concurrent writings"},
  {name:"DOC_UPDATE_BLOCKED",status:500,code:"Internal Server Error",message:"contradictory error"},
  {name:"NOT_IN_SPACE",status:403,code:"Forbidden",type:"NO_PERMISSION",message:"contradictory type"},
  {name:"WorkspaceUpdateRejected",message:"untrusted synthetic name"},
  {message:"bare unidentified error"},
]) {
 test("unproven error reconciles once without replay: "+(error.name??"untyped"),async()=>{
   const s=new Socket((e,p,ack)=>ack(e==="space:load-doc"?snap(page):{error}));
   assert.equal(await pushDocUpdate(s,W,D,update),99);
   assert.deepEqual(s.packets,[["space:push-doc-update",D],["space:load-doc",D]]);
 });
}
test("contradictory error and data acknowledgement remains ambiguous",async()=>{
 const s=new Socket((e,p,ack)=>ack(e==="space:load-doc"?snap(page):{error:{name:"SPACE_ACCESS_DENIED",code:"Forbidden",status:403,message:"denied"},data:{accepted:true,timestamp:99}}));
 assert.equal(await pushDocUpdate(s,W,D,update),99);assert.equal(s.packets.length,2);
});
test("known precommit authorization refusal remains authoritative",async()=>{
 const s=new Socket((e,p,ack)=>ack({error:{name:"DOC_UPDATE_BLOCKED",code:"Forbidden",status:403,type:"ACTION_FORBIDDEN",message:"blocked"}}));
 await assert.rejects(pushDocUpdate(s,W,D,update),e=>e.name==="DOC_UPDATE_BLOCKED");assert.equal(s.packets.length,1);
});
page.destroy();
