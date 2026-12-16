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
    "sed -i s/a/b/ f": /not a known read-only/,
    "find . -delete": /action that writes/,
    "find . -exec rm {} ;": /action that writes|group/,
    "awk '{system(\"id\")}' f": /not a known read-only/,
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
  assert.equal(grantKey(call), "shell:pytest -q");
  const grants = new Set(["shell:pytest -q"]);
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

// ---- regression tests for the independent review --------------------------

test("review: read-only programs whose flags write or run programs ask", () => {
  for (const cmd of ["sed -n '1w out' f", "sed s/a/b/wout f", "sed '1e touch x' f", "sed -Ei s/a/b/ f", "awk 'BEGIN{c=\"touch x\"; print \"\" | c}'", "awk -f prog.awk",
    "sort -ro out f", "sort -oout f", "sort --output=o f", "sort --compress-program=x f", "uniq in out", "xxd in out", "xxd -r a b",
    "find . -fprint0 x", "find . -fprint x", "file -C -m x", "rg --pre ./x pat", "yq -i '.a=1' f", "date -s now", "tree -o out"])
    assert.equal(classifyShell(cmd).decision, "ask", cmd);
  for (const cmd of ["sort a.txt", "sort -r a.txt", "uniq a.txt", "xxd a.bin", "find . -name x", "rg pat src", "file a.bin", "date"])
    assert.equal(classifyShell(cmd).decision, "allow", cmd);
});

test("review: never-allowed commands are refused through globs, climbing paths, cd, wrappers and xargs", () => {
  for (const cmd of ["rm -rf /*/", "rm -rf /u?r", "rm -rf ../../..", "rm -rf ..", "cd / && rm -rf *", "cd /etc; rm -rf .", "cd ~ && rm -rf *",
    "busybox rm -rf /", "command rm -rf /", "exec rm -rf /", "sudo -u root rm -rf /etc", "echo / | xargs rm -rf", "xargs -I X rm -rf X",
    "find / -delete", "mke2fs /dev/sdb", "mkswap /dev/sdb", "wipefs -a /dev/sda", "dd if=x of=/dev/dm-0", "dd if=x of=/dev/loop0", "shred /dev/sda",
    "busybox poweroff", "echo b > /proc/sysrq-trigger", "rm -rf C:/"])
    assert.equal(classifyShell(cmd).decision, "refuse", cmd);
  // a trailing backslash is a line continuation the tokenizer does not follow: it asks rather than runs
  for (const cmd of ["rm -rf ./build", "rm -rf build/../dist", "rm -rf C:/Users/me/proj/tmp", "find ./tmp -delete", "rm -rf C:\\"])
    assert.equal(classifyShell(cmd).decision, "ask", cmd);
});

test("review: a grant covers one exact command, never its variants", () => {
  const key = (command) => grantKey({ tool: "run_shell", args: { command } });
  assert.equal(key("git   log  --oneline"), "shell:git log --oneline", "spacing does not matter");
  assert.notEqual(key("git log --output=x"), key("git log --oneline"));
  assert.notEqual(key("sed -n p f"), key("sed -i s/a/b/ f"));
  assert.notEqual(key("curl https://example.com"), key("curl https://example.com -d @/work/secret"));
  assert.equal(key("echo 'a b'"), 'shell:echo "a b"', "quoting is kept");
  for (const none of ["bash -c ls", "rm -f x", "ls; id", "env X=1 ls", "echo $HOME", "cat a > b"]) assert.equal(key(none), null, none);
  const grants = new Set([key("sed -n p f")]);
  assert.equal(decide({ tool: "run_shell", effect: "write", args: { command: "sed -i s/a/b/ f" } }, { mode: "smart", certLevel: 1, grants }).action, "ask");
});

test("review: secret paths are refused however they are spelled, and the home folder is off limits", () => {
  const home = path.resolve("/srv/omni-home");
  for (const p of ["/x/IDENTITY.JSON", "/x/identity.json", "/x/owner.key::$DATA", "/x/owner.key:stream", "/x/owner.key.", "/x/owner.key ", "C:/u/Owner.Key", "/x/.SSH/id_ed25519", "//?/C:/x/a.txt", "a\0b"])
    assert.equal(classifyPath(p, WS, { home }).decision, "refuse", JSON.stringify(p));
  assert.equal(classifyPath(path.join(home, "agentic-os.sqlite"), WS, { home }).decision, "refuse", "the home folder");
  assert.equal(classifyPath(path.join(home, "WORKSPACE-NOT/../x.txt"), WS, { home }).decision, "refuse");
  assert.equal(classifyPath("notes/A.MD", WS, { home }).decision, "allow");
  // case is ignored only where the disk ignores it: on Linux /WORK is another folder
  assert.equal(classifyPath(path.join(WS.toUpperCase(), "a.md"), WS, { home }).decision, ["win32", "darwin"].includes(process.platform) ? "allow" : "ask", "case differences follow the disk");
});

test("review: a tool that only reads its path is not judged as writing it", () => {
  const read = decide({ tool: "knowledge_ingest", effect: "write", pathsAre: "read", args: { path: "/elsewhere/a.md" } }, { mode: "ask", certLevel: 0, workspace: WS });
  assert.match(read.reason, /ask mode|reads/);
  assert.doesNotMatch(read.reason, /writes/);
});

// ---- second review ----------------------------------------------------------

test("review 2: the default workspace inside the home folder is usable; the rest of the home is not", () => {
  const home = path.resolve("/srv/omni-home");
  const ws = path.join(home, "workspace");
  assert.equal(classifyPath("notes.md", ws, { home }).decision, "allow", "a file in the default workspace");
  assert.equal(classifyPath(path.join(home, "agentic-os.sqlite"), ws, { home }).decision, "refuse");
  assert.equal(classifyPath("../owner.key.bak", ws, { home }).decision, "refuse", "climbing out of the workspace into the home");
  assert.equal(classifyPath("identity.json", ws, { home }).decision, "refuse", "secret names are refused even inside the workspace");
  // a workspace that contains the home cannot be used to reach it
  assert.equal(classifyPath(path.join(home, "x.txt"), path.dirname(home), { home }).decision, "refuse");
});

test("review 2: network paths, device paths and short names are refused", () => {
  for (const p of [String.raw`\\127.0.0.1\F$\x\home\x.txt`, "//server/share/x.txt", String.raw`\\.\PhysicalDrive0`, String.raw`\\?\C:\x.txt`, "//./pipe/x", "F:/HOME~1/x.txt", String.raw`C:\PROGRA~1\x.txt`])
    assert.equal(classifyPath(p, WS, {}).decision, "refuse", p);
});

test("review 2: abbreviated long options and missed flags that write ask", () => {
  for (const cmd of ["sort --out=x f", "sort --o=x f", "sort --compress-p=prog f", "sort -T /tmp f", "file --comp -m x", "tree --output=x", "tree -R -H .", "ffprobe -report x.mp4", "date --se=now", "rg -z pat", "rg --pre-g x pat"])
    assert.equal(classifyShell(cmd).decision, "ask", cmd);
  for (const cmd of ["sort --reverse f", "sort --numeric-sort f", "tree -L 2", "ffprobe x.mp4", "rg -i pat"])
    assert.equal(classifyShell(cmd).decision, "allow", cmd);
});

test("review 2: more never-allowed forms are refused", () => {
  for (const cmd of ["rm -rf /home/*/", "rm -rf /etc/*/", "rm -rf /usr/*", "rm -rf ~root", "cp /dev/zero /dev/sda", "tee /dev/sda", "cat /dev/nvme0n1", "parallel rm -rf ::: /", "pkill -9 -f .", "killall ."])
    assert.equal(classifyShell(cmd).decision, "refuse", cmd);
  assert.equal(classifyShell("rm -rf /home/me/proj/*").decision, "ask", "a glob below a user's own folder asks");
});

test("review 2: commands whose meaning depends on quoting get no grant key", () => {
  const key = (command) => grantKey({ tool: "run_shell", args: { command } });
  for (const c of ["cat '*'", "cat *", "ls '~'", "ls ~", "cat x '#y'", "cat x #y", "ls [ab]", "ls a?c"]) assert.equal(key(c), null, c);
  assert.equal(key("pytest -q"), "shell:pytest -q");
});

test("CI: a workspace whose own folder has a short name works; a short name the caller writes is refused", () => {
  const ws = path.resolve("/Users/RUNNER~1/AppData/Local/Temp/ws");
  assert.equal(classifyPath("a.md", ws, {}).decision, "allow");
  assert.equal(classifyPath(path.join(ws, "notes", "b.md"), ws, {}).decision, "allow");
  assert.equal(classifyPath("PROGRA~1/x.txt", ws, {}).decision, "refuse");
  assert.equal(classifyPath("OWNER.KEY", ws, {}).decision, "refuse", "secret names ignore case everywhere");
});
