import { init, parse } from "./vendor/lexer.js?v=12";
import { virtualURL, localPath, applyEdits } from "./core.js?v=12";
import { renderMarkdown, MARKDOWN_STYLE } from "./markdown.js?v=12";

const DECODER = new TextDecoder();
const text = (file) => DECODER.decode(file.bytes);
const escAttr = (v) => v.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const POLICY =
  "default-src 'none'; script-src 'unsafe-inline' blob: data: https:; worker-src blob:; style-src 'unsafe-inline' blob: data: https:; img-src blob: data: https:; font-src blob: data: https:; media-src blob: data: https:; connect-src blob: data: https:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'";
const HEAD = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escAttr(POLICY)}"><meta name="referrer" content="no-referrer">`;
const CSS_REF = /url\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s)'"\n]*))\s*\)|@import\s+(?:"([^"\n]+)"|'([^'\n]+)')/gi;
const IMPORT_META_URL = /new\s+URL\(\s*(['"])([^'"\n]+)\1\s*,\s*import\.meta\.url\s*\)/g;
const ASSET_SELECTOR = 'img[src],source[src],video[src],video[poster],audio[src],track[src],input[type="image"][src],image[href],use[href]';

// Runs inside the opaque-origin sandbox; never receives the PAT.
function bridge(base, token) {
  let port, seq = 0, written = false, hover;
  const waiting = new Map(), urls = [], prefetched = new Set();
  const baseOrigin = new URL(base).origin;
  const pattern = new RegExp(`${token.replace(/\W/g, "\\$&")}(\\d+)`, "g");
  const sub = (v) => v.replace(pattern, (m, id) => urls[id] ?? m);

  const resource = ({ type, text, bytes }) => {
    if (text === undefined)
      return urls.push(
        bytes.length < 0x10000 && bytes.toBase64
          ? `data:${type};base64,${bytes.toBase64()}`
          : URL.createObjectURL(new Blob([bytes], { type })),
      );
    const val = sub(text);
    urls.push(
      val.length < 0x2000
        ? `data:${type};charset=utf-8,${encodeURIComponent(val)}`
        : URL.createObjectURL(new Blob([val], { type: `${type};charset=utf-8` })),
    );
  };

  const write = ({ html }) => {
    const markup = sub(html);
    const start = () => {
      document.open();
      document.addEventListener("click", click);
      document.addEventListener("mouseover", intent);
      document.addEventListener("pointerdown", intent);
      document.write(markup);
      document.close();
    };
    if (document.readyState === "complete") start();
    else window.addEventListener("load", start, { once: true });
  };

  const ready = new Promise((resolve) => {
    const receive = (e) => {
      if (e.source !== parent || e.data !== "siteview:connect" || !e.ports[0]) return;
      window.removeEventListener("message", receive);
      port = e.ports[0];
      port.onmessage = ({ data }) => {
        if (data.kind === "resource") { if (!written) resource(data); return; }
        if (data.kind === "document") { if (!written) write(data); written = true; return; }
        const p = waiting.get(data.id);
        if (!p) return;
        waiting.delete(data.id);
        if (data.error) p.reject(new TypeError(data.error));
        else p.resolve(new Response(data.bytes, { status: data.status || 200, headers: { "Content-Type": data.type } }));
      };
      resolve();
    };
    window.addEventListener("message", receive);
    parent.postMessage("siteview:ready", "*");
  });

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, options = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input), base);
    if (url.origin !== baseOrigin)
      return nativeFetch(input, { ...options, credentials: "omit", referrerPolicy: "no-referrer" });
    if ((options.method || (input instanceof Request ? input.method : "GET")).toUpperCase() !== "GET")
      throw new TypeError("Repository files are read-only.");
    await ready;
    return new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, { resolve, reject });
      port.postMessage({ kind: "fetch", id, path: decodeURIComponent(url.pathname.slice(1)) });
    });
  };

  function intent(e) {
    clearTimeout(hover);
    const href = e.target.closest?.("a[href]")?.getAttribute("href");
    if (!href || href[0] === "#") return;
    const url = new URL(href, base);
    if (url.origin !== baseOrigin) return;
    const path = decodeURIComponent(url.pathname.slice(1));
    if (prefetched.has(path)) return;
    const send = () => { prefetched.add(path); port.postMessage({ kind: "prefetch", path }); };
    if (e.type === "mouseover") hover = setTimeout(send, 65);
    else send();
  }

  async function click(e) {
    const link = e.target.closest?.("a[href]");
    if (!link || e.defaultPrevented) return;
    const href = link.getAttribute("href");
    if (!href) return;
    if (href[0] === "#") {
      e.preventDefault();
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch {}
      const target = id ? document.getElementById(id) || document.getElementsByName(id)[0] : document.documentElement;
      target?.scrollIntoView();
      return;
    }
    const url = new URL(href, base);
    e.preventDefault();
    if (url.origin === baseOrigin) {
      await ready;
      port.postMessage({ kind: "navigate", path: decodeURIComponent(url.pathname.slice(1)), hash: url.hash });
    } else if (/^https?:\/\//i.test(href) && link.target !== "_self") {
      port.postMessage({ kind: "open", url: url.href });
    }
  }
}

export class Preview {
  constructor(github, send = () => {}) {
    this.github = github; this.send = send;
    this.assets = new Map(); this.modules = new Map(); this.pending = [];
    this.cssImports = new Map(); this.warnings = new Set();
    this.disposed = false; this.count = 0;
    this.token = `siteview-resource:${crypto.randomUUID()}:`;
  }

  resourceURL(content, type) {
    if (this.disposed) throw new DOMException("Preview closed", "AbortError");
    this.send(typeof content === "string" ? { kind: "resource", type, text: content } : { kind: "resource", type, bytes: content });
    return this.token + this.count++;
  }

  file(path) { return this.github.file(path); }

  reaches(from, to, seen = new Set()) {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    for (const next of this.cssImports.get(from) || [])
      if (this.reaches(next, to, seen)) return true;
    return false;
  }

  async asset(value, from, fromCSS = false) {
    const local = localPath(value, from);
    if (!local) return value;
    const { path, hash } = local;
    if (fromCSS) {
      if (this.reaches(path, from)) throw new Error(`Circular CSS import: ${path}`);
      if (!this.cssImports.has(from)) this.cssImports.set(from, new Set());
      this.cssImports.get(from).add(path);
    }
    if (!this.assets.has(path))
      this.assets.set(path, (async () => {
        const f = await this.file(path);
        return this.resourceURL(f.type === "text/css" ? await this.css(text(f), path, true) : f.bytes, f.type);
      })());
    return (await this.assets.get(path)) + hash;
  }

  async css(source, from, fromCSS = false) {
    if (!/url\(|@import/i.test(source)) return source;
    const edits = await Promise.all([...source.matchAll(CSS_REF)].map(async (m) => {
      const rep = await this.asset(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5], from, fromCSS);
      return { start: m.index, end: m.index + m[0].length, value: m[0][0] === "@" ? `@import "${rep}"` : `url("${rep}")` };
    }));
    return applyEdits(source, edits);
  }

  module(path) {
    if (this.modules.has(path)) return;
    this.modules.set(path, null);
    const loading = (async () => {
      const f = await this.file(path);
      this.modules.set(path, this.resourceURL(await this.javascript(text(f), path), "text/javascript"));
    })();
    loading.catch(() => {});
    this.pending.push(loading);
  }

  async settle() {
    for (let done = 0; done < this.pending.length;) {
      const batch = this.pending.slice(done);
      await Promise.all(batch);
      done += batch.length;
    }
  }

  async javascript(source, from) {
    if (!/\b(?:import|export)\b/.test(source)) return source;
    await init;
    const [imports] = parse(source);
    const edits = [], assets = [];
    for (const item of imports) {
      if (item.d === -2) continue;
      if (!item.n) { this.warnings.add("Computed dynamic imports cannot be resolved."); continue; }
      if (!/^(\.\.?\/|\/)/.test(item.n)) continue;
      const local = localPath(item.n, from);
      if (!local) continue;
      this.module(local.path);
      const url = virtualURL(local.path);
      edits.push({ start: item.s, end: item.e, value: item.d >= 0 ? JSON.stringify(url) : url });
    }
    if (source.includes("import.meta.url")) {
      for (const m of source.matchAll(IMPORT_META_URL))
        assets.push(this.asset(m[2], from).then((url) => ({
          start: m.index, end: m.index + m[0].length,
          value: `new URL(${JSON.stringify(url)}, ${JSON.stringify(virtualURL(from))})`,
        })));
    }
    edits.push(...(await Promise.all(assets)));
    return applyEdits(source, edits);
  }

  async build(path) {
    const file = await this.file(path);
    if (file.type === "text/markdown") return this.markdown(text(file), path);
    if (file.type !== "text/html") {
      const doc = document.implementation.createHTMLDocument(path);
      if (file.type.startsWith("image/")) {
        const img = Object.assign(doc.createElement("img"), { src: this.resourceURL(file.bytes, file.type), alt: path });
        img.style.maxWidth = "100%";
        doc.body.append(img);
      } else {
        const pre = Object.assign(doc.createElement("pre"), { textContent: text(file) });
        pre.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;padding:24px";
        doc.body.append(pre);
      }
      return this.finish(doc);
    }
    const doc = new DOMParser().parseFromString(text(file), "text/html");
    for (const n of doc.querySelectorAll('base,meta[http-equiv],frame,object,embed,link[rel="preload"],link[rel="modulepreload"],link[rel="prefetch"],link[rel="manifest"]'))
      n.remove();
    for (const n of doc.querySelectorAll("iframe")) {
      if (!n.hasAttribute("srcdoc")) { n.remove(); continue; }
      n.removeAttribute("src");
      n.setAttribute("sandbox", "allow-scripts");
    }
    for (const n of doc.querySelectorAll("[integrity]")) n.removeAttribute("integrity");

    const tasks = [], moduleScripts = [];
    const rewrite = (n, attr, p) => tasks.push(p.then((v) => n.setAttribute(attr, v)));
    for (const s of doc.querySelectorAll("style"))
      tasks.push(this.css(s.textContent, path).then((v) => { s.textContent = v; }));
    for (const n of doc.querySelectorAll("[style]"))
      rewrite(n, "style", this.css(n.getAttribute("style"), path));
    for (const n of doc.querySelectorAll("link[href]"))
      if (n.rel === "stylesheet" || n.rel === "icon" || n.rel === "apple-touch-icon")
        rewrite(n, "href", this.asset(n.getAttribute("href"), path));
    for (const n of doc.querySelectorAll("script")) {
      if (n.type === "importmap") {
        this.warnings.add("Repository import maps are not supported. Use relative module imports or full CDN URLs.");
        n.remove(); continue;
      }
      if (n.type && !["module", "text/javascript", "application/javascript"].includes(n.type)) continue;
      const src = n.getAttribute("src");
      if (n.type === "module") {
        if (src) {
          const local = localPath(src, path);
          if (local) { this.module(local.path); moduleScripts.push([n, local.path]); }
        } else tasks.push(this.javascript(n.textContent, path).then((v) => { n.textContent = v; }));
      } else if (src) rewrite(n, "src", this.asset(src, path));
    }
    for (const n of doc.querySelectorAll(ASSET_SELECTOR)) {
      if (n.hasAttribute("src")) rewrite(n, "src", this.asset(n.getAttribute("src"), path));
      if (n.hasAttribute("poster")) rewrite(n, "poster", this.asset(n.getAttribute("poster"), path));
      if (n.hasAttribute("href")) rewrite(n, "href", this.asset(n.getAttribute("href"), path));
    }
    for (const n of doc.querySelectorAll("[srcset]")) {
      const val = n.getAttribute("srcset");
      if (val.includes("data:")) { this.warnings.add("Data URLs in srcset are left unchanged."); continue; }
      rewrite(n, "srcset", Promise.all(val.split(",").map(async (e) => {
        const [u, ...d] = e.trim().split(/\s+/);
        return [await this.asset(u, path), ...d].join(" ");
      })).then((l) => l.join(", ")));
    }
    await Promise.all(tasks);
    await this.settle();
    for (const [n, local] of moduleScripts) n.setAttribute("src", this.modules.get(local));
    return this.finish(doc);
  }

  async markdown(source, path) {
    const { html, title } = renderMarkdown(source);
    const doc = document.implementation.createHTMLDocument(title || path);
    const article = Object.assign(doc.createElement("article"), { className: "markdown-body", innerHTML: html });
    doc.body.append(article);
    doc.head.append(Object.assign(doc.createElement("style"), { textContent: MARKDOWN_STYLE }));
    await Promise.all([...doc.querySelectorAll("img[src]")].map(async (img) =>
      img.setAttribute("src", await this.asset(img.getAttribute("src"), path)),
    ));
    for (const a of doc.querySelectorAll("a[href]")) {
      const href = a.getAttribute("href"), local = localPath(href, path);
      if (local && href[0] !== "#") a.setAttribute("href", virtualURL(local.path) + local.search + local.hash);
    }
    return this.finish(doc);
  }

  shell(path) {
    const args = [virtualURL(path), this.token].map((v) => JSON.stringify(v).replaceAll("<", "\\u003c")).join(", ");
    return `<!doctype html>\n${HEAD}<script>(${bridge.toString()})(${args})<\/script>`;
  }

  finish(doc) {
    const imports = {};
    for (const [name, url] of this.modules) imports[virtualURL(name)] = url;
    doc.head.insertAdjacentHTML("afterbegin", `${HEAD}<script type="importmap">${JSON.stringify({ imports }).replaceAll("<", "\\u003c")}<\/script>`);
    return { kind: "document", html: "<!doctype html>\n" + doc.documentElement.outerHTML };
  }

  dispose() { this.disposed = true; this.assets.clear(); this.modules.clear(); }
}
