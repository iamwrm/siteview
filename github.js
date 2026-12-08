import { chooseRef, mime } from "./core.js?v=14";

const API = "https://api.github.com";
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 40 * 1024 * 1024;
const MAX_FILES = 200;
const MAX_CONCURRENT = 8;
const DISCOVERY = new Set(["text/html", "text/css", "text/javascript", "text/markdown"]);
const DECODER = new TextDecoder();
const encodePath = (p) => p.split("/").map(encodeURIComponent).join("/");
const httpError = (msg, status) => Object.assign(new Error(msg), { status });

export class GitHub {
  constructor(token = "", signal) {
    this.token = token.trim(); this.signal = signal;
    this.files = new Map(); this.total = 0; this.lanes = new Map();
  }

  async limit(name, task) {
    let lane = this.lanes.get(name);
    if (!lane) this.lanes.set(name, (lane = { active: 0, queue: [] }));
    if (lane.active >= MAX_CONCURRENT) await new Promise((r) => lane.queue.push(r));
    else lane.active++;
    try { return await task(); }
    finally { const next = lane.queue.shift(); next ? next() : lane.active--; }
  }

  async request(path, raw = false, allow404 = false) {
    if (!path.startsWith("/repos/")) throw new Error("Invalid API path.");
    const headers = {
      Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await fetch(`${API}${path}`, {
      headers, signal: this.signal, cache: "no-store", credentials: "omit",
      redirect: "error", referrerPolicy: "no-referrer",
    });
    if (allow404 && res.status === 404) return null;
    if (res.ok) return res;
    if (res.status === 401)
      throw httpError("GitHub rejected the token. Check that it is valid and has not expired.", 401);
    if (res.status === 404)
      throw httpError(
        this.token
          ? "Not found, or this token cannot read the repo. Check Contents: Read permission, organization approval or SSO, the ref, and the filename."
          : "Repository or file not found. If it is private, paste a PAT under Token and try again.",
        404,
      );
    if (res.status === 403 || res.status === 429) {
      const reset = res.headers.get("x-ratelimit-reset");
      const suffix = reset ? ` Rate limit resets at ${new Date(Number(reset) * 1000).toLocaleTimeString()}.` : "";
      throw httpError(`GitHub denied the request. Check token permissions, organization SSO authorization, or the API rate limit.${suffix}`, res.status);
    }
    throw httpError(`GitHub request failed (${res.status}). Try again later.`, res.status);
  }

  async resolve(input) {
    const root = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
    let ref = input.refOverride;
    let speculative, refSha;
    if (!ref) {
      const qualified = input.tail.match(/^refs\/(heads|tags)\/(.+)$/);
      const first = (qualified ? qualified[2] : input.tail).split("/")[0];
      if (!qualified && /^[a-f0-9]{7,40}$/i.test(first)) ref = first;
      else {
        const kinds = qualified ? [qualified[1]] : ["heads", "tags"];
        if (!qualified) speculative = { ref: first, sha: this.commit(root, first).catch(() => null) };
        const results = await Promise.all(
          kinds.map(async (kind) => {
            const res = await this.request(`${root}/git/matching-refs/${kind}/${encodeURIComponent(first)}`, false, true);
            return res ? res.json() : null;
          }),
        );
        if (!this.token && results.every((r) => r === null))
          throw httpError("Repository, ref, or file not found. If it is private, paste a PAT under Token and try again.", 404);
        const items = results.filter(Boolean).flat();
        const names = items.map((item) => (qualified ? item.ref : item.ref.replace(/^refs\/(heads|tags)\//, "")));
        ref = chooseRef(input.tail, names);
        const match = items[names.indexOf(ref)];
        if (match?.object?.type === "commit" && /^[a-f0-9]{40}$/i.test(match.object.sha))
          refSha = match.object.sha;
      }
    }
    if (!ref) throw new Error("No matching branch or tag. Check the URL, or enter an explicit ref in Advanced options.");
    const path = input.tail.slice(ref.length + 1);
    if (!path) throw new Error("Choose a file, not a repository or directory.");
    const sha = refSha || (speculative?.ref === ref && (await speculative.sha)) || (await this.commit(root, ref));
    this.target = { owner: input.owner, repo: input.repo, ref, sha, path };
    this.root = root;
    return this.target;
  }

  async commit(root, ref) {
    const commit = await (await this.request(`${root}/commits/${encodeURIComponent(ref)}`)).json();
    if (!/^[a-f0-9]{40}$/i.test(commit.sha)) throw new Error("GitHub returned an invalid commit.");
    return commit.sha;
  }

  canPrefetch() {
    return this.files.size < MAX_FILES / 2;
  }

  file(path) {
    if (!this.target) throw new Error("Resolve a repository first.");
    if (!path || path.split("/").some((p) => !p || p === "." || p === "..") || /[\x00-\x1f\\]/.test(path))
      return Promise.reject(new Error("Invalid repository path."));
    if (!this.files.has(path)) {
      if (this.files.size >= MAX_FILES)
        return Promise.reject(new Error(`Preview limit reached: ${MAX_FILES} files.`));
      const type = mime(path);
      this.files.set(path, this.limit(DISCOVERY.has(type) ? "discovery" : "assets", () => this.readFile(path, type)));
    }
    return this.files.get(path);
  }

  async readFile(path, type = mime(path)) {
    const res = await this.request(`${this.root}/contents/${encodePath(path)}?ref=${this.target.sha}`, true);
    const len = Number(res.headers.get("content-length"));
    if (len > MAX_FILE) throw new Error(`File exceeds 8 MiB: ${path}`);
    let bytes;
    if (len > 0 && this.total + len <= MAX_TOTAL) {
      bytes = new Uint8Array(await res.arrayBuffer());
      this.total += bytes.byteLength;
      if (bytes.byteLength > MAX_FILE || this.total > MAX_TOTAL)
        throw new Error("Preview size limit reached. Maximum 8 MiB per file and 40 MiB total.");
    } else {
      const chunks = [];
      let size = 0;
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          this.total += value.byteLength;
          if (size > MAX_FILE || this.total > MAX_TOTAL)
            throw new Error("Preview size limit reached. Maximum 8 MiB per file and 40 MiB total.");
          chunks.push(value);
        }
      } catch (err) {
        await reader.cancel().catch(() => {});
        throw err;
      }
      bytes = chunks.length === 1 ? chunks[0] : new Uint8Array(size);
      if (chunks.length !== 1) {
        let offset = 0;
        for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
      }
    }
    if (bytes[0] === 0x76 && DECODER.decode(bytes.subarray(0, 42)).startsWith("version https://git-lfs.github.com/spec/"))
      throw new Error(`Git LFS files are not supported: ${path}`);
    return { bytes, type };
  }

  dispose() {
    this.token = "";
    this.files.clear();
  }
}
