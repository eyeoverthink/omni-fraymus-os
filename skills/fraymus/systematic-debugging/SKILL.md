---
name: systematic-debugging
description: Find the root cause of a bug, failing test, crash or broken build before changing code; use whenever something behaves unexpectedly.
---

# Skill: systematic debugging (root cause first)

Rule: no fix without a reproduced failure and a stated root cause. Guess-patching hides bugs.

1. Reproduce: write the exact command that fails into /work/debug/<topic>/repro.sh and run it. Save output:
   `sh repro.sh > before.log 2>&1; echo exit=$?`. Can't reproduce? Say so; collect more evidence, don't patch.
2. Read the whole error: the first traceback/stack frame in YOUR code, the exact message, the exit code.
3. Hypothesize: write 1-3 candidate causes in notes.md, each with the observation that would confirm or kill it.
4. Isolate (cheapest first): `git stash` / `git bisect run sh repro.sh` for regressions; shrink input to the
   smallest failing case; add one print/log at the boundary where good data turns bad.
5. Instrument with the stdlib, all offline:
   - Python: `python3 -X dev -W error script.py`, `python3 -m pdb -c continue script.py` (post-mortem on crash),
     `python3 -m cProfile -s cumtime x.py | head -30` (slow), `tracemalloc` (memory), `faulthandler.enable()` (hangs).
   - Node: `node --trace-uncaught --stack-trace-limit=50 x.js`, `node --inspect-brk` only on 127.0.0.1, `--cpu-prof`.
   - Shell: `sh -x script.sh`, `set -euo pipefail`.
   - Pages: `python3 /work/tools/shot.py URL out.png` reports console and page errors.
6. Fix the root cause with the smallest change; add a regression test that fails before and passes after
   (@tdd-and-verification).
7. Verify: rerun repro.sh (now passes) and the full test suite; diff before.log vs after.log.

Three failed fixes in a row = the hypothesis is wrong: stop, return to step 3, tell Vaughn what you ruled out.
Host-side services (Ollama, LiteLLM, Hindsight, ComfyUI, the admin) are fenced off; a timeout to them is the design,
not your bug (@fraymus-suite). Ask Vaughn for container logs instead of probing.

Done when: root cause stated in one sentence, repro passes, regression test added, suite green.
