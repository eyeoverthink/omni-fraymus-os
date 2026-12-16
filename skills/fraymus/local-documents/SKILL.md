---
name: local-documents
description: Create and read PDFs, spreadsheets (CSV/XLSX), Markdown/HTML reports and slide decks offline in the sandbox; use whenever Vaughn wants a document file.
---

# Skill: documents, offline

What is in the image today (checked): python3 stdlib (csv, sqlite3, zipfile, json), Pillow, numpy, PyYAML,
Playwright + Chromium, Node 22, ffmpeg. NOT installed: poppler, pandoc, LibreOffice, openpyxl, python-pptx, pypdf.
Install pure-Python ones once with @self-install (`pip install --target /work/tools/pylibs openpyxl python-pptx pypdf`);
after that they work offline forever. Keep outputs in /work/docs/<topic>/ and receipt each file.

## Reports and PDFs (no extra installs)
1. Write the report as one self-contained HTML file (inline CSS, inline SVG charts; no CDN links) - see
   @canvas-dashboards for charts. Add `@page { size: A4; margin: 16mm }` and `break-inside: avoid` on tables.
2. Print to PDF with Chromium (works offline):
       python3 -c "from playwright.sync_api import sync_playwright as s; p=s().start(); b=p.chromium.launch(); g=b.new_page(); g.goto('file:///work/docs/t/report.html'); g.pdf(path='/work/docs/t/report.pdf', format='A4', print_background=True); b.close(); p.stop()"
3. Check: file size > 0, `python3 /work/tools/shot.py file:///work/docs/t/report.html shot.png` looks right.
Markdown source? Convert simple Markdown to HTML yourself (headings, lists, tables, code) or install `markdown`.

## Spreadsheets
- CSV: `csv.DictWriter` (UTF-8, header row). Query big CSVs offline with sqlite3 (`.import` via Python).
- XLSX: openpyxl if installed (formulas, widths, freeze panes); otherwise give CSV and say XLSX needs openpyxl.
- Read XLSX without openpyxl: it is a zip; `xl/sharedStrings.xml` + `xl/worksheets/sheet1.xml` via zipfile + xml.etree.

## Decks
- Default: a single-file HTML deck (one `<section>` per slide, 16:9, arrow-key navigation, print CSS so the PDF step
  above gives one slide per page). Fraymus / eyeoverthink branding on the title slide.
- .pptx: python-pptx if installed; one idea per slide, at most ~6 bullets, speaker notes in notes.

## Reading PDFs
pypdf if installed (`PdfReader(f).pages[i].extract_text()`); scanned PDFs need OCR, which is not available
offline here: say so. Never claim you read a document you could not extract.

Done when: the file opens (screenshot or re-parse checked), sizes/pages reported, receipt logged.
