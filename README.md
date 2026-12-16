# Omni Fraymus OS

An offline-first knowledge, education and agent server. It answers from an offline library and your
own documents with citations, runs agents that do real work, and keeps one signed record of
everything any of them did.

Three rules hold everywhere:

1. **One record.** Every action is a signed, hash-chained ledger record, mirrored into a binary log,
   compared with it at every start, and sealed into signed archives when the log fills.
2. **One gate.** Every tool call by every agent (from chat, a background job, a routine, or an
   outside program over MCP) is decided by the same gate before it runs. There is no second path.
3. **Autonomy is earned.** What an agent may do without asking is capped by verdicts in the record,
   not by a setting: you mark its finished jobs verified or invalid. Publishing (pushes, package
   publishes, deploys) and calls to payment services always ask, whatever the agent has earned.

It is built from the owner's earlier work: **Fraymus Ultimate** (itself a modified Project NOMAD) for
the product, and the **agentic-os-v1** trunk for the record and the approvals. See
[docs/DESIGN.md](docs/DESIGN.md) for where each part comes from and why it changed.

## What it does

| Area | What works |
|---|---|
| Offline library | Search and read Kiwix books (Wikipedia and others); "where is" and "how far is" answered from offline maps (PMTiles) with distance and direction |
| Knowledge base | Add text, Markdown or HTML; search it with citations; when nothing matches in time (8 s), the library is searched instead and the page is cited; a different embedding model is refused until you re-index or confirm |
| Agents | Chat threads and background jobs; Ollama, OpenAI-compatible and Anthropic engines; 41 bundled skills (28 from Fraymus Ultimate, 13 from Hermes Agent), each scanned before loading; 34 load as shipped |
| Tools | Library, knowledge, web search (your own SearXNG), web pages (with private addresses refused), Python and shell in a Docker sandbox with no network, short videos with FFmpeg, and your MCP servers |
| Control | Modes plan / ask / smart / auto per agent, capped by its cert level; a shell classifier that asks about anything it cannot prove read-only; commands that are never allowed (deleting the system, formatting disks, shutting down); credential files and the system's own folder refused to every agent; grants for one exact command, a host or a tool, revocable |
| Routines | Schedules (once, interval, daily, weekly, cron, in your time zone); each run is an ordinary job through the gate |
| Record | Ledger, binary mirror, reconciliation, sealed archives, all verifiable from the Record screen |
| Access | Signs in only through a one-time link printed in the terminal; listens on 127.0.0.1 unless you allow the network; outside agents use scoped tokens and can never approve |

## Quick start

Needs **Node.js 24 or newer**. Docker and FFmpeg are optional (sandbox and video tools).

```sh
git clone https://github.com/eyeoverthink/omni-fraymus-os.git
cd omni-fraymus-os
npm start
```

The terminal prints a sign-in link; open it once. The link works for ten minutes; to get another:

```sh
node server/main.mjs launch-link
```

Then, in **Settings**, point it at your services. With Ollama already running:

```json
{
  "engines": { "default": { "kind": "ollama", "baseUrl": "http://127.0.0.1:11434", "model": "qwen3:8b" } },
  "knowledge": { "embedder": { "kind": "ollama", "baseUrl": "http://127.0.0.1:11434", "model": "nomic-embed-text:v1.5" } }
}
```

### The services

[stacks/compose.yml](stacks/compose.yml) runs the services the code uses, each bound to 127.0.0.1:

```sh
cd stacks
docker compose --profile library up -d    # Kiwix; put .zim files in stacks/data/zim
docker compose --profile ai up -d         # Ollama
./searxng/setup.sh && docker compose --profile web up -d   # SearXNG web search
docker build -t omni-sandbox:tools sandbox                  # the image for run_python and run_shell
```

and add `"kiwix": { "baseUrl": "http://127.0.0.1:8090" }`, `"searxng": { "baseUrl": "http://127.0.0.1:8888" }`,
`"sandbox": { "shellImage": "omni-sandbox:tools", "pythonImage": "omni-sandbox:tools" }` and
`"maps": { "dir": "<folder with .pmtiles>" }` to the settings. Every setting is described in
[docs/INTERFACES.md](docs/INTERFACES.md).

## How a tool call is decided

```
agent asks for a tool
  → is it in the agent's tool list?            no → refused, recorded
  → never-allowed command (rm -rf /, mkfs …)?  yes → refused, recorded
  → secret file or the system's own folder?    yes → refused, recorded
  → floor (publishing, payment services)?      yes → waits for you, whatever the mode
  → the agent's mode (capped by cert level):
      plan   reads only
      ask    every write or outside call waits for you
      smart  only risky calls wait; a grant covers one exact command, host or tool
      auto   runs (except floors)
  → a call that waits creates an approval for these exact arguments;
    you approve it once, and only that exact call runs, once
  → the call and its result are ledger records
```

A new agent has cert level 0, so it can use **plan** or **ask** only. When one of its jobs finishes,
mark it **verified** or **invalid**. Two verified jobs in a row allow **smart**, four allow **auto**;
one invalid sends it back to level 0. (Checks the system runs itself come in a later release.)

An agent can also ask you for an approval in advance, for a call to one of its own tools. The card
says the agent asked, and shows the call's real risk and floor as the gate would have judged it.

## Layout

| Folder | What is in it |
|---|---|
| `core/` | The record, approvals, gate, scheduler, identity, verdicts (from agentic-os-v1) |
| `control/` | The approval policy and the shell and path classifiers |
| `engines/` | Model engines |
| `agent/` | Threads, jobs, the turn loop, skills |
| `library/` | Kiwix client, places, PMTiles reader, grounded quotes |
| `knowledge/` | Embedding, int8 vector store in SQLite, retrieval |
| `tools/` | Tool implementations, and their registration as gated core tools |
| `routines/` | Schedules and the routine runner |
| `server/` | HTTP API, sign-in, the MCP endpoint for outside agents |
| `ui/` | The web app (no build step) |
| `skills/` | Bundled skills |
| `stacks/` | Compose file, SearXNG setup, sandbox image |

## Tests

```sh
npm test         # 379 tests: unit and integration, with fake services
npm run smoke    # starts the real entry point, signs in, checks the record
OMNI_LIVE_MODEL=qwen3:8b node tests/live/ollama.mjs   # a live run against your Ollama
```

The sandbox and video tests run for real when Docker and FFmpeg are installed, and say why they
skip when they are not. CI runs the suite on Linux and Windows.

## Known limits

- **The node's signing key is in the home folder.** Anyone who can read that folder can sign
  records, and with file access can cut history back at a segment boundary without detection.
  Publishing the chain tip outside the machine is the planned fix.
- **The shell classifier is deliberately narrow.** Commands it does not fully understand ask, so
  smart mode asks more than you might expect; a grant for an exact command quietens it. `sed` and
  `awk` always ask, because their scripts can write files and run commands.
- **The sign-in cookie is not tied to a port.** On plain HTTP on 127.0.0.1, another local web
  server you visit in the same browser on a different port can receive it. Run untrusted local web
  servers in another browser profile, or put Omni behind HTTPS.
- **The knowledge base is shared by every agent.** Whatever one agent adds, all can search. Text
  is refused when it contains this node's own keys (the owner key, the node and agent private keys,
  whole or any 32-character piece), a PEM private key, an `sk-` style API key, a GitHub token, an
  AWS access key id, or a credential word followed by a value (`password=`, `api_key:`,
  `Authorization:`, `bearer` and similar). Credential files, hard-linked files
  and anything but `.txt`, `.md` and `.html` are refused. A secret in a format it does not
  recognise can still get in, so do not point it at folders that hold one.
- **The skill guard is stricter than Hermes'**: 8 Fraymus skills are refused until you list them in
  `allowSkills`; their matches are descriptive text, checked by hand.
- **Not in this release**: Hermes as an engine, account failover, the checks board, media
  generation beyond video rendering, Kolibri courses, map and ZIM download management, the Docker
  app catalogue.

## Licence

Apache License 2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). Parts are derived from Project
NOMAD (Crosstalk Solutions, Apache-2.0) through Fraymus Ultimate; this product is not made,
endorsed or supported by Crosstalk Solutions. Skills and pattern lists adapted from Hermes Agent
are MIT, Copyright (c) 2025 Nous Research. No kwant code is included.
