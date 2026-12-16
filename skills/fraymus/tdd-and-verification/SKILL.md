---
name: tdd-and-verification
description: Write the failing test first, then the code, and prove every claim of done with real command output and SHA-256 receipts; use for any code change or any 'it works' statement.
---

# Skill: test first, verify before claiming

## Red, green, refactor
1. Red: write one small test for the next behavior; run it; watch it FAIL for the expected reason.
2. Green: write the least code that passes. Run the test again.
3. Refactor with tests green. Commit (@code-review-and-patches). Repeat.
Offline test runners already in the image: Python `python3 -m unittest discover -s tests -v` (pytest only after
@self-install), Node 22 `node --test` (built in, `node:assert/strict`). Shell: a check script that exits non-zero.

## Verification before completion (mandatory)
"Reported is not demonstrated." Before saying done, fixed, passing, deployed, pushed or created:
1. Name the command that proves it (tests, build, `ffprobe`, `shot.py`, `git log -1`, `ls -l`, `sha256sum`).
2. Run it fresh in THIS run; read the full output and the exit code.
3. Quote the decisive lines in your answer (e.g. `# pass 12  # fail 0`). If it failed, say so plainly.
4. Receipt the artifact: `python3 /work/tools/receipts.py log --action <what> --in <inputs> --out <file>`,
   then `python3 /work/tools/receipts.py verify` must report the chain intact.
5. For a bundle of files, write a manifest: `cd <dir> && sha256sum $(find . -type f | sort) > MANIFEST.sha256`;
   check later with `sha256sum -c MANIFEST.sha256`.

Never: "should work", "probably passes", trusting another agent's or an earlier run's claim without re-checking,
editing a test to make it pass, or skipping tests because the change "is small".

Done when: new tests failed first then pass, the full suite passes, evidence is quoted, receipts verify.
