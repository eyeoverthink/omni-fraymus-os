import { db, get, all, run, ensureColumn } from "./store.mjs";
import { append } from "./ledger.mjs";
import { assertNoSecrets, canonical, now, uuid } from "./util.mjs";
import { classifyPrivacy } from "./privacy.mjs";

db.exec(`CREATE TABLE IF NOT EXISTS approvals(
  id TEXT PRIMARY KEY, action TEXT NOT NULL, actor TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL, reason TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL,
  decidedBy TEXT, decidedAt INTEGER
);
CREATE TABLE IF NOT EXISTS outbox(
  id TEXT PRIMARY KEY, channel TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL,
  body TEXT NOT NULL, privacy TEXT NOT NULL, status TEXT NOT NULL, approvalId TEXT NOT NULL,
  created INTEGER NOT NULL, updated INTEGER NOT NULL
);`);
ensureColumn("outbox", "actor", "actor TEXT NOT NULL DEFAULT 'operator'");

const validId=/^[A-Za-z0-9_.:-]{1,100}$/;
function expireIfNeeded(row){
  if(row&&row.status==="pending"&&row.expires<=now()){
    run("UPDATE approvals SET status='expired',decidedAt=? WHERE id=?",now(),row.id);
    append("approval.expired",row.actor,{id:row.id,action:row.action});
    row.status="expired";
  }
  return row;
}
export function requestApproval({action,actor,payload={},ttlMs=900000}){
  if(!validId.test(action||"")) throw Error("Invalid approval action");
  if(!validId.test(actor||"")) throw Error("Invalid approval actor");
  assertNoSecrets(payload,"Approval payload");
  if(Buffer.byteLength(canonical(payload))>16384) throw Error("Approval payload too large");
  ttlMs=Math.max(1000,Math.min(86400000,Number(ttlMs)||900000));
  const row={id:uuid(),action,actor,payload,status:"pending",reason:null,created:now(),expires:now()+ttlMs,decidedBy:null,decidedAt:null};
  run("INSERT INTO approvals VALUES(?,?,?,?,?,?,?,?,?,?)",row.id,action,actor,canonical(payload),row.status,null,row.created,row.expires,null,null);
  append("approval.request",actor,{id:row.id,action,expires:row.expires,payload});
  return row;
}
export function getApproval(id){
  const row=get("SELECT * FROM approvals WHERE id=?",id);
  return row?expireIfNeeded({...row,payload:JSON.parse(row.payload)}):null;
}
export function decideApproval({id,actor,decision,reason=""}){
  if(!validId.test(actor||"")) throw Error("Invalid decision actor");
  if(!["approved","denied"].includes(decision)) throw Error("Decision must be approved or denied");
  const row=getApproval(id);
  if(!row) throw Error("Approval not found");
  if(actor!=="operator") throw Error("Only the operator can decide high-stakes approvals in this phase");
  if(row.actor===actor) throw Error("Agents cannot approve or deny their own high-stakes work");
  if(row.status!=="pending") throw Error(`Approval is ${row.status}`);
  run("UPDATE approvals SET status=?,reason=?,decidedBy=?,decidedAt=? WHERE id=?",decision,reason,actor,now(),id);
  append(`approval.${decision}`,actor,{id,action:row.action,requester:row.actor,reason});
  return getApproval(id);
}
export function requireApproval(id,action,actor,presentedPayload){
  const row=getApproval(id);
  if(!row) throw Error("High-stakes action requires a valid approvalId");
  if(row.action!==action) throw Error(`Approval action mismatch: expected ${action}`);
  if(row.actor!==actor) throw Error("Approval requester does not match acting agent");
  if(row.status==="spent") throw Error("Approval already spent — single use means single use");
  if(row.status==="expired") throw Error("Approval expired");
  // an approved request is good until its expiry too: approving does not make it last forever
  if(row.expires<=now()){
    run("UPDATE approvals SET status='expired' WHERE id=? AND status='approved'",id);
    append("approval.expired",actor,{id,action:row.action,after:"approved"});
    throw Error("Approval expired");
  }
  if(row.status!=="approved") throw Error(`Approval is ${row.status}`);
  // exact-args binding, ported from the writ doctrine: the operator approved
  // THESE arguments, not the action in general. a presented payload that
  // differs from the approved one is not covered by this approval.
  if(presentedPayload!==undefined){
    const approvedObj=typeof row.payload==="string"?JSON.parse(row.payload):row.payload;
    if(canonical(approvedObj)!==canonical(presentedPayload)) throw Error("arguments differ from what the operator approved — the approval does not cover this call");
  }
  // single use means single use: the gate burns on pass, before the action
  // runs. a failed action does not refund the approval — burn-on-pass is the
  // writ law, because retry-with-tampered-args is the attack it exists to stop.
  run("UPDATE approvals SET status='spent',decidedAt=? WHERE id=?",now(),id);
  append("approval.spent",actor,{id,action:row.action});
  return row;
}
export function listApprovals({status="",limit=100}={}){
  const rows=all("SELECT * FROM approvals WHERE (?='' OR status=?) ORDER BY created DESC LIMIT ?",status,status,Math.min(500,Number(limit)||100));
  return rows.map(row=>expireIfNeeded({...row,payload:JSON.parse(row.payload)}));
}
export function outboxEnqueue({channel,recipient,subject,body,approvalId,actor}){
  for(const [name,value] of Object.entries({channel,recipient,subject})) if(!value||String(value).length>300) throw Error(`Invalid outbox ${name}`);
  if(!body||Buffer.byteLength(body)>32768) throw Error("Invalid outbox body");
  assertNoSecrets({recipient,subject,body},"Outbox message");
  const privacy=classifyPrivacy({recipient,subject,body});
  if(privacy.classification==="sealed") throw Error("Sealed content cannot enter external outbox");
  // gated once at the syscall boundary (kernel requireApproval with exact args)
  const row={id:uuid(),channel,recipient,subject,body,privacy:privacy.classification,status:"queued-no-transport",approvalId,created:now(),updated:now(),actor};
  run("INSERT INTO outbox(id,channel,recipient,subject,body,privacy,status,approvalId,created,updated,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?)",row.id,channel,recipient,subject,body,row.privacy,row.status,approvalId,row.created,row.updated,actor);
  append("outbox.enqueue",actor,{id:row.id,channel,recipient,privacy:row.privacy,status:row.status,approvalId});
  return {...row,transport:"not-configured",note:"Queued only. No external message was sent."};
}
export function listOutbox({status="",limit=100}={}){
  return all("SELECT * FROM outbox WHERE (?='' OR status=?) ORDER BY created DESC LIMIT ?",status,status,Math.min(500,Number(limit)||100));
}
