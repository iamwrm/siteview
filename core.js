export const VIRTUAL_ORIGIN = "https://siteview.invalid";
const CLEAN_PATH = /^[\w./~-]+$/;
const encodeSegs = (p) =>
  CLEAN_PATH.test(p) ? p : p.split("/").map(encodeURIComponent).join("/");

export function parseGitHubURL(input, refOverride = "") {
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("Paste a complete GitHub file URL.");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    throw new Error("Use an HTTPS GitHub URL without credentials.");
  const raw = url.hostname === "raw.githubusercontent.com";
  if (!raw && url.hostname !== "github.com")
    throw new Error("Only github.com and raw.githubusercontent.com URLs are supported.");
  const parts = url.pathname.split("/").filter(Boolean).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      throw new Error("The URL contains invalid encoding.");
    }
  });
  if (parts.length < (raw ? 4 : 5) || (!raw && parts[2] !== "blob" && parts[2] !== "raw"))
    throw new Error("Use a file URL, such as https://github.com/owner/repo/blob/main/index.html.");
  const [owner, repo] = parts;
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo) || owner === "." || owner === ".." || repo === "." || repo === "..")
    throw new Error("Invalid repository name.");
  if (parts.some((p) => !p || p === "." || p === ".." || /[\x00-\x1f\\]/.test(p)))
    throw new Error("Invalid file path.");
  const tail = parts.slice(raw ? 2 : 3).join("/");
  const override = refOverride.trim();
  if (override && !tail.startsWith(`${override}/`))
    throw new Error("The ref override must match the start of the ref and path in the URL.");
  return { owner, repo, tail, refOverride: override };
}

export const chooseRef = (tail, refs) =>
  refs.filter((r) => tail.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];

export const sourceURL = ({ owner, repo, ref, path }) =>
  `https://github.com/${owner}/${repo}/blob/${encodeSegs(ref)}/${encodeSegs(path)}`;

export function shareURL(base, target, ref = target.ref) {
  const url = new URL(base);
  url.search = "";
  url.hash = new URLSearchParams({ url: sourceURL({ ...target, ref }), ref }).toString();
  return url.href;
}

export const virtualURL = (path) => `${VIRTUAL_ORIGIN}/${encodeSegs(path)}`;

export function localPath(value, from) {
  if (!value || value[0] === "#" || /^(?:https?:|data:|blob:|javascript:|mailto:|tel:|\/\/)/i.test(value))
    return null;
  if (!value.includes("%") && !from.includes("%") && !value.includes("\\")) {
    let base = value, hash = "", search = "";
    const hi = base.indexOf("#");
    if (hi !== -1) { hash = base.slice(hi); base = base.slice(0, hi); }
    const qi = base.indexOf("?");
    if (qi !== -1) { search = base.slice(qi); base = base.slice(0, qi); }
    const segs = base[0] === "/" ? [] : from.split("/").slice(0, -1);
    for (const s of base.split("/")) {
      if (!s || s === ".") continue;
      if (s === "..") segs.pop();
      else segs.push(s);
    }
    return { path: segs.join("/"), hash, search };
  }
  const url = new URL(value, virtualURL(from));
  if (url.origin !== VIRTUAL_ORIGIN) return null;
  return { path: decodeURIComponent(url.pathname.slice(1)), hash: url.hash, search: url.search };
}

const TYPES = {
  html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript",
  json: "application/json", md: "text/markdown", markdown: "text/markdown", svg: "image/svg+xml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", ico: "image/x-icon", txt: "text/plain", wasm: "application/wasm",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", mp4: "video/mp4", webm: "video/webm",
  mp3: "audio/mpeg", pdf: "application/pdf", xml: "application/xml",
};

export function mime(path) {
  const dot = path.lastIndexOf(".");
  return (dot !== -1 && TYPES[path.slice(dot + 1).toLowerCase()]) || "application/octet-stream";
}

export function applyEdits(source, edits) {
  if (!edits.length) return source;
  if (edits.length > 1) edits.sort((a, b) => a.start - b.start);
  const parts = [];
  let last = 0;
  for (const { start, end, value } of edits) {
    parts.push(source.slice(last, start), value);
    last = end;
  }
  parts.push(source.slice(last));
  return parts.join("");
}
