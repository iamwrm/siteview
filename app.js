import { parseGitHubURL, sourceURL, shareURL, GitHub, Preview } from "./engine.js?v=15";

const $ = (id) => document.getElementById(id), on = (id, ev, fn) => $(id).addEventListener(ev, fn);
const K = { token: "siteview:token", trusted: "siteview:trusted", trustAll: "siteview:trust-all", recent: "siteview:recent" };
const store = {
  get: (k, fb = null) => { try { const v = localStorage.getItem(k); return v === null ? fb : JSON.parse(v); } catch { return fb; } },
  set: (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
let session, generation = 0, bridgePort, handshake, currentFrame;

const status = (msg, err = false) => { const s = $("status"); s.hidden = !msg; s.textContent = msg; s.dataset.error = String(err); };
const view = (v) => { document.body.dataset.view = v; };
const busy = (v) => { document.body.toggleAttribute("data-busy", v); $("go").hidden = v; $("cancel").hidden = !v; };
const updateTokenLabel = () => { const set = Boolean($("token").value), b = $("settings-button"); b.dataset.token = String(set); b.setAttribute("aria-label", set ? "Settings, token set" : "Settings"); };
const saveToken = () => store.set(K.token, $("remember-token").checked && $("token").value ? $("token").value : null);
const restoreToken = () => { const s = store.get(K.token); $("token").value = typeof s === "string" ? s : ""; $("remember-token").checked = Boolean($("token").value); updateTokenLabel(); };
const updateTrust = () => { const n = store.get(K.trusted, []).length; $("trust-all").checked = store.get(K.trustAll) === true; $("trusted-count").textContent = n ? `${n} trusted ${n === 1 ? "repository" : "repositories"}.` : ""; $("forget-trusted").hidden = !n; };
const openSettings = (focus = false) => { updateTrust(); if (!$("settings").open) $("settings").showModal(); if (focus) $("token").focus(); };

function trust(input) {
  const key = `${input.owner}/${input.repo}`.toLowerCase(), d = $("trust");
  if (store.get(K.trustAll) === true || store.get(K.trusted, []).includes(key)) return Promise.resolve(true);
  if (d.open) return Promise.resolve(false);
  $("trust-repo").textContent = `${input.owner}/${input.repo}`; $("trust-everything").checked = false; d.returnValue = ""; d.showModal();
  return new Promise((r) => d.addEventListener("close", () => {
    if (d.returnValue !== "run") return r(false);
    store.set($("trust-everything").checked ? K.trustAll : K.trusted, $("trust-everything").checked ? true : [...new Set([...store.get(K.trusted, []), key])]);
    r(true);
  }, { once: true }));
}

function renderRecent() {
  const list = store.get(K.recent, []); $("recent").hidden = !list.length;
  $("recent-list").replaceChildren(...list.map((it) => {
    const li = document.createElement("li"), open = Object.assign(document.createElement("button"), { type: "button", className: "recent-open", title: it.url });
    open.append(Object.assign(document.createElement("strong"), { textContent: it.path }), Object.assign(document.createElement("span"), { textContent: it.repo }));
    open.onclick = () => { $("source").value = it.url; start(it.url, it.ref); };
    const rm = Object.assign(document.createElement("button"), { type: "button", className: "icon", title: "Remove", innerHTML: '<svg><use href="#i-close" /></svg><span class="sr-only">Remove</span>' });
    rm.onclick = () => { store.set(K.recent, store.get(K.recent, []).filter((e) => e.url !== it.url)); renderRecent(); };
    return (li.append(open, rm), li);
  }));
}

const disconnect = () => { if (handshake) window.removeEventListener("message", handshake); handshake = null; bridgePort?.close(); bridgePort = null; currentFrame?.remove(); currentFrame = null; };
const close = () => { generation++; disconnect(); session?.controller.abort(); session?.preview?.dispose(); session?.github.dispose(); session = null; $("share").hidePopover?.(); $("warnings").hidden = true; document.title = "Siteview"; view("home"); busy(false); };

async function render(path) {
  const active = session, id = ++generation;
  busy(true); disconnect(); active.preview?.dispose();
  const preview = (active.preview = new Preview(active.github));
  try {
    const html = await preview.build(path);
    if (session !== active || id !== generation) return preview.dispose();
    const frame = Object.assign(document.createElement("iframe"), { title: `Preview of ${path}` });
    frame.setAttribute("sandbox", "allow-scripts"); frame.setAttribute("referrerpolicy", "no-referrer");
    let connected = false;
    handshake = (e) => {
      if (e.source !== frame.contentWindow || e.data !== "siteview:ready" || connected) return;
      connected = true; window.removeEventListener("message", handshake);
      const ch = new MessageChannel(); bridgePort = ch.port1; let pending = 0;
      bridgePort.onmessage = async ({ data }) => {
        if (!data || session !== active || id !== generation) return;
        if (data.kind === "open") { if (typeof data.url === "string" && data.url.length <= 2048) try { const u = new URL(data.url), now = Date.now(); if ((u.protocol === "https:" || u.protocol === "http:") && now - (active.lastOpen || 0) >= 500) { active.lastOpen = now; window.open(u.href, "_blank", "noopener,noreferrer"); } } catch {} return; }
        if (typeof data.path !== "string" || data.path.length > 4096) return;
        const next = data.path.endsWith("/") ? data.path + "index.html" : data.path;
        if (data.kind === "prefetch") { active.prefetched ??= new Set(); if (!active.prefetched.has(next) && active.github.canPrefetch()) { active.prefetched.add(next); new Preview(active.github).build(next).catch(() => {}); } return; }
        if (data.kind === "navigate") return !pending && render(next);
        if (data.kind !== "fetch" || !Number.isSafeInteger(data.id)) return;
        if (pending >= 8) return ch.port1.postMessage({ id: data.id, error: "Too many concurrent file requests." });
        pending++;
        try { const f = await active.github.file(data.path); if (session === active && id === generation) ch.port1.postMessage({ id: data.id, bytes: f.bytes, type: f.type }); }
        catch (err) { ch.port1.postMessage({ id: data.id, error: err.name === "AbortError" ? "Preview closed." : err.message }); }
        finally { pending--; }
      };
      frame.contentWindow.postMessage("siteview:connect", "*", [ch.port2]);
    };
    window.addEventListener("message", handshake);
    const t = (active.target.path = path, active.target), src = sourceURL(t);
    $("dev-url").value = shareURL(location.href, t); $("pinned-url").value = shareURL(location.href, t, t.sha);
    $("github-link").href = src; $("filename").textContent = $("filename").title = t.path; $("commit").textContent = t.sha.slice(0, 7); $("source").value = src;
    document.title = `${t.path} · Siteview`; history.replaceState(null, "", $("dev-url").value); view("preview");
    currentFrame = frame; frame.srcdoc = html; $("frame-host").replaceChildren(frame);
    if (document.activeElement === $("source")) $("source").blur();
    $("warnings").textContent = [...preview.warnings].join(" "); $("warnings").hidden = !preview.warnings.size; status("");
    return true;
  } catch (err) {
    if (session !== active || id !== generation) return;
    disconnect(); preview.dispose(); view("home"); status(err.name === "AbortError" ? "Loading canceled." : err.message, err.name !== "AbortError");
  } finally { if (id === generation) busy(false); }
}

async function start(source, ref = $("ref").value) {
  let input; try { input = parseGitHubURL(source, ref); } catch (err) { view("home"); return status(err.message, true); }
  if (!(await trust(input))) return view("home");
  close();
  const controller = new AbortController(), github = new GitHub($("token").value, controller.signal), active = (session = { github, controller });
  view("loading"); busy(true); status("");
  try {
    active.target = await github.resolve(input);
    if (session === active && await render(active.target.path)) {
      const t = active.target, url = sourceURL(t);
      store.set(K.recent, [{ url, ref: t.ref, repo: `${t.owner}/${t.repo}`, path: t.path }, ...store.get(K.recent, []).filter((i) => i.url !== url)].slice(0, 8));
      renderRecent();
    }
  } catch (err) {
    if (session !== active) return;
    view("home");
    if (err.name !== "AbortError" && (err.status === 401 || err.status === 403 || (err.status === 404 && !active.github.token))) openSettings(true);
    status(err.name === "AbortError" ? "Loading canceled." : err.message, err.name !== "AbortError"); busy(false);
  }
}

on("form", "submit", (e) => { e.preventDefault(); start($("source").value); });
on("source", "paste", () => { const f = $("source"); if (!f.value || (f.selectionStart === 0 && f.selectionEnd === f.value.length)) setTimeout(() => { try { parseGitHubURL(f.value); f.form.requestSubmit(); } catch {} }); });
on("cancel", "click", () => { close(); status("Loading canceled."); });
on("reload", "click", () => { if (session?.target) start(sourceURL(session.target), session.target.ref); });
on("close", "click", () => { close(); status(""); history.replaceState(null, "", location.pathname + location.search); $("source").value = ""; $("source").focus(); });
on("settings-button", "click", () => openSettings()); on("settings-link", "click", () => openSettings(true));
on("token", "input", () => { updateTokenLabel(); saveToken(); }); on("remember-token", "change", saveToken);
on("clear-token", "click", () => { const open = Boolean(session); close(); $("token").value = ""; saveToken(); updateTokenLabel(); $("token").focus(); status(open ? "Token cleared. Preview closed." : "Token cleared."); });
on("trust-all", "change", () => store.set(K.trustAll, $("trust-all").checked || null));
on("forget-trusted", "click", () => { store.set(K.trusted, null); updateTrust(); });
on("clear-recent", "click", () => { store.set(K.recent, null); renderRecent(); });
for (const b of document.querySelectorAll("[data-copy]")) b.addEventListener("click", async () => { const f = $(b.dataset.copy); try { await navigator.clipboard.writeText(f.value); b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy"; }, 1400); } catch { f.focus(); f.select(); } });
on("share", "beforetoggle", (e) => { if (e.newState !== "open") return; const r = $("share-button").getBoundingClientRect(); $("share").style.top = `${r.bottom + 6}px`; $("share").style.right = `${Math.max(8, innerWidth - r.right)}px`; });
window.addEventListener("keydown", (e) => { if (document.querySelector("dialog[open]")) return; if (e.key === "/" && !e.target.closest?.("input, textarea, [contenteditable]")) { e.preventDefault(); $("source").focus(); $("source").select(); } if (e.key === "Escape" && document.body.hasAttribute("data-busy")) { close(); status("Loading canceled."); } });
const readLink = () => { const p = new URLSearchParams(location.hash.slice(1)); if (p.has("url")) { $("source").value = p.get("url"); start(p.get("url"), p.get("ref") || ""); } };
const clearForm = () => { if (!session && !location.hash.startsWith("#url=")) { $("source").value = ""; $("ref").value = ""; } };
restoreToken(); renderRecent(); clearForm(); readLink();
window.addEventListener("pageshow", (e) => { clearForm(); restoreToken(); if (e.persisted) readLink(); });
window.addEventListener("hashchange", () => { if (location.hash.startsWith("#url=")) readLink(); });
window.addEventListener("pagehide", () => { close(); $("token").value = ""; });
