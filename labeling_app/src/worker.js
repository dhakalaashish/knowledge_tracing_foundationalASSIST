// The labeling app on Cloudflare: a Worker that answers every request (src/core.js), with the labels in one Durable
// Object. Deploy with: npm run deploy (see README.md).
import { DurableObject } from "cloudflare:workers";
import { handle } from "./core.js";

// What it keeps:
//   labeler:<file>         the labeler's file without its problems: {labeler, file_name, schema, created, updated, ...}
//   problem:<file>:<id>    one problem's labels, so a save writes only what changed
//   tries:<address>        times of recent wrong passwords
const BATCH = 100;   // keys per storage call (Cloudflare allows 128)
const batches = list => Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) => list.slice(i * BATCH, (i + 1) * BATCH));
const headKey = file => `labeler:${file}`, problemKey = (file, pid) => `problem:${file}:${pid}`;

export class LabelStore extends DurableObject {
  async list() {
    return [...(await this.ctx.storage.list({ prefix: "labeler:" })).values()].map(h => ({ name: String(h.labeler || h.file_name), file_name: h.file_name }));
  }
  async load(file) {
    const head = await this.ctx.storage.get(headKey(file));
    if (!head) return null;
    const prefix = problemKey(file, ""), problems = {};
    for (const [k, e] of await this.ctx.storage.list({ prefix })) problems[k.slice(prefix.length)] = e;
    return { ...head, problems };
  }
  async create(file, fresh) {
    const { problems, ...head } = fresh;
    if (!await this.ctx.storage.get(headKey(file))) await this.ctx.storage.put(headKey(file), head);
    return this.load(file);
  }
  async save(file, created, changes, problems) {
    const write = {}, pids = Object.keys(problems);
    for (const b of batches(pids)) {
      const old = await this.ctx.storage.get(b.map(pid => problemKey(file, pid)));
      for (const pid of b) {
        const was = old.get(problemKey(file, pid));
        if (!was || String(problems[pid].updated_at || "") >= String(was.updated_at || "")) write[problemKey(file, pid)] = problems[pid];
      }
    }
    const head = await this.ctx.storage.get(headKey(file));
    if (!head || head.created !== created) return false;
    const entries = [[headKey(file), { ...head, ...changes }], ...Object.entries(write)];
    await Promise.all(batches(entries).map(b => this.ctx.storage.put(Object.fromEntries(b))));   // one transaction
    return true;
  }
  async remove(file) {
    const head = await this.ctx.storage.get(headKey(file));
    if (!head) return false;
    const keys = [headKey(file), ...(await this.ctx.storage.list({ prefix: problemKey(file, "") })).keys()];
    await Promise.all(batches(keys).map(b => this.ctx.storage.delete(b)));
    return true;
  }
  async triesSince(address, since) { return (await this.ctx.storage.get(`tries:${address}`) || []).filter(t => t > since).length; }
  async addTry(address, now, since) {
    for (const [k, times] of await this.ctx.storage.list({ prefix: "tries:", limit: 1000 })) if (times[times.length - 1] <= since) await this.ctx.storage.delete(k);
    await this.ctx.storage.put(`tries:${address}`, [...(await this.ctx.storage.get(`tries:${address}`) || []).filter(t => t > since), now]);
  }
  async clearTries(address) { await this.ctx.storage.delete(`tries:${address}`); }
}

export default {
  fetch(request, env) {
    return handle(request, {
      password: env.APP_PASSWORD,
      secure: new URL(request.url).protocol === "https:",
      address: request.headers.get("CF-Connecting-IP") || "unknown",
      asset: (path, headers = {}) => env.ASSETS.fetch(new Request(new URL(path, request.url), { headers })),
      store: env.LABELS.getByName("labels"),
    });
  },
};
