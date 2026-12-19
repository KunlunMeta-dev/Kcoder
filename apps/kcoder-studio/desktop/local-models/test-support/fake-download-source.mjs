// Loopback fake of Hugging Face, HF Mirror, ModelScope, GitHub releases and runtime mirrors for
// local-model download tests. Listens on 127.0.0.1:0 and owns only its own sockets.
//
// Bases (pass to the code under test):
//   hfBase      `${origin}/hf`   resolve → 302 (X-Linked-Etag/-Size, X-Repo-Commit) → /hfcdn/<id>?expires=
//   hfMirrorBase `${origin}/hf-mirror` uses the same API and separate fixtures
//   msBase      `${origin}/ms`   resolve serves bytes directly; /api/v1/.../repo/files
//   githubBase  `${origin}/gh/ggml-org/llama.cpp/releases/download` → 302 → /release-assets/...
//   mirrorBase(name) `${origin}/mirror/<name>`
// Scripted behaviors are consumed FIFO per key by data-serving requests:
//   keys 'hf:<repo>/<path>', 'hf-mirror:<repo>/<path>', 'ms:<repo>/<path>', 'gh:<asset>', 'mirror:<name>/<asset>'
//   and '<endpoint>resolve:<repo>/<path>', '<endpoint>-revision:<repo>', '<endpoint>-tree:<repo>' for HF API hops.
//   data behaviors: { status }, { delayMs }, { disconnectAfter }, { stallAfter }, { corrupt: true },
//                   { ignoreRange: true }
//   resolve behaviors: { status }, { etag }, { size }, { commit }
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

export async function startFakeDownloadSource({ now = Date.now, signedUrlTtlMs = 60_000 } = {}) {
  const hfRepos = { hf: new Map(), "hf-mirror": new Map() };
  const msRepos = new Map();
  const releaseAssets = new Map();
  const mirrorAssets = new Map();
  const scripts = new Map();
  const signed = new Map();
  const sockets = new Set();
  const requests = [];
  let nextSignedId = 1;

  const take = (key) => {
    const queue = scripts.get(key);
    return queue && queue.length ? queue.shift() : {};
  };

  function sendJson(res, status, value, headers = {}) {
    const body = Buffer.from(JSON.stringify(value));
    res.writeHead(status, { "content-type": "application/json", "content-length": body.length, ...headers });
    res.end(body);
  }

  async function serveBytes(req, res, content, behavior) {
    if (behavior.delayMs) await new Promise((resolve) => setTimeout(resolve, behavior.delayMs));
    if (behavior.status) {
      res.writeHead(behavior.status, { "content-length": 0 });
      res.end();
      return;
    }
    const total = content.length;
    let start = 0;
    let end = total - 1;
    let status = 200;
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (match && !behavior.ignoreRange) {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
      if (start >= total) {
        res.writeHead(416, { "content-range": `bytes */${total}` });
        res.end();
        return;
      }
      status = 206;
    }
    let body = content.subarray(start, end + 1);
    if (behavior.corrupt) body = Buffer.from(body.map((byte) => byte ^ 0xff));
    const headers = { "content-type": "application/octet-stream", "content-length": body.length, "accept-ranges": "bytes" };
    if (status === 206) headers["content-range"] = `bytes ${start}-${end}/${total}`;
    res.writeHead(status, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    if (behavior.disconnectAfter !== undefined) {
      res.write(body.subarray(0, behavior.disconnectAfter), () => {
        setTimeout(() => res.socket?.destroy(), 20);
      });
      return;
    }
    if (behavior.stallAfter !== undefined) {
      res.write(body.subarray(0, behavior.stallAfter));
      return; // never ends; the client must time out or abort
    }
    res.end(body);
  }

  function signedUrl(endpoint, key, content) {
    const id = String(nextSignedId++);
    signed.set(id, { key, content });
    return `/${endpoint}cdn/${id}?expires=${now() + signedUrlTtlMs}`;
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
    const entry = { method: req.method, path, query: url.search, range: req.headers.range ?? null, kind: null };
    requests.push(entry);
    let match;

    if ((match = /^\/(hf|hf-mirror)\/api\/models\/([^/]+\/[^/]+)\/revision\/([^/]+)$/.exec(path))) {
      const [, endpoint, name] = match;
      entry.kind = `${endpoint}-revision`;
      const behavior = take(`${entry.kind}:${name}`);
      if (behavior.status) return sendJson(res, behavior.status, {});
      const repo = hfRepos[endpoint].get(name);
      if (!repo) return sendJson(res, 404, { error: "Repository not found" });
      if (repo.unauthorized) return sendJson(res, 401, { error: "Access restricted" });
      return sendJson(res, 200, {
        id: name,
        sha: repo.commit,
        private: repo.private === true,
        gated: repo.gated ?? false,
        cardData: repo.license ? { license: repo.license } : {},
      });
    }
    if ((match = /^\/(hf|hf-mirror)\/api\/models\/([^/]+\/[^/]+)\/tree\/([^/]+)$/.exec(path))) {
      const [, endpoint, name, revision] = match;
      entry.kind = `${endpoint}-tree`;
      const behavior = take(`${entry.kind}:${name}`);
      if (behavior.status) return sendJson(res, behavior.status, {});
      const repo = hfRepos[endpoint].get(name);
      if (!repo || revision !== repo.commit) return sendJson(res, 404, { error: "Revision not found" });
      if (repo.unauthorized) return sendJson(res, 401, { error: "Access restricted" });
      const all = repo.tree;
      const cursor = Number(url.searchParams.get("cursor") ?? 0);
      const pageSize = repo.treePageSize ?? all.length;
      const page = all.slice(cursor, cursor + pageSize);
      const headers = {};
      if (cursor + pageSize < all.length) {
        headers.link = `<${origin}/${endpoint}/api/models/${name}/tree/${repo.commit}?recursive=1&cursor=${cursor + pageSize}>; rel="next"`;
      }
      return sendJson(res, 200, page, headers);
    }
    if ((match = /^\/(hf|hf-mirror)\/([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(path))) {
      const [, endpoint, name, revision, filename] = match;
      entry.kind = `${endpoint}-resolve`;
      const repo = hfRepos[endpoint].get(name);
      const content = repo?.files.get(filename);
      if (!repo || !content || (revision !== repo.commit && revision !== "main")) {
        res.writeHead(404, { "content-length": 0 });
        return res.end();
      }
      const behavior = take(`${endpoint}resolve:${name}/${filename}`);
      if (behavior.status) {
        res.writeHead(behavior.status, { "content-length": 0 });
        return res.end();
      }
      res.writeHead(302, {
        location: signedUrl(endpoint, `${endpoint}:${name}/${filename}`, content),
        "x-linked-etag": `"${behavior.etag ?? sha256(content)}"`,
        "x-linked-size": String(behavior.size ?? content.length),
        "x-repo-commit": behavior.commit ?? repo.commit,
        "content-length": 0,
      });
      return res.end();
    }
    if ((match = /^\/(hf|hf-mirror)cdn\/(\d+)$/.exec(path))) {
      entry.kind = `${match[1]}-cdn`;
      const target = signed.get(match[2]);
      const expires = Number(url.searchParams.get("expires"));
      if (!target) {
        res.writeHead(404, { "content-length": 0 });
        return res.end();
      }
      if (!(expires > now())) {
        entry.expired = true;
        res.writeHead(403, { "content-length": 0 });
        return res.end();
      }
      entry.key = target.key;
      return serveBytes(req, res, target.content, take(target.key));
    }
    if ((match = /^\/ms\/api\/v1\/models\/([^/]+\/[^/]+)\/repo\/files$/.exec(path))) {
      entry.kind = "ms-files";
      const repo = msRepos.get(match[1]);
      if (!repo) return sendJson(res, 404, { Code: 10010205001, Message: "model not found", Success: false });
      if (repo.unauthorized) return sendJson(res, 401, { Code: 10010205002, Message: "unauthorized", Success: false });
      const files = [...repo.files.entries()].map(([filePath, content]) => ({
        Name: filePath.split("/").pop(),
        Path: filePath,
        Size: content.length,
        Sha256: sha256(content),
        Type: "blob",
        Revision: repo.revision,
      }));
      return sendJson(res, 200, { Code: 200, Data: { Files: files }, Message: "success", Success: true });
    }
    if ((match = /^\/ms\/models\/([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(path))) {
      entry.kind = "ms-resolve";
      const repo = msRepos.get(match[1]);
      const content = repo?.files.get(match[3]);
      if (!repo || !content || match[2] !== repo.revision) {
        res.writeHead(404, { "content-length": 0 });
        return res.end();
      }
      entry.key = `ms:${match[1]}/${match[3]}`;
      return serveBytes(req, res, content, take(entry.key));
    }
    if ((match = /^\/gh\/ggml-org\/llama\.cpp\/releases\/download\/([^/]+)\/([^/]+)$/.exec(path))) {
      entry.kind = "gh-release";
      const content = releaseAssets.get(`${match[1]}/${match[2]}`);
      if (!content) {
        res.writeHead(404, { "content-length": 0 });
        return res.end();
      }
      res.writeHead(302, { location: `/release-assets/${match[1]}/${match[2]}?expires=${now() + signedUrlTtlMs}`, "content-length": 0 });
      return res.end();
    }
    if ((match = /^\/release-assets\/([^/]+)\/([^/]+)$/.exec(path))) {
      entry.kind = "gh-asset";
      const content = releaseAssets.get(`${match[1]}/${match[2]}`);
      if (!content || !(Number(url.searchParams.get("expires")) > now())) {
        res.writeHead(content ? 403 : 404, { "content-length": 0 });
        return res.end();
      }
      entry.key = `gh:${match[2]}`;
      return serveBytes(req, res, content, take(entry.key));
    }
    if ((match = /^\/mirror\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(path))) {
      entry.kind = "mirror";
      entry.mirror = match[1];
      const content = mirrorAssets.get(`${match[1]}/${match[2]}/${match[3]}`);
      if (!content) {
        res.writeHead(404, { "content-length": 0 });
        return res.end();
      }
      entry.key = `mirror:${match[1]}/${match[3]}`;
      return serveBytes(req, res, content, take(entry.key));
    }
    res.writeHead(404, { "content-length": 0 });
    res.end();
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  return {
    origin,
    hfBase: `${origin}/hf`,
    hfMirrorBase: `${origin}/hf-mirror`,
    msBase: `${origin}/ms`,
    githubBase: `${origin}/gh/ggml-org/llama.cpp/releases/download`,
    mirrorBase: (name) => `${origin}/mirror/${name}`,
    requests,
    /** files: { [pathInRepo]: Buffer }; extraTree: raw tree entries appended to the API listing. */
    addHfRepo({ repo, commit, files = {}, gated = false, private: isPrivate = false, license = null, unauthorized = false, treePageSize, extraTree = [], endpoint = "hf" }) {
      const fileMap = new Map(Object.entries(files));
      const tree = [...fileMap.entries()].map(([filePath, content]) => ({
        type: "file",
        oid: sha256(Buffer.concat([Buffer.from("blob "), content])).slice(0, 40),
        size: content.length,
        path: filePath,
        lfs: { oid: sha256(content), size: content.length, pointerSize: 134 },
      }));
      tree.push(...extraTree);
      hfRepos[endpoint].set(repo, { commit, files: fileMap, gated, private: isPrivate, license, unauthorized, treePageSize, tree });
    },
    addMsRepo({ repo, revision = "master", files = {}, unauthorized = false }) {
      msRepos.set(repo, { revision, files: new Map(Object.entries(files)), unauthorized });
    },
    addReleaseAsset({ build, asset, content }) {
      releaseAssets.set(`${build}/${asset}`, content);
    },
    addMirrorAsset({ mirror, build, asset, content }) {
      mirrorAssets.set(`${mirror}/${build}/${asset}`, content);
    },
    script(key, ...behaviors) {
      scripts.set(key, [...(scripts.get(key) ?? []), ...behaviors]);
    },
    requestsOf(kind) {
      return requests.filter((request) => request.kind === kind);
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** fetchFollowing policy for tests: redirects may stay on the loopback fake only. */
export function loopbackRedirectPolicy(_fromUrl, toUrl) {
  try {
    return new URL(toUrl).hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

export { sha256 };
