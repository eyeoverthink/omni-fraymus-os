const state = {
  boot: null,
  architecture: null,
  tools: [],
  agents: [],
  processes: [],
  components: [],
  workflows: [],
  artifacts: [],
  memory: [],
  ledger: [],
  ledgerVerification: null,
  chain: [],
  transmutation: null,
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  return element;
}

function clear(element) {
  while (element.firstChild) element.removeChild(element.firstChild);
}

function showNotice(message, isError = false) {
  const notice = $("#notice");
  notice.textContent = message;
  notice.classList.toggle("error", isError);
  notice.classList.remove("hidden");
  clearTimeout(showNotice.timer);
  showNotice.timer = setTimeout(() => notice.classList.add("hidden"), isError ? 9000 : 5000);
}

async function api(path, { method = "GET", body } = {}) {
  const headers = {};
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    headers["x-agentic-os"] = "1";
  }
  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw new Error(data.error?.message || `${method} ${path} failed with HTTP ${response.status}`);
  }
  return data;
}

function shortHash(hash, size = 14) {
  return hash ? `${hash.slice(0, size)}…` : "—";
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatTime(ms) {
  if (!ms) return "—";
  return new Date(ms).toLocaleString();
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return "—";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function parseInput(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return "";
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (["true", "false", "null"].includes(trimmed) || trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"')) {
    try { return JSON.parse(trimmed); } catch { return text; }
  }
  return text;
}

function pill(text, cls = "neutral") {
  return node("span", `pill ${cls}`, text);
}

function kv(key, value) {
  const row = node("div", "kv");
  row.append(node("div", "key", key), node("div", "value", value));
  return row;
}

function pre(value) {
  const element = node("pre");
  element.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return element;
}

function setConnection(ok, message) {
  const connection = $("#connection");
  connection.className = `connection ${ok ? "ok" : "bad"}`;
  connection.textContent = message;
}

async function loadCore() {
  const [boot, architecture, tools] = await Promise.all([
    api("/api/boot"),
    api("/api/architecture"),
    api("/api/tools"),
  ]);
  state.boot = boot;
  state.architecture = architecture.architecture;
  state.tools = tools.tools || [];
}

async function loadAgents() {
  state.agents = (await api("/api/agents")).agents || [];
}

async function loadProcesses() {
  const status = $("#process-filter")?.value || "";
  state.processes = (await api(`/api/processes?limit=100${status ? `&status=${encodeURIComponent(status)}` : ""}`)).processes || [];
}

async function loadComposer() {
  const [components, workflows] = await Promise.all([api("/api/components"), api("/api/workflows")]);
  state.components = components.components || [];
  state.workflows = workflows.workflows || [];
}

async function loadArtifacts() {
  state.artifacts = (await api("/api/registry")).artifacts || [];
}

async function loadMemory(query = "") {
  state.memory = (await api(`/api/memory?limit=100${query ? `&query=${encodeURIComponent(query)}` : ""}`)).memory || [];
}

async function loadLedger() {
  const kind = $("#ledger-kind")?.value.trim() || "";
  const [verification, ledger] = await Promise.all([
    api("/api/ledger/verify"),
    api(`/api/ledger?limit=160${kind ? `&kind=${encodeURIComponent(kind)}` : ""}`),
  ]);
  state.ledgerVerification = verification.verification;
  state.ledger = ledger.ledger || [];
}

function renderCards() {
  const container = $("#boot-cards");
  clear(container);
  const boot = state.boot;
  if (!boot) return;
  const cards = [
    ["Agents", boot.counts?.agents ?? 0, "registered operating identities"],
    ["Processes", boot.counts?.processes ?? 0, Object.entries(boot.processes || {}).map(([k, v]) => `${k}: ${v}`).join(" · ") || "no process rows"],
    ["Artifacts", boot.counts?.artifacts ?? 0, "signed registry entries"],
    ["Ledger", boot.ledger?.ok ? "verified" : "failed", `${boot.ledger?.count ?? 0} entries · head ${shortHash(boot.ledger?.head)}`],
  ];
  for (const [label, value, detail] of cards) {
    const card = node("div", "card");
    card.append(node("div", "label", label), node("div", "value", value), node("div", "detail", detail));
    container.append(card);
  }
}

function renderOverview() {
  renderCards();
  const arch = $("#architecture");
  clear(arch);
  if (state.architecture) {
    arch.append(
      kv("Abstraction", state.architecture.abstraction),
      kv("Users", (state.architecture.users || []).map((x) => `${x.id} (${x.role})`).join("; ")),
      kv("Processes", state.architecture.processes),
      kv("System calls", state.architecture.systemCalls),
      kv("Programs", state.architecture.programs),
      kv("Security", state.architecture.security),
      kv("Observability", state.architecture.observability),
      kv("Storage plane", "4 KiB file-backed slab: read-only weights/n-gram region, KV ring, append-only binary WAL, reserved ECS registry region"),
    );
  }
  const resources = $("#resources");
  clear(resources);
  const r = state.boot?.resources;
  if (r) {
    $("#uptime-pill").textContent = `uptime ${formatDuration(r.uptime)}`;
    const metrics = [
      ["RSS", r.rss, r.totalMemory],
      ["Heap", r.heapUsed, r.rss || r.totalMemory],
      ["Free memory", r.freeMemory, r.totalMemory],
    ];
    for (const [label, value, max] of metrics) {
      const row = node("div", "metric");
      const head = node("div", "metric-head");
      head.append(node("span", "", label), node("span", "", `${formatBytes(value)} / ${formatBytes(max)}`));
      const meter = node("div", "meter");
      const fill = node("span");
      fill.style.width = `${Math.max(2, Math.min(100, (value / Math.max(1, max)) * 100))}%`;
      meter.append(fill);
      row.append(head, meter);
      resources.append(row);
    }
    resources.append(kv("Node", r.node), kv("Runtime home", r.home), kv("CPUs", r.cpus));
  }

  const nvmeBox = $("#nvme-telemetry");
  clear(nvmeBox);
  const nvme = state.boot?.nvme;
  if (nvme) {
    $("#nvme-pill").textContent = nvme.wal?.ok ? "WAL verified" : "WAL failed";
    $("#nvme-pill").className = `pill ${nvme.wal?.ok ? "ok" : "bad"}`;
    nvmeBox.append(
      kv("Implementation", nvme.implementation),
      kv("Slab", `${formatBytes(nvme.bytes)} � page ${formatBytes(nvme.pageBytes)} � generation ${nvme.generation}`),
      kv("Weights/n-gram", `${formatBytes(nvme.layout.weights.bytes)} at page ${nvme.layout.weights.startPage}`),
      kv("KV ring", `${nvme.kvRing.slots} slots � ${formatBytes(nvme.kvRing.slotBytes)} � cursor ${nvme.kvRing.cursor}`),
      kv("Binary WAL", `${nvme.wal.validRecords} valid records � head page ${nvme.wal.superblockHead} � tip ${shortHash(nvme.wal.tip, 18)}`),
      kv("Prefetch", `${nvme.prefetch.operations} operations � ${nvme.prefetch.residentPages} resident pages`),
      kv("Boundary", nvme.limitations.join(" ")),
    );
  }

  const catalog = $("#tool-catalog");
  clear(catalog);
  $("#tool-count").textContent = `${state.tools.length} tools`;
  for (const tool of state.tools) {
    const card = node("div", "tool");
    const title = node("strong", "", tool.name);
    const desc = node("p", "", tool.description || "No description");
    const effect = pill(tool.effect, tool.effect === "read" ? "ok" : tool.effect === "write" ? "write" : "neutral");
    effect.classList.add("effect");
    card.append(title, desc, effect);
    catalog.append(card);
  }
}

function renderAgents() {
  const list = $("#agent-list");
  clear(list);
  $("#agent-count").textContent = String(state.agents.length);
  if (!state.agents.length) list.append(node("div", "item-body muted", "No agents registered."));
  for (const agent of state.agents) {
    const item = node("div", "item");
    const head = node("div", "item-head");
    head.append(node("div", "item-title", agent.id), pill(agent.status || "registered", agent.status === "resident" ? "ok" : "neutral"));
    const body = node("div", "item-body", `${agent.role}${agent.description ? ` — ${agent.description}` : ""}`);
    const caps = node("div", "cap-list");
    for (const cap of agent.capabilities || []) caps.append(node("span", "cap", cap));
    const meta = node("div", "item-meta");
    meta.append(pill(`updated ${formatTime(agent.updated)}`));
    item.append(head, body, caps, meta);
    list.append(item);
  }
}

function processStatusPill(status) {
  const cls = status === "completed" ? "ok" : status === "failed" ? "bad" : status === "running" ? "" : "neutral";
  return pill(status, cls);
}

function renderProcesses() {
  const list = $("#process-list");
  clear(list);
  $("#process-count").textContent = String(state.processes.length);
  if (!state.processes.length) list.append(node("div", "item-body muted", "No processes in this view."));
  for (const process of state.processes) {
    const item = node("div", "item");
    const head = node("div", "item-head");
    const title = node("div", "item-title", `${process.kind} · ${process.id.slice(0, 8)}`);
    head.append(title, processStatusPill(process.status));
    const body = node("div", "item-body");
    body.textContent = `agent ${process.agent} · created ${formatTime(process.created)}${process.error ? ` · error: ${process.error}` : ""}`;
    const meta = node("div", "item-meta");
    meta.append(pill(`priority ${process.priority}`), pill(`${(process.trace || []).length} trace events`));
    if (process.status === "queued") {
      const cancel = node("button", "button danger small", "Cancel");
      cancel.type = "button";
      cancel.addEventListener("click", async () => {
        try {
          await api(`/api/processes/${process.id}/cancel`, { method: "POST", body: {} });
          showNotice(`Cancelled process ${process.id}`);
          await refreshProcesses();
        } catch (error) { showNotice(error.message, true); }
      });
      meta.append(cancel);
    }
    item.append(head, body, meta);
    if (process.result) item.append(pre(process.result));
    if (process.error) item.append(pre({ error: process.error, trace: process.trace }));
    list.append(item);
  }
}

function workflowOptions(select) {
  clear(select);
  for (const workflow of state.workflows) {
    const option = node("option", "", `${workflow.name} (${workflow.inputType}→${workflow.outputType})`);
    option.value = workflow.name;
    select.append(option);
  }
}

function renderComponents() {
  const list = $("#component-list");
  clear(list);
  $("#component-count").textContent = String(state.components.length);
  const picker = $("#component-picker");
  clear(picker);
  for (const component of state.components) {
    const card = node("div", "component");
    card.append(
      node("strong", "", `${component.name}@${component.version}`),
      node("div", "signature", `${component.manifest.input} → ${component.output}`),
      node("div", "item-body", component.manifest.description || component.manifest.operation),
    );
    const meta = node("div", "item-meta");
    meta.append(pill(component.manifest.operation), pill(shortHash(component.hash, 10)));
    card.append(meta);
    list.append(card);
    const option = node("option", "", `${component.name} (${component.manifest.input}→${component.manifest.output})`);
    option.value = component.name;
    picker.append(option);
  }
}

function renderChain() {
  const container = $("#chain-steps");
  clear(container);
  container.classList.toggle("empty", state.chain.length === 0);
  if (!state.chain.length) {
    container.textContent = "No steps yet.";
    return;
  }
  state.chain.forEach((name, index) => {
    const row = node("div", "chain-step");
    row.append(node("span", "", `${index + 1}. ${name}`));
    const remove = node("button", "button danger small", "Remove");
    remove.type = "button";
    remove.addEventListener("click", () => {
      state.chain.splice(index, 1);
      renderChain();
    });
    row.append(remove);
    container.append(row);
  });
}

function renderWorkflows() {
  const list = $("#workflow-list");
  clear(list);
  $("#workflow-count").textContent = String(state.workflows.length);
  workflowOptions($("#workflow-run-select"));
  workflowOptions($("#workflow-process-select"));
  if (!state.workflows.length) list.append(node("div", "item-body muted", "No persistent workflows yet."));
  for (const workflow of state.workflows) {
    const item = node("div", "item");
    const head = node("div", "item-head");
    head.append(node("div", "item-title", workflow.name), pill(`${workflow.inputType} → ${workflow.outputType}`, "ok"));
    const body = node("div", "item-body", `${workflow.chain.length} steps · agent ${workflow.agent} · created ${formatTime(workflow.created)}`);
    const meta = node("div", "item-meta");
    meta.append(pill(`sample ${JSON.stringify(workflow.verification?.output)}`), pill(`chain ${shortHash(workflow.verification?.chainHash, 10)}`));
    item.append(head, body, meta, pre(workflow.chain));
    list.append(item);
  }
}

function renderComposer() {
  renderComponents();
  renderChain();
  renderWorkflows();
}

function renderVerification() {
  const summary = $("#verification-summary");
  const ir = $("#ir-summary");
  clear(summary);
  clear(ir);
  const result = state.transmutation;
  if (!result) {
    summary.textContent = "Run a transmutation to inspect evidence.";
    summary.className = "verification-summary muted";
    $("#verification-pill").textContent = "idle";
    return;
  }
  const pass = result.verification?.summary?.pass;
  $("#verification-pill").textContent = pass ? "pass" : "not proven";
  $("#verification-pill").className = `pill ${pass ? "ok" : "bad"}`;
  summary.className = "verification-summary";
  summary.append(
    node("strong", "", pass ? "Executed verification passed for available executable targets." : "Verification did not prove all executable forms."),
    pre(result.verification || {}),
  );
  ir.append(
    kv("IR hash", result.irHash),
    kv("Source hash", result.sourceHash),
    kv("VSA fingerprint", `${result.vsa?.hash} · energy ${result.vsa?.energy}`),
    kv("Evaluation", JSON.stringify(result.evaluation)),
  );
}

function renderForms() {
  const container = $("#forms");
  clear(container);
  const forms = state.transmutation?.forms || {};
  const entries = Object.entries(forms);
  container.classList.toggle("empty", entries.length === 0);
  if (!entries.length) {
    container.textContent = "No forms yet.";
    return;
  }
  container.classList.remove("empty");
  for (const [name, form] of entries) {
    const section = node("section", "form-output");
    const head = node("header");
    const verification = state.transmutation.verification?.[name];
    const status = verification?.status || (form.error ? "not-emitted" : "emitted");
    head.append(node("strong", "", name), pill(status, verification?.pass === true ? "ok" : form.error ? "bad" : "neutral"));
    section.append(head);
    if (form.error) section.append(pre(form.error));
    else if (form.source) section.append(pre(form.source));
    else section.append(pre(form.output ?? form));
    container.append(section);
  }
}

function renderArtifacts() {
  const list = $("#artifact-list");
  clear(list);
  $("#artifact-count").textContent = String(state.artifacts.length);
  if (!state.artifacts.length) list.append(node("div", "item-body muted", "No artifacts registered."));
  for (const artifact of state.artifacts) {
    const item = node("div", "item");
    const head = node("div", "item-head");
    head.append(node("div", "item-title", artifact.id), pill(artifact.status, artifact.status === "active" ? "ok" : "neutral"));
    const body = node("div", "item-body", `hash ${artifact.hash}`);
    const meta = node("div", "item-meta");
    meta.append(pill(artifact.kind), pill(formatTime(artifact.created)));
    const verify = node("button", "button secondary small", "Verify");
    verify.type = "button";
    verify.addEventListener("click", async () => {
      try {
        const result = await api(`/api/registry/verify?name=${encodeURIComponent(artifact.name)}&version=${encodeURIComponent(artifact.version)}`);
        showNotice(`${artifact.id}: ${result.verification.ok ? "verified" : "verification failed"}\n${JSON.stringify(result.verification, null, 2)}`, !result.verification.ok);
      } catch (error) { showNotice(error.message, true); }
    });
    meta.append(verify);
    item.append(head, body, meta, pre(artifact.manifest));
    list.append(item);
  }
}

function renderMemory() {
  const list = $("#memory-list");
  clear(list);
  $("#memory-count").textContent = String(state.memory.length);
  if (!state.memory.length) list.append(node("div", "item-body muted", "No memory rows in this view."));
  for (const memory of state.memory) {
    const item = node("div", "item");
    const head = node("div", "item-head");
    head.append(node("div", "item-title", `${memory.agent} · ${memory.kind}`), pill(shortHash(memory.hash, 12)));
    const body = node("div", "item-body", memory.content);
    const meta = node("div", "item-meta");
    meta.append(pill(formatTime(memory.created)), pill(`metadata ${Object.keys(memory.metadata || {}).length}`));
    item.append(head, body, meta);
    if (Object.keys(memory.metadata || {}).length) item.append(pre(memory.metadata));
    list.append(item);
  }
}

function renderAudit() {
  const cards = $("#audit-cards");
  clear(cards);
  const verification = state.ledgerVerification;
  const entries = verification?.count ?? 0;
  const errors = verification?.errors?.length ?? 0;
  const head = verification?.head || "";
  for (const [label, value, detail] of [
    ["Chain state", verification?.ok ? "verified" : "failed", verification?.ok ? "all rows pass hash and signature verification" : "inspect errors before trusting audit state"],
    ["Entries", entries, `${errors} verification errors`],
    ["Head", shortHash(head, 20), head || "—"],
  ]) {
    const card = node("div", "card");
    card.append(node("div", "label", label), node("div", "value", value), node("div", "detail", detail));
    cards.append(card);
  }
  const pillElement = $("#ledger-pill");
  pillElement.textContent = verification?.ok ? `verified · ${entries}` : "failed";
  pillElement.className = `pill ${verification?.ok ? "ok" : "bad"}`;
  const list = $("#ledger-list");
  clear(list);
  for (const row of state.ledger) {
    const line = node("div", "ledger-row");
    line.append(
      node("span", "hash", `#${row.seq}`),
      node("span", "kind", row.kind),
      node("span", "actor", row.actor),
      node("span", "payload", `${JSON.stringify(row.payload)} · ${shortHash(row.hash, 18)}`),
    );
    list.append(line);
  }
}

async function refreshOverview() {
  await loadCore();
  renderOverview();
}

async function refreshAgents() {
  await loadAgents();
  renderAgents();
}

async function refreshProcesses() {
  await loadProcesses();
  renderProcesses();
}

async function refreshComposer() {
  await loadComposer();
  renderComposer();
}

async function refreshRegistry() {
  await loadArtifacts();
  renderArtifacts();
}

async function refreshMemory() {
  await loadMemory($("#memory-query")?.value.trim() || "");
  renderMemory();
}

async function refreshAudit() {
  await loadLedger();
  renderAudit();
}

async function refreshAll() {
  await refreshOverview();
  await Promise.all([refreshAgents(), refreshProcesses(), refreshComposer(), refreshRegistry(), refreshMemory(), refreshAudit()]);
}

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function bindNavigation() {
  const titles = {
    overview: ["Overview", "Kernel, architecture, resources, and signed evidence."],
    agents: ["Agents", "Operating identities, capabilities, and registration."],
    processes: ["Processes", "Durable scheduler rows and bounded task intake."],
    composer: ["Composer", "Typed components, socket-checked chains, and persistent programs."],
    transmuter: ["Transmuter", "Bounded arithmetic DSL compilation and honest verification."],
    registry: ["Registry", "Signed immutable artifact manifests."],
    memory: ["Memory", "Bounded non-secret memory with hashes and receipts."],
    audit: ["Audit", "Signed hash-chained operating evidence."],
  };
  const activate = (view) => {
    if (!titles[view]) return;
    const button = $(`#nav button[data-view='${view}']`);
    $$("#nav button").forEach((x) => x.classList.toggle("active", x === button));
    $$(".view").forEach((x) => x.classList.toggle("active", x.id === `view-${view}`));
    $("#view-title").textContent = titles[view][0];
    $("#view-subtitle").textContent = titles[view][1];
  };
  $("#nav").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-view]");
    if (button) activate(button.dataset.view);
  });
  activate(new URLSearchParams(location.search).get("view") || location.hash.slice(1) || "overview");
}

function bindForms() {
  $("#agent-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = formData(event.currentTarget);
    try {
      await api("/api/agents", { method: "POST", body: {
        id: data.id,
        role: data.role,
        description: data.description,
        capabilities: data.capabilities ? data.capabilities.split(",").map((x) => x.trim()).filter(Boolean) : [],
      }});
      event.currentTarget.reset();
      showNotice(`Registered agent ${data.id}`);
      await Promise.all([refreshAgents(), refreshOverview()]);
    } catch (error) { showNotice(error.message, true); }
  });

  $("#process-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = formData(event.currentTarget);
    try {
      const result = await api("/api/processes", { method: "POST", body: {
        kind: data.kind,
        agent: data.agent || undefined,
        payload: data.payload,
      }});
      event.currentTarget.reset();
      showNotice(`Queued process ${result.process.id}`);
      await refreshProcesses();
      setTimeout(refreshProcesses, 250);
    } catch (error) { showNotice(error.message, true); }
  });

  $("#workflow-process-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = formData(event.currentTarget);
    try {
      const result = await api("/api/processes", { method: "POST", body: {
        kind: "workflow.run",
        agent: "kernel",
        payload: { workflow: data.workflow, input: parseInput(data.input) },
      }});
      showNotice(`Queued workflow process ${result.process.id}`);
      await refreshProcesses();
      setTimeout(refreshProcesses, 250);
    } catch (error) { showNotice(error.message, true); }
  });

  $("#add-step").addEventListener("click", () => {
    const value = $("#component-picker").value;
    if (!value) return;
    state.chain.push(value);
    renderChain();
  });

  $("#workflow-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = formData(event.currentTarget);
    try {
      const result = await api("/api/workflows", { method: "POST", body: {
        name: data.name,
        chain: [...state.chain],
        sampleInput: parseInput(data.sampleInput),
      }});
      state.chain = [];
      event.currentTarget.reset();
      showNotice(`Workflow ${result.workflow.name} verified and persisted`);
      await refreshComposer();
    } catch (error) { showNotice(error.message, true); }
  });

  $("#workflow-run-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = formData(event.currentTarget);
    try {
      const result = await api("/api/workflows/run", { method: "POST", body: { workflow: data.workflow, input: parseInput(data.input) }});
      showNotice(`Workflow output: ${JSON.stringify(result.run.output)}\n${JSON.stringify(result.run.trace, null, 2)}`);
      await refreshAudit();
    } catch (error) { showNotice(error.message, true); }
  });

  $("#transmute-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = formData(form);
    const targets = $$("#transmute-form input[name='target']:checked").map((x) => x.value);
    try {
      const result = await api("/api/transmuter/transmute", { method: "POST", body: { source: data.source, targets }});
      state.transmutation = result.transmutation;
      renderVerification();
      renderForms();
      showNotice("Transmutation completed. Inspect the verification labels before trusting emitted forms.");
    } catch (error) { showNotice(error.message, true); }
  });

  $("#artifact-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = formData(event.currentTarget);
    try {
      const manifest = JSON.parse(data.manifest);
      const result = await api("/api/registry", { method: "POST", body: { kind: data.kind, name: data.name, version: data.version, manifest }});
      event.currentTarget.reset();
      event.currentTarget.elements.version.value = "1.0.0";
      showNotice(`Registered ${result.artifact.id}`);
      await Promise.all([refreshRegistry(), refreshOverview()]);
    } catch (error) { showNotice(error.message, true); }
  });

  $("#memory-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = formData(event.currentTarget);
    try {
      const metadata = data.metadata?.trim() ? JSON.parse(data.metadata) : {};
      await api("/api/memory", { method: "POST", body: {
        agent: data.agent || undefined,
        kind: data.kind || undefined,
        content: data.content,
        metadata,
      }});
      event.currentTarget.reset();
      showNotice("Memory written and receipted.");
      await Promise.all([refreshMemory(), refreshAudit(), refreshOverview()]);
    } catch (error) { showNotice(error.message, true); }
  });
}

function bindControls() {
  $("#refresh").addEventListener("click", async () => {
    try {
      await refreshAll();
      showNotice("Operator state refreshed.");
    } catch (error) { showNotice(error.message, true); }
  });
  $("#verify-ledger").addEventListener("click", async () => {
    try {
      const result = await api("/api/ledger/verify");
      showNotice(`Ledger verification: ${result.verification.ok ? "PASS" : "FAIL"}\n${JSON.stringify(result.verification, null, 2)}`, !result.verification.ok);
      await refreshAudit();
    } catch (error) { showNotice(error.message, true); }
  });
  $("#process-refresh").addEventListener("click", () => refreshProcesses().catch((error) => showNotice(error.message, true)));
  $("#process-filter").addEventListener("change", () => refreshProcesses().catch((error) => showNotice(error.message, true)));
  $("#memory-search").addEventListener("click", () => refreshMemory().catch((error) => showNotice(error.message, true)));
  $("#memory-query").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      refreshMemory().catch((error) => showNotice(error.message, true));
    }
  });
  $("#ledger-filter").addEventListener("click", () => refreshAudit().catch((error) => showNotice(error.message, true)));
}

async function boot() {
  bindNavigation();
  bindForms();
  bindControls();
  try {
    await refreshAll();
    setConnection(true, "connected to local OS");
  } catch (error) {
    setConnection(false, "OS API unreachable");
    showNotice(error.message, true);
  }
  setInterval(() => {
    refreshOverview().catch(() => setConnection(false, "OS API unreachable"));
    refreshProcesses().catch(() => {});
  }, 5000);
}

boot();
