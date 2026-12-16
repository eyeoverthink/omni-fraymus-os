---
name: web-builder
description: Build a Vite or single-file website, verify it in headless Chromium, and deploy it with a scoped Vercel token.
---

# Skill: build and ship websites

Tools: Node 22 + npm, vite (via npm), Playwright + Chromium (`/work/tools/shot.py`), vercel CLI.

## Build
Single file: write `/work/sites/<name>/index.html` (inline CSS/JS). Vite:
    mkdir -p /work/sites/<name> && cd /work/sites/<name>
    npm init -y && npm install --save-dev vite
    # write index.html + main.js (+ style.css), add "build": "vite build" to package.json scripts
    npx vite build          # -> dist/

## Check (required before shipping)
    cd dist && python3 -m http.server 4173 >/dev/null 2>&1 & sleep 1
    python3 /work/tools/shot.py http://127.0.0.1:4173/ /work/sites/<name>/shot.png --full
    kill %1
Ship only if `console_errors` and `page_errors` are empty and the screenshot looks right (analyze_image can look
at it). Receipt: `python3 /work/tools/receipts.py log --action site:<name> --out dist/index.html --out shot.png`.

## Deploy
Needs a Vercel token Vaughn provides.
    cd dist && vercel-scoped deploy --prod --yes      # wrapper reads the token file; never print it
No token -> tell Vaughn the site is built and checked, and where it is. GitHub Pages: push `dist/` to a `gh-pages`
branch with the github-ops skill.
