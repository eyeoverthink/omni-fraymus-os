---
name: github-ops
description: Clone, branch, commit, push and open pull requests using only the scoped GitHub token the owner provides.
---

# Skill: GitHub (scoped)

`git` and `gh` are in the image. The ONLY credential is a fine-grained personal access token Vaughn provides
(never committed). The `gh`
wrapper loads it per command and git asks gh for credentials, so nothing else (no host login) can be used.
Check: `gh auth status` (no token -> "not logged in"; that is expected, ask Vaughn for one).

Vaughn: create a fine-grained PAT at https://github.com/settings/personal-access-tokens/new, "Only select
repositories", permissions Contents: Read and write, Pull requests: Read and write (Metadata: read is automatic),
short expiry.

## Workflow
    git clone https://github.com/OWNER/REPO /work/repos/REPO && cd /work/repos/REPO
    git config user.name "Maestro (Fraymus)" && git config user.email "maestro@fraymus.local"
    git switch -c maestro/<short-topic>
    # edit, test
    git add -A && git commit -m "what and why"
    git push -u origin HEAD
    gh pr create --fill --base main        # never push to main directly; Vaughn merges
Rules: never print the token or put it in a URL/remote; never force-push; one topic per branch; receipt the PR:
`python3 /work/tools/receipts.py log --action pr:<repo> --note "<pr url>"`.
