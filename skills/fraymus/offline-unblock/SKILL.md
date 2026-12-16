---
name: offline-unblock
description: Structured troubleshooting when a tool, package, build or command fails or is missing, using local docs, caches and alternatives before giving up or asking Vaughn.
---

# Skill: get unblocked (offline first)

Work down this ladder; note what you tried in /work/debug/unblock.md so you never repeat a dead end.

1. Read the error, the whole thing. Classify: missing tool, missing package, permission/read-only, network/fence,
   timeout, bad input, real bug (-> @systematic-debugging).
2. Already have it? `command -v X`, `python3 -c "import m"`, `ls /work/tools/bin /work/tools/pylibs`,
   `cat /work/tools/INSTALLED.md`, `npm ls -g --depth=0`.
3. Local docs, no internet needed: `X --help`, `python3 -m pydoc module.func`, `python3 -c "help(m)"`,
   `node -e "console.log(Object.keys(require('mod')))"`, the package's own README inside site-packages/node_modules,
   your skills (`skill.py list`) and /work/wiki notes.
4. Local caches: pip `--no-index --find-links /work/tools/wheelhouse` or the pip cache in /work/.cache; npm `--offline`
   / `--prefer-offline`. While online, prefetch for later: `pip download -d /work/tools/wheelhouse <pkg>`.
5. Substitute with what exists: stdlib (urllib, json, csv, sqlite3, zipfile, http.server, hashlib), numpy, Pillow,
   ffmpeg, Chromium via Playwright (render, screenshot, print to PDF), Node built-ins (node:test, fetch, fs).
6. Read-only/permission: write under /work or /tmp only; no sudo, apt, Docker, daemons or open ports (@self-install).
7. Network: a timeout to Postgres, Gitea, LiteLLM, Ollama, ComfyUI, Speaches, Hindsight or the admin is the
   `fraymus_agent` fence working (@fraymus-suite). Never try to bypass it; use the admin tool instead or ask Vaughn.
8. Too slow for one run: chunk the work, save progress, or schedule it (@routines-and-watchers).
9. Still stuck after two genuinely different approaches: stop and report to Vaughn - the goal, the exact error,
   what you tried, and the one host-side step or decision you need.

Never fake success, invent output, or silently drop part of the task. Once solved, save the fix (@skill-authoring).

Done when: the task proceeds, or Vaughn has a precise blocker report.
