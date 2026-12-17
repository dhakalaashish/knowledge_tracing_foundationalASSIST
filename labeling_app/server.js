// The labeling app with Node (20 or newer, no packages): for this PC, or any server that keeps its files. On Cloudflare,
// src/worker.js runs instead; both answer requests with src/core.js.
//
// Each labeler's work is annotations/<name>_annotations.json. It answers only this PC, with no password. To let other
// computers in, set HOST=0.0.0.0: the app is then behind APP_PASSWORD (in .env or an environment variable).
//
//   node server.js                         http://localhost:8790
//   PORT=80 HOST=0.0.0.0 ANNOTATIONS_DIR=/var/labels node server.js

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handle } from "./src/core.js";
import { loadEnv } from "./src/env.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(ROOT, ".env"));
const HOST = process.env.HOST || "127.0.0.1";
const ONLY_HERE = ["127.0.0.1", "localhost", "::1"].includes(HOST);
const PASSWORD = ONLY_HERE ? null : process.env.APP_PASSWORD || "";
if (!ONLY_HERE && PASSWORD.length < 8) {
  console.error("Letting other computers in needs a password: set APP_PASSWORD (at least 8 characters) in labeling_app/.env or as an environment variable.");
  process.exit(1);
}
const PUBLIC = path.join(ROOT, "public");
const ANNOTATIONS = path.resolve(process.env.ANNOTATIONS_DIR || path.join(ROOT, "annotations"));
const PORT = Number(process.env.PORT || 8790);
const MAX_BODY = 5 * 1024 * 1024;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
                ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
fs.mkdirSync(ANNOTATIONS, { recursive: true });

// ---------------------------------------------------------------- the labels, as files
const fileOf = file => path.join(ANNOTATIONS, `${file}_annotations.json`);
function read(file) {
  let text;
  try { text = fs.readFileSync(fileOf(file), "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  return JSON.parse(text);
}
function write(file, obj) {   // atomically: a temporary file, then rename. Nothing here waits, so no two writes mix
  const tmp = `${fileOf(file)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  fs.renameSync(tmp, fileOf(file));
}
const tries = new Map();
const store = {
  list() {
    return fs.readdirSync(ANNOTATIONS).map(f => /^([a-z0-9_\-]{1,40})_annotations\.json$/.exec(f)).filter(Boolean)
      .map(m => ({ name: String(read(m[1])?.labeler || m[1]), file_name: m[1] }));
  },
  load: read,
  create(file, fresh) { if (!read(file)) write(file, fresh); return read(file); },
  save(file, created, changes, problems) {
    const saved = read(file);
    if (!saved || saved.created !== created) return false;
    const merged = { ...saved, ...changes, problems: { ...saved.problems } };
    for (const [pid, e] of Object.entries(problems)) {
      const was = merged.problems[pid];
      if (!was || String(e.updated_at || "") >= String(was.updated_at || "")) merged.problems[pid] = e;
    }
    write(file, merged);
    return true;
  },
  remove(file) {
    const had = fs.existsSync(fileOf(file));
    if (had) fs.unlinkSync(fileOf(file));
    for (const f of fs.readdirSync(ANNOTATIONS))
      if (f.startsWith(`${file}_annotations.json.`) && f.endsWith(".tmp")) fs.unlinkSync(path.join(ANNOTATIONS, f));
    return had;
  },
  triesSince: (address, since) => (tries.get(address) || []).filter(t => t > since).length,
  addTry(address, now, since) {
    for (const [a, times] of tries) if (times[times.length - 1] <= since) tries.delete(a);
    tries.set(address, [...(tries.get(address) || []).filter(t => t > since), now]);
  },
  clearTries: address => tries.delete(address),
};

// ---------------------------------------------------------------- requests
function asset(urlPath) {
  const notFound = () => new Response("Not found", { status: 404 });
  let rel;
  try { rel = decodeURIComponent(urlPath).replace(/^\/+/, ""); } catch { return notFound(); }
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) return notFound();
  try { return new Response(fs.readFileSync(file), { headers: { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" } }); }
  catch { return notFound(); }
}
// the visitor's address: behind a proxy, the last one the proxy added (earlier ones can be made up)
const address = req => String(req.headers["x-forwarded-for"] || "").split(",").pop().trim() || req.socket.remoteAddress || "";

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => { size += c.length; if (size > MAX_BODY) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

http.createServer(async (req, res) => {
  try {
    // without a password, only this app's own pages may call it, not other websites open in the browser
    if (ONLY_HERE) {
      const here = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
      const from = req.headers.origin;
      if (!here.test(req.headers.host || "") || (from && from !== `http://${req.headers.host}`)) { res.writeHead(403); return res.end("Not allowed."); }
    }
    const secure = req.headers["x-forwarded-proto"] === "https";
    const hasBody = !["GET", "HEAD"].includes(req.method);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const request = new Request(new URL(req.url.replace(/^\/+/, "/"), "http://localhost"), { method: req.method, headers, body: hasBody ? await readBody(req) : undefined });
    const r = await handle(request, { password: PASSWORD, secure, address: address(req), asset, store });
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(req.method === "HEAD" ? undefined : Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    console.error(e.message);
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
}).listen(PORT, HOST, () => console.log(`Practice labeling: http://localhost:${PORT}  (annotations in ${ANNOTATIONS})`));
