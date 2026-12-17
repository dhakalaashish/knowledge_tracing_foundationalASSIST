// The labeling app's requests: the password, the labelers and their annotations. Used by both ways of running it:
//   src/worker.js   on Cloudflare (labels in a Durable Object)
//   server.js       with Node (labels in annotations/<name>_annotations.json)
// Each gives handle() an `app`: {password, secure, address, asset(path, headers), store}, where asset() returns a file of
// public/ as a Response, and store has list, load, create, save, remove, triesSince, addTry and clearTries.
//
// The whole app is behind one shared password (none, with Node on this PC only). Signing in sets a signed cookie for 30 days; changing the password signs
// everyone out. The page lists the labelers' names, but each labeler only reads and writes their own labels.
//
// API (JSON; all of it needs the sign-in cookie except the first):
//   POST /api/login {password}         -> sets the sign-in cookie
//   GET  /api/labelers                 -> [{name, file_name}]  (names only, sorted)
//   POST /api/session {name, create}   -> {name, file_name, exists, annotations}  (a new labeler gets an empty file;
//                                          create: true refuses a name that already has one, with 409)
//   PUT|POST /api/annotations/<file>   <- {file_name, created, last_card, problems}: the problems that changed; merged per
//                                          problem by updated_at. 410 if the file was deleted since the page opened it
//   GET  /api/annotations/<file>       -> the labeler's own file (the page's "Download my file")
//   DELETE /api/annotations/<file>     -> deletes a labeler and all their labels and times, for good

const SCHEMA = 3;   // 3: a practice can come more than once (steps, each with a note and a tag such as R1); the top practice
                    // is a step; wrong answers get an error type (practice / guess / misunderstood / can't tell) and, for a
                    // practice error, a status for each step in order. The page converts schema 2 labels when it opens them.
const MAX_BODY = 5 * 1024 * 1024;
const COOKIE = "practice_labeling", SESSION_DAYS = 30;
const MAX_TRIES = 10, TRY_WINDOW = 15 * 60 * 1000;   // wrong passwords from one address
const enc = new TextEncoder();

// a labeler's name as a file name: letters, digits, "-" and "_" (spaces become "_"), lower case, at most 40 characters
export function fileName(name) {
  return String(name || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9_\- ]+/g, "")
    .trim().replace(/\s+/g, "_").toLowerCase().slice(0, 40);
}

class Refused extends Error {   // a request answered with an error for the page to show
  constructor(status, message) { super(message); this.status = status; }
}
const HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff" };
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...HEADERS, "Content-Type": "application/json; charset=utf-8", ...headers } });

async function readJSON(request, max = MAX_BODY) {
  if (Number(request.headers.get("content-length") || 0) > max) throw new Refused(413, "Too large.");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > max) throw new Refused(413, "Too large.");
  try {
    const v = JSON.parse(new TextDecoder().decode(bytes));
    if (v && typeof v === "object") return v;
  } catch { /* below */ }
  throw new Refused(400, "Bad request.");
}

// ---------------------------------------------------------------- the password
let keyFor = { password: null, key: null };
async function signingKey(password) {
  if (keyFor.password !== password) {
    const raw = await crypto.subtle.digest("SHA-256", enc.encode("practice-labeling:" + password));
    keyFor = { password, key: await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]) };
  }
  return keyFor.key;
}
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const sign = async (key, text) => hex(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
async function same(key, a, b) {   // equal, in a time that does not depend on where they differ
  return crypto.subtle.verify("HMAC", key, await crypto.subtle.sign("HMAC", key, enc.encode(a)), enc.encode(b));
}

async function signedIn(request, key) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const m = new RegExp(`^\\s*${COOKIE}=(\\d{1,16})\\.([0-9a-f]{64})\\s*$`).exec(part);
    if (m && Number(m[1]) > Date.now() && await same(key, await sign(key, m[1]), m[2])) return true;
  }
  return false;
}

async function login(request, app, key) {
  const now = Date.now();
  if (await app.store.triesSince(app.address, now - TRY_WINDOW) >= MAX_TRIES) throw new Refused(429, "Too many wrong passwords. Try again in 15 minutes.");
  const { password } = await readJSON(request, 4096);
  if (typeof password !== "string" || !await same(key, app.password, password)) {
    await app.store.addTry(app.address, now, now - TRY_WINDOW);
    throw new Refused(401, "Wrong password.");
  }
  await app.store.clearTries(app.address);
  const until = String(now + SESSION_DAYS * 86400 * 1000);
  return json(200, { ok: true }, {
    "Set-Cookie": `${COOKIE}=${until}.${await sign(key, until)}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax${app.secure ? "; Secure" : ""}`,
  });
}

// ---------------------------------------------------------------- the labels
let sample = null;   // which problems file the labels are about
async function sampleInfo(app) {
  if (!sample) {
    const r = await app.asset("/data/problems.json");
    if (!r.ok) throw new Error("data/problems.json is missing");
    const bytes = await r.arrayBuffer();
    const { meta } = JSON.parse(new TextDecoder().decode(bytes));
    sample = { n: meta.n, seed: meta.seed, problems_file_sha1: hex(await crypto.subtle.digest("SHA-1", bytes)) };
  }
  return sample;
}

async function api(request, app, path) {
  const method = request.method, store = app.store;
  if (path === "/api/labelers" && method === "GET") {
    const list = await store.list();
    return json(200, list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })));
  }
  if (path === "/api/session" && method === "POST") {
    const { name, create } = await readJSON(request, 4096);
    const file = fileName(name);
    if (!file) throw new Refused(400, "Please type a name (letters or digits).");
    const saved = await store.load(file);
    if (create && saved) throw new Refused(409, `"${saved.labeler || file}" is already a labeler: pick that name from the list, or type a different name.`);
    // a labeler without a file gets their (empty) file right away, so their name is in the menu next time; its
    // "created" time identifies this file, so saves meant for a deleted one are refused (see PUT)
    const now = new Date().toISOString();
    const current = saved || await store.create(file, { labeler: String(name).trim().slice(0, 80), file_name: file, schema: SCHEMA,
                                                        created: now, updated: now, sample: await sampleInfo(app), problems: {} });
    return json(200, { name: current.labeler || file, file_name: file, exists: !!saved, annotations: current });
  }
  const m = /^\/api\/annotations\/([a-z0-9_\-]{1,40})$/.exec(path);
  if (m) {
    const file = m[1];
    if (method === "GET") {
      const saved = await store.load(file);
      if (!saved) throw new Refused(404, "No annotations saved yet.");
      return new Response(JSON.stringify(saved, null, 1), { headers: { ...HEADERS, "Content-Type": "application/json; charset=utf-8",
                                                                       "Content-Disposition": `attachment; filename="${file}_annotations.json"` } });
    }
    if (method === "PUT" || method === "POST") {
      const incoming = await readJSON(request);
      if (!incoming.problems || typeof incoming.problems !== "object" || incoming.file_name !== file)
        throw new Refused(400, "Not an annotations file for this labeler.");
      const problems = {};
      for (const [pid, e] of Object.entries(incoming.problems)) if (/^\d{1,12}$/.test(pid) && e && typeof e === "object" && !Array.isArray(e)) problems[pid] = e;
      const updated = new Date().toISOString();
      const head = { schema: SCHEMA, sample: await sampleInfo(app), updated };
      if (Number.isInteger(incoming.last_card)) head.last_card = incoming.last_card;
      // false: the file was deleted (or deleted and started again) since this page opened it; do not bring the labels back
      if (!await store.save(file, String(incoming.created), head, problems)) return json(410, { error: "This labeler's labels were deleted.", deleted: true });
      return json(200, { ok: true, saved_at: updated });
    }
    if (method === "DELETE") {
      if (!await store.remove(file)) throw new Refused(404, "No such labeler.");
      return json(200, { ok: true, deleted: file });
    }
  }
  throw new Refused(404, "Unknown request.");
}

// a file of public/, for this browser only
async function page(app, path, headers) {
  const r = await app.asset(path, headers);
  const h = new Headers(r.headers);
  for (const [k, v] of Object.entries({ ...HEADERS, "Cache-Control": "private, no-cache" })) h.set(k, v);
  return new Response(r.body, { status: r.status, headers: h });
}

export async function handle(request, app) {
  const path = new URL(request.url).pathname, isApi = path.startsWith("/api/");
  try {
    if (app.password === null) return isApi ? await api(request, app, path) : await page(app, path === "/" ? "/index.html" : path);   // only on this PC
    if ((app.password || "").length < 8) throw new Refused(503, "APP_PASSWORD is not set, or is shorter than 8 characters (see README.md).");
    const key = await signingKey(app.password);
    if (path === "/api/login" && request.method === "POST") return await login(request, app, key);
    if (!await signedIn(request, key)) {   // nothing but the password page: no page code, problems or labels
      if (isApi) throw new Refused(401, "Please sign in.");
      if (path !== "/") return new Response(null, { status: 302, headers: { ...HEADERS, Location: "/" } });
      const r = await page(app, "/login.html");
      r.headers.set("Cache-Control", "no-store");
      return r;
    }
    if (isApi) return await api(request, app, path);
    if (request.method !== "GET" && request.method !== "HEAD") throw new Refused(405, "Unknown request.");
    const since = request.headers.get("if-none-match");
    return await page(app, path === "/" ? "/index.html" : path, since ? { "If-None-Match": since } : {});
  } catch (e) {
    if (e instanceof Refused) return json(e.status, { error: e.message });
    console.error(e);
    return json(500, { error: "The server had a problem." });
  }
}
