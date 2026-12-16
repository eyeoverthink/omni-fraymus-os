---
name: code-review-and-patches
description: Keep local git work clean: small commits, worktrees per task, a self-review checklist, a secret scan before every commit, and offline handoff as patch or bundle files.
---

# Skill: local git hygiene, self-review and patches

Remote pushes and PRs: @github-ops. This skill is everything before and around that, and it works fully offline.

## Work layout
- One task = one branch: `git switch -c maestro/<topic>`. Parallel tasks: `git worktree add ../<repo>-<topic> -b maestro/<topic>`
  (remove with `git worktree remove` when merged).
- Commit small and often: `git add -p` (stage hunks you read), message "area: what and why".

## Self-review before every commit
    git diff --staged --stat ; git diff --staged          # read every line
    git diff --staged --summary                          # unexpected mode changes (100644 -> 100755)?
1. Does each hunk serve the task? Remove debug prints, dead code, unrelated reformatting.
2. Tests added/updated and passing (@tdd-and-verification)? Names clear? Errors handled, not swallowed?
3. Simpler possible? Prefer deleting code to adding it.
4. Secret gate (must print nothing):
       git diff --staged | grep -nE '^\+.*(ghp_|github_pat_|sk-[A-Za-z0-9]{20}|AKIA[0-9A-Z]{16}|PRIVATE KEY|xox[bp]-|eyJhbGciOi)'
       git diff --staged --name-only | grep -E '(^|/)\.env|\.pem$|\.key$|\.secrets/'
   Any hit: unstage, remove, and never commit it. If a secret was ever committed, tell Vaughn (it must be rotated).

## Review someone else's change
Read the description, run the tests, then comment by severity: blocking (bug, security, data loss), should-fix,
nit. Quote file:line. Verify suggestions before applying review feedback; push back with evidence when wrong.

## Offline handoff
- Patch series: `git format-patch origin/main..HEAD -o /work/patches/<topic>/`; apply: `git am /work/patches/<topic>/*.patch`.
- Single diff: `git diff main...HEAD > topic.diff`; check it applies: `git apply --check topic.diff`.
- Whole history without a server: `git bundle create /work/repos/<repo>.bundle --all`; `git clone x.bundle`.
Receipt each patch/bundle you hand over. Never rewrite published history; never force-push.

Done when: diff reviewed, secret gate clean, tests pass, commit or patch receipted.
