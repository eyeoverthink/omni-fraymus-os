import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { classifyShell, tokenize, decide, grantKey, effectiveMode, classifyPath } from "../../control/index.mjs";

const WS = path.resolve("/work/project");

test("read-only shell commands run; anything not understood asks", () => {
  for (const ok of ["ls -la", "cat README.md | head -20", "grep -rn foo src && wc -l a.txt", "find . -name '*.js'", "timeout 5 sort a.txt", "echo 'a b' | tr a-z A-Z"])
    assert.equal(classifyShell(ok).decision, "allow", ok);
  const asks = {
    "rm -f a.txt": /not a known read-only/,
    "echo $(whoami)": /substitution/,
    "echo `id`": /substitution/,
    "cat a > b": /written to a file/,
    "sed -i s/a/b/ f": /in place/,
    "find . -delete": /action that writes/,
    "find . -exec rm {} ;": /action that writes|group/,
    "awk '{system(\"id\")}' f": /runs commands/,
    "bash -c 'ls'": /not a known read-only/,
    "python3 x.py": /not a known read-only/,
    "./run.sh": /by path/,
    "cat <<EOF": /here-document/,
    "(ls)": /subshell/,
    "echo \"$HOME\"": /expansion/,
    "ls\nrm x": /more than one line/,
    "echo 'unterminated": /unbalanced/,
    "curl https://example.com": /not a known read-only/,
  };
  for (const [cmd, why] of Object.entries(asks)) {
    const v = classifyShell(cmd);
    assert.equal(v.decision, "ask", cmd);
    assert.match(v.reason, why, cmd);
  }
});

test("hardline commands are refused, however they are written", () => {
  for (const bad of ["rm -rf /", "rm -rf /*", "rm -fr //", "rm -r -f /etc", "rm -rf /usr/", "rm -rf ~", "rm -rf /home/../", "sudo_like=1 rm -Rf /var",
    "mkfs.ext4 /dev/sda1", "dd if=/dev/zero of=/dev/sda", "cat x > /dev/nvme0n1", ":(){ :|:& };:", "kill -9 -1", "shutdown -h now", "systemctl reboot", "init 0"]) {
    const v = classifyShell(bad);
    assert.equal(v.decision, "refuse", `${bad}: ${v.reason}`);
  }
  for (const bad of ["X=1 rm -rf /", "env rm -rf /etc", "timeout 5 rm -rf ~", "sudo rm -rf /", "nice -n 5 mkfs /dev/sdb", "sudo -n shutdown now", "LANG=C sudo env dd of=/dev/sda"])
    assert.equal(classifyShell(bad).decision, "refuse", bad);
  assert.equal(classifyShell("A=1 git push").floor, "publish", "assignments do not hide a floor");
  // prose about dangerous commands is not a dangerous command
  assert.notEqual(classifyShell("echo 'never run rm -rf /'").decision, "refuse");
  assert.equal(classifyShell("rm -rf ./build").decision, "ask", "a workspace delete asks but is not refused");
});

test("publishing and payment commands are floors: they ask in every mode and cannot be granted", () => {
  for (const [cmd, fl] of [["git push origin main", "publish"], ["gh pr create --fill", "publish"], ["npm publish", "publish"], ["vercel deploy --prod", "publish"], ["docker push x", "publish"], ["curl https://api.stripe.com/v1/charges", "spend"]]) {
    const v = classifyShell(cmd);
    assert.equal(v.decision, "ask", cmd);
    assert.equal(v.floor, fl, cmd);
    for (const mode of ["smart", "auto"]) {
      const d = decide({ tool: "run_shell", effect: "write", args: { command: cmd } }, { mode, certLevel: 2, grants: new Set([grantKey({ tool: "run_shell", args: { command: cmd } }) ?? "x", "shell:git push", "tool:run_shell"]) });
      assert.equal(d.action, "ask", `${cmd} in ${mode}`);
      assert.equal(d.floor, fl);
    }
  }
});

test("the tokenizer keeps quoted operators as text", () => {
  const { tokens, complex } = tokenize("grep 'a;b|c' file && echo \"x && y\"");
  assert.equal(complex, null);
  assert.deepEqual(tokens.map((t) => t.value), ["grep", "a;b|c", "file", "&&", "echo", "x && y"]);
});

test("modes are capped by cert level", () => {
  assert.deepEqual(effectiveMode("auto", 0), { mode: "ask", lowered: true, reason: "cert level 0 allows at most ask" });
  assert.equal(effectiveMode("smart", 1).mode, "smart");
  assert.equal(effectiveMode("auto", 1).mode, "smart");
  assert.equal(effectiveMode("auto", 2).mode, "auto");
  assert.equal(effectiveMode("nonsense", 2).mode, "ask");
  const d = decide({ tool: "write_file", effect: "write", args: { path: "a.txt" } }, { mode: "auto", certLevel: 0, workspace: WS });
  assert.equal(d.action, "ask");
  assert.match(d.modeLowered, /cert level 0/);
});

test("each mode decides as documented", () => {
  const read = { tool: "library_search", effect: "read", args: { query: "x" } };
  const write = { tool: "write_file", effect: "write", args: { path: "a.txt" } };
  const ext = { tool: "web_search", effect: "external", args: { query: "x" } };
  const ctx = (mode) => ({ mode, certLevel: 2, workspace: WS, grants: new Set() });
  assert.equal(decide(read, ctx("plan")).action, "run");
  assert.equal(decide(write, ctx("plan")).action, "refuse");
  assert.equal(decide(read, ctx("ask")).action, "run");
  assert.equal(decide(write, ctx("ask")).action, "ask");
  assert.match(decide(write, ctx("ask")).reason, /^ask mode: every write call waits/);
  const lsInAsk = decide({ tool: "run_shell", effect: "write", args: { command: "ls" } }, ctx("ask"));
  assert.equal(lsInAsk.action, "ask");
  assert.doesNotMatch(lsInAsk.reason, /read-only commands/, "the reason never says read-only for a call that waits");
  assert.equal(decide(write, ctx("smart")).action, "ask", "a declared write is risky even inside the workspace");
  assert.equal(decide(ext, ctx("smart")).action, "ask");
  assert.equal(decide(ext, ctx("auto")).action, "run");
  assert.equal(decide({ tool: "mystery", args: {} }, ctx("smart")).action, "ask", "an undeclared effect is treated as a write");
});

test("grants apply in smart mode only, to exact keys only", () => {
  const call = { tool: "run_shell", effect: "write", args: { command: "pytest -q" } };
  assert.equal(grantKey(call), "shell:pytest");
  const grants = new Set(["shell:pytest"]);
  assert.equal(decide(call, { mode: "smart", certLevel: 1, grants }).action, "run");
  assert.equal(decide(call, { mode: "ask", certLevel: 1, grants }).action, "ask", "ask mode ignores grants");
  assert.equal(decide({ ...call, args: { command: "pytest -q; rm -rf build" } }, { mode: "smart", certLevel: 1, grants }).action, "ask", "a compound command is not covered");
  assert.equal(grantKey({ tool: "run_shell", args: { command: "bash -c ls" } }), null, "shells are never granted wholesale");
  assert.equal(grantKey({ tool: "browse_url", args: { url: "https://example.org/a" } }), "host:example.org");
  assert.equal(grantKey({ tool: "run_shell", args: { command: "git status && git push" } }), null);
});

test("paths: secrets refused, outside the workspace asks, deletes outside are a floor", () => {
  assert.equal(classifyPath("notes/a.md", WS).decision, "allow");
  assert.equal(classifyPath("../other/a.md", WS).decision, "ask");
  assert.equal(classifyPath("/home/u/.ssh/id_ed25519", WS).decision, "refuse");
  assert.equal(classifyPath(".env", WS).decision, "refuse", "even inside the workspace");
  assert.equal(classifyPath("/var/run/docker.sock", WS).decision, "refuse");
  assert.equal(classifyPath("/tmp/x", WS, { remove: true }).floor, "delete");
  const d = decide({ tool: "read_file", effect: "read", args: { path: "/home/u/.aws/credentials" } }, { mode: "auto", certLevel: 2, workspace: WS });
  assert.equal(d.action, "refuse");
});
