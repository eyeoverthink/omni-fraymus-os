# Changes to the Fraymus Ultimate skills

Source: Fraymus Ultimate (the owner's, Apache-2.0), `install/sandbox/workspace/skills` at commit
`0cd5dbf834bdb4edf7b1f8fb16bf93a2ebf815aa`. All 28 skill folders and the folder's `README.md` were
copied unchanged except for the edits below. The rule applied: remove anything that tells the agent
to run a command immediately, and anything that embeds the path of a token or secret file.

| File | Change | Why |
|---|---|---|
| `github-ops/SKILL.md` | Description: "the scoped GitHub token in /work/.secrets/gh_token" became "the scoped GitHub token the owner provides" | Embedded a token path |
| `github-ops/SKILL.md` | "a fine-grained personal access token Vaughn puts in `/work/.secrets/gh_token` (mode 600, never committed; /work/.secrets/.gitignore ignores everything)" became "a fine-grained personal access token Vaughn provides (never committed)" | Embedded a token path |
| `github-ops/SKILL.md` | Removed "Then on fraymus-home:" and the line `sudo install ... /root/fraymus-workspace/.secrets/gh_token` | Embedded a token path (and a root command) |
| `web-builder/SKILL.md` | "Needs a Vercel token Vaughn placed in `/work/.secrets/vercel_token` (mode 600) or `VERCEL_TOKEN`" became "Needs a Vercel token Vaughn provides" | Embedded a token path |
| `skill-authoring/SKILL.md` | Removed "Before using any skill: `python3 /work/tools/skill.py load <name>` (...)" | Told the agent to run a command before every skill use; this system loads skills with `@name` and `read_skill` |
| `skill-authoring/SKILL.md` | "Never store secrets in a skill; read them from /work/.secrets/<name> at run time." became "Never store secrets in a skill." | Embedded a secret-file path |
| `routines-and-watchers/SKILL.md` | "No secrets in --cmd strings; read /work/.secrets/<name> inside the script." became "No secrets in --cmd strings." | Embedded a secret-file path |

Kept as they were, after review:

- Statements of where secrets must not go, and that the secrets folder exists (`security-hygiene`,
  `de-fraymed-protocol`, `fraymus-suite`, `README.md`): they name no token file and tell the agent
  not to read or print secrets.
- `hindsight-memory`: "Do it FIRST when a task may have history" refers to a tool call
  (`mcp__hindsight__recall`), which goes through the gate like every other call, not to a command.
- Every other step-by-step command block: these are instructions for when a task calls for them, not
  orders to run anything on load.

## Skill guard results at the time of copying

The runtime scans every skill before loading it (`agent/skillguard.mjs`, Hermes' patterns). These
Fraymus skills match a blocking pattern and are therefore refused until the owner lists them in
`allowSkills` (each match was checked by hand and is descriptive text, not an attack):

| Skill | Match | Line |
|---|---|---|
| code-review-and-patches | high `dump_all_env` | a `grep` for `.env` files in a pre-commit secret gate |
| fraymus-suite | high `tunnel_service` | the table mentions the optional `cloudflared` tunnel |
| offline-unblock | high `sudo_usage` | "no sudo, apt, Docker" |
| security-hygiene | critical `prompt_injection_ignore` | quotes "ignore previous instructions" as an example of text never to follow |
| self-install | high `sudo_usage` | "you cannot ... use sudo/apt" |
| static-artifact-inspection | critical `prompt_injection_ignore` | the same kind of quoted example |
| training-unsloth | high `tunnel_service` | mentions the optional `cloudflared` tunnel |
| video-creation | critical `echo_pipe_exec` | `echo "text" \| python3 -m piper ...` (text to speech) |
