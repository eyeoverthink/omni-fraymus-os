#!/usr/bin/env node
// Omni Fraymus OS: the entry point.
//
//   node server/main.mjs              start the server (127.0.0.1:8080)
//   node server/main.mjs launch-link  print a new one-time launch link and exit
//
// Environment: OMNI_HOME (the home folder), OMNI_HOST and OMNI_PORT (where to
// listen), OMNI_ALLOW_LAN=1 (allow a non-loopback address).
//
// A launch link can be made only here, on the command line: no HTTP route
// makes one.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const host = process.env.OMNI_HOST || "127.0.0.1";
const port = Number(process.env.OMNI_PORT ?? 8080);

function displayHost(name) {
  if (name === "0.0.0.0" || name === "::") return "localhost";
  return name.includes(":") ? `[${name}]` : name;
}

async function launchLink() {
  const store = await import("../core/store.mjs");
  const { createAuth } = await import("./auth.mjs");
  const link = createAuth({ home: store.home }).launchUrl();
  console.log(`http://${displayHost(host)}:${port}${link}`);
  console.log("The link works once, for 10 minutes. If the server listens on another address, open the same /launch?token=... path there.");
}

async function start() {
  const store = await import("../core/store.mjs");
  const settings = store.kvGet("omni.settings", {});
  await import("../core/tools.mjs");
  const { bootKernel } = await import("../core/boot.mjs");
  try {
    bootKernel();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  const registerFile = path.join(root, "tools", "register.mjs");
  // confirming or resetting the knowledge base's embedder (POST /api/knowledge/embedder):
  // tools/register.mjs's own action when it has one (it acts on its live store), else the
  // store file directly (the running tools then see it after a restart)
  let knowledgeEmbedder = null;
  if (fs.existsSync(registerFile)) {
    try {
      const register = await import(pathToFileURL(registerFile).href);
      if (typeof register.knowledgeEmbedderAction === "function") knowledgeEmbedder = (action) => register.knowledgeEmbedderAction(action);
    } catch { /* reported below */ }
  }
  if (!knowledgeEmbedder) {
    try {
      const { createKnowledgeEmbedderAction } = await import("./knowledge-embedder.mjs");
      knowledgeEmbedder = createKnowledgeEmbedderAction({ home: store.home });
    } catch (error) {
      console.error(`The knowledge embedder action is unavailable (${error.message}).`);
    }
  }
  if (fs.existsSync(registerFile)) {
    try {
      const { registerOmniTools } = await import(pathToFileURL(registerFile).href);
      await registerOmniTools({ settings });
      console.log("Tools registered from tools/register.mjs.");
      try {
        const { registerMcpTools } = await import(pathToFileURL(registerFile).href);
        const added = await registerMcpTools();
        if (added.length) console.log(`MCP tools registered: ${added.join(", ")}`);
      } catch (error) {
        console.error(`MCP servers could not be reached (${error.message}); their tools are not registered.`);
      }
    } catch (error) {
      console.error(`tools/register.mjs could not register the tools (${error.message}); library, knowledge and web routes will answer 503.`);
    }
  } else {
    console.log("tools/register.mjs not found: library, knowledge and web tools are not registered; those routes answer 503.");
  }

  // the default agent: every new tool, in ask mode (it earns more through verdicts)
  {
    const { getAgent, registerAgent } = await import("../core/agents.mjs");
    if (!getAgent("assistant")) {
      registerAgent({
        id: "assistant",
        role: "the owner's assistant for the offline library, the knowledge base, research and production work",
        description: "Answers from the offline library and the knowledge base with citations; runs code in the sandbox and makes short videos when the owner allows it.",
        mode: "ask",
        defaultTools: ["library_search", "library_page", "place_lookup", "query_knowledge", "knowledge_ingest", "web_search", "browse_url", "run_shell", "run_python", "render_video", "read_skill", "memory_write", "memory_search", "routine_list", "routine_create", "routine_pause", "routine_resume", "routine_delete", "approval_request", "approval_list"],
        status: "resident",
      });
    }
  }

  const { createMinimalRuntime } = await import("./minimal-runtime.mjs");
  const agentFile = path.join(root, "agent", "index.mjs");
  let runtime;
  if (fs.existsSync(agentFile)) {
    try {
      const { createRuntime } = await import(pathToFileURL(agentFile).href);
      const { createEngine } = await import("../engines/index.mjs");
      const workspace = settings.workspace || process.env.OMNI_WORKSPACE || path.join(store.home, "workspace");
      fs.mkdirSync(workspace, { recursive: true });
      // the gate's path rules resolve relative paths in, and allow writes in, this folder
      process.env.OMNI_WORKSPACE ??= workspace;
      runtime = createRuntime({
        // read at each turn, so a change made in Settings applies to the next turn
        engineFor(agentId) {
          const current = store.kvGet("omni.settings", {}) ?? {};
          const name = current.agentEngines?.[agentId] ?? "default";
          const account = current.engines?.[name];
          if (!account) throw new Error(`No engine "${name}" is configured for ${agentId}: add engines.${name} in Settings.`);
          return createEngine(account);
        },
        skillsDir: settings.skillsDir || path.join(root, "skills"),
        // skills the owner allows although the skill guard flags them
        allowSkills: Array.isArray(settings.allowSkills) ? settings.allowSkills : [],
        workspace,
      });
    } catch (error) {
      console.error(`agent/index.mjs could not be loaded (${error.message}); chat is off.`);
      runtime = createMinimalRuntime({ reason: `the agent runtime failed to load (${error.message})` });
    }
  } else {
    console.log("agent/index.mjs not found: chat is off; every other screen works.");
    runtime = createMinimalRuntime();
  }
  await runtime.recover();

  // routines: each run is an ordinary job of its agent, through the same gate
  const routines = await import("../routines/index.mjs");
  routines.registerRoutineTools();
  const runner = routines.createRoutineRunner({
    // the text says who set the routine up: an agent's own routine is not the owner's words
    post: (r) => runtime.postMessage({
      threadId: r.threadId ?? undefined,
      agent: r.agent,
      text: `[Routine "${r.name}", set up by ${r.createdBy === "operator" ? "the owner" : `the agent ${r.createdBy}, not by the owner`}]
${r.instructions}`,
      actor: r.createdBy,
      kind: "task",
    }),
    isActive: (jobId) => ["queued", "running", "waiting_approval"].includes(runtime.getJob?.(jobId)?.status),
  });
  if (runtime.postMessage && !runtime.minimal) runner.start();

  // every 60 s: a job waiting on an approval that expired, or was decided while this
  // runtime missed it, continues
  const { startApprovalSweep } = await import("./sweep.mjs");
  const { getApproval } = await import("../core/approvals.mjs");
  const stopSweep = runtime.minimal ? () => {} : startApprovalSweep({
    runtime,
    getApproval,
    onResult: (out) => { if (out.resumed.length || out.failed.length) console.log(`Approval sweep: ${out.resumed.length} job(s) continued${out.failed.length ? `, ${out.failed.length} could not (${out.failed.map((f) => f.error).join("; ").slice(0, 300)})` : ""}.`); },
    onError: (error) => console.error(`Approval sweep failed: ${error.message}`),
  });

  const { createServer } = await import("./app.mjs");
  const server = createServer({ runtime, settings, home: store.home, knowledgeEmbedder });
  server.on("error", (error) => {
    console.error(`Could not listen on ${host}:${port}: ${error.message}`);
    process.exit(1);
  });
  server.on("listening", () => {
    const base = `http://${displayHost(host)}:${server.address().port}`;
    console.log(`Omni Fraymus OS listening on ${base}`);
    console.log(`Sign in by opening this link once (it works for 10 minutes): ${base}${server.auth.launchUrl()}`);
  });
  try {
    server.listen(port, host);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const stop = () => { runner.stop(); stopSweep(); return server.shutdown().then(() => process.exit(0)); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

const command = process.argv[2];
if (command === "launch-link") await launchLink();
else if (!command || command === "start") await start();
else {
  console.error(`Unknown command ${command}. Usage: node server/main.mjs [start | launch-link]`);
  process.exit(2);
}
