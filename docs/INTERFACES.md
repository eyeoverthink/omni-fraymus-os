# Interfaces between the parts

Contracts the parts are built against. Each part has its own tests; these are the seams.

## Configuration

- Home folder: `OMNI_HOME` (falls back to `AGENTIC_OS_HOME`, then `./.runtime`). The core's
  SQLite database, slab, archive and keys live there.
- Settings: one JSON object in the core's key-value table, read with
  `kvGet("omni.settings", {})` from `core/store.mjs` and written only through the owner's
  settings route. Shape (every field optional):

```json
{
  "engines": { "default": { "kind": "ollama", "baseUrl": "http://127.0.0.1:11434", "model": "qwen3:8b" } },
  "agentEngines": { "<agentId>": "default" },
  "kiwix": { "baseUrl": "http://127.0.0.1:8090" },
  "maps": { "dir": "<path to pmtiles folder>" },
  "knowledge": { "embedder": { "kind": "ollama", "baseUrl": "http://127.0.0.1:11434", "model": "nomic-embed-text:v1.5" } },
  "searxng": { "baseUrl": "http://127.0.0.1:8888" },
  "sandbox": { "image": "fraymus-sandbox:tools", "pythonImage": "python:3-slim", "networks": [] },
  "media": { "dir": "<path>" },
  "mcpServers": [ { "name": "hindsight", "url": "http://127.0.0.1:8890/mcp", "allow": ["recall"], "readOnly": ["recall"] } ],
  "workspace": "<absolute path of the agents' workspace>"
}
```

## Tools (`tools/register.mjs`)

`registerOmniTools({ settings })` defines these with `defineOSTool` from `core/kernel.mjs`, each
calling into `library/`, `knowledge/` or `tools/`. Every call goes through the gate.

| Name | Effect | Input |
|---|---|---|
| `library_search` | read | `{ query, limit? }` |
| `library_page` | read | `{ book, path }` |
| `place_lookup` | read | `{ question }` |
| `query_knowledge` | read | `{ query, limit? }`: knowledge retrieval with the library fallback |
| `knowledge_ingest` | write (its path is read) | `{ title, text }` or `{ path }` (.txt, .md, .html, judged by the path rules again after links are resolved; secret-looking content refused) |
| `web_search` | external | `{ query }` |
| `browse_url` | external | `{ url }` |
| `run_shell` | write | `{ command }` (30 s limit) |
| `run_python` | write | `{ code }` (20 s limit) |
| `render_video` | write | Fraymus' shot list |
| `mcp__<server>__<tool>` | read when declared read-only, otherwise external | the server's schema |

## Agent runtime (`agent/`)

```js
import { createRuntime } from "./agent/index.mjs";
const runtime = createRuntime({ engineFor, skillsDir, workspace });
```

- `engineFor(agentId)` returns an engine (see `engines/engine.mjs`) for that agent.
- `runtime.postMessage({ threadId?, agent, text, actor = "operator" })` →
  `{ threadId, messageId, jobId }`. Creates the thread if needed, stores the message, queues a job.
- `runtime.listThreads()`, `runtime.getThread(id)` → `{ id, agent, title, messages: [...] }`.
- `runtime.listJobs({ status? })`, `runtime.getJob(id)`, `runtime.cancelJob(id)`.
- `runtime.onApprovalDecided(approvalId)`: the server calls this after the owner decides; a job
  waiting on that approval continues (approved: the same call runs with the approval id; denied:
  the model is told the owner said no).
- `runtime.recover()`: at start; a job left running goes to `review` and is never replayed; a job
  waiting on an approval keeps waiting; queued jobs run.
- `runtime.events`: an EventEmitter emitting `"event"` with
  `{ type: "message" | "text" | "job" | "approval" | "tool", threadId, jobId, ... }`.
- Storage: tables in the core database (`threads`, `thread_messages`, `jobs`; `messages` is the
  core bus's signed agent-to-agent mail); every message and every
  job transition is also a ledger record.
- Tools offered to a model: the core's `listTools()`, filtered by the agent's `defaultTools`.
  Calls go through `callTool(name, args, { actor: agentId, approvalId })` only.
- Skills: `SKILL.md` folders under `skillsDir`; the catalogue (name and description) goes in the
  system prompt, `@name` in the latest owner message loads a skill, and a `read_skill` tool loads
  one on demand.

## Server (`server/`)

```js
import { createServer } from "./server/app.mjs";
const server = createServer({ runtime, settings });
server.listen(port, "127.0.0.1");
```

- Owner authentication: an owner key in `<home>/owner.key`, created at first start; a one-time
  launch link `/launch?token=…` sets an HttpOnly, SameSite=Strict cookie; every `/api` route and
  every page needs it, except `/health` and `/launch`. Mutations also need a matching `Origin`.
- Binding to anything other than loopback refuses to start unless `OMNI_ALLOW_LAN=1`.
- Routes call the runtime and `callTool` as `operator` (the owner acting in person), except where
  noted. Events are sent over `/api/events` (SSE).
