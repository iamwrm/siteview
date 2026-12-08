// Small dependency-free Markdown renderer. Raw HTML is always escaped.
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHTML = (v) => {
  const s = String(v);
  return /[&<>"']/.test(s) ? s.replace(/[&<>"']/g, (c) => ESC[c]) : s;
};
const escAttr = (v) => escapeHTML(v).replace(/`/g, "&#96;");

function safeURL(v) {
  const url = v.trim();
  if (!url || /[\u0000-\u001f]/.test(url)) return null;
  const scheme = url.match(/^([a-z][a-z0-9+.-]*):/i);
  return !scheme || /^(?:http|https|mailto)$/i.test(scheme[1]) ? escAttr(url) : null;
}

function inline(src) {
  const slots = [];
  const hold = (html) => (slots.push(html), `\u0000${slots.length - 1}\u0000`);
  let v = src;
  if (v.includes("`"))
    v = v.replace(/(`+)([\s\S]*?)\1/g, (_, __, c) => {
      let s = c.replace(/\n/g, " ");
      if (s.length > 1 && s[0] === " " && s[s.length - 1] === " " && (/[^ ]/.test(s) || s.length === 2)) s = s.slice(1, -1);
      return hold(`<code>${escapeHTML(s)}</code>`);
    });
  if (v.includes("!["))
    v = v.replace(/!\[([^\]]*)\]\(\s*((?:[^\s()]|\([^\s()]*\))+)(?:\s+"([^"]*)")?\s*\)/g, (_, alt, u, t) => {
      const href = safeURL(u);
      return hold(href ? `<img src="${href}" alt="${escAttr(alt)}"${t ? ` title="${escAttr(t)}"` : ""}>` : escapeHTML(alt));
    });
  if (v.includes("["))
    v = v.replace(/\[([^\]]*)\]\(\s*((?:[^\s()]|\([^\s()]*\))+)(?:\s+"([^"]*)")?\s*\)/g, (_, lbl, u, t) => {
      const href = safeURL(u);
      return hold(href ? `<a href="${href}"${t ? ` title="${escAttr(t)}"` : ""}>${escapeHTML(lbl)}</a>` : escapeHTML(lbl));
    });
  if (v.includes("<"))
    v = v.replace(/<(https?:\/\/[^\s<>]+)>/gi, (_, u) => hold(`<a href="${escAttr(u)}">${escapeHTML(u)}</a>`));

  v = escapeHTML(v);
  if (v.includes("*") || v.includes("_")) {
    v = v.replace(/(\*\*\*|___)(?=\S)([\s\S]*?\S)\1/g, "<strong><em>$2</em></strong>")
         .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "<strong>$2</strong>")
         .replace(/(\*|_)(?=\S)([\s\S]*?\S)\1/g, "<em>$2</em>");
  }
  if (v.includes("~~")) v = v.replace(/(~~)(?=\S)([\s\S]*?\S)\1/g, "<del>$2</del>");
  if (v.includes("\n")) v = v.replace(/(?: {2,}|\\)\n/g, "<br>\n");
  return slots.length ? v.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[i]) : v;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^`]*)$/;
const ATX = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const RULE = /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const LIST = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const QUOTE = /^ {0,3}>/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const TABLE_DIV = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;

function slug(v, used) {
  const base = v.replace(/<[^>]*>/g, "").toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s+/g, "-") || "section";
  const seen = used.get(base) || 0;
  used.set(base, seen + 1);
  return seen ? `${base}-${seen}` : base;
}

function splitRow(line) {
  let v = line.trim();
  if (v[0] === "|") v = v.slice(1);
  if (v.endsWith("|") && !v.endsWith("\\|")) v = v.slice(0, -1);
  if (!v.includes("\\|") && !v.includes("`")) return v.split("|");
  const cells = [];
  let cell = "", inCode = false;
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (ch === "\\" && v[i + 1] === "|") { cell += "|"; i++; continue; }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) { cells.push(cell); cell = ""; continue; }
    cell += ch;
  }
  cells.push(cell);
  return cells;
}

function leadChar(s) {
  let i = 0;
  while (i < s.length && s[i] === " ") i++;
  return s[i] || "";
}

function renderBlocks(lines, state) {
  const out = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const ch = leadChar(line);
    if (!ch || !line.trim()) { i++; continue; }

    if (ch === "`" || ch === "~") {
      const fence = line.match(FENCE);
      if (fence) {
        const [, ticks, info] = fence, marker = ticks[0], len = ticks.length;
        const lang = info.trim().split(/\s+/)[0];
        const body = [];
        for (i++; i < lines.length; i++) {
          const close = lines[i].match(/^ {0,3}(`+|~+)[ \t]*$/);
          if (close && close[1][0] === marker && close[1].length >= len) { i++; break; }
          body.push(lines[i]);
        }
        out.push(`<pre><code${lang ? ` class="language-${escAttr(lang)}"` : ""}>${escapeHTML(body.join("\n"))}${body.length ? "\n" : ""}</code></pre>`);
        continue;
      }
    }

    if (ch === "#") {
      const h = line.match(ATX);
      if (h) {
        out.push(`<h${h[1].length} id="${slug(h[2], state.ids)}">${inline(h[2])}</h${h[1].length}>`);
        i++; continue;
      }
    }

    if ((ch === "*" || ch === "-" || ch === "_") && RULE.test(line)) { out.push("<hr>"); i++; continue; }

    if (ch === ">" && QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && lines[i].trim() && QUOTE.test(lines[i]))
        inner.push(lines[i++].replace(/^ {0,3}> ?/, ""));
      out.push(`<blockquote>${renderBlocks(inner, state)}</blockquote>`);
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && TABLE_DIV.test(lines[i + 1])) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) => {
        const t = c.trim();
        return /^:-+:$/.test(t) ? "center" : /^-+:$/.test(t) ? "right" : /^:-+$/.test(t) ? "left" : "";
      });
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(splitRow(lines[i++]));
      const cell = (tag, val, col) => `<${tag}${align[col] ? ` style="text-align:${align[col]}"` : ""}>${inline(val.trim())}</${tag}>`;
      out.push(`<table><thead><tr>${head.map((v, c) => cell("th", v, c)).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, c) => cell("td", r[c] ?? "", c)).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }

    const listStart = (ch === "-" || ch === "*" || ch === "+" || (ch >= "0" && ch <= "9")) && line.match(LIST);
    if (listStart) {
      const base = listStart[1].length, ordered = /\d/.test(listStart[2]), start = ordered ? parseInt(listStart[2], 10) : 1;
      const items = [];
      let loose = false;
      while (i < lines.length) {
        const item = lines[i].match(LIST);
        if (!item || item[1].length !== base || ordered !== /\d/.test(item[2])) break;
        const content = [item[3]];
        for (i++; i < lines.length;) {
          if (!lines[i].trim()) {
            let next = i + 1;
            while (next < lines.length && !lines[next].trim()) next++;
            if (next < lines.length && lines[next].match(/^ */)[0].length >= base + 2) {
              content.push(""); loose = true; i++; continue;
            }
            break;
          }
          const indent = lines[i].match(/^ */)[0].length;
          if (indent >= base + 2) { content.push(lines[i++].slice(base + 2)); continue; }
          if (indent > base && !LIST.test(lines[i])) { content.push(lines[i++].trim()); continue; }
          break;
        }
        items.push(content);
      }
      const tag = ordered ? "ol" : "ul";
      const html = items.map((content) => {
        let task = "";
        const m = content[0].match(/^\[([ xX])\][ \t]+/);
        if (m) { task = `<input type="checkbox" disabled${m[1].trim() ? " checked" : ""}> `; content = [content[0].slice(m[0].length), ...content.slice(1)]; }
        let body = renderBlocks(content, state);
        if (!loose) body = body.replace(/^<p>([\s\S]*?)<\/p>/, "$1");
        return `<li>${task}${body}</li>`;
      }).join("");
      out.push(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>${html}</${tag}>`);
      continue;
    }

    const para = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (!cur.trim()) break;
      if (para.length) {
        const c = leadChar(cur);
        if (
          ((c === "=" || c === "-") && SETEXT.test(cur)) ||
          ((c === "`" || c === "~") && FENCE.test(cur)) ||
          (c === "#" && ATX.test(cur)) ||
          ((c === "*" || c === "-" || c === "_") && RULE.test(cur)) ||
          (c === ">" && QUOTE.test(cur)) ||
          ((c === "-" || c === "*" || c === "+" || (c >= "0" && c <= "9")) && LIST.test(cur))
        ) break;
      }
      para.push(cur);
      i++;
    }
    if (i < lines.length && SETEXT.test(lines[i]) && para.length) {
      const lvl = lines[i++].trim()[0] === "=" ? 1 : 2;
      const joined = para.join(" ");
      out.push(`<h${lvl} id="${slug(joined, state.ids)}">${inline(joined)}</h${lvl}>`);
      continue;
    }
    out.push(`<p>${inline(para.join("\n"))}</p>`);
  }
  return out.join("\n");
}

export function renderMarkdown(source) {
  const text = String(source);
  const lines = (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text).split("\n");
  const html = renderBlocks(lines, { ids: new Map() });
  const m = text.match(/^ {0,3}#[ \t]+(.+)$/m);
  return { html, title: m ? m[1].replace(/[#\s]+$/, "").trim() : "" };
}

export const MARKDOWN_STYLE = `
:root{color-scheme:light}*{box-sizing:border-box}
body{margin:0;padding:32px 24px 64px;font:16px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;color:#1f2328;background:#fff}
.markdown-body{max-width:840px;margin:0 auto;overflow-wrap:break-word}
h1,h2,h3,h4,h5,h6{line-height:1.25;margin:1.6em 0 .6em;font-weight:600}
h1,h2{border-bottom:1px solid #d8dee4;padding-bottom:.3em}h1{font-size:2em}h2{font-size:1.5em}h3{font-size:1.25em}h4{font-size:1em}h5{font-size:.875em}h6{font-size:.85em;color:#656d76}
p,ul,ol,blockquote,table,pre{margin:0 0 1em}ul,ol{padding-left:2em}li+li{margin-top:.25em}li>ul,li>ol{margin:.25em 0 0}
a{color:#0969da;text-decoration:none}a:hover{text-decoration:underline}img{max-width:100%;height:auto}
code{font:85% ui-monospace,SFMono-Regular,Consolas,monospace;background:#eff1f3;border-radius:4px;padding:.15em .35em}
pre{background:#f6f8fa;border-radius:6px;padding:14px 16px;overflow:auto}pre code{background:none;padding:0;font-size:85%;line-height:1.5}
blockquote{border-left:4px solid #d0d7de;color:#57606a;margin-left:0;padding:0 1em}
table{border-collapse:collapse;display:block;overflow:auto}th,td{border:1px solid #d0d7de;padding:6px 12px}th{background:#f6f8fa;font-weight:600}
hr{border:0;border-top:1px solid #d8dee4;margin:1.6em 0}input[type=checkbox]{margin:0 .35em 0 0;vertical-align:middle}del{color:#656d76}
`;
