#!/usr/bin/env python3
"""
The prompts of the KT experiment jobs (kt_experiments.py; deck "rough 2", slides 64-70): one builder for every job,
each a small change to the base, Filtered + practice (kt_filtered.py, practice_only), written as a spec:

    history=selected   selected | random | all | skill
                       selected: kt_filtered.select (for each practice the new problem needs, the most recent right and
                       wrong answer on same skill + same practice, same skill + other practice, linked skill + same
                       practice, other skill + same practice; plus the current session)
                       random: as many earlier answers as `selected` would show, drawn at random (seeded per
                       prediction), oldest first; all: every earlier answer; skill: the most recent right and wrong
                       answer on the same skill and on a linked skill, plus the session (no practice matching)
    names=real         real | undefined | ids          the Skill fields (ids: a fixed "Skill 17" per skill)
    practices=why      why | names | top | none | shuffled
                       why: practices in order with the reason for each, and the top practice (the base); names: the
                       same without reasons; top: the top practice only; none: no practice text anywhere (no blocks,
                       no definitions, no practice names in the diagnoses); shuffled: every practice field shows the
                       practices of another problem (a fixed derangement), the control
    diagnoses=full     full | kind      kind: each answer analysis cut to its kind (correct / after help / uncommon /
                                        common), no failed step and no reconstruction
    problem=text       text | none      none: no problem text, options, correct answer or student's answer text, so
                                        each problem is only its type, hint/answer flags and the other fields of the
                                        spec; student_answer is asked as "" (KT only). With practices=why or
                                        diagnoses=full (R24, R25) the reasons and diagnoses can still quote the problem
    difficulty=0       1: every problem gets "Difficulty: X% of other students answered it right ..." (non-paper students)
    profile=0          1: the Student Profile table (kt_student_profile.py) before the problems
    irt=0              1: every problem gets "Chance this student is right: p" (2PL from Code/tools/fit_irt.js, the
                       student's ability estimated from their answers before that problem)
    lookup=0           1: the new problem's common wrong answers (counted on the non-paper students only), each with its
                       diagnosis, shuffled, without counts, and the lookup instructions (kt_wrong_lookup.py)
    paper=0            1: the paper's own prompts (kt_inference_base.create_user_prompt); with names=real the Skill
                       fields carry the real skill names instead of "Undefined"
    stage2=0           1: the second stage of the two-stage job: "This student answered this problem incorrectly."
    irt_alone=0        1: no prompt; the "prompt" is {"p": chance right, "key": correct answer} for the IRT-only job

The prompt text is the existing text: removing an ingredient removes its sentences; the few new lines are one sentence
each. Labels: descriptors-only (Problems.csv qwen35_122b_noex_*, kt_practice_benchmark.LABEL_PREFIX); diagnoses: the
Chapter 3 run (kt_practice_benchmark.DIAG_CSV). The default spec reproduces Filtered + practice exactly
(kt_experiments.py check-base).
"""

import json
import math
import os
import random
import re
from dataclasses import dataclass, fields

import kt_filtered as KF
import kt_practice_benchmark as KP
import kt_student_profile as SP
import kt_wrong_lookup as WL

B = KP.B
SEED = 2026
NONPAPER_LOOKUP = os.path.join(KP.REPO_DIR, "Results", "kt_profile", "common_wrong_nonpaper.json")
MIN_LOOKUP_STUDENTS = 3

# ---------------------------------------------------------------------------------------------- the spec

CHOICES = {"history": ("selected", "random", "all", "skill"), "names": ("real", "undefined", "ids"),
           "practices": ("why", "names", "top", "none", "shuffled"), "diagnoses": ("full", "kind"),
           "problem": ("text", "none")}
FLAGS = ("difficulty", "profile", "irt", "lookup", "paper", "stage2", "irt_alone")


@dataclass(frozen=True)
class Variant:
    history: str = "selected"
    names: str = "real"
    practices: str = "why"
    diagnoses: str = "full"
    problem: str = "text"
    difficulty: int = 0
    profile: int = 0
    irt: int = 0
    lookup: int = 0
    paper: int = 0
    stage2: int = 0
    irt_alone: int = 0

    def spec(self):
        base = Variant()
        return ",".join(f"{f.name}={getattr(self, f.name)}" for f in fields(self)
                        if getattr(self, f.name) != getattr(base, f.name)) or "base"


def parse_spec(spec):
    """'history=all,irt=1' -> Variant. 'base' or '' is the base. paper=1 without names= keeps "Undefined"."""
    kw = {}
    for part in (p.strip() for p in (spec or "").split(",")):
        if not part or part == "base":
            continue
        if "=" not in part:
            raise SystemExit(f"bad spec part {part!r}: use key=value")
        k, v = (x.strip() for x in part.split("=", 1))
        if k in CHOICES:
            if v not in CHOICES[k]:
                raise SystemExit(f"{k} must be one of {', '.join(CHOICES[k])}")
            kw[k] = v
        elif k in FLAGS:
            kw[k] = int(v)
        else:
            raise SystemExit(f"unknown spec key {k!r} (known: {', '.join(list(CHOICES) + list(FLAGS))})")
    if kw.get("paper") and "names" not in kw:
        kw["names"] = "undefined"
    v = Variant(**kw)
    if v.paper and any(getattr(v, k) != getattr(Variant(), k) for k in
                       ("history", "practices", "diagnoses", "difficulty", "profile", "irt", "lookup", "stage2")):
        raise SystemExit("paper=1 only combines with names=real|undefined")
    if v.paper and v.names == "ids":
        raise SystemExit("paper=1 only combines with names=real|undefined")
    if v.stage2 and not v.lookup:
        raise SystemExit("stage2=1 needs lookup=1 (the two-stage job uses R17's prompt)")
    if v.problem == "none" and (v.paper or v.lookup):
        # practices=why and diagnoses=full are allowed (R24, R25), though the reasons and diagnoses can quote the problem
        raise SystemExit("problem=none does not combine with paper=1 or lookup=1")
    return v


# ---------------------------------------------------------------------------------------------- system prompt
# The base's system prompt, KF.PRACTICE_ONLY_SECTION, cut into its sentences so a job can drop or swap one.

_SEL = KF.SELECTION_TEXT.split(":\n", 1)[1].replace(" The profile still counts all of the student's answers.", "")
MATCHED, SESSION, WHYLINE = _SEL.splitlines(keepends=True)
SEL_HEAD = ("\n\n---\n\nSelected Previous Problems:\n\n"
            "Instead of every previous problem, you receive selected previous problems of this student, in full:\n")
P_HEAD = "\n\n---\n\nMathematical Practices:\n\n"
P_LIST = ("Every problem below also lists the mathematical practices a student needs to solve it, in the order a student "
          "uses them, each with the reason, and its top practice (the step where the problem's difficulty lies). ")
P_ANALYSIS = ("Each past problem also has an \"Answer analysis\" of this student's first answer: correct (every practice "
              "step done correctly); a common wrong answer, with the step or math fact that went wrong and how students "
              "most likely arrived at it; an uncommon wrong answer with no diagnosis; or a wrong answer given after a "
              "hint or after seeing the answer. ")
P_NEW = "The new problem lists only the practices it needs. "
P_USE = ("Use this information about the practices, together with the rest of the student's record, to predict how the "
         "student will do. ")
P_DEFS = "The six practices, with their definitions and descriptors:\n" + KP.PRACTICE_DEFINITIONS
assert P_HEAD + P_LIST + P_ANALYSIS + P_NEW + P_USE + P_DEFS == KP.PRACTICE_SECTION
assert SEL_HEAD + MATCHED + SESSION + WHYLINE + KP.PRACTICE_SECTION == KF.PRACTICE_ONLY_SECTION

_LINKED = "(linked: a prerequisite of the new problem's skill, or a skill built on it, in the skill graph)"
assert _LINKED in MATCHED
MATCHED_SKILL = ("- Matched problems: the student's most recent right answer and most recent wrong answer on a problem of "
                 f"the same skill and on a problem of a linked skill {_LINKED}.\n")
MATCHED_NO_PRACTICE = ("- Matched problems: the student's most recent right and wrong answers on problems of the same "
                       f"skill, of a linked skill {_LINKED} and of other skills.\n")

_DIFF_BULLET = next(line for line in SP.PROFILE_SECTION.split("\n") if line.startswith("- Difficulty is"))
DIFF_SECTION = "\n\n---\n\nDifficulty:\n\n" + _DIFF_BULLET[2:]
_PROF_FIRST = SP.PROFILE_SECTION.split("Student Profile and Mathematical Practices:\n\n", 1)[1].split(
    "answers), ", 1)[0] + "answers)."
assert _PROF_FIRST.startswith("Instead of the student's full history, you receive a Student Profile")
PROFILE_SECTION = ("\n\n---\n\nStudent Profile:\n\n"
                   + _PROF_FIRST.replace("Instead of the student's full history, you receive", "You also receive") + "\n"
                   + "\n".join(line for line in SP.PROFILE_SECTION.split("Use the profile")[0].split("\n")
                               if line.startswith("- ")))
IRT_SECTION = ("\n\n---\n\nItem Response Theory (IRT):\n\n"
               "Every problem also has the chance that this student answers it right, from a two-parameter IRT model "
               "fitted to other students (not this student), with this student's ability estimated from their answers "
               "before that problem.")
NO_TEXT_SECTION = ("\n\n---\n\nNo Problem Text:\n\n"
                   "The problems are shown without their text, answer options, correct answers and the student's answer "
                   "text: each one is described only by the information listed with it. Predict skill_level and "
                   "question_level; give student_answer as an empty string.")
STAGE2_LINE = "This student answered this problem incorrectly. Predict only student_answer: the answer this student gave."


def system_section(v):
    """The text added to the paper's system prompt (KF.PRACTICE_ONLY_SECTION for the base)."""
    if v.history in ("random", "all"):
        sel = ("\n\n---\n\nPrevious Problems:\n\n"
               + ("Instead of every previous problem, you receive a random sample of this student's previous problems, "
                  "in full, oldest first.\n" if v.history == "random"
                  else "You receive every previous problem of this student, in full, oldest first.\n"))
    else:
        matched = MATCHED_SKILL if v.history == "skill" else MATCHED_NO_PRACTICE if v.practices == "none" else MATCHED
        sel = SEL_HEAD + matched + SESSION + WHYLINE
    analysis = P_ANALYSIS
    if v.diagnoses == "kind":
        old = ("a common wrong answer, with the step or math fact that went wrong and how students most likely arrived "
               "at it; an uncommon wrong answer with no diagnosis;")
        assert old in analysis
        analysis = analysis.replace(old, "a common wrong answer (one that several students gave); an uncommon wrong answer;")
    if v.practices == "none":
        prac = ("\n\n---\n\nAnswer Analysis:\n\n" + analysis.replace(" (every practice step done correctly)", "")
                + "Use this information, together with the rest of the student's record, to predict how the student "
                  "will do.")
    else:
        lst, new = P_LIST, P_NEW
        if v.practices == "names":
            lst = lst.replace(", each with the reason", "")
        elif v.practices == "top":
            lst = "Every problem below also lists its top practice (the step where the problem's difficulty lies). "
            new = "The new problem lists only its top practice. "
        prac = P_HEAD + lst + analysis + new + P_USE + P_DEFS
    out = sel + prac
    if v.difficulty:
        out += DIFF_SECTION
    if v.profile:
        out += PROFILE_SECTION
    if v.irt:
        out += IRT_SECTION
    if v.lookup:
        out += WL.LOOKUP_SECTION
    if v.problem == "none":
        out += NO_TEXT_SECTION
    return out


# ---------------------------------------------------------------------------------------------- user intro

_INTRO = (SP.USER_INTRO.replace(KF._PROFILE_LINE, "@@PROFILE@@").replace(KF._RECENT_LINE, "@@PAST@@")
          .replace(KF._NEW_LINE, "@@NEW@@"))
assert all(s in _INTRO for s in ("@@PROFILE@@", "@@PAST@@", "@@NEW@@"))


def _and(items):
    return items[0] if len(items) == 1 else " and ".join(items) if len(items) == 2 else ", ".join(items[:-1]) + ", and " + items[-1]


def user_intro(v):
    who = {"selected": "Selected previous problems of this student (matched to the new problem by skill and practice, "
                       "and every problem of the current session)",
           "skill": "Selected previous problems of this student (matched to the new problem by skill, and every problem "
                    "of the current session)",
           "random": "A random sample of this student's previous problems",
           "all": "Every previous problem of this student"}[v.history]
    if v.history == "selected" and v.practices == "none":
        who = "Selected previous problems of this student (matched to the new problem, and every problem of the current session)"
    parts = ["Timestamp, Problem, Problem Type, Options, Correct Answer, Student's First Answer, UsedHint, SawAnswer, Skill"
             if v.problem == "text" else "Timestamp, Problem Type, UsedHint, SawAnswer, Skill"]
    prac = {"why": "the practices it requires (with the reason for each) and its top practice",
            "shuffled": "the practices it requires (with the reason for each) and its top practice",
            "names": "the practices it requires and its top practice", "top": "its top practice", "none": None}[v.practices]
    extras = (["its difficulty"] if v.difficulty else []) + (["the chance this student answers it right"] if v.irt else [])
    parts += ([prac] if prac else []) + extras + ["an analysis of the student's answer"]
    past = f"    - {who}, each with: {', '.join(parts)}" + (", and why it was selected" if v.history in ("selected", "skill") else "") + ".\n"
    new_items = ["its skill"] + ({"why": ["the practices it requires"], "shuffled": ["the practices it requires"],
                                  "names": ["the practices it requires"], "top": ["its top practice"], "none": []}[v.practices])
    new_items += extras + (["its common wrong answers"] if v.lookup else [])
    new = (f"    - The new problem (with optional answer choices), {_and(new_items)}.\n" if v.problem == "text"
           else f"    - The new problem's type, {_and(new_items)} (no problem text).\n")
    return (_INTRO.replace("@@PROFILE@@", KF._PROFILE_LINE if v.profile else "")
            .replace("@@PAST@@", past).replace("@@NEW@@", new))


assert user_intro(Variant()) == KF.PRACTICE_ONLY_INTRO
assert system_section(Variant()) == KF.PRACTICE_ONLY_SECTION


# ---------------------------------------------------------------------------------------------- data

class VariantData(KF.FilteredData):
    """The base's data (labels, Ch3 diagnoses, skills, graph, difficulty), with the job's views of it."""

    def __init__(self, kt_data_dir, v):
        super().__init__(kt_data_dir, irt=False, practice_only=True)
        self.v = v
        self.irt_params = KF.load_irt() if (v.irt or v.irt_alone) else None
        codes = sorted(set(self.names) | {c for cs in self.skills.values() for c in cs})
        self.skill_id = {c: f"Skill {i}" for i, c in enumerate(codes, 1)}
        self.shuffle = {}
        if v.practices == "shuffled":   # a fixed derangement of the labeled problems: each shows another's practices
            pids = sorted(self.info.practices)
            random.Random(f"{SEED}-shuffle").shuffle(pids)
            self.shuffle = {pids[i]: pids[(i + 1) % len(pids)] for i in range(len(pids))}

    # skills
    def label(self, code):
        if self.v.names == "ids":
            return self.skill_id.get(code, "Skill ?")
        if self.v.names == "undefined":
            return "Undefined"
        return super().label(code)

    def skill_text(self, pid):
        if self.v.names == "undefined":
            return "Undefined"
        return self.skills_line(pid)

    # practices
    def shown_pid(self, pid):
        return self.shuffle.get(pid, pid)

    def block(self, pid):
        mode, info = self.v.practices, self.info
        if mode == "none":
            return ""
        pid = self.shown_pid(pid)
        if mode in ("why", "shuffled"):
            return info.block(pid)
        if pid not in info.practices:
            return "Practices: not labeled"
        top = info.top.get(pid)
        if mode == "top":
            return f"Top practice: {top}" if top else "Top practice: not labeled"
        out = "Practices (in order): " + " > ".join(p for p, _ in info.practices[pid])
        return out + (f"\nTop practice: {top}" if top else "")

    def required(self, pid):
        mode, info = self.v.practices, self.info
        if mode == "none":
            return ""
        pid = self.shown_pid(pid)
        if mode == "top":
            top = info.top.get(pid) if pid in info.practices else None
            return f"Top practice: {top}" if top else "Top practice: not labeled"
        return info.required(pid)

    # answer analyses
    def analysis(self, rec):
        v, info = self.v, self.info
        if v.diagnoses == "full" and v.practices != "none":
            return info.analysis(rec)
        kind, d = info.classify(rec)
        info.counts[kind] += 1
        if kind == "correct":
            return ("Answer analysis: Correct." if v.practices == "none"
                    else "Answer analysis: Correct: the student carried out every practice step correctly.")
        if kind == "help":
            return ("Answer analysis: Incorrect, given after asking for a hint or seeing the answer "
                    "(no diagnosis: the recorded answer may not be the student's own).")
        if v.diagnoses == "kind":
            if kind == "uncommon":
                return "Answer analysis: Incorrect: an uncommon answer."
            return f"Answer analysis: Incorrect: a common wrong answer (given by {d['students']} students)."
        if kind == "uncommon":
            return "Answer analysis: Incorrect: an uncommon answer (no diagnosis available)."
        et, fact = d["error_type"], KP.one_line(d["math_fact"])
        what = ("a step went wrong" if et == "practice" else
                f"a wrong or missing math fact: {fact.rstrip('.')}" if et == "math_fact" else
                "no reasonable process gives this answer (a guess)")
        return (f"Answer analysis: Incorrect: a common wrong answer (given by {d['students']} students). Error: {what}. "
                f"How students most likely got it: {KP.one_line(d['reconstruction'])}. {KP.one_line(d['explanation'])}")


# ---------------------------------------------------------------------------------------------- IRT chance

class Ability:
    """One student's ability (MAP on a grid, N(0, 1) prior) from their answers before a given point, and the 2PL
    chance of answering a problem right. Only the answers before that point are read."""

    def __init__(self, irt):
        import numpy as np
        self.np, self.irt = np, irt
        self.grid = np.linspace(-4, 4, 161)
        self.prior = -self.grid ** 2 / 2
        self.reset(None)

    def reset(self, records):
        self.records = records
        self.cum = [self.np.zeros_like(self.grid)]

    def theta(self, k):
        np = self.np
        while len(self.cum) <= k:
            rec = self.records[len(self.cum) - 1]
            ll = self.cum[-1]
            pid = int(rec["problem_id"])
            if pid in self.irt:
                b, a = self.irt[pid]
                p = np.clip(1 / (1 + np.exp(-a * (self.grid - b))), 1e-6, 1 - 1e-6)
                ll = ll + np.log(p if float(rec.get("discrete_score") or 0) >= 1 else 1 - p)
            self.cum.append(ll)
        return float(self.grid[int(np.argmax(self.cum[k] + self.prior))])

    def chance(self, pid, k):
        if pid not in self.irt:
            return None
        b, a = self.irt[pid]
        return 1 / (1 + math.exp(-a * (self.theta(k) - b)))


def chance_text(p):
    return ("Chance this student is right: unknown (no IRT estimate for this problem)" if p is None
            else f"Chance this student is right: {round(100 * p)}% (IRT)")


# ---------------------------------------------------------------------------------------------- lookup (non-paper)

def load_nonpaper_common():
    """problem_id -> [[answer key, answer text, students], ...]: wrong first answers without help given by at least
    MIN_LOOKUP_STUDENTS students outside the paper's 500, most students first. Computed once and cached."""
    if os.path.exists(NONPAPER_LOOKUP):
        with open(NONPAPER_LOOKUP, encoding="utf-8") as f:
            return {int(pid): v for pid, v in json.load(f)["problems"].items()}
    import pandas as pd
    paper = set(B.read_user_ids(os.path.join(B.PAPER_REF_DIR, "paper_user_ids.txt")))
    print(f"Counting common wrong answers on the students outside the paper's {len(paper)} ...")
    df = pd.read_csv(os.path.join(B.DATA_DIR, "Interactions.csv"),
                     usecols=["id", "user_id", "problem_id", "discrete_score", "answer_text", "hint_count", "saw_answer"])
    df = df.drop_duplicates("id")
    df = df[~df["user_id"].isin(paper)]
    helped = (df["hint_count"].fillna(0) > 0) | df["saw_answer"].astype(str).str.strip().str.lower().isin(["true", "1", "1.0"])
    df = df[(df["discrete_score"].fillna(0) < 1) & ~helped].copy()
    df["norm"] = df["answer_text"].map(KP.norm_answer)
    df = df[df["norm"] != ""]
    df["key"] = df["norm"].map(KP.answer_key)
    g = df.groupby(["problem_id", "key"]).agg(students=("user_id", "nunique"), text=("norm", lambda s: s.mode().iat[0]))
    g = g[g["students"] >= MIN_LOOKUP_STUDENTS].reset_index()
    out = {}
    for r in g.sort_values(["problem_id", "students", "key"], ascending=[True, False, True]).itertuples():
        out.setdefault(int(r.problem_id), []).append([r.key, r.text, int(r.students)])
    os.makedirs(os.path.dirname(NONPAPER_LOOKUP), exist_ok=True)
    with open(NONPAPER_LOOKUP, "w", encoding="utf-8") as f:
        json.dump({"meta": {"min_students": MIN_LOOKUP_STUDENTS, "students": int(df["user_id"].nunique()),
                            "excluded": "the paper's 500 students (Results/paper_reference/paper_user_ids.txt)"},
                   "problems": {str(k): v for k, v in out.items()}}, f)
    print(f"  {sum(map(len, out.values())):,} common wrong answers on {len(out):,} problems: {NONPAPER_LOOKUP}")
    return out


class TrainLookup(WL.Lookup):
    """kt_wrong_lookup.Lookup with the lists counted on the non-paper students; each answer's diagnosis comes from the
    Chapter 3 file when it has one."""

    def __init__(self, kt, info):
        super().__init__(kt, info)
        self.by_pid = {}
        for pid, items in load_nonpaper_common().items():
            rows = []
            for rank, (key, text, _students) in enumerate(items, 1):
                d = info.diag.get((pid, key))
                rows.append({**(d or {"wrong_answer": text}), "rank": rank, "_diagnosed": d is not None})
            random.Random(f"{WL.SEED}-{pid}").shuffle(rows)
            self.by_pid[pid] = rows

    def text(self, pid, user=None):
        rows = self.by_pid.get(pid) or []
        if not rows:
            return "Common wrong answers to this problem: none."
        lines = ["Common wrong answers to this problem (in no particular order):"]
        lines += [f"  - {self.shown(pid, d['wrong_answer'])}. " + (self.diagnosis(d) if d["_diagnosed"] else "No diagnosis.")
                  for d in rows]
        return "\n".join(lines)


# ---------------------------------------------------------------------------------------------- selection

_REL = re.compile(r"^(.*? skill)(?:, (?:also needs|does not need) .+?)? \((most recent (?:right|wrong) answer)\)$")
_NEED = re.compile(r"(also needs|does not need) (.+?) \(most recent")


def relation_only(why):
    out = []
    for w in why:
        m = _REL.match(w)
        s = f"{m.group(1)} ({m.group(2)})" if m else w
        if s not in out:
            out.append(s)
    return out


def select_skill(d, records, n, target, target_time):
    """R12: the most recent right and wrong answer on the same skill and on a linked skill, plus the session."""
    tskills = set(d.skills.get(int(target["problem_id"]), []))
    linked = d.linked(tskills)
    reasons, taken = {}, set()
    for i in range(n - 1, -1, -1):
        rec = records[i]
        skills = set(d.skills.get(int(rec["problem_id"]), []))
        rel = "same" if skills & tskills else "linked" if skills & linked else None
        if rel is None:
            continue
        right = d.info.classify(rec)[0] == "correct"
        if (rel, right) in taken:
            continue
        taken.add((rel, right))
        reasons.setdefault(i, []).append(f"{rel} skill (most recent {'right' if right else 'wrong'} answer)")
    for i in range(KF.session_start(records, n, target_time), n):
        reasons.setdefault(i, []).append("answered in the current session")
    return reasons


def choose(d, v, records, n, target, target_time):
    """{history index: [why]} (an empty list: no "Why selected" line)."""
    if v.history == "all":
        return {i: [] for i in range(n)}
    if v.history == "skill":
        picks = select_skill(d, records, n, target, target_time)
    else:
        picks = KF.select(d, records, n, target, target_time)
    if v.history == "random":
        k = len(picks)
        rng = random.Random(f"{SEED}-{target.get('user_id')}-{n}-{target.get('problem_id')}")
        return {i: [] for i in sorted(rng.sample(range(n), k))}
    if v.practices in ("names", "top", "none"):
        return {i: relation_only(w) for i, w in picks.items()}
    if v.practices == "shuffled":
        tpid = int(target["problem_id"])
        real = list(dict.fromkeys(p for p, _ in d.info.practices.get(tpid, [])))
        shown = list(dict.fromkeys(p for p, _ in d.info.practices.get(d.shown_pid(tpid), [])))
        m = {r: shown[j % len(shown)] for j, r in enumerate(real)} if shown else {}
        return {i: [_NEED.sub(lambda g: f"{g.group(1)} {m.get(g.group(2), g.group(2))} (most recent", s) for s in w]
                for i, w in picks.items()}
    return picks


# ---------------------------------------------------------------------------------------------- the prompt

def item_text(d, v, h, rec, why, chance):
    pid = int(rec["problem_id"])
    text = v.problem == "text"
    s = f"Timestamp: {h['timestamp']}\n"
    if text:
        s += f"Problem: {h['problem_text']}\n"
    s += f"Problem Type: {h['problem_type']}\n"
    if text and h.get("answer_options_formatted"):
        s += f"Options:\n{h['answer_options_formatted']}\n"
    if text:
        s += f"Correct Answer: {h['correct_answer']}\n"
        s += f"Student's First Answer: {h['student_answer']}\n"
    s += f"UsedHint: {h['used_hint']}\n"
    s += f"SawAnswer: {h['saw_answer']}\n"
    s += f"Skill: {d.skill_text(pid)}\n"
    block = d.block(pid)
    if block:
        s += block + "\n"
    if v.difficulty:
        s += d.diff_text(pid) + "\n"
    if v.irt:
        s += chance_text(chance) + "\n"
    s += d.analysis(rec) + "\n"
    if why:
        s += f"Why selected: {'; '.join(why)}.\n"
    return s + "---\n\n"


def build_prompt(d, v, profile, ability, history, records, new_problem, target, lookup):
    pid = int(target["problem_id"])
    n = len(history)
    p = user_intro(v) + "\n"
    if v.profile:
        p += profile.render(target, SP.to_date(new_problem.get("timestamp"))) + "\n\n"
    picks = choose(d, v, records, n, target, new_problem.get("timestamp"))
    if v.history == "all":
        p += f"**Student's Previous Problems (all {n}; oldest first):**\n\n"
    elif v.history == "random":
        p += f"**Previous Problems ({len(picks)} of the student's {n} previous answers, drawn at random; oldest first):**\n\n"
    else:
        in_session = sum(1 for why in picks.values() if "answered in the current session" in why)
        p += (f"**Selected Previous Problems ({len(picks)} of the student's {n} previous answers: matched problems and the "
              f"{in_session} problems of the current session; oldest first):**\n\n")
    if not picks:
        p += "None.\n\n"
    for i in sorted(picks):
        p += item_text(d, v, history[i], records[i], picks[i], ability.chance(int(records[i]["problem_id"]), i) if v.irt else None)
    p += "**New Problem to Predict:**\n\n"
    text = v.problem == "text"
    p += f"Timestamp: {new_problem['timestamp']}\n"
    if text:
        p += f"Problem: {new_problem['problem_text']}\n"
    p += f"Problem Type: {new_problem['problem_type']}\n"
    if text and new_problem.get("answer_options_formatted"):
        p += f"Answer Options:\n{new_problem['answer_options_formatted']}\n"
    if text:
        p += f"Correct Answer: {new_problem['correct_answer']}\n"
    p += f"Skill: {d.skill_text(pid)}\n"
    req = d.required(pid)
    if req:
        p += req + "\n"
    if v.difficulty:
        p += d.diff_text(pid) + "\n"
    if v.irt:
        p += chance_text(ability.chance(pid, n)) + "\n"
    if v.lookup:
        p += lookup.text(pid, target.get("user_id")) + "\n"
    if v.stage2:
        p += STAGE2_LINE + "\n"
    return p


# The paper's make_process_single_user and create_user_prompt are wrapped, as kt_filtered.install_filtered does: the
# wrapper keeps the student's records; the profile and the ability are advanced only up to the history's end, so they
# never see the target or anything later.
DATA = V = LOOKUP = ABILITY = CURRENT_RECORDS = PROFILE = None


def install_variant(kt, kt_data_dir, v):
    """Install job v's prompts into the paper's module (a fresh import per job). Returns the PracticeInfo or None."""
    global DATA, V, LOOKUP, ABILITY
    if getattr(kt, "_variant_installed", False) or getattr(kt, "_filtered_installed", False):
        raise RuntimeError("one job per freshly imported kt_inference_base")
    V = v
    if v.paper and v.names == "undefined":   # the paper's prompts, unchanged
        return None
    kt._variant_installed = True
    DATA = VariantData(kt_data_dir, v)
    LOOKUP = TrainLookup(kt, DATA.info) if v.lookup else None
    ABILITY = Ability(DATA.irt_params) if (v.irt or v.irt_alone) else None
    original_create, original_make = kt.create_user_prompt, kt.make_process_single_user

    def find_target(new_problem, start):
        for rec in CURRENT_RECORDS[start:]:
            if str(rec.get("end_time")) == str(new_problem.get("timestamp")) and rec.get("cleaned body") == new_problem.get("problem_text"):
                return rec
        raise RuntimeError(f"target problem not found in the student's records: {new_problem.get('timestamp')}")

    def create(student_history, new_problem, problem_df):
        global PROFILE
        n = len(student_history)
        for i in (0, n - 1) if n else ():
            if str(CURRENT_RECORDS[i].get("end_time")) != str(student_history[i].get("timestamp")):
                raise RuntimeError("history and records out of step")
        target = find_target(new_problem, n)
        tpid = int(target["problem_id"])
        if V.paper:   # names=real: the paper's prompt with the real skill names
            hist = [{**item, "node_name": DATA.skill_text(int(CURRENT_RECORDS[i]["problem_id"]))}
                    for i, item in enumerate(student_history)]
            return original_create(hist, {**new_problem, "node_name": DATA.skill_text(tpid)}, problem_df)
        if V.irt_alone:
            return json.dumps({"p": ABILITY.chance(tpid, n), "key": new_problem.get("correct_answer")})
        if V.profile:
            if PROFILE is None or PROFILE.applied > n:
                PROFILE = SP.StudentProfile(DATA)
            for i in range(PROFILE.applied, n):
                PROFILE.update(CURRENT_RECORDS[i])
        return build_prompt(DATA, V, PROFILE, ABILITY, student_history, CURRENT_RECORDS, new_problem, target, LOOKUP)

    def make(system_prompt):
        inner = original_make(system_prompt)

        def process(args):
            global CURRENT_RECORDS, PROFILE
            CURRENT_RECORDS, PROFILE = args[1], None
            if ABILITY is not None:
                ABILITY.reset(args[1])
            return inner(args)
        return process

    kt.create_user_prompt = create
    kt.make_process_single_user = make
    if not v.paper and not v.irt_alone:
        kt.BASE_SYSTEM_PROMPT = kt.BASE_SYSTEM_PROMPT + system_section(v)
    return DATA.info
