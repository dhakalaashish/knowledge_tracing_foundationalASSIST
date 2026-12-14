// problems_rendered_context.jsonl: problems_rendered.jsonl with the earliest part of the same problem set (and its
// correct answer) put in front of every "fixable" incomplete problem: a later part of a set whose missing
// information is in an earlier part (Results/complete_only/all_incomplete_problems.csv, kind "fixable, ...").
// Every other line is copied byte for byte. The labeling and diagnosis scripts read it with
// PROBLEMS_JSONL=problems_rendered_context.jsonl (common.RENDERED_JSONL).
//
//   node tools/build_context_problems.js          (from Code/generate_practice_reasoning)
const fs = require("fs"), path = require("path");
const { readTable } = require("./csv.js");
const HERE = path.join(__dirname, "..");
const REPO = path.join(HERE, "..", "..");
const SRC = path.join(HERE, "problems_rendered.jsonl");
const OUT = path.join(HERE, "problems_rendered_context.jsonl");
const LIST = path.join(REPO, "Results", "complete_only", "all_incomplete_problems.csv");

// common.clean_answer / common.correct_answer, in JS
const MONTHS = Object.fromEntries("jan feb mar apr may jun jul aug sep oct nov dec".split(" ").map((m, i) => [m, i + 1]));
function cleanAnswer(text) {
    let t = (text || "").replace(/<[^>]+>/g, " ");
    t = t.replace(/&nbsp;/g, " ").replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
    t = t.replace(/\b(\d{1,2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/gi, (_, d, m) => `${MONTHS[m.toLowerCase()]}/${d}`);
    return t.replace(/\s+/g, " ").trim();
}
function correctAnswer(type, mc, fill) {
    if (type === "Order / Sort") return "";
    return type.startsWith("Multiple Choice") ? cleanAnswer(mc).replace(/ \|\| /g, "; ") : cleanAnswer(fill).replace(/ \|\| /g, " or ");
}

const P = readTable(path.join(REPO, "Data", "Problems.csv")), h = P.h;
const rows = P.rows.map((r, i) => ({
    row: i + 1, pid: r[h.problem_id].trim(), set: r[h["Problem Set Id"]].trim(), part: +r[h["Problem Part"]],
    type: r[h["Problem Type"]].trim(), answer: correctAnswer(r[h["Problem Type"]].trim(), r[h["Multiple Choice Answers"]], r[h["Fill-in Answers"]]),
}));
const bySet = {};
for (const r of rows) (bySet[r.set] = bySet[r.set] || []).push(r);

const fixable = new Map();   // Problems.csv row -> problem_id
for (const line of fs.readFileSync(LIST, "utf8").trim().split(/\r?\n/).slice(1)) {
    const m = line.match(/^(\d+),"([^"]+)",([^,]+),(\d+),(\d+),/);
    if (!m) throw new Error("cannot read " + line.slice(0, 80));
    if (m[2].startsWith("fixable")) fixable.set(+m[5], m[1]);
}

const lines = fs.readFileSync(SRC, "utf8").split("\n");
if (lines[lines.length - 1] === "") lines.pop();
const texts = new Map(lines.map(l => { const o = JSON.parse(l); return [o.row, o.text]; }));
if (lines.length !== rows.length) throw new Error(`${lines.length} rendered problems, ${rows.length} rows in Problems.csv`);

let changed = 0;
const byEarlier = {};
const out = lines.map(line => {
    const o = JSON.parse(line);
    if (!fixable.has(o.row)) return line;
    const me = rows[o.row - 1];
    if (me.pid !== o.problem_id || me.pid !== fixable.get(o.row)) throw new Error(`row ${o.row}: problem ids disagree`);
    const earlier = bySet[me.set].filter(r => r.part < me.part).sort((a, b) => a.part - b.part || a.row - b.row)[0];
    if (!earlier) throw new Error(`row ${o.row}: no earlier part of set ${me.set} in the data`);
    byEarlier[earlier.part] = (byEarlier[earlier.part] || 0) + 1;
    const text = `This item is part ${me.part} of a set of related items and uses information from an earlier part of the set, shown first for context.\n\n`
        + `Earlier part (part ${earlier.part}):\n${texts.get(earlier.row)}\n`
        + (earlier.answer ? `Its correct answer: ${earlier.answer}\n` : "")
        + `\nThe item (part ${me.part}):\n${o.text}`;
    changed++;
    return `{"row": ${o.row}, "problem_id": ${JSON.stringify(o.problem_id)}, "text": ${JSON.stringify(text)}}`;
});
fs.writeFileSync(OUT, out.join("\n") + "\n");

// checks
const back = fs.readFileSync(OUT, "utf8").split("\n").slice(0, -1);
let same = 0;
back.forEach((l, i) => { JSON.parse(l); if (l === lines[i]) same++; });
console.log(`${back.length} problems written to ${path.relative(HERE, OUT)}: ${changed} with an earlier part in front `
    + `(earliest part used: ${JSON.stringify(byEarlier)}), ${same} unchanged`);
if (changed !== fixable.size || same + changed !== lines.length) throw new Error("counts do not add up");
