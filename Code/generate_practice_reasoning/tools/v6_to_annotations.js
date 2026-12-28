// The v6 LLM labels (label_v6.py) of the labeling app's 100 problems as an annotation file of the app (schema 4), so the
// app can show them next to the hand labels, and the same labels as entries for compare_v6_hand.js.
//
// Usage (from the repo root):
//   node Code/generate_practice_reasoning/tools/v6_to_annotations.js [prefix]      (default qwen4_35b_v6)
// Reads Data/Problems.csv (<prefix>_steps, _top_tag) and Data/wrong_answer_diagnosis_<prefix>.csv; writes
// labeling_app/annotations/<prefix>_annotations.json. Wrong answers are matched to each card's list by their text (lower
// case, spaces collapsed); an answer of the card that the LLM did not diagnose stays unlabeled, and the count is printed.
// Opening the file in the app as that "labeler" shows the labels; edits made there are saved into this file.
"use strict";
const fs = require("fs");
const path = require("path");
const { readTable } = require("./csv.js");

const ROOT = path.resolve(__dirname, "..", "..", "..");
const SAMPLE = path.join(ROOT, "labeling_app", "public", "data", "problems.json");
const norm = s => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();

// problem_id -> {steps, top_tag, wrong: Map(normalized wrong answer -> diagnosis row)} for the cards' problems
function loadLLM(prefix, cards) {
  const P = readTable(path.join(ROOT, "Data", "Problems.csv"));
  for (const c of ["_steps", "_top_tag"]) if (!(prefix + c in P.h)) throw new Error(`Problems.csv has no column ${prefix}${c}`);
  const want = new Set(cards.map(c => String(c.id)));
  const out = new Map();
  P.rows.forEach((r, i) => {
    const pid = r[P.h.problem_id];
    if (!want.has(pid) || out.has(pid) || !r[P.h[prefix + "_steps"]]) return;
    out.set(pid, { row: i + 1, steps: JSON.parse(r[P.h[prefix + "_steps"]]), top_tag: r[P.h[prefix + "_top_tag"]], wrong: new Map() });
  });
  const dfile = path.join(ROOT, "Data", `wrong_answer_diagnosis_${prefix}.csv`);
  if (fs.existsSync(dfile)) {
    const D = readTable(dfile);
    for (const r of D.rows) {
      const e = out.get(r[D.h.problem_id]);
      if (!e || String(e.row) !== r[D.h.row]) continue;
      const statuses = (r[D.h.step_statuses] || "").split(" ").filter(Boolean).map(x => x.split(":"));
      const j = JSON.parse(r[D.h.diagnosis_json]);
      e.wrong.set(norm(r[D.h.wrong_answer]), { error_type: r[D.h.error_type], error_why: r[D.h.error_why], statuses,
                                                step_why: Object.fromEntries((j.error.steps || []).map(s => [s.tag, s.why])),
                                                summary: r[D.h.summary] });
    }
  }
  return out;
}

// one card's LLM labels as an app entry (schema 4)
function toEntry(card, llm, now) {
  const steps = llm.steps.map((s, i) => ({ id: "s" + (i + 1), practice: s.practice, note: s.note, tag: s.tag }));
  const top = steps.find(s => s.tag === llm.top_tag);
  const idOf = Object.fromEntries(steps.map(s => [s.tag, s.id]));
  const wrong = {};
  let labeled = 0;
  for (const w of card.wrong_answers) {
    const d = llm.wrong.get(norm(w.text));
    const a = { wrong_answer: w.text, letters: w.letters, students: w.students, students_without_help: w.students_without_help,
                error_type: "", practice_steps: [] };
    if (d) {
      labeled++;
      a.error_type = d.error_type;
      a.error_why = d.error_why;
      a.summary = d.summary;
      if (d.error_type === "practice")
        a.practice_steps = d.statuses.map(([tag, status]) => ({ step: idOf[tag], status, tag, practice: steps.find(s => s.tag === tag)?.practice, why: d.step_why[tag] || "" }));
    }
    wrong[w.rank] = a;
  }
  const done = !!top && card.wrong_answers.every(w => wrong[w.rank].error_type);
  return { entry: { card: card.card, steps, top_step: top ? top.id : "", practices_order: steps.map(s => s.practice),
                    sequence: steps.map(s => s.tag).join(" → "), top_practice: top ? top.practice : "", top_tag: top ? top.tag : "",
                    wrong_answers: wrong, incomplete: false, done, seconds: 0, sessions: [], first_opened: now,
                    completed_at: done ? now : null, updated_at: now, llm: true },
           labeled, total: card.wrong_answers.length };
}

function main() {
  const prefix = process.argv[2] || "qwen4_35b_v6";
  const data = JSON.parse(fs.readFileSync(SAMPLE, "utf8"));
  const cards = data.problems;
  const llm = loadLLM(prefix, cards);
  const now = new Date().toISOString();
  const problems = {};
  let labeled = 0, total = 0, missing = 0;
  for (const c of cards) {
    const l = llm.get(String(c.id));
    if (!l) { missing++; continue; }
    const t = toEntry(c, l, now);
    problems[c.id] = t.entry;
    labeled += t.labeled;
    total += t.total;
  }
  const file = prefix.toLowerCase().replace(/[^a-z0-9_\-]+/g, "_").slice(0, 40);
  const handFiles = fs.readdirSync(path.join(ROOT, "labeling_app", "annotations")).filter(f => f.endsWith("_annotations.json"));
  const sample = handFiles.length ? JSON.parse(fs.readFileSync(path.join(ROOT, "labeling_app", "annotations", handFiles[0]), "utf8")).sample : { n: cards.length };
  const out = { labeler: `${prefix} (LLM)`, file_name: file, schema: 4, created: now, updated: now, sample, last_card: 0, llm: true, problems };
  const target = path.join(ROOT, "labeling_app", "annotations", `${file}_annotations.json`);
  fs.writeFileSync(target, JSON.stringify(out, null, 1));
  console.log(`wrote ${target}: ${Object.keys(problems).length} of ${cards.length} problems labeled (${missing} without ${prefix} labels); ` +
              `${labeled} of the cards' ${total} wrong answers diagnosed (the rest are not in the run's wrong-answer list)`);
}

module.exports = { loadLLM, toEntry, norm, SAMPLE, ROOT };
if (require.main === module) main();
