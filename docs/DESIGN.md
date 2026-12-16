# Omni Fraymus OS: design

Omni Fraymus OS is an offline-first knowledge, education and agent server. It does what Fraymus
Ultimate does (an offline library, maps, courses, a local AI assistant, agent jobs and media), on
the foundation built in the agentic-os-v1 trunk: one signed record of everything, approvals bound
to exact arguments, and verdicts that earn autonomy.

## 1. Where it comes from

| Source | What it gives | How it is used |
|---|---|---|
| **Fraymus Ultimate** (owner, Apache-2.0, modified Project NOMAD) | The product: library (Kiwix), maps and place answers, courses (Kolibri), RAG with a time limit and library fallback, grounded quotes, Duet jobs, workspace skills, media tools, sandboxes, the side stacks | Behaviour is kept. Pure code is ported (place lookup, PMTiles reader, grounded quotes, SSRF guard, video limits). Its weak points (below) are designed out |
| **agentic-os-v1 trunk** (owner) at the end of phases A and B | Signed hash-chained ledger, binary mirror with reconciliation and sealed archives, exact-argument approvals, scheduler with recovery, typed tools, MCP gateway, agent keys, signed bus, agency gate and cert ladder, WASM capsules, composer | Becomes `core/`, unchanged in behaviour |
| **Fraymus Ouroboros** (owner) | Owner-bound approvals recorded before dispatch, idempotency keys, action budgets, interrupted steps go to review instead of replay, model-digest pinning | Design rules for the agent runtime |
| **kwant** (AGPL; behaviour only, no code) | Approval modes, a fail-closed risk classifier, always-ask floors, routines, the inbox, checks that only the system can pass | Built independently from `KWANT-INTO-TRUNK.md` |
| **Hermes Agent** (MIT) | A full engine (providers, tools, gateway to chat platforms), the SKILL.md format, dangerous-command and skill-scan pattern lists | Connected as an engine over ACP; skills and pattern lists adapted with Nous Research's notice |
| **scott-operating-system** (owner) | Signed receipts with Merkle proofs, verified offline by one file | Receipt export for jobs and evidence |
| **fraymus-personas** (owner) | Living memory: episodes, sleep consolidation, composer rules | Agent memory for personas (later release) |

## 2. Fraymus Ultimate's weak points, and what replaces them

From the code-level inventory of Fraymus Ultimate at `0cd5dbf`:

| In Fraymus Ultimate | Here |
|---|---|
| The admin listens on 0.0.0.0:8080 with no authentication; settings, Docker installs, `/v1/chat/completions` and voice are open to the LAN | Listens on 127.0.0.1 by default. Every route needs the owner's session or a scoped token. Binding to the LAN is an explicit setting that refuses to start without authentication configured |
| The approval nonce is served by an unauthenticated GET, so anyone who can reach the page can approve | Approvals are decided only by an authenticated owner session, are bound to the exact arguments by hash, and are single use |
| Chat ("Maestro") runs the same tools as Duet with no approval, including `run_shell` | One gate for every path: chat, jobs, routines, MCP callers and engines all call tools through `callTool` |
| The decision is written to a JSON file and the receipt a moment later; arguments are not re-hashed at invocation | The call, the decision and the result are ledger records. A call record is durable before the tool runs. Approvals compare the argument hash at invocation |
| Receipt chains are unsigned SHA-256 files the sandbox can rewrite | One Ed25519-signed, hash-chained ledger, mirrored, reconciled at boot, sealed into signed archives |
| The scheduler timer runs model-registered `shell=True` jobs every minute with network access and the tokens, without approval | Routines run as processes whose every tool call goes through the gate. A routine that needs a high-risk tool asks, every time, unless a grant covers it |
| An interrupted job round is replayed on restart | An interrupted step goes to review (Ouroboros' rule); only steps marked idempotent are retried |
| "ECS" is a dry-run catalogue; "Council 008-G" checks self-reported booleans; several Mirror skills are stubs | Not carried over as such. Verdicts come from checks the system runs itself, with negative controls |
| Side stacks (LiteLLM, Crawl4AI, Browserless, pgvector tables) stood up but unused | Only services the code uses are in the default stack; others are optional profiles, listed honestly |
| CI builds but runs no tests | CI runs the whole test suite |

## 3. Architecture

```
                 browser (owner)        outside agents (MCP, scoped tokens)
                       │                          │
                ┌──────▼──────────────────────────▼──────┐
                │ server/  HTTP + SSE + MCP, auth, CSRF  │
                └──────┬─────────────────────────────────┘
                       │ every action is a tool call
   ┌───────────────────▼────────────────────────────────────────────┐
   │ core/  callTool: validate → grants → mode/classifier/floors →  │
   │        approval (exact args) → ledger call record → run →      │
   │        ledger result record                                     │
   │        ledger · mirror slab · archives · reconcile · scheduler │
   │        identity · verdicts · cert ladder · capsules · composer │
   └──┬──────────┬───────────┬──────────┬───────────┬───────────┬───┘
      │          │           │          │           │           │
   agent/     library/   knowledge/   tools/     routines/    checks/
   turns,     kiwix,     embed,       web, browse, schedules   board,
   threads,   places,    vectors,     sandbox,    as          checks,
   jobs       quotes     retrieval    media, mcp  processes   verdicts
      │
   engines/  ollama · openai-compatible · anthropic · hermes (ACP)
```

- **One process, one store.** Node 24 or newer, no npm dependencies in the core. SQLite (`node:sqlite`)
  holds tables that are projections of the ledger; the slab holds the binary mirror.
- **Heavy services stay separate containers**, as in Fraymus Ultimate: Kiwix, Ollama, SearXNG, the
  browse proxy, voice, ComfyUI, Kolibri. The system reaches them over HTTP on a private network.
- **Every action is a tool call.** The HTTP routes, the chat, jobs, routines and outside agents all
  act through `callTool`. There is no second path that skips the gate.

## 4. The subsystems

### 4.1 core (from the trunk)

Unchanged from phases A and B: ledger, mirror and reconciliation, sealed archives, approvals,
scheduler and recovery, identity, bus, agency gate, lineage, capsules, composer, transmuter,
memory, registry, cards, evidence, privacy, typed tools.

### 4.2 control

Built on the core's approvals (kwant packages 36 to 38, written independently):

- **Modes** per agent: `plan` (read tools only), `ask` (every call asks), `smart` (only risky calls
  ask), `auto` (nothing asks except floors). The mode an agent may use is capped by its cert level.
- **Classifier**, fail-closed: a tool's declared effect class, plus for shell the parsed command,
  for files the resolved path, for fetches the resolved address. Anything not understood asks.
  Hermes' dangerous-command patterns are adapted into the shell rules.
- **Floors** that ignore every mode and grant: spending money, pushing or deploying, deleting
  outside the workspace, writing secrets, publishing anything outside the machine.
- **Grants**: "always allow" for a non-floor key, stored as ledger records, revocable. A key is a
  tool name, a host, or one exact shell command (its words, every flag and argument). There are no
  patterns: a command containing quoting-sensitive characters (`* ? [ ] ~ #`), shell operators, or
  a shell, interpreter, `rm` or privilege wrapper as its program gets no key and cannot be granted.
  Grants apply in smart mode only.
- **Paths**: resolved with symlinks followed, then checked. Network (UNC) paths, device paths
  (`\\.\`, `\\?\`, `//./`), 8.3 short names and NUL bytes are refused outright. The workspace is
  checked before the home folder, so a workspace inside the home works; the rest of the home
  (keys, database, logs) is refused to every agent.
- **Waiting**: a call that asks puts its job in `waiting_approval`; the owner's decision continues
  it (approved: that exact call runs once; denied or expired: the model is told it did not run).
  A sweep continues jobs whose approval expired while nobody was looking.

### 4.3 engines

One interface: a turn in (messages, tools offered), events out (text, tool calls, usage, done).
The engine never runs a tool itself; it asks the agent runtime, which calls `callTool`.

- `ollama` and `openai-compatible` (Ollama's `/api/chat` and any `/v1/chat/completions`, including
  LiteLLM and llama-server).
- `anthropic` (Messages API).
- `hermes` (ACP over stdio): Hermes runs as a child process with its own tools disabled and this
  system's tools offered to it over MCP, so every tool call it makes is gated and recorded. Hermes
  is never run without that path: embedded with no way to ask, it approves dangerous commands on its
  own.
- **Accounts and failover**: several accounts per engine with an order; quota errors move a turn to
  the next account only if nothing visible happened yet; reset times are recorded.
- **Model pinning** (from Ouroboros): the model's digest is recorded with each turn; a changed digest
  is reported, and a job that pinned one refuses to continue on another.

### 4.4 agent

- **Threads** of messages; each message to an agent becomes a **job** (a core process).
- **The turn loop**: rounds capped (6 for a reply, 12 for a task), calls capped (24 per job), tool
  results cut to a budget, old results shortened when the context fills, one final call with no
  tools after the last round.
- **Recovery**: a job interrupted by a stop goes to review; it is never replayed, because what its
  running step had already done is not known.
- **Profiles**: a profile is a persona and a tool filter (Fraymus' duet, dot, grok, claude), within
  the agent's mode.
- **Skills**: SKILL.md folders (Fraymus and Hermes use the same shape). The catalogue goes into the
  prompt; `@name` loads a skill; `read_skill` loads one on demand. Imported skills are scanned
  against Hermes' skill-guard patterns and refused on a match unless the owner allows them.

### 4.5 library

- **Kiwix**: list books, full-text search, fetch a page, extract readable text.
- **Places**: "where is" and "how far is" answered from local PMTiles and Wikipedia coordinates,
  with distance and bearing (Fraymus' reader, ported).
- **Grounded quotes**: a source is marked quoted only for a shared run of words or a specific number
  (Fraymus' rules, ported). No model call.

### 4.6 knowledge

- **Ingest**: documents split into chunks, embedded by the configured embedding model, stored in
  SQLite as int8 vectors with a scale (no Qdrant needed for an owner-sized collection).
- **Retrieval** with a hard time limit (8 s) and a back-off after repeated slow searches; when
  nothing survives, the library is searched instead and the page is cited.
- **Embedder fingerprint**: the embedding model's output on a probe sentence is recorded; a
  different embedder is refused until the owner re-indexes or confirms.
- Unlike Fraymus Ultimate, retrieval and the library fallback also run when tools are on.

### 4.7 tools

| Tool | Effect | Default gate |
|---|---|---|
| `query_knowledge`, `library_search`, `library_page`, `place_lookup` | read | none |
| `web_search` (SearXNG) | read, leaves the machine | asks unless allowed |
| `browse_url` (SSRF-pinned, ported) | read, leaves the machine | asks unless allowed |
| `run_python`, `run_shell` (Docker, no network, read-only root, limits) | write | classifier |
| `render_video` (FFmpeg, Fraymus' limits, ffprobe check) | write | none inside the media folder |
| `generate_image` (ComfyUI) | model | smart |
| `speak`, `transcribe` (voice service) | model | none |
| `mcp__<server>__<tool>` | per the server's declaration | asks unless declared read-only |

### 4.8 routines, inbox and checks

- **Routines**: schedules as data (once, daily, weekly, interval, cron) with time zones. A run is a
  job. Agents may create routines; each creation is recorded with an Undo.
- **Inbox**: what waits on the owner (approvals, questions), what finished, what failed, built from
  the ledger.
- **Checks**: command, HTTP, file exists, file contains, file hash, peer review, owner. The system
  runs them; a result is a signed verdict; a task is verified only when its checks pass and one is
  not by the agent that did the work.

### 4.9 server and UI

- **Auth**: at first start an owner key is generated and a one-time launch link printed; the link
  sets an HttpOnly, SameSite=Strict cookie. Mutations need an Origin match. Outside agents use
  scoped, revocable tokens and can never approve.
- **API**: JSON over HTTP; events over SSE.
- **MCP**: the core's gateway, with scoped tokens.
- **UI**: a static web app served by the system: chat with sources, approvals, inbox, library
  search, ledger and evidence viewer, settings. No build step.

### 4.10 stacks

Docker compose files for the services the code uses: Kiwix, Ollama, SearXNG, browse, voice,
ComfyUI relay. Fraymus Ultimate's side stacks (spine, media, supply, train) are carried as optional
profiles and labelled as such.

## 5. Release 1 (what this push contains)

Release 1 is the foundation and the vertical slice that proves it end to end, each part tested:

1. `core/` from the trunk, with its tests.
2. `server/` with owner authentication and the UI shell.
3. `control/`: modes, classifier, floors, grants.
4. `engines/`: Ollama and OpenAI-compatible, with a scripted engine for tests.
5. `agent/`: threads, jobs, the turn loop, recovery to review, skills.
6. `library/`: Kiwix client, places, grounded quotes.
7. `knowledge/`: ingest, vectors, retrieval with time limit and library fallback.
8. `tools/`: knowledge, library, web search, browse, sandbox, render_video, MCP client.
9. `routines/` and the inbox.
10. Stacks and an install guide.

Later releases: Hermes over ACP, accounts and failover, checks and the board, media generation
beyond video rendering, Kolibri courses, maps tiles management, the Docker app catalogue, personas'
living memory, receipts export with Merkle proofs.
