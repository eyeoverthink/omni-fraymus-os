---
name: fraymus-suite
description: Map of the whole Fraymus Ultimate platform (Mirror, Supply Depot, Core Spine, Creative Media, Training) and which parts the sandbox can and cannot reach.
---

# Skill: the Fraymus Suite map

All of it runs on fraymus-home. Live health: `GET /api/fraymus-suite/status` on the admin (:8085; the Supply Depot page
shows the same). The sandbox cannot call that URL; ask Vaughn or use what the admin tools report.

| Stack | Services (host port, loopback unless noted) | How you use it |
|---|---|---|
| Fraymus Mirror `/mirror` | Model Hub + `/v1/chat/completions`, Train/Export (008-G gate), SVA Gate, research, media, Synapse | admin panel; you get its results via your tools |
| Supply Depot `fraymus-supply` | Gitea, registry, package mirrors | Vaughn's host side; you use public GitHub (@github-ops) |
| Core Agency Spine `fraymus-spine` | LiteLLM :4000, pgvector :5433, Crawl4AI :11235, Browserless :3002, Hindsight :8890 (UI :8891) | `mcp__hindsight__*` tools (@hindsight-memory), `web_search` / `browse_url` (@deep-research-crawl4ai) |
| Creative Media `fraymus-media` | ComfyUI :8188, Speaches :8010, Blender+FFmpeg worker (no network) | `generate_image`, `synthesize_audio`, @creative-media |
| Training & Remote `fraymus-train` | Unsloth Studio :8000, Jupyter :8888, optional cloudflared | @training-unsloth (host side, 008-G gate) |

## Isolation (security design, not an outage)
`run_shell` runs on the `fraymus_agent` network. DOCKER-USER rules drop it from MySQL, Redis, the admin, the Docker socket and
every Supply/Spine/Media/Train subnet and published port; no stack container may join `fraymus_agent`. So never `curl` Gitea,
Postgres, LiteLLM, ComfyUI, Speaches or Hindsight from the shell, and never ask for that fence to be lifted. The internet is open.
Secrets (`.env` files, MCP tokens) live only on the host; none are in /work.

## Honesty
If a service is down or a tool is missing, say so and name it; never claim a stack ran a job you could not see.
