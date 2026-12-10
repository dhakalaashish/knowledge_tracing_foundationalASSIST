// FoundationalASSIST practice labeling: the page.
// One card per problem. The labeler records the practices in order, the top practice, and for every common wrong
// answer the kind of error (practice error / guess / not applicable / can't tell); for a practice error, what happened at
// each of the problem's practices, in order (correctly done / incorrectly done / did not reach / can't tell). Each problem has its own stopwatch, which runs only while its card is on screen and the window is
// visible and focused. Everything is saved automatically to the server (annotations/<name>_annotations.json), with a
// copy in this browser in case the server cannot be reached.
"use strict";

const NAMES = PRACTICES.map(p => p.name);
const ERROR_TYPES = [
  ["practice", "Practice error"],
  ["guess", "Guess"],
  ["not_applicable", "Not applicable"],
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
function entryOf(p, create = true) {
  let e = ANN.problems[p.id];
  if (!e && create) {
    e = ANN.problems[p.id] = { card: p.card, practices_order: [], top_practice: "", wrong_answers: {}, done: false,
                               seconds: 0, sessions: [], first_opened: nowIso(), completed_at: null, updated_at: nowIso() };
  }
  return e;
}
// a practice error's steps follow the problem's practices, in their order; a status is kept per practice name
function syncSteps(e, a) {
  if (a.error_type !== "practice") { a.practice_steps = []; return; }
  const old = a.practice_steps || [];
  // keep the same step objects (the page's radio buttons write to them)
  a.practice_steps = e.practices_order.map(name => old.find(s => s.practice === name) || { practice: name, status: "" });
}
function waComplete(w, e) {
  if (!w || !w.error_type) return false;
  if (w.error_type === "practice")
    return !!e && e.practices_order.length > 0 && e.practices_order.every(name => w.practice_steps?.find(s => s.practice === name)?.status);
  return true;
}
function isDone(p, e) {
  if (!e || !e.practices_order.length || !e.top_practice || !e.practices_order.includes(e.top_practice)) return false;
  return p.wrong_answers.every(w => waComplete(e.wrong_answers[w.rank], e));
}
function isStarted(e) {
  return !!e && (e.practices_order.length > 0 || !!e.top_practice || Object.values(e.wrong_answers).some(w => w.error_type));
}
function changed(p) {   // after any label edit
  const e = entryOf(p);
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
  const e = PROBLEMS.length && ANN ? ANN.problems[PROBLEMS[cur].id] : null;
  let s = e ? e.sessions.reduce((a, x) => a + (x === watch.session ? 0 : x.seconds), 0) : 0;
  if (watch.running) s += (Date.now() - watch.since) / 1000;
  const t = Math.floor(s);
  $("timer").textContent = `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
  $("timer-state").textContent = watch.running ? "" : "(paused)";
}

// ------------------------------------------------------------------ saving
let saveTimer = null, saving = false, again = false;
const backupKey = () => `practice-labeling:${ME.file_name}`;
function snapshot() { checkpoint(); ANN.updated = nowIso(); ANN.last_card = cur + 1; return JSON.stringify(ANN); }
function setSaveStatus(text, bad = false) { const s = $("save-status"); s.textContent = text; s.className = bad ? "error" : ""; }
function scheduleSave(delay = SAVE_DELAY) { clearTimeout(saveTimer); saveTimer = setTimeout(save, delay); }
async function save() {
  if (!ME) return;
  if (saving) { again = true; return; }
  saving = true;
  const body = snapshot();
  try { localStorage.setItem(backupKey(), body); } catch { /* a full or blocked localStorage only loses the backup */ }
  try {
    setSaveStatus("Saving…");
    const r = await fetch(`/api/annotations/${ME.file_name}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body });
    if (r.status === 410) {   // this labeler's labels were deleted meanwhile: stop saving them
      try { localStorage.removeItem(backupKey()); } catch { /* optional */ }
      stopWatch(); ME = null;
      setSaveStatus("These labels were deleted on the server and are no longer saved. Use “switch labeler”.", true);
      return;
    }
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    setSaveStatus(`Saved ${new Date().toLocaleTimeString()}`);
  } catch (e) {
    setSaveStatus(`Not saved (${e.message || "no connection"}): retrying`, true);
    scheduleSave(RETRY_EVERY);
  } finally {
    saving = false;
    if (again) { again = false; scheduleSave(0); }
  }
}
function saveOnLeave() {
  if (!ME) return;
  const body = snapshot();
  try { localStorage.setItem(backupKey(), body); } catch { /* backup only */ }
  navigator.sendBeacon(`/api/annotations/${ME.file_name}`, new Blob([body], { type: "application/json" }));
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
  s.textContent = st === "done" ? "done" : st === "started" ? "started" : "not started";
  document.querySelectorAll(".wa").forEach(box => box.classList.toggle("complete", waComplete(e?.wrong_answers[box.dataset.rank], e)));
}

function practiceSection(p, e, rerender) {
  const wrap = el("div");
  const chips = el("div", { class: "chips" });
  for (const name of NAMES) {
    chips.append(el("button", { type: "button", class: "chip", disabled: e.practices_order.includes(name), text: "+ " + name,
      onclick: () => { e.practices_order.push(name); changed(p); rerender(); } }));
  }
  const list = el("ol", { class: "order" });
  e.practices_order.forEach((name, i) => {
    const move = d => { const j = i + d; [e.practices_order[i], e.practices_order[j]] = [e.practices_order[j], e.practices_order[i]]; changed(p); rerender(); };
    list.append(el("li", {},
      el("span", { class: "pname", text: name }),
      el("button", { type: "button", title: "earlier", "aria-label": `Move ${name} earlier`, disabled: i === 0, text: "↑", onclick: () => move(-1) }),
      el("button", { type: "button", title: "later", "aria-label": `Move ${name} later`, disabled: i === e.practices_order.length - 1, text: "↓", onclick: () => move(1) }),
      el("button", { type: "button", title: "remove", "aria-label": `Remove ${name}`, text: "✕",
        onclick: () => { e.practices_order.splice(i, 1); if (e.top_practice === name) e.top_practice = ""; changed(p); rerender(); } })));
  });
  wrap.append(
    el("h3", { class: "sec" }, "1. Practices a student needs, in the order they use them ", el("span", { class: "req", text: "(required)" })),
    el("p", { class: "hint", text: "Add each practice the problem needs; put them in the order a student uses them while solving." }),
    chips, e.practices_order.length ? list : el("p", { class: "empty", text: "No practice added yet." }));

  const radios = el("div", { class: "radios" });
  for (const name of e.practices_order) {
    const id = `top-${name.replace(/\W/g, "")}`;
    radios.append(el("label", { for: id },
      el("input", { type: "radio", name: "top", id, checked: e.top_practice === name, onchange: () => { e.top_practice = name; changed(p); } }), name));
  }
  wrap.append(
    el("h3", { class: "sec" }, "2. Top practice ", el("span", { class: "req", text: "(required)" })),
    el("p", { class: "hint", text: "The practice step where the problem's difficulty lies." }),
    e.practices_order.length ? radios : el("p", { class: "empty", text: "Add practices above first." }));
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
    if (!e.practices_order.length) { steps.append(el("p", { class: "empty", text: "Add the problem's practices in section 1 first." })); return; }
    const table = el("div", { class: "steps" });
    a.practice_steps.forEach((s, i) => {
      const radios = el("div", { class: "radios" });
      for (const [value, label] of STEP_STATUS) {
        const id = `st-${w.rank}-${i}-${value}`;
        radios.append(el("label", { for: id }, el("input", { type: "radio", name: `st-${w.rank}-${i}`, id, checked: s.status === value,
          onchange: () => { s.status = value; warn.hidden = !showWarn(); changed(p); } }), label));
      }
      table.append(el("div", { class: "step" }, el("span", { class: "step-name", text: `${i + 1}. ${s.practice}` }), radios));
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

function renderCard() {
  const p = PROBLEMS[cur], e = entryOf(p);
  const card = $("card");
  card.innerHTML = "";
  card.append(
    el("h2", {}, `Problem ${p.card} of ${PROBLEMS.length}`, el("span", { id: "card-status", class: "status" })),
    el("div", { class: "meta", text: [`problem ${p.id}`, p.type, p.answer_type, p.skills.map(s => `${s.code} ${s.name}`).join("; ")].filter(Boolean).join(" · ") }));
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
  card.append(prob);
  if (p.correct.trim()) {
    const c = el("div", { class: "correct" }, el("b", { text: "Correct answer: " }), p.correct_letters ? `${p.correct_letters} — ` : "");
    c.append(cleanHTML(p.correct.split("||").join("<br>")));
    card.append(c);
  }
  const labels = el("div");
  const rerender = () => { labels.innerHTML = ""; fill(); renderStatus(p); };
  const fill = () => {
    labels.append(practiceSection(p, e, rerender));
    labels.append(el("h3", { class: "sec" }, `3. Common wrong answers (${p.wrong_answers.length}) `,
      el("span", { class: "req", text: p.wrong_answers.length ? "(required: a kind of error for each)" : "" })));
    if (!p.wrong_answers.length) labels.append(el("p", { class: "empty", text: "This problem has no common wrong answer to diagnose." }));
    else {
      labels.append(el("p", { class: "hint", text: "Every wrong answer that more than 2 students gave, with or without help, most common first. For a practice error, mark each of the problem's practices, in order: correctly done, incorrectly done, did not reach, or can't tell." }));
      for (const w of p.wrong_answers) labels.append(wrongAnswerBox(p, e, w));
    }
  };
  fill();
  card.append(labels, defsPanel());
  renderStatus(p);
  $("position").textContent = `${cur + 1} / ${PROBLEMS.length}`;
  $("prev").disabled = cur === 0;
  $("next").disabled = cur === PROBLEMS.length - 1;
  renderProgress();
  renderTimer();
}

let defsCache = null;
function defsPanel() {
  if (!defsCache) {
    const dl = el("dl", { class: "defs" });
    for (const pr of PRACTICES) dl.append(el("dt", { text: pr.name }), el("dd", {}, pr.def, el("ul", {}, ...pr.desc.map(d => el("li", { text: d })))));
    defsCache = el("details", { class: "panel", style: "padding:0;margin:18px 0 0" }, el("summary", { text: "The six practices: definitions and descriptors" }), dl);
  }
  return defsCache;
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

// ------------------------------------------------------------------ start
const NEW = "__new__";
const LAST_NAME = "practice-labeling:last-file";
// the same rule as the server's fileName()
const toFileName = name => String(name || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9_\- ]+/g, "")
  .trim().replace(/\s+/g, "_").toLowerCase().slice(0, 40);

// the "Who is labeling?" menu: every labeler's name (names only), then "New labeler"
async function loadLabelers() {
  const sel = $("labeler");
  let list = [];
  let reached = false;
  try { const r = await fetch("/api/labelers", { cache: "no-store" }); if (r.ok) { list = await r.json(); reached = true; } } catch { /* server unreachable: only "New labeler" */ }
  // this browser's copies of labelers that no longer exist (deleted): thrown away, so their labels never come back
  if (reached) try {
    const live = new Set(list.map(l => l.file_name));
    for (const k of Object.keys(localStorage))
      if (k.startsWith("practice-labeling:") && k !== LAST_NAME
          && !live.has(k.slice("practice-labeling:".length))) localStorage.removeItem(k);
  } catch { /* optional */ }
  let last = "";
  try { last = localStorage.getItem(LAST_NAME) || ""; } catch { /* optional */ }
  sel.innerHTML = "";
  if (list.length) sel.append(el("option", { value: "", disabled: "" }, "Choose your name…"));
  for (const l of list) sel.append(el("option", { value: l.file_name, "data-name": l.name }, l.name));
  sel.append(el("option", { value: NEW }, "+ New labeler"));
  sel.value = list.some(l => l.file_name === last) ? last : (list.length ? "" : NEW);
  loginChanged();
  // "Delete a labeler's labels"
  const del = $("del-labeler");
  del.innerHTML = "";
  del.append(el("option", { value: "" }, "Choose a labeler…"), ...list.map(l => el("option", { value: l.file_name, "data-name": l.name }, l.name)));
  $("delete-box").hidden = !list.length;
  delReset();
}
function delReset() { $("del-confirm").hidden = true; $("del-typed").value = ""; $("del-go").disabled = true; }
function delAsk() {
  const opt = $("del-labeler").selectedOptions[0];
  $("del-msg").hidden = true;
  if (!opt || !opt.value) return;
  $("del-who").textContent = opt.dataset.name;
  $("del-confirm").hidden = false;
  $("del-typed").value = "";
  $("del-go").disabled = true;
  $("del-typed").focus();
}
async function delGo() {
  const opt = $("del-labeler").selectedOptions[0];
  if (!opt || !opt.value || $("del-typed").value.trim() !== opt.dataset.name) return;
  const file = opt.value, name = opt.dataset.name;
  $("del-go").disabled = true;
  let msg;
  try {
    const r = await fetch(`/api/annotations/${file}`, { method: "DELETE" });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || r.statusText);
    try { localStorage.removeItem(`practice-labeling:${file}`); } catch { /* optional */ }
    msg = `Deleted ${name}'s labels.`;
  } catch (e) { msg = `Not deleted: ${e.message || "no connection"}`; }
  await loadLabelers();
  $("del-msg").textContent = msg;
  $("del-msg").hidden = false;
}
function loginChanged() {
  const isNew = $("labeler").value === NEW;
  $("new-row").hidden = !isNew;
  $("name").required = isNew;
  $("file-preview").textContent = (isNew ? toFileName($("name").value) : $("labeler").value) || "name";
  if (isNew && document.activeElement === $("labeler")) $("name").focus();
}

async function begin(name, create = false) {
  const r = await fetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, create }) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || "The server did not accept the name.");
  ME = { name: data.name, file_name: data.file_name };
  ANN = data.annotations;
  ANN.problems ||= {};
  // a copy in this browser that is newer than the server's (e.g. saved while offline): merge it in, problem by problem
  try {
    const local = JSON.parse(localStorage.getItem(backupKey()) || "null");
    // only a copy of this very file (not of one that was deleted, nor of the old format)
    if (local && local.problems && local.created === ANN.created) for (const [pid, entry] of Object.entries(local.problems)) {
      const old = ANN.problems[pid];
      if (!old || String(entry.updated_at || "") > String(old.updated_at || "")) ANN.problems[pid] = entry;
    }
    else if (local) localStorage.removeItem(backupKey());   // a copy of a deleted file under the same name
  } catch { /* no usable backup */ }
  // labels belong to the answer, not to its place in the list: if the list changed since they were saved, move each to
  // its answer's current place (labels of an answer no longer listed are dropped) and check again which cards are done
  for (const p of PROBLEMS) {
    const e = ANN.problems[p.id];
    if (!e) continue;
    const saved = Object.values(e.wrong_answers || {}), now = {};
    for (const w of p.wrong_answers) {
      const a = saved.find(x => x.wrong_answer === w.text);
      if (a) now[w.rank] = a;
    }
    e.wrong_answers = now;
    e.done = isDone(p, e);
    if (!e.done) e.completed_at = null;
  }
  try { localStorage.setItem(LAST_NAME, ME.file_name); } catch { /* optional */ }
  $("who").textContent = ME.name;
  $("download").href = `/api/annotations/${ME.file_name}`;
  $("download").setAttribute("download", `${ME.file_name}_annotations.json`);
  $("login").hidden = true;
  $("app").hidden = false;
  const firstOpen = PROBLEMS.findIndex(p => !ANN.problems[p.id]?.done);
  cur = -1;
  go(firstOpen < 0 ? 0 : firstOpen);
  setSaveStatus(data.exists ? `Welcome back: ${doneCount()} of ${PROBLEMS.length} done` : `New labeler: your labels are saved to ${ME.file_name}_annotations.json`);
  if (data.exists) scheduleSave(0);
}

async function main() {
  const r = await fetch("/data/problems.json");
  const data = await r.json();
  PROBLEMS = data.problems;
  META = data.meta;
  const grid = $("grid");
  PROBLEMS.forEach((p, k) => grid.append(el("button", { type: "button", class: "sq", "data-k": String(k), title: `Problem ${p.card}: ${p.type}`, "aria-label": `Go to problem ${p.card}`, onclick: () => go(k) })));
  $("labeler").addEventListener("change", loginChanged);
  $("del-labeler").addEventListener("change", () => { delReset(); $("del-msg").hidden = true; });
  $("del-ask").addEventListener("click", delAsk);
  $("del-cancel").addEventListener("click", delReset);
  $("del-typed").addEventListener("input", () => { $("del-go").disabled = $("del-typed").value.trim() !== $("del-labeler").selectedOptions[0]?.dataset.name; });
  $("del-go").addEventListener("click", delGo);
  $("name").addEventListener("input", loginChanged);
  $("login-form").addEventListener("submit", async ev => {
    ev.preventDefault();
    $("login-error").hidden = true;
    const sel = $("labeler");
    try {
      if (sel.value === NEW) await begin($("name").value.trim(), true);
      else if (sel.value) await begin(sel.selectedOptions[0].dataset.name || sel.value);
      else throw new Error("Choose your name, or + New labeler.");
    } catch (e) { $("login-error").textContent = e.message; $("login-error").hidden = false; }
  });
  await loadLabelers();
  $("prev").addEventListener("click", () => go(cur - 1));
  $("next").addEventListener("click", () => go(cur + 1));
  $("next-todo").addEventListener("click", nextUnfinished);
  $("switch").addEventListener("click", async () => {
    stopWatch(); await save(); ME = null; ANN = null; $("app").hidden = true; $("login").hidden = false; $("card").innerHTML = ""; $("name").value = ""; await loadLabelers();
  });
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
main();
