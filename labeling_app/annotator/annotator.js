// The annotator's page: one HTML file, opened by double-clicking (no server, no internet). Labels are saved in this
// browser as they are made; at the end the annotator downloads <name>_annotations.json and emails it to Aashish. The cards
// are in ../public/labeling.js; build_annotator.js puts everything in one file, with PROBLEM_DATA and SAMPLE.
"use strict";

const SCHEMA = 3;   // as src/core.js; files of schema 2 are read too (labeling.js migrate() converts their labels)
const readable = a => a.schema === SCHEMA || a.schema === 2;
const KEY = "practice-annotator:";
const isFile = f => /^[a-z0-9_\-]{1,40}$/.test(f);

function readSaved(file) {
  try {
    const a = JSON.parse(localStorage.getItem(KEY + file) || "null");
    return a && a.problems && readable(a) ? a : null;
  } catch { return null; }
}
function savedLabelers() {
  const out = [];
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(KEY) && isFile(k.slice(KEY.length))) { const a = readSaved(k.slice(KEY.length)); if (a) out.push(a); }
  } catch { /* storage is blocked: reported when labeling starts */ }
  return out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
}

// ------------------------------------------------------------------ saving
let saveTimer = null;
function setSaveStatus(text, bad = false) { const s = $("save-status"); s.textContent = text; s.className = bad ? "error" : ""; }
function scheduleSave(delay = SAVE_DELAY) { clearTimeout(saveTimer); saveTimer = setTimeout(save, delay); }
function save() {
  if (!ME) return false;
  checkpoint();
  // the same page open twice: keep the newest labels of each problem (but not under the card being edited)
  const other = readSaved(ME.file_name), open = PROBLEMS[cur]?.id;
  if (other && other.created === ANN.created) for (const [pid, e] of Object.entries(other.problems))
    if (pid !== String(open) && (!ANN.problems[pid] || String(e.updated_at) > String(ANN.problems[pid].updated_at))) ANN.problems[pid] = e;
  ANN.updated = nowIso();
  ANN.last_card = cur + 1;
  try {
    localStorage.setItem(KEY + ME.file_name, JSON.stringify(ANN));
    setSaveStatus(`Saved on this computer ${new Date().toLocaleTimeString()}`);
    return true;
  } catch {
    setSaveStatus("Not saved: this browser blocks saving. Download your labels now, and continue in Chrome or Edge.", true);
    return false;
  }
}
const saveOnLeave = save;

function download() {
  stopWatch();
  save();
  const name = `${ME.file_name}_annotations.json`, d = doneCount(), n = PROBLEMS.length;
  const url = URL.createObjectURL(new Blob([JSON.stringify(ANN, null, 1)], { type: "application/json" }));
  const a = el("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  $("dl-file").textContent = name;
  $("dl-part").hidden = d === n;
  $("dl-part").textContent = `You have finished ${d} of ${n} problems. If you are going to label more, keep this copy safe, and email Aashish when all ${n} are done.`;
  if (!$("downloaded").open) $("downloaded").showModal();
}

// ------------------------------------------------------------------ what is left to do on this card
function leftToDo(p, e) {
  const out = [];
  if (!e.steps.length) out.push("choose the practices");
  else if (!hasTop(e)) out.push("choose the top practice");
  const wrong = p.wrong_answers.filter(w => !waComplete(e.wrong_answers[w.rank], e)).map(w => w.rank);
  if (wrong.length) out.push(wrong.length > 6 ? `label ${wrong.length} wrong answers` : `label wrong answer${wrong.length > 1 ? "s" : ""} ${wrong.join(", ")}`);
  return out;
}
function onStatus(p, e) {
  const all = doneCount() === PROBLEMS.length, done = !!e?.done;
  document.querySelector(".guide").classList.toggle("ok", all || done);
  $("guide-text").textContent = all ? `All ${PROBLEMS.length} problems are done!` : e?.incomplete ? "Marked as an incomplete question (done). Label what you can, then go on." : done ? "This problem is done." : `Still to do: ${leftToDo(p, e).join("; ")}.`;
  $("guide-go").textContent = all ? "Finish" : done ? "Next problem →" : "Skip for now →";
}
function guideGo() {
  if (doneCount() === PROBLEMS.length) return finish();
  nextUnfinished();
}

// ------------------------------------------------------------------ the pages
function show(id) { for (const x of ["login", "app", "finish"]) $(x).hidden = x !== id; window.scrollTo({ top: 0 }); }

function startPage() {
  stopWatch();
  if (ME) save();
  clearTimeout(saveTimer);
  ME = ANN = null;
  const list = savedLabelers();
  $("saved-box").hidden = !list.length;
  $("saved-list").replaceChildren(...list.map(a => {
    const d = PROBLEMS.filter(p => a.problems[p.id]?.done).length;
    return el("button", { type: "button", text: `Continue as ${a.labeler} (${d} of ${PROBLEMS.length} done)`, onclick: () => begin(readSaved(a.file_name)) });
  }));
  $("name-label").textContent = list.length ? "Or someone new: what is your name?" : "What is your name?";
  $("name").value = "";
  $("login-error").hidden = true;
  $("card").innerHTML = "";
  show("login");
  try { localStorage.setItem(KEY + "?", "1"); localStorage.removeItem(KEY + "?"); }
  catch { startError("This browser can't save your work. Please unzip the folder first, then open Start Labeling.html in Chrome or Edge (not in a private window)."); }
}
function startError(text) { $("login-error").textContent = text; $("login-error").hidden = false; }

function begin(annotations) {
  ANN = annotations;
  ANN.sample = SAMPLE;
  ANN.schema = SCHEMA;
  ME = { name: ANN.labeler, file_name: ANN.file_name };
  alignLabels();
  $("who").textContent = ME.name;
  show("app");
  goFirstUnfinished();
  if (save() && doneCount() === PROBLEMS.length) finish();
}
function beginNamed(name) {
  const file = toFileName(name);
  if (!file) return startError("Please type your name (letters or digits).");
  const now = nowIso();
  begin(readSaved(file) || { labeler: name, file_name: file, schema: SCHEMA, created: now, updated: now, sample: SAMPLE, problems: {} });
}
async function openFile(f) {
  let a;
  try { a = JSON.parse(await f.text()); } catch { /* below */ }
  if (!a || typeof a.problems !== "object" || !a.problems || !readable(a) || !isFile(a.file_name || ""))
    return startError("That is not a labels file from this page. Choose the file that ends in _annotations.json.");
  const here = readSaved(a.file_name);   // also labels in this browser: the newest of each problem
  if (here) for (const [pid, e] of Object.entries(here.problems))
    if (!a.problems[pid] || String(e.updated_at) > String(a.problems[pid].updated_at)) a.problems[pid] = e;
  if (here) a.created = here.created;
  begin(a);
}
function finish() {
  stopWatch();
  save();
  $("finish-who").textContent = ME.name;
  $("finish-n").textContent = PROBLEMS.length;
  show("finish");
}

PROBLEMS = PROBLEM_DATA.problems;
META = PROBLEM_DATA.meta;
$("start-n").textContent = PROBLEMS.length;
wirePage();
$("login-form").addEventListener("submit", ev => { ev.preventDefault(); beginNamed($("name").value.trim()); });
$("open-file").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", async () => { if ($("file").files[0]) await openFile($("file").files[0]); $("file").value = ""; });
$("guide-go").addEventListener("click", guideGo);
$("switch").addEventListener("click", startPage);
$("download").addEventListener("click", download);
$("finish-download").addEventListener("click", download);
$("finish-back").addEventListener("click", () => { show("app"); startWatch(); });
$("dl-again").addEventListener("click", download);
$("dl-close").addEventListener("click", () => $("downloaded").close());
$("downloaded").addEventListener("close", syncWatch);
startPage();
