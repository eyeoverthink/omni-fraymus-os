# tools/

The implementations behind the tools in DESIGN.md section 4.7. They take arguments the gate (`core` `callTool`) has
already validated and approved, do the work, and return a plain result object. None of them decides an approval,
asks the owner, or writes the ledger: that is the gate's job.

Node 24+, ES modules, Node built-ins only. Ported code is adapted from Fraymus Ultimate (Apache-2.0, Copyright 2026
Vaughn Scott; derived from Project NOMAD); the first line of each file names its origin.

| File | Tool(s) | Effect | Ported from |
|---|---|---|---|
| `browse.mjs` | `browse_url` | read, leaves the machine | `install/browse/app.py` |
| `web_search.mjs` | `web_search` | read, leaves the machine | `admin/app/utils/agent_tools/web_search.ts` |
| `sandbox.mjs` | `run_python`, `run_shell` | write | `sandbox_env.ts`, `run_shell.ts`, `python_sandbox.ts` |
| `render_video.mjs` | `render_video` | write | `render_video.ts`, `utils/agent_media.ts` |
| `mcp_client.mjs` | `mcp__<server>__<tool>` | read if the owner declared it `readOnly`, else external | `mcp_client.ts` (+ the discovery cache in `registry.ts`) |
| `index.mjs` | `TOOLS` contracts, `mcpToolContract`, re-exports | | |

## Contracts

`index.mjs` exports `TOOLS`: for each tool its `name`, `effect` (`read` / `write` / `model` / `external`),
`leavesMachine`, a JSON `inputSchema`, a one-line `output` description and `run(args, ctx)`. `ctx` holds host
configuration only (`signal`, `searxngUrl`, `mediaDir`, `sandbox` options, `browse` options, an MCP client), never
model input. `mcpToolContract(tool)` builds the same contract for a discovered MCP tool.

### browse_url (`browseUrl(url, opts)`)

- http/https only; no user name or password in the URL; URL at most 2,048 characters.
- Every address the name resolves to must be globally routable (`isPublicAddress`, written here: IPv4 private,
  loopback, link-local and metadata, CGNAT, benchmarking, documentation, multicast, reserved; IPv6 only from
  `2000::/3`, minus `2001::/23`, `2001:db8::/32`, `2002::/16`, `3fff::/20`; IPv4-mapped addresses judged as IPv4).
  One bad answer refuses the host.
- The socket goes to the checked address: `node:http`/`node:https` with a `lookup` that returns it (no second DNS
  query, so rebinding cannot swap it). Host header and TLS SNI keep the original name.
- Re-checked on every redirect (at most 5). 3 MB body cap, 15 s total, 8 s per connection.
- JSON and plain text are returned raw; HTML becomes readable text (scripts, styles, nav, header, footer, aside and
  forms dropped; `<main>`/`<article>` preferred; headings as `#`, list items as `-`), cut at 12,000 characters.
  PDF and other binary types are `unsupported`.
- Result `status`: `ok`, `blocked`, `offline` (DNS failing everywhere), `error`, `unsupported`. Never throws.
- Injectable for tests: `resolver`, `allowAddress` (address policy), `networkUp`, caps.

### web_search (`webSearch(query, opts)`)

`GET <searxng>/search?q=...&format=json&safesearch=1[&categories=][&time_range=]`, 12 s timeout, at most 6 results,
500-character snippets, repeats and non-web URLs dropped. Status `ok`, `no_results`, `offline` (every engine
unresponsive), `unavailable` (SearXNG down or erroring), `invalid` (empty or longer than 500 characters).

### run_python / run_shell (`runPython`, `runShell`, `runSandbox`, `buildDockerArgs`)

`docker run --rm -i --pull never` through `execFile` (no shell). Network `none` by default; `host` and `container:*`
always refused; any other network only if it is in the caller's `allowedNetworks`. `--read-only`, `--cap-drop ALL`,
`--security-opt no-new-privileges`, `--user 65534:65534`, memory (swap equal), CPUs, pids and `fsize` ulimit,
tmpfs `/tmp` (noexec for shell) and tmpfs `/work`, or a host folder mounted at `/work` after
`checkWorkspacePath` (Fraymus' blocklist plus system folders, Windows system folders, drive roots, UNC paths,
credential folders, and the real path behind a symlink or junction). The code is written to the container's stdin.
At the timeout (python 20 s, shell 30 s; 1 to 600 s) the container is killed by name and removed. Returned output is
capped (python 4,000/2,000 characters, shell 8,000/3,000); past 16 MB of output the run is killed.

Returns `{exitCode, stdout, stderr, truncated, timedOut, durationMs, commandSha256, stdoutSha256, stderrSha256, error}`.
The hashes cover the whole streams, not only the returned part. `error` is set when Docker itself failed (CLI
missing, image not present, output limit), and is `null` otherwise.

### render_video (`renderVideo(args, {mediaDir, ...})`)

1 to 6 shots, 1 to 10 whole seconds each, 30 s total, 24 fps; `landscape` 1280x720, `portrait` 720x1280, `square`
960x960; `still`, `push_in`, `pull_out`, `pan_left`, `pan_right` over a centre crop; hard cuts. Inputs are bare file
names (`[A-Za-z0-9][A-Za-z0-9_-]*.(png|jpg|webp|wav)`) inside `mediaDir`, at most 24 MB each. Title (80) and captions
(120 characters) are drawn by `drawtext` from text files with `expansion=none`. A WAV narration longer than the video
is refused; a shorter one is padded. ffprobe must report H.264, the exact frame count and size, and AAC when there is
narration, or nothing is saved. One encode at a time, 120 s, `-fs 32000000`. Returns `{ok, status, name, path, width,
height, duration, fps, sha256, bytes}` or `{ok: false, status: invalid|busy|unavailable|cancelled|error, message}`.

### MCP (`parseMcpConfig`, `discoverMcp`, `callMcpTool`, `createMcpClient`)

Streamable HTTP only (JSON and `text/event-stream` replies, `mcp-session-id` kept); stdio servers refused.
`allow` is required and may not contain `*`; `readOnly` must be a subset of `allow`. At most 24 tools per server,
results cut to 6,000 characters, discovery cached 60 s (15 s when a server was down), 4 MB response cap,
per-server timeout 0.5 to 60 s (default 8 s).

## Tests

```
node --test tests/tools/
```

No internet: local fake servers on 127.0.0.1. The Docker and FFmpeg tests run real containers and real encodes when
`docker version` / `ffmpeg -version` work and skip with a reason otherwise; Docker tests never pull an image
(they use the first present of `python:3-slim`, `node:22-bookworm` for Python and `alpine:3.22` for the shell, or
`OMNI_TEST_PYTHON_IMAGE` / `OMNI_TEST_SHELL_IMAGE`). Scratch data lives in `tests/tools/.tmp-*` and is removed.
