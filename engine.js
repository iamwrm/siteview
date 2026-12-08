// Siteview core engine: URL/path helpers, GitHub API client, Markdown renderer, and Preview builder.
export const VIRTUAL_ORIGIN = "https://siteview.invalid";
const DEC = new TextDecoder(), ENC = new TextEncoder();
const text = (f) => DEC.decode(f.bytes);
const CLEAN = /^[\w./~-]+$/, NAME = /^[\w.-]+$/, SKIP = /^(?:https?:|data:|blob:|javascript:|mailto:|tel:|\/\/)/i;
const enc = (p) => (CLEAN.test(p) ? p : p.split("/").map(encodeURIComponent).join("/"));
const TYPES = {
  html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript", json: "application/json",
  md: "text/markdown", markdown: "text/markdown", typ: "text/typst", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon", txt: "text/plain",
  wasm: "application/wasm", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", mp4: "video/mp4", webm: "video/webm",
  mp3: "audio/mpeg", pdf: "application/pdf", xml: "application/xml",
};

// --- URL, Path & MIME Helpers ---

export function parseGitHubURL(input, refOverride = "") {
  let u; try { u = new URL(input.trim()); } catch { throw new Error("Paste a complete GitHub file URL."); }
  if (u.protocol !== "https:" || u.username || u.password || u.port) throw new Error("Use an HTTPS GitHub URL without credentials.");
  const raw = u.hostname === "raw.githubusercontent.com";
  if (!raw && u.hostname !== "github.com") throw new Error("Only github.com and raw.githubusercontent.com URLs are supported.");
  const parts = u.pathname.split("/").filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { throw new Error("The URL contains invalid encoding."); } });
  if (parts.length < (raw ? 4 : 5) || (!raw && parts[2] !== "blob" && parts[2] !== "raw")) throw new Error("Use a file URL, such as https://github.com/owner/repo/blob/main/index.html.");
  const [owner, repo] = parts;
  if (!NAME.test(owner) || !NAME.test(repo) || owner === "." || owner === ".." || repo === "." || repo === "..") throw new Error("Invalid repository name.");
  if (parts.some((p) => !p || p === "." || p === ".." || /[\x00-\x1f\\]/.test(p))) throw new Error("Invalid file path.");
  const tail = parts.slice(raw ? 2 : 3).join("/"), override = refOverride.trim();
  if (override && !tail.startsWith(`${override}/`)) throw new Error("The ref override must match the start of the ref and path in the URL.");
  return { owner, repo, tail, refOverride: override };
}

export const chooseRef = (tail, refs) => refs.filter((r) => tail.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
export const sourceURL = ({ owner, repo, ref, path }) => `https://github.com/${owner}/${repo}/blob/${enc(ref)}/${enc(path)}`;
export const virtualURL = (path) => `${VIRTUAL_ORIGIN}/${enc(path)}`;
export const shareURL = (base, target, ref = target.ref) => { const u = new URL(base); u.search = ""; u.hash = new URLSearchParams({ url: sourceURL({ ...target, ref }), ref }).toString(); return u.href; };
export const mime = (path) => { const i = path.lastIndexOf("."); return (i !== -1 && TYPES[path.slice(i + 1).toLowerCase()]) || "application/octet-stream"; };

export function localPath(value, from) {
  if (!value || value[0] === "#" || (value[0] !== "." && value[0] !== "/" && SKIP.test(value)) || value.startsWith("//")) return null;
  if (!value.includes("%") && !from.includes("%") && !value.includes("\\")) {
    let base = value, hash = "", search = "";
    const hi = base.indexOf("#"); if (hi !== -1) { hash = base.slice(hi); base = base.slice(0, hi); }
    const qi = base.indexOf("?"); if (qi !== -1) { search = base.slice(qi); base = base.slice(0, qi); }
    const segs = base[0] === "/" ? [] : from.split("/").slice(0, -1);
    for (const s of base.split("/")) if (s && s !== ".") s === ".." ? segs.pop() : segs.push(s);
    return { path: segs.join("/"), hash, search };
  }
  const u = new URL(value, virtualURL(from));
  return u.origin === VIRTUAL_ORIGIN ? { path: decodeURIComponent(u.pathname.slice(1)), hash: u.hash, search: u.search } : null;
}

export function applyEdits(source, edits) {
  const n = edits.length; if (!n) return source;
  if (n === 1) return source.slice(0, edits[0].start) + edits[0].value + source.slice(edits[0].end);
  edits.sort((a, b) => a.start - b.start);
  let out = "", last = 0;
  for (let i = 0; i < n; i++) { out += source.slice(last, edits[i].start) + edits[i].value; last = edits[i].end; }
  return out + source.slice(last);
}

// --- GitHub API Client ---

const API = "https://api.github.com", MAX_FILE = 8 << 20, MAX_TOTAL = 40 << 20, MAX_FILES = 200;
const DISC = new Set(["text/html", "text/css", "text/javascript", "text/markdown", "text/typst"]);
const httpErr = (msg, status) => Object.assign(new Error(msg), { status });

export class GitHub {
  constructor(token = "", signal) { this.token = token.trim(); this.signal = signal; this.files = new Map(); this.total = 0; this.lanes = new Map(); }
  async limit(name, fn) {
    const l = this.lanes.get(name) || this.lanes.set(name, { n: 0, q: [] }).get(name);
    if (l.n >= 8) await new Promise((r) => l.q.push(r)); else l.n++;
    try { return await fn(); } finally { l.q.length ? l.q.shift()() : l.n--; }
  }
  async request(path, raw = false, allow404 = false) {
    if (!path.startsWith("/repos/")) throw new Error("Invalid API path.");
    const headers = { Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await fetch(API + path, { headers, signal: this.signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
    if (allow404 && res.status === 404) return null;
    if (res.ok) return res;
    if (res.status === 401) throw httpErr("GitHub rejected the token. Check that it is valid and has not expired.", 401);
    if (res.status === 404) throw httpErr(this.token ? "Not found, or this token cannot read the repo. Check Contents: Read permission, organization approval or SSO, the ref, and the filename." : "Repository or file not found. If it is private, paste a PAT under Token and try again.", 404);
    if (res.status === 403 || res.status === 429) { const r = res.headers.get("x-ratelimit-reset"); throw httpErr(`GitHub denied the request. Check token permissions, organization SSO authorization, or the API rate limit.${r ? ` Rate limit resets at ${new Date(r * 1000).toLocaleTimeString()}.` : ""}`, res.status); }
    throw httpErr(`GitHub request failed (${res.status}). Try again later.`, res.status);
  }
  async resolve(input) {
    const root = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`; let ref = input.refOverride, spec, refSha;
    if (!ref) {
      const q = input.tail.match(/^refs\/(heads|tags)\/(.+)$/), first = (q ? q[2] : input.tail).split("/")[0];
      if (!q && /^[a-f0-9]{7,40}$/i.test(first)) ref = first;
      else {
        if (!q) spec = { ref: first, sha: this.commit(root, first).catch(() => null) };
        const res = await Promise.all((q ? [q[1]] : ["heads", "tags"]).map((k) => this.request(`${root}/git/matching-refs/${k}/${encodeURIComponent(first)}`, false, true).then((r) => r?.json() ?? null)));
        if (!this.token && res.every((r) => !r)) throw httpErr("Repository, ref, or file not found. If it is private, paste a PAT under Token and try again.", 404);
        const items = res.filter(Boolean).flat(), names = items.map((i) => (q ? i.ref : i.ref.replace(/^refs\/(heads|tags)\//, "")));
        ref = chooseRef(input.tail, names); const m = items[names.indexOf(ref)];
        if (m?.object?.type === "commit" && /^[a-f0-9]{40}$/i.test(m.object.sha)) refSha = m.object.sha;
      }
    }
    if (!ref) throw new Error("No matching branch or tag. Check the URL, or enter an explicit ref in Advanced options.");
    const path = input.tail.slice(ref.length + 1); if (!path) throw new Error("Choose a file, not a repository or directory.");
    const sha = refSha || (spec?.ref === ref && (await spec.sha)) || (await this.commit(root, ref));
    this.root = root; return (this.target = { owner: input.owner, repo: input.repo, ref, sha, path });
  }
  async commit(root, ref) { const { sha } = await (await this.request(`${root}/commits/${encodeURIComponent(ref)}`)).json(); if (!/^[a-f0-9]{40}$/i.test(sha)) throw new Error("GitHub returned an invalid commit."); return sha; }
  canPrefetch() { return this.files.size < MAX_FILES / 2; }
  file(path) {
    if (!this.target) throw new Error("Resolve a repository first.");
    if (!path || path.split("/").some((p) => !p || p === "." || p === "..") || /[\x00-\x1f\\]/.test(path)) return Promise.reject(new Error("Invalid repository path."));
    if (!this.files.has(path)) {
      if (this.files.size >= MAX_FILES) return Promise.reject(new Error(`Preview limit reached: ${MAX_FILES} files.`));
      const type = mime(path); this.files.set(path, this.limit(DISC.has(type) ? "d" : "a", () => this.readFile(path, type)));
    }
    return this.files.get(path);
  }
  async readFile(path, type = mime(path)) {
    const res = await this.request(`${this.root}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${this.target.sha}`, true);
    const len = Number(res.headers.get("content-length"));
    if (len > MAX_FILE) throw new Error(`File exceeds 8 MiB: ${path}`);
    let bytes;
    if (len > 0 && this.total + len <= MAX_TOTAL) {
      bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > MAX_FILE || (this.total += bytes.byteLength) > MAX_TOTAL) throw new Error("Preview size limit reached. Maximum 8 MiB per file and 40 MiB total.");
    } else {
      const chunks = [], reader = res.body.getReader(); let size = 0;
      try {
        for (let r; !(r = await reader.read()).done;) {
          if ((size += r.value.byteLength) > MAX_FILE || (this.total += r.value.byteLength) > MAX_TOTAL) throw new Error("Preview size limit reached. Maximum 8 MiB per file and 40 MiB total.");
          chunks.push(r.value);
        }
      } catch (e) { await reader.cancel().catch(() => {}); throw e; }
      bytes = chunks.length === 1 ? chunks[0] : new Uint8Array(size);
      if (chunks.length > 1) for (let i = 0, off = 0; i < chunks.length; off += chunks[i++].byteLength) bytes.set(chunks[i], off);
    }
    if (bytes[0] === 0x76 && DEC.decode(bytes.subarray(0, 42)).startsWith("version https://git-lfs.github.com/spec/")) throw new Error(`Git LFS files are not supported: ${path}`);
    return { bytes, type };
  }
  dispose() { this.token = ""; this.files.clear(); }
}

// --- Markdown Renderer (Raw HTML Always Escaped) ---

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const ESC_RE = /[&<>"']/g, HAS_ESC = /[&<>"']/, HAS_INL = /[`![<*_~\\\n&"'>]/;
const INL_RE = /(`+)([\s\S]*?)\1|(!?)\[([^\]]*)\]\(\s*((?:[^\s()]|\([^\s()]*\))+)(?:\s+"([^"]*)")?\s*\)|<(https?:\/\/[^\s<>]+)>|(\*\*\*|___)(?=\S)([\s\S]*?\S)\8|(\*\*|__)(?=\S)([\s\S]*?\S)\10|(\*|_)(?=\S)([\s\S]*?\S)\12|~~(?=\S)([\s\S]*?\S)~~|(?: {2,}|\\)\n|([&<>"'])/gi;
const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^`]*)$/, ATX = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const RULE = /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/, LIST = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/, TABLE_DIV = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;

export const escapeHTML = (v) => { const s = String(v); return HAS_ESC.test(s) ? s.replace(ESC_RE, (c) => ESC[c]) : s; };
const escAttr = (v) => escapeHTML(v).replace(/`/g, "&#96;"), indentOf = (s) => { let i = 0; while (i < s.length && s.charCodeAt(i) === 32) i++; return i; };
const safeURL = (v) => { const u = v.trim(); if (!u || /[\u0000-\u001f]/.test(u)) return null; const s = u.match(/^([a-z][a-z0-9+.-]*):/i); return !s || /^(?:http|https|mailto)$/i.test(s[1]) ? u : null; };
let activeHooks;
function inlRepl(m, ticks, code, bang, txt, url, title, auto, bi, biT, b, bT, em, emT, delT, escCh) {
  if (escCh) return ESC[escCh];
  if (ticks) { let s = code.includes("\n") ? code.replace(/\n/g, " ") : code; if (s.length > 1 && s[0] === " " && s[s.length - 1] === " " && (/[^ ]/.test(s) || s.length === 2)) s = s.slice(1, -1); return `<code>${escapeHTML(s)}</code>`; }
  if (auto) return `<a href="${escAttr(auto)}">${escapeHTML(auto)}</a>`;
  if (url !== undefined) { const safe = safeURL(url); if (!safe) return escapeHTML(txt); const href = escAttr(bang ? (activeHooks?.img ? activeHooks.img(safe) : safe) : (activeHooks?.link ? activeHooks.link(safe) : safe)); return bang ? `<img src="${href}" alt="${escAttr(txt)}"${title ? ` title="${escAttr(title)}"` : ""}>` : `<a href="${href}"${title ? ` title="${escAttr(title)}"` : ""}>${escapeHTML(txt)}</a>`; }
  return biT !== undefined ? `<strong><em>${escapeHTML(biT)}</em></strong>` : bT !== undefined ? `<strong>${escapeHTML(bT)}</strong>` : emT !== undefined ? `<em>${escapeHTML(emT)}</em>` : delT !== undefined ? `<del>${escapeHTML(delT)}</del>` : "<br>\n";
}
const inline = (src, hooks) => { if (!HAS_INL.test(src)) return src; activeHooks = hooks; return src.replace(INL_RE, inlRepl); };
const slug = (v, used) => { const s = v.replace(/<[^>]*>/g, "").toLowerCase(), base = s.replace(/[^\x00-\x7f]/.test(s) ? /[^\p{L}\p{N}\s_-]/gu : /[^a-z0-9\s_-]/g, "").trim().replace(/\s+/g, "-") || "section", n = used.get(base) || 0; used.set(base, n + 1); return n ? `${base}-${n}` : base; };
function splitRow(line) {
  let v = line.trim(); if (v[0] === "|") v = v.slice(1); if (v.endsWith("|") && !v.endsWith("\\|")) v = v.slice(0, -1);
  if (!v.includes("\\|") && !v.includes("`")) return v.split("|");
  const cells = []; let cell = "", code = false;
  for (let i = 0; i < v.length; i++) { const ch = v[i]; if (ch === "\\" && v[i + 1] === "|") { cell += "|"; i++; } else if (ch === "`") { code = !code; cell += ch; } else if (ch === "|" && !code) { cells.push(cell); cell = ""; } else cell += ch; }
  return (cells.push(cell), cells);
}
function renderBlocks(lines, state) {
  const out = [], { ids, hooks } = state;
  for (let i = 0; i < lines.length;) {
    const line = lines[i], ind = indentOf(line), ch = line[ind];
    if (!ch || !line.trim()) { i++; continue; }
    if ((ch === "`" || ch === "~") && ind <= 3) {
      const f = line.match(FENCE);
      if (f) {
        const m = f[1][0], len = f[1].length, lang = f[2].trim().split(/\s+/)[0], body = [];
        for (i++; i < lines.length; i++) { const c = lines[i].match(/^ {0,3}(`+|~+)[ \t]*$/); if (c && c[1][0] === m && c[1].length >= len) { i++; break; } body.push(lines[i]); }
        out.push(`<pre><code${lang ? ` class="language-${escAttr(lang)}"` : ""}>${escapeHTML(body.join("\n"))}${body.length ? "\n" : ""}</code></pre>`); continue;
      }
    }
    if (ch === "#" && ind <= 3) { const h = line.match(ATX); if (h) { if (h[1].length === 1 && !state.title) state.title = h[2].trim(); out.push(`<h${h[1].length} id="${slug(h[2], ids)}">${inline(h[2], hooks)}</h${h[1].length}>`); i++; continue; } }
    if ((ch === "*" || ch === "-" || ch === "_") && ind <= 3 && RULE.test(line)) { out.push("<hr>"); i++; continue; }
    if (ch === ">" && ind <= 3) {
      const inner = []; while (i < lines.length && lines[i].trim() && indentOf(lines[i]) <= 3 && lines[i][indentOf(lines[i])] === ">") inner.push(lines[i++].replace(/^ {0,3}> ?/, ""));
      out.push(`<blockquote>${renderBlocks(inner, state)}</blockquote>`); continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_DIV.test(lines[i + 1])) {
      const head = splitRow(line), align = splitRow(lines[i + 1]).map((c) => { const t = c.trim(); return t[0] === ":" && t.endsWith(":") ? "center" : t.endsWith(":") ? "right" : t[0] === ":" ? "left" : ""; });
      i += 2; const rows = []; while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(splitRow(lines[i++]));
      const cell = (t, v, c) => `<${t}${align[c] ? ` style="text-align:${align[c]}"` : ""}>${inline(v.trim(), hooks)}</${t}>`;
      out.push(`<table><thead><tr>${head.map((v, c) => cell("th", v, c)).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, c) => cell("td", r[c] ?? "", c)).join("")}</tr>`).join("")}</tbody></table>`); continue;
    }
    const ls = (ch === "-" || ch === "*" || ch === "+" || (ch >= "0" && ch <= "9")) && line.match(LIST);
    if (ls) {
      const base = ls[1].length, ord = ls[2][0] >= "0" && ls[2][0] <= "9", start = ord ? parseInt(ls[2], 10) : 1, items = []; let loose = false;
      while (i < lines.length) {
        const it = lines[i].match(LIST); if (!it || it[1].length !== base || ord !== (it[2][0] >= "0" && it[2][0] <= "9")) break;
        const c = [it[3]];
        for (i++; i < lines.length;) {
          if (!lines[i].trim()) { let n = i + 1; while (n < lines.length && !lines[n].trim()) n++; if (n < lines.length && indentOf(lines[n]) >= base + 2) { c.push(""); loose = true; i++; continue; } break; }
          const sp = indentOf(lines[i]);
          if (sp >= base + 2) { c.push(lines[i++].slice(base + 2)); continue; }
          if (sp > base && !LIST.test(lines[i])) { c.push(lines[i++].trim()); continue; }
          break;
        }
        items.push(c);
      }
      const tag = ord ? "ol" : "ul";
      out.push(`<${tag}${ord && start !== 1 ? ` start="${start}"` : ""}>${items.map((c) => {
        const m = c[0].match(/^\[([ xX])\][ \t]+/), task = m ? `<input type="checkbox" disabled${m[1].trim() ? " checked" : ""}> ` : "";
        if (m) c = [c[0].slice(m[0].length), ...c.slice(1)];
        if (c.length === 1 && !loose && !/^[#>~`*-]|\d+[.)] /.test(c[0])) return `<li>${task}${inline(c[0], hooks)}</li>`;
        let b = renderBlocks(c, state); if (!loose) b = b.replace(/^<p>([\s\S]*?)<\/p>/, "$1");
        return `<li>${task}${b}</li>`;
      }).join("")}</${tag}>`); continue;
    }
    const para = [];
    while (i < lines.length) {
      const cur = lines[i], ci = indentOf(cur), c = cur[ci]; if (!c || !cur.trim()) break;
      if (para.length && ((ci <= 3 && ((c === "=" || c === "-") && SETEXT.test(cur) || (c === "`" || c === "~") && FENCE.test(cur) || c === "#" && ATX.test(cur) || (c === "*" || c === "-" || c === "_") && RULE.test(cur) || c === ">")) || ((c === "-" || c === "*" || c === "+" || (c >= "0" && c <= "9")) && LIST.test(cur)))) break;
      para.push(cur); i++;
    }
    if (i < lines.length && SETEXT.test(lines[i]) && para.length) { const lvl = lines[i++].trim()[0] === "=" ? 1 : 2, j = para.join(" "); out.push(`<h${lvl} id="${slug(j, ids)}">${inline(j, hooks)}</h${lvl}>`); }
    else out.push(`<p>${inline(para.join("\n"), hooks)}</p>`);
  }
  return out.join("\n");
}
export function renderMarkdown(source, hooks) {
  const t = String(source), state = { ids: new Map(), hooks, title: "" };
  return { html: renderBlocks((t.includes("\r") ? t.replace(/\r\n?/g, "\n") : t).split("\n"), state), title: state.title };
}
export const MARKDOWN_STYLE = `:root{color-scheme:light}*{box-sizing:border-box}body{margin:0;padding:32px 24px 64px;font:16px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;color:#1f2328;background:#fff}.markdown-body{max-width:840px;margin:0 auto;overflow-wrap:break-word}h1,h2,h3,h4,h5,h6{line-height:1.25;margin:1.6em 0 .6em;font-weight:600}h1,h2{border-bottom:1px solid #d8dee4;padding-bottom:.3em}h1{font-size:2em}h2{font-size:1.5em}h3{font-size:1.25em}h4{font-size:1em}h5{font-size:.875em}h6{font-size:.85em;color:#656d76}p,ul,ol,blockquote,table,pre{margin:0 0 1em}ul,ol{padding-left:2em}li+li{margin-top:.25em}li>ul,li>ol{margin:.25em 0 0}a{color:#0969da;text-decoration:none}a:hover{text-decoration:underline}img{max-width:100%;height:auto}code{font:85% ui-monospace,SFMono-Regular,Consolas,monospace;background:#eff1f3;border-radius:4px;padding:.15em .35em}pre{background:#f6f8fa;border-radius:6px;padding:14px 16px;overflow:auto}pre code{background:none;padding:0;font-size:85%;line-height:1.5}blockquote{border-left:4px solid #d0d7de;color:#57606a;margin-left:0;padding:0 1em}table{border-collapse:collapse;display:block;overflow:auto}th,td{border:1px solid #d0d7de;padding:6px 12px}th{background:#f6f8fa;font-weight:600}hr{border:0;border-top:1px solid #d8dee4;margin:1.6em 0}input[type=checkbox]{margin:0 .35em 0 0;vertical-align:middle}del{color:#656d76}`;

// --- Lazy Typst WASM Compiler (Loaded On-Demand Only for .typ Files) ---

const TYPST_CDN = "https://cdn.jsdelivr.net/npm/typst-wasm@1.0.0";
let typstRuntime;
function loadTypst() {
  return (typstRuntime ??= (async () => {
    const mod = await import(`${TYPST_CDN}/+esm`);
    if (!mod.supportsJspiBackend()) throw new Error("Typst preview requires WebAssembly JSPI support in this browser.");
    const load = (n) => WebAssembly.compileStreaming(fetch(`${TYPST_CDN}/dist/engine/${n}`, { credentials: "omit", referrerPolicy: "no-referrer" }));
    return {
      create: mod.createTypstCompiler,
      coreModules: { "engine.core.wasm": load("engine.core.wasm"), "engine.core2.wasm": load("engine.core2.wasm"), "engine.core3.wasm": load("engine.core3.wasm") },
    };
  })().catch((e) => { typstRuntime = null; throw e; }));
}

export async function compileTypst(source, path, loadFile) {
  const { create, coreModules } = await loadTypst();
  const main = path.replace(/^\/+/, "");
  const compiler = await create({
    backend: "jspi",
    coreModules,
    fileLoaders: [async ({ path: p, kind }) => {
      if (kind !== "project") return null;
      const clean = p.replace(/^\/+/, "");
      if (clean === main) return { data: ENC.encode(source), mediaType: "text/typst" };
      const f = await loadFile(clean);
      return { data: f.bytes, mediaType: f.type };
    }],
  });
  try {
    await compiler.addSource(main, source);
    const res = await compiler.compile({ format: "html", main });
    return res.output;
  } catch (e) {
    const msg = e?.diagnostics?.[0]?.message || e?.message || "Typst compilation failed.";
    throw new Error(`Typst compile error: ${msg}`);
  } finally {
    await compiler.dispose().catch(() => {});
  }
}

// --- Sandbox Bridge & Preview Builder ---

const toB64 = (b) => { if (b.toBase64) return b.toBase64(); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const dataURL = (c, type) => typeof c === "string" ? `data:${type};charset=utf-8;base64,${toB64(ENC.encode(c))}` : `data:${type};base64,${toB64(c)}`;
const POLICY = "default-src 'none'; script-src 'unsafe-inline' blob: data: https:; worker-src blob:; style-src 'unsafe-inline' blob: data: https:; img-src blob: data: https:; font-src blob: data: https:; media-src blob: data: https:; connect-src blob: data: https:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'";
const META = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="referrer" content="no-referrer">`;
const CSS_REF = /url\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s)'"\n]*))\s*\)|@import\s+(?:"([^"\n]+)"|'([^'\n]+)')/gi;
const IMPORT_META = /new\s+URL\(\s*(['"])([^'"\n]+)\1\s*,\s*import\.meta\.url\s*\)/g;
const JS_MOD = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)|\b(?:import\s+(?:[\w*{},\s$]+?\s+from\s+)?|export\s+(?:[\w*{},\s$]+?\s+from\s+))(['"])([^'"\n]+)\2|(?<!\.)\bimport\s*\(\s*(?:(['"])([^'"\n]+)\4|([^)]+))\s*\)/g;
const HTML_TOK = /<!--[\s\S]*?-->|<script(\b[^>]*)>([\s\S]*?)<\/script>|<style(\b[^>]*)>([\s\S]*?)<\/style>|<(iframe|object|frame)(\b[^>]*)>[\s\S]*?<\/\5>|<(base|embed|meta|link|img|source|video|audio|track|input|image|use)\b([^>]*)>|<[a-z][\w:-]*\b[^>]*\b(?:style|srcset|integrity)\b[^>]*>/gi;
const ATTR_VAL = /\b(style|srcset|integrity|src|poster|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const DROP_RELS = /^(?:preload|modulepreload|prefetch|manifest)$/i, ASSET_RELS = /^(?:stylesheet|icon|apple-touch-icon)$/i;
const getAttr = (s, name) => { const m = s.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, "i")); return m ? (m[1] ?? m[2] ?? m[3]) : null; };

// Runs inside the opaque-origin sandbox; never receives the PAT.
function bridge(base) {
  let port, seq = 0, hover; const waiting = new Map(), prefetched = new Set(), baseOrigin = new URL(base).origin;
  const ready = new Promise((resolve) => {
    const recv = (e) => {
      if (e.source !== parent || e.data !== "siteview:connect" || !e.ports[0]) return;
      window.removeEventListener("message", recv); port = e.ports[0];
      port.onmessage = ({ data }) => { const p = waiting.get(data.id); if (!p) return; waiting.delete(data.id); data.error ? p.reject(new TypeError(data.error)) : p.resolve(new Response(data.bytes, { status: data.status || 200, headers: { "Content-Type": data.type } })); };
      resolve();
    };
    window.addEventListener("message", recv); parent.postMessage("siteview:ready", "*");
  });
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, opts = {}) => {
    const u = new URL(input instanceof Request ? input.url : String(input), base);
    if (u.origin !== baseOrigin) return nativeFetch(input, { ...opts, credentials: "omit", referrerPolicy: "no-referrer" });
    if ((opts.method || (input instanceof Request ? input.method : "GET")).toUpperCase() !== "GET") throw new TypeError("Repository files are read-only.");
    await ready;
    return new Promise((resolve, reject) => { const id = ++seq; waiting.set(id, { resolve, reject }); port.postMessage({ kind: "fetch", id, path: decodeURIComponent(u.pathname.slice(1)) }); });
  };
  const intent = (e) => {
    clearTimeout(hover); const href = e.target.closest?.("a[href]")?.getAttribute("href"); if (!href || href[0] === "#") return;
    const u = new URL(href, base); if (u.origin !== baseOrigin) return;
    const p = decodeURIComponent(u.pathname.slice(1)); if (prefetched.has(p)) return;
    const go = () => { prefetched.add(p); ready.then(() => port.postMessage({ kind: "prefetch", path: p })); };
    e.type === "mouseover" ? (hover = setTimeout(go, 65)) : go();
  };
  const onClick = async (e) => {
    const link = e.target.closest?.("a[href]"); if (!link || e.defaultPrevented) return;
    const href = link.getAttribute("href"); if (!href) return;
    if (href[0] === "#") { e.preventDefault(); let id = href.slice(1); try { id = decodeURIComponent(id); } catch {} (id ? document.getElementById(id) || document.getElementsByName(id)[0] : document.documentElement)?.scrollIntoView(); return; }
    const u = new URL(href, base); e.preventDefault();
    if (u.origin === baseOrigin) { await ready; port.postMessage({ kind: "navigate", path: decodeURIComponent(u.pathname.slice(1)), hash: u.hash }); }
    else if (/^https?:\/\//i.test(href) && link.target !== "_self") { await ready; port.postMessage({ kind: "open", url: u.href }); }
  };
  const bind = () => { document.addEventListener("mouseover", intent); document.addEventListener("pointerdown", intent); document.addEventListener("click", onClick); };
  bind();
  const nativeOpen = document.open.bind(document);
  document.open = (...a) => { const r = nativeOpen(...a); bind(); return r; };
}

export class Preview {
  constructor(github) { this.github = github; this.tokMap = new Map(); this.cache = new Map(); this.toks = []; this.modules = new Map(); this.pending = []; this.cssImports = new Map(); this.warnings = new Set(); this.disposed = false; }
  reaches(from, to, seen = new Set()) {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    for (const n of this.cssImports.get(from) || []) if (this.reaches(n, to, seen)) return true;
    return false;
  }
  asset(value, from, fromCSS = false) {
    const ck = fromCSS ? null : from + "\0" + value;
    if (ck) { const hit = this.cache.get(ck); if (hit !== undefined) return hit; }
    const local = localPath(value, from);
    if (!local) { if (ck) this.cache.set(ck, value); return value; }
    const { path, hash } = local;
    if (fromCSS) { if (this.reaches(path, from)) throw new Error(`Circular CSS import: ${path}`); (this.cssImports.get(from) || this.cssImports.set(from, new Set()).get(from)).add(path); }
    let tok = this.tokMap.get(path);
    if (!tok) {
      const id = this.toks.length; tok = `__SVT${id}__`; this.tokMap.set(path, tok); this.toks.push(null);
      const p = this.github.file(path).then((f) => { this.toks[id] = f.type === "text/css" ? { text: this.css(text(f), path, true), type: f.type } : { bytes: f.bytes, type: f.type }; });
      p.catch(() => {}); this.pending.push(p);
    }
    const res = tok + hash; if (ck) this.cache.set(ck, res); return res;
  }
  css(source, from, fromCSS = false) { return /url\(|@import/i.test(source) ? source.replace(CSS_REF, (m, a, b, c, d, e) => { const r = this.asset(a ?? b ?? c ?? d ?? e, from, fromCSS); return m[0] === "@" ? `@import "${r}"` : `url("${r}")`; }) : source; }
  module(path) {
    if (this.modules.has(path)) return;
    this.modules.set(path, null);
    const p = this.github.file(path).then((f) => this.modules.set(path, { text: this.javascript(text(f), path), type: "text/javascript" }));
    p.catch(() => {}); this.pending.push(p);
  }
  javascript(source, from) {
    if (!/\b(?:import|export)\b/.test(source)) return source;
    let out = source.replace(JS_MOD, (m, skip, q1, s1, q2, s2, comp) => {
      if (skip) return m;
      if (comp) { this.warnings.add("Computed dynamic imports cannot be resolved."); return m; }
      const spec = s1 ?? s2; if (!spec || !/^(\.\.?\/|\/)/.test(spec)) return m;
      const local = localPath(spec, from); if (!local) return m;
      this.module(local.path);
      const q = q1 ?? q2, i = m.lastIndexOf(q + spec + q);
      return m.slice(0, i) + JSON.stringify(virtualURL(local.path)) + m.slice(i + spec.length + 2);
    });
    if (out.includes("import.meta.url")) out = out.replace(IMPORT_META, (_, __, u) => `new URL(${JSON.stringify(this.asset(u, from))}, ${JSON.stringify(virtualURL(from))})`);
    return out;
  }
  async settle() {
    for (let done = 0; done < this.pending.length;) { const b = this.pending.slice(done); await Promise.all(b); done += b.length; }
    if (this.disposed) throw new DOMException("Preview closed", "AbortError");
    const urls = new Array(this.toks.length), sub = (s) => s.includes("__SVT") ? s.replace(/__SVT(\d+)__/g, (_, i) => res(+i)) : s;
    const res = (id) => urls[id] !== undefined ? urls[id] : (urls[id] = this.toks[id].text !== undefined ? dataURL(sub(this.toks[id].text), this.toks[id].type) : dataURL(this.toks[id].bytes, this.toks[id].type));
    for (let i = 0; i < this.toks.length; i++) res(i);
    this.urls = urls;
    for (const [k, v] of this.modules) this.modules.set(k, dataURL(sub(v.text), v.type));
  }
  async build(path) {
    const file = await this.github.file(path);
    if (file.type === "text/markdown") {
      const { html, title } = renderMarkdown(text(file), { img: (u) => this.asset(u, path), link: (u) => { const l = localPath(u, path); return l && u[0] !== "#" ? virtualURL(l.path) + l.search + l.hash : u; } });
      await this.settle();
      const body = this.urls.length ? html.replace(/__SVT(\d+)__/g, (_, i) => this.urls[+i]) : html;
      return this.finish(`<!doctype html><html><head><title>${escapeHTML(title || path)}</title><style>${MARKDOWN_STYLE}</style></head><body><article class="markdown-body">${body}</article></body></html>`, path);
    }
    if (file.type === "text/typst") return this.rewriteHTML(await compileTypst(text(file), path, (p) => this.github.file(p)), path);
    if (file.type !== "text/html") {
      const body = file.type.startsWith("image/") ? `<img src="${dataURL(file.bytes, file.type)}" alt="${escapeHTML(path)}" style="max-width:100%">` : `<pre style="white-space:pre-wrap;overflow-wrap:anywhere;padding:24px">${escapeHTML(text(file))}</pre>`;
      return this.finish(`<!doctype html><html><head><title>${escapeHTML(path)}</title></head><body>${body}</body></html>`, path);
    }
    return this.rewriteHTML(text(file), path);
  }
  async rewriteHTML(source, path) {
    const modRefs = [];
    const rw = (s, asset, href) => s.replace(ATTR_VAL, (m, k, d, q, u) => {
      const kl = k.toLowerCase(), v = d ?? q ?? u;
      if (kl === "integrity") return "";
      if (kl === "style") { const r = this.css(v, path); return r === v ? m : `style="${r.replaceAll('"', "&quot;")}"`; }
      if (kl === "srcset") return v.includes("data:") ? (this.warnings.add("Data URLs in srcset are left unchanged."), m) : `srcset="${v.replace(/(^|,\s*)(\S+)/g, (_, p, url) => p + this.asset(url, path))}"`;
      if ((asset && (kl === "src" || kl === "poster" || kl === "href")) || (href && kl === "href")) { const r = this.asset(v, path); return r === v ? m : `${k}="${r}"`; }
      return m;
    });
    const rewritten = source.replace(HTML_TOK, (raw, scA, scB, stA, stB, blkT, blkA, tag, attrStr) => {
      if (raw[1] === "!") return raw;
      if (scB !== undefined) {
        const cleanA = scA.replace(/\s*\bintegrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi, ""), type = (getAttr(cleanA, "type") || "").toLowerCase();
        if (type === "importmap") { this.warnings.add("Repository import maps are not supported. Use relative module imports or full CDN URLs."); return ""; }
        if (type && type !== "module" && type !== "text/javascript" && type !== "application/javascript") return raw;
        const src = getAttr(cleanA, "src");
        if (type === "module") {
          if (!src) return `<script${cleanA}>${this.javascript(scB, path)}</script>`;
          const l = localPath(src, path); if (!l) return raw;
          this.module(l.path);
          return `<script${cleanA.replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i, `src="\u0003${modRefs.push(l.path) - 1}\u0003"`)}></script>`;
        }
        return src ? `<script${cleanA.replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i, `src="${this.asset(src, path)}"`)}>${scB}</script>` : raw;
      }
      if (stB !== undefined) return `<style${stA}>${this.css(stB, path)}</style>`;
      if (blkT) return blkT.toLowerCase() === "iframe" && /\bsrcdoc\s*=/i.test(blkA) ? `<iframe sandbox="allow-scripts"${blkA.replace(/\s*\b(?:src|sandbox)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi, "")}></iframe>` : "";
      if (!tag) return rw(raw, false, false);
      const tl = tag.toLowerCase();
      if (tl === "base" || tl === "embed") return "";
      if (tl === "meta") return /\bhttp-equiv\s*=/i.test(attrStr) ? "" : raw;
      if (tl === "link") { const rel = getAttr(attrStr, "rel") || ""; return DROP_RELS.test(rel) ? "" : `<${tag}${rw(attrStr, false, ASSET_RELS.test(rel))}>`; }
      return `<${tag}${rw(attrStr, tl !== "input" || /^image$/i.test(getAttr(attrStr, "type") || ""), false)}>`;
    });
    await this.settle();
    let html = this.urls.length ? rewritten.replace(/__SVT(\d+)__/g, (_, i) => this.urls[+i]) : rewritten;
    if (modRefs.length) html = html.replace(/\u0003(\d+)\u0003/g, (_, i) => this.modules.get(modRefs[+i]));
    return this.finish(html, path);
  }
  finish(html, path) {
    const imports = {}; for (const [k, v] of this.modules) imports[virtualURL(k)] = v;
    const inject = `${META}<script>(${bridge.toString()})(${JSON.stringify(virtualURL(path)).replaceAll("<", "\\u003c")})<\/script><script type="importmap">${JSON.stringify({ imports }).replaceAll("<", "\\u003c")}<\/script>`;
    const head = html.match(/<head\b[^>]*>/i), dt = html.match(/^\s*<!doctype\b[^>]*>\s*/i);
    const out = head ? html.slice(0, head.index + head[0].length) + inject + html.slice(head.index + head[0].length) : dt ? dt[0] + inject + html.slice(dt[0].length) : `<!doctype html>\n${inject}${html}`;
    return out.includes("<iframe ") ? `<!doctype html><script>addEventListener("load",()=>setTimeout(()=>{document.open();document.write(${JSON.stringify(out).replaceAll("<", "\\u003c")});document.close();}))<\/script>` : out;
  }
  dispose() { this.disposed = true; this.tokMap.clear(); this.cache.clear(); this.toks = []; this.modules.clear(); }
}
