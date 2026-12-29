import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import * as Y from "yjs";
process.env.AFFINE_WS_ACK_TIMEOUT_MS = "2000";
const { loadDoc, joinWorkspace, pushDocUpdate, pushPageDocUpdate } = await import("../dist/ws.js");
const WS="fixture-workspace", D="fixture-doc";
const enc = doc => Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
const fixture = new Y.Doc();
fixture.getText("fixture").insert(0,"fictional");
const update = enc(fixture);
const blank = new Y.Doc(), empty = enc(blank);
blank.destroy();

class SocketFixture extends EventEmitter {
  connected=true;
  emitted=[];
  constructor(handler){super();this.handler=handler}
  emit(event,payload,ack) {
    if(!event.startsWith("space:")) return super.emit(event,payload,ack);
    this.emitted.push(event);
    this.handler(event,payload,ack,this);
    return true;
  }
  drop() {this.connected=false; super.emit("disconnect","transport close")}
}
const ackSocket = ack => new SocketFixture((_e,_p,callback)=>callback(ack));
const count = (s,event) => s.emitted.filter(e=>e===event).length;
const unknown = err => err.code==="workspace_write_outcome_unknown" && /Do not retry/i.test(err.recoveryGuidance);
const malformed = err => err.code==="workspace_doc_ack_invalid";
const good = {data:{missing:update,state:Buffer.from(Y.encodeStateVector(fixture)).toString("base64"),timestamp:99}};

for(const ack of [undefined,null,{}, {data:{}},{data:{missing:"not-base64!"}},{data:{missing:""}},{data:{timestamp:1}}]){
  test("malformed document acknowledgement is not absence: "+JSON.stringify(ack),async()=>{
    const s=ackSocket(ack);
    await assert.rejects(loadDoc(s,WS,D),malformed);
    assert.equal(s.listenerCount("disconnect"),0);
  });
}
test("explicit absence and exact valid snapshot",async()=>{
  assert.deepEqual(await loadDoc(ackSocket({error:{name:"DOC_NOT_FOUND",message:"not found"}}),WS,D),{notFound:true});
  assert.deepEqual(await loadDoc(ackSocket(good),WS,D),good.data);
  assert.deepEqual(await loadDoc(ackSocket({data:{missing:empty}}),WS,D),{missing:empty});
});
test("malformed or rejected join never succeeds",async()=>{
  for(const ack of [undefined,{}, {data:{success:false,clientId:"fixture"}}]){
    await assert.rejects(joinWorkspace(ackSocket(ack),WS),/join/);
  }
  await joinWorkspace(ackSocket({data:{success:true,clientId:"fixture"}}),WS);
});
test("valid explicit write acknowledgement does not trigger extra readback",async()=>{
  const s=ackSocket({data:{accepted:true,timestamp:99}});
  assert.equal(await pushDocUpdate(s,WS,D,update),99);
  assert.deepEqual(s.emitted,["space:push-doc-update"]);
});
test("missing ack cannot fabricate success; read-back confirms only if actual update is present",async()=>{
  const notSaved=new SocketFixture((event,_p,ack)=>ack(event==="space:load-doc"?{data:{missing:empty,timestamp:98}}:{}));
  await assert.rejects(pushDocUpdate(notSaved,WS,D,update),unknown);
  assert.equal(count(notSaved,"space:push-doc-update"),1);
  assert.equal(count(notSaved,"space:load-doc"),1);
  const saved=new SocketFixture((event,_p,ack)=>ack(event==="space:load-doc"?good:{}));
  assert.equal(await pushDocUpdate(saved,WS,D,update),99);
  assert.equal(count(saved,"space:push-doc-update"),1);
  assert.equal(count(saved,"space:load-doc"),1);
});
test("rejected accepted:false cannot be reported successful",async()=>{
  const s=ackSocket({data:{accepted:false,timestamp:99}});
  await assert.rejects(pushDocUpdate(s,WS,D,update),/AFFiNE did not accept/);
  assert.deepEqual(s.emitted,["space:push-doc-update"]);
});
test("lost acknowledgement verifies delete sets, not just state vector",async()=>{
  const d=new Y.Doc();Y.applyUpdate(d,Buffer.from(update,"base64"));
  const prev=Y.encodeStateVector(d);d.getText("fixture").delete(0,1);
  const deletion=Buffer.from(Y.encodeStateAsUpdate(d,prev)).toString("base64");
  assert.deepEqual(Y.encodeStateVector(d),prev);
  const stale=new SocketFixture((event,_p,ack)=>ack(event==="space:load-doc"?good:undefined));
  await assert.rejects(pushDocUpdate(stale,WS,D,deletion),unknown);
  assert.equal(count(stale,"space:push-doc-update"),1);
  const persisted=new SocketFixture((event,_p,ack)=>ack(event==="space:load-doc"?{data:{missing:enc(d),timestamp:101}}:undefined));
  assert.equal(await pushDocUpdate(persisted,WS,D,deletion),101);
  assert.equal(count(persisted,"space:push-doc-update"),1);
  d.destroy();
});
test("loss of connection before ACK fails early and never replays write",async()=>{
  const s=new SocketFixture((_event,_p,_ack,socket)=>queueMicrotask(()=>socket.drop()));
  const start=performance.now();
  await assert.rejects(pushDocUpdate(s,WS,D,update),unknown);
  assert.ok(performance.now()-start<500);
  assert.equal(count(s,"space:push-doc-update"),1);
  assert.equal(count(s,"space:load-doc"),0);
  assert.equal(s.listenerCount("disconnect"),0);
});
test("disconnected before emit fails early with no request",async()=>{
  const s=new SocketFixture(()=>{throw new Error("must not send")});s.connected=false;
  const start=performance.now();
  await assert.rejects(loadDoc(s,WS,D),/disconnected/);
  assert.ok(performance.now()-start<500);
  assert.equal(s.emitted.length,0);
});
test("explicit permission rejection preserves identity; no replay/readback",async()=>{
  const s=ackSocket({error:{name:"ACCESS_DENIED",code:"Forbidden",message:"denied"}});
  await assert.rejects(pushDocUpdate(s,WS,D,update),err=>err.name==="ACCESS_DENIED"&&err.code==="Forbidden");
  assert.deepEqual(s.emitted,["space:push-doc-update"]);
});
test("unconfirmed metadata write does not replay page or root update",async()=>{
  const root=new Y.Doc();const pages=new Y.Array();root.getMap("meta").set("pages",pages);
  pages.push([new Y.Map([["id",D],["updatedDate",1]])]);
  const deltas=[];
  const s=new SocketFixture((event,p,ack)=>{
    if(event==="space:load-doc"){assert.equal(p.docId,WS);return ack({data:{missing:enc(root),timestamp:1}})}
    deltas.push(p.docId);
    return ack(p.docId===D?{data:{accepted:true,timestamp:99}}:undefined);
  });
  await assert.rejects(pushPageDocUpdate(s,WS,D,update),err=>err.code==="workspace_page_updated_date_failed");
  assert.deepEqual(deltas,[D,WS]);
  root.destroy();
});
fixture.destroy();
