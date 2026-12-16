# Which Hermes Agent skills were taken, and why

Source: Hermes Agent `skills/` at commit `ccbb2d55bfd6cf7ff479fdaaf7f4c9ebff07b027` (MIT, Nous
Research; see `NOTICE`). The brief: skills that suit an offline knowledge and production server
(research, note-taking, software development, productivity, media); skip Apple, social media, email
sending, and anything that needs a cloud account to be useful. Every candidate was scanned with this
system's skill guard (`agent/skillguard.mjs`, adapted from Hermes' `tools/skills_guard.py`) and
copied unchanged only when the scan found nothing critical or high. Skill text was treated as data.

Each skill keeps the folder name Hermes gives it; the category folders were dropped.

## Taken (13)

| Skill | Hermes category | Note |
|---|---|---|
| competitor-news-monitor | research | needs web access; no account |
| grounded-citations | research | local scripts and citation ledger |
| obsidian | note-taking | local vault |
| document-to-action-items | productivity | |
| maps | productivity | OpenStreetMap / OSRM, no API key; needs network |
| meeting-action-items | productivity | |
| product-price-monitor | productivity | needs web access; no account |
| weekly-review-planning | productivity | |
| youtube-content | media | transcripts need network; no account |
| dogfood | software-development | |
| simplify-code | software-development | |
| spike | software-development | |
| test-driven-development | software-development | |

## Left out

| Skill | Reason |
|---|---|
| arxiv (research) | Guard: critical `curl_pipe_python` (seven `curl ... \| python -c` examples) |
| requesting-code-review (software-development) | Guard: high `python_os_system` (an `os.system(f"ls {user_input}")` example) |
| microsoft-office (productivity) | Guard: high `python_os_environ` in its `tests/` (eight places) |
| pdf (productivity) | Guard: high `python_os_environ` in `tests/test_pdf_skill.py` |
| github (software-development) | Needs a GitHub account to be useful; guard also: critical `env_exfil_curl`, high `ssh_dir_access`, `sudo_usage` |
| teams-meeting-pipeline (productivity) | Needs a Microsoft 365 / Graph account |
| codebase-inspection (software-development) | Name taken by the Fraymus skill of the same name (skill names must equal folder names and be unique) |
| systematic-debugging (software-development) | Name taken by the Fraymus skill of the same name |
| apple-notes, apple-reminders, findmy, imessage (apple) | Apple-only, excluded by the brief |
| xurl (social-media) | Social media, excluded; guard also: critical `curl_pipe_shell` |
| email-inbox-triage, himalaya (email) | Email, excluded by the brief |
| claude-code, codex, computer-use, hermes-agent (autonomous-ai-agents) | Outside the requested categories; claude-code and codex need cloud accounts; computer-use and hermes-agent also fail the guard |
| architecture-diagram, ascii-video, baoyu-infographic, claude-design, humanizer, manim-video, p5js, popular-web-designs, songwriting-and-ai-music (creative) | Outside the requested categories; p5js and popular-web-designs also fail the guard |
| sdlc-review (devops) | Outside the requested categories (Hermes Kanban handoffs) |
| blocked-page-recovery (web) | Outside the requested categories (getting past paywalls and bot walls); guard: critical `env_exfil_curl` |
