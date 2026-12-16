---
name: durable-tasks
description: Checkpoint long multi-round work in /work/tasks with tools/task_engine.py so it survives sandbox restarts, respects round/time/restart budgets, and waits out quota limits instead of looping.
---

# Skill: durable tasks

Each run_shell call is a fresh container with a time limit, so anything longer than one run must write down where it
is. `/work/tools/task_engine.py` keeps one JSON file per task in `/work/tasks/<id>.json`, written atomically (temp file,
fsync, `os.replace`), so a killed run never leaves half a file.

## Start
    python3 /work/tools/task_engine.py init site-rebuild --title "Rebuild docs site" \
      --max-rounds 12 --deadline-sec 7200 --max-restarts 3
Pick budgets before you start: rounds = how many work steps you expect plus slack; deadline = when the answer stops
being useful. IDs are lowercase `a-z0-9._-`.

## Each round
1. `python3 /work/tools/task_engine.py show site-rebuild` and read `budget` plus the last checkpoint.
2. Do one bounded unit of work (one page, one test fix, one research sub-question).
3. Record it:
       python3 /work/tools/task_engine.py checkpoint site-rebuild --note "built 4/9 pages; next: api.md" \
         --artifact /work/sites/docs/index.html --state '{"next":"api.md","done":["index","guide"]}'
   `--state` is the machine-readable "where to continue" for the next run; keep it small.

## When things stop you
- Rate limit / quota / "try again later": `set-state ID waiting_quota --wait-sec 900 --note "429 from ..."`. Later,
  `resume ID` refuses (exit 5) until the wait is over: tell Vaughn when it can continue rather than retrying in a loop.
- Need a human or a missing tool: `set-state ID blocked --note "needs host-side ollama pull"`.
- New run after a crash or timeout: `resume ID` (counts a restart), then continue from the last checkpoint's state.
- Finished and verified: `set-state ID done`. Gave up: `set-state ID failed --note "why"`. Both are final.

## Budgets are hard stops
A checkpoint past `max_rounds` or the deadline exits 4 and marks the task `blocked` (`last_error=budget:rounds` or
`budget:deadline`); `resume` past `max_restarts` exits 4 too. Do not work around it by re-creating the task under a new
name without telling Vaughn: report what was done, what is left, and ask for a bigger budget.

`list [--status running]` shows every task in one line each (outcome format, see @tool-outcomes). Exit codes: 0 ok,
1 refused, 2 usage, 4 budget exhausted, 5 still waiting on quota.

Done when: the task file shows `done` with checkpoints and artifacts that match what you report (artifact sha256s are
recorded for you), or it shows `blocked`/`waiting_quota`/`failed` with a note that says exactly why.
