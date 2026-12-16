# agent/: the agent runtime

Threads of messages, a job for each message, the turn loop, approvals, recovery and skills. Built
to the "Agent runtime" contract in `docs/INTERFACES.md` and section 4.4 of `docs/DESIGN.md`.

```js
import { createRuntime } from "./agent/index.mjs";
const runtime = createRuntime({ engineFor, skillsDir, workspace, allowSkills: [] });
runtime.recover();                                   // once, at start
const { threadId, messageId, jobId } = runtime.postMessage({ agent: "duet", text: "hello" });
runtime.events.on("event", (e) => { /* message | text | job | approval | tool */ });
```

| Function | What it does |
|---|---|
| `postMessage({ threadId?, agent, text, actor = "operator", kind = "reply" })` | Stores the message (creating the thread), queues a job, starts the agent's queue. `kind: "task"` gives 12 rounds instead of 6 |
| `listThreads()`, `getThread(id)` | `getThread` returns `{ id, agent, title, messages: [...] }` |
| `listJobs({ status? })`, `getJob(id)` | `getJob` includes the checkpoint, the pending call and the approval id |
| `cancelJob(id)` | Cancels a queued, waiting or running job; a running job's engine call is aborted through its `AbortSignal` |
| `onApprovalDecided(approvalId)` | Call after the owner decides. Approved: the same call is made again with that approval id and the loop continues. Denied, expired or missing: the model is told the owner did not allow it, and the loop continues |
| `recover()` | A job left `running` goes to `review` and is never replayed; a job waiting on an approval keeps waiting (or continues, when the owner decided while the system was down); queued jobs run |
| `idle()` | Resolves when no job is running in this runtime (tests, shutdown) |
| `skills`, `reloadSkills()` | The skill catalogue and its refusals |

## Files

| File | Contents |
|---|---|
| `index.mjs` | `createRuntime`: per-agent queues, job execution, approvals, recovery, cancel, events |
| `loop.mjs` | The turn loop and its limits; the context budget |
| `store.mjs` | Tables `threads`, `thread_messages`, `jobs`; every write in one transaction with its ledger record |
| `prompt.mjs` | The system prompt |
| `skills.mjs` | SKILL.md loading, the catalogue, `@name`, `read_skill`, aliases and suggestions |
| `skillguard.mjs` | The skill guard (Hermes Agent's patterns, MIT, Nous Research) |

## The rules it keeps

- **One gate.** Every tool call a model asks for is `callTool(name, args, { actor: agentId, approvalId? })`.
  The agent is offered only the tools its `defaultTools` lists; anything else is denied by the core.
- **Limits** (from Fraymus Ultimate's Duet and agent loop): 6 tool rounds for a reply, 12 for a task,
  then one final model call with no tools. At most 24 tool calls per job: calls past the budget are
  not run, the model is told, and the final call follows. Tool results are cut to 4,000 characters
  (a `read_skill` result to 32 KiB, the skill budget). Before every model call, when the prompt would
  exceed the context budget (24,000 tokens estimated at four characters each, `limits.contextTokens`),
  the oldest tool results become one-line stubs, then the newest is cut.
- **Repeated calls.** A call identical to one already made in the job (same tool, same canonical
  arguments) is not run again; the model is told to use the earlier result.
- **Approvals.** A call the gate sends to the owner suspends the job: `waiting_approval`, holding the
  approval id, the pending call, the rest of that round's calls, and the checkpoint. An `approval`
  event is emitted. Nothing is held open in memory, so a restart loses nothing.
- **Refusals** (`tool/refused`), **capability denials**, unknown tools, invalid arguments and tool
  errors reach the model as the tool's result, so it can say what it could not do.
- **Engine errors.** An engine `done` with `stop: "error"` (or a throw) fails the job; the error is in
  the job and in the ledger record of the transition.
- **One job at a time per agent**, oldest first; different agents run side by side. A job waiting on
  the owner does not hold its agent's turn; when the owner decides it is queued again.
- **Ledger.** Every message (`agent.message`, with the text's SHA-256 and length), every job state
  change (`agent.job`, from and to), each checkpoint (`agent.job.checkpoint`), every skill loaded
  (`agent.skill.load`) or refused (`agent.skill.refused`), and each recovery (`agent.recover`).

Job states: `queued`, `running`, `waiting_approval`, `review`, `completed`, `failed`, `cancelled`.
A `review` job can only be cancelled; deciding what to do with it is the owner's.

## Skills

`skillsDir` holds SKILL.md folders, directly or one or two levels down (`skills/fraymus/<name>`,
`skills/hermes/<name>`). A skill's frontmatter `name` must equal its folder name (lowercase
kebab-case); a symbolic link (folder or file), a SKILL.md over 1 MB, or a second skill with a name
already taken is refused. Before a skill is catalogued, every file in its folder is scanned by the
skill guard; a critical or high match refuses it (reported in `runtime.skills.refused` and on the
ledger) unless the owner lists the name in `allowSkills`. A skill whose SKILL.md changed on disk is
scanned again before it is read.

- The catalogue (`- name: description`, one line each) is in every system prompt.
- `@name` in the message a job answers loads that skill's text into the system prompt before the
  first model call (32 KiB for all mentions together; one that does not fit is refused whole, and a
  refused skill is reported as not loaded). Mentions inside code, block quotes, quotes, e-mail
  addresses and paths do not count.
- `read_skill` is a core tool (`effect: "read"`) registered with `defineOSTool`; an agent has it only
  when its `defaultTools` lists `read_skill`. It resolves aliases (`notes` to `obsidian`, `video` to
  `video-creation`, ...) and suggests the closest names for an unknown one.

The bundled skills and where they come from: `skills/fraymus/CHANGES.md`, `skills/hermes/NOTICE`,
`skills/hermes/SELECTION.md`.

## Not done here

- The contract's "unless its pending step is idempotent" for recovery: by the owner's rule a job left
  running always goes to review, idempotent or not.
- Profiles (persona and tool filter per Fraymus' duet, dot, grok, claude) and model-digest pinning
  are not part of this module yet.
