import { all, resourceUsage } from "./store.mjs";
import { verify as verifyLedger, reconcileMirror, append as appendLedger, list as listLedger } from "./ledger.mjs";
import { seedAgents, listAgents } from "./agents.mjs";
import { seedComponents, listComponents, listWorkflows } from "./composer.mjs";
import { processCounts, recoverProcesses } from "./scheduler.mjs";
import { nvmeStatus, verifyWal, listLogSegments } from "./nvme.mjs";

let booted = false;
let bootedAt = "";

// Every ledger entry of one kind, oldest first (pages past any fixed limit).
function ledgerEntries(kind) {
  const out = [];
  let before = 0;
  for (;;) {
    const page = listLedger({ kind, limit: 500, before });
    out.push(...page);
    if (page.length < 500) break;
    before = page.at(-1).seq;
  }
  return out.sort((x, y) => x.seq - y.seq);
}

// The ledger keeps the history of every sealed segment's losses and
// restorations, and the archive is checked against it:
//
//  - every "lost" marker has a log.segment-loss-accepted entry. The marker is
//    written first and is the durable fact; if whatever wrote it stopped
//    before reaching the ledger, the next boot writes the entry.
//  - when a segment that was once lost verifies intact again (the owner put
//    the files back), a log.segment-restored entry is written.
//  - a marker whose acceptance came BEFORE the segment's latest restoration
//    is an old marker put back. That is refused: it would write the segment
//    off a second time with nobody having accepted it.
export function recordAcknowledgedSegments() {
  const losses = ledgerEntries("log.segment-loss-accepted");
  const restorations = ledgerEntries("log.segment-restored");
  const lossSeq = new Map(); // "segment:acknowledgedAt" -> ledger seq
  for (const e of losses) for (const s of e.payload.segments || []) lossSeq.set(`${s.segment}:${s.acknowledgedAt}`, e.seq);
  const lastRestored = new Map(); // segment -> ledger seq
  for (const e of restorations) lastRestored.set(e.payload.segment, e.seq);
  const lastLoss = new Map(); // segment -> ledger seq
  for (const e of losses) for (const s of e.payload.segments || []) lastLoss.set(s.segment, Math.max(lastLoss.get(s.segment) ?? 0, e.seq));

  const segments = listLogSegments();
  const unrecorded = [];
  for (const m of segments) {
    if (m.lost) {
      const accepted = lossSeq.get(`${m.segment}:${m.acknowledgedAt}`);
      const restored = lastRestored.get(m.segment);
      if (accepted !== undefined && restored !== undefined && restored > accepted) {
        throw Object.assign(
          Error(`boot refused: segment ${m.segment} is marked lost by a marker accepted at ${m.acknowledgedAt}, but the segment was restored after that (ledger record ${restored}). An old marker has been put back. Restore the segment's archive files; a new loss has to be accepted again.`),
          { code: "LOG_ARCHIVE_DAMAGED" },
        );
      }
      if (accepted === undefined) unrecorded.push({ segment: m.segment, acknowledgedAt: m.acknowledgedAt, reason: m.reason, baseSeq: m.baseSeq, lastSeq: m.lastSeq });
    } else if (lastLoss.has(m.segment) && !((lastRestored.get(m.segment) ?? 0) > lastLoss.get(m.segment))) {
      appendLedger("log.segment-restored", "kernel", { segment: m.segment, lastSeq: m.lastSeq, bytesSha256: m.bytesSha256 });
    }
  }
  if (unrecorded.length) appendLedger("log.segment-loss-accepted", "kernel", { segments: unrecorded });
  return unrecorded;
}

export function bootKernel() {
  if (!booted) {
    // Damage stops the system. A crash is repaired (roll forward, clear a torn
    // tail); damaged committed history is not, and boot does not continue over
    // it. Accepting the loss is the owner's act, by an explicit setting.
    const acceptLoss = process.env.AGENTIC_OS_ACCEPT_LOG_LOSS === "1";
    const wal = verifyWal({ repair: true, acceptLoss, fresh: true });
    if (wal.action === "refused_archive_damaged") {
      const first = wal.errors[0] ?? {};
      const canAccept = wal.errors.every((e) => e.acknowledgeable);
      const what = wal.errors.map((e) => `segment ${e.segment}: ${e.message}`).join("; ");
      const remedy = canAccept
        ? `Restore the files in log-archive from a copy, or set AGENTIC_OS_ACCEPT_LOG_LOSS=1 to acknowledge ${wal.errors.length === 1 ? "this segment" : "these segments"} as lost.`
        : (first.remedy ?? "This cannot be accepted as a loss. Restore the slab and the log-archive folder from a consistent copy.");
      throw Object.assign(
        Error(`boot refused: ${what}. ${remedy}`),
        { code: "LOG_ARCHIVE_DAMAGED", detail: wal },
      );
    }
    if (wal.action === "refused_committed_damage") {
      throw Object.assign(
        Error(`boot refused: the binary log has damage inside committed history (${wal.lostRecords} of ${wal.superblockSeq} records cannot be verified: ${wal.errors[0]?.message ?? "unknown"}). Restore the slab from a copy, or set AGENTIC_OS_ACCEPT_LOG_LOSS=1 to discard those records.`),
        { code: "LOG_DAMAGED", detail: wal },
      );
    }
    const logical = verifyLedger();
    if (!logical.ok) {
      throw Object.assign(
        Error(`boot refused: the ledger has damage in committed history (record ${logical.errors[0]?.seq}: ${logical.errors[0]?.error}).`),
        { code: "LEDGER_DAMAGED", detail: { count: logical.count, errors: logical.errors.slice(0, 10) } },
      );
    }
    // The two histories must hold the same records. A crash leaves at most
    // one of two small, lossless differences, which are repaired; anything
    // else means mirror history is missing, and boot stops.
    let mirror;
    try { mirror = reconcileMirror({ repair: true, acceptLoss }); }
    catch (error) {
      throw Object.assign(
        Error(`boot refused: the ledger and its binary mirror disagree and the repair could not be written (${error.message})`),
        { code: "MIRROR_REPAIR_FAILED", cause: error },
      );
    }
    if (!mirror.ok && mirror.action === "refused_ledger_shortened") {
      throw Object.assign(
        Error(`boot refused: the binary mirror holds ${mirror.orphans.length} records for ledger rows that no longer exist (sequence ${mirror.orphans[0].logicalSeq} to ${mirror.orphans.at(-1).logicalSeq}). Rows have been removed from the ledger. Restore the database from a copy, or set AGENTIC_OS_ACCEPT_LOG_LOSS=1 to go on without them.`),
        { code: "LEDGER_SHORTENED", detail: { orphans: mirror.orphans.slice(0, 20) } },
      );
    }
    if (!mirror.ok) {
      throw Object.assign(
        Error(`boot refused: the ledger and its binary mirror disagree (${mirror.missing.length} of ${mirror.rows} ledger rows have no mirror record). Restore the slab from a copy, or set AGENTIC_OS_ACCEPT_LOG_LOSS=1 to rebuild the missing records from the ledger.`),
        { code: "MIRROR_DIVERGED", detail: { missing: mirror.missing.slice(0, 20), orphans: mirror.orphans.slice(0, 20) } },
      );
    }
    recordAcknowledgedSegments();
    if (wal.action === "truncated_loss_accepted") {
      appendLedger("log.loss-accepted", "kernel", { lostRecords: wal.lostRecords, lostIsLowerBound: wal.lostIsLowerBound, firstError: wal.errors[0]?.message ?? null, remirrored: mirror.remirrored.length });
    }
    recoverProcesses();
    seedAgents();
    seedComponents();
    booted = true;
    bootedAt = new Date().toISOString();
  }
  return bootStatus();
}

function count(table) {
  return all(`SELECT count(*) count FROM ${table}`)[0]?.count || 0;
}

export function bootStatus() {
  return {
    schema: "agentic-os.boot/1",
    name: "agentic-os-v1",
    version: "0.1.0",
    booted,
    bootedAt: bootedAt || null,
    now: new Date().toISOString(),
    resources: resourceUsage(),
    counts: {
      agents: count("agents"),
      processes: count("processes"),
      memory: count("memory"),
      artifacts: count("artifacts"),
      workflows: count("workflows"),
      ledger: count("ledger"),
    },
    processes: processCounts(),
    ledger: verifyLedger(),
    nvme: nvmeStatus(),
  };
}

export function architectureSummary() {
  return {
    schema: "agentic-os.architecture/1",
    abstraction: "local-first agentic operating layer",
    users: listAgents().map((agent) => ({ id: agent.id, role: agent.role, status: agent.status })),
    processes: "durable SQLite rows with queued/running/completed/failed/cancelled lifecycle",
    systemCalls: "typed OS tools exposed over HTTP and MCP",
    programs: "typed component chains and arithmetic transmutation forms",
    security: "loopback binding, input validation, size caps, signed hash-chained ledger mirrored to a 4 KiB binary WAL slab, signed artifacts, credential redaction",
    observability: "process traces, resource usage, ledger verification, signed memory hashes, NVMe slab/WAL/KV telemetry",
    components: listComponents().length,
    workflows: listWorkflows().length,
  };
}
