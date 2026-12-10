// FoundationalASSIST practice labeling: a tiny web server (Node 18 or newer, no packages, no database).
//
// It serves the labeling page (public/) and the problems (data/problems.json), and keeps each labeler's work in
// annotations/<name>_annotations.json. The page lists the labelers' names (for the "Who is labeling?" menu), but each
// labeler only ever reads and writes their own file: no one sees anyone else's labels or progress.
//
//   node server.js                         http://localhost:8790
//   PORT=80 HOST=0.0.0.0 ANNOTATIONS_DIR=/var/labels node server.js
//
// API (JSON):
//   GET  /api/labelers                 -> [{name, file_name}]  (names only, sorted)
//   POST /api/session {name, create}   -> {name, file_name, exists, annotations}  (a new labeler gets an empty file;
//                                          create: true refuses a name that already has a file, with 409)
//   PUT|POST /api/annotations/<file>   <- the labeler's annotations; merged per problem by updated_at, written
//                                          atomically (temporary file, then rename). 410 if the file was deleted
//                                          since the page opened it (its "created" time no longer matches)
//   GET  /api/annotations/<file>       -> the labeler's own file (the page's "Download my file")
//   DELETE /api/annotations/<file>     -> deletes a labeler and all their labels and times, for good

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const DATA_FILE = path.join(ROOT, "data", "problems.json");
const ANNOTATIONS = path.resolve(process.env.ANNOTATIONS_DIR || path.join(ROOT, "annotations"));
const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_BODY = 20 * 1024 * 1024;
const SCHEMA = 2;   // 2: wrong answers get an error type (practice / guess / not applicable / can't tell) and, for a
                    // practice error, a status for each practice of the problem in order
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
                ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

fs.mkdirSync(ANNOTATIONS, { recursive: true });
const problemsBytes = fs.readFileSync(DATA_FILE);
const META = JSON.parse(problemsBytes).meta;
const SAMPLE = { n: META.n, seed: META.seed, problems_file_sha1: crypto.createHash("sha1").update(problemsBytes).digest("hex") };

// a labeler's name as a file name: letters, digits, "-" and "_" (spaces become "_"), lower case, at most 40 characters
function fileName(name) {
  return String(name || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9_\- ]+/g, "")
    .trim().replace(/\s+/g, "_").toLowerCase().slice(0, 40);
}
const annotationsPath = file => path.join(ANNOTATIONS, `${file}_annotations.json`);

function readAnnotations(file) {
  try { return JSON.parse(fs.readFileSync(annotationsPath(file), "utf8")); } catch { return null; }
}

// one write at a time per labeler
const queues = new Map();
function enqueue(file, job) {
  const next = (queues.get(file) || Promise.resolve()).then(job, job);
  queues.set(file, next.catch(() => {}));
  return next;
}

function merge(saved, incoming) {
  const now = new Date().toISOString();
  const out = saved || { labeler: incoming.labeler, file_name: incoming.file_name, created: incoming.created || now, problems: {} };
  out.schema = SCHEMA;
  out.sample = SAMPLE;
  out.updated = now;
  out.last_card = incoming.last_card ?? out.last_card;
  out.problems = out.problems || {};
  for (const [pid, entry] of Object.entries(incoming.problems || {})) {
    const old = out.problems[pid];
    if (!old || String(entry.updated_at || "") >= String(old.updated_at || "")) out.problems[pid] = entry;
  }
  return out;
}

function writeAtomic(file, obj) {
  const target = annotationsPath(file);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  fs.renameSync(tmp, target);
}

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => { size += c.length; if (size > MAX_BODY) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// the labelers' names only (never their labels or progress), for the "Who is labeling?" menu
function listLabelers() {
  const out = [];
  for (const f of fs.readdirSync(ANNOTATIONS)) {
    const m = /^([a-z0-9_\-]{1,40})_annotations\.json$/.exec(f);
    if (!m) continue;
    const saved = readAnnotations(m[1]);
    out.push({ name: String(saved?.labeler || m[1]), file_name: m[1] });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

async function api(req, res, url) {
  if (url.pathname === "/api/labelers" && req.method === "GET") return send(res, 200, listLabelers());
  if (url.pathname === "/api/session" && req.method === "POST") {
    const { name, create } = JSON.parse(await readBody(req) || "{}");
    const file = fileName(name);
    if (!file) return send(res, 400, { error: "Please type a name (letters or digits)." });
    const saved = readAnnotations(file);
    if (create && saved) return send(res, 409, { error: `"${saved.labeler || file}" is already a labeler: pick that name from the list, or type a different name.` });
    const fresh = { labeler: String(name).trim(), file_name: file, schema: SCHEMA, created: new Date().toISOString(), sample: SAMPLE, problems: {} };
    // a labeler without a file gets their (empty) file right away, so their name is in the menu next time; its
    // "created" time identifies this file, so saves meant for a deleted one are refused (see PUT)
    const current = saved || await enqueue(file, () => {
      const now = readAnnotations(file);
      if (now) return now;
      writeAtomic(file, { ...fresh, updated: fresh.created });
      return readAnnotations(file);
    });
    return send(res, 200, { name: current.labeler || fresh.labeler, file_name: file, exists: !!saved, sample: SAMPLE, annotations: current });
  }
  const m = /^\/api\/annotations\/([a-z0-9_\-]{1,40})$/.exec(url.pathname);
  if (m) {
    const file = m[1];
    if (req.method === "GET") {
      const saved = readAnnotations(file);
      if (!saved) return send(res, 404, { error: "No annotations saved yet." });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
                           "Content-Disposition": `attachment; filename="${file}_annotations.json"` });
      return res.end(JSON.stringify(saved, null, 1));
    }
    if (req.method === "PUT" || req.method === "POST") {
      const incoming = JSON.parse(await readBody(req));
      if (!incoming || typeof incoming !== "object" || typeof incoming.problems !== "object" || incoming.file_name !== file)
        return send(res, 400, { error: "Not an annotations file for this labeler." });
      const result = await enqueue(file, () => {
        const saved = readAnnotations(file);
        // the file was deleted (or deleted and started again) since this page opened it: do not bring the labels back
        if (!saved || saved.created !== incoming.created) return null;
        const merged = merge(saved, incoming);
        writeAtomic(file, merged);
        return merged;
      });
      if (!result) return send(res, 410, { error: "This labeler's labels were deleted.", deleted: true });
      return send(res, 200, { ok: true, saved_at: result.updated, done: Object.values(result.problems).filter(e => e.done).length });
    }
    if (req.method === "DELETE") {
      // erased for good: the labeler's file (labels, times, sessions) and any half-written temporary copies of it.
      // Saves from pages still open for this labeler are refused afterwards (PUT: 410), so nothing comes back.
      const removed = await enqueue(file, () => {
        const target = annotationsPath(file);
        const had = fs.existsSync(target);
        if (had) fs.unlinkSync(target);
        for (const f of fs.readdirSync(ANNOTATIONS))
          if (f.startsWith(`${file}_annotations.json.`) && f.endsWith(".tmp")) fs.unlinkSync(path.join(ANNOTATIONS, f));
        return had;
      });
      if (!removed) return send(res, 404, { error: "No such labeler." });
      return send(res, 200, { ok: true, deleted: file });
    }
  }
  return send(res, 404, { error: "Unknown request." });
}

function serveFile(res, file) {
  fs.readFile(file, (err, bytes) => {
    if (err) return send(res, 404, "Not found", "text/plain; charset=utf-8");
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(bytes);
  });
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (url.pathname === "/data/problems.json") return serveFile(res, DATA_FILE);
    const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const file = path.resolve(PUBLIC, rel);
    if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, "Not found", "text/plain; charset=utf-8");
    return serveFile(res, file);
  } catch (e) {
    return send(res, 400, { error: e.message || "Bad request" });
  }
}).listen(PORT, HOST, () => {
  console.log(`Practice labeling: http://localhost:${PORT}  (${META.n} problems; annotations in ${ANNOTATIONS})`);
});
