"""Shared pieces: paths, prompts, problem loading, answer checking, run logs and the CSV merge."""

import csv
import hashlib
import json
import os
import platform
import re
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone

import prompts as P

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
DEFAULT_PROBLEMS_CSV = os.path.join(REPO_ROOT, "Data", "Problems.csv")
# PROBLEMS_JSONL=problems_rendered_context.jsonl: the same problems with the earlier part of the set in front of the
# fixable incomplete ones (tools/build_context_problems.js). The run manifests record which file was used.
RENDERED_JSONL = os.path.join(HERE, os.environ.get("PROBLEMS_JSONL") or "problems_rendered.jsonl")
RUNS_DIR = os.path.join(HERE, "runs")


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read_text(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def sha256(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


DEFAULT_CHAPTER = os.path.join(HERE, "naep_chapter3.txt")


def load_prompts(framework="standard", chapter_path=None):
    """The four system prompts and the four user prompt templates, all from prompts.py.

    framework "standard": the prompts as written in prompts.py.
    framework "naep_ch3": the same prompts, each system prompt preceded by the text of NAEP Chapter 3
    (chapter_path, default naep_chapter3.txt).
    framework "no_examples": the prompts without the example items under the descriptors (the v3 prompts).
    """
    for name, keys in (("Q1_TEMPLATE", ["PROBLEM"]), ("Q2_TEMPLATE", ["PROBLEM", "PRACTICES"]),
                       ("Q3_TEMPLATE", ["PROBLEM", "ANALYSIS"]),
                       ("Q4_TEMPLATE", ["PROBLEM", "CORRECT", "ANALYSIS", "WRONG", "COUNT", "SHARE"])):
        missing = [k for k in keys if "{" + k + "}" not in getattr(P, name)]
        if missing:
            raise ValueError(f"prompts.{name} must contain {', '.join('{' + k + '}' for k in missing)}")
    chapter = read_text(chapter_path or DEFAULT_CHAPTER) if framework == "naep_ch3" else None
    sp = P.system_prompts(framework, chapter)
    return {"framework": framework, "chapter_sha256": sha256(chapter) if chapter else None,
            "system_1": sp[1], "system_2": sp[2], "system_3": sp[3], "system_4": sp[4],
            "q1_template": P.Q1_TEMPLATE, "q2_template": P.Q2_TEMPLATE, "q3_template": P.Q3_TEMPLATE,
            "q4_template": P.Q4_TEMPLATE}


PLACEHOLDER_RE = re.compile(r"\{(PROBLEM|PRACTICES|ANALYSIS|CORRECT|WRONG|COUNT|SHARE|SKILLS|EVIDENCE|COVERAGE|GRADE|PSP|STEPS|PROCESS|ABOUT)\}")


def fill(template, **values):
    """Fill {PROBLEM} / {PRACTICES} / {ANALYSIS} in one pass (not str.format: problem texts contain
    braces, and text that was filled in is never searched again)."""
    return PLACEHOLDER_RE.sub(lambda m: values[m.group(1)], template)


MONTHS = {m: i + 1 for i, m in enumerate("jan feb mar apr may jun jul aug sep oct nov dec".split())}


def clean_answer(text):
    """Correct answer from Problems.csv as plain text (HTML removed; spreadsheet dates such as 4-Jan back to 1/4)."""
    t = re.sub(r"<[^>]+>", " ", text or "")
    t = t.replace("&nbsp;", " ").replace("&gt;", ">").replace("&lt;", "<").replace("&amp;", "&")
    t = re.sub(r"\b(\d{1,2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b",
               lambda m: f"{MONTHS[m.group(2).lower()]}/{m.group(1)}", t, flags=re.I)
    return re.sub(r"\s+", " ", t).strip()


def correct_answer(problem_type, mc_answers, fill_answers):
    """The correct answer as the diagnosis prompts show it: the multiple-choice answers joined by "; ", the fill-in
    answers joined by " or "; ordering items have none in the data."""
    if problem_type == "Order / Sort":
        return "(not given: work out the correct order from the item)"
    if problem_type.startswith("Multiple Choice"):
        text = clean_answer(mc_answers).replace(" || ", "; ")
    else:
        text = clean_answer(fill_answers).replace(" || ", " or ")
    return text or "(not given)"


DEFAULT_SKILLS_CSV = os.path.join(REPO_ROOT, "Data", "Skills.csv")


def load_skills(path=DEFAULT_SKILLS_CSV):
    """problem_id -> [{"code", "name"}, ...]: the item's skill codes (Common Core standards), each once, in the
    order of Skills.csv (a code can appear under several skill ids)."""
    _raise_field_limit()
    out = {}
    with open(path, encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            pid, code = (r.get("problem_id") or "").strip(), (r.get("node_code") or "").strip()
            if not pid or not code:
                continue
            lst = out.setdefault(pid, [])
            if all(s["code"] != code for s in lst):
                lst.append({"code": code, "name": (r.get("node_name") or "").strip()})
    return out


def skills_text(skills):
    """The {SKILLS} block: one line per skill, "- <code>: <name>"."""
    return "\n".join(f"- {s['code']}: {s['name']}" if s["name"] else f"- {s['code']}" for s in skills)


def build_prompt1(prompts, problem_text):
    return fill(prompts["q1_template"], PROBLEM=problem_text)


def practices_for_ordering(answer1):
    """The practices answer 1 lists as used, one line each ("- <practice>: <why>"), in the fixed order of
    prompts.PRACTICES, so prompt 2 does not see answer 1's order."""
    why = {it["practice"]: " ".join(it["why"].split()) for it in answer1["practices_used"]}
    return "\n".join(f"- {p}: {why[p]}" for p in P.PRACTICES if p in why)


def build_prompt2(prompts, problem_text, answer1):
    """Prompt 2 (order) gets the problem and the practices answer 1 lists as used."""
    return fill(prompts["q2_template"], PROBLEM=problem_text, PRACTICES=practices_for_ordering(answer1))


def combine(answer1, answer2):
    """Answer 1 with its practices_used put in answer 2's order and renumbered (why and likely_errors
    from answer 1); practices_not_used unchanged."""
    by_name = {it["practice"]: it for it in answer1["practices_used"]}
    used = []
    for i, step in enumerate(answer2["ordering"], 1):
        it = by_name[step["practice"]]
        used.append({"order": i, "practice": it["practice"], "why": it["why"], "likely_errors": it["likely_errors"]})
    return {"practices_used": used, "practices_not_used": answer1["practices_not_used"]}


def build_prompt3(prompts, problem_text, combined):
    """Prompt 3 (top practice) gets the problem and the combined analysis as JSON, indented."""
    analysis = json.dumps(combined, ensure_ascii=False, indent=2)
    return fill(prompts["q3_template"], PROBLEM=problem_text, ANALYSIS=analysis)


def load_problems(path=RENDERED_JSONL):
    """row (1-based data row of Problems.csv) -> {"row", "problem_id", "text"}."""
    problems = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            if line.strip():
                rec = json.loads(line)
                problems[rec["row"]] = rec
    return problems


def parse_rows(spec, n_max):
    """'1-300,450,500-510' -> sorted list of rows. None means all rows."""
    if not spec:
        return list(range(1, n_max + 1))
    rows = set()
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            rows.update(range(int(a), int(b) + 1))
        else:
            rows.add(int(part))
    bad = [r for r in rows if r < 1 or r > n_max]
    if bad:
        raise ValueError(f"rows out of range 1-{n_max}: {sorted(bad)[:10]}")
    return sorted(rows)


# ---------------------------------------------------------------- checking the answers

FENCE_RE = re.compile(r"^```[A-Za-z]*\s*\n(.*?)\n?```$", re.S)
TRAILING_COMMA_RE = re.compile(r",(\s*[\]}])")   # a comma right before a closing ] or }


def _repair_backslashes(s):
    """Double every backslash that does not start a JSON escape. Models write LaTeX such as \\( or \\frac inside
    JSON strings, which is invalid JSON ("Invalid \\escape"). Backslash pairs are read left to right, so a correct
    escape such as \\\\ or \\" is kept as it is."""
    return re.sub(r'\\(.)', lambda m: m.group(0) if m.group(1) in '"\\/bfnrtu' else '\\\\' + m.group(1), s, flags=re.S)


def parse_json_answer(text):
    """Parse an answer that should be exactly one JSON object.

    Returns (obj, how) where how is "exact" (the whole answer parsed as JSON) or "fenced" (the
    whole answer was one ```json ... ``` block), plus ", backslashes repaired" when the only problem was
    backslashes that are not JSON escapes (LaTeX in a string), and ", trailing commas removed" when a list or object
    ended in a comma. Anything else, including text before or after
    the object, raises ValueError.
    """
    s = (text or "").strip()
    how = "exact"
    m = FENCE_RE.match(s)
    if m:
        s, how = m.group(1).strip(), "fenced"
    try:
        obj = json.loads(s)
    except json.JSONDecodeError as e:
        # two repairs, each kept only if the result then parses: backslashes that are not JSON escapes (LaTeX), and
        # a comma after the last item of a list or object ("},\n]"), which Qwen4 writes often
        fixed, done = s, []
        if "Invalid \\escape" in str(e):
            fixed, done = _repair_backslashes(fixed), done + ["backslashes repaired"]
        if TRAILING_COMMA_RE.search(fixed):
            fixed, done = TRAILING_COMMA_RE.sub(r"\1", fixed), done + ["trailing commas removed"]
        try:
            obj = json.loads(fixed) if done else None
        except json.JSONDecodeError:
            obj = None
        if obj is None:
            raise ValueError(f"not valid JSON: {e}") from None
        how += ", " + ", ".join(done)
    if not isinstance(obj, dict):
        raise ValueError(f"expected a JSON object, got {type(obj).__name__}")
    return obj, how


def _why(item, where, key="why"):
    value = item.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{where}: \"{key}\" must be a non-empty string")


def check_answer1(obj):
    """Rules for answer 1 (see prompts.PROMPT_RESPONSE_1). Raises ValueError on the first problem."""
    for key in ("practices_used", "practices_not_used"):
        if not isinstance(obj.get(key), list):
            raise ValueError(f"\"{key}\" must be a list")
    used, not_used = obj["practices_used"], obj["practices_not_used"]
    if not used:
        raise ValueError("\"practices_used\" is empty")
    seen = []
    for i, item in enumerate(used, 1):
        where = f"practices_used[{i}]"
        if not isinstance(item, dict):
            raise ValueError(f"{where} must be an object")
        if item.get("practice") not in P.PRACTICES:
            raise ValueError(f"{where}: unknown practice {item.get('practice')!r}")
        if item.get("order") != i or isinstance(item.get("order"), bool):
            raise ValueError(f"{where}: \"order\" must be {i}")
        _why(item, where)
        _why(item, where, "likely_errors")
        seen.append(item["practice"])
    for i, item in enumerate(not_used, 1):
        where = f"practices_not_used[{i}]"
        if not isinstance(item, dict):
            raise ValueError(f"{where} must be an object")
        if item.get("practice") not in P.PRACTICES:
            raise ValueError(f"{where}: unknown practice {item.get('practice')!r}")
        _why(item, where)
        seen.append(item["practice"])
    dup = sorted({p for p in seen if seen.count(p) > 1})
    missing = [p for p in P.PRACTICES if p not in seen]
    if dup:
        raise ValueError(f"listed more than once: {', '.join(dup)}")
    if missing:
        raise ValueError(f"missing: {', '.join(missing)}")


def check_answer2(obj, answer1):
    """Rules for answer 2, the order (see prompts.PROMPT_RESPONSE_2): exactly the practices answer 1
    lists as used, each once, numbered 1, 2, 3..., each with a non-empty step, and a non-empty why."""
    steps = obj.get("ordering")
    if not isinstance(steps, list) or not steps:
        raise ValueError("\"ordering\" must be a non-empty list")
    got = []
    for i, item in enumerate(steps, 1):
        where = f"ordering[{i}]"
        if not isinstance(item, dict):
            raise ValueError(f"{where} must be an object")
        if item.get("practice") not in P.PRACTICES:
            raise ValueError(f"{where}: unknown practice {item.get('practice')!r}")
        if item.get("order") != i or isinstance(item.get("order"), bool):
            raise ValueError(f"{where}: \"order\" must be {i}")
        _why(item, where, "step")
        got.append(item["practice"])
    used = [it["practice"] for it in answer1["practices_used"]]
    if sorted(got) != sorted(used) or len(set(got)) != len(got):
        raise ValueError(f"\"ordering\" must list exactly the practices of answer 1 ({', '.join(used)}) once each, "
                         f"got {', '.join(got)}")
    _why(obj, "answer 2")


def check_answer3(obj, combined):
    """Rules for answer 3, the top practice (see prompts.PROMPT_RESPONSE_3): one of the six practices,
    one that the analysis lists as used, and a non-empty why."""
    top = obj.get("top_practice")
    if top not in P.PRACTICES:
        raise ValueError(f"\"top_practice\" must be one of the six practices, got {top!r}")
    used = [it["practice"] for it in combined["practices_used"]]
    if top not in used:
        raise ValueError(f"\"top_practice\" {top!r} is not in practices_used of the analysis ({', '.join(used)})")
    _why(obj, "answer 3")


class AnswerChecker:
    """Checks the three answers of one problem as they arrive.

    check(step, text) returns None if the answer is valid (and keeps the parsed object in
    .parsed), or a message saying what is wrong. Each prompt is only sent after the answer before it
    passes, because it is built from it. After answer 2 passes, .combined holds answer 1 in answer 2's
    order (the analysis prompt 3 gets).
    """

    def __init__(self, no_ordering=False, skip_single_order=True):
        self.parsed = []
        self.how = []
        self.combined = None
        self.no_ordering = no_ordering   # without prompt 2, prompt 3 gets answer 1 in its own order
        # When answer 1 lists a single practice, its order is the only possible one: prompt 2 is not asked and
        # answer 2 is filled in here (marked "auto": true). The model tends to argue with its own one-practice
        # answer on the order prompt (adding practices, or thinking until the token limit).
        self.skip_single_order = skip_single_order
        self.order_skipped = False

    def check(self, turn, text):
        try:
            obj, how = parse_json_answer(text)
            if turn == 1:
                check_answer1(obj)
            elif turn == 2:
                check_answer2(obj, self.parsed[0])
            else:
                check_answer3(obj, self.combined)
        except ValueError as e:
            return f"answer {turn}: {e}"
        self.parsed.append(obj)
        self.how.append(how)
        if turn == 2:
            self.combined = combine(self.parsed[0], obj)
        elif turn == 1 and self.no_ordering:
            self.combined = obj
        elif turn == 1 and self.skip_single_order and len(obj["practices_used"]) == 1:
            only = obj["practices_used"][0]
            auto = {"ordering": [{"order": 1, "practice": only["practice"], "step": only["why"]}],
                    "why": "Answer 1 lists a single practice, so its order is the only possible one; "
                           "the order prompt (prompt 2) was not asked.",
                    "auto": True}
            check_answer2(auto, obj)   # same rules as a real answer 2
            self.parsed.append(auto)
            self.how.append("auto (one practice in answer 1)")
            self.combined = combine(obj, auto)
            self.order_skipped = True
        return None


STATUSES = ("correct", "failed", "not_reached", "cannot_tell")
ERROR_TYPES = ("practice", "math_fact", "guess")


def check_diagnosis(obj, analysis):
    """Rules for answer 4, the diagnosis of one wrong answer (see prompts.PROMPT_RESPONSE_4). Returns the first
    failed practice (or None). Raises ValueError on the first problem."""
    for key in ("reconstruction", "explanation"):
        _why(obj, "answer 4", key)
    steps = obj.get("steps")
    if not isinstance(steps, list) or not steps:
        raise ValueError("\"steps\" must be a non-empty list")
    want = [it["practice"] for it in analysis["practices_used"]]
    got = []
    for i, st in enumerate(steps, 1):
        where = f"steps[{i}]"
        if not isinstance(st, dict):
            raise ValueError(f"{where} must be an object")
        if st.get("status") not in STATUSES:
            raise ValueError(f"{where}: \"status\" must be one of {', '.join(STATUSES)}, got {st.get('status')!r}")
        _why(st, where)
        got.append(st.get("practice"))
    if got != want:
        raise ValueError(f"\"steps\" must list the analysis's practices in order ({', '.join(want)}), got {', '.join(map(str, got))}")
    et = obj.get("error_type")
    if et not in ERROR_TYPES:
        raise ValueError(f"\"error_type\" must be one of {', '.join(ERROR_TYPES)}, got {et!r}")
    failed = [st["practice"] for st in steps if st["status"] == "failed"]
    if et in ("practice", "math_fact") and not failed:
        raise ValueError(f"error_type {et} needs at least one step with status \"failed\"")
    if et == "guess" and failed:
        raise ValueError("error_type guess must not have a \"failed\" step")
    if et == "math_fact" and not (isinstance(obj.get("math_fact"), str) and obj["math_fact"].strip()):
        raise ValueError("error_type math_fact needs the fact in \"math_fact\"")
    if obj.get("confidence") not in ("high", "medium", "low"):
        raise ValueError(f"\"confidence\" must be high, medium or low, got {obj.get('confidence')!r}")
    return failed[0] if failed else None


class DiagnosisChecker:
    """Same interface as AnswerChecker, for the single diagnosis prompt (turn 4)."""

    def __init__(self, analysis):
        self.analysis = analysis
        self.parsed, self.how, self.failed_practice = [], [], None

    def check(self, turn, text):
        try:
            obj, how = parse_json_answer(text)
            failed = check_diagnosis(obj, self.analysis)
        except ValueError as e:
            return f"answer {turn}: {e}"
        self.parsed.append(obj)
        self.how.append(how)
        self.failed_practice = failed
        return None


# ---------------------------------------------------------------- v5 answers (label_v5.py)

V5_ERROR_TYPES = ("practice", "math_fact", "comprehension", "stopped_early", "unexplained")
V5_OUTCOMES = ("correct",) + V5_ERROR_TYPES
V5_NEEDS_PRACTICE = ("practice", "math_fact", "stopped_early")


def _text_field(obj, key, where):
    value = obj.get(key, "")
    if not isinstance(value, str):
        raise ValueError(f"{where}: \"{key}\" must be a string")
    return value.strip()


def _int_equal(value, want):
    return isinstance(value, int) and not isinstance(value, bool) and value == want


def _check_v5_failure(obj, where, outcome, solution_practices):
    """failed_practice / math_fact / comprehension of one outcome (the whole answer, or one skill of by_skill)."""
    fp = _text_field(obj, "failed_practice", where)
    fact = _text_field(obj, "math_fact", where)
    phrase = _text_field(obj, "comprehension", where)
    if outcome in V5_NEEDS_PRACTICE:
        if fp not in P.PRACTICES:
            raise ValueError(f"{where}: {outcome} needs \"failed_practice\", one of the six practices, got {fp!r}")
        if fp not in solution_practices:
            raise ValueError(f"{where}: \"failed_practice\" {fp!r} is not the practice of any step in \"solution\"")
    elif fp:
        raise ValueError(f"{where}: \"failed_practice\" must be empty for {outcome}")
    if (outcome == "math_fact") != bool(fact):
        raise ValueError(f"{where}: \"math_fact\" must be filled in for math_fact, and only then")
    if (outcome == "comprehension") != bool(phrase):
        raise ValueError(f"{where}: \"comprehension\" must be filled in for comprehension, and only then")
    return fp or None


def check_v5_wrong(obj, skill_codes):
    """Rules for answer 5, the diagnosis of one wrong answer (see prompts.RESPONSE_V5_WRONG). Returns the failed
    practice (or None). Raises ValueError on the first problem."""
    sol = obj.get("solution")
    if not isinstance(sol, list) or not sol:
        raise ValueError("\"solution\" must be a non-empty list")
    practices = set()
    for i, st in enumerate(sol, 1):
        where = f"solution[{i}]"
        if not isinstance(st, dict):
            raise ValueError(f"{where} must be an object")
        if not _int_equal(st.get("step"), i):
            raise ValueError(f"{where}: \"step\" must be {i}")
        if st.get("skill") not in skill_codes:
            raise ValueError(f"{where}: \"skill\" must be one of {', '.join(skill_codes)}, got {st.get('skill')!r}")
        if st.get("practice") not in P.PRACTICES:
            raise ValueError(f"{where}: unknown practice {st.get('practice')!r}")
        _why(st, where, "does")
        practices.add(st["practice"])
    _why(obj, "answer 5", "student_process")
    et = obj.get("error_type")
    if et not in V5_ERROR_TYPES:
        raise ValueError(f"\"error_type\" must be one of {', '.join(V5_ERROR_TYPES)}, got {et!r}")
    failed = _check_v5_failure(obj, "answer 5", et, practices)
    by = obj.get("by_skill", [])
    if not isinstance(by, list):
        raise ValueError("\"by_skill\" must be a list")
    if len(skill_codes) >= 2:
        got = [b.get("skill") if isinstance(b, dict) else None for b in by]
        if got != list(skill_codes):
            raise ValueError(f"\"by_skill\" must have one entry per skill, in order ({', '.join(skill_codes)}), "
                             f"got {', '.join(map(str, got)) or 'none'}")
        outcomes = []
        for b in by:
            where = f"by_skill[{b['skill']}]"
            oc = b.get("outcome")
            if oc not in V5_OUTCOMES:
                raise ValueError(f"{where}: \"outcome\" must be one of {', '.join(V5_OUTCOMES)}, got {oc!r}")
            _check_v5_failure(b, where, oc, practices)
            outcomes.append(oc)
        if et not in outcomes:
            raise ValueError(f"\"error_type\" {et!r} must be the outcome of at least one skill in \"by_skill\" "
                             f"(got {', '.join(outcomes)})")
    _why(obj, "answer 5", "explanation")
    if obj.get("confidence") not in ("high", "medium", "low"):
        raise ValueError(f"\"confidence\" must be high, medium or low, got {obj.get('confidence')!r}")
    return failed


def check_v5_problem(obj, skill_codes, has_evidence):
    """Rules for answer 6, the item's labels (see prompts.RESPONSE_V5_PROBLEM). Returns the derived labels:
    {"ordering": practices in order of first use, "practices_used": that list as answer-1-style entries,
    "skill_practices": {code: [practice, ...]}}. Raises ValueError on the first problem."""
    sk = obj.get("skills")
    if not isinstance(sk, list):
        raise ValueError("\"skills\" must be a list")
    got = [s.get("skill") if isinstance(s, dict) else None for s in sk]
    if got != list(skill_codes):
        raise ValueError(f"\"skills\" must list the item's skills in order ({', '.join(skill_codes)}), "
                         f"got {', '.join(map(str, got)) or 'none'}")
    entries, per_skill = [], {}
    for s in sk:
        where = f"skills[{s['skill']}]"
        pu = s.get("practices_used")
        if not isinstance(pu, list):
            raise ValueError(f"{where}: \"practices_used\" must be a list")
        note = _text_field(s, "not_exercised", where)
        if not pu and not note:
            raise ValueError(f"{where}: a skill with no practices needs \"not_exercised\"")
        if pu and note:
            raise ValueError(f"{where}: \"not_exercised\" must be empty when the skill has practices")
        names, last = [], 0
        for j, it in enumerate(pu, 1):
            w = f"{where}.practices_used[{j}]"
            if not isinstance(it, dict):
                raise ValueError(f"{w} must be an object")
            if it.get("practice") not in P.PRACTICES:
                raise ValueError(f"{w}: unknown practice {it.get('practice')!r}")
            if it["practice"] in names:
                raise ValueError(f"{w}: {it['practice']} is listed twice under this skill")
            order = it.get("order")
            if not isinstance(order, int) or isinstance(order, bool) or order <= last:
                raise ValueError(f"{w}: \"order\" must be a whole number larger than the one before it")
            _why(it, w)
            _why(it, w, "likely_errors")
            last = order
            names.append(it["practice"])
            entries.append((order, it))
        per_skill[s["skill"]] = names
    orders = sorted(o for o, _ in entries)
    if not entries:
        raise ValueError("no practice is used under any skill")
    if orders != list(range(1, len(orders) + 1)):
        raise ValueError(f"the \"order\" numbers across all skills must be 1, 2, 3, ... once each; got {orders}")
    used, seen_items = [], {}
    for _, it in sorted(entries, key=lambda e: e[0]):
        if it["practice"] not in used:
            used.append(it["practice"])
            seen_items[it["practice"]] = it
    facts = obj.get("math_facts", [])
    if not isinstance(facts, list):
        raise ValueError("\"math_facts\" must be a list")
    for i, f in enumerate(facts, 1):
        where = f"math_facts[{i}]"
        if not isinstance(f, dict):
            raise ValueError(f"{where} must be an object")
        if f.get("skill") not in skill_codes:
            raise ValueError(f"{where}: \"skill\" must be one of {', '.join(skill_codes)}, got {f.get('skill')!r}")
        _why(f, where, "fact")
    not_used = obj.get("practices_not_used")
    if not isinstance(not_used, list):
        raise ValueError("\"practices_not_used\" must be a list")
    nu = []
    for i, it in enumerate(not_used, 1):
        where = f"practices_not_used[{i}]"
        if not isinstance(it, dict) or it.get("practice") not in P.PRACTICES:
            raise ValueError(f"{where}: unknown practice {it.get('practice') if isinstance(it, dict) else it!r}")
        _why(it, where)
        if it["practice"] in used:
            raise ValueError(f"{where}: {it['practice']} is also used under a skill")
        if it["practice"] in nu:
            raise ValueError(f"{where}: {it['practice']} is listed twice")
        nu.append(it["practice"])
    missing = [p for p in P.PRACTICES if p not in used and p not in nu]
    if missing:
        raise ValueError(f"missing (neither used nor in practices_not_used): {', '.join(missing)}")
    top = obj.get("top_practice")
    if top not in used:
        raise ValueError(f"\"top_practice\" must be one of the practices used ({', '.join(used)}), got {top!r}")
    basis = obj.get("top_practice_basis")
    if basis not in ("evidence", "judgment"):
        raise ValueError(f"\"top_practice_basis\" must be evidence or judgment, got {basis!r}")
    if basis == "evidence" and not has_evidence:
        raise ValueError("\"top_practice_basis\" is evidence, but no analysis of wrong answers was given")
    _why(obj, "answer 6", "top_practice_why")
    _text_field(obj, "comprehension_note", "answer 6")
    flat = [{"order": i, "practice": p, "why": seen_items[p]["why"], "likely_errors": seen_items[p]["likely_errors"]}
            for i, p in enumerate(used, 1)]
    return {"ordering": used, "practices_used": flat, "skill_practices": per_skill}


# ---------------------------------------------------------------- v6 answers (label_v6.py; prompts.V6_RESPONSE)

V6_ERROR_TYPES = ("practice", "guess", "misunderstood", "unsure")    # the labeling app's kinds of error
V6_STEP_STATUS = ("knows_how", "struggles", "unsure")   # the app's statuses of a practice step (schema 4): student knows how to / struggles with / can't tell


def _step_number(value):
    """A step number written as 3 or "3"; None otherwise."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return None


def _v6_steps(steps, where, allow_empty=False):
    """A numbered list of {"step", "does", "work"} (prompt 4)."""
    if not isinstance(steps, list) or (not steps and not allow_empty):
        raise ValueError(f"{where}: \"steps\" must be a non-empty list")
    out = []
    for i, s in enumerate(steps, 1):
        if not isinstance(s, dict):
            raise ValueError(f"{where}: step {i} must be an object")
        if _step_number(s.get("step")) != i:
            raise ValueError(f"{where}: the steps must be numbered 1, 2, 3, ...; step {i} has {s.get('step')!r}")
        _why(s, f"{where} step {i}", "does")
        out.append({"step": i, "does": s["does"].strip(), "work": _text_field(s, "work", f"{where} step {i}")})
    return out


def check_v6_psp(obj):
    """Answer 1, the problem-solving process: {"1": "<step>", "2": "<step>", ...}, the keys numbered 1, 2, 3, ... in
    order, each value a non-empty string. Returns {"steps": [{"step": n, "text": "..."}]}."""
    if not isinstance(obj, dict) or not obj:
        raise ValueError("answer 1: the answer must be a non-empty JSON object {\"1\": \"...\", \"2\": \"...\", ...}")
    steps = []
    for i, (k, v) in enumerate(obj.items(), 1):
        if _step_number(k) != i:
            raise ValueError(f"answer 1: the keys must be the step numbers 1, 2, 3, ... in order; key {i} is {k!r}")
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            v = str(v)
        if not isinstance(v, str) or not v.strip():
            raise ValueError(f"answer 1: step {i} must be a non-empty string")
        steps.append({"step": i, "text": " ".join(v.split())})
    return {"steps": steps}


def _v6_practice(name, names):
    t = " ".join(str(name or "").split()).lower()
    return next((n for n in names if n.lower() == t), None)


def check_v6_practice_steps(obj, n_psp, names):
    """Answer 2, the practice steps. Every process step 1..n_psp is in at least one practice step or in
    "unlabeled_steps", never both. Returns {"steps": [{id, practice, psp_steps, note, why}], "unlabeled": [...]}."""
    ps = obj.get("practice_steps")
    if not isinstance(ps, list) or not ps:
        raise ValueError("answer 2: \"practice_steps\" must be a non-empty list")
    steps, ids, covered = [], set(), set()
    for i, s in enumerate(ps, 1):
        where = f"answer 2 practice step {i}"
        if not isinstance(s, dict):
            raise ValueError(f"{where} must be an object")
        sid = str(s.get("id") or "").strip()
        if not sid:
            raise ValueError(f"{where}: \"id\" is missing")
        if sid in ids:
            raise ValueError(f"answer 2: the id {sid} is used twice")
        ids.add(sid)
        practice = _v6_practice(s.get("practice"), names)
        if not practice:
            raise ValueError(f"{where}: \"practice\" must be one of {', '.join(names)}, got {s.get('practice')!r}")
        nums = s.get("psp_steps")
        if not isinstance(nums, list) or not nums:
            raise ValueError(f"{where}: \"psp_steps\" must be a non-empty list of process step numbers")
        nums = [_step_number(x) for x in nums]
        if any(x is None or x < 1 or x > n_psp for x in nums):
            raise ValueError(f"{where}: \"psp_steps\" must hold step numbers from 1 to {n_psp}")
        covered.update(nums)
        _why(s, where, "note")
        _why(s, where, "why")
        steps.append({"id": sid, "practice": practice, "psp_steps": sorted(set(nums)), "note": s["note"].strip(),
                      "why": s["why"].strip()})
    unl = obj.get("unlabeled_steps") or []
    if not isinstance(unl, list):
        raise ValueError("answer 2: \"unlabeled_steps\" must be a list")
    unlabeled = []
    for j, u in enumerate(unl, 1):
        where = f"answer 2 unlabeled step {j}"
        if not isinstance(u, dict):
            raise ValueError(f"{where} must be an object")
        n = _step_number(u.get("step"))
        if n is None or n < 1 or n > n_psp:
            raise ValueError(f"{where}: \"step\" must be a step number from 1 to {n_psp}")
        if n in covered:
            raise ValueError(f"answer 2: process step {n} is both in a practice step and in \"unlabeled_steps\"")
        _why(u, where, "why")
        unlabeled.append({"step": n, "why": u["why"].strip()})
    missing = sorted(set(range(1, n_psp + 1)) - covered - {u["step"] for u in unlabeled})
    if missing:
        raise ValueError(f"answer 2: process step(s) {', '.join(map(str, missing))} are in no practice step and not "
                         f"in \"unlabeled_steps\"")
    return {"steps": steps, "unlabeled": unlabeled}


def check_v6_order_top(obj, ids):
    """Answer 3: "order" is a permutation of the practice step ids, "top_step" one of them. Returns
    {"order": [...], "top_step"}."""
    order = obj.get("order")
    if not isinstance(order, list) or not all(isinstance(x, str) for x in order):
        raise ValueError("answer 3: \"order\" must be a list of practice step ids")
    order = [x.strip() for x in order]
    if sorted(order) != sorted(ids):
        raise ValueError(f"answer 3: \"order\" must list each of the ids {', '.join(ids)} exactly once, got "
                         f"{', '.join(order)}")
    _why(obj, "answer 3", "order_why")
    top = str(obj.get("top_step") or "").strip()
    if top not in ids:
        raise ValueError(f"answer 3: \"top_step\" must be one of {', '.join(ids)}, got {obj.get('top_step')!r}")
    _why(obj, "answer 3", "top_why")
    return {"order": order, "top_step": top}


def check_v6_student_process(obj, n_psp):
    """Answer 4, the students' process. Returns {"steps", "departs_at" (a step number or None), "plausible"}."""
    plausible = str(obj.get("plausible") or "").strip().lower()
    if plausible not in ("yes", "no"):
        raise ValueError(f"answer 4: \"plausible\" must be yes or no, got {obj.get('plausible')!r}")
    proc = obj.get("student_process")
    if proc is None and plausible == "no":
        proc = []
    steps = _v6_steps(proc, "answer 4", allow_empty=plausible == "no")
    d = obj.get("departs_at")
    departs = None if str(d).strip().lower() in ("none", "") or d is None else _step_number(d)
    if departs is None and str(d).strip().lower() not in ("none", "", "null"):
        raise ValueError(f"answer 4: \"departs_at\" must be a step number of the correct process or none, got {d!r}")
    if departs is not None and not 1 <= departs <= n_psp:
        raise ValueError(f"answer 4: \"departs_at\" must be from 1 to {n_psp} (or none), got {departs}")
    _why(obj, "answer 4", "summary")
    return {"steps": steps, "departs_at": departs, "plausible": plausible == "yes"}


def check_v6_error(obj, tags):
    """Answer 5: the kind of error and, for a practice error, a status for every step tag in order, at least one
    marked "struggles". Steps given for another kind of error are dropped. Returns {"error_type", "statuses": [(tag, status)],
    "struggles_tags": [...]}."""
    et = str(obj.get("error_type") or "").strip().lower()
    if et not in V6_ERROR_TYPES:
        raise ValueError(f"answer 5: \"error_type\" must be one of {', '.join(V6_ERROR_TYPES)}, got {obj.get('error_type')!r}")
    _why(obj, "answer 5", "error_why")
    if et != "practice":
        return {"error_type": et, "statuses": [], "struggles_tags": []}
    steps = obj.get("steps")
    if not isinstance(steps, list) or len(steps) != len(tags):
        raise ValueError(f"answer 5: a practice error needs \"steps\" with one entry per practice step "
                         f"({', '.join(tags)}), in order")
    statuses = []
    for want, s in zip(tags, steps):
        if not isinstance(s, dict):
            raise ValueError(f"answer 5: step {want} must be an object")
        tag = "".join(str(s.get("tag") or "").split()).upper()
        if tag != want.upper():
            raise ValueError(f"answer 5: the steps must be {', '.join(tags)} in this order; got {s.get('tag')!r} "
                             f"where {want} should be")
        st = str(s.get("status") or "").strip().lower().replace(" ", "_").replace("-", "_")
        if st not in V6_STEP_STATUS:
            raise ValueError(f"answer 5: the status of {want} must be one of {', '.join(V6_STEP_STATUS)}, got "
                             f"{s.get('status')!r}")
        _why(s, f"answer 5 step {want}", "why")
        statuses.append((want, st))
    struggles = [t for t, st in statuses if st == "struggles"]
    if not struggles:
        raise ValueError("answer 5: a practice error needs at least one step marked struggles (a step the students struggle with)")
    return {"error_type": et, "statuses": statuses, "struggles_tags": struggles}


# ---------------------------------------------------------------- run directory and row logs

def row_path(run_dir, row):
    return os.path.join(run_dir, "rows", f"row_{row:05d}.json")


def load_row(run_dir, row):
    p = row_path(run_dir, row)
    if not os.path.exists(p):
        return None
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def write_json_atomic(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2, default=str)
    os.replace(tmp, path)


def package_versions(names):
    from importlib import metadata
    out = {}
    for n in names:
        try:
            out[n] = metadata.version(n)
        except metadata.PackageNotFoundError:
            out[n] = None
    return out


def git_commit():
    try:
        return subprocess.run(["git", "rev-parse", "HEAD"], cwd=HERE, capture_output=True,
                              text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def environment_info():
    return {
        "python": sys.version,
        "platform": platform.platform(),
        "hostname": platform.node(),
        "git_commit": git_commit(),
        "packages": package_versions(["anthropic", "openai", "google-genai", "vllm", "transformers", "torch"]),
    }


# ---------------------------------------------------------------- merge into Problems.csv

def _raise_field_limit():
    limit = sys.maxsize
    while True:
        try:
            csv.field_size_limit(limit)
            return
        except OverflowError:
            limit //= 10


OUTPUT_SUFFIXES = ["reasoning", "ordering_reasoning", "top_practice", "top_practice_reasoning"]


def output_columns(prefix):
    return [f"{prefix}_{s}" for s in OUTPUT_SUFFIXES]


def merge_into_csv(run_dir, prefix, csv_path, backup_dir, replace_prefix=None):
    """Write the output columns for every row of the run that finished with status "ok".

    <prefix>_reasoning:              answer 1 reordered as answer 2 says (compact JSON; its practices_used
                                     order is the final ordering)
    <prefix>_ordering_reasoning:     answer 2, the order, as compact JSON (each step, and why this order)
    <prefix>_top_practice:           answer 3's top_practice
    <prefix>_top_practice_reasoning: answer 3's why
    (Logs of the two-prompt version have no answer 2 order: <prefix>_reasoning is answer 1 and
    <prefix>_ordering_reasoning stays empty.)

    replace_prefix: the columns <replace_prefix>_* are renamed to <prefix>_* in place (same position) and
    emptied first, so they hold only this run's values. Without it, rows not in the run keep whatever the
    columns already held, and new columns are added after the existing ones.

    Rows are matched by position (data row number), because some problem_ids repeat. The CSV is
    written with the same dialect as the original (minimal quoting, LF line endings, UTF-8).
    """
    _raise_field_limit()
    with open(csv_path, encoding="utf-8", newline="") as f:
        table = list(csv.reader(f))
    header, body = table[0], table[1:]
    width = len(header)
    for r in body:
        r.extend([""] * (width - len(r)))
    pid_col = header.index("problem_id")
    cols = output_columns(prefix)
    replaced = []
    if replace_prefix and replace_prefix != prefix:
        old = [f"{replace_prefix}_{s}" for s in OUTPUT_SUFFIXES if f"{replace_prefix}_{s}" in header]
        if old and any(c in header for c in cols):
            raise ValueError(f"{csv_path} has both {replace_prefix}_* and {prefix}_* columns; remove one set first")
        for j, name in enumerate(header):
            if name in old:
                header[j] = prefix + name[len(replace_prefix):]
                replaced.append(name)
        # (no old columns: an earlier merge already replaced them; the columns are still rewritten in full)
    for c in cols:
        if c not in header:
            # put a missing column right after the output column before it, if that one exists
            prev = [header.index(p) for p in cols[:cols.index(c)] if p in header]
            at = prev[-1] + 1 if prev else len(header)
            header.insert(at, c)
            for r in body:
                r.insert(at, "")
    idx = [header.index(c) for c in cols]
    if replace_prefix:
        for r in body:
            for j in idx:
                r[j] = ""

    rows_dir = os.path.join(run_dir, "rows")
    written, skipped = 0, 0
    for name in sorted(os.listdir(rows_dir)) if os.path.isdir(rows_dir) else []:
        if not name.endswith(".json"):
            continue
        with open(os.path.join(rows_dir, name), encoding="utf-8") as f:
            rec = json.load(f)
        final = rec.get("final") or {}
        if final.get("status") != "ok":
            skipped += 1
            continue
        i = rec["row"] - 1
        if str(body[i][pid_col]) != str(rec["problem_id"]):
            raise ValueError(f"row {rec['row']}: problem_id {body[i][pid_col]} in CSV, "
                             f"{rec['problem_id']} in the run log")
        if "answer3_json" in final:          # three prompts
            body[i][idx[0]] = json.dumps(final["combined_json"], ensure_ascii=False)
            body[i][idx[1]] = json.dumps(final["answer2_json"], ensure_ascii=False) if final.get("answer2_json") else ""
            top = final["answer3_json"]
        else:                                # two-prompt logs (e.g. qwen3_30b_v2)
            body[i][idx[0]] = json.dumps(final["answer1_json"], ensure_ascii=False)
            top = final["answer2_json"]
        body[i][idx[2]] = top["top_practice"]
        body[i][idx[3]] = top["why"]
        written += 1

    os.makedirs(backup_dir, exist_ok=True)
    backup = os.path.join(backup_dir, f"Problems.before_{prefix}.csv")
    with open(csv_path, "rb") as src, open(backup, "wb") as dst:
        dst.write(src.read())
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(csv_path), suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f, lineterminator="\n", quoting=csv.QUOTE_MINIMAL)
        w.writerow(header)
        w.writerows(body)
    os.replace(tmp, csv_path)
    return {"written": written, "skipped_unfinished": skipped, "columns": cols, "backup": backup,
            "replaced": replaced}


def write_columns(csv_path, backup_dir, prefix, suffixes, values):
    """Write the columns <prefix>_<suffix> of csv_path (label_v5.py). values: {row: (problem_id, [one value per
    suffix])}, rows 1-based. Missing columns are added at the end; rows not in values keep what they hold. Rows are
    matched by position and checked by problem_id. Same dialect and backup as merge_into_csv."""
    _raise_field_limit()
    with open(csv_path, encoding="utf-8", newline="") as f:
        table = list(csv.reader(f))
    header, body = table[0], table[1:]
    for c in [f"{prefix}_{s}" for s in suffixes]:
        if c not in header:
            header.append(c)
    width = len(header)
    for r in body:
        r.extend([""] * (width - len(r)))
    pid_col = header.index("problem_id")
    idx = [header.index(f"{prefix}_{s}") for s in suffixes]
    for row, (pid, vals) in values.items():
        r = body[row - 1]
        if str(r[pid_col]).strip() != str(pid).strip():
            raise ValueError(f"row {row}: problem_id {r[pid_col]} in CSV, {pid} in the run log")
        for j, v in zip(idx, vals):
            r[j] = v
    os.makedirs(backup_dir, exist_ok=True)
    backup = os.path.join(backup_dir, f"Problems.before_{prefix}.csv")
    with open(csv_path, "rb") as src, open(backup, "wb") as dst:
        dst.write(src.read())
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(csv_path), suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f, lineterminator="\n", quoting=csv.QUOTE_MINIMAL)
        w.writerow(header)
        w.writerows(body)
    os.replace(tmp, csv_path)
    return {"written": len(values), "columns": [header[j] for j in idx], "backup": backup}


# ---------------------------------------------------------------- progress and time estimate

def hm(seconds):
    """seconds -> '2h05m' or '7m'."""
    m = int(seconds // 60)
    return f"{m // 60}h{m % 60:02d}m" if m >= 60 else f"{m}m"


class Progress:
    """A PROGRESS line in the log every `every` seconds (default 10 min) and at the end of each round:
    done / total (%), and from the speed so far, the time left and the clock time it should finish.

    The clock starts when the first round starts, so model loading does not count. Results come in batches of up
    to --batch-size, so the first estimate appears once the first batch is back, and estimates firm up over time.
    An item counts as finished when it is ok or has failed every attempt (items waiting for a retry do not count)."""

    def __init__(self, total, done_before, to_run, unit, every=600):
        self.total, self.done_before, self.to_run, self.unit, self.every = total, done_before, to_run, unit, every
        self.finished = 0
        self.start = time.time()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._beat, daemon=True)
        self._thread.start()

    def _beat(self):
        while not self._stop.wait(self.every):
            self.report()

    def add(self, n=1):
        self.finished += n

    def report(self, label=""):
        elapsed = time.time() - self.start
        done = self.done_before + self.finished
        pct = 100.0 * done / self.total if self.total else 100.0
        line = (f"PROGRESS{label}: {done} of {self.total} {self.unit} done ({pct:.1f}%); "
                f"{self.finished} finished in {hm(elapsed)} in this run")
        left_n = self.to_run - self.finished
        if left_n <= 0:
            line += "; all finished"
        elif self.finished:
            left = elapsed / self.finished * left_n
            line += (f"; about {hm(left)} left at this speed "
                     f"(around {datetime.now() + timedelta(seconds=left):%a %d %b %H:%M})")
        else:
            line += "; no estimate yet (waiting for the first batch of results)"
        print(line, flush=True)

    def stop(self):
        self._stop.set()
