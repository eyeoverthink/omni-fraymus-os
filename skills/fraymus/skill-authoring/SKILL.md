---
name: skill-authoring
description: Create, test and register a new reusable skill (SKILL.md plus optional run script) when a workflow will be needed again.
---

# Skill: create a new skill

Make a skill whenever you solve a task you (or the user) will want again.

Format (same as Scott-Studio / Unsloth Studio skills, so skills move between them unchanged):

    /work/skills/<name>/SKILL.md        <name>: lowercase letters, digits, single hyphens (e.g. rss-digest)
    ---
    name: <name>
    description: <one sentence: what it does and WHEN to use it>
    ---
    # Title
    1. ordered steps ... 2. constraints ... 3. a clear completion check

Steps:
1. Scaffold: `python3 /work/tools/skill.py new <name> --description "..."` (writes the frontmatter for you;
   add `--script` for a run.py stub). Fill in concise, copy-pasteable steps. No secrets or credentials.
2. Optional code next to it: `run.py` or `run.sh` (shebang, takes args, prints JSON/clear text, exits non-zero on
   failure). Prefer the Python standard library; otherwise use the self-install skill.
3. Validate: `python3 /work/tools/skill.py check <name>` (frontmatter, name, description).
4. Test for real: `python3 /work/tools/skill.py run <name> [args]` until it passes. Every `load` and `run` is
   logged in the SHA-256 receipt chain with the SKILL.md hash.
5. Register: `skill.py new` adds the row to /work/skills/README.md; adjust the text if needed.
6. Callable by name? `ln -sf /work/skills/<name>/run.py /work/tools/bin/<name>` (/work/tools/bin is on PATH).
7. Recurring? `python3 /work/tools/scheduler.py add <name> --cmd "python3 /work/tools/skill.py run <name>" --every 3600`.

Never store secrets in a skill.
