---
name: canvas-dashboards
description: Build zero-dependency single-file HTML dashboards, charts, diagrams, trackers and mini-apps from local data that open offline in any browser.
---

# Skill: single-file canvases and dashboards

For a public website with a build step and deploy, use @web-builder. This is for data views and tools Vaughn opens
locally: one `/work/sites/<name>/index.html`, no CDN, no fonts or scripts from the internet, works with the network unplugged.

1. Data: embed it as `<script type="application/json" id="data">...</script>` (or a sibling data.json loaded with
   fetch when served). Keep raw numbers; format in JS. Note the data source and timestamp on the page.
2. Layout: CSS grid of cards; KPI tiles (big number + label + delta) on top, charts, then a sortable/filterable table.
   System font stack, dark/light via `prefers-color-scheme`, Fraymus / eyeoverthink footer.
3. Charts without libraries: inline SVG built in JS.
   - Bars/lines: map values to a viewBox (`x = i*w/n`, `y = h - v/max*h`), `<polyline>` or `<rect>`; axes with `<text>`.
   - Pie/donut: `stroke-dasharray` on circles. Sparklines: 100x24 polyline. Use `<title>` for hover tooltips.
   - Diagrams/flows: absolutely positioned boxes + SVG `<path>` connectors, or a hand-written SVG.
4. Interactivity: plain JS (filter input, column sort, tabs, toggles). Persist UI state in localStorage.
   Trackers/checklists: save to localStorage and offer "Export JSON" (Blob download) so nothing is lost.
5. Check (required):
       cd /work/sites/<name> && python3 -m http.server 4173 >/dev/null 2>&1 & sleep 1
       python3 /work/tools/shot.py http://127.0.0.1:4173/ shot.png --full ; kill %1
   `console_errors` and `page_errors` must be empty; look at shot.png (analyze_image). Also grep the file for
   `https://` in src/href to prove it has no external dependencies.
6. Receipt: `python3 /work/tools/receipts.py log --action canvas:<name> --out index.html --out shot.png`.
   Recurring refresh? Generate the HTML from a script and schedule it (@routines-and-watchers).

Done when: one HTML file, zero external requests, screenshot clean, receipt logged.
