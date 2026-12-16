// A stand-in for the agent runtime when agent/index.mjs is not installed.
// It implements the runtime contract (docs/INTERFACES.md) with no threads and
// no jobs, and refuses chat with a clear message instead of pretending.

import { EventEmitter } from "node:events";

export function createMinimalRuntime({ reason = "the agent runtime (agent/index.mjs) is not installed in this build" } = {}) {
  const unavailable = () => Object.assign(new Error(`Chat is not available: ${reason}.`), { code: "runtime/unavailable", status: 503 });
  return {
    minimal: true,
    reason,
    events: new EventEmitter(),
    async postMessage() { throw unavailable(); },
    async listThreads() { return []; },
    async getThread() { return null; },
    async listJobs() { return []; },
    async getJob() { return null; },
    async cancelJob() { throw unavailable(); },
    async onApprovalDecided() { /* no job can be waiting */ },
    async recover() { return { recovered: 0, minimal: true }; },
  };
}
