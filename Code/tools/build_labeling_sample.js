// The problems to label by hand: a seeded sample (default 100) of the distinct FoundationalASSIST problems whose problem types
// AND primary skills follow the dataset's distribution, written as the labeling app's data file.
//
//   node Code/tools/build_labeling_sample.js [--n 100] [--seed 2026] [--min-students 3]
//
// How the sample is drawn:
//   - targets per problem type and per primary skill (the first Skills.csv code of a problem): proportional, rounded by
//     largest remainder so each set of targets adds up to n;
//   - a type x skill table of counts that meets BOTH sets of targets: each cell starts at floor(N_cell * n / N), then
//     one is added at a time to the cell with the largest remainder whose type and skill are both under target;
//   - in each cell, a seeded random pick; the cards are shown in one seeded random order (the same for every labeler).
// Each problem carries every wrong answer given by at least --min-students different students (default 3, i.e. more than
// 2), counted over ALL students in Data/Interactions.csv, whether or not they used a hint or saw the answer. Equal
// numbers (0.5, .5, 1/2) count as one answer, as do multiple-choice answers with the same choices; an answer equal to
// the correct one, or marked right for other students, is left out. Each shows how many students gave it, and how many of those had no help. No model
// diagnoses or labels. A problem that is a later part of a longer question also carries the earlier
// parts the dataset has (Problem Set Id, Problem Part), and the numbers of those it does not.
//
// Writes labeling_app/public/data/problems.json, Results/labeling_sample/sample_report.md and sample_ids.csv.

const fs = require("fs");
const path = require("path");

const REPO = path.resolve(__dirname, "..", "..");
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const SEED = Number(opt("--seed", 2026));
const APP_DATA = path.join(REPO, "labeling_app", "public", "data", "problems.json");
const REPORT_DIR = path.join(REPO, "Results", "labeling_sample");
const INTERACTIONS_CSV = path.join(REPO, "Data", "Interactions.csv");
const MIN_STUDENTS = Number(opt("--min-students", 3));
const MC = ["Multiple Choice (select 1)", "Multiple Choice (select all)"];

// ------------------------------------------------------------------ CSV (quoted fields, commas and newlines inside)
function* csvRows(text) {
  let i = 0, field = "", row = [], q = false;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i += 2; continue; } q = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"') { q = true; i++; continue; }
    if (c === ",") { row.push(field); field = ""; i++; continue; }
    if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(field); field = ""; yield row; row = []; i++; continue; }
    field += c; i++;
  }
  if (field !== "" || row.length) { row.push(field); yield row; }
}
function table(file) {
  const it = csvRows(fs.readFileSync(file, "utf8"));
  const header = it.next().value;
  const out = [];
  for (const r of it) { if (r.length < 2) continue; const o = {}; header.forEach((k, i) => { o[k] = r[i] ?? ""; }); out.push(o); }
  return out;
}

// ------------------------------------------------------------------ seeded randomness
function rng(seed) {   // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function shuffle(arr, rand) { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

// proportional integer targets that add up to n (largest remainder; ties by key for determinism)
function largestRemainder(counts, n) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const out = {}, rem = [];
  let used = 0;
  for (const [k, c] of Object.entries(counts)) { const e = c * n / total; out[k] = Math.floor(e); used += out[k]; rem.push([e - out[k], k]); }
  rem.sort((x, y) => y[0] - x[0] || (x[1] < y[1] ? -1 : 1));
  for (let i = 0; i < n - used; i++) out[rem[i][1]]++;
  return out;
}

// ------------------------------------------------------------------ answers (as kt_practice_benchmark.norm_answer)
function normAnswer(a) {
  a = String(a ?? "").replace(/<[^>]+>/g, " ");
  for (const [o, nw] of [["&nbsp;", " "], ["&gt;", ">"], ["&lt;", "<"], ["&amp;", "&"], ["&#39;", "'"], ["&quot;", '"']]) a = a.split(o).join(nw);
  return a.replace(/\s+/g, " ").trim().toLowerCase();
}
// a fraction that a spreadsheet turned into a date: "25-Jan" was 1/25, "2-May" was 5/2 (as practice_analysis/wrong_answers.js)
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const fixDate = a => String(a ?? "").replace(/\b(\d{1,2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/gi, (m, d, mo) => `${MONTHS.indexOf(mo.toLowerCase()) + 1}/${d}`);
// an option's text, or its images when it has no text
const optionKey = o => normAnswer(o) || [...String(o).matchAll(/src="([^"]+)"/g)].map(m => m[1]).join(" ");
// a number, a fraction or a mixed number as its value, else the text without spaces (as practice_analysis/wrong_answers.js)
function answerKey(a) {
  const t = a.replace(/,/g, "").replace(/\s+/g, " ").trim();
  let m, v = null;
  if ((m = t.match(/^(-?)(\d+) (\d+)\/(\d+)$/))) v = (m[1] ? -1 : 1) * (+m[2] + +m[3] / +m[4]);
  else if ((m = t.match(/^(-?\d*\.?\d+)\/(-?\d*\.?\d+)$/))) v = +m[2] ? +m[1] / +m[2] : null;
  else if (/^-?\d*\.?\d+$/.test(t)) v = +t;
  return v === null ? "t:" + a.replace(/\s+/g, "") : "n:" + Math.round(v * 1e9) / 1e9;
}
// MC answer text -> option indexes, or null when any part is not clearly one of the options (then the student's own
// text is shown). A part is an option's text, or the option's letter and text ("d. c = 7/3f"), or a long text that
// contains options in full or is contained in exactly one.
function toLetters(text, options) {
  if (!options.length) return null;
  const norm = options.map(normAnswer);
  const LONG = 6;
  const find = np => {
    const exact = norm.findIndex(t => t && t === np);
    if (exact >= 0) return [exact];
    if (np.length < LONG) return null;
    const inside = norm.map((t, i) => t.length >= 2 * LONG && np.includes(t) ? i : -1).filter(i => i >= 0);
    if (inside.length) return inside;
    const around = norm.map((t, i) => t.includes(np) ? i : -1).filter(i => i >= 0);
    return around.length === 1 ? around : null;
  };
  // "b , c , f" and "2 , 3": option letters and option numbers (unless the options themselves are such texts)
  const parts = String(text).split(",").map(p => p.trim());
  if (!parts.some(p => norm.includes(p))) {
    const at = parts.map(p => /^[a-j]$/.test(p) ? p.charCodeAt(0) - 97 : -1), no = parts.map(p => /^\d$/.test(p) ? Number(p) - 1 : -1);
    for (const ix of [at, no]) if (ix.every(i => i >= 0 && i < options.length)) return [...new Set(ix)].sort((a, b) => a - b);
  }
  const letters = [];
  for (const part of String(text).split(" , ").map(p => p.trim())) {
    const np = normAnswer(part);
    const prefixed = /^([a-j])\.(?:\s+|$)(.*)$/.exec(np);
    const i = prefixed ? prefixed[1].charCodeAt(0) - 97 : -1;
    const same = norm.findIndex(t => t && (t === np || (prefixed && t === prefixed[2])));
    const hit = same >= 0 ? [same] : prefixed && i < options.length ? [i] : find(np);
    if (!hit) return null;
    letters.push(...hit);
  }
  return [...new Set(letters)].sort((a, b) => a - b);
}
const letter = i => String.fromCharCode(65 + i);

// ------------------------------------------------------------------ data
const problems = new Map();   // problem_id -> first row of Problems.csv
for (const r of table(path.join(REPO, "Data", "Problems.csv"))) {
  const pid = (r.problem_id || "").trim();
  if (pid && !problems.has(pid)) problems.set(pid, r);
}
// Problem Set Id -> its problem ids: the parts of one longer question, some of which the dataset may not have
const sets = new Map();
const partOf = pid => Number(problems.get(pid)["Problem Part"]) || 1;
for (const [pid, r] of problems) {
  const s = r["Problem Set Id"];
  if (!sets.has(s)) sets.set(s, []);
  sets.get(s).push(pid);
}
const skills = new Map();     // problem_id -> [{code, name}] in file order
for (const r of table(path.join(REPO, "Data", "Skills.csv"))) {
  const pid = (r.problem_id || "").trim(), code = (r.node_code || "").trim();
  if (!pid || !code) continue;
  const list = skills.get(pid) || [];
  if (!list.some(s => s.code === code)) list.push({ code, name: (r.node_name || "").trim() });
  skills.set(pid, list);
}
const N = problems.size;
const n = Number(opt("--n", 100));
const typeOf = pid => problems.get(pid)["Problem Type"] || "(no type)";
const skillOf = pid => (skills.get(pid) || [{ code: "(no skill)" }])[0].code;

// ------------------------------------------------------------------ targets and the type x skill table
const typeCounts = {}, skillCounts = {}, cells = new Map();
for (const pid of problems.keys()) {
  const t = typeOf(pid), s = skillOf(pid), key = t + "\u0000" + s;
  typeCounts[t] = (typeCounts[t] || 0) + 1;
  skillCounts[s] = (skillCounts[s] || 0) + 1;
  if (!cells.has(key)) cells.set(key, { type: t, skill: s, pids: [] });
  cells.get(key).pids.push(pid);
}
const typeTarget = largestRemainder(typeCounts, n), skillTarget = largestRemainder(skillCounts, n);
const typeGot = {}, skillGot = {};
for (const c of cells.values()) {
  c.want = c.pids.length * n / N;
  c.take = Math.floor(c.want);
  typeGot[c.type] = (typeGot[c.type] || 0) + c.take;
  skillGot[c.skill] = (skillGot[c.skill] || 0) + c.take;
}
let total = [...cells.values()].reduce((a, c) => a + c.take, 0);
const byRemainder = () => [...cells.values()].sort((x, y) => (y.want - y.take) - (x.want - x.take) || (x.type + x.skill < y.type + y.skill ? -1 : 1));
while (total < n) {
  const open = c => c.take < c.pids.length;
  let c = byRemainder().find(c => open(c) && typeGot[c.type] < typeTarget[c.type] && skillGot[c.skill] < skillTarget[c.skill]);
  if (!c) c = byRemainder().find(c => open(c) && skillGot[c.skill] < skillTarget[c.skill]);   // closest feasible
  if (!c) c = byRemainder().find(c => open(c) && typeGot[c.type] < typeTarget[c.type]);
  if (!c) throw new Error("no cell can take another problem");
  c.take++; typeGot[c.type]++; skillGot[c.skill]++; total++;
}

// repair: while a type is over target and another under, move one pick between them inside the same skill (the skill
// counts stay exact), choosing the move that keeps the cells closest to proportional
for (let guard = 0; guard < 1000; guard++) {
  const over = Object.keys(typeTarget).filter(t => typeGot[t] > typeTarget[t]);
  const under = Object.keys(typeTarget).filter(t => typeGot[t] < typeTarget[t]);
  if (!over.length || !under.length) break;
  let best = null;
  for (const t1 of over) for (const t2 of under) for (const c1 of cells.values()) {
    if (c1.type !== t1 || c1.take === 0) continue;
    const c2 = cells.get(t2 + "\u0000" + c1.skill);
    if (!c2 || c2.take >= c2.pids.length) continue;
    const cost = (c1.take - 1 - c1.want) ** 2 + (c2.take + 1 - c2.want) ** 2 - (c1.take - c1.want) ** 2 - (c2.take - c2.want) ** 2;
    if (!best || cost < best.cost) best = { c1, c2, cost };
  }
  if (!best) break;
  best.c1.take--; best.c2.take++; typeGot[best.c1.type]--; typeGot[best.c2.type]++;
}

// ------------------------------------------------------------------ the pick
const rand = rng(SEED);
let picked = [];
for (const key of [...cells.keys()].sort()) { const c = cells.get(key); picked.push(...shuffle(c.pids, rand).slice(0, c.take)); }
picked = shuffle(picked, rand);

// what the student sees of a problem, and its correct answer
function question(pid) {
  const r = problems.get(pid);
  const type = typeOf(pid);
  const options = MC.includes(type) && (r["Multiple Choice Options"] || "").trim()
    ? r["Multiple Choice Options"].split("||").map(s => s.trim()) : [];
  let correctLetters = null;
  if (options.length && (r["Multiple Choice Answers"] || "").trim()) {
    const want = r["Multiple Choice Answers"].split("||").map(optionKey);
    const hits = options.map((o, i) => want.includes(optionKey(o)) ? i : -1).filter(i => i >= 0);
    if (hits.length) correctLetters = hits.map(letter).join(", ");
  }
  return {
    id: pid, type, answer_type: r["Answer Types"] || "", body: r["Problem Body"] || "",
    options, fill_options: r["Fill-in Options"] || "", correct: (r["Multiple Choice Answers"] || "").trim() || fixDate(r["Fill-in Answers"]),
    correct_letters: correctLetters,
  };
}
function card(pid, k) {
  const q = question(pid), part = partOf(pid);
  const earlier = sets.get(problems.get(pid)["Problem Set Id"]).filter(x => partOf(x) < part).sort((a, b) => partOf(a) - partOf(b));
  const have = new Set(earlier.map(partOf));
  return {
    card: k, ...q,
    part,                                          // its place in a longer question (1: its start)
    earlier: earlier.map(x => ({ part: partOf(x), ...question(x) })),      // the earlier parts the dataset has
    missing_parts: Array.from({ length: part - 1 }, (_, i) => i + 1).filter(i => !have.has(i)),   // and those it does not
    skills: skills.get(pid) || [], primary_skill: skillOf(pid), wrong_answers: wrongAnswersOf(pid, q.options, q.correct_letters),
  };
}
// the wrong answers to the picked problems: problem_id -> answer key -> {spellings, all, alone: sets of students}
const given = new Map(picked.map(pid => [String(pid), new Map()]));
{
  const it = csvRows(fs.readFileSync(INTERACTIONS_CSV, "utf8"));
  const h = Object.fromEntries(it.next().value.map((k, i) => [k, i]));
  const seen = new Set();
  for (const r of it) {
    const m = given.get((r[h.problem_id] || "").trim());
    if (!m || seen.has(r[h.id])) continue;
    seen.add(r[h.id]);
    const score = r[h.discrete_score];
    if (score === undefined || score === "") continue;
    const text = fixDate(normAnswer(r[h.answer_text]));
    if (!text) continue;
    const k = answerKey(text);
    if (!m.has(k)) m.set(k, { spellings: new Map(), all: new Set(), alone: new Set(), right: new Set() });
    const e = m.get(k);
    if (Number(score) >= 1) { e.right.add(r[h.user_id]); continue; }
    e.spellings.set(text, (e.spellings.get(text) || 0) + 1);
    e.all.add(r[h.user_id]);
    if (r[h.saw_answer] !== "True" && !(Number(r[h.hint_count]) > 0)) e.alone.add(r[h.user_id]);
  }
}
const alsoRight = [];
function wrongAnswersOf(pid, options, correctLetters) {
  const r = problems.get(pid);
  const key0 = ((r["Multiple Choice Answers"] || "").trim() || r["Fill-in Answers"] || "").split("||").map(x => answerKey(normAnswer(fixDate(x))));
  const whole = answerKey(normAnswer((r["Multiple Choice Answers"] || r["Fill-in Answers"] || "").split("||").map(x => x.trim()).join(" , ")));
  const isOrder = typeOf(pid) === "Order / Sort", multi = typeOf(pid) === "Multiple Choice (select all)";
  const merged = new Map();   // MC answers with the same choices are one answer, however they are written
  let total = 0;
  for (const [k, e] of given.get(String(pid))) {
    if (!e.all.size) continue;
    const text = [...e.spellings].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
    const idx = toLetters(text, options);
    const letters = idx ? idx.map(letter).join(", ") : null;
    if (k === whole || (!multi && !isOrder && key0.includes(k)) || (letters && letters === correctLetters)) continue;   // the correct answer
    // also correct: ASSISTments marked the same answer right for other students (a student who asked for help is marked
    // wrong even for the right answer), more often than it marked it wrong without help
    if (e.right.size > e.alone.size) { if (e.all.size >= MIN_STUDENTS) alsoRight.push([pid, text, e.right.size, e.all.size, e.alone.size]); continue; }
    total += e.all.size;
    const mk = letters ? "L:" + letters : isOrder ? "O:" + text.replace(/÷/g, "/").replace(/\s+/g, "") : k;
    const x = merged.get(mk);
    if (!x) merged.set(mk, { text, idx, letters, n: e.all.size, all: new Set(e.all), alone: new Set(e.alone) });
    else {
      if (e.all.size > x.n) { x.text = text; x.n = e.all.size; }
      for (const u of e.all) x.all.add(u);
      for (const u of e.alone) x.alone.add(u);
    }
  }
  return [...merged.values()].filter(x => x.all.size >= MIN_STUDENTS)
    .sort((a, b) => b.all.size - a.all.size || b.alone.size - a.alone.size || (a.text < b.text ? -1 : 1))
    .map((x, i) => ({ rank: i + 1, text: x.text, letters: x.letters, option_html: x.idx ? x.idx.map(j => options[j]) : null,
                      students: x.all.size, students_without_help: x.alone.size, share: total ? x.all.size / total : 0 }));
}
const cards = picked.map((pid, i) => card(pid, i + 1));

// ------------------------------------------------------------------ outputs
fs.mkdirSync(path.dirname(APP_DATA), { recursive: true });
fs.writeFileSync(APP_DATA, JSON.stringify({
  meta: { n: cards.length, of: N, seed: SEED, created: new Date().toISOString(),
          sampling: "proportional by problem type and by primary skill (type x skill table meeting both margins), seeded",
          wrong_answers: `every wrong answer given by at least ${MIN_STUDENTS} students, with or without help (Data/Interactions.csv; no model diagnoses)`, min_students: MIN_STUDENTS,
          script: "Code/tools/build_labeling_sample.js" },
  problems: cards,
}));
fs.mkdirSync(REPORT_DIR, { recursive: true });
const csvq = v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
fs.writeFileSync(path.join(REPORT_DIR, "sample_ids.csv"),
  "card,problem_id,problem_type,primary_skill,common_wrong_answers\n" +
  cards.map(c => [c.card, c.id, c.type, c.primary_skill, c.wrong_answers.length].map(csvq).join(",")).join("\n") + "\n");

const actualType = {}, actualSkill = {};
for (const c of cards) { actualType[c.type] = (actualType[c.type] || 0) + 1; actualSkill[c.primary_skill] = (actualSkill[c.primary_skill] || 0) + 1; }
const skillName = {};
for (const list of skills.values()) for (const s of list) skillName[s.code] ??= s.name;
const pct = (a, b) => (100 * a / b).toFixed(1) + "%";
const typeRows = Object.keys(typeCounts).sort((a, b) => typeCounts[b] - typeCounts[a])
  .map(t => `| ${t} | ${typeCounts[t]} | ${pct(typeCounts[t], N)} | ${typeTarget[t]} | ${actualType[t] || 0} | ${pct(actualType[t] || 0, cards.length)} |`);
const skillRows = Object.keys(skillCounts).sort((a, b) => skillCounts[b] - skillCounts[a] || (a < b ? -1 : 1))
  .map(s => `| ${s} | ${(skillName[s] || "").replace(/\|/g, "/")} | ${skillCounts[s]} | ${(skillCounts[s] * n / N).toFixed(2)} | ${skillTarget[s]} | ${actualSkill[s] || 0} |`);
const typeOff = Object.keys(typeCounts).filter(t => (actualType[t] || 0) !== typeTarget[t]).length;
const skillOff = Object.keys(skillCounts).filter(s => (actualSkill[s] || 0) !== skillTarget[s]).length;
const nWrong = cards.reduce((a, c) => a + c.wrong_answers.length, 0);
fs.writeFileSync(path.join(REPORT_DIR, "sample_report.md"), [
  `# Hand-labeling sample: ${cards.length} of ${N} distinct problems (seed ${SEED})`, "",
  `Problems.csv has ${N} distinct problem ids. The sample follows the dataset's distribution of problem types and of primary skills (the first skill of a problem; ${[...problems.keys()].filter(p => (skills.get(p) || []).length > 1).length} problems have more than one).`,
  `Types off target: ${typeOff}. Skills off target: ${skillOff}. Wrong answers given by at least ${MIN_STUDENTS} students: ${nWrong} (in ${cards.filter(c => c.wrong_answers.length).length} problems; ${cards.filter(c => !c.wrong_answers.length).length} problems have none).`, "",
  "## Problem types", "", "| Type | Problems | Share | Target | In sample | Share |", "|---|---|---|---|---|---|", ...typeRows, "",
  "## Primary skills", "", "Expected = problems x n / N; the target rounds it so the targets add up to n.", "",
  "| Skill | Name | Problems | Expected | Target | In sample |", "|---|---|---|---|---|---|", ...skillRows, "",
].join("\n"));

console.log(`${cards.length} of ${N} problems (seed ${SEED}); types: ` + Object.keys(typeCounts).map(t => `${t} ${actualType[t] || 0}/${typeTarget[t]}`).join(", "));
console.log(`types off target: ${typeOff}; skills off target: ${skillOff} of ${Object.keys(skillCounts).length}; common wrong answers: ${nWrong}`);
console.log(`wrote ${APP_DATA} and ${REPORT_DIR}`);
if (argv.includes("--verbose")) for (const a of alsoRight) console.log("left out, marked right for others:", a[0], JSON.stringify(a[1].slice(0, 60)), `right ${a[2]}, wrong ${a[3]} (${a[4]} without help)`);
