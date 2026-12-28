// The problem-solving processes (v6 prompt 1) of the labeling app's 100 problems, in card order, for reading next to
// the hand labels. Reads the Problems.csv column <prefix>_psp (label_v6.py; step P of run_qwen4_v6_a100.sh writes it).
//   node Code/generate_practice_reasoning/tools/v6_psp_review.js [prefix]     (default qwen4_35b_v6_psp)
// Writes Results/labeling_sample/psp_<prefix>.md.
"use strict";
const fs = require("fs");
const path = require("path");
const { readTable } = require("./csv.js");

const HERE = path.resolve(__dirname, "..");
const ROOT = path.resolve(HERE, "..", "..");
const PREFIX = process.argv[2] || "qwen4_35b_v6_psp";
const COL = `${PREFIX}_psp`;

const P = readTable(process.env.PROBLEMS_CSV || path.join(ROOT, "Data", "Problems.csv"));
if (!(COL in P.h)) throw new Error(`Data/Problems.csv has no column ${COL}: run step P on the A100, push, and git pull first`);
const cards = JSON.parse(fs.readFileSync(path.join(ROOT, "labeling_app", "public", "data", "problems.json"), "utf8")).problems;
const rowsOf = {};
P.rows.forEach((r, i) => (rowsOf[r[P.h.problem_id].trim()] = rowsOf[r[P.h.problem_id].trim()] || []).push(i + 1));
const text = {};
for (const l of fs.readFileSync(path.join(HERE, process.env.PROBLEMS_JSONL || "problems_rendered_context.jsonl"), "utf8").split("\n"))
  if (l.trim()) { const o = JSON.parse(l); text[o.row] = o.text; }

const out = [`# Problem-solving processes (${PREFIX}): the labeling app's ${cards.length} problems`, "",
  `From the Data/Problems.csv column \`${COL}\` (v6 prompt 1), in card order.`, ""];
let have = 0, steps = 0;
for (const c of cards) {
  let cand = rowsOf[String(c.id)] || [];
  if (cand.length > 1) cand = cand.filter(r => String(P.rows[r - 1][P.h["Problem Part"]]).trim() === String(c.part ?? "").trim());
  const row = cand.length === 1 ? cand[0] : null;
  out.push(`## Card ${c.card}: problem ${c.id}${row ? ` (row ${row})` : ""}, ${c.primary_skill || "no skill"}`, "");
  if (!row) { out.push(`_No unique Problems.csv row for this card._`, ""); continue; }
  out.push("~~~~", text[row] || "(no rendered text)", "~~~~", "");
  out.push(`Correct answer: ${String(c.correct || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}`, "");
  const raw = P.rows[row - 1][P.h[COL]];
  if (!raw) { out.push("_No process: prompt 1 failed or did not run for this row._", ""); continue; }
  const psp = JSON.parse(raw);
  have++; steps += psp.steps.length;
  for (const s of psp.steps) out.push(`${s.step}. ${s.text}`);
  out.push("");
}
out.splice(3, 0, `${have} of ${cards.length} cards have a process, ${have ? (steps / have).toFixed(1) : 0} steps on average.`, "");
const target = path.join(ROOT, "Results", "labeling_sample", `psp_${PREFIX}.md`);
fs.writeFileSync(target, out.join("\n"));
console.log(`wrote ${target}: ${have} of ${cards.length} cards have a process`);
