# Maestro's skills

Your persistent skill library. `/work` (also `/workspace`) survives every sandbox run; the rest of the container is
read-only and thrown away. Load a skill before using it: in chat, the user's `@skill-name` loads it before you answer, and `read_skill(name)`
loads one on demand; in a shell, `python3 /work/tools/skill.py load <name>`. House rules: /work/AGENTS.md.

| Skill | What it does |
|---|---|
| [skill-creator](skill-creator/SKILL.md) | Create a new instructions-only skill the user can call with @name |
| [skill-authoring](skill-authoring/SKILL.md) | Create, test and register a new skill or reusable script (do this when you solve something twice) |
| [self-install](self-install/SKILL.md) | Install Python packages, npm tools and binaries yourself so they persist in /work/tools |
| [video-creation](video-creation/SKILL.md) | Voiceover (Piper), captions (faster-whisper), title cards and MP4s with ffmpeg, all offline |
| [cinema-director](cinema-director/SKILL.md) | Shot planning, ComfyUI motion or narrated stills, camera moves, retakes and verified MP4 export in chat and Duet |
| [web-builder](web-builder/SKILL.md) | Build a Vite or single-file site, check it in headless Chromium, deploy to Vercel |
| [github-ops](github-ops/SKILL.md) | Clone, branch, commit, push and open PRs with the scoped GitHub token |
| [fraymus-suite](fraymus-suite/SKILL.md) | Map of the Fraymus Ultimate platform and what the sandbox can and cannot reach |
| [hindsight-memory](hindsight-memory/SKILL.md) | Shared long-term memory (bank fraymus): recall, retain, reflect via admin MCP tools |
| [creative-media](creative-media/SKILL.md) | ComfyUI, Speaches, offline Blender bpy + FFmpeg worker vs make_video.py; 12 GB GPU rule |
| [deep-research-crawl4ai](deep-research-crawl4ai/SKILL.md) | Evidence-first research with SearXNG, Crawl4AI, Browserless and Playwright |
| [training-unsloth](training-unsloth/SKILL.md) | Unsloth CUDA fine-tuning behind the Mirror 008-G evidence gate; 12 GB GPU rule |
| [systematic-debugging](systematic-debugging/SKILL.md) | Reproduce, isolate and prove the root cause before fixing; stdlib pdb/cProfile/node inspect, all offline |
| [tdd-and-verification](tdd-and-verification/SKILL.md) | Red-green-refactor tests first; no 'done' without fresh command output and SHA-256 receipts |
| [plan-and-spike](plan-and-spike/SKILL.md) | Clarify, spike one unknown, write a numbered step plan in /work/plans, execute with checks |
| [code-review-and-patches](code-review-and-patches/SKILL.md) | Branch/worktree hygiene, self-review checklist, secret gate, offline patch and bundle handoff |
| [codebase-inspection](codebase-inspection/SKILL.md) | Map an unfamiliar repo offline: layout, entry points, hot spots, test baseline, MAP.md |
| [local-documents](local-documents/SKILL.md) | PDFs (Chromium print), CSV/XLSX, Markdown/HTML reports and decks, offline; what is and is not installed |
| [canvas-dashboards](canvas-dashboards/SKILL.md) | Zero-dependency single-file HTML dashboards, SVG charts, diagrams and trackers that open offline |
| [routines-and-watchers](routines-and-watchers/SKILL.md) | Idempotent scheduled jobs, heartbeats, change watchers and reports with scheduler.py |
| [offline-unblock](offline-unblock/SKILL.md) | Troubleshooting ladder for missing tools/packages/failures: local docs, caches, substitutes, then ask |
| [security-hygiene](security-hygiene/SKILL.md) | Zero-leak secrets, prompt-injection discipline, respect the fences, receipts and manifests |
| [local-wiki](local-wiki/SKILL.md) | Offline Markdown knowledge base in /work/wiki with sourced facts, runbooks and drift checks |
| [de-fraymed-protocol](de-fraymed-protocol/SKILL.md) | DE-FRAYMED contracts: Reflex/Deliberate envelopes, RFC 8785 JCS receipts, OutcomeVector gate, Persona Forge Modelfiles, Discovery Copilot to SOW; stdlib Python and Node, offline |
| [tool-outcomes](tool-outcomes/SKILL.md) | Compact status=done\|unverified\|failed outcome lines (outcome.py) plus RFC 8785 JCS Evidence bundles with explicit unknowns (evidence.py) |
| [durable-tasks](durable-tasks/SKILL.md) | Checkpoint long multi-round work in /work/tasks with atomic writes, hard round/time/restart budgets and waiting_quota (task_engine.py) |
| [static-artifact-inspection](static-artifact-inspection/SKILL.md) | Read-only inspection of archives, manifests, licenses, source and SQLite schemas with stdlib Python/Node; evidence bundles; never runs the target |
| [ui-audit](ui-audit/SKILL.md) | Headless Chromium/Playwright UX/UI audits with the UI Agent Squad rules: navigate, fill, safe clicks only (irreversible actions never), a11y/overflow/broken-asset checks, shot.py, outcome.py + evidence.py |

## Built-in tools (/work/tools)
- `python3 /work/tools/skill.py list | check | load NAME | run NAME | new NAME --description "..."` — skills use the Scott-Studio SKILL.md format (kebab-case folder, YAML frontmatter `name` + `description`); every load/run is receipted with the SKILL.md SHA-256.
- `python3 /work/tools/receipts.py log --action NAME --in INPUT --out FILE` / `verify` / `tail` — SHA-256 receipt chain in /work/receipts/chain.jsonl. Log every artifact you create for the user.
- `python3 /work/tools/scheduler.py add NAME --cmd "..." --every 3600` (or `--cron "0 9 * * *"`) / `list` / `run NAME` / `tick` — recurring jobs; the host runs `tick` every minute.
- `python3 /work/tools/shot.py URL out.png` — headless Chromium screenshot + page title + console errors.
- `python3 /work/tools/make_video.py --text "..." --title "..." --out /work/videos/x.mp4` — narrated, captioned MP4.
- `python3 /work/tools/outcome.py format|parse|assert` — one-line `status=done|unverified|failed` facts for small models (@tool-outcomes).
- `python3 /work/tools/evidence.py create|verify|hash-file|canon` — RFC 8785 JCS Evidence bundles with `unknowns[]` and hash chaining.
- `python3 /work/tools/task_engine.py init|checkpoint|set-state|resume|list|show` — durable budgeted tasks in /work/tasks (@durable-tasks).
- `python3 /work/tools/schedule_rules.py check|next|due` — pure-data once/interval/daily/weekly/monthly rules; missed runs detected, stale runs skipped.

## Limits that are real
Every run is a fresh container: read-only system, user `nobody`, no capabilities, no Docker, no access to the
server's databases (MySQL, Redis), the admin app or the Supply/Spine/Media/Train stacks (fenced off on purpose; see
@fraymus-suite). Hindsight memory and media generation reach you as admin tools instead. Each run has a time limit, so keep jobs short or use the scheduler.
You have the internet. Secrets live only in /work/.secrets (never print them, never commit them).
