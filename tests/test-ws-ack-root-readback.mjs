import * as Y from "yjs";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {test} from "node:test";
const {pushPageDocUpdate}=await import("../dist/ws.js");
const W="fixture-workspace",D="fixture-page";
const enc=d=>Buffer.from(Y.encodeStateAsUpdate(d)).toString("base64");
class Socket extends EventEmitter{
 connected=true; packets=[];
 constructor(handler){super();this.handler=handler}
 emit(event,payload,ack){if(!event.startsWith("space:"))return super.emit(event,payload,ack);this.packets.push([event,payload.docId]);this.handler(event,payload,ack,this);return true;}
}
const page=new Y.Doc();page.getText("fictional").insert(0,"page");const update=enc(page);
function root(date){const d=new Y.Doc();const pages=new Y.Array();d.getMap("meta").set("pages",pages);pages.push([new Y.Map([["id",D],["updatedDate",date]])]);return d;}
function pending(){
 const d=new Y.Doc();d.getText("foreign").insert(0,"a");const s=Y.encodeStateVector(d);d.getText("foreign").delete(0,1);const diff=Y.encodeStateAsUpdate(d,s);d.destroy();return diff;
}
test("ambiguous root ACK plus incomplete pending readback must remain HOLD",async()=>{
 const d=root(1);const r=root(99);const incomplete=Y.mergeUpdates([Y.encodeStateAsUpdate(r),pending()]);const check=new Y.Doc();Y.applyUpdate(check,incomplete);assert.ok(check.store.pendingDs);check.destroy();
 let loads=0;const s=new Socket((e,p,ack)=>ack(e==="space:load-doc"?{data:{missing:++loads===1?enc(d):Buffer.from(incomplete).toString("base64"),timestamp:99}}:p.docId===D?{data:{accepted:true,timestamp:99}}:undefined));
 try{await assert.rejects(pushPageDocUpdate(s,W,D,update),e=>e.code==="workspace_page_updated_date_failed");assert.deepEqual(s.packets,[["space:push-doc-update",D],["space:load-doc",W],["space:push-doc-update",W],["space:load-doc",W]]);}finally{d.destroy();r.destroy()}
});
test("duplicate root page IDs must not silently mirror success to one of two ambiguous rows",async()=>{
 const d=root(99);d.getMap("meta").get("pages").push([new Y.Map([["id",D],["updatedDate",1]])]);
 const s=new Socket((e,p,ack)=>ack(e==="space:load-doc"?{data:{missing:enc(d),timestamp:99}}:{data:{accepted:true,timestamp:99}}));
 try{await assert.rejects(pushPageDocUpdate(s,W,D,update),e=>e.code==="workspace_page_updated_date_failed");assert.deepEqual(s.packets,[["space:push-doc-update",D],["space:load-doc",W]]);}finally{d.destroy()}
});
page.destroy();
