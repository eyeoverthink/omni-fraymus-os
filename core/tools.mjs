import { actorCan, defineOSTool, getTool } from "./kernel.mjs";
import { t } from "./schema.mjs";
import { bootKernel, bootStatus, architectureSummary } from "./boot.mjs";
import { registerAgent, listAgents, getAgent } from "./agents.mjs";
import { submitProcess, listProcesses, getProcess, cancelProcess, waitForProcess } from "./scheduler.mjs";
import { remember, listMemory, searchMemory, getMemory } from "./memory.mjs";
import { registerArtifact, listArtifacts, getArtifact, verifyArtifact } from "./registry.mjs";
import { registerComponent, listComponents, registerWorkflow, listWorkflows, getWorkflow, runWorkflow } from "./composer.mjs";
import { transmute } from "./transmuter.mjs";
import { verify as verifyLedger, list as listLedger } from "./ledger.mjs";
import { nvmeStatus, kvWrite, kvRead, prefetchWeights, verifyWal } from "./nvme.mjs";
import { classifyPrivacy } from "./privacy.mjs";
import { requestApproval, decideApproval, listApprovals, outboxEnqueue, listOutbox } from "./approvals.mjs";
import { exportAgentCard, importAgentCard } from "./cards.mjs";
import { captureEvidence, verifyEvidence } from "./evidence.mjs";

const id = t.id();
const optionalId = t.optional(t.id());
const limit = t.optional(t.integer({ min: 1, max: 500 }));
const actor = t.optional(t.id());
const anyObject = t.record(t.any());

const privilegedActor = (actor) => ["operator", "kernel"].includes(actor);

// The one rule for anything that creates or changes an agent, whichever tool
// carries it: only the operator and the kernel may register another agent or
// change what an agent is allowed to do.
function assertMayRegister(actor, agent) {
  if (privilegedActor(actor)) return;
  if (agent?.id !== actor) throw Error(`Actor ${actor} cannot register or update ${agent?.id}`);
  const existing = getAgent(actor);
  for (const key of ["defaultTools", "capabilities"]) {
    const before = existing?.[key];
    const after = agent[key];
    if (JSON.stringify(before ?? undefined) !== JSON.stringify(after ?? undefined))
      throw Error(`Actor ${actor} cannot change its own ${key}; privilege changes require operator mediation`);
  }
}
function bindActingAgent(input, context) {
  if (privilegedActor(context.actor)) return input;
  if (input.agent && input.agent !== context.actor) throw Error(`Actor ${context.actor} cannot act as ${input.agent}`);
  return { ...input, agent: context.actor };
}

export function registerCoreTools() {
  if (getTool("os_boot")) return;

  defineOSTool({
    name: "os_boot",
    description: "Boot the local agentic OS kernel and return signed ledger, resource, and subsystem status.",
    effect: "idempotent",
    inputSchema: t.object({}),
    execute: async () => bootKernel(),
  });

  defineOSTool({
    name: "os_status",
    description: "Read kernel, process, storage, registry, ledger, and architecture status.",
    effect: "read",
    inputSchema: t.object({ architecture: t.optional(t.boolean()) }),
    execute: async ({ architecture = false }) => architecture ? architectureSummary() : bootStatus(),
  });

  defineOSTool({
    name: "agent_register",
    description: "Register or update an OS agent identity and capability manifest.",
    effect: "write",
    inputSchema: t.object({
      agent: t.object({
        id,
        role: t.string({ min: 1, max: 300 }),
        description: t.optional(t.string({ max: 4000 })),
        capabilities: t.optional(t.array(t.string({ max: 100 }), { max: 64 })),
        status: t.optional(t.string({ max: 100 })),
      }, { strict: false }),
    }),
    execute: async ({ agent }, context) => {
      assertMayRegister(context.actor, agent);
      return registerAgent(agent);
    },
  });

  defineOSTool({
    name: "agent_list",
    description: "List registered OS agents.",
    effect: "read",
    inputSchema: t.object({ limit, id: optionalId }),
    execute: async (input) => input.id ? getAgent(input.id) : listAgents({ limit: input.limit }),
  });


  defineOSTool({
    name: "agent_card_export",
    description: "Export a registered agent as a portable schema-validated agent card with a deterministic hash.",
    effect: "read",
    inputSchema: t.object({ id, version: t.optional(t.string({ min: 1, max: 100 })) }),
    execute: async ({ id, version }) => exportAgentCard(id, { version }),
  });

  defineOSTool({
    name: "agent_card_import",
    description: "Import a portable agent card, register the agent, and store the card as a signed immutable registry artifact.",
    effect: "write",
    inputSchema: t.object({ card: t.record(t.any()) }),
    execute: async ({ card }, context) => {
      // A card is a registration by another route, so it passes the same check.
      assertMayRegister(context.actor, card);
      return importAgentCard(card, { actor: context.actor });
    },
  });


  defineOSTool({
    name: "evidence_capture",
    description: "Capture a signed immutable evidence-phase artifact recording runtime verification state and bounded operator claims.",
    effect: "write",
    inputSchema: t.object({
      phase: t.id(),
      version: t.optional(t.string({ min: 1, max: 100 })),
      title: t.string({ min: 1, max: 240 }),
      claims: t.optional(t.array(t.string({ min: 1, max: 2000 }), { max: 64 })),
      measurements: t.optional(anyObject),
    }),
    execute: async (input, context) => captureEvidence(input, { actor: context.actor }),
  });

  defineOSTool({
    name: "evidence_verify",
    description: "Verify the hash and signature of a stored evidence-phase artifact.",
    effect: "read",
    inputSchema: t.object({ phase: t.id(), version: t.optional(t.string({ min: 1, max: 100 })) }),
    execute: async ({ phase, version }) => verifyEvidence(phase, version),
  });

  defineOSTool({
    name: "process_submit",
    description: "Submit a durable bounded task to the OS process scheduler.",
    effect: "write",
    inputSchema: t.object({
      kind: t.enum(["support-diagnosis", "completion-plan", "reverse-engineering-intake", "custom", "workflow.run"]),
      agent: optionalId,
      payload: t.optional(t.any()),
      priority: t.optional(t.integer({ min: 0, max: 100 })),
    }),
    execute: async (input, context) => {
      const bound = bindActingAgent(input, context);
      if (bound.kind === "workflow.run" && !actorCan(bound.agent, "workflow_run"))
        throw Error(`Actor ${bound.agent} lacks capability for workflow.run processes`);
      return submitProcess(bound);
    },
  });

  defineOSTool({
    name: "process_list",
    description: "List durable OS processes, optionally filtered by status or agent.",
    effect: "read",
    inputSchema: t.object({ limit, status: t.optional(t.string({ max: 40 })), agent: optionalId, id: t.optional(t.string({ min: 1, max: 100 })) }),
    execute: async (input) => input.id ? getProcess(input.id) : listProcesses(input),
  });

  defineOSTool({
    name: "process_cancel",
    description: "Cancel a queued OS process. Running processes are refused by the first-cut scheduler.",
    effect: "idempotent",
    inputSchema: t.object({ id: t.string({ min: 1, max: 100 }), actor }),
    execute: async ({ id }, context) => cancelProcess(id, context.actor),
  });

  defineOSTool({
    name: "process_wait",
    description: "Wait briefly for a process to leave the queued/running states and return its durable row.",
    effect: "read",
    inputSchema: t.object({ id: t.string({ min: 1, max: 100 }), timeoutMs: t.optional(t.integer({ min: 1, max: 30000 })) }),
    execute: async ({ id, timeoutMs }) => waitForProcess(id, timeoutMs),
  });

  defineOSTool({
    name: "memory_write",
    description: "Write bounded non-secret agent memory with a content hash and ledger receipt.",
    effect: "write",
    inputSchema: t.object({
      agent: optionalId,
      kind: t.optional(t.string({ min: 1, max: 80 })),
      content: t.string({ min: 1, max: 32768 }),
      metadata: t.optional(anyObject),
    }),
    execute: async (input, context) => remember(bindActingAgent(input, context)),
  });

  defineOSTool({
    name: "memory_search",
    description: "Search or list agent memory without exposing secret-like stored content.",
    effect: "read",
    inputSchema: t.object({ query: t.optional(t.string({ max: 500 })), agent: optionalId, kind: t.optional(t.string({ max: 80 })), id: t.optional(t.string({ min: 1, max: 100 })), limit }),
    // an agent reads its own memory only; the owner and the kernel read everyone's
    execute: async (input, context) => {
      const bound = privilegedActor(context.actor) ? input : { ...input, agent: context.actor };
      if (bound.id) {
        const row = getMemory(bound.id);
        return row && (privilegedActor(context.actor) || row.agent === context.actor) ? row : null;
      }
      return bound.query ? searchMemory(bound) : listMemory(bound);
    },
  });

  defineOSTool({
    name: "artifact_register",
    description: "Register a signed immutable artifact manifest in the OS registry.",
    effect: "write",
    inputSchema: t.object({
      kind: t.string({ min: 1, max: 100 }),
      name: t.string({ min: 1, max: 100 }),
      version: t.string({ min: 1, max: 100 }),
      manifest: t.record(t.any()),
      status: t.optional(t.string({ max: 40 })),
    }),
    execute: async (input, context) => registerArtifact({ ...input, actor: context.actor }),
  });

  defineOSTool({
    name: "artifact_list",
    description: "List or fetch signed registry artifacts.",
    effect: "read",
    inputSchema: t.object({ kind: t.optional(t.string({ max: 100 })), name: t.optional(t.string({ max: 100 })), version: t.optional(t.string({ max: 100 })), limit }),
    execute: async (input) => input.name && input.version ? getArtifact(input.name, input.version) : listArtifacts(input),
  });

  defineOSTool({
    name: "artifact_verify",
    description: "Verify artifact content hash and Ed25519 registry signature.",
    effect: "read",
    inputSchema: t.object({ name: t.string({ min: 1, max: 100 }), version: t.optional(t.string({ max: 100 })) }),
    execute: async (input) => verifyArtifact(input.name, input.version),
  });

  defineOSTool({
    name: "component_register",
    description: "Register a typed deterministic component for composable OS programs.",
    effect: "write",
    inputSchema: t.object({ name: t.string({ min: 1, max: 100 }), version: t.optional(t.string({ min: 1, max: 100 })), manifest: t.record(t.any()) }),
    execute: async (input) => registerComponent(input),
  });

  defineOSTool({
    name: "component_list",
    description: "List registered typed components.",
    effect: "read",
    inputSchema: t.object({}),
    execute: async () => listComponents(),
  });

  defineOSTool({
    name: "workflow_register",
    description: "Validate, type-check, rehearse with a sample, and persist a component chain.",
    effect: "write",
    inputSchema: t.object({ name: t.string({ min: 1, max: 100 }), agent: optionalId, chain: t.array(t.any(), { min: 1, max: 64 }), sampleInput: t.optional(t.any()) }),
    execute: async (input, context) => registerWorkflow(bindActingAgent(input, context)),
  });

  defineOSTool({
    name: "workflow_list",
    description: "List or fetch persistent typed workflows.",
    effect: "read",
    inputSchema: t.object({ limit, id: t.optional(t.string({ min: 1, max: 120 })) }),
    execute: async (input) => input.id ? getWorkflow(input.id) : listWorkflows(input),
  });

  defineOSTool({
    name: "workflow_run",
    description: "Run a persistent typed workflow and append a ledger receipt.",
    effect: "write",
    inputSchema: t.object({ workflow: t.string({ min: 1, max: 120 }), input: t.optional(t.any()) }),
    execute: async ({ workflow, input }, context) => runWorkflow(workflow, input, { actor: context.actor }),
  });

  defineOSTool({
    name: "transmuter_transmute",
    description: "Compile the bounded arithmetic DSL into reasoning IR, semantic fingerprint, eval, JS, Python, C, WAT, Modelfile, and natural-language forms with honest verification status.",
    effect: "read",
    inputSchema: t.object({ source: t.string({ min: 1, max: 65536 }), targets: t.optional(t.array(t.enum(["eval", "js", "python", "c", "wat", "modelfile", "natural"]), { min: 1, max: 7 })) }),
    execute: async ({ source, targets }) => transmute(source, targets),
  });


  defineOSTool({
    name: "nvme_status",
    description: "Read the file-backed 4 KiB slab layout, binary WAL verification, KV ring cursor, prefetch cache, and honest native-NVMe limitations.",
    effect: "read",
    inputSchema: t.object({}),
    execute: async () => nvmeStatus(),
  });

  defineOSTool({
    name: "nvme_kv_write",
    description: "Write a bounded non-secret KV-cache payload into one paged slot of the slab KV ring and append a WAL receipt.",
    effect: "write",
    inputSchema: t.object({ data: t.string({ min: 1, max: 262080 }), actor }),
    execute: async ({ data }, context) => kvWrite(data, context.actor),
  });

  defineOSTool({
    name: "nvme_kv_read",
    description: "Read and hash-verify one KV-cache slot from the slab ring.",
    effect: "read",
    inputSchema: t.object({ slot: t.integer({ min: 0, max: 15 }) }),
    execute: async ({ slot }) => kvRead(slot),
  });

  defineOSTool({
    name: "nvme_prefetch",
    description: "Perform explicit page-aligned reads from the weights/n-gram slab into the small resident page cache and append a WAL receipt.",
    effect: "write",
    inputSchema: t.object({ offset: t.optional(t.integer({ min: 0, max: 1023 })), pages: t.optional(t.integer({ min: 1, max: 64 })) }),
    execute: async (input, context) => prefetchWeights({ ...input, actor: context.actor }),
  });

  defineOSTool({
    name: "nvme_wal_verify",
    description: "Verify the binary 4 KiB NVMe WAL chain and optionally repair a torn trailing frame.",
    effect: "idempotent",
    inputSchema: t.object({ repair: t.optional(t.boolean()) }),
    // looking is the default; repairing (roll-forward, clearing a torn tail)
    // is asked for. This tool can never discard committed history.
    execute: async ({ repair = false }) => verifyWal({ repair }),
  });


  defineOSTool({
    name: "privacy_classify",
    description: "Classify content as public, private, or sealed using deterministic local privacy membrane rules.",
    effect: "read",
    inputSchema: t.object({ value: t.any() }),
    execute: async ({ value }) => classifyPrivacy(value),
  });

  defineOSTool({
    name: "approval_request",
    description: "Create a durable expiring high-stakes approval request. The requester cannot decide it.",
    recordsRequestOnly: true,
    effect: "write",
    inputSchema: t.object({ action: t.string({ min: 1, max: 100 }), actor: t.id(), payload: t.optional(anyObject), ttlMs: t.optional(t.integer({ min: 1000, max: 86400000 })) }),
    execute: async (input, context) => {
      if (!["operator", "kernel"].includes(context.actor)) {
        if (input.actor !== context.actor) throw Error("Cannot request approval for another agent");
        // an agent may ask in advance only for a call to one of its own tools, for a short time;
        // the card shows the call's real risk and floor, worked out by the gate's policy
        const name = /^tool\.([a-z][a-z0-9_]{1,63})$/.exec(input.action)?.[1];
        if (!name || !actorCan(context.actor, name)) throw Error("An agent may request approval only for a call to one of its own tools");
        if (name === "approval_decide" || name === "approval_request") throw Error("Approvals cannot be requested for approval tools");
        input = { ...input, ttlMs: Math.min(input.ttlMs ?? 3600000, 3600000) };
      }
      return requestApproval(input);
    },
  });

  defineOSTool({
    name: "approval_decide",
    description: "Approve or deny a pending high-stakes request. Self-approval and expired approvals are refused.",
    effect: "write",
    inputSchema: t.object({ id: t.string({ min: 1, max: 100 }), actor: t.id(), decision: t.enum(["approved", "denied"]), reason: t.optional(t.string({ max: 1000 })) }),
    execute: async (input, context) => decideApproval({ ...input, actor: context.actor }),
  });

  defineOSTool({
    name: "approval_list",
    description: "List durable high-stakes approval requests and decisions.",
    effect: "read",
    inputSchema: t.object({ status: t.optional(t.string({ max: 40 })), limit }),
    // an agent sees its own requests only
    execute: async (input, context) => {
      const rows = listApprovals(input);
      return privilegedActor(context.actor) ? rows : rows.filter((r) => r.actor === context.actor);
    },
  });

  defineOSTool({
    name: "outbox_enqueue",
    description: "Queue an external message draft without sending it. Requires approved high-stakes approval and refuses sealed content.",
    effect: "write",
    requiresApproval: true,
    inputSchema: t.object({ channel: t.string({ min: 1, max: 100 }), recipient: t.string({ min: 1, max: 300 }), subject: t.string({ min: 1, max: 300 }), body: t.string({ min: 1, max: 32768 }), approvalId: t.string({ min: 1, max: 100 }) }),
    execute: async (input, context) => outboxEnqueue({ ...input, actor: context.actor }),
  });

  defineOSTool({
    name: "outbox_list",
    description: "List queued external message drafts. Queueing is not delivery; no transport is configured by default.",
    effect: "read",
    inputSchema: t.object({ status: t.optional(t.string({ max: 60 })), limit }),
    execute: async (input) => listOutbox(input),
  });

  defineOSTool({
    name: "ledger_verify",
    description: "Verify the signed hash-chained OS audit ledger.",
    effect: "read",
    inputSchema: t.object({}),
    execute: async () => verifyLedger(),
  });

  defineOSTool({
    name: "ledger_list",
    description: "List signed ledger entries newest first.",
    effect: "read",
    inputSchema: t.object({ limit, kind: t.optional(t.string({ max: 80 })), before: t.optional(t.integer({ min: 0 })) }),
    execute: async (input) => listLedger(input),
  });
}

registerCoreTools();
