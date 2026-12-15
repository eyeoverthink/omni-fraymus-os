// A second system on the same home, for the two-systems tests. Started as a
// child process with AGENTIC_OS_HOME inherited. Does one kind of work for a
// while (or boots once) and prints one line of JSON.
const [mode, ms = "3000"] = process.argv.slice(2);
const out = { mode, ok: 0, errors: {}, actions: {} };
const count = (bag, key) => { bag[key] = (bag[key] || 0) + 1; };
try {
  if (mode === "boot") {
    const { bootKernel } = await import("../../../core/boot.mjs");
    bootKernel();
    out.ok = 1;
  } else {
    const ledger = await import("../../../core/ledger.mjs");
    const nvme = await import("../../../core/nvme.mjs");
    const until = Date.now() + Number(ms);
    let i = 0;
    while (Date.now() < until) {
      try {
        if (mode === "ledger") ledger.append("test.hammer", "operator", { pid: process.pid, i: i++ });
        else if (mode === "kv") nvme.kvWrite(`kv ${process.pid} ${i++}`);
        else if (mode === "reconcile") count(out.actions, ledger.reconcileMirror({ repair: true }).action);
        else throw Error(`unknown mode ${mode}`);
        out.ok += 1;
      } catch (error) { count(out.errors, error.code || error.message); }
      // a pause between operations, as real work has: a tight loop would hold
      // the home's lock almost all the time and starve the other system
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
} catch (error) { count(out.errors, error.code || error.message); out.fatal = String(error.message); }
console.log(JSON.stringify(out));
