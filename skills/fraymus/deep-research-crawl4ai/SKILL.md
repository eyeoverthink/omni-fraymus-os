---
name: deep-research-crawl4ai
description: Evidence-first deep research with SearXNG search, Crawl4AI extraction, Browserless and local Playwright; no sources means no report.
---

# Skill: deep research (evidence first)

## Tools
- **Search:** `web_search` (admin tool; SearXNG on the host). Several focused queries beat one broad one.
- **Read a page:** `browse_url` (admin tool). In the Spine, Crawl4AI (host :11235, token-protected) turns pages into clean
  markdown and Browserless (:3002, token-protected) renders JS-heavy pages; the Mirror's deep research uses them. The sandbox cannot call them.
- **In your sandbox:** Playwright + headless Chromium and `python3 /work/tools/shot.py URL out.png` over the open internet,
  for pages the admin tools cannot render or when you need a screenshot as evidence.

## Workflow
1. Recall first (`mcp__hindsight__recall`): what is already known?
2. Plan 3-6 sub-questions. Search each; open the best primary sources (official docs, papers, filings), not just snippets.
3. Extract quotes with URL and date into /work/research/<topic>/notes.md as you go.
4. Write the report: every claim cites a source you actually opened. Mark conflicts and unknowns.
5. Receipt the report (`receipts.py log`) and retain the key verified findings (@hindsight-memory).

## Provenance discipline (4 stages, in order)
1. **PLAN**: write /work/research/<topic>/plan.md: the question, 3-6 sub-questions, what would count as an answer,
   and which source types are primary for each. For long research, track it with @durable-tasks (one round per sub-question).
2. **INVESTIGATE full pages**: open and read the actual pages (browse_url / Playwright), not search snippets. For each
   source record URL, title, publisher, date, and the exact quote you rely on in notes.md. A snippet you did not open is
   a lead, not a source.
3. **GAP REVIEW**: before writing, go through every sub-question: answered by 2+ independent sources, by one, or not at
   all? Conflicts between sources? Do one more targeted pass for the gaps; what is still open goes to unknowns.
4. **Cited report**: every claim carries its source; single-source claims say so; conflicts are shown, not resolved by
   guessing. End with an Unknowns section. Bundle it with `evidence.py create --subject report.md --predicate-type
   fraymus.research/v1`: observations are the quotes with URLs, inferences are your conclusions, and every unconfirmed
   claim goes in `unknowns[]` (see @tool-outcomes).

Done when: plan.md, notes.md with quotes, report.md with citations and an Unknowns section, and a verifying evidence bundle
exist; report status=unverified for anything only one weak source supports.

## Rules
- No search results or no readable sources = no report: say what failed. Never fill gaps from memory as if sourced.
- Respect robots and logins; do not bypass paywalls or captchas. Do not curl Crawl4AI/Browserless from the shell (fenced off).
