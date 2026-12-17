// FoundationalASSIST practice labeling: the cards, shared by the app (app.js) and the annotator's page (../annotator/).
// One card per problem. The labeler records the practices a student uses, in order (a practice can come more than once,
// each with an optional note on what it requires; each gets a tag such as R1, R2, P1), the top practice (one of those
// steps), and for every wrong answer the kind of error (practice error / student guessed / misunderstood question / can't
// tell); for a practice error, what happened at each step, in order (correctly done / incorrectly done / did not reach /
// can't tell). They can also mark the question as incomplete (labeling it is then optional). A later part of a longer question shows its earlier parts above it. Each problem has its own
// stopwatch, which runs only while its card is on screen and the window is visible and focused.
// The page that uses this defines save(), saveOnLeave(), scheduleSave() and setSaveStatus(); optionally onStatus(problem,
// entry), called whenever a card is shown or changes.
"use strict";

const NAMES = PRACTICES.map(p => p.name);
// each step's tag: the practice's letter and its count so far, e.g. R1 → R2 → P1
const ABBR = Object.fromEntries(PRACTICES.map(p => [p.name, p.abbr]));
const ERROR_TYPES = [
  ["practice", "Practice error"],
  ["guess", "Student guessed"],
  ["misunderstood", "Misunderstood question"],
  ["unsure", "Can't tell"],
];
// for a practice error: what happened at each practice the problem needs, in the problem's order
const STEP_STATUS = [
  ["correct", "Correctly done"],
  ["incorrect", "Incorrectly done"],
  ["not_reached", "Did not reach"],
  ["unsure", "Can't tell"],
];
const MATHML_NS = "http://www.w3.org/1998/Math/MathML";
const SAVE_DELAY = 1000, CHECKPOINT_EVERY = 15000, RETRY_EVERY = 5000;

let PROBLEMS = [], META = null;
let ME = null;            // {name, file_name}
let ANN = null;           // the labeler's annotations
let cur = 0;
const $ = id => document.getElementById(id);
const nowIso = () => new Date().toISOString();

// ------------------------------------------------------------------ problem HTML (sanitized; MathML kept, blanks, image placeholders)
const HTML_TAGS = new Set(["p", "br", "span", "div", "strong", "b", "em", "i", "u", "s", "sub", "sup", "small", "ul", "ol", "li",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "colgroup", "col", "hr", "blockquote", "pre", "code",
  "h1", "h2", "h3", "h4", "h5", "h6", "center", "label"]);
const MATH_TAGS = new Set(["math", "mrow", "mi", "mn", "mo", "ms", "mtext", "mspace", "mfrac", "msqrt", "mroot", "msup", "msub",
  "msubsup", "munder", "mover", "munderover", "mtable", "mtr", "mtd", "mlabeledtr", "mstyle", "menclose", "mpadded", "mphantom",
  "merror", "mfenced", "semantics", "mmultiscripts", "mprescripts", "none"]);
const KEEP_ATTRS = new Set(["colspan", "rowspan", "mathvariant", "display", "stretchy", "fence", "separator", "separators",
  "linethickness", "columnalign", "rowalign", "notation", "accent", "accentunder", "lspace", "rspace", "width", "height",
  "depth", "displaystyle", "scriptlevel", "open", "close", "largeop", "movablelimits", "form", "symmetric", "minsize", "maxsize"]);
const DROP_WITH_CHILDREN = new Set(["script", "style", "iframe", "object", "embed", "noscript", "template", "link", "meta",
  "form", "input", "button", "select", "textarea", "video", "audio", "svg", "canvas", "annotation", "annotation-xml"]);

function cleanNode(node, out) {
  if (node.nodeType === 3) { out.appendChild(document.createTextNode(node.nodeValue)); return; }
  if (node.nodeType !== 1) return;
  const tag = node.localName.toLowerCase();
  if (DROP_WITH_CHILDREN.has(tag)) return;
  if (tag === "ast-r") {
    const b = document.createElement("span");
    b.className = "blank";
    b.textContent = (node.getAttribute("type") || "") === "dropdown" ? "dropdown" : " ";
    out.appendChild(b);
    return;
  }
  if (tag === "img") {
    const mml = node.getAttribute("data-mathml");
    if (mml) {
      const src = mml.replace(/«/g, "<").replace(/»/g, ">").replace(/¨/g, '"').replace(/§/g, "&").replace(/`/g, "'");
      const holder = new DOMParser().parseFromString("<div>" + src + "</div>", "text/html").body.firstChild;
      if (holder) for (const ch of Array.from(holder.childNodes)) cleanNode(ch, out);
      return;
    }
    const ph = document.createElement("span");
    ph.className = "imgph";
    const alt = (node.getAttribute("alt") || "").trim();
    ph.textContent = alt ? "Image: " + alt : "Image (not available)";
    out.appendChild(ph);
    return;
  }
  let el = null;
  if (MATH_TAGS.has(tag)) el = document.createElementNS(MATHML_NS, tag);
  else if (HTML_TAGS.has(tag)) el = document.createElement(tag === "center" ? "div" : tag);
  if (!el) { for (const ch of Array.from(node.childNodes)) cleanNode(ch, out); return; }
  for (const a of Array.from(node.attributes)) if (KEEP_ATTRS.has(a.name.toLowerCase())) el.setAttribute(a.name, a.value);
  for (const ch of Array.from(node.childNodes)) cleanNode(ch, el);
  if (tag === "table") { const w = document.createElement("div"); w.className = "tablewrap"; w.appendChild(el); out.appendChild(w); }
  else out.appendChild(el);
}
function cleanHTML(html) {
  const frag = document.createDocumentFragment();
  const root = new DOMParser().parseFromString("<div>" + (html || "") + "</div>", "text/html").body.firstChild;
  if (root) for (const ch of Array.from(root.childNodes)) cleanNode(ch, frag);
  return frag;
}
function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v; else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c !== null && c !== undefined) e.append(c);
  return e;
}

// ------------------------------------------------------------------ annotations
// An entry: steps [{id, practice, note, tag}] in the order a student uses them, top_step (a step's id), wrong_answers.
// Kept up to date from those for whoever reads the file: practices_order (the steps' practices, repeats included),
// sequence ("R1 → R2 → P1"), top_practice and top_tag.
function entryOf(p, create = true) {
  let e = ANN.problems[p.id];
  if (!e && create) {
    e = ANN.problems[p.id] = { card: p.card, steps: [], top_step: "", wrong_answers: {}, incomplete: false, done: false,
                               seconds: 0, sessions: [], first_opened: nowIso(), completed_at: null, updated_at: nowIso() };
    retag(e);
  }
  return e;
}
function retag(e) {
  const n = {};
  for (const s of e.steps) { const a = ABBR[s.practice] || "?"; n[a] = (n[a] || 0) + 1; s.tag = a + n[a]; }
  const top = e.steps.find(s => s.id === e.top_step);
  if (!top) e.top_step = "";
  e.practices_order = e.steps.map(s => s.practice);
  e.sequence = e.steps.map(s => s.tag).join(" → ");
  e.top_practice = top ? top.practice : "";
  e.top_tag = top ? top.tag : "";
}
const newStepId = e => "s" + (Math.max(0, ...e.steps.map(s => Number(String(s.id).slice(1)) || 0)) + 1);
// labels saved before practices could repeat (schema 2): one step per practice; a top practice and a practice error's
// statuses go to that step; "Not applicable" is no longer a kind of error, so that answer needs a new one (the old one is
// kept as error_type_v2)
function migrate(e) {
  if (Array.isArray(e.steps)) return;
  e.steps = (e.practices_order || []).map((practice, i) => ({ id: "s" + (i + 1), practice, note: "" }));
  e.top_step = e.steps.find(s => s.practice === e.top_practice)?.id || "";
  for (const a of Object.values(e.wrong_answers || {})) {
    a.practice_steps = (a.practice_steps || []).map(x => ({ step: e.steps.find(s => s.practice === x.practice)?.id, practice: x.practice, status: x.status })).filter(x => x.step);
    if (a.error_type === "not_applicable") { a.error_type_v2 = a.error_type; a.error_type = ""; }
  }
  retag(e);
}
// a practice error has a status for each step of the problem, in order; kept per step id
function syncSteps(e, a) {
  if (a.error_type !== "practice") { a.practice_steps = []; return; }
  const old = a.practice_steps || [];
  // keep the same objects (the page's radio buttons write to them)
  a.practice_steps = e.steps.map(st => Object.assign(old.find(x => x.step === st.id) || { step: st.id, status: "" }, { tag: st.tag, practice: st.practice }));
}
function waComplete(w, e) {
  if (!w || !w.error_type) return false;
  if (w.error_type === "practice")
    return !!e && e.steps.length > 0 && e.steps.every(st => w.practice_steps?.find(x => x.step === st.id)?.status);
  return true;
}
const hasTop = e => !!e && e.steps.some(s => s.id === e.top_step);
function isDone(p, e) {
  if (e?.incomplete) return true;   // marked as an incomplete question: labeling the rest is optional
  if (!e || !e.steps.length || !hasTop(e)) return false;
  return p.wrong_answers.every(w => waComplete(e.wrong_answers[w.rank], e));
}
function isStarted(e) {
  return !!e && (!!e.incomplete || e.steps.length > 0 || Object.values(e.wrong_answers).some(w => w.error_type));
}
function changed(p) {   // after any label edit
  const e = entryOf(p);
  retag(e);
  for (const a of Object.values(e.wrong_answers)) syncSteps(e, a);
  e.updated_at = nowIso();
  const done = isDone(p, e);
  if (done && !e.done) e.completed_at = nowIso();
  e.done = done;
  scheduleSave();
  renderProgress();
  renderStatus(p);
}
const doneCount = () => PROBLEMS.filter(p => ANN.problems[p.id]?.done).length;

// ------------------------------------------------------------------ the stopwatch (one per problem)
const watch = { running: false, since: 0, session: null, pid: null };
function shouldRun() { return !!ANN && !$("app").hidden && document.visibilityState === "visible" && document.hasFocus(); }
function checkpoint() {   // bring the open session and the problem's total up to now
  if (!watch.running) return;
  const e = ANN.problems[watch.pid];
  watch.session.seconds = Math.round((Date.now() - watch.since) / 100) / 10;
  watch.session.end = nowIso();
  e.seconds = Math.round(e.sessions.reduce((a, s) => a + s.seconds, 0) * 10) / 10;
  e.updated_at = nowIso();
}
function stopWatch() { if (watch.running) { checkpoint(); watch.running = false; watch.session = null; renderTimer(); } }
function startWatch() {
  if (watch.running || !shouldRun()) return;
  const p = PROBLEMS[cur], e = entryOf(p);
  watch.pid = p.id; watch.since = Date.now(); watch.running = true;
  watch.session = { start: nowIso(), end: nowIso(), seconds: 0 };
  e.sessions.push(watch.session);
  renderTimer();
}
function syncWatch() { if (shouldRun()) startWatch(); else { stopWatch(); scheduleSave(0); } }
function renderTimer() {
  const e = ANN && PROBLEMS[cur] ? ANN.problems[PROBLEMS[cur].id] : null;
  let s = e ? e.sessions.reduce((a, x) => a + (x === watch.session ? 0 : x.seconds), 0) : 0;
  if (watch.running) s += (Date.now() - watch.since) / 1000;
  const t = Math.floor(s);
  $("timer").textContent = `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
  $("timer-state").textContent = watch.running ? "" : "(paused)";
}

// ------------------------------------------------------------------ rendering
function renderProgress() {
  const d = doneCount(), n = PROBLEMS.length;
  $("done-count").textContent = d;
  $("total-count").textContent = n;
  $("bar-fill").style.width = `${(100 * d / n).toFixed(1)}%`;
  for (const sq of $("grid").children) {
    const p = PROBLEMS[Number(sq.dataset.k)], e = ANN.problems[p.id];
    sq.className = "sq" + (e?.done ? " done" : isStarted(e) ? " started" : "") + (Number(sq.dataset.k) === cur ? " current" : "");
  }
}
function renderStatus(p) {
  const e = ANN.problems[p.id], s = $("card-status");
  if (!s) return;
  const st = e?.done ? "done" : isStarted(e) ? "started" : "todo";
  s.className = "status " + st;
  s.textContent = e?.incomplete ? (p.wrong_answers.every(w => waComplete(e.wrong_answers[w.rank], e)) && hasTop(e) ? "incomplete question, labeled" : "incomplete question") : st === "done" ? "done" : st === "started" ? "started" : "not started";
  if (typeof onStatus === "function") onStatus(p, e);
  document.querySelectorAll(".wa").forEach(box => box.classList.toggle("complete", waComplete(e?.wrong_answers[box.dataset.rank], e)));
}

// "R1 Representing ×2 · P1 …": how many times each practice was chosen
function stepCounts(e) {
  const n = new Map();
  for (const st of e.steps) n.set(st.practice, (n.get(st.practice) || 0) + 1);
  return [...n].map(([name, k]) => `${name} ×${k}`).join(", ");
}
const tagBadge = st => el("span", { class: "tag", title: st.practice, text: st.tag });
const NOTE_HINT = "What this practice requires here (optional)";

function practiceSection(p, e, rerender) {
  const wrap = el("div");
  const chips = el("div", { class: "chips" });
  for (const name of NAMES) {
    chips.append(el("button", { type: "button", class: "chip", title: `Add ${name} (again, if it is used more than once)`,
      onclick: () => { e.steps.push({ id: newStepId(e), practice: name, note: "" }); changed(p); rerender(); } },
      "+ " + name + " ", el("span", { class: "abbr", text: ABBR[name] })));
  }
  const list = el("ol", { class: "order" });
  e.steps.forEach((st, i) => {
    const move = d => { const j = i + d; [e.steps[i], e.steps[j]] = [e.steps[j], e.steps[i]]; changed(p); rerender(); };
    list.append(el("li", {},
      el("div", { class: "step-head" },
        tagBadge(st),
        el("span", { class: "pname", text: st.practice }),
        el("button", { type: "button", title: "earlier", "aria-label": `Move ${st.tag} earlier`, disabled: i === 0, text: "↑", onclick: () => move(-1) }),
        el("button", { type: "button", title: "later", "aria-label": `Move ${st.tag} later`, disabled: i === e.steps.length - 1, text: "↓", onclick: () => move(1) }),
        el("button", { type: "button", title: "remove", "aria-label": `Remove ${st.tag}`, text: "✕",
          onclick: () => { e.steps.splice(i, 1); changed(p); rerender(); } })),
      el("input", { type: "text", class: "note", value: st.note || "", placeholder: NOTE_HINT, "aria-label": `${st.tag} ${st.practice}: what it requires`, maxlength: "500",
        oninput: ev => { st.note = ev.target.value; changed(p); document.querySelectorAll(`[data-note="${st.id}"]`).forEach(x => { x.textContent = st.note ? "— " + st.note : ""; }); } })));
  });
  wrap.append(
    el("h3", { class: "sec" }, "1. Practices a student needs, in the order they use them ", el("span", { class: "req", text: "(required)" })),
    el("p", { class: "hint", text: "Add each practice the problem needs, in the order a student uses them while solving. A practice used more than once is added again (R1, R2, …). Next to each one you can write what it requires here." + (gradeOf(p) ? ` Descriptors for grade ${gradeOf(p).grade} (this problem) are open at the bottom of the card.` : "") }),
    tieRules(), chips, e.steps.length ? list : el("p", { class: "empty", text: "No practice added yet." }));

  const radios = el("div", { class: "radios top-list" });
  for (const st of e.steps) {
    const id = `top-${st.id}`;
    radios.append(el("label", { for: id },
      el("input", { type: "radio", name: "top", id, checked: e.top_step === st.id, onchange: () => { e.top_step = st.id; changed(p); } }),
      tagBadge(st), el("span", { text: st.practice }), el("span", { class: "small", "data-note": st.id, text: st.note ? "— " + st.note : "" })));
  }
  wrap.append(
    el("h3", { class: "sec" }, "2. Top practice ", el("span", { class: "req", text: "(required)" })),
    el("p", { class: "hint", text: "The practice step where the problem's difficulty lies." }),
    ...(e.steps.length ? [el("p", { class: "sequence" }, el("b", { text: "Order: " }), e.sequence, el("span", { class: "small", text: `  (${e.steps.length} step${e.steps.length > 1 ? "s" : ""}: ${stepCounts(e)})` })), radios]
                       : [el("p", { class: "empty", text: "Add practices above first." })]));
  return wrap;
}

function wrongAnswerBox(p, e, w) {
  const a = e.wrong_answers[w.rank] ||= { error_type: "", practice_steps: [] };
  Object.assign(a, { wrong_answer: w.text, letters: w.letters, students: w.students, students_without_help: w.students_without_help });
  syncSteps(e, a);
  const answer = el("span", { class: "wa-answer" });
  if (w.letters) {
    answer.append(`${w.letters}  `);
    w.option_html.forEach((h, i) => { if (i) answer.append(" ; "); answer.append(cleanHTML(h)); });
  } else answer.append(`“${w.text}”`);
  const box = el("div", { class: "wa", "data-rank": String(w.rank) });
  const share = Number.isFinite(w.share) ? `, ${Math.round(100 * w.share)}% of the wrong answers` : "";
  box.append(el("div", { class: "wa-head" }, el("span", { class: "small", text: `Wrong answer ${w.rank}` }), answer,
                el("span", { class: "small", text: `given by ${w.students} students${share}; ${w.students_without_help} of them without a hint or seeing the answer` })));

  // for a practice error: each practice of the problem, in order, with what happened at it
  const steps = el("div", { class: "wa-row" });
  const warn = el("p", { class: "step-warn", text: "No practice is marked incorrectly done." });
  const renderSteps = () => {
    steps.innerHTML = "";
    steps.hidden = a.error_type !== "practice";
    if (steps.hidden) return;
    steps.append(el("span", { text: "Each practice, in order" }));
    if (!e.steps.length) { steps.append(el("p", { class: "empty", text: "Add the problem's practices in section 1 first." })); return; }
    const table = el("div", { class: "steps" });
    a.practice_steps.forEach((s, i) => {
      const radios = el("div", { class: "radios" });
      for (const [value, label] of STEP_STATUS) {
        const id = `st-${w.rank}-${i}-${value}`;
        radios.append(el("label", { for: id }, el("input", { type: "radio", name: `st-${w.rank}-${i}`, id, checked: s.status === value,
          onchange: () => { s.status = value; warn.hidden = !showWarn(); changed(p); } }), label));
      }
      const st = e.steps[i];
      table.append(el("div", { class: "step" }, el("span", { class: "step-name" }, tagBadge(st), " " + st.practice,
        st.note ? el("span", { class: "small step-note", "data-note": st.id, text: "— " + st.note }) : el("span", { class: "small step-note", "data-note": st.id })), radios));
    });
    steps.append(table, warn);
    warn.hidden = !showWarn();
  };
  const showWarn = () => a.practice_steps.length > 0 && a.practice_steps.every(s => s.status) && !a.practice_steps.some(s => s.status === "incorrect");
  const radios = el("div", { class: "radios" });
  for (const [value, label] of ERROR_TYPES) {
    const id = `et-${w.rank}-${value}`;
    radios.append(el("label", { for: id }, el("input", { type: "radio", name: `et-${w.rank}`, id, checked: a.error_type === value,
      onchange: () => { a.error_type = value; syncSteps(e, a); renderSteps(); changed(p); } }), label));
  }
  box.append(el("div", { class: "wa-row" }, el("span", { text: "Kind of error" }), radios), steps);
  renderSteps();
  return box;
}

// a question as the student sees it, and its correct answer (also for the earlier parts of a longer question)
function questionView(p) {
  const prob = el("div", { class: "problem" });
  prob.append(cleanHTML(p.body));
  if (p.options.length) {
    prob.append(el("p", { class: "small", text: p.type.includes("select all") ? "Choices (select all that apply)" : "Choices" }));
    p.options.forEach((o, j) => prob.append(el("div", { class: "choice" }, el("span", { class: "letter", text: String.fromCharCode(65 + j) + ")" }), el("div", {}, cleanHTML(o)))));
  } else if (p.type === "Order / Sort" && p.fill_options.trim()) {
    prob.append(el("p", { class: "small", text: "Items to order" }), el("div", {}, cleanHTML(p.fill_options)));
  } else if ((p.answer_type || "").includes("Drop Down") && p.fill_options.trim()) {
    prob.append(el("p", { class: "small", text: "Dropdown options" }), el("div", {}, cleanHTML(p.fill_options.split("</p>,").join("</p>"))));
  }
  const out = [prob];
  if (p.correct.trim()) {
    const c = el("div", { class: "correct" }, el("b", { text: "Correct answer: " }), p.correct_letters ? `${p.correct_letters} — ` : "");
    c.append(cleanHTML(p.correct.split("||").join("<br>")));
    out.push(c);
  }
  return out;
}
// a later part of a longer question: its earlier parts, for context
function earlierParts(p) {
  if (!(p.part > 1)) return [];
  const gone = p.missing_parts, list = gone.length > 2 && gone.every((x, i) => !i || x === gone[i - 1] + 1) ? `${gone[0]}–${gone.at(-1)}` : new Intl.ListFormat("en").format(gone.map(String));
  const missing = gone.length ? ` Part${gone.length > 1 ? "s" : ""} ${list} ${gone.length > 1 ? "are" : "is"} not available.` : "";
  if (!p.earlier.length) return [el("p", { class: "hint part-note", text: `This is part ${p.part} of a longer question.${missing}` })];
  const box = el("section", { class: "earlier" },
    el("h3", { text: "Earlier in this question" }),
    el("p", { class: "hint", text: `For context only: do not label ${p.earlier.length > 1 ? "these" : "this"}.${missing}` }));
  for (const q of p.earlier) box.append(el("div", { class: "earlier-part" }, el("h4", { text: `Part ${q.part}` }), ...questionView(q)));
  return [box, el("h3", { class: "this-part", text: `Part ${p.part}: label this one` })];
}
function incompleteBox(p, e) {
  const box = el("label", { class: "incomplete" + (e.incomplete ? " on" : ""), for: "incomplete" },
    el("input", { type: "checkbox", id: "incomplete", checked: !!e.incomplete,
                  onchange: ev => { e.incomplete = ev.target.checked; box.classList.toggle("on", e.incomplete); changed(p); } }),
    el("span", {}, el("b", { text: "Incomplete question" }),
       " — part of it is missing, so you can't fully tell what it asks. It then counts as done, but please still label what you can below. If just a picture is missing, guess what it shows and don't tick this."));
  return box;
}

function renderCard() {
  const p = PROBLEMS[cur], e = entryOf(p);
  const card = $("card");
  card.innerHTML = "";
  card.append(
    el("h2", {}, `Problem ${p.card} of ${PROBLEMS.length}`, el("span", { id: "card-status", class: "status" })),
    el("div", { class: "meta", text: [`problem ${p.id}`, p.type, p.answer_type, p.skills.map(s => `${s.code} ${s.name}`).join("; ")].filter(Boolean).join(" · ") }));
  card.append(...earlierParts(p), ...questionView(p));
  const labels = el("div");
  const rerender = () => { labels.innerHTML = ""; fill(); renderStatus(p); };
  const fill = () => {
    labels.append(incompleteBox(p, e));
    labels.append(practiceSection(p, e, rerender));
    labels.append(el("h3", { class: "sec" }, `3. Common wrong answers (${p.wrong_answers.length}) `,
      el("span", { class: "req", text: p.wrong_answers.length ? "(required: a kind of error for each)" : "" })));
    if (!p.wrong_answers.length) labels.append(el("p", { class: "empty", text: "This problem has no common wrong answer to diagnose." }));
    else {
      labels.append(el("p", { class: "hint", text: "Every wrong answer that more than 2 students gave, with or without help, most common first. For a practice error, mark each step of section 1, in order: correctly done, incorrectly done, did not reach, or can't tell." }));
      for (const w of p.wrong_answers) labels.append(wrongAnswerBox(p, e, w));
    }
  };
  fill();
  card.append(labels, defsPanel(p));
  renderStatus(p);
  $("position").textContent = `${cur + 1} / ${PROBLEMS.length}`;
  $("prev").disabled = cur === 0;
  $("next").disabled = cur === PROBLEMS.length - 1;
  renderProgress();
  renderTimer();
}

// the rules to break ties between practices (TIE_RULES in practices.js), folded
function tieRules(open = false) {
  return el("details", { class: "ties", open }, el("summary", { text: "Rules to break ties between practices" }),
    el("ol", {}, ...TIE_RULES.map(r => el("li", { text: r }))));
}
// the problem's grade: that of its primary skill (e.g. 7.RP.A.3 is grade 7; high-school codes count as grade 12)
function gradeOf(p) {
  const code = p.primary_skill || p.skills[0]?.code || "";
  const g = /^HS/i.test(code) ? 12 : parseInt(code, 10);
  return Number.isFinite(g) ? { grade: g, code } : null;
}
// which of a practice's bands ([heading, descriptors, lowest, highest]) to open for a grade: the band that covers it, or,
// when the practice's bands leave that grade out, the nearest band (both neighbours when they are equally near)
function bandsFor(pr, g) {
  if (g == null) return { open: [], gap: false };
  const dist = pr.bands.map(b => g < b[2] ? b[2] - g : g > b[3] ? g - b[3] : 0);
  const best = Math.min(...dist);
  return { open: pr.bands.filter((_, i) => dist[i] === best).map(b => b[0]), gap: best > 0 };
}
function defsPanel(p) {
  const g = gradeOf(p);
  const dl = el("dl", { class: "defs" });
  for (const pr of PRACTICES) {
    const { open, gap } = bandsFor(pr, g?.grade);
    dl.append(el("dt", { text: `${pr.name} (${pr.abbr})` }), el("dd", {}, pr.def,
      gap ? el("p", { class: "hint gap-note", text: `This practice has no band for grade ${g.grade}; the nearest ${open.length > 1 ? "bands are" : "band is"} open.` }) : null,
      ...pr.bands.map(([band, ds]) => el("details", { class: "band" + (open.includes(band) ? " this" : ""), open: open.includes(band) },
        el("summary", {}, `${band} descriptors`, open.includes(band) ? el("span", { class: "small", text: gap ? " — nearest to this problem" : " — this problem" }) : null),
        el("ul", {}, ...ds.map(d => el("li", { text: d })))))));
  }
  return el("details", { class: "panel", style: "padding:0;margin:18px 0 0" },
    el("summary", { text: `The ${PRACTICES.length === 7 ? "seven" : PRACTICES.length} practices: definitions and descriptors${g ? ` (grade ${g.grade} bands open)` : ""}` }),
    el("p", { class: "hint band-note", text: g ? `This problem is grade ${g.grade} (${g.code}). Each practice's grade bands are its own; the band that covers grade ${g.grade} is open and the others are folded.` : "Each practice's grade bands are its own." }),
    dl, tieRules(true));
}

function go(k) {
  if (k < 0 || k >= PROBLEMS.length || k === cur && $("card").childElementCount) return;
  stopWatch();
  scheduleSave(0);
  cur = k;
  renderCard();
  window.scrollTo({ top: 0 });
  startWatch();
}
function nextUnfinished() {
  for (let d = 1; d <= PROBLEMS.length; d++) { const k = (cur + d) % PROBLEMS.length; if (!ANN.problems[PROBLEMS[k].id]?.done) return go(k); }
}
function goFirstUnfinished() {
  const first = PROBLEMS.findIndex(p => !ANN.problems[p.id]?.done);
  cur = -1;
  go(first < 0 ? 0 : first);
}

// ------------------------------------------------------------------ the page
// the same rule as the server's fileName()
const toFileName = name => String(name || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9_\- ]+/g, "")
  .trim().replace(/\s+/g, "_").toLowerCase().slice(0, 40);

function alignLabels() {
  // labels belong to the answer, not to its place in the list: if the list changed since they were saved, move each to
  // its answer's current place (labels of an answer no longer listed are dropped) and check again which cards are done
  for (const p of PROBLEMS) {
    const e = ANN.problems[p.id];
    if (!e) continue;
    const before = JSON.stringify([e.wrong_answers, !!e.done, e.steps]);
    migrate(e);
    const saved = Object.values(e.wrong_answers || {}), now = {};
    for (const w of p.wrong_answers) {
      const a = saved.find(x => x.wrong_answer === w.text);
      if (a) now[w.rank] = a;
    }
    e.wrong_answers = now;
    e.done = isDone(p, e);
    if (!e.done) e.completed_at = null;
    if (JSON.stringify([e.wrong_answers, e.done, e.steps]) !== before) e.updated_at = nowIso();
  }
}

function wirePage() {
  const grid = $("grid");
  PROBLEMS.forEach((p, k) => grid.append(el("button", { type: "button", class: "sq", "data-k": String(k), title: `Problem ${p.card}: ${p.type}`, "aria-label": `Go to problem ${p.card}`, onclick: () => go(k) })));
  $("prev").addEventListener("click", () => go(cur - 1));
  $("next").addEventListener("click", () => go(cur + 1));
  $("next-todo").addEventListener("click", nextUnfinished);
  document.addEventListener("keydown", ev => {
    if ($("app").hidden || ev.altKey || ev.ctrlKey || ev.metaKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "")) return;
    if (ev.key === "ArrowRight") go(cur + 1); else if (ev.key === "ArrowLeft") go(cur - 1);
  });
  document.addEventListener("visibilitychange", () => { syncWatch(); if (document.visibilityState === "hidden") saveOnLeave(); });
  window.addEventListener("focus", syncWatch);
  window.addEventListener("blur", syncWatch);
  window.addEventListener("pagehide", saveOnLeave);
  setInterval(renderTimer, 1000);
  setInterval(() => { if (watch.running) scheduleSave(0); }, CHECKPOINT_EVERY);
}
