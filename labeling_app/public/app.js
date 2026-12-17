// The labeling app's start page and saving: labels go to the server (annotations/<name>_annotations.json, or Cloudflare),
// with a copy in this browser in case it cannot be reached. The cards are in labeling.js.
"use strict";

// ------------------------------------------------------------------ saving
let saveTimer = null, saving = false, again = false;
const backupKey = () => `practice-labeling:${ME.file_name}`;
let onServer = {};        // problem id -> updated_at of the labels the server has
// keeps a copy of everything in this browser, and returns the body of a save: only the problems the server does not have yet
function snapshot() {
  checkpoint();
  ANN.updated = nowIso();
  ANN.last_card = cur + 1;
  try { localStorage.setItem(backupKey(), JSON.stringify(ANN)); } catch { /* a full or blocked localStorage only loses the backup */ }
  const problems = {};
  for (const [pid, e] of Object.entries(ANN.problems)) if (e.updated_at !== onServer[pid]) problems[pid] = e;
  return { sent: Object.fromEntries(Object.entries(problems).map(([pid, e]) => [pid, e.updated_at])),
           body: JSON.stringify({ file_name: ANN.file_name, created: ANN.created, last_card: ANN.last_card, problems }) };
}
function setSaveStatus(text, bad = false) { const s = $("save-status"); s.textContent = text; s.className = bad ? "error" : ""; }
function scheduleSave(delay = SAVE_DELAY) { clearTimeout(saveTimer); saveTimer = setTimeout(save, delay); }
async function save() {
  if (!ME) return;
  if (saving) { again = true; return; }
  saving = true;
  const { sent, body } = snapshot();
  if (!Object.keys(sent).length) { saving = false; setSaveStatus(`Saved ${new Date().toLocaleTimeString()}`); return; }
  const me = ME;
  try {
    setSaveStatus("Saving…");
    const r = await fetch(`/api/annotations/${ME.file_name}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body });
    if (r.status === 410) {   // this labeler's labels were deleted meanwhile: stop saving them
      try { localStorage.removeItem(backupKey()); } catch { /* optional */ }
      stopWatch(); ME = null;
      setSaveStatus("These labels were deleted on the server and are no longer saved. Use “switch labeler”.", true);
      return;
    }
    if (r.status === 401) {   // signed out (30 days are over, or the password changed): the browser's copy is sent after signing in
      setSaveStatus("Signed out: not saved to the server yet. Reload the page and sign in; this browser keeps your labels.", true);
      scheduleSave(RETRY_EVERY);
      return;
    }
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    if (ME === me) Object.assign(onServer, sent);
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
  const { sent, body } = snapshot();
  if (Object.keys(sent).length) navigator.sendBeacon(`/api/annotations/${ME.file_name}`, new Blob([body], { type: "application/json" }));
}

// ------------------------------------------------------------------ start
const NEW = "__new__";
const LAST_NAME = "practice-labeling:last-file";
// the "Who is labeling?" menu: every labeler's name (names only), then "New labeler"
async function loadLabelers() {
  const sel = $("labeler");
  let list = [];
  let reached = false;
  try { const r = await fetch("/api/labelers", { cache: "no-store" }); if (r.status === 401) return location.reload(); if (r.ok) { list = await r.json(); reached = true; } } catch { /* server unreachable: only "New labeler" */ }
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
  onServer = Object.fromEntries(Object.entries(ANN.problems).map(([pid, e]) => [pid, e.updated_at]));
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
  alignLabels();
  try { localStorage.setItem(LAST_NAME, ME.file_name); } catch { /* optional */ }
  $("who").textContent = ME.name;
  $("download").href = `/api/annotations/${ME.file_name}`;
  $("download").setAttribute("download", `${ME.file_name}_annotations.json`);
  $("login").hidden = true;
  $("app").hidden = false;
  goFirstUnfinished();
  setSaveStatus(data.exists ? `Welcome back: ${doneCount()} of ${PROBLEMS.length} done` : `New labeler: your labels are saved to ${ME.file_name}_annotations.json`);
  if (data.exists) scheduleSave(0);
}

async function main() {
  const r = await fetch("/data/problems.json");
  const data = await r.json();
  PROBLEMS = data.problems;
  META = data.meta;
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
  $("switch").addEventListener("click", async () => {
    stopWatch(); saveOnLeave(); await save(); ME = null; ANN = null; $("app").hidden = true; $("login").hidden = false; $("card").innerHTML = ""; $("name").value = ""; await loadLabelers();
  });
  wirePage();
}
main();
