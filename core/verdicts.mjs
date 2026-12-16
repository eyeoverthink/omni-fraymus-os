// Verdicts from the owner.
//
// An agent's cert level (core/agencygate.mjs certLadder) rises only through
// consecutive VERIFIED verdicts and falls to zero on one INVALID. Until the
// system runs its own checks on finished work (a later release), the verdicts
// come from the owner: the owner looks at a finished job and marks it
// verified or invalid. That is the only way an agent earns a higher mode.
//
// A verdict names the job it is about; a job gets one verdict, and only a job
// that finished can be judged.

import { db, get, run, tx } from "./store.mjs";
import { append } from "./ledger.mjs";
import { uuid, now } from "./util.mjs";
import { getAgent } from "./agents.mjs";
import { certLadder } from "./agencygate.mjs";

db.exec(`CREATE TABLE IF NOT EXISTS job_verdicts(
  jobId TEXT PRIMARY KEY, adjudication TEXT NOT NULL, created INTEGER NOT NULL
);`);

/**
 * Record the owner's verdict on a finished job.
 * @param {{ jobId: string, agent: string, verdict: "VERIFIED"|"INVALID", note?: string, by?: string, jobStatus?: string }} v
 */
export function recordOwnerVerdict({ jobId, agent, verdict, note = "", by = "operator", jobStatus }) {
  if (by !== "operator") throw Error("only the owner records verdicts");
  if (!["VERIFIED", "INVALID"].includes(verdict)) throw Error("a verdict is VERIFIED or INVALID");
  if (!getAgent(agent)) throw Error(`unknown agent ${agent}`);
  if (jobStatus !== undefined && jobStatus !== "completed") throw Error("only a completed job can be judged");
  if (get("SELECT jobId FROM job_verdicts WHERE jobId=?", jobId)) throw Error(`job ${jobId} already has a verdict`);
  const id = uuid();
  tx(() => {
    run("INSERT INTO adjudications VALUES(?,?,?,?,?,?)", id, agent, "owner-review", verdict, JSON.stringify({ jobId, note: String(note).slice(0, 1000) }), now());
    run("INSERT INTO job_verdicts VALUES(?,?,?)", jobId, id, now());
    append(`gate.${verdict.toLowerCase()}`, by, { id, agent, claimType: "owner-review", jobId, verdict });
  });
  return { id, agent, jobId, verdict, cert: certLadder(agent) };
}

export function verdictForJob(jobId) {
  return get("SELECT * FROM job_verdicts WHERE jobId=?", jobId) ?? null;
}
