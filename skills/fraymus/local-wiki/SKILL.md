---
name: local-wiki
description: Keep a plain-Markdown knowledge base in /work/wiki with sourced facts, decisions and runbooks, and check it for drift against primary sources; works when Hindsight is unreachable.
---

# Skill: local wiki and drift check

Hindsight (@hindsight-memory) is the shared memory across agents. /work/wiki is Maestro's own offline, grep-able
store: runbooks, project pages, decisions and facts with sources. Use both: retain the gist in Hindsight, keep the
detail and evidence here.

## Layout
    /work/wiki/index.md            one line per page: [[page]] - summary
    /work/wiki/projects/<name>.md  status, how to build/test, links, open questions
    /work/wiki/runbooks/<task>.md  exact steps that worked (promote to a skill when repeated: @skill-authoring)
    /work/wiki/decisions/<yyyy-mm-dd>-<topic>.md   context, options, decision, why
    /work/wiki/log.md              append-only: date - what changed

## Writing rules (grounded)
- Every fact carries a source and date: `(source: path:line | command output | URL, 2026-12-11)`.
- Mark status: **Verified** (you checked it this run), **Reported** (someone said so), **Stale?** (older than 30 days).
- One topic per page, short sections, link pages with [[name]]. No secrets, ever (@security-hygiene).
- Update index.md and log.md on every change.

## Use it
- Search: `grep -rniI 'term' /work/wiki`; list pages by recency: `ls -t /work/wiki/*/*.md | head`.
- Answer from the wiki only with its citation; if the wiki is silent or stale, check the primary source.

## Drift check (weekly, or when two sources disagree)
1. For each **Verified** fact older than 30 days, or any conflict between the wiki, Hindsight, a repo and what
   Vaughn said: re-check the primary source (file, `git log`, command output).
2. Fix the page, mark the old value as superseded with date, and note it in log.md; retain the correction in Hindsight.
3. Automate the staleness scan as a routine (@routines-and-watchers) that lists pages whose Verified date is old.

Done when: the page exists with sources and status, index and log updated, drift findings recorded.
