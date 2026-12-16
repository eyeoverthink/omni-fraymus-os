import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { freshHome, fakeRuntime, start, login, client } from "./helpers.mjs";

process.env.OMNI_HOME = freshHome("ui");
const uiRoot = path.resolve(import.meta.dirname, "../../ui");
const html = fs.readFileSync(path.join(uiRoot, "index.html"), "utf8");

/** Local files referenced by src= and href= (not in-page anchors or other sites). */
function references(text) {
  const out = new Set();
  for (const match of text.matchAll(/\b(?:src|href)\s*=\s*"([^"]+)"/g)) {
    const ref = match[1];
    if (ref.startsWith("#") || /^[a-z]+:/i.test(ref) || ref.startsWith("//")) continue;
    out.add(ref.split(/[?#]/)[0]);
  }
  return [...out];
}

test("every file index.html references exists", () => {
  const refs = references(html);
  assert.ok(refs.includes("/app.js") && refs.includes("/styles.css"), refs.join(", "));
  for (const ref of refs) assert.ok(fs.existsSync(path.join(uiRoot, ref.replace(/^\//, ""))), `missing ${ref}`);
  // and every module app.js imports
  const js = fs.readFileSync(path.join(uiRoot, "app.js"), "utf8");
  for (const match of js.matchAll(/\bimport\s+(?:[^"']+\s+from\s+)?["']([^"']+)["']/g)) {
    assert.ok(fs.existsSync(path.resolve(uiRoot, match[1].replace(/^\//, ""))), `missing import ${match[1]}`);
  }
});

test("the page has no inline script, inline style, inline handlers or outside resources", () => {
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    assert.match(script[1], /\bsrc="/, "a script without src");
    assert.equal(script[2].trim(), "", "inline script body");
  }
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /<style\b/i);
  const css = fs.readFileSync(path.join(uiRoot, "styles.css"), "utf8");
  const js = fs.readFileSync(path.join(uiRoot, "app.js"), "utf8");
  for (const text of [html, css, js]) assert.doesNotMatch(text, /https?:\/\/(?!localhost)[a-z]/i, "no CDN, font or outside URL");
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  assert.match(css, /prefers-color-scheme:\s*dark/);
  assert.match(css, /:focus-visible/);
});

test("approval cards and jobs show what the gate says, and verdicts can be given", () => {
  const js = fs.readFileSync(path.join(uiRoot, "app.js"), "utf8");
  // the card shows who made the request and the gate's floor, and offers no Approve for a refused call
  assert.match(js, /approval\.originText/);
  assert.match(js, /approval\.origin === "agent"/);
  assert.match(js, /approval\.floorClass/);
  assert.match(js, /approval\.refusedByGate/);
  assert.match(js, /if \(!approval\.refusedByGate\)[\s\S]{0,200}Approve/);
  // a finished job: Mark verified / Mark invalid, once
  assert.match(js, /Mark verified/);
  assert.match(js, /Mark invalid/);
  assert.match(js, /\/verdict`/);
  assert.match(js, /job\.verdict/);
  // the Agents screen: cert level, streak, effective mode
  assert.match(js, /agent\.certLevel/);
  assert.match(js, /currentStreak/);
  assert.match(js, /agent\.effectiveMode/);
});

test("the screens and their controls are labelled", () => {
  for (const screen of ["chat", "approvals", "inbox", "library", "knowledge", "agents", "record", "settings"]) {
    assert.match(html, new RegExp(`id="screen-${screen}"`), screen);
    assert.match(html, new RegExp(`href="#${screen}"`), `${screen} tab`);
  }
  // every input, select and textarea has a <label for>
  for (const control of html.matchAll(/<(input|select|textarea)\b[^>]*\bid="([^"]+)"/g)) {
    assert.match(html, new RegExp(`<label[^>]*for="${control[2]}"`), `no label for #${control[2]}`);
  }
  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1"/);
});

test("the server serves the UI to the owner with the right types", async () => {
  const { createServer } = await import("../../server/app.mjs");
  const { server, base } = await start(createServer, { runtime: fakeRuntime() });
  try {
    const owner = client(base, await login(server, base));
    const index = await owner.get("/");
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type"), /text\/html/);
    assert.match(index.text, /Omni Fraymus OS/);
    const types = { ".js": /text\/javascript/, ".css": /text\/css/ };
    for (const ref of references(html)) {
      const res = await owner.get(ref);
      assert.equal(res.status, 200, ref);
      const expected = types[path.extname(ref)];
      if (expected) assert.match(res.headers.get("content-type"), expected, ref);
    }
    const traversal = await owner.get("/..%2Fpackage.json");
    assert.ok([400, 404].includes(traversal.status));
    assert.equal((await owner.get("/missing.js")).status, 404);
    // a refused or malformed path answers a fixed message that never names a file-system path
    for (const bad of ["/index.html%00.js", "/%00", "/..%2F..%2Fpackage.json", "/%E0%A4%A", "/app.js%00", "/ui%5C..%5C..%5Cpackage.json", "/C:%5Cwindows%5Cwin.ini"]) {
      const res = await owner.get(bad);
      assert.ok([400, 404].includes(res.status), `${bad} answered ${res.status}`);
      assert.ok(!res.text.includes(uiRoot) && !res.text.includes(path.dirname(uiRoot)), `${bad} named a path: ${res.text}`);
      assert.doesNotMatch(res.text, /[A-Za-z]:\\|\/ui\/|ENOENT|EISDIR|ERR_/, `${bad}: ${res.text}`);
      assert.match(res.headers.get("content-type"), /application\/json/);
    }
  } finally {
    await server.shutdown();
  }
});
