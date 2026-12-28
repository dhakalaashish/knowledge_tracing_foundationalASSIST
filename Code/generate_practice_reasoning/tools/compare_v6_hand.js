// How well the v6 LLM labels (label_v6.py) agree with the hand labels of the labeling app's 100 problems, and how well
// the hand labelers agree with each other (as a reference).
//
// Usage (from the repo root):
//   node Code/generate_practice_reasoning/tools/compare_v6_hand.js [prefix]      (default qwen4_35b_v6)
// Hand labels: every labeling_app/annotations/*_annotations.json that is not an LLM file. Each pair is compared on the
// problems both have labeled (at least one practice step and a top step):
//   same practices        the same set of practices
//   Jaccard               of the two sets of practices
//   same counts           each practice used the same number of times (R x2, P x1, ...)
//   same order            the same practices in the same order (so the same tags)
//   same top practice     and same top tag (e.g. both M1)
//   kind of error         on wrong answers both labeled (matched by text): same kind of error
//   first struggles practice  on wrong answers both call a practice error: the first step marked "student struggles
//                         with" has the same practice
"use strict";
const fs = require("fs");
const path = require("path");
const { loadLLM, toEntry, norm, SAMPLE, ROOT } = require("./v6_to_annotations.js");

const ANN = path.join(ROOT, "labeling_app", "annotations");
// the worked example in every v6 prompt (prompts.V6_EXAMPLE_PROBLEM_ID): its LLM labels would follow the example, so it is
// left out if it is ever labeled (it was card 6 of the sample until the user replaced it with 354627)
const EXAMPLE_IDS = new Set(["7859"]);
// step statuses of schema 3 files, as the app converts them and of early schema 4 (can_do); did not reach has no equivalent and counts as unmarked
const OLD_STATUS = { correct: "knows_how", can_do: "knows_how", incorrect: "struggles", not_reached: "" };

// an entry in schema 3 form: {steps: [{practice, tag, id}], top, wrong: Map(text -> {error_type, steps: [{practice, status}]})}
function normalize(e) {
  let steps = Array.isArray(e.steps) ? e.steps : (e.practices_order || []).map((practice, i) => ({ id: "s" + (i + 1), practice }));
  const n = {};
  steps = steps.map(s => { const a = s.tag ? s.tag.replace(/\d+$/, "") : s.practice.slice(0, 1); n[a] = (n[a] || 0) + 1; return { ...s, tag: s.tag || a + n[a] }; });
  const top = steps.find(s => s.id === e.top_step) || (!Array.isArray(e.steps) && steps.find(s => s.practice === e.top_practice)) || null;
  const wrong = new Map();
  for (const a of Object.values(e.wrong_answers || {})) {
    if (!a.error_type || a.error_type === "not_applicable") continue;
    const ps = (a.practice_steps || []).map(x => ({ practice: x.practice || steps.find(s => s.id === x.step)?.practice, status: OLD_STATUS[x.status] ?? x.status }));
    wrong.set(norm(a.wrong_answer), { error_type: a.error_type, steps: ps });
  }
  return { steps, top, wrong, labeled: steps.length > 0 && !!top };
}

function compare(A, B) {
  const ids = [...A.keys()].filter(id => !EXAMPLE_IDS.has(id) && B.has(id) && A.get(id).labeled && B.get(id).labeled);
  const r = { problems: ids.length, set: 0, jac: 0, counts: 0, order: 0, top: 0, topTag: 0, wa: 0, waSame: 0, pe: 0, peSame: 0 };
  const count = s => JSON.stringify(Object.entries(s.reduce((m, x) => ({ ...m, [x.practice]: (m[x.practice] || 0) + 1 }), {})).sort());
  for (const id of ids) {
    const a = A.get(id), b = B.get(id);
    const sa = new Set(a.steps.map(s => s.practice)), sb = new Set(b.steps.map(s => s.practice));
    const inter = [...sa].filter(x => sb.has(x)).length;
    r.set += inter === sa.size && inter === sb.size;
    r.jac += inter / new Set([...sa, ...sb]).size;
    r.counts += count(a.steps) === count(b.steps);
    r.order += a.steps.map(s => s.practice).join("|") === b.steps.map(s => s.practice).join("|");
    r.top += a.top.practice === b.top.practice;
    r.topTag += a.top.tag === b.top.tag;
    for (const [text, wa] of a.wrong) {
      const wb = b.wrong.get(text);
      if (!wb) continue;
      r.wa++;
      r.waSame += wa.error_type === wb.error_type;
      if (wa.error_type === "practice" && wb.error_type === "practice") {
        const fa = wa.steps.find(s => s.status === "struggles"), fb = wb.steps.find(s => s.status === "struggles");
        if (fa && fb) { r.pe++; r.peSame += fa.practice === fb.practice; }
      }
    }
  }
  return r;
}

function main() {
  const prefix = process.argv[2] || "qwen4_35b_v6";
  const cards = JSON.parse(fs.readFileSync(SAMPLE, "utf8")).problems;
  const now = new Date().toISOString();
  const llmRaw = loadLLM(prefix, cards);
  const llm = new Map();
  for (const c of cards) if (llmRaw.has(String(c.id))) llm.set(String(c.id), normalize(toEntry(c, llmRaw.get(String(c.id)), now).entry));
  const hand = [];
  for (const f of fs.readdirSync(ANN).filter(f => f.endsWith("_annotations.json"))) {
    const j = JSON.parse(fs.readFileSync(path.join(ANN, f), "utf8"));
    if (j.llm || /\(LLM\)$/.test(j.labeler || "")) continue;
    hand.push({ name: j.labeler || f, labels: new Map(Object.entries(j.problems || {}).map(([id, e]) => [id, normalize(e)])) });
  }
  console.log(`${prefix}: ${llm.size} of ${cards.length} problems have LLM labels; hand-label files: ${hand.map(h => `${h.name} (${[...h.labels.values()].filter(x => x.labeled).length} labeled)`).join(", ") || "none"}`);
  const pct = (x, n) => n ? `${(100 * x / n).toFixed(0)}%` : "-";
  const pairs = [...hand.map(h => [`${prefix} vs ${h.name}`, llm, h.labels])];
  for (let i = 0; i < hand.length; i++) for (let j = i + 1; j < hand.length; j++) pairs.push([`${hand[i].name} vs ${hand[j].name}`, hand[i].labels, hand[j].labels]);
  if (!pairs.length) { console.log("No hand labels to compare with yet."); return; }
  console.log("\n| Pair | Problems | Same practices | Jaccard | Same counts | Same order | Same top practice | Same top tag | Wrong answers | Same kind of error | Practice errors | Same first struggles practice |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [name, A, B] of pairs) {
    const r = compare(A, B), n = r.problems;
    console.log(`| ${name} | ${n} | ${pct(r.set, n)} | ${n ? (r.jac / n).toFixed(2) : "-"} | ${pct(r.counts, n)} | ${pct(r.order, n)} | ${pct(r.top, n)} | ${pct(r.topTag, n)} | ${r.wa} | ${pct(r.waSame, r.wa)} | ${r.pe} | ${pct(r.peSame, r.pe)} |`);
  }
}

main();
