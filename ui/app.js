// Omni Fraymus OS: the owner's web app. No framework, no build step.
// Everything shown is built with createElement and textContent, never parsed
// from strings, so nothing an agent, a page or a document says can become
// markup here.

const $ = (selector) => document.querySelector(selector);

const state = {
  screen: "",
  agents: [],
  threadId: null,
  streaming: new Map(), // jobId -> element holding streamed text
  ledgerBefore: 0,
  ledgerKind: "",
};

// ------------------------------------------------------------------ helpers

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = String(value);
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

function when(ms) {
  if (!ms) return "";
  const date = typeof ms === "number" ? new Date(ms) : new Date(String(ms));
  return Number.isNaN(date.getTime()) ? String(ms) : date.toLocaleString();
}

function notice(message, isError = false) {
  const box = $("#notice");
  box.textContent = message;
  box.classList.toggle("error", isError);
  box.hidden = false;
  clearTimeout(notice.timer);
  notice.timer = setTimeout(() => { box.hidden = true; }, isError ? 10000 : 5000);
}

function empty(list, text) {
  clear(list).append(el("li", { class: "empty", text }));
}

/** Only http(s) links leave the app; anything else is shown as text. */
function safeHref(url) {
  try {
    const parsed = new URL(url, location.href);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

async function api(path, { method = "GET", body } = {}) {
  const init = {
    method,
    credentials: "same-origin",
    // The page is served with Referrer-Policy: no-referrer, under which a
    // browser sends "Origin: null" on POST. The server refuses that, so each
    // request asks for same-origin: the real Origin goes to this server only.
    referrerPolicy: "same-origin",
    headers: {},
  };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    location.href = "/launch";
    throw new Error("Signed out");
  }
  if (!response.ok || data.ok === false) throw new Error(data.error?.message || `${method} ${path} failed (${response.status})`);
  return data;
}

async function attempt(work) {
  try {
    return await work();
  } catch (error) {
    if (error.message !== "Signed out") notice(error.message, true);
    return undefined;
  }
}

// ------------------------------------------------------------------ routing

const SCREENS = ["chat", "approvals", "inbox", "library", "knowledge", "agents", "record", "settings"];
const LOADERS = {
  chat: loadChat,
  approvals: loadApprovals,
  inbox: loadInbox,
  library: async () => {},
  knowledge: async () => {},
  agents: loadAgents,
  record: () => loadLedger(true),
  settings: loadSettings,
};

function show(screen, { focus = true } = {}) {
  if (!SCREENS.includes(screen)) screen = "chat";
  state.screen = screen;
  for (const name of SCREENS) $(`#screen-${name}`).hidden = name !== screen;
  for (const link of document.querySelectorAll(".tabs a")) {
    if (link.dataset.screen === screen) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  document.title = `${screen[0].toUpperCase()}${screen.slice(1)} · Omni Fraymus OS`;
  if (focus) $(`#h-${screen}`).focus();
  attempt(LOADERS[screen]);
}

window.addEventListener("hashchange", () => show(location.hash.slice(1)));

// ------------------------------------------------------------------ events

function connectEvents() {
  const source = new EventSource("/api/events");
  const status = $("#connection");
  source.onopen = () => { status.textContent = "Live"; status.className = "connection live"; };
  source.onerror = () => { status.textContent = "Reconnecting"; status.className = "connection lost"; };
  source.onmessage = (message) => {
    let event;
    try { event = JSON.parse(message.data); } catch { return; }
    onEvent(event);
  };
}

function onEvent(event) {
  if (event.type === "text") {
    if (event.threadId === state.threadId && state.screen === "chat") streamText(event);
    return;
  }
  if (event.type === "approval") {
    refreshApprovalCount();
    if (state.screen === "approvals") attempt(loadApprovals);
    if (state.screen === "inbox") attempt(loadInbox);
  }
  if (event.type === "verdict") {
    if (state.screen === "agents") attempt(loadAgents);
    if (state.screen === "inbox") attempt(loadInbox);
  }
  if (["message", "job", "tool"].includes(event.type)) {
    if (state.screen === "chat") {
      attempt(loadThreads);
      if (event.threadId && event.threadId === state.threadId && (event.type === "message" || event.status)) attempt(() => openThread(state.threadId, { keepStreams: event.type !== "message" }));
    }
    if (state.screen === "inbox") attempt(loadInbox);
  }
}

async function refreshApprovalCount() {
  const data = await api("/api/approvals?status=pending").catch(() => null);
  if (!data) return;
  const badge = $("#approval-count");
  const n = data.approvals.length;
  badge.textContent = String(n);
  badge.hidden = n === 0;
  badge.setAttribute("aria-label", `${n} waiting`);
}

// ------------------------------------------------------------------ chat

async function loadAgentsList() {
  const data = await api("/api/agents");
  state.agents = data.agents.filter((agent) => !agent.ungated);
  for (const select of [$("#agent-picker"), $("#token-agent")]) {
    const current = select.value;
    clear(select);
    for (const agent of state.agents) select.append(el("option", { value: agent.id, text: `${agent.id} (${agent.role})` }));
    if (current) select.value = current;
  }
}

async function loadChat() {
  if (!state.agents.length) await loadAgentsList();
  await loadThreads();
  if (state.threadId) await openThread(state.threadId);
}

async function loadThreads() {
  const { threads } = await api("/api/threads");
  const list = clear($("#thread-list"));
  if (!threads.length) return empty(list, "No conversations yet.");
  for (const thread of threads) {
    const button = el("button", { type: "button", onclick: () => attempt(() => openThread(thread.id)) }, thread.title || thread.id);
    if (thread.id === state.threadId) button.setAttribute("aria-current", "true");
    list.append(el("li", {}, button));
  }
}

function messageRole(message) {
  const role = message.role || message.author || message.from || "agent";
  return ["owner", "user", "operator"].includes(role) ? "owner" : role;
}

function renderSources(sources) {
  if (!Array.isArray(sources) || !sources.length) return null;
  const items = sources.map((source) => {
    const title = source.title || source.path || source.url || "source";
    let link;
    const href = source.url ? safeHref(source.url) : null;
    if (href) link = el("a", { href, rel: "noopener noreferrer", target: "_blank" }, title);
    else if (source.book && source.path) link = el("a", { href: "#library", onclick: (e) => { e.preventDefault(); location.hash = "#library"; attempt(() => readPage(source.book, source.path)); } }, title);
    else link = el("span", {}, title);
    return el("li", {}, link, source.quote ? el("blockquote", {}, source.quote) : null);
  });
  return el("div", { class: "sources" }, el("strong", {}, "Sources"), el("ol", {}, items));
}

function renderMessage(message) {
  const role = messageRole(message);
  const text = message.text ?? message.content ?? "";
  return el("li", { class: `message ${role === "owner" ? "owner" : "agent"}` },
    el("p", { class: "who" }, role === "owner" ? "You" : (message.agent || role), message.created ? ` · ${when(message.created)}` : ""),
    el("p", { class: "text" }, typeof text === "string" ? text : JSON.stringify(text, null, 2)),
    renderSources(message.sources));
}

async function openThread(id, { keepStreams = false } = {}) {
  const { thread } = await api(`/api/threads/${encodeURIComponent(id)}`);
  state.threadId = thread.id;
  if (!keepStreams) state.streaming.clear();
  $("#thread-title").textContent = `${thread.title || "Conversation"} · with ${thread.agent}`;
  if (thread.agent) $("#agent-picker").value = thread.agent;
  const list = clear($("#messages"));
  for (const message of thread.messages || []) list.append(renderMessage(message));
  for (const node of state.streaming.values()) list.append(node);
  await loadThreads();
}

function streamText(event) {
  const piece = event.delta ?? event.text ?? event.chunk ?? "";
  let node = state.streaming.get(event.jobId);
  if (!node) {
    node = el("li", { class: "message agent streaming" }, el("p", { class: "who" }, event.agent || "Agent"), el("p", { class: "text" }));
    state.streaming.set(event.jobId, node);
    $("#messages").append(node);
  }
  node.querySelector(".text").textContent += piece;
  if (event.done) {
    node.classList.remove("streaming");
    state.streaming.delete(event.jobId);
  }
}

$("#new-thread").addEventListener("click", () => {
  state.threadId = null;
  state.streaming.clear();
  clear($("#messages"));
  $("#thread-title").textContent = "A new conversation.";
  for (const button of document.querySelectorAll("#thread-list button")) button.removeAttribute("aria-current");
  $("#composer-text").focus();
});

$("#composer").addEventListener("submit", (event) => {
  event.preventDefault();
  const textarea = $("#composer-text");
  const text = textarea.value.trim();
  if (!text) return;
  const agent = $("#agent-picker").value;
  const button = event.target.querySelector("button[type=submit]");
  button.disabled = true;
  attempt(async () => {
    const out = state.threadId
      ? await api(`/api/threads/${encodeURIComponent(state.threadId)}/messages`, { method: "POST", body: { text, agent } })
      : await api("/api/messages", { method: "POST", body: { text, agent } });
    textarea.value = "";
    state.threadId = out.threadId;
    await openThread(out.threadId);
  }).finally(() => { button.disabled = false; textarea.focus(); });
});

$("#composer-text").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) $("#composer").requestSubmit();
});

// ------------------------------------------------------------------ approvals

// The card shows what the gate says about the call (worked out on the server
// from the call itself), never what the agent says about it.
function approvalCard(approval, { decide = true } = {}) {
  const reasonId = `reason-${approval.id}`;
  const card = el("li", { class: "card" },
    el("h3", {}, el("code", {}, approval.tool || approval.action),
      approval.floorClass ? el("span", { class: "badge floor", text: `Floor: ${approval.floorClass} (always asks)` }) : null,
      approval.origin === "agent" ? el("span", { class: "badge warn", text: "Asked by the agent" }) : null,
      approval.refusedByGate ? el("span", { class: "badge floor", text: "The gate refuses this call" }) : null,
      el("span", { class: `badge ${approval.status === "pending" ? "warn" : "ok"}`, text: approval.status })),
    el("dl", { class: "facts" },
      el("dt", {}, "Agent"), el("dd", {}, approval.agent),
      el("dt", {}, "Who made this request"), el("dd", {}, approval.originText || "not recorded"),
      el("dt", {}, "Why the gate asks"), el("dd", {}, approval.reason || "not recorded"),
      approval.refusedByGate ? [el("dt", {}, "Why it cannot be approved"), el("dd", {}, approval.refusedByGate)] : null,
      el("dt", {}, "Asked"), el("dd", {}, when(approval.created)),
      approval.status === "pending"
        ? [el("dt", {}, "Expires"), el("dd", {}, when(approval.expires))]
        : [el("dt", {}, "Decided"), el("dd", {}, `${approval.decidedBy || ""} ${when(approval.decidedAt)} ${approval.decisionReason || ""}`.trim())]),
    el("p", { class: "small muted" }, "Exact arguments:"),
    el("pre", {}, JSON.stringify(approval.arguments, null, 2)));
  if (decide && approval.status === "pending") {
    const input = el("input", { id: reasonId, type: "text", maxlength: "1000" });
    const decideWith = (decision) => attempt(async () => {
      await api(`/api/approvals/${encodeURIComponent(approval.id)}/decide`, { method: "POST", body: { decision, reason: input.value } });
      notice(decision === "approved" ? `Approved ${approval.tool}: that exact call may run once.` : `Denied ${approval.tool}.`);
      refreshApprovalCount();
      if (state.screen === "approvals") await loadApprovals();
      if (state.screen === "inbox") await loadInbox();
    });
    const buttons = el("div", { class: "row" });
    // a call the gate refuses can never run: there is nothing to approve, only to deny
    if (!approval.refusedByGate) buttons.append(el("button", { type: "button", onclick: () => decideWith("approved") }, `Approve ${approval.tool || ""}`.trim()));
    else card.append(el("p", { class: "small" }, `Not approvable: ${approval.refusedByGate}`));
    buttons.append(el("button", { type: "button", class: "deny", onclick: () => decideWith("denied") }, "Deny"));
    card.append(
      el("label", { for: reasonId }, "Note (optional)"),
      el("div", { class: "row" }, input),
      buttons);
  }
  return card;
}

async function loadApprovals() {
  const status = $("#approval-filter").value;
  const { approvals } = await api(`/api/approvals?status=${encodeURIComponent(status)}`);
  const list = clear($("#approval-list"));
  if (!approvals.length) return empty(list, status === "pending" ? "Nothing is waiting for you." : "None.");
  for (const approval of approvals) list.append(approvalCard(approval));
}
$("#approval-filter").addEventListener("change", () => attempt(loadApprovals));

// ------------------------------------------------------------------ inbox

/** For a completed job: the owner's verdict, given once. It raises or resets the agent's cert level. */
function verdictControls(job) {
  if (job.status !== "completed") return null;
  if (job.verdict) return el("p", { class: "small" }, el("span", { class: `badge ${job.verdict === "VERIFIED" ? "ok" : "floor"}` }, job.verdict === "VERIFIED" ? "Marked verified" : "Marked invalid"));
  const row = el("div", { class: "row" });
  const give = (verdict) => attempt(async () => {
    for (const button of row.querySelectorAll("button")) button.disabled = true;
    const out = await api(`/api/jobs/${encodeURIComponent(job.id)}/verdict`, { method: "POST", body: { verdict } });
    notice(`${verdict === "VERIFIED" ? "Marked verified" : "Marked invalid"}. ${out.verdict.agent}: cert level ${out.cert.level}, streak ${out.cert.currentStreak}.`);
    clear(row).append(el("span", { class: `badge ${verdict === "VERIFIED" ? "ok" : "floor"}` }, verdict === "VERIFIED" ? "Marked verified" : "Marked invalid"));
  }).finally(() => { for (const button of row.querySelectorAll("button")) button.disabled = false; });
  row.append(
    el("button", { type: "button", class: "quiet", onclick: () => give("VERIFIED") }, "Mark verified"),
    el("button", { type: "button", class: "deny", onclick: () => give("INVALID") }, "Mark invalid"));
  return row;
}

function jobItem(job) {
  return el("li", {},
    el("strong", {}, job.title || job.kind || `Job ${job.id}`), " ",
    el("span", { class: "badge" }, job.status), " ",
    el("span", { class: "muted small" }, [job.agent, when(job.finished ?? job.finishedAt ?? job.updated ?? job.created)].filter(Boolean).join(" · ")),
    job.error ? el("p", { class: "small" }, String(job.error?.message ?? job.error)) : null,
    job.threadId ? el("p", { class: "small" }, el("a", { href: "#chat", onclick: () => { state.threadId = job.threadId; } }, "Open the conversation")) : null,
    verdictControls(job));
}

async function loadInbox() {
  const inbox = await api("/api/inbox");
  const approvals = clear($("#inbox-approvals"));
  if (!inbox.approvals.length) empty(approvals, "Nothing is waiting for you.");
  for (const approval of inbox.approvals) approvals.append(approvalCard(approval));
  for (const [id, jobs, none] of [["#inbox-waiting", inbox.waiting, "No job is waiting."], ["#inbox-failed", inbox.failed, "Nothing failed."], ["#inbox-finished", inbox.finished, "Nothing finished in the last day."]]) {
    const list = clear($(id));
    if (!jobs.length) empty(list, none);
    for (const job of jobs) list.append(jobItem(job));
  }
}

// ------------------------------------------------------------------ library

function resultList(results) {
  if (Array.isArray(results)) return results;
  if (results && Array.isArray(results.results)) return results.results;
  if (results && Array.isArray(results.hits)) return results.hits;
  return [];
}

$("#library-search").addEventListener("submit", (event) => {
  event.preventDefault();
  const q = $("#library-q").value.trim();
  attempt(async () => {
    const { results } = await api(`/api/library/search?q=${encodeURIComponent(q)}`);
    const list = clear($("#library-results"));
    const rows = resultList(results);
    if (!rows.length) return empty(list, "No pages found.");
    for (const row of rows) {
      const open = el("button", { type: "button", class: "quiet", onclick: () => attempt(() => readPage(row.book, row.path)) }, row.title || row.path);
      list.append(el("li", {}, open, row.book ? el("span", { class: "muted small" }, ` ${row.book}`) : null, row.snippet ? el("p", { class: "small" }, row.snippet) : null));
    }
  });
});

async function readPage(book, path) {
  const { page } = await api(`/api/library/page?book=${encodeURIComponent(book)}&path=${encodeURIComponent(path)}`);
  const reader = clear($("#library-reader"));
  reader.hidden = false;
  const heading = el("h2", { tabindex: "-1" }, page.title || path);
  reader.append(heading, el("p", { class: "muted small" }, `${book} · ${path}`), el("div", { class: "body" }, page.text ?? page.content ?? JSON.stringify(page, null, 2)));
  heading.focus();
}

$("#place-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const q = $("#place-q").value.trim();
  attempt(async () => {
    const { answer } = await api(`/api/places?q=${encodeURIComponent(q)}`);
    const box = clear($("#place-answer"));
    const text = typeof answer === "string" ? answer : answer?.answer ?? answer?.text;
    box.append(el("p", {}, text || "No answer."));
    if (answer && typeof answer === "object") {
      const sources = renderSources(answer.sources);
      if (sources) box.append(sources);
      box.append(el("details", {}, el("summary", {}, "Details"), el("pre", {}, JSON.stringify(answer, null, 2))));
    }
  });
});

// ------------------------------------------------------------------ knowledge

$("#knowledge-search").addEventListener("submit", (event) => {
  event.preventDefault();
  const q = $("#knowledge-q").value.trim();
  attempt(async () => {
    const { results } = await api(`/api/knowledge/search?q=${encodeURIComponent(q)}`);
    const box = clear($("#knowledge-results"));
    const rows = resultList(results);
    if (results?.answer) box.append(el("p", {}, results.answer));
    if (results?.fallback) box.append(el("p", { class: "muted small" }, `Nothing close enough in your documents; the library was searched instead (${typeof results.fallback === "string" ? results.fallback : "library"}).`));
    if (!rows.length && !results?.answer) return box.append(el("p", { class: "empty" }, "Nothing found."));
    const list = el("ol", { class: "list" });
    for (const row of rows) {
      list.append(el("li", {},
        el("strong", {}, row.title || row.source || row.path || "passage"),
        row.score !== undefined ? el("span", { class: "muted small" }, ` score ${Number(row.score).toFixed(3)}`) : null,
        el("blockquote", {}, row.text ?? row.quote ?? row.snippet ?? "")));
    }
    box.append(list);
  });
});

$("#knowledge-add").addEventListener("submit", (event) => {
  event.preventDefault();
  const title = $("#knowledge-title").value.trim();
  const text = $("#knowledge-text").value;
  attempt(async () => {
    await api("/api/knowledge/ingest", { method: "POST", body: { title, text } });
    event.target.reset();
    notice(`Added "${title}" to knowledge.`);
  });
});

// ------------------------------------------------------------------ agents

function agentCard(agent, modes) {
  const selectId = `mode-${agent.id}`;
  const grantId = `grant-${agent.id}`;
  const select = el("select", { id: selectId }, modes.map((mode) => el("option", { value: mode, selected: mode === agent.requestedMode }, mode)));
  const grantInput = el("input", { id: grantId, type: "text", placeholder: "tool:web_search", maxlength: "300" });
  const grants = agent.grants.length
    ? agent.grants.map((grant) => el("li", {}, el("code", {}, grant.key), " ",
      el("button", { type: "button", class: "deny", onclick: () => attempt(async () => {
        await api("/api/grants", { method: "DELETE", body: { key: grant.key, agent: agent.id } });
        await loadAgents();
      }) }, `Revoke ${grant.key}`)))
    : [el("li", { class: "empty" }, "No grants.")];
  return el("li", { class: "card" },
    el("h3", {}, agent.id, el("span", { class: "muted small" }, agent.role)),
    agent.description ? el("p", { class: "small" }, agent.description) : null,
    el("dl", { class: "facts" },
      el("dt", {}, "Cert level"), el("dd", {}, `${agent.certLevel} (streak ${agent.cert?.currentStreak ?? 0}, best ${agent.cert?.bestStreak ?? 0}; raised by the verdicts you give finished jobs)`),
      el("dt", {}, "Requested mode"), el("dd", {}, agent.requestedMode),
      el("dt", {}, "Effective mode"), el("dd", {}, agent.effectiveMode, agent.modeLowered ? el("span", { class: "muted small" }, ` (${agent.modeLowered})`) : null),
      el("dt", {}, "Tools"), el("dd", { class: "small" }, agent.defaultTools.join(", ") || "none")),
    el("div", { class: "row" },
      el("label", { for: selectId }, "Mode"), select,
      el("button", { type: "button", onclick: () => attempt(async () => {
        const out = await api(`/api/agents/${encodeURIComponent(agent.id)}/mode`, { method: "POST", body: { mode: select.value } });
        notice(`${agent.id}: requested ${out.agent.requestedMode}, effective ${out.agent.effectiveMode}.`);
        await loadAgents();
      }) }, "Set mode")),
    el("p", { class: "small muted" }, "Always allowed (grants apply in smart mode only and never cover a floor):"),
    el("ul", { class: "list" }, grants),
    el("div", { class: "row" },
      el("label", { for: grantId }, "New grant"), grantInput,
      el("button", { type: "button", class: "quiet", onclick: () => attempt(async () => {
        await api("/api/grants", { method: "POST", body: { key: grantInput.value.trim(), agent: agent.id } });
        await loadAgents();
      }) }, "Grant")));
}

async function loadAgents() {
  await loadAgentsList();
  const { agents, modes } = await api("/api/agents");
  const list = clear($("#agent-list"));
  for (const agent of agents.filter((a) => !a.ungated)) list.append(agentCard(agent, modes));
  await loadTokens();
}

async function loadTokens() {
  const { tokens } = await api("/api/agent-tokens");
  const list = clear($("#token-list"));
  if (!tokens.length) return empty(list, "No agent tokens.");
  for (const token of tokens) {
    list.append(el("li", {},
      el("strong", {}, token.label || "(no label)"), ` acts as ${token.agent}`,
      el("span", { class: "muted small" }, ` · made ${when(token.created)}${token.lastUsed ? ` · last used ${when(token.lastUsed)}` : ""} `),
      token.revoked
        ? el("span", { class: "badge" }, "revoked")
        : el("button", { type: "button", class: "deny", onclick: () => attempt(async () => {
          await api(`/api/agent-tokens/${encodeURIComponent(token.id)}`, { method: "DELETE" });
          await loadTokens();
        }) }, `Revoke ${token.label || "token"}`)));
  }
}

$("#token-form").addEventListener("submit", (event) => {
  event.preventDefault();
  attempt(async () => {
    const { token } = await api("/api/agent-tokens", { method: "POST", body: { agent: $("#token-agent").value, label: $("#token-label").value } });
    const box = clear($("#token-shown"));
    box.append(el("p", {}, `Token for ${token.agent}. It is shown once: copy it now.`), el("pre", {}, token.token));
    event.target.reset();
    await loadTokens();
  });
});

// ------------------------------------------------------------------ record

async function loadLedger(reset = false) {
  if (reset) state.ledgerBefore = 0;
  const params = new URLSearchParams({ limit: "50" });
  if (state.ledgerKind) params.set("kind", state.ledgerKind);
  if (state.ledgerBefore) params.set("before", String(state.ledgerBefore));
  const { ledger } = await api(`/api/ledger?${params}`);
  const list = $("#ledger-list");
  if (reset) clear(list);
  for (const row of ledger) {
    list.append(el("li", {},
      el("div", { class: "head" }, el("span", { class: "mono" }, `#${row.seq}`), el("span", { class: "kind" }, row.kind), el("span", {}, row.actor), el("span", { class: "muted small" }, when(row.at))),
      el("details", {}, el("summary", {}, "Payload"), el("pre", {}, JSON.stringify(row.payload, null, 2)))));
  }
  if (ledger.length) state.ledgerBefore = ledger.at(-1).seq;
  $("#ledger-more").hidden = ledger.length < 50;
  if (reset && !ledger.length) empty(list, "No entries.");
}

$("#ledger-filter").addEventListener("submit", (event) => {
  event.preventDefault();
  state.ledgerKind = $("#ledger-kind").value.trim();
  attempt(() => loadLedger(true));
});
$("#ledger-more").addEventListener("click", () => attempt(() => loadLedger(false)));

$("#verify").addEventListener("click", () => attempt(async () => {
  const { verification: v } = await api("/api/ledger/verify");
  const box = clear($("#verify-result"));
  box.append(
    el("p", {}, el("span", { class: `badge ${v.ok ? "ok" : "floor"}` }, v.ok ? "Verified" : "Problems found")),
    el("dl", { class: "facts" },
      el("dt", {}, "Ledger"), el("dd", {}, v.ledger.ok ? `${v.ledger.count} signed entries, chain intact` : `${v.ledger.errors.length} damaged entries`),
      el("dt", {}, "Binary log"), el("dd", {}, v.wal.ok ? "intact" : (v.wal.error || v.wal.action || "damaged")),
      el("dt", {}, "Mirror"), el("dd", {}, v.mirror.ok ? `matches the ledger (${v.mirror.rows} rows)` : (v.mirror.error || `${v.mirror.missing} missing, ${v.mirror.orphans} extra`))));
  if (v.ledger.notCovered?.length) box.append(el("details", {}, el("summary", {}, "What a pass does not prove"), el("ul", {}, v.ledger.notCovered.map((line) => el("li", {}, line)))));
}));

// ------------------------------------------------------------------ settings

async function loadSettings() {
  const { settings } = await api("/api/settings");
  $("#settings-json").value = JSON.stringify(settings, null, 2);
}

$("#settings-form").addEventListener("submit", (event) => {
  event.preventDefault();
  let parsed;
  try {
    parsed = JSON.parse($("#settings-json").value || "{}");
  } catch (error) {
    notice(`The settings are not valid JSON: ${error.message}`, true);
    $("#settings-json").focus();
    return;
  }
  attempt(async () => {
    const { settings } = await api("/api/settings", { method: "PUT", body: { settings: parsed } });
    $("#settings-json").value = JSON.stringify(settings, null, 2);
    notice("Settings saved.");
  });
});

// ------------------------------------------------------------------ start

$("#logout").addEventListener("click", () => attempt(async () => {
  await api("/api/logout", { method: "POST", body: {} });
  location.href = "/launch";
}));

show(location.hash.slice(1) || "chat", { focus: false });
connectEvents();
refreshApprovalCount();
