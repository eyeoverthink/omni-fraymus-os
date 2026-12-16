---
name: routines-and-watchers
description: Set up recurring jobs, heartbeats, watchers and scheduled reports with /work/tools/scheduler.py, idempotent and fully offline.
---

# Skill: routines, heartbeats and watchers

The host runs `scheduler.py tick` every minute; jobs run in a fresh sandbox (same fences, same time limit).

## Create a job
1. Write the job as a script first: /work/jobs/<name>.py (or .sh). Run it by hand until it passes.
2. Make it idempotent and safe to rerun: read state from /work/state/<name>.json, write via temp file + rename,
   do nothing when there is nothing new. Exit non-zero on real failure; print one summary line.
3. Register: `python3 /work/tools/scheduler.py add <name> --cmd "python3 /work/jobs/<name>.py" --every 3600`
   or `--cron "0 9 * * *"` (daily 09:00). Confirm with `scheduler.py list`; force one run: `scheduler.py run <name>`.
4. Logs land in /work/schedules/logs; the scheduler heartbeat is /work/schedules/heartbeat.txt.

## Patterns
- Heartbeat/health: check that expected files are fresh (`mtime` within N minutes), disk use of /work, receipts
  chain `receipts.py verify`; write OK/FAIL with timestamp to /work/state/health.json.
- Watcher: fingerprint the thing you watch (sha256 of a file, a page you may fetch, a git ref); alert only on change;
  keep the last fingerprint in state. Debounce: require N consecutive changes before alerting.
- Report: regenerate an HTML report (@canvas-dashboards) or Markdown digest into /work/reports/<name>/<date>.md.
- Cleanup: rotate logs/outputs older than N days; never delete outside /work.

## Rules
- Short jobs (well under the run time limit); split long work into chunks with saved progress.
- A job cannot reach fenced host services (Ollama, Hindsight, Gitea, the admin) - design it not to.
- No secrets in --cmd strings.
- Tell Vaughn every job you add (name, schedule, what it writes) and how to remove it (`scheduler.py` usage).

Done when: script passes by hand, job listed, one forced run logged OK, state file written.
