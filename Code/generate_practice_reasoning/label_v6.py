"""v6 labels: the hand-labeling app's setup (labeling_app/), in five prompts (prompts.py, section v6).

The practices are those the human labelers see (labeling_app/practices.txt, read by practices_text.py): seven
practices (Math Fact is the seventh), with the descriptors of the grade band that covers the item's grade (the grade of
its first skill code, as on the app's cards), and the rules to break ties. Every prompt is a fresh single-turn
conversation.

    Per problem
      1  problem-solving process (PSP): numbered steps from reading the item to its correct answer (no practices)
      2  practice steps: the PSP labeled with practice steps; a practice can be used more than once
      3  order and top practice: the practice steps, given grouped by practice, put in order, and the top step;
         the steps are then tagged by order as the app does (R1, R2, M1, P1, ...)
    Per common wrong answer (given by at least --min-students students on their first try without help;
    Results/practice_analysis/common_wrong_answers.csv)
      4  students' process: how students most likely produced the answer, against the PSP (no practice labels)
      5  kind of error (practice / guess / misunderstood / unsure, with a justification) and, for a practice error,
         the status of every practice step (knows_how / struggles / unsure: student knows how to, struggles with it,
         can't tell; each with a justification), as the labeling app (schema 4)

Prompt 4 needs only the PSP, so it runs while prompts 2 and 3 are still going; prompt 5 waits for its prompt 4 and the
problem's prompt 3. Each answer is checked (common.check_v6_*); a failed answer is asked again in a fresh
conversation, up to 1 + --max-retries-per-problem attempts per prompt. A failed prompt does not redo the earlier ones.

Choosing the problems (--rows):
    sample      the 100 problems of the labeling app (labeling_app/public/data/problems.json, or --sample-file)
    all         all 3,395 rows of Problems.csv
    1-300,1376  data rows of Problems.csv
--wrong-answers app (only with --rows sample) diagnoses the app's own wrong-answer list of each card (3+ students,
with or without help) instead; use its own --column-prefix.

Outputs
    Data/Problems.csv columns (rows whose prompt 3 passed):
        <prefix>_psp                     answer 1 (the numbered steps) as JSON
        <prefix>_steps                   the practice steps in order: [{tag, practice, note, psp_steps, why}]
        <prefix>_sequence                e.g. "R1 → M1 → P1"
        <prefix>_top_tag                 e.g. M1
        <prefix>_top_practice            the top step's practice
        <prefix>_top_practice_reasoning  answer 3's top_why
        <prefix>_reasoning               a flat "practices_used" list (each practice once, in order of first use) so
                                         the analysis scripts that read the earlier format keep working, plus the steps
    Data/wrong_answer_diagnosis_<prefix>.csv   one line per wrong answer whose prompt 5 passed
    runs/<prefix>/rows/row_NNNNN.json          every call, attempt and parsed answer of the row
    runs/<prefix>/failed_problems.csv, failed_items.csv
    runs/<prefix>/manifest.json                settings and every system prompt used; other settings stop a later run

Examples (from Code/generate_practice_reasoning):
    PROBLEMS_JSONL=problems_rendered_context.jsonl python3 label_v6.py --provider openai --model x --rows 1376 --dry-run
    PROBLEMS_JSONL=problems_rendered_context.jsonl python3 label_v6.py --provider openai \\
        --base-url http://localhost:8012/v1 --model Qwen/Qwen4-35B-A3B-FP8 --rows sample --column-prefix qwen4_35b_v6 \\
        --workers 128 --max-tokens 32768 --temperature 1.0 \\
        --extra-body '{"chat_template_kwargs": {"reasoning_effort": "high"}, "top_k": 20, "top_p": 0.95}'
    python3 label_v6.py --provider openai --column-prefix qwen4_35b_v6 --rows all --merge-only
"""

import argparse
import csv
import json
import os
import sys

import common
import generate
import practices_text
import prompts as PR
from label_v5 import add_attempt, call_batch, load_records, new_part, reopen

DEFAULT_WRONG = os.path.join(common.REPO_ROOT, "Results", "practice_analysis", "common_wrong_answers.csv")
DEFAULT_SAMPLE = os.path.join(common.REPO_ROOT, "labeling_app", "public", "data", "problems.json")
SUFFIXES = ["psp", "steps", "sequence", "top_tag", "top_practice", "top_practice_reasoning", "reasoning"]
LOCKED_KEYS = ["provider", "model", "practices_sha256", "params",
               "min_students", "wrong_answers_source"]
STEP = {1: 11, 2: 12, 3: 13, 4: 14, 5: 15}   # providers.SYSTEM_NAMES
OPEN = ("pending", "pending_retry")


def parse_args():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--provider", required=True, choices=["anthropic", "openai", "gemini", "local"])
    ap.add_argument("--model", help="model id (default depends on --provider)")
    ap.add_argument("--rows", required=True,
                    help="'sample' (the labeling app's 100 problems), 'all', or data rows such as '1-300,1376'")
    ap.add_argument("--sample-file", default=DEFAULT_SAMPLE, help="the labeling app's data file for --rows sample")
    ap.add_argument("--column-prefix", help="CSV column prefix and run folder name (default: <provider prefix>_v6)")
    ap.add_argument("--run-dir", help="log directory (default: runs/<prefix>)")
    ap.add_argument("--problems-csv", default=common.DEFAULT_PROBLEMS_CSV)
    ap.add_argument("--wrong-answers", default=DEFAULT_WRONG,
                    help="common wrong answers CSV, or 'app' for the labeling app's list (only with --rows sample)")
    ap.add_argument("--skills-csv", default=common.DEFAULT_SKILLS_CSV)
    ap.add_argument("--practices-file", default=practices_text.PRACTICES_TXT,
                    help="the practices, descriptors and tie rules (default: labeling_app/practices.txt)")
    ap.add_argument("--min-students", type=int, default=2,
                    help="a wrong answer is diagnosed when at least this many students gave it (default 2)")
    ap.add_argument("--diagnosis-out", help="diagnosis CSV (default: Data/wrong_answer_diagnosis_<prefix>.csv)")
    ap.add_argument("--until", type=int, default=5, choices=range(1, 6),
                    help="run prompts 1..N only (e.g. 1: the problem-solving process alone); a later run with a higher N "
                         "on the same prefix goes on from there")
    ap.add_argument("--max-retries-per-problem", type=int, default=3,
                    help="each prompt of a problem or wrong answer gets at most 1 + this many attempts")
    ap.add_argument("--retry-failed", action="store_true",
                    help="give the prompts that failed every attempt a fresh set of attempts (history kept)")
    ap.add_argument("--max-tokens", type=int, help="output token limit per call")
    ap.add_argument("--temperature", type=float, help="sampling temperature (OpenAI, Gemini, local)")
    ap.add_argument("--workers", type=int, default=8, help="parallel calls for API providers")
    ap.add_argument("--max-retries", type=int, default=8, help="API-level retries of one call (rate limits etc.)")
    ap.add_argument("--dry-run", action="store_true", help="print the prompts for the first selected rows and stop")
    ap.add_argument("--merge-only", action="store_true", help="skip the LLM; write the CSV outputs from the logs")
    ap.add_argument("--no-merge", action="store_true", help="do not touch the problems CSV after generating")
    ap.add_argument("--force", action="store_true", help="allow settings that differ from the run's manifest")
    generate.add_provider_args(ap)
    args = ap.parse_args()
    args.model = args.model or generate.DEFAULT_MODELS[args.provider]
    args.app_wrong = args.wrong_answers.strip().lower() == "app"
    if args.app_wrong and args.rows.strip().lower() != "sample":
        ap.error("--wrong-answers app works only with --rows sample")
    args.column_prefix = args.column_prefix or generate.DEFAULT_PREFIX[args.provider] + "_v6"
    args.run_dir = args.run_dir or os.path.join(common.RUNS_DIR, args.column_prefix)
    return args


# ---------------------------------------------------------------- the prompts

class Prompts:
    """The v6 system prompts (one per prompt for 1 and 4; one per band choice for 2, 3 and 5) and user templates."""

    def __init__(self, path):
        self.spec = practices_text.load(path)
        self.names = [p["name"] for p in self.spec["practices"]]
        self.abbr = {p["name"]: p["abbr"] for p in self.spec["practices"]}
        self.fixed = {n: PR.v6_system(n, self.names) for n in (1, 4)}
        self.by_band = {}
        self.templates = PR.V6_TEMPLATES

    def system(self, n, grade):
        if n not in PR.V6_WITH_DEFINITIONS:
            return self.fixed[n]
        key = practices_text.band_key(self.spec, grade)
        if key not in self.by_band:
            d = practices_text.definitions_block(self.spec, grade)
            self.by_band[key] = {k: PR.v6_system(k, self.names, d) for k in PR.V6_WITH_DEFINITIONS}
        return self.by_band[key][n]

    def system_templates(self):
        """The system prompts with a {DEFINITIONS} stand-in: what is locked per run (the bands differ by row)."""
        return {n: PR.v6_system(n, self.names, "{DEFINITIONS}") for n in range(1, 6)}


# ---------------------------------------------------------------- data

def sample_rows(args, pid_col, part_col, body):
    """The rows of the labeling app's cards, in card order, and each card (for --wrong-answers app)."""
    with open(args.sample_file, encoding="utf-8") as f:
        cards = json.load(f)["problems"]
    rows_of = {}
    for i, r in enumerate(body, 1):
        rows_of.setdefault(r[pid_col].strip(), []).append(i)
    rows, card_of = [], {}
    for c in cards:
        cand = rows_of.get(str(c["id"]), [])
        if len(cand) > 1:
            cand = [r for r in cand if str(body[r - 1][part_col]).strip() == str(c.get("part", "")).strip()]
        if len(cand) != 1:
            sys.exit(f"card {c.get('card')}: problem {c['id']} matches {len(cand)} rows of {args.problems_csv}")
        rows.append(cand[0])
        card_of[cand[0]] = c
    if len(set(rows)) != len(rows):
        sys.exit(f"{args.sample_file}: two cards map to the same row")
    return rows, card_of


def load_items(args):
    """row -> {row, problem_id, text, type, correct, skills, grade, grade_code, wrong: [...]} for the selected rows."""
    common._raise_field_limit()
    texts = common.load_problems()
    with open(args.problems_csv, encoding="utf-8", newline="") as f:
        table = list(csv.reader(f))
    head, body = table[0], table[1:]
    h = {c: i for i, c in enumerate(head)}
    spec = args.rows.strip().lower()
    card_of = {}
    if spec == "sample":
        rows, card_of = sample_rows(args, h["problem_id"], h["Problem Part"], body)
    else:
        rows = common.parse_rows(None if spec == "all" else args.rows, len(body))
    skills = common.load_skills(args.skills_csv)
    items = {}
    for row in rows:
        r = body[row - 1]
        pid = r[h["problem_id"]].strip()
        if str(texts[row]["problem_id"]).strip() != pid:
            sys.exit(f"row {row}: problem_id {pid} in {args.problems_csv}, {texts[row]['problem_id']} in {common.RENDERED_JSONL}")
        ptype = r[h["Problem Type"]].strip()
        sk = skills.get(pid) or []
        code = sk[0]["code"] if sk else ""
        items[row] = {"row": row, "problem_id": pid, "text": texts[row]["text"], "type": ptype,
                      "correct": common.correct_answer(ptype, r[h["Multiple Choice Answers"]], r[h["Fill-in Answers"]]),
                      "skills": sk or [{"code": "none", "name": "the item has no skill code"}],
                      "grade": practices_text.grade_of(code), "grade_code": code, "wrong": []}
    if args.app_wrong:
        for row, c in card_of.items():
            for w in c["wrong_answers"]:
                items[row]["wrong"].append({"key": f"r{row:05d}_w{int(w['rank']):03d}", "rank": int(w["rank"]),
                                            "wrong_answer": w["text"], "students": int(w["students"]),
                                            "share": float(w.get("share") or 0)})
    else:
        with open(args.wrong_answers, encoding="utf-8", newline="") as f:
            for w in csv.DictReader(f):
                row = int(w["row"])
                if row not in items or int(w["students"]) < args.min_students:
                    continue
                it = items[row]
                if w["problem_id"].strip() != it["problem_id"]:
                    sys.exit(f"row {row}: problem_id {it['problem_id']} in {args.problems_csv}, {w['problem_id']} in {args.wrong_answers}")
                it["wrong"].append({"key": f"r{row:05d}_w{int(w['rank']):03d}", "rank": int(w["rank"]),
                                    "wrong_answer": w["wrong_answer"], "students": int(w["students"]),
                                    "share": float(w["share_of_wrong"])})
    for it in items.values():
        it["wrong"].sort(key=lambda x: x["rank"])
    return items


# ---------------------------------------------------------------- the user prompts

def grade_text(it):
    g = it["grade"]
    if g is None:
        return "unknown (the item has no skill code)"
    return f"{'K' if g == 0 else g}, from its skill {it['grade_code']}"


def about_text(it):
    """Prompt 1's head, inside "Problem (...)": the grade and the names of the item's skills, e.g.
    'Grade 7, Associated Concepts: "Use Proportional Relationships ...", "Solve Applied Problems ..."'."""
    code, g = it["grade_code"] or "", it["grade"]
    parts = []
    if code.upper().startswith("HS"):
        parts.append("High School")
    elif g is not None:
        parts.append("Kindergarten" if g == 0 else f"Grade {g}")
    names = [s["name"] or s["code"] for s in it["skills"] if s["code"] != "none"]
    parts.append("Associated Concepts: " + (", ".join(f'"{n}"' for n in names) if names else "none given"))
    return ", ".join(parts)


def psp_text(psp):
    """Answer 1 as numbered lines, for prompts 2-5."""
    return "\n".join(f"{s['step']}. {s['text']}" for s in psp["steps"])


def _nums(ns):
    return ("process step " if len(ns) == 1 else "process steps ") + ", ".join(map(str, ns))


def steps_grouped_text(steps, names):
    """Prompt 3: the practice steps grouped by practice, in the fixed order of the practices (not the process order)."""
    out = []
    for name in names:
        for s in steps:
            if s["practice"] == name:
                out.append(f"- {s['id']}: {s['practice']} ({_nums(s['psp_steps'])}). Requires: {s['note']}. Why: {s['why']}")
    return "\n".join(out)


def steps_ordered_text(tagged):
    """Prompt 5: the tagged practice steps in order."""
    return "\n".join(f"- {s['tag']}: {s['practice']} ({_nums(s['psp_steps'])}). Requires: {s['note']}" for s in tagged)


def process_text(p4):
    lines = [f"{s['step']}. {s['does']}" + (f" [{s['work']}]" if s["work"] else "") for s in p4["steps"]]
    d = p4["departs_at"]
    lines.append(f"Departs from the correct process at step {d}." if d else "Does not follow the correct process at any step.")
    lines.append(f"A reasonable process produces this answer: {'yes' if p4['plausible'] else 'no'}.")
    lines.append(f"Summary: {p4['summary']}")
    return "\n".join(lines)


def fill(P, n, it, w=None, **extra):
    values = {"GRADE": grade_text(it), "ABOUT": about_text(it), "PROBLEM": it["text"], "CORRECT": it["correct"],
              "SKILLS": common.skills_text(it["skills"]), "PSP": "", "STEPS": "", "PROCESS": "",
              "WRONG": "", "COUNT": "", "SHARE": ""}
    if w:
        values.update(WRONG=w["wrong_answer"], COUNT=str(w["students"]), SHARE=f"{round(100 * w['share'])}%")
    values.update(extra)
    return common.fill(P.templates[n], **values)


# ---------------------------------------------------------------- tags (as the app's retag)

def tag_steps(steps, order, top_id, abbr):
    by_id = {s["id"]: s for s in steps}
    count, tagged = {}, []
    for sid in order:
        s = by_id[sid]
        a = abbr[s["practice"]]
        count[a] = count.get(a, 0) + 1
        tagged.append({"tag": f"{a}{count[a]}", "id": sid, "practice": s["practice"], "note": s["note"],
                       "psp_steps": s["psp_steps"], "why": s["why"]})
    top = next(s for s in tagged if s["id"] == top_id)
    return {"steps": tagged, "sequence": " → ".join(s["tag"] for s in tagged), "top_tag": top["tag"],
            "top_practice": top["practice"]}


# ---------------------------------------------------------------- run settings and logs

def run_config(args, P, items, provider_desc):
    """The run's settings. Only the prompts this run can send (1..--until) are recorded and locked, each by its own
    hash (prompt_sha256), so a prompt-1-only run is not tied to the text of prompts 2-5."""
    sha = common.sha256
    ns = range(1, args.until + 1)
    st = {str(n): t for n, t in P.system_templates().items() if n in ns}   # str keys, as they read back from JSON
    ut = {str(n): t for n, t in P.templates.items() if n in ns}
    for it in items.values():               # every band choice of these rows, so the manifest has their full text
        for n in PR.V6_WITH_DEFINITIONS:
            if n in ns:
                P.system(n, it["grade"])
    systems = {f"prompt_{n}": P.fixed[n] for n in (1, 4) if n in ns}
    for key, d in P.by_band.items():
        for n, text in d.items():
            if n in ns:
                systems[f"prompt_{n} [{key}]"] = text
    practices_raw = P.spec["text"]
    wrong_src = "app" if args.app_wrong else os.path.relpath(args.wrong_answers, common.REPO_ROOT)
    return {
        "provider": args.provider, "model": args.model, "column_prefix": args.column_prefix, "framework": "v6",
        "system_templates": st, "system_templates_sha256": sha(json.dumps(st, sort_keys=True, ensure_ascii=False)),
        "user_templates": ut,
        "user_templates_sha256": sha(json.dumps(ut, sort_keys=True, ensure_ascii=False)),
        "prompt_sha256": {n: sha(json.dumps([st[n], ut[n]], ensure_ascii=False)) for n in st},
        "system_prompts": systems,
        "practices_file": os.path.relpath(args.practices_file, common.REPO_ROOT),
        "practices_sha256": sha(practices_raw) if args.until >= 2 else None,   # prompt 1 does not use practices.txt
        "params": provider_desc["params"], "min_students": None if args.app_wrong else args.min_students,
        "wrong_answers_source": wrong_src,
        "wrong_answers_sha256": sha(common.read_text(args.sample_file if args.app_wrong else args.wrong_answers)),
        "max_retries_per_problem": args.max_retries_per_problem, "until": args.until,
        "problems_file": os.path.relpath(common.RENDERED_JSONL, common.HERE),
        "problems_file_sha256": sha(common.read_text(common.RENDERED_JSONL)),
        "skills_file": os.path.relpath(args.skills_csv, common.REPO_ROOT),
        "skills_sha256": sha(common.read_text(args.skills_csv)),
        "answer_check": "each answer must parse as one JSON object (optionally inside one ```json fence) and follow "
                        "prompts.V6_RESPONSE (common.check_v6_psp, check_v6_practice_steps, check_v6_order_top, "
                        "check_v6_student_process, check_v6_error)",
        "output_columns": [f"{args.column_prefix}_{s}" for s in SUFFIXES],
    }


def check_manifest(args, config):
    """Record the run settings once; refuse to mix different settings in one run directory. System prompts of grade
    bands not seen before (a later --rows) are added to the manifest."""
    path = os.path.join(args.run_dir, "manifest.json")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = json.load(f)
        oc = old["config"]
        diff = [k for k in LOCKED_KEYS if oc.get(k) != config.get(k) and None not in (oc.get(k), config.get(k))]
        old_p = oc.get("prompt_sha256", {})
        diff += [f"the text of prompt {n}" for n, h in config["prompt_sha256"].items() if n in old_p and old_p[n] != h]
        if diff and not args.force:
            sys.exit(f"Settings differ from {path} in: {', '.join(diff)}.\n"
                     f"Use another --column-prefix (new columns), or --force to continue anyway.")
        if diff:
            old.setdefault("config_changes", []).append({"at": common.now(), "changed": diff, "config": config})
        known = oc.setdefault("system_prompts", {})
        for k, v in config["system_prompts"].items():
            known.setdefault(k, v)
        for k in ("prompt_sha256", "system_templates", "user_templates"):   # prompts this run adds (a higher --until)
            for n, v in config[k].items():
                oc.setdefault(k, {}).setdefault(n, v)
        if oc.get("practices_sha256") is None:
            oc["practices_sha256"] = config["practices_sha256"]
        common.write_json_atomic(path, old)
        return
    common.write_json_atomic(path, {"created_at": common.now(), "config": config,
                                    "environment": common.environment_info()})


def new_record(args, it, provider_desc):
    rec = {"row": it["row"], "problem_id": it["problem_id"], "problem_text": it["text"], "problem_type": it["type"],
           "correct": it["correct"], "skills": it["skills"], "grade": it["grade"], "grade_code": it["grade_code"],
           "provider": args.provider, "model": args.model, "column_prefix": args.column_prefix,
           "generation_params": provider_desc["params"],
           "p1": new_part(), "p2": new_part(), "p3": new_part(), "wrong": {}, "final": {"status": "pending"}}
    for w in it["wrong"]:
        rec["wrong"][w["key"]] = {**w, "p4": new_part(), "p5": new_part()}
    return rec


def st(part):
    return part["final"]["status"]


def wrong_state(rec, w, until=5):
    """ok, failed, blocked (an earlier prompt it needs failed) or open, counting prompts up to `until` (4 or 5)."""
    if st(w["p5" if until >= 5 else "p4"]) == "ok":
        return "ok"
    if st(w["p4"]) == "failed" or (until >= 5 and st(w["p5"]) == "failed"):
        return "failed"
    if st(rec["p1"]) == "failed" or (until >= 5 and st(w["p4"]) == "ok" and "failed" in (st(rec["p2"]), st(rec["p3"]))):
        return "blocked"
    return "open"


def settle(rec, until=5):
    """The row's status from its parts up to prompt `until`: pending while any of them can still run."""
    states = [wrong_state(rec, w, until) for w in rec["wrong"].values()] if until >= 4 else []
    stages = ("p1", "p2", "p3")[:min(until, 3)]
    failed_stage = next((k for k in stages if st(rec[k]) == "failed"), None)
    counts = {s: states.count(s) for s in ("ok", "failed", "blocked")}
    if "open" in states or (not failed_stage and st(rec[stages[-1]]) != "ok"):
        rec["final"] = {"status": "pending"}
    elif failed_stage:
        rec["final"] = {"status": "failed", "stage": f"prompt {failed_stage[1]}",
                        "last_failure_reason": rec[failed_stage]["final"].get("last_failure_reason"), "wrong": counts}
    elif until < 3:
        rec["final"] = {"status": "ok", "until": until, "psp_steps": len(rec["p1"]["final"]["checked"]["steps"]),
                        "wrong": counts}
    else:
        t = rec["p3"]["final"]["checked"]
        rec["final"] = {"status": "ok", "until": until, "sequence": t["sequence"], "top_tag": t["top_tag"],
                        "top_practice": t["top_practice"], "wrong": counts}


# ---------------------------------------------------------------- calls

def ready_requests(P, items, records, chunk, until=5):
    """Every prompt (up to prompt `until`) of the chunk's rows that can be sent now: (key, system, prompt, step)."""
    reqs = []
    for r in chunk:
        rec, it = records[r], items[r]
        g = it["grade"]
        if st(rec["p1"]) in OPEN:
            reqs.append((f"r{r:05d}_p1", P.system(1, g), fill(P, 1, it), STEP[1]))
            continue
        if st(rec["p1"]) != "ok" or until < 2:
            continue
        psp = rec["p1"]["final"]["checked"]
        if st(rec["p2"]) in OPEN:
            reqs.append((f"r{r:05d}_p2", P.system(2, g), fill(P, 2, it, PSP=psp_text(psp)), STEP[2]))
        elif st(rec["p2"]) == "ok" and st(rec["p3"]) in OPEN and until >= 3:
            steps = rec["p2"]["final"]["checked"]["steps"]
            reqs.append((f"r{r:05d}_p3", P.system(3, g),
                         fill(P, 3, it, PSP=psp_text(psp), STEPS=steps_grouped_text(steps, P.names)), STEP[3]))
        tagged = rec["p3"]["final"]["checked"] if st(rec["p3"]) == "ok" else None
        wdef = {w["key"]: w for w in it["wrong"]}
        for key, w in rec["wrong"].items():
            if key not in wdef:
                continue
            if until < 4:
                break
            if st(w["p4"]) in OPEN:
                reqs.append((f"{key}_p4", P.system(4, g), fill(P, 4, it, wdef[key], PSP=psp_text(psp)), STEP[4]))
            elif st(w["p4"]) == "ok" and tagged and st(w["p5"]) in OPEN and until >= 5:
                reqs.append((f"{key}_p5", P.system(5, g),
                             fill(P, 5, it, wdef[key], PSP=psp_text(psp), STEPS=steps_ordered_text(tagged["steps"]),
                                  PROCESS=process_text(w["p4"]["final"]["checked"])), STEP[5]))
    return reqs


def check(P, rec, n, w, parsed):
    """The checked (normalized) content of answer n; raises ValueError when it breaks the rules."""
    if n == 1:
        return common.check_v6_psp(parsed)
    n_psp = len(rec["p1"]["final"]["checked"]["steps"])
    if n == 2:
        return common.check_v6_practice_steps(parsed, n_psp, P.names)
    if n == 3:
        steps = rec["p2"]["final"]["checked"]["steps"]
        o = common.check_v6_order_top(parsed, [s["id"] for s in steps])
        return {**tag_steps(steps, o["order"], o["top_step"], P.abbr), "order_why": parsed["order_why"].strip(),
                "top_why": parsed["top_why"].strip(), "unlabeled_steps": rec["p2"]["final"]["checked"]["unlabeled"]}
    if n == 4:
        return {**common.check_v6_student_process(parsed, n_psp), "summary": parsed["summary"].strip()}
    tags = [s["tag"] for s in rec["p3"]["final"]["checked"]["steps"]]
    c = common.check_v6_error(parsed, tags)
    why = {}
    if c["error_type"] == "practice":
        why = {t: s["why"].strip() for t, s in zip(tags, parsed["steps"])}
    return {**c, "error_why": parsed["error_why"].strip(), "step_why": why}


def run_chunk(args, provider, P, items, records, chunk):
    """Rounds of every prompt that can be sent, until each part of the chunk's rows is ok, failed or blocked. Row
    files are written after every round."""
    mr = args.max_retries_per_problem
    while True:
        reqs = ready_requests(P, items, records, chunk, args.until)
        if not reqs:
            break
        parts = {}
        for key, *_ in reqs:
            r, part_name = int(key[1:6]), key.rsplit("_", 1)[1]
            part = records[r][part_name] if part_name in ("p1", "p2", "p3") else records[r]["wrong"][key.rsplit("_", 1)[0]][part_name]
            parts[key] = (r, part_name, part)
        if hasattr(provider, "attempt_of"):
            provider.attempt_of = {k: len(p[2]["attempts"]) for k, p in parts.items()}
        for key, call, error in call_batch(args, provider, reqs):
            r, part_name, part = parts[key]
            n = int(part_name[1])
            invalid = parsed = how = checked = None
            if not error:
                try:
                    parsed, how = common.parse_json_answer(call["response_text"])
                    checked = check(P, records[r], n, None, parsed)
                except ValueError as e:
                    msg = str(e)
                    invalid, parsed = (msg if msg.startswith("answer ") else f"answer {n}: {msg}"), None
            add_attempt(part, call, error, invalid, parsed, how, mr, {"checked": checked})
        for r in sorted({p[0] for p in parts.values()}):
            common.write_json_atomic(common.row_path(args.run_dir, r), records[r])


def run(args, provider, items):
    P = args.P
    desc = provider.describe()
    records = {}
    for r, it in items.items():
        old = common.load_row(args.run_dir, r)
        if old:
            for w in it["wrong"]:              # a wrong answer added to the input since the row was started
                old["wrong"].setdefault(w["key"], {**w, "p4": new_part(), "p5": new_part()})
            if args.retry_failed:
                for part in [old["p1"], old["p2"], old["p3"]] + [x for w in old["wrong"].values() for x in (w["p4"], w["p5"])]:
                    reopen(part)
            settle(old, args.until)
            if old["final"]["status"] in ("ok", "failed"):
                continue
            records[r] = old
        else:
            records[r] = new_record(args, it, desc)
    n_wrong = sum(len(items[r]["wrong"]) for r in records)
    print(f"{len(items) - len(records)} of {len(items)} rows already done (ok or failed); {len(records)} to run, "
          f"with {n_wrong} wrong answers. Prompts 1-{args.until}; each gets up to {1 + args.max_retries_per_problem} "
          f"attempts.", flush=True)
    counts = {"ok": 0, "failed": 0}
    progress = common.Progress(len(items), len(items) - len(records), len(records), "problems")
    pending = sorted(records)
    size = max(1, getattr(provider, "batch_size", 0) or 4 * args.workers)
    for start in range(0, len(pending), size):
        chunk = pending[start:start + size]
        run_chunk(args, provider, P, items, records, chunk)
        for r in chunk:
            rec = records[r]
            settle(rec, args.until)
            common.write_json_atomic(common.row_path(args.run_dir, r), rec)
            f = rec["final"]
            if f["status"] == "ok" and "sequence" not in f:
                note = f"process of {f['psp_steps']} steps (prompts 1-{args.until})"
            elif f["status"] == "ok":
                wc = f["wrong"]
                note = (f"{f['sequence']} | top: {f['top_tag']} ({f['top_practice']}) | wrong answers: {wc['ok']} ok"
                        + (f", {wc['failed']} failed" if wc["failed"] else ""))
            else:
                reason = str(f.get("last_failure_reason") or "")
                note = f"{f.get('stage')}: {reason.splitlines()[0] if reason else ''}"
            print(f"  row {r}: {f['status']} {note}", flush=True)
            counts[f["status"]] = counts.get(f["status"], 0) + 1
            progress.add()
        progress.report(f" (rows {chunk[0]}-{chunk[-1]} done)")
    progress.stop()
    return counts


# ---------------------------------------------------------------- outputs

def csv_values(rec):
    psp = rec["p1"]["final"]["checked"]
    if st(rec["p3"]) != "ok":                 # prompts 2-3 not run (--until 1 or 2) or failed: the process only
        return [json.dumps(psp, ensure_ascii=False)] + [""] * (len(SUFFIXES) - 1)
    t = rec["p3"]["final"]["checked"]
    first = {}
    for s in t["steps"]:
        first.setdefault(s["practice"], s)
    reasoning = {"practices_used": [{"order": i, "practice": p, "why": s["why"], "likely_errors": ""}
                                    for i, (p, s) in enumerate(first.items(), 1)],
                 "practices_not_used": [], "steps": t["steps"], "unlabeled_steps": t["unlabeled_steps"],
                 "sequence": t["sequence"], "top_tag": t["top_tag"], "order_why": t["order_why"]}
    steps = [{k: s[k] for k in ("tag", "practice", "note", "psp_steps", "why")} for s in t["steps"]]
    return [json.dumps(psp, ensure_ascii=False), json.dumps(steps, ensure_ascii=False), t["sequence"], t["top_tag"],
            t["top_practice"], t["top_why"], json.dumps(reasoning, ensure_ascii=False)]


def write_outputs(args):
    recs = load_records(args.run_dir)
    os.makedirs(args.run_dir, exist_ok=True)
    failed = [r for r in recs if r["final"].get("status") == "failed"]   # the status of the last run's --until
    fpath = os.path.join(args.run_dir, "failed_problems.csv")
    with open(fpath, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(["row", "problem_id", "stage", "last_failure_reason"])
        for r in failed:
            reason = str(r["final"].get("last_failure_reason") or "")
            w.writerow([r["row"], r["problem_id"], r["final"].get("stage", ""), reason.splitlines()[0] if reason else ""])
    ipath = os.path.join(args.run_dir, "failed_items.csv")
    n_items = 0
    with open(ipath, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(["key", "row", "problem_id", "wrong_answer", "prompt", "last_failure_reason"])
        for rec in recs:
            for key, x in rec["wrong"].items():
                for pn in ("p4", "p5"):
                    if st(x[pn]) == "failed":
                        reason = str(x[pn]["final"].get("last_failure_reason") or "")
                        w.writerow([key, rec["row"], rec["problem_id"], x["wrong_answer"], pn[1],
                                    reason.splitlines()[0] if reason else ""])
                        n_items += 1
                        break
    print(f"{len(failed)} problems failed all attempts of prompt 1, 2 or 3 ({fpath}); {n_items} wrong answers failed "
          f"prompt 4 or 5 ({ipath})", flush=True)
    if args.until >= 5:                       # the diagnosis CSV only when prompt 5 runs (not for --until 1-4)
        out = args.diagnosis_out or os.path.join(common.REPO_ROOT, "Data", f"wrong_answer_diagnosis_{args.column_prefix}.csv")
        head = ["row", "problem_id", "problem_type", "rank", "wrong_answer", "students", "share_of_wrong", "practice_prefix",
                "error_type", "error_why", "step_statuses", "struggles_tags", "first_struggles_practice", "departs_at", "plausible",
                "student_process", "summary", "sequence", "diagnosis_json", "diagnosed_by"]
        n = 0
        with open(out, "w", encoding="utf-8", newline="") as f:
            w = csv.writer(f, lineterminator="\n")
            w.writerow(head)
            for rec in sorted(recs, key=lambda r: r["row"]):
                if st(rec["p3"]) != "ok":
                    continue
                t = rec["p3"]["final"]["checked"]
                practice_of = {s["tag"]: s["practice"] for s in t["steps"]}
                for key in sorted(rec["wrong"]):
                    x = rec["wrong"][key]
                    if st(x["p5"]) != "ok":
                        continue
                    c, p4 = x["p5"]["final"]["checked"], x["p4"]["final"]["checked"]
                    statuses = " ".join(f"{tag}:{s}" for tag, s in c["statuses"])
                    process = " | ".join(f"{s['step']}. {s['does']}" + (f" [{s['work']}]" if s["work"] else "")
                                         for s in p4["steps"])
                    diag = {"student_process": x["p4"]["final"]["answer_json"], "error": x["p5"]["final"]["answer_json"]}
                    w.writerow([rec["row"], rec["problem_id"], rec["problem_type"], x["rank"], x["wrong_answer"],
                                x["students"], x["share"], args.column_prefix, c["error_type"], c["error_why"], statuses,
                                " ".join(c["struggles_tags"]), practice_of[c["struggles_tags"][0]] if c["struggles_tags"] else "",
                                p4["departs_at"] or "none", "yes" if p4["plausible"] else "no", process, p4["summary"],
                                t["sequence"], json.dumps(diag, ensure_ascii=False), args.column_prefix])
                    n += 1
        print(f"Wrote {n} diagnosed wrong answers to {out}", flush=True)
    if args.no_merge:
        return
    values = {r["row"]: (r["problem_id"], csv_values(r)) for r in recs if st(r["p1"]) == "ok"}
    res = common.write_columns(args.problems_csv, os.path.join(common.RUNS_DIR, "_csv_backups"),
                               args.column_prefix, SUFFIXES, values)
    print(f"Wrote {res['written']} rows to {', '.join(res['columns'])} in {args.problems_csv} (backup: {res['backup']})",
          flush=True)


# ---------------------------------------------------------------- main

def dry_run(args, P, items):
    print(f"provider={args.provider} model={args.model} prefix={args.column_prefix} run_dir={args.run_dir}")
    if args.until == 1:
        print("=" * 30, "SYSTEM PROMPT 1 (the same for every item)", "=" * 30)
        print(P.system(1, None))
        for r in sorted(items)[:4]:
            print("=" * 30, f"ROW {r} USER PROMPT 1", "=" * 30)
            print(fill(P, 1, items[r]))
        return
    for n in (1, 4):
        print("=" * 30, f"SYSTEM PROMPT {n} (the same for every item)", "=" * 30)
        print(P.system(n, None))
    shown = set()
    for r in sorted(items)[:4]:
        it = items[r]
        key = practices_text.band_key(P.spec, it["grade"])
        print("#" * 30, f"ROW {r}: problem {it['problem_id']}, grade {grade_text(it)}; {len(it['wrong'])} wrong answers",
              "#" * 30)
        if key not in shown:
            shown.add(key)
            print("=" * 30, f"SYSTEM PROMPT 2 for bands [{key}] (prompts 3 and 5 have the same definitions)", "=" * 30)
            print(P.system(2, it["grade"]))
        else:
            print(f"(system prompts 2, 3, 5: the same bands as an earlier row: {key})")
        print("=" * 30, f"ROW {r} USER PROMPT 1", "=" * 30)
        print(fill(P, 1, it))
        print("=" * 30, f"ROW {r} USER PROMPT 3 (answers 1 and 2 go where the braces are)", "=" * 30)
        print(fill(P, 3, it, PSP="{PSP: answer 1}", STEPS="{STEPS: answer 2, grouped by practice}"))
        if it["wrong"]:
            print("=" * 30, f"ROW {r} USER PROMPT 5 ({it['wrong'][0]['key']})", "=" * 30)
            print(fill(P, 5, it, it["wrong"][0], PSP="{PSP: answer 1}", STEPS="{STEPS: answer 3's order, tagged}",
                       PROCESS="{PROCESS: answer 4}"))


def main():
    args = parse_args()
    args.P = Prompts(args.practices_file)
    if args.merge_only:
        write_outputs(args)
        return
    items = load_items(args)
    n_wrong = sum(len(it["wrong"]) for it in items.values())
    src = "the labeling app's list" if args.app_wrong else f">= {args.min_students} students"
    print(f"{len(items)} rows; {sum(1 for it in items.values() if it['wrong'])} with common wrong answers ({src}), "
          f"{n_wrong} wrong answers in all", flush=True)
    if args.dry_run:
        dry_run(args, args.P, items)
        return
    from providers import PROVIDERS
    provider = PROVIDERS[args.provider](args)
    config = run_config(args, args.P, items, provider.describe())
    check_manifest(args, config)
    generate.log_invocation(args, {"rows": args.rows, "config": {k: v for k, v in config.items() if k != "system_prompts"},
                                   "infra": provider.describe().get("infra"), "environment": common.environment_info()})
    counts = run(args, provider, items)
    print(f"Finished this invocation: {counts}", flush=True)
    write_outputs(args)


if __name__ == "__main__":
    main()
