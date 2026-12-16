// The approval sweep. A job that waits on an approval continues when the owner
// decides it (the decide route calls runtime.onApprovalDecided). An approval
// can also end without that call: it expires, it is decided by another
// process (the command line, a second server on the same home), or the
// notification failed. The sweep finds those jobs and lets them continue, so
// none waits forever on an approval that is no longer pending.

export const SWEEP_INTERVAL_MS = 60_000;

/**
 * One pass.
 * @param {object} o
 * @param {object} o.runtime  the agent runtime (listJobs, onApprovalDecided)
 * @param {(id: string) => object|null} o.getApproval  core/approvals.mjs getApproval (it marks an
 *   approval past its time as expired)
 * @returns {Promise<{ resumed: string[], waiting: string[], failed: {jobId: string, error: string}[] }>}
 */
export async function sweepWaitingJobs({ runtime, getApproval }) {
  const out = { resumed: [], waiting: [], failed: [] };
  if (typeof runtime?.listJobs !== "function" || typeof runtime?.onApprovalDecided !== "function") return out;
  const jobs = (await runtime.listJobs({ status: "waiting_approval" })) ?? [];
  for (const job of jobs) {
    if (job?.status !== "waiting_approval" || typeof job.approvalId !== "string" || !job.approvalId) continue;
    let approval;
    try { approval = getApproval(job.approvalId); }
    catch (error) { out.failed.push({ jobId: job.id, error: String(error?.message ?? error) }); continue; }
    // pending: still the owner's to decide. Anything else (approved, denied,
    // spent, expired) or a missing approval: the job continues and learns which.
    if (approval?.status === "pending") { out.waiting.push(job.id); continue; }
    try {
      await runtime.onApprovalDecided(job.approvalId);
      out.resumed.push(job.id);
    } catch (error) {
      out.failed.push({ jobId: job.id, error: String(error?.message ?? error) });
    }
  }
  return out;
}

/**
 * Sweep every `intervalMs` (60 s). Returns a function that stops it. A pass
 * never overlaps the previous one, and a failing pass is reported, not thrown.
 */
export function startApprovalSweep({ runtime, getApproval, intervalMs = SWEEP_INTERVAL_MS, onResult = () => {}, onError = () => {} }) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { onResult(await sweepWaitingJobs({ runtime, getApproval })); }
    catch (error) { onError(error); }
    finally { running = false; }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
