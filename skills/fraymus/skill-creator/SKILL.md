---
name: skill-creator
description: Create a reusable Maestro skill when Vaughn wants Fraymus to learn a repeatable workflow or set of instructions.
---

# Create a Maestro skill

Use this skill when the user asks to create, save, or teach Maestro a reusable workflow.

1. Identify the narrow task the skill should handle and when it should activate.
2. Ask only for missing details that materially change the workflow.
3. Choose a short lowercase name with letters, numbers, and single hyphens (it becomes `@name`).
4. Write a specific one-sentence description that states when to use the skill.
5. Write concise Markdown instructions with ordered steps, important constraints, and a clear completion check.
   Do not include secrets, credentials, or machine-specific paths outside /work.
6. Create it once with run_shell:
   `python3 /work/tools/skill.py new <name> --description "<description>"` then write the instructions into
   `/work/skills/<name>/SKILL.md` below the frontmatter. It refuses to overwrite an existing skill.
7. Check it: `python3 /work/tools/skill.py check <name>` must print OK.
8. Report the created skill name and suggest invoking it with `@<name>`.

Prefer one focused skill over a broad collection of unrelated instructions. Only add scripts (`--script`) or reference
files when the user explicitly asks for them; see @skill-authoring for skills with code.
The format is the same as Scott-Studio's, so the folder can be copied there unchanged.
