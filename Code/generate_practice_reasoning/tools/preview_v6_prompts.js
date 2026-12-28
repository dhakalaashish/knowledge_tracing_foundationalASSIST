// Writes v6_prompt_preview.md: the five v6 prompts (label_v6.py) in full, system and user prompt, for one problem and one
// of its common wrong answers, as the model receives them. Runs on Windows with Node (no Python):
//   node Code/generate_practice_reasoning/tools/preview_v6_prompts.js [row] [wrong-answer rank]     (default 1219 1)
// The prompt text is read from prompts.py (the v6 section, evaluated by a small reader of Python literals below) and the
// practices from labeling_app/practices.txt; the assembly copies prompts.v6_system, practices_text.definitions_block and
// label_v6.py's user prompts. Prompts 2-5 need the answers of the earlier prompts: for the default problem they are filled
// with answers written by hand for this preview (marked as such), for another row with placeholders.
"use strict";
const fs = require("fs");
const path = require("path");
const { readTable } = require("./csv.js");

const HERE = path.resolve(__dirname, "..");
const ROOT = path.resolve(HERE, "..", "..");
const ROW = Number(process.argv[2] || 1219), RANK = Number(process.argv[3] || 1);

// ------------------------------------------------------------------ a small reader of Python literals and expressions
function tokenize(src) {
  const toks = [];
  let i = 0;
  const esc = { n: "\n", t: "\t", "\\": "\\", '"': '"', "'": "'", "\n": "" };
  while (i < src.length) {
    const c = src[i];
    if (c === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    let m;
    if ((m = /^([fFrRbBuU]?)("""|'''|"|')/.exec(src.slice(i, i + 4)))) {
      const prefix = m[1], q = m[2];
      i += prefix.length + q.length;
      let s = "";
      while (src.slice(i, i + q.length) !== q) {
        if (i >= src.length) throw new Error("unterminated string");
        if (src[i] === "\\" && !/[rR]/.test(prefix)) { const n = src[i + 1]; s += n in esc ? esc[n] : "\\" + n; i += 2; }
        else s += src[i++];
      }
      i += q.length;
      toks.push({ t: "str", v: s, f: /[fF]/.test(prefix) });
      continue;
    }
    if ((m = /^\d+(\.\d+)?/.exec(src.slice(i)))) { toks.push({ t: "num", v: Number(m[0]) }); i += m[0].length; continue; }
    if ((m = /^[A-Za-z_]\w*/.exec(src.slice(i)))) { toks.push({ t: "name", v: m[0] }); i += m[0].length; continue; }
    if ((m = /^(==|!=|[+()[\]{}:,.=])/.exec(src.slice(i)))) { toks.push({ t: "op", v: m[0] }); i += m[0].length; continue; }
    throw new Error("can't read: " + src.slice(i, i + 20));
  }
  return toks;
}

function evaluate(toks, env) {
  let p = 0;
  const peek = (v) => toks[p] && toks[p].t === "op" && toks[p].v === v;
  const take = (v) => { if (!peek(v)) throw new Error(`expected ${v} at ${JSON.stringify(toks[p])}`); p++; };
  function expr() {
    let v = term();
    while (peek("+")) { p++; const w = term(); v = Array.isArray(v) ? v.concat(w) : v + w; }
    if (peek("==")) { p++; return v === expr(); }
    return v;
  }
  function seq(close, scope) {   // items up to `close`, or a comprehension [x for n in xs (for ...)* (if c)?]
    const items = [];
    if (peek(close)) { p++; return items; }
    const start = p;
    let q = p, d = 0;   // a comprehension has "for" at this level before the closing bracket
    for (; q < toks.length; q++) {
      const t = toks[q];
      if (t.t === "op" && "([{".includes(t.v)) d++;
      else if (t.t === "op" && ")]}".includes(t.v)) { if (d === 0) break; d--; }
      else if (d === 0 && t.t === "name" && t.v === "for") break;
    }
    if (toks[q] && toks[q].t === "name" && toks[q].v === "for") {
      p = q;
      const exprToks = toks.slice(start, p);
      const loops = [];
      let cond = null;
      while (toks[p] && toks[p].t === "name" && toks[p].v === "for") {
        p++;
        const name = toks[p++].v;
        if (toks[p].v !== "in") throw new Error("expected in");
        p++;
        const s2 = p;
        while (!(toks[p].t === "name" && (toks[p].v === "for" || toks[p].v === "if")) && !peek(close)) p++;
        loops.push([name, toks.slice(s2, p)]);
      }
      if (toks[p].t === "name" && toks[p].v === "if") { p++; const s3 = p; while (!peek(close)) p++; cond = toks.slice(s3, p); }
      take(close);
      const out = [];
      const walk = (k, e) => {
        if (k === loops.length) { if (!cond || evaluate(cond, e)) out.push(evaluate(exprToks, e)); return; }
        for (const x of evaluate(loops[k][1], e)) walk(k + 1, { ...e, [loops[k][0]]: x });
      };
      walk(0, env);
      return { comprehension: out };
    }
    p = start;
    while (true) {
      items.push(expr());
      if (peek(",")) { p++; if (peek(close)) { p++; break; } continue; }
      take(close); break;
    }
    return items;
  }
  function atom() {
    const t = toks[p];
    if (!t) throw new Error("unexpected end");
    if (t.t === "str") {
      let s = "";
      while (toks[p] && toks[p].t === "str") { if (toks[p].f) throw new Error("f-string"); s += toks[p++].v; }
      return s;
    }
    if (t.t === "num") { p++; return t.v; }
    if (t.t === "name") {
      p++;
      if (t.v === "True") return true;
      if (t.v === "False") return false;
      if (t.v === "None") return null;
      if (!(t.v in env)) throw new Error("unknown name " + t.v);
      return env[t.v];
    }
    if (peek("(")) { p++; const r = seq(")"); if (r.comprehension) return r.comprehension; return r.length === 1 && toks[p - 2]?.v !== "," ? r[0] : r; }
    if (peek("[")) { p++; const r = seq("]"); return r.comprehension || r; }
    if (peek("{")) {
      p++;
      const o = {};
      while (!peek("}")) { const k = expr(); take(":"); o[k] = expr(); if (peek(",")) p++; }
      p++;
      return o;
    }
    throw new Error("unexpected " + JSON.stringify(t));
  }
  function term() {
    let v = atom();
    while (true) {
      if (peek("[")) { p++; const k = expr(); take("]"); v = v[k]; }
      else if (peek(".")) {
        p++;
        const meth = toks[p++].v;
        take("(");
        const args = seq(")");
        if (meth === "replace") v = v.split(args[0]).join(args[1]);
        else if (meth === "join") v = (args.comprehension || args[0]).join(v);
        else throw new Error("method " + meth);
      } else if (peek("(") && typeof v === "function") { p++; const args = seq(")"); v = v(...(args.comprehension ? [args.comprehension] : args)); }
      else break;
    }
    return v;
  }
  const v = expr();
  if (p !== toks.length) throw new Error("left over: " + JSON.stringify(toks[p]));
  return v;
}

// the top-level assignments of prompts.py from the v6 section on; statements the reader can't evaluate (f-strings,
// def blocks) are computed by the JS ports in DERIVED, or skipped
function loadV6Constants() {
  const src = fs.readFileSync(path.join(HERE, "prompts.py"), "utf8");
  const start = src.indexOf("# v6 (label_v6.py)");
  // split into top-level statements: a newline ends one only outside strings and brackets
  const body = src.slice(start), raw = [];
  let i = 0, depth = 0, from = 0;
  while (i < body.length) {
    const c = body[i];
    const m = /^[fFrRbBuU]?("""|'''|"|')/.exec(body.slice(i, i + 4));
    if (m && !(/\w/.test(body[i - 1] || "") && m[0].length > m[1].length)) {
      const q = m[1];
      i += m[0].length;
      while (i < body.length && body.slice(i, i + q.length) !== q) i += body[i] === "\\" ? 2 : 1;
      i += q.length;
      continue;
    }
    if (c === "#") { while (i < body.length && body[i] !== "\n") i++; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "\n" && depth === 0 && body[i - 1] !== "\\") { raw.push(body.slice(from, i)); from = i + 1; }
    i++;
  }
  raw.push(body.slice(from));
  const stmts = raw.filter(t => /^[A-Za-z_]\w* = /.test(t)).map(t => ({ name: t.split(" = ")[0], text: t.slice(t.indexOf(" = ") + 3) }));
  const env = {
    _ex_json: o => JSON.stringify(o, null, 1),
    _ex_lines: steps => steps.map(s => `${s.step}. ${s.does}` + (s.work ? ` [${s.work}]` : "")).join("\n"),
    _ex_nums: ns => (ns.length === 1 ? "process step " : "process steps ") + ns.join(", "),
  };
  const DERIVED = {
    _EX_PSP_TEXT: e => Object.entries(e._EX_PSP).map(([k, v]) => `${k}. ${v}`).join("\n"),
    _EX_GROUPED: e => e._EX_GROUP_ORDER.flatMap(pr => e._EX_STEPS.filter(s => s.practice === pr)
      .map(s => `- ${s.id}: ${s.practice} (${e._ex_nums(s.psp_steps)}). Requires: ${s.note}. Why: ${s.why}`)).join("\n"),
    _EX_ORDERED: e => { const n = {}; return e._EX_STEPS.map(s => { const a = e._EX_ABBR[s.practice]; n[a] = (n[a] || 0) + 1; return `- ${a}${n[a]}: ${s.practice} (${e._ex_nums(s.psp_steps)}). Requires: ${s.note}`; }).join("\n"); },
    _EX_PROCESS_TEXT: e => e._ex_lines(e._EX_PROCESS.student_process) + "\nDeparts from the correct process at step 3."
      + "\nA reasonable process produces this answer: yes.\nSummary: " + e._EX_PROCESS.summary,
  };
  const skipped = [];
  for (const s of stmts) {
    if (s.name in DERIVED) { env[s.name] = DERIVED[s.name](env); continue; }
    try { env[s.name] = evaluate(tokenize(s.text), env); } catch (err) { skipped.push(`${s.name} (${err.message})`); }
  }
  for (const need of ["V6_INTRO", "V6_TASK", "V6_ITEMS", "V6_DEFINITIONS_INTRO", "V6_RESPONSE", "V6_TEMPLATES", "V6_WITH_DEFINITIONS", "V6_EXAMPLES", "V6_SYSTEM1"])
    if (!(need in env)) throw new Error(`could not read ${need} from prompts.py; skipped: ${skipped.join("; ")}`);
  return env;
}

// ------------------------------------------------------------------ practices_text.py, ported
function loadPractices() {
  const text = fs.readFileSync(path.join(ROOT, "labeling_app", "practices.txt"), "utf8");
  const practices = [], ties = [];
  let cur = null, band = null, inTies = false, m;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    if (/^Rules to break ties/i.test(l)) inTies = true;
    else if (inTies) ties.push(l.replace(/^\d+\.\s*|^[*•-]\s*/, ""));
    else if ((m = /^(.+?) \(([A-Z])\)$/.exec(l))) practices.push(cur = { name: m[1], abbr: m[2], definition: "", bands: [] });
    else if ((m = /^Definition:\s*(.*)$/.exec(l))) cur.definition = m[1];
    else if (l === "Descriptors:") continue;
    else if ((m = /^Grade (\d+) (?:or|and) below:$/i.exec(l))) cur.bands.push(band = [l.slice(0, -1), [], 0, +m[1]]);
    else if ((m = /^Grade (\d+) to (\d+):$/i.exec(l))) cur.bands.push(band = [l.slice(0, -1), [], +m[1], +m[2]]);
    else if ((m = /^[*•-]\s+(.*)$/.exec(l))) band[1].push(m[1]);
    else throw new Error("practices.txt: can't read " + l);
  }
  return { practices, ties };
}
const gradeOf = code => !code || code === "none" ? null : /^HS/i.test(code) ? 12 : /^K\b|^K\./i.test(code) ? 0 : (/^(\d+)/.exec(code) ? +/^(\d+)/.exec(code)[1] : null);
function bandsFor(pr, g) {
  if (g == null) return pr.bands;
  const d = pr.bands.map(b => g < b[2] ? b[2] - g : g > b[3] ? g - b[3] : 0), best = Math.min(...d);
  return pr.bands.filter((_, i) => d[i] === best);
}
function definitionsBlock(spec, g) {
  const out = [g == null ? `The ${spec.practices.length} practices, with the descriptors of every grade band:\n`
                         : `The ${spec.practices.length} practices, each with the descriptors of its grade band for the item's grade (the band is named before its descriptors):\n`];
  for (const p of spec.practices) {
    out.push(`${p.name} (${p.abbr})`, `Definition: ${p.definition}`);
    for (const [h, ds] of bandsFor(p, g)) { out.push(`Descriptors (${h}):`); for (const d of ds) out.push(`    - ${d}`); }
    out.push("");
  }
  out.push("Rules to break ties between practices:");
  spec.ties.forEach((r, i) => out.push(`${i + 1}. ${r}`));
  return out.join("\n") + "\n";
}

// ------------------------------------------------------------------ prompts.v6_system and label_v6.py's user prompts, ported
function v6System(E, n, names, defs) {
  if (n === 1) return E.V6_SYSTEM1;
  const withDefs = E.V6_WITH_DEFINITIONS.includes(n);
  const middle = withDefs ? E.V6_ITEMS + E.V6_DEFINITIONS_INTRO + defs + "\n" : E.V6_ITEMS;
  return E.V6_INTRO + E.V6_TASK[n] + middle + E.V6_RESPONSE[n].split("{NAMES_LINE}").join("Write the practice names exactly as: " + names.join(", ") + ".")
    + "\n\n" + E.V6_EXAMPLES[n];
}
const fill = (tpl, v) => tpl.replace(/\{(PROBLEM|PRACTICES|ANALYSIS|CORRECT|WRONG|COUNT|SHARE|SKILLS|EVIDENCE|COVERAGE|GRADE|PSP|STEPS|PROCESS|ABOUT)\}/g, (_, k) => v[k]);
const MONTHS = Object.fromEntries("jan feb mar apr may jun jul aug sep oct nov dec".split(" ").map((m, i) => [m, i + 1]));
function cleanAnswer(t) {
  t = (t || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
  t = t.replace(/\b(\d{1,2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/gi, (_, d, m) => `${MONTHS[m.toLowerCase()]}/${d}`);
  return t.replace(/\s+/g, " ").trim();
}
function correctAnswer(type, mc, fillIn) {
  if (type === "Order / Sort") return "(not given: work out the correct order from the item)";
  const t = type.startsWith("Multiple Choice") ? cleanAnswer(mc).split(" || ").join("; ") : cleanAnswer(fillIn).split(" || ").join(" or ");
  return t || "(not given)";
}
const lines = steps => steps.map(s => `${s.step}. ${s.does}` + (s.work ? ` [${s.work}]` : "")).join("\n");
const nums = ns => (ns.length === 1 ? "process step " : "process steps ") + ns.join(", ");
const pspText = a => Object.entries(a).map(([k, v]) => `${k}. ${v}`).join("\n");   // answer 1: {"1": "...", ...}
function aboutText(code, g, skills) {   // label_v6.about_text
  const parts = [];
  if (/^HS/i.test(code)) parts.push("High School"); else if (g != null) parts.push(g === 0 ? "Kindergarten" : `Grade ${g}`);
  const names = skills.map(s => s.name || s.code);
  parts.push("Associated Concepts: " + (names.length ? names.map(n => `"${n}"`).join(", ") : "none given"));
  return parts.join(", ");
}
const grouped = (steps, names) => names.flatMap(nm => steps.filter(s => s.practice === nm).map(s => `- ${s.id}: ${s.practice} (${nums(s.psp_steps)}). Requires: ${s.note}. Why: ${s.why}`)).join("\n");
function tagged(steps, order, abbr) {
  const by = Object.fromEntries(steps.map(s => [s.id, s])), n = {};
  return order.map(id => { const s = by[id], a = abbr[s.practice]; n[a] = (n[a] || 0) + 1; return { ...s, tag: a + n[a] }; });
}
const ordered = t => t.map(s => `- ${s.tag}: ${s.practice} (${nums(s.psp_steps)}). Requires: ${s.note}`).join("\n");
const processText = a => [lines(a.student_process), a.departs_at && a.departs_at !== "none" ? `Departs from the correct process at step ${a.departs_at}.` : "Does not follow the correct process at any step.",
                          `A reasonable process produces this answer: ${a.plausible}.`, `Summary: ${a.summary}`].join("\n");

// ------------------------------------------------------------------ answers written by hand for the default problem (row 1219)
const HAND = {
  1219: {
    1: {
      "1": "Read that the regular price is $18 and the store gives 20% off, and that the question asks for the price after the discount.",
      "2": "Recall that a percent is a number out of 100: 20% = 20/100 = 0.20",
      "3": "Decide that the discount is 20% of the regular price, and the discount price is the regular price minus the discount: discount price = 18 − 0.20 × 18",
      "4": "Compute the discount: 0.20 × 18 = 3.60",
      "5": "Subtract the discount from the regular price: 18 − 3.60 = 14.40",
      "6": "Check that the answer makes sense: the discount price is less than $18 and is 80% of it, 0.80 × 18 = 14.40" },
    2: { practice_steps: [
      { id: "S1", practice: "Representing", psp_steps: [1], note: "Read the prices and the discount, and see that the question asks for the price after the discount", why: "Interpreting a written description of a situation with a percent." },
      { id: "S2", practice: "Math Fact", psp_steps: [2], note: "Recall that 20% means 20 out of 100", why: "Recall the meaning of percent: the item uses it but does not explain it." },
      { id: "S3", practice: "Mathematical Modeling", psp_steps: [3], note: "Model the discount price as the regular price minus 20% of it", why: "Writing an expression that models a real-world situation." },
      { id: "S4", practice: "Procedural Fluency", psp_steps: [4, 5], note: "Compute 20% of 18 and subtract it from 18", why: "Carrying out a percent computation and a decimal subtraction." },
      { id: "S5", practice: "Justifying and Proving", psp_steps: [6], note: "Check that the discount price is below the regular price", why: "Verifying a conclusion against the situation." }],
      unlabeled_steps: [] },
    3: { order: ["S1", "S2", "S3", "S4", "S5"], top_step: "S3" },
    4: { student_process: [
      { step: 1, does: "Read the regular price and the discount (same as step 1 of the correct process).", work: "regular price $18, 20% off" },
      { step: 2, does: "Took 20% as 0.20 (same as step 2 of the correct process).", work: "20% = 0.20" },
      { step: 3, does: "Computed 20% of the regular price correctly.", work: "0.20 × 18 = 3.6" },
      { step: 4, does: "Gave the discount as the answer, without subtracting it from the regular price.", work: "" }],
      departs_at: 3, plausible: "yes",
      summary: "Students found the amount of the discount, $3.60, and gave it as the discount price instead of subtracting it from $18." },
  },
};

// ------------------------------------------------------------------ main
function main() {
  const E = loadV6Constants();
  const spec = loadPractices();
  const names = spec.practices.map(p => p.name), abbr = Object.fromEntries(spec.practices.map(p => [p.name, p.abbr]));
  const P = readTable(path.join(ROOT, "Data", "Problems.csv"));
  const r = P.rows[ROW - 1];
  const pid = r[P.h.problem_id], type = r[P.h["Problem Type"]];
  const jsonl = process.env.PROBLEMS_JSONL || "problems_rendered_context.jsonl";
  const text = fs.readFileSync(path.join(HERE, jsonl), "utf8").split("\n").filter(Boolean).map(JSON.parse).find(o => o.row === ROW).text;
  const S = readTable(path.join(ROOT, "Data", "Skills.csv"));
  const skills = [];
  for (const s of S.rows) if (s[S.h.problem_id] === pid && s[S.h.node_code] && !skills.some(x => x.code === s[S.h.node_code])) skills.push({ code: s[S.h.node_code], name: s[S.h.node_name] });
  const code = skills[0]?.code || "", g = gradeOf(code);
  const W = readTable(path.join(ROOT, "Results", "practice_analysis", "common_wrong_answers.csv"));
  const w = W.rows.find(x => +x[W.h.row] === ROW && +x[W.h.rank] === RANK);
  const base = {
    ABOUT: aboutText(code, g, skills),
    GRADE: g == null ? "unknown (the item has no skill code)" : `${g === 0 ? "K" : g}, from its skill ${code}`,
    PROBLEM: text, CORRECT: correctAnswer(type, r[P.h["Multiple Choice Answers"]], r[P.h["Fill-in Answers"]]),
    SKILLS: (skills.length ? skills : [{ code: "none", name: "the item has no skill code" }]).map(s => s.name ? `- ${s.code}: ${s.name}` : `- ${s.code}`).join("\n"),
    PSP: "", STEPS: "", PROCESS: "", WRONG: "", COUNT: "", SHARE: "",
  };
  const wv = w ? { WRONG: w[W.h.wrong_answer], COUNT: w[W.h.students], SHARE: `${Math.round(100 * Number(w[W.h.share_of_wrong]))}%` } : {};
  const H = HAND[ROW];
  const psp = H ? pspText(H[1]) : "{PSP: answer 1}";
  const stepsGrouped = H ? grouped(H[2].practice_steps, names) : "{STEPS: answer 2, grouped by practice}";
  const tg = H ? tagged(H[2].practice_steps, H[3].order, abbr) : null;
  const stepsOrdered = H ? ordered(tg) : "{STEPS: answer 3's order, tagged}";
  const proc = H ? processText(H[4]) : "{PROCESS: answer 4}";
  const defs = definitionsBlock(spec, g);
  const user = {
    1: fill(E.V6_TEMPLATES[1], base),
    2: fill(E.V6_TEMPLATES[2], { ...base, PSP: psp }),
    3: fill(E.V6_TEMPLATES[3], { ...base, PSP: psp, STEPS: stepsGrouped }),
    4: fill(E.V6_TEMPLATES[4], { ...base, ...wv, PSP: psp }),
    5: fill(E.V6_TEMPLATES[5], { ...base, ...wv, PSP: psp, STEPS: stepsOrdered, PROCESS: proc }),
  };
  const title = { 1: "Problem-solving process (PSP)", 2: "Practice steps", 3: "Order and top practice step", 4: "Students' process for the wrong answer", 5: "Kind of error and each step's status" };
  const fence = "~~~~~~";
  const out = [
    `# v6 prompts, in full: problem ${pid} (row ${ROW})${w ? `, wrong answer "${w[W.h.wrong_answer]}"` : ""}`, "",
    "Generated by `Code/generate_practice_reasoning/tools/preview_v6_prompts.js` from `prompts.py` and `labeling_app/practices.txt`. Each prompt is a separate conversation: a system prompt, then a user prompt.", "",
    `- **Problem:** ${pid}, ${type}, skill${skills.length > 1 ? "s" : ""} ${skills.map(s => s.code).join(", ")}; grade ${g ?? "unknown"}, so prompts 2, 3 and 5 carry each practice's ${bandsFor(spec.practices[0], g).map(b => b[0]).join(", ")} descriptors.`,
    w ? `- **Wrong answer (rank ${RANK}):** "${w[W.h.wrong_answer]}", given by ${w[W.h.students]} students (${wv.SHARE} of the problem's wrong answers).` : "- **Wrong answer:** none with this rank.",
    H ? "- **Prompts 2–5 need the earlier answers.** Here they are filled with answers written by hand for this preview (shown after each prompt), not model output." : "- Prompts 2–5 show placeholders where the earlier answers go.",
    "- **Prompt 1** is the PSP prompt as you wrote it, with its own one-shot example. Prompts 2–5 still use the earlier wording; prompts 2, 3 and 5 carry the practice definitions.", "- **Every system prompt ends with a worked example** (problem 7859).", "",
  ];
  for (const n of [1, 2, 3, 4, 5]) {
    const sys = v6System(E, n, names, defs);
    out.push(`## Prompt ${n}: ${title[n]}`, "", `### System prompt ${n} (${sys.length.toLocaleString()} characters)`, "", fence, sys, fence, "", `### User prompt ${n}`, "", fence, user[n], fence, "");
    if (H && H[n]) {
      const shown = n === 3 ? { ...H[3], note: `tags by this order: ${tg.map(s => s.tag).join(" → ")}; top step ${tg.find(s => s.id === H[3].top_step).tag}` } : H[n];
      out.push(`### Hand-written answer ${n}, used as input to the later prompts (not model output)`, "", fence, JSON.stringify(shown, null, 1), fence, "");
    }
  }
  const target = path.join(HERE, "v6_prompt_preview.md");
  fs.writeFileSync(target, out.join("\n"));
  console.log(`wrote ${target}`);
}

main();
