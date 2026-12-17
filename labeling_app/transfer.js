// Copies labels between the hosted app and this PC. The password is APP_PASSWORD in .env.
//   node transfer.js backup https://practice-labeling.<you>.workers.dev
//       every labeler's <name>_annotations.json, into backups/<date and time>/
//   node transfer.js upload https://practice-labeling.<you>.workers.dev aashish
//       annotations/aashish_annotations.json from this PC, into the hosted app (merged; the newest labels of a problem win)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "./src/env.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(ROOT, ".env"));
const [action, site, name] = process.argv.slice(2);
const fail = text => { console.error(text); process.exit(1); };
if (!["backup", "upload"].includes(action) || !site || (action === "upload" && !/^[a-z0-9_\-]{1,40}$/.test(name || "")))
  fail("Usage:\n  node transfer.js backup <the app's address>\n  node transfer.js upload <the app's address> <labeler's file name, e.g. aashish>");
const base = new URL(site);
if (base.protocol !== "https:" && base.hostname !== "localhost") fail("The address must start with https:// (the password is sent to it).");

let cookie = "";
async function call(method, url, body) {
  const r = await fetch(new URL(url, base), { method, headers: { cookie, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) fail(`${method} ${url}: ${(await r.json().catch(() => ({}))).error || r.status}`);
  return r;
}
cookie = (await call("POST", "/api/login", { password: process.env.APP_PASSWORD || "" })).headers.getSetCookie()[0].split(";")[0];

if (action === "backup") {
  const dir = path.join(ROOT, "backups", new Date().toISOString().slice(0, 19).replace(/:/g, "-"));
  const list = await (await call("GET", "/api/labelers")).json();
  fs.mkdirSync(dir, { recursive: true });
  for (const { file_name } of list) {
    const text = await (await call("GET", `/api/annotations/${file_name}`)).text();
    fs.writeFileSync(path.join(dir, `${file_name}_annotations.json`), text);
    const done = Object.values(JSON.parse(text).problems).filter(e => e.done).length;
    console.log(`${file_name}_annotations.json: ${done} problems done`);
  }
  console.log(`${list.length} labeler(s) saved in ${dir}`);
} else {
  const mine = JSON.parse(fs.readFileSync(path.join(ROOT, "annotations", `${name}_annotations.json`), "utf8"));
  const there = await (await call("POST", "/api/session", { name: mine.labeler || name })).json();
  if (there.file_name !== name) fail(`The labeler "${mine.labeler}" would become ${there.file_name}, not ${name}.`);
  await call("PUT", `/api/annotations/${name}`, { file_name: name, created: there.annotations.created, last_card: mine.last_card, problems: mine.problems });
  console.log(`Uploaded ${Object.keys(mine.problems).length} problem(s) of ${mine.labeler}.`);
}
