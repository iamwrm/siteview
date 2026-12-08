import { parseGitHubURL, sourceURL, shareURL } from "./core.js?v=14";
import { GitHub } from "./github.js?v=14";
import { Preview } from "./preview.js?v=14";

const $ = (id) => document.getElementById(id);
const on = (id, ev, fn) => $(id).addEventListener(ev, fn);
let session, generation = 0, bridgePort, handshake, currentFrame;

const KEYS = { token: "siteview:token", trusted: "siteview:trusted", trustAll: "siteview:trust-all", recent: "siteview:recent" };
const store = {
  get(k, fb = null) { try { const v = localStorage.getItem(k); return v === null ? fb : JSON.parse(v); } catch { return fb; } },
  set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

const status = (msg, err = false) => { $("status").hidden = !msg; $("status").textContent = msg; $("status").dataset.error = String(err); };
const view = (name) => { document.body.dataset.view = name; };
const busy = (v) => { document.body.toggleAttribute("data-busy", v); $("go").hidden = v; $("cancel").hidden = !v; };
const repoKey = ({ owner, repo }) => `${owner}/${repo}`.toLowerCase();

const updateTokenLabel = () => {
  const set = Boolean($("token").value);
  $("settings-button").dataset.token = String(set);
  $("settings-button").setAttribute("aria-label", set ? "Settings, token set" : "Settings");
};
const saveToken = () => store.set(KEYS.token, $("remember-token").checked && $("token").value ? $("token").value : null);
const restoreToken = () => {
  const saved = store.get(KEYS.token);
  $("token").value = typeof saved === "string" ? saved : "";
  $("remember-token").checked = Boolean($("token").value);
  updateTokenLabel();
};
const updateTrustSummary = () => {
  const n = store.get(KEYS.trusted, []).length;
  $("trust-all").checked = store.get(KEYS.trustAll) === true;
  $("trusted-count").textContent = n ? `${n} trusted ${n === 1 ? "repository" : "repositories"}.` : "";
  $("forget-trusted").hidden = !n;
};
const openSettings = (focusToken = false) => {
  updateTrustSummary();
  if (!$("settings").open) $("settings").showModal();
  if (focusToken) $("token").focus();
};

function trust(input) {
  const key = repoKey(input);
  if (store.get(KEYS.trustAll) === true || store.get(KEYS.trusted, []).includes(key)) return Promise.resolve(true);
  const dialog = $("trust");
  if (dialog.open) return Promise.resolve(false);
  $("trust-repo").textContent = `${input.owner}/${input.repo}`;
  $("trust-everything").checked = false;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      if (dialog.returnValue !== "run") return resolve(false);
      if ($("trust-everything").checked) store.set(KEYS.trustAll, true);
      else store.set(KEYS.trusted, [...new Set([...store.get(KEYS.trusted, []), key])]);
      resolve(true);
    }, { once: true });
  });
}

function addRecent(target) {
  const url = sourceURL(target);
  const entry = { url, ref: target.ref, repo: `${target.owner}/${target.repo}`, path: target.path };
  store.set(KEYS.recent, [entry, ...store.get(KEYS.recent, []).filter((i) => i.url !== url)].slice(0, 8));
  renderRecent();
}

function renderRecent() {
  const list = store.get(KEYS.recent, []);
  $("recent").hidden = !list.length;
  $("recent-list").replaceChildren(...list.map((item) => {
    const li = document.createElement("li");
    const open = Object.assign(document.createElement("button"), { type: "button", className: "recent-open", title: item.url });
    open.append(Object.assign(document.createElement("strong"), { textContent: item.path }), Object.assign(document.createElement("span"), { textContent: item.repo }));
    open.onclick = () => { $("source").value = item.url; start(item.url, item.ref); };
    const rm = Object.assign(document.createElement("button"), {
      type: "button", className: "icon", title: "Remove",
      innerHTML: '<svg><use href="#i-close" /></svg><span class="sr-only">Remove</span>',
    });
    rm.onclick = () => { store.set(KEYS.recent, store.get(KEYS.recent, []).filter((e) => e.url !== item.url)); renderRecent(); };
    li.append(open, rm);
    return li;
  }));
}

function disconnect() {
  if (handshake) window.removeEventListener("message", handshake);
  handshake = null;
  bridgePort?.close(); bridgePort = null;
  currentFrame?.remove(); currentFrame = null;
}

function close() {
  generation++; disconnect();
  session?.controller.abort(); session?.preview?.dispose(); session?.github.dispose();
  session = null;
  $("share").hidePopover?.(); $("warnings").hidden = true;
  document.title = "Siteview"; view("home"); busy(false);
}

function updateLinks(t) {
  $("dev-url").value = shareURL(location.href, t);
  $("pinned-url").value = shareURL(location.href, t, t.sha);
  $("github-link").href = sourceURL(t);
  $("filename").textContent = $("filename").title = t.path;
  $("commit").textContent = t.sha.slice(0, 7);
  $("source").value = sourceURL(t);
  document.title = `${t.path} · Siteview`;
  history.replaceState(null, "", shareURL(location.href, t));
}

async function render(path) {
  const active = session, id = ++generation;
  busy(true);
  disconnect();
  active.preview?.dispose();
  const outbox = [];
  let send = (m) => outbox.push(m);
  const preview = (active.preview = new Preview(active.github, (m) => send(m)));
  try {
    const frame = document.createElement("iframe");
    // Do not add allow-same-origin. Repository scripts must not inherit the app's origin.
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("title", `Preview of ${path}`);
    let connected = false;
    handshake = (e) => {
      if (e.source !== frame.contentWindow || e.data !== "siteview:ready" || connected) return;
      connected = true;
      window.removeEventListener("message", handshake);
      const ch = new MessageChannel();
      bridgePort = ch.port1;
      let pending = 0;
      bridgePort.onmessage = async ({ data }) => {
        if (!data || session !== active || id !== generation) return;
        if (data.kind === "open") {
          if (typeof data.url !== "string" || data.url.length > 2048) return;
          try {
            const u = new URL(data.url);
            const now = Date.now();
            if ((u.protocol === "https:" || u.protocol === "http:") && now - (active.lastOpen || 0) >= 500) {
              active.lastOpen = now;
              window.open(u.href, "_blank", "noopener,noreferrer");
            }
          } catch {}
          return;
        }
        if (typeof data.path !== "string" || data.path.length > 4096) return;
        const next = data.path.endsWith("/") ? data.path + "index.html" : data.path;
        if (data.kind === "prefetch") {
          active.prefetched ??= new Set();
          if (active.prefetched.has(next) || !active.github.canPrefetch()) return;
          active.prefetched.add(next);
          new Preview(active.github).build(next).catch(() => {});
          return;
        }
        if (data.kind === "navigate") { if (!pending) await render(next); return; }
        if (data.kind !== "fetch" || !Number.isSafeInteger(data.id)) return;
        if (pending >= 8) return ch.port1.postMessage({ id: data.id, error: "Too many concurrent file requests." });
        pending++;
        try {
          const f = await active.github.file(data.path);
          if (session === active && id === generation) ch.port1.postMessage({ id: data.id, bytes: f.bytes, type: f.type });
        } catch (err) {
          ch.port1.postMessage({ id: data.id, error: err.name === "AbortError" ? "Preview closed." : err.message });
        } finally { pending--; }
      };
      frame.contentWindow.postMessage("siteview:connect", "*", [ch.port2]);
      send = (m) => ch.port1.postMessage(m);
      for (const m of outbox.splice(0)) send(m);
    };
    window.addEventListener("message", handshake);
    currentFrame = frame;
    frame.srcdoc = preview.shell(path);
    $("frame-host").replaceChildren(frame);
    const page = await preview.build(path);
    if (session !== active || id !== generation) { preview.dispose(); return; }
    send(page);
    active.target.path = path;
    updateLinks(active.target);
    view("preview");
    if (document.activeElement === $("source")) $("source").blur();
    $("warnings").textContent = [...preview.warnings].join(" ");
    $("warnings").hidden = !preview.warnings.size;
    status("");
    return true;
  } catch (err) {
    if (session !== active || id !== generation) return;
    disconnect();
    preview.dispose();
    view("home");
    status(err.name === "AbortError" ? "Loading canceled." : err.message, err.name !== "AbortError");
  } finally {
    if (id === generation) busy(false);
  }
}

async function start(source, ref = $("ref").value) {
  let input;
  try { input = parseGitHubURL(source, ref); } catch (err) { view("home"); return status(err.message, true); }
  if (!(await trust(input))) { view("home"); return; }
  close();
  const controller = new AbortController();
  const github = new GitHub($("token").value, controller.signal);
  const active = (session = { github, controller });
  view("preview");
  busy(true);
  status("");
  try {
    active.target = await github.resolve(input);
    if (session !== active) return;
    if (await render(active.target.path)) addRecent(active.target);
  } catch (err) {
    if (session !== active) return;
    view("home");
    if (err.name !== "AbortError" && (err.status === 401 || err.status === 403 || (err.status === 404 && !active.github.token)))
      openSettings(true);
    status(err.name === "AbortError" ? "Loading canceled." : err.message, err.name !== "AbortError");
    busy(false);
  }
}

// Events
on("form", "submit", (e) => { e.preventDefault(); start($("source").value); });
on("source", "paste", () => {
  const f = $("source");
  if (f.value && !(f.selectionStart === 0 && f.selectionEnd === f.value.length)) return;
  setTimeout(() => { try { parseGitHubURL(f.value); f.form.requestSubmit(); } catch {} });
});
on("cancel", "click", () => { close(); status("Loading canceled."); });
on("reload", "click", () => { if (session?.target) start(sourceURL(session.target), session.target.ref); });
on("close", "click", () => { close(); status(""); history.replaceState(null, "", location.pathname + location.search); $("source").value = ""; $("source").focus(); });
on("settings-button", "click", () => openSettings());
on("settings-link", "click", () => openSettings(true));
on("token", "input", () => { updateTokenLabel(); saveToken(); });
on("remember-token", "change", saveToken);
on("clear-token", "click", () => {
  const open = Boolean(session);
  close(); $("token").value = ""; saveToken(); updateTokenLabel(); $("token").focus();
  status(open ? "Token cleared. Preview closed." : "Token cleared.");
});
on("trust-all", "change", () => store.set(KEYS.trustAll, $("trust-all").checked || null));
on("forget-trusted", "click", () => { store.set(KEYS.trusted, null); updateTrustSummary(); });
on("clear-recent", "click", () => { store.set(KEYS.recent, null); renderRecent(); });
for (const btn of document.querySelectorAll("[data-copy]"))
  btn.addEventListener("click", async () => {
    const f = $(btn.dataset.copy);
    try { await navigator.clipboard.writeText(f.value); btn.textContent = "Copied"; setTimeout(() => { btn.textContent = "Copy"; }, 1400); }
    catch { f.focus(); f.select(); }
  });
on("share", "beforetoggle", (e) => {
  if (e.newState !== "open") return;
  const r = $("share-button").getBoundingClientRect();
  $("share").style.top = `${r.bottom + 6}px`;
  $("share").style.right = `${Math.max(8, innerWidth - r.right)}px`;
});
window.addEventListener("keydown", (e) => {
  if (document.querySelector("dialog[open]")) return;
  if (e.key === "/" && !e.target.closest?.("input, textarea, [contenteditable]")) { e.preventDefault(); $("source").focus(); $("source").select(); }
  if (e.key === "Escape" && document.body.hasAttribute("data-busy")) { close(); status("Loading canceled."); }
});

function readLink() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (!p.has("url")) return;
  $("source").value = p.get("url");
  start(p.get("url"), p.get("ref") || "");
}
const clearRestoredForm = () => { if (!session && !location.hash.startsWith("#url=")) { $("source").value = ""; $("ref").value = ""; } };
restoreToken(); renderRecent(); clearRestoredForm(); readLink();
window.addEventListener("pageshow", (e) => { clearRestoredForm(); restoreToken(); if (e.persisted) readLink(); });
window.addEventListener("hashchange", () => { if (location.hash.startsWith("#url=")) readLink(); });
window.addEventListener("pagehide", () => { close(); $("token").value = ""; });
