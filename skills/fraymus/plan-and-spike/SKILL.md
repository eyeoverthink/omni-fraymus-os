---
name: plan-and-spike
description: Turn a fuzzy request into a design and a numbered step plan, or run a throwaway spike to answer one technical question, before building anything non-trivial.
---

# Skill: plan before you build (and spike when unsure)

## 1. Clarify (brainstorm)
- Restate the goal in one sentence, who it is for, and what "done" looks like (a check you can run).
- Recall history first: `mcp__hindsight__recall` (@hindsight-memory) and /work/wiki (@local-wiki).
- Ask Vaughn only questions whose answers change the design; offer 2-3 options with trade-offs and a pick.
- Default to Fraymus house rules: zero dependencies, local-first, single-file outputs, works offline.

## 2. Spike (only when a key unknown blocks the design)
- One question, time-boxed (one or two runs). Work in /work/spikes/<topic>/, never in the real repo.
- Answer with evidence (output, timing, file size), write `FINDINGS.md` (question, answer, numbers, next step).
- Throw the spike code away; keep the findings.

## 3. Write the plan: /work/plans/<yyyy-mm-dd>-<topic>.md
    # Goal / Done when / Constraints (offline? GPU? time limit per run?)
    ## Steps   (each 2-15 minutes, one outcome, exact files and commands, its own check)
    1. [ ] Write failing test for X in tests/test_x.py  -> check: unittest fails on X
    2. [ ] Implement X in src/x.py                      -> check: test passes
    ## Risks / open questions
Split work longer than one run's time limit into steps that each leave the repo green.

## 4. Execute
Work step by step, tick boxes in the plan file, run each step's check (@tdd-and-verification). If reality
diverges from the plan, stop, update the plan, tell Vaughn what changed. Retain the final decision in Hindsight.

Done when: the plan file exists with all boxes ticked and each check's evidence recorded.
