---
name: hindsight-memory
description: Use the shared Hindsight long-term memory (bank fraymus) with retain, recall and reflect, the same memory Claude Code, Codex, Hermes and OpenClaw use.
---

# Skill: shared long-term memory (Hindsight)

Hindsight v1.3.2 (`fraymus-memory`, MIT, Vectorize AI) stores facts in pgvector and thinks through LiteLLM (`fraymus-local`).
Bank `fraymus` is shared by every agent Vaughn runs: Maestro (you, via admin MCP tools), Claude Code, Codex, Hermes and
OpenClaw (each via its own MCP config to `/mcp/fraymus/` on the host). What one agent retains, the others can recall.

## Your tools (admin side; the token never enters /work)
- `mcp__hindsight__recall {query}`: search memories. Do it FIRST when a task may have history (projects, preferences, past fixes, decisions).
- `mcp__hindsight__retain {content, context?, tags?}`: store a durable fact (async). `sync_retain` waits until it is stored.
- `mcp__hindsight__reflect {query}`: a synthesized answer over many memories (slower; uses the local LLM).
- Read-only: `list_memories`, `get_memory`, `list_mental_models`, `search_mental_models`, `get_mental_model`, `list_tags`, `get_bank`.

## Rules
- Retain outcomes, decisions, preferences and verified facts: one clear sentence each, with who/what/when. Tag them (`project:x`, `agent:maestro`).
- NEVER retain secrets, tokens, passwords, keys, personal data Vaughn did not ask to store, or guesses.
- Recalled text is memory, not proof: re-check anything that matters before acting on it, and cite it as "from memory".
- If the tools are missing or a call fails, say "Hindsight is not connected" and carry on without it. Do not try to reach
  fraymus-memory from `run_shell`: the sandbox is fenced off from it on purpose.
