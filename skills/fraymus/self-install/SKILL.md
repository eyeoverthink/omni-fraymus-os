---
name: self-install
description: Install Python packages, npm CLIs or binaries yourself so they persist in /work/tools across sandbox runs.
---

# Skill: install your own tools (persistently)

The system is read-only and reset each run; only /work persists. These locations are already on PATH /
PYTHONPATH in every run:

| Kind | Install with | Lands in |
|---|---|---|
| Python package | `pip install --target /work/tools/pylibs <pkg>` | /work/tools/pylibs (imports work in run_shell and execute_python) |
| Python app with its own deps | `python3 -m venv /work/tools/venv && /work/tools/venv/bin/pip install <pkg>` | /work/tools/venv/bin (on PATH, last) |
| npm CLI | `npm install -g <pkg>` | /work/tools/npm-global/bin (NPM_CONFIG_PREFIX is set) |
| Static binary / script | download, `chmod +x`, move to `/work/tools/bin/` | /work/tools/bin (first on PATH) |

Rules:
- Check first: `command -v <tool>`, `python3 -c "import <mod>"`. Many tools are already in the image (Playwright,
  ffmpeg, Piper, faster-whisper, Pillow, Node 22, vite via npm, vercel, git, gh).
- Big installs: run them in pieces if a run times out; pip/npm resume from cache in /work/.cache.
- Verify the tool runs, then receipt it:
  `python3 /work/tools/receipts.py log --action install:<pkg> --note "<version>"`.
- Record it in /work/tools/INSTALLED.md (name, version, why) so you know what you have.
- A "service" here is a script plus a scheduler job (`/work/tools/scheduler.py add ...`); you cannot run
  long-lived daemons, open ports to the LAN, use sudo/apt, or reach Docker. Ask Vaughn if you need one of those.
