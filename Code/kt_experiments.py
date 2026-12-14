#!/usr/bin/env python3
"""
The KT experiment jobs of the deck "rough 2" (slides 56-70): Stage 0 (measure fairly), Stage 1 (one ingredient at a
time from the base), Stage 2 (combine the winners) and Stage 3 (confirm on the test students).

Every job: Qwen3-Next-80B-A3B-Instruct AWQ 4-bit, the paper's sampling (temperature 0.7, top_p 0.8, top_k 20),
bin10 / hist50, guided JSON {reasoning, skill_level, question_level, student_answer} (reasoning first), a sampling
seed per prediction (from the job's run seed and the prompt), any output that still does not parse retried (3 times,
new seeds), and strict scoring (an unparsed prediction counts as wrong). The prompts come from kt_variants.py; the
base R0 is Filtered + practice (kt_filtered.py) exactly.

Jobs (slides 66-70; the reference is what the job is compared with):
    R0  base                    R1  base, run seed 2 (noise)           R2  paper prompts (reference for R7)
    R3  random history          R4  all history                        R5  skill names "Undefined"
    R6  skill IDs ("Skill 17")  R7  paper prompts + real skill names   R8  practices of another problem (control)
    R9  top practice only       R10 practice names, no reasons         R11 no practices
    R12 no practices, history by skill only                            R13 diagnoses cut to their kind
    R14 + difficulty            R15 + student profile                  R16 + IRT chance right
    R17 + lookup (lists from the non-paper students)                   R18 two-stage: R0's KT, then R17's prompt
                                                                           + "answered incorrectly" for the answer
    R19 IRT alone (no LLM, CPU)
    No problem text (KT only; R20-R23: practice names without reasons, diagnoses cut to their kind):
    R20 skills only             R21 practices only                     R22 skills + practices
    R23 neither (the floor: answer history only)
    R24 practice ordering + reasons                                    R25 ordering + reasons + full diagnoses
    Stage 2/3: any spec (kt_variants.py) as a named job: run --name R26 --spec "difficulty=1,irt=1" --refs R0

Students: dev = the current 100 (Results/kt_practice_main/user_ids.txt, pick-users seed 2026); test = students
101-490 of the same nested order (pick-test). Folders: Results/kt_experiments/<split>/.

Subcommands (from Code/):
    list                         the jobs
    stage                        stage the split's data (the dev student list is copied from kt_practice_main)
    pick-test                    write the test split's student list (students 101-490)
    show-prompt --job R5         print one prompt (--which first|longest)
    check-base                   R0's prompts must equal Filtered + practice's (kt_filtered, practice_only)
    check-length --job R4        longest prompt in tokens vs --max-model-len
    run --job R5                 run one job (GPU); or --name X --spec S [--run-seed N] [--refs R0] [--judged KT|CSM]
    queue --stage 0|1|all        the stage's jobs in order, one vLLM process each (finished ones resume / skip)
    run-all --model qwen4_35b    the same jobs on another LLM (run_kt_qwen4_a100.sh), in Results/kt_experiments/<split>_<model>/
    run-all [--jobs R0,R5]       every job through ONE vLLM server (run_kt_experiments_a100.sh starts it): the model is
                                 loaded once and all jobs share one queue, so the GPU stays full; results resume
    evaluate                     tables: strict KT, balanced accuracy, "says correct", CSM, parse rate, and each job
                                 against its references with 95% student-bootstrap intervals and McNemar p
                                 (--old baseline,filtered_practice adds the old runs of Results/kt_practice_main)
    best                         the finished job with the highest strict KT accuracy
    slim --job R0                a copy without prompts and responses (<name>..._slim.jsonl.gz) to commit

Usage on the A100 (see run_kt_experiments_a100.sh):
    VLLM_USE_FLASHINFER_SAMPLER=0 python3 kt_experiments.py run --job R0 --students 2      # smoke test
    PYTHONUNBUFFERED=1 VLLM_USE_FLASHINFER_SAMPLER=0 nohup bash run_kt_experiments_a100.sh > kt_experiments.log 2>&1 &
"""

import argparse
import gzip
import hashlib
import json
import os
import random
import shutil
import sys
import types

CODE_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, CODE_DIR)

import kt_practice_benchmark as KP  # noqa: E402
import kt_variants as KV  # noqa: E402

B = KP.B
THIS_FILE = os.path.abspath(__file__)
EXP_DIR = os.path.join(KP.REPO_DIR, "Results", "kt_experiments")
OLD_DIR = os.path.join(KP.REPO_DIR, "Results", "kt_practice_main")
PICK_SEED = 2026
TEST_END = 490
RETRIES = 3

# name: spec, run seed, references (first = main), judged on, kind, stage, what
JOBS = {
    "R0": ("base", 1, [], "KT", "llm", 0, "Base: Filtered + practice"),
    "R1": ("base", 2, ["R0"], "KT", "llm", 0, "Base, run seed 2 (run-to-run noise)"),
    "R2": ("paper=1", 1, [], "KT", "llm", 0, "Paper baseline prompts, guided JSON"),
    "R3": ("history=random", 1, ["R0"], "KT", "llm", 1, "Random earlier answers, as many as R0 shows"),
    "R4": ("history=all", 1, ["R0"], "KT", "llm", 1, "All earlier answers"),
    "R5": ("names=undefined", 1, ["R0"], "KT", "llm", 1, "Skill names: Undefined"),
    "R6": ("names=ids", 1, ["R0", "R5"], "KT", "llm", 1, "Skill names: fixed IDs"),
    "R7": ("paper=1,names=real", 1, ["R2"], "KT", "llm", 1, "Paper prompts + real skill names"),
    "R8": ("practices=shuffled", 1, ["R0"], "KT", "llm", 1, "Practices of another problem (control)"),
    "R9": ("practices=top", 1, ["R0", "R11"], "KT", "llm", 1, "Top practice only"),
    "R10": ("practices=names", 1, ["R0", "R9"], "KT", "llm", 1, "Practice names, no reasons"),
    "R11": ("practices=none", 1, ["R0", "R8"], "KT", "llm", 1, "No practices"),
    "R12": ("practices=none,history=skill", 1, ["R11", "R0"], "KT", "llm", 1, "No practices, history by skill only"),
    "R13": ("diagnoses=kind", 1, ["R0"], "KT", "llm", 1, "Diagnoses cut to their kind"),
    "R14": ("difficulty=1", 1, ["R0"], "KT", "llm", 1, "+ difficulty"),
    "R15": ("profile=1", 1, ["R0"], "KT", "llm", 1, "+ student profile"),
    "R16": ("irt=1", 1, ["R0"], "KT", "llm", 1, "+ IRT chance right"),
    "R17": ("lookup=1", 1, ["R0"], "CSM", "llm", 1, "+ lookup (non-paper lists)"),
    "R18": ("lookup=1,stage2=1", 1, ["R17", "R0"], "CSM", "two_stage", 1, "Two-stage: R0's KT, then R17 + incorrect"),
    "R19": ("irt_alone=1", 1, ["R0"], "KT", "irt_alone", 1, "IRT alone (no LLM)"),
    # no problem text (KT only): each problem is its type, hint flags, skill and/or practice names, and answer kind
    "R20": ("problem=none,practices=none,diagnoses=kind", 1, ["R23", "R11"], "KT", "llm", 1,
            "No problem text: skills only"),
    "R21": ("problem=none,names=undefined,practices=names,diagnoses=kind", 1, ["R23", "R10"], "KT", "llm", 1,
            "No problem text: practices only"),
    "R22": ("problem=none,practices=names,diagnoses=kind", 1, ["R20", "R21", "R10"], "KT", "llm", 1,
            "No problem text: skills + practices"),
    "R23": ("problem=none,names=undefined,practices=none,diagnoses=kind", 1, ["R0"], "KT", "llm", 1,
            "No problem text, no skills, no practices (floor)"),
    "R24": ("problem=none,names=undefined,practices=why,diagnoses=kind", 1, ["R21"], "KT", "llm", 1,
            "No problem text: practice ordering + reasons"),
    "R25": ("problem=none,names=undefined,practices=why,diagnoses=full", 1, ["R24", "R5"], "KT", "llm", 1,
            "No problem text: ordering + reasons + diagnoses"),
}
TWO_STAGE_BASE = "R0"

# --model (run-all, evaluate, slim): the LLM. The first is the one every job was designed for; any other writes to its
# own folder, Results/kt_experiments/<split>_<model>/, with the same students, predictions and prompt text, sent as
# one chat message (a chat model needs its chat template). With thinking on, the model thinks freely first and only
# the final answer is forced into JSON, so the JSON has no "reasoning" field. Sampling: the model card's settings.
DEFAULT_MODEL = "qwen3next80b_awq"
_THINK = {"temperature": 1.0, "top_p": 0.95, "top_k": 20, "min_p": 0.0, "max_tokens": 32768, "repetition_penalty": 1.0}
MODELS = {
    DEFAULT_MODEL: None,
    "qwen4_35b": {"gen": _THINK, "thinking": True, "template": {"reasoning_effort": "high"}},
    "qwen4_35b_low": {"gen": _THINK, "thinking": True, "template": {"reasoning_effort": "low"}},
    "qwen4_35b_nothink": {"gen": {**_THINK, "temperature": 0.7, "top_p": 0.8, "presence_penalty": 1.5},
                          "thinking": False, "template": {"enable_thinking": False}},
}


def native(o):
    """json.dumps default: numpy scalars as Python values."""
    return o.item() if hasattr(o, "item") else str(o)


SCHEMA = {"type": "object",
          "properties": {"reasoning": {"type": "string"},
                         "skill_level": {"type": "integer", "enum": [0, 1]},
                         "question_level": {"type": "integer", "enum": [0, 1]},
                         "student_answer": {"type": "string"}},
          "required": ["reasoning", "skill_level", "question_level", "student_answer"],
          "additionalProperties": False}
SCHEMA_STAGE2 = {"type": "object",
                 "properties": {"reasoning": {"type": "string"}, "student_answer": {"type": "string"}},
                 "required": ["reasoning", "student_answer"], "additionalProperties": False}


def without_reasoning(schema):
    """For a thinking model: its thinking comes before the JSON, so the JSON needs no reasoning field."""
    return {**schema, "properties": {k: v for k, v in schema["properties"].items() if k != "reasoning"},
            "required": [k for k in schema["required"] if k != "reasoning"]}


# ---------------------------------------------------------------------------------------------- jobs and folders

def job_of(args):
    """(name, spec, run seed, refs, judged, kind, what) of --job, or of --name/--spec."""
    if getattr(args, "job", None):
        if args.job not in JOBS:
            raise SystemExit(f"unknown job {args.job} (known: {', '.join(JOBS)})")
        spec, seed, refs, judged, kind, _stage, what = JOBS[args.job]
        if args.run_seed is not None:
            seed = args.run_seed
        return args.job, spec, seed, refs, judged, kind, what
    if not (args.name and args.spec):
        raise SystemExit("give --job, or --name and --spec")
    if args.name in JOBS:
        raise SystemExit(f"{args.name} is a fixed job: use --job {args.name}")
    refs = [r.strip() for r in (args.refs or "R0").split(",") if r.strip()]
    v = KV.parse_spec(args.spec)
    kind = "irt_alone" if v.irt_alone else "llm"
    return args.name, args.spec, args.run_seed or 1, refs, args.judged, kind, f"custom: {v.spec()}"


def result_path(args, name):
    return os.path.join(args.out_dir, f"{name}_{args.model}_bin{B.BIN_SIZE}_hist{B.MIN_HISTORY}.jsonl")


def write_sidecar(args, name, spec, seed, refs, judged, kind, what):
    with open(os.path.join(args.out_dir, f"{name}.job.json"), "w", encoding="utf-8") as f:
        json.dump({"name": name, "spec": spec, "variant": KV.parse_spec(spec).spec(), "run_seed": seed, "refs": refs,
                   "judged": judged, "kind": kind, "what": what, "model": args.model}, f, indent=1)


def ensure_users(args):
    """The split's student list: dev copies Results/kt_practice_main/user_ids.txt; test needs pick-test."""
    path = KP.user_file(args)
    if not os.path.exists(path):
        if args.split != "dev":
            raise SystemExit(f"{path} is missing: run `python3 kt_experiments.py pick-test` first")
        os.makedirs(args.base_dir, exist_ok=True)
        shutil.copy(os.path.join(OLD_DIR, "user_ids.txt"), path)
        print(f"Dev students: copied {os.path.join(OLD_DIR, 'user_ids.txt')} -> {path}")
    args.n = len(B.read_user_ids(path))


def cmd_stage(args):
    ensure_users(args)
    KP.cmd_stage(args)


def cmd_pick_test(args):
    """Students 101-490 of the nested order kt_practice_benchmark.pick-users draws from (seed 2026)."""
    dev_args = parse_args(["stage", "--split", "dev"])
    ensure_users(dev_args)
    dev = B.read_user_ids(KP.user_file(dev_args))
    paper_ids = os.path.join(B.PAPER_REF_DIR, "paper_user_ids.txt")
    users = B.read_user_ids(paper_ids)
    print(f"Checking which of the paper's {len(users)} students still match their published prompts ...")
    order = sorted(set(users) - KP.diverged_users(users))
    random.Random(PICK_SEED).shuffle(order)
    if set(order[:len(dev)]) != set(dev):
        raise SystemExit("the dev students are not the first of the nested order: check Results/kt_practice_main")
    test = order[len(dev):TEST_END]
    os.makedirs(args.base_dir, exist_ok=True)
    with open(KP.user_file(args), "w", encoding="utf-8") as f:
        f.write("\n".join(sorted(test)) + "\n")
    print(f"{len(test)} test students (order {len(dev) + 1}-{len(dev) + len(test)}): {KP.user_file(args)}")


def cmd_list(args):
    for name, (spec, seed, refs, judged, kind, stage, what) in JOBS.items():
        print(f"{name:4} stage {stage}  {what:48} spec={spec:30} seed={seed} vs {','.join(refs) or '-':8} on {judged} ({kind})")


# ---------------------------------------------------------------------------------------------- prompts

def iter_meta(kt, data_dir, user_ids, system_prompt):
    """The predictions' metadata (with 'prompt'), built with run_inference's data prep (as B.iter_prompts)."""
    import pandas as pd
    student_df = pd.read_csv(os.path.join(data_dir, kt.STUDENT_FILE))
    problems_df = pd.read_csv(os.path.join(data_dir, kt.PROBLEMS_FILE))
    problems_df["cleaned body"] = problems_df["Problem Body"].apply(kt.clean_problem_body)
    problems_df["answer_options"] = problems_df["Multiple Choice Options"].apply(kt.label_answer_options)
    problems_df["correct_answers"] = problems_df.apply(
        lambda row: kt.get_correct_option_letters(row["answer_options"], row["Multiple Choice Answers"])
        if row["Problem Type"] in B.MC_TYPES else row["Fill-in Answers"], axis=1)
    problems_df = pd.merge(problems_df, pd.read_csv(os.path.join(data_dir, kt.SKILL_FILE)), on="problem_id", how="left")
    problems_df["answer_options_formatted"] = problems_df["answer_options"].apply(
        lambda x: kt.format_answer_options_for_prompt(x) if pd.notna(x) else None)
    student_df = student_df.sort_values("id").reset_index(drop=True)
    merged = student_df.merge(problems_df, on="problem_id", how="inner")
    merged["answer_text"] = merged.apply(
        lambda row: kt.match_student_answer_to_letters(row["answer_text"], row["answer_options"])
        if row["Problem Type"] in B.MC_TYPES and pd.notna(row["answer_options"]) else row["answer_text"], axis=1)
    if user_ids is not None:
        merged = merged[merged["user_id"].isin(user_ids)]
    process = kt.make_process_single_user(system_prompt)
    for user_id, user_df in merged.groupby("user_id"):
        _prompts, metadata = process((user_id, user_df.to_dict("records"), B.MIN_HISTORY, B.BIN_SIZE))
        yield from metadata


def fresh_kt():
    sys.modules.pop("kt_inference_base", None)
    return B.import_kt_base()


def job_metas(args, spec, users="selected"):
    kt = fresh_kt()
    KV.install_variant(kt, KP.kt_data(args), KV.parse_spec(spec))
    return iter_meta(kt, KP.kt_data(args), KP.selected(args) if users == "selected" else users, kt.BASE_SYSTEM_PROMPT)


def cmd_show_prompt(args):
    cmd_stage(args)
    name, spec, *_ = job_of(args)
    best = None
    for m in job_metas(args, spec):
        if best is None or (args.which == "longest" and len(m["prompt"]) > len(best["prompt"])):
            best = m
        if args.which == "first":
            break
    print(f"===== {name} ({spec}) {best['prediction_id']} ({len(best['prompt']):,} characters) =====\n{best['prompt']}")


def cmd_check_base(args):
    """R0's prompts against Filtered + practice's (kt_filtered.install_filtered, practice_only), prediction by prediction."""
    import kt_filtered as KF
    cmd_stage(args)
    kt1 = fresh_kt()
    KF.install_filtered(kt1, KP.kt_data(args), practice_only=True)
    old = {m["prediction_id"]: m["prompt"] for m in iter_meta(kt1, KP.kt_data(args), KP.selected(args), kt1.BASE_SYSTEM_PROMPT)}
    new = {m["prediction_id"]: m["prompt"] for m in job_metas(args, "base")}
    diff = [k for k in old if old[k] != new.get(k)]
    if set(old) != set(new) or diff:
        k = diff[0] if diff else None
        if k:
            a, b = old[k], new.get(k) or ""
            i = next((j for j in range(min(len(a), len(b))) if a[j] != b[j]), min(len(a), len(b)))
            print(f"first difference in {k} at character {i}:\n--- filtered_practice ---\n{a[max(0, i - 300):i + 300]}\n"
                  f"--- R0 ---\n{b[max(0, i - 300):i + 300]}")
        raise SystemExit(f"check-base FAILED: {len(diff)} of {len(old)} prompts differ; {len(set(old) ^ set(new))} ids differ")
    print(f"check-base OK: all {len(old):,} R0 prompts equal Filtered + practice's")


def cmd_check_length(args, name=None, spec=None):
    if name is None:
        cmd_stage(args)
        name, spec, *_ = job_of(args)
    if KV.parse_spec(spec).irt_alone:
        return
    longest, n = {}, 0
    for m in job_metas(args, spec):
        n += 1
        if len(m["prompt"]) > len(longest.get(m["user_id"], "")):
            longest[m["user_id"]] = m["prompt"]
    count = KP.count_tokens_fn(KP.model_id())
    lengths = sorted(count(p) for p in longest.values())
    need = lengths[-1] + KP.OUTPUT_HEADROOM_TOKENS
    print(f"{name}: {n:,} prompts; longest {lengths[-1]:,} tokens (median of the students' longest "
          f"{lengths[len(lengths) // 2]:,}); needs --max-model-len >= {need:,}")
    if args.max_model_len and need > args.max_model_len:
        raise SystemExit(f"{name} needs --max-model-len >= {need:,} (now {args.max_model_len:,})")


# ---------------------------------------------------------------------------------------------- guided generation

GEN = {}            # the paper's sampling settings (qwen3next80b_awq_instruct_vllm.MODEL_CONFIG)
RUN_SEED = 1
ORIGINAL_EXTRACT = None


def seed_for(prompt, attempt, run_seed=None):
    seed = RUN_SEED if run_seed is None else run_seed
    return int(hashlib.sha1(f"{seed}|{attempt}|{prompt}".encode("utf-8")).hexdigest()[:8], 16)


def structured(schema):
    import vllm.sampling_params as SPM
    if hasattr(SPM, "StructuredOutputsParams"):
        return {"structured_outputs": SPM.StructuredOutputsParams(json=schema)}
    return {"guided_decoding": SPM.GuidedDecodingParams(json=schema)}


def parse_prediction(text):
    """The whole output as JSON (guided decoding); else the paper's last-JSON-object rule."""
    try:
        d = json.loads(text)
    except (TypeError, ValueError):
        d = ORIGINAL_EXTRACT(text) if ORIGINAL_EXTRACT else None
    return d if isinstance(d, dict) else None


def valid_prediction(text):
    d = parse_prediction(text)
    return bool(d) and d.get("question_level") in (0, 1) and d.get("student_answer") is not None


def valid_answer(text):
    d = parse_prediction(text)
    return bool(d) and d.get("student_answer") is not None


def generate_guided(llm, prompts, schema, valid):
    """One output per prompt: guided JSON, a seed per prompt; outputs that do not parse are retried with new seeds."""
    from vllm import SamplingParams
    texts = [None] * len(prompts)
    pending = list(range(len(prompts)))
    for attempt in range(RETRIES + 1):
        if not pending:
            break
        if attempt:
            print(f"  retry {attempt}: {len(pending)} outputs did not parse")
        params = [SamplingParams(**GEN, seed=seed_for(prompts[i], attempt), **structured(schema)) for i in pending]
        outs = llm.generate([prompts[i] for i in pending], params)
        for i, o in zip(pending, outs):
            texts[i] = o.outputs[0].text.strip()
        pending = [i for i in pending if not valid(texts[i])]
    if pending:
        print(f"  {len(pending)} outputs still do not parse after {RETRIES} retries")
    return texts


class GuidedLLM:
    """vllm.LLM for kt_inference_base.run_inference: generate() ignores the shared SamplingParams and uses
    generate_guided (the paper's settings + a seed per prompt + guided JSON + retries)."""

    def __init__(self, **kwargs):
        import vllm
        self.llm = vllm.LLM(**kwargs)

    def generate(self, prompts, _sampling_params=None):
        texts = generate_guided(self.llm, prompts, SCHEMA, valid_prediction)
        return [types.SimpleNamespace(outputs=[types.SimpleNamespace(text=t)]) for t in texts]


def job_worker():
    """Started by `run`: the paper's run_inference with the job's prompts, guided JSON and seeds."""
    global RUN_SEED, ORIGINAL_EXTRACT
    argv = sys.argv[2:]
    data_dir = argv[argv.index("--data-dir") + 1]
    sys.argv = [KP.MODEL_SCRIPT] + argv
    RUN_SEED = int(os.environ.get("KT_RUN_SEED", "1"))
    kt = B.import_kt_base()
    KV.install_variant(kt, data_dir, KV.parse_spec(os.environ["KT_VARIANT"]))
    import qwen3next80b_awq_instruct_vllm as M
    GEN.update(M.MODEL_CONFIG["gen_configs"])
    ORIGINAL_EXTRACT = kt.extract_json_prediction
    kt.LLM = GuidedLLM
    kt.extract_json_prediction = parse_prediction
    print(f"Job variant: {KV.parse_spec(os.environ['KT_VARIANT']).spec()}; run seed {RUN_SEED}; guided JSON")
    kt.run_inference(M.MODEL_CONFIG)


def two_stage_worker():
    """R18: where the base said 'incorrect', a second prompt (R17's + "answered incorrectly") asks only for the answer;
    where it said 'correct', the answer is the key; unparsed stays unparsed."""
    global RUN_SEED
    ap = argparse.ArgumentParser()
    for flag in ("--data-dir", "--output", "--ref", "--spec", "--cache-dir"):
        ap.add_argument(flag)
    ap.add_argument("--run-seed", type=int, default=1)
    ap.add_argument("--num-gpus", type=int, default=1)
    ap.add_argument("--gpu-memory-utilization", type=float, default=0.9)
    ap.add_argument("--max-model-len", type=int)
    ap.add_argument("--max-num-seqs", type=int)
    ap.add_argument("--batch-size", type=int, default=1000)
    a = ap.parse_args(sys.argv[2:])
    RUN_SEED = a.run_seed
    ref = {r["prediction_id"]: r for r in map(json.loads, B.iter_lines(a.ref))}
    done = set()
    if os.path.exists(a.output):
        done = {json.loads(line)["prediction_id"] for line in B.iter_lines(a.output)}
    print(f"Total predictions to make: {len(ref)}; already done: {len(done)}")
    need = two_stage_first(ref, done, a.output)
    kt = B.import_kt_base()
    KV.install_variant(kt, a.data_dir, KV.parse_spec(a.spec))
    metas = [m for m in iter_meta(kt, a.data_dir, None, kt.BASE_SYSTEM_PROMPT) if m["prediction_id"] in need]
    print(f"Remaining to process: {len(metas)}")
    if not metas:
        print("All batches processed successfully!")
        return
    import qwen3next80b_awq_instruct_vllm as M
    import vllm
    GEN.update(M.MODEL_CONFIG["gen_configs"])
    print("Initializing vLLM engine...")
    kw = {"model": M.MODEL_CONFIG["model_id"], "tensor_parallel_size": a.num_gpus, "trust_remote_code": True,
          "gpu_memory_utilization": a.gpu_memory_utilization, "enable_prefix_caching": True}
    for k, val in (("max_model_len", a.max_model_len), ("max_num_seqs", a.max_num_seqs), ("download_dir", a.cache_dir)):
        if val:
            kw[k] = val
    llm = vllm.LLM(**kw)
    nb = (len(metas) + a.batch_size - 1) // a.batch_size
    for bi in range(nb):
        batch = metas[bi * a.batch_size:(bi + 1) * a.batch_size]
        print(f"Processing batch {bi + 1}/{nb} ({len(batch)} prompts)")
        texts = generate_guided(llm, [m["prompt"] for m in batch], SCHEMA_STAGE2, valid_answer)
        with open(a.output, "a", encoding="utf-8") as f:
            for m, t in zip(batch, texts):
                f.write(json.dumps(two_stage_record(ref[m["prediction_id"]], m, t), default=native) + "\n")
    print("All batches processed successfully!")


def said_of(r):
    try:
        return int(float(r.get("predicted_question_level")))
    except (TypeError, ValueError):
        return None


def two_stage_first(ref, done, output):
    """R18's records that need no second prompt (the base said 'correct': the answer is the key; or it did not
    parse); returns the prediction ids that need the second prompt (the base said 'incorrect')."""
    with open(output, "a", encoding="utf-8") as f:
        for pid, r in ref.items():
            if pid in done or said_of(r) == 0:
                continue
            out = {**r, "stage": 1}
            if said_of(r) == 1:
                out["predicted_student_answer"] = B.correct_answer_from_prompt(r.get("prompt") or "") or r.get("correct_answer")
            f.write(json.dumps(out, default=native) + "\n")
    return {pid for pid, r in ref.items() if pid not in done and said_of(r) == 0}


def two_stage_record(r, m, text):
    d = parse_prediction(text) if valid_answer(text) else None
    return {**r, "stage": 2, "prompt": m["prompt"], "stage1_response": r.get("full_response"), "full_response": text,
            "predicted_question_level": 0, "predicted_student_answer": d.get("student_answer") if d else None}


# ---------------------------------------------------------------------------------------------- running

def b_cmd_args(args):
    return B.vllm_args(KP.b_args(args, "infer-kt"))


def run_job(args, name, spec, seed, refs, judged, kind, what):
    if args.model != DEFAULT_MODEL:
        raise SystemExit(f"--model {args.model} works with run-all only (run_kt_qwen4_a100.sh)")
    cmd_stage(args)
    write_sidecar(args, name, spec, seed, refs, judged, kind, what)
    out = result_path(args, name)
    timings = os.path.join(args.out_dir, "timings.json")
    if kind == "irt_alone":
        return run_irt_alone(args, spec, out)
    if not os.path.exists(out):
        cmd_check_length(args, name, spec)
    if kind == "two_stage":
        ref = KP.result_file(result_path(args, TWO_STAGE_BASE))
        if not ref or ref.endswith(".gz"):
            raise SystemExit(f"{name} needs the full results of {TWO_STAGE_BASE} first: {result_path(args, TWO_STAGE_BASE)}")
        cmd = [sys.executable, THIS_FILE, "_two-stage-worker", "--data-dir", KP.kt_data(args), "--output", out,
               "--ref", ref, "--spec", spec, "--run-seed", str(seed)] + b_cmd_args(args)
        return B.run_timed(name, cmd, CODE_DIR, timings)
    cmd = [sys.executable, THIS_FILE, "_job-worker", "--data-dir", KP.kt_data(args), "--num-students", "0",
           "--bin-size", str(B.BIN_SIZE), "--min-history", str(B.MIN_HISTORY), "--output", out] + b_cmd_args(args)
    env = dict(os.environ, KT_VARIANT=spec, KT_RUN_SEED=str(seed))
    return B.run_timed(name, cmd, CODE_DIR, timings, env=env)


def run_irt_alone(args, spec, out):
    """R19 on the CPU: correct if the IRT chance right (ability from the earlier answers) is at least 0.5; the answer is
    the key when correct, none otherwise. A problem without IRT parameters is predicted correct (the majority)."""
    done = {json.loads(line)["prediction_id"] for line in B.iter_lines(out)} if os.path.exists(out) else set()
    n = 0
    with open(out, "a", encoding="utf-8") as f:
        for m in job_metas(args, spec):
            if m["prediction_id"] in done:
                continue
            d = json.loads(m["prompt"].rsplit("\n\n", 1)[-1])
            p = d["p"]
            ql = 1 if p is None or p >= 0.5 else 0
            f.write(json.dumps({**m, "prompt": None, "irt_chance": p, "predicted_skill_level": ql,
                                "predicted_question_level": ql, "predicted_student_answer": d["key"] if ql else None,
                                "full_response": None}, default=native) + "\n")
            n += 1
    print(f"IRT alone: {n:,} predictions written to {out}")


def cmd_run(args):
    run_job(args, *job_of(args))


def cmd_queue(args):
    stages = {"0": [0], "1": [1], "all": [0, 1]}[args.stage]
    failed = []
    for name, (spec, seed, refs, judged, kind, stage, what) in JOBS.items():
        if stage not in stages:
            continue
        print(f"\n######## {name}: {what} ({spec}) ########", flush=True)
        try:
            run_job(args, name, spec, seed, refs, judged, kind, what)
        except (SystemExit, Exception) as e:   # one failed job does not stop the queue
            print(f"!!!!!!!! {name} FAILED: {type(e).__name__}: {e}", flush=True)
            failed.append(name)
    print(f"\nQueue done; failed: {', '.join(failed) or 'none'}")


# ---------------------------------------------------------------------------------------------- run-all (one server)

def prediction_record(m, text):
    """As kt_inference_base.process_batch: the metadata, the parsed prediction and the response."""
    d = parse_prediction(text) if valid_prediction(text) else None
    return {**m, "predicted_skill_level": d.get("skill_level") if d else None,
            "predicted_question_level": d.get("question_level") if d else None,
            "predicted_student_answer": d.get("student_answer") if d else None, "full_response": text}


def done_ids(path):
    return {json.loads(line)["prediction_id"] for line in B.iter_lines(path)} if os.path.exists(path) else set()


def cmd_run_all(args):
    """Every job through ONE vLLM server (run_kt_experiments_a100.sh starts it): the model is loaded once and every
    job's prompts share one queue, so the server is always full: as soon as one request finishes, the next starts
    (up to --concurrency in flight). Jobs are queued in order, so they also finish roughly in order; R18 waits for R0.
    Each result is written the moment it arrives, to the job's own file, so stopping and starting again resumes."""
    import asyncio
    import time
    global ORIGINAL_EXTRACT
    cmd_stage(args)
    ORIGINAL_EXTRACT = fresh_kt().extract_json_prediction
    import qwen3next80b_awq_instruct_vllm as M
    cfg = MODELS[args.model]          # None: the 80B, raw prompts as in every earlier run
    gen = dict(cfg["gen"] if cfg else M.MODEL_CONFIG["gen_configs"])
    names = [j.strip() for j in args.jobs.split(",")] if args.jobs else list(JOBS)
    unknown = [n for n in names if n not in JOBS]
    if unknown:
        raise SystemExit(f"unknown jobs: {', '.join(unknown)}")

    async def main():
        from openai import AsyncOpenAI, BadRequestError
        client = AsyncOpenAI(base_url=args.server, api_key="EMPTY", timeout=6 * 3600, max_retries=0)
        model = (await client.models.list()).data[0].id
        print(f"Server {args.server}: {model}; up to {args.concurrency} requests in flight")
        sem = asyncio.Semaphore(args.concurrency)
        guided = {"key": "structured_outputs"}
        stats = {"sent": 0, "failed": 0, "retried": 0}
        tasks = {}

        async def complete_chat(prompt, schema, seed):
            """A chat model: (the JSON answer, {"thinking", "completion_tokens"})."""
            r = await client.chat.completions.create(
                model=model, messages=[{"role": "user", "content": prompt}], temperature=gen["temperature"],
                top_p=gen["top_p"], max_tokens=gen["max_tokens"], seed=seed,
                presence_penalty=gen.get("presence_penalty", 0.0),
                extra_body={"top_k": gen["top_k"], "min_p": gen["min_p"], "repetition_penalty": gen["repetition_penalty"],
                            "chat_template_kwargs": cfg["template"],
                            "structured_outputs": {"json": without_reasoning(schema) if cfg["thinking"] else schema}})
            msg = r.choices[0].message
            thinking = getattr(msg, "reasoning", None) or getattr(msg, "reasoning_content", None)
            return (msg.content or "").strip(), {"thinking": thinking, "finish_reason": r.choices[0].finish_reason,
                                                 "completion_tokens": r.usage.completion_tokens if r.usage else None}

        async def complete(prompt, schema, seed):
            """(the response, extra fields for the record), or (None, {}) when the server does not answer."""
            for tries in range(8):
                extra = {"top_k": gen["top_k"], "min_p": gen["min_p"], "repetition_penalty": gen["repetition_penalty"],
                         **({"structured_outputs": {"json": schema}} if guided["key"] == "structured_outputs"
                            else {"guided_json": schema})}
                try:
                    if cfg:
                        return await complete_chat(prompt, schema, seed)
                    r = await client.completions.create(model=model, prompt=prompt, temperature=gen["temperature"],
                                                        top_p=gen["top_p"], max_tokens=gen["max_tokens"], seed=seed,
                                                        extra_body=extra)
                    return r.choices[0].text.strip(), {}
                except BadRequestError as e:
                    if not cfg and guided["key"] == "structured_outputs" and "structured_outputs" in str(e):
                        guided["key"] = "guided_json"
                        print("server does not take structured_outputs: using guided_json")
                        continue
                    print(f"  request refused: {str(e)[:300]}")
                    return None, {}
                except Exception as e:   # connection trouble, timeouts: wait and try again
                    print(f"  request error ({type(e).__name__}: {str(e)[:120]}); retrying")
                    await asyncio.sleep(min(120, 5 * 2 ** tries))
            return None, {}

        async def one(name, seed, m, out, schema, valid, record):
            async with sem:
                text, extra = None, {}
                for attempt in range(RETRIES + 1):
                    stats["sent"] += 1
                    stats["retried"] += attempt > 0
                    text, extra = await complete(m["prompt"], schema, seed_for(m["prompt"], attempt, seed))
                    if text is None or valid(text):
                        break
            if text is None:          # refused or unreachable: not written, so the next start tries again
                stats["failed"] += 1
                return
            with open(out, "a", encoding="utf-8") as f:
                f.write(json.dumps({**record(m, text), **extra}, default=native) + "\n")

        async def report(name, start, n):
            await asyncio.gather(*tasks[name])
            out = result_path(args, name)
            recs = [json.loads(line) for line in B.iter_lines(out)] if os.path.exists(out) else []
            ok = sum(1 for r in recs if r.get("predicted_question_level") is not None)
            hours = (time.time() - start) / 3600
            print(f"[done] {name}: {n:,} sent this start, {len(recs):,} in the file, {ok / max(len(recs), 1):.1%} parsed, "
                  f"{hours:.1f} h since queued", flush=True)
            path = os.path.join(args.out_dir, "timings.json")
            timings = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else {}
            timings.setdefault(name, []).append({"mode": "run-all", "prompts": n, "hours_since_queued": round(hours, 2),
                                                 "finished": time.strftime("%Y-%m-%d %H:%M:%S")})
            with open(path, "w", encoding="utf-8") as f:
                json.dump(timings, f, indent=2)

        reporters = []
        for name in names:
            spec, seed, refs, judged, kind, _stage, what = JOBS[name]
            write_sidecar(args, name, spec, seed, refs, judged, kind, what)
            out = result_path(args, name)
            done = done_ids(out)
            print(f"\n######## {name}: {what} ({spec}); {len(done):,} already done ########", flush=True)
            if kind == "irt_alone":
                await asyncio.to_thread(run_irt_alone, args, spec, out)
                continue
            if kind == "two_stage":
                if TWO_STAGE_BASE in tasks:
                    await asyncio.gather(*tasks[TWO_STAGE_BASE])
                ref_path = result_path(args, TWO_STAGE_BASE)
                if not os.path.exists(ref_path):
                    print(f"!!!!!!!! {name} skipped: {TWO_STAGE_BASE} has no results yet")
                    continue
                ref = {r["prediction_id"]: r for r in map(json.loads, B.iter_lines(ref_path))}
                need = await asyncio.to_thread(two_stage_first, ref, done, out)
                metas = [m for m in await asyncio.to_thread(lambda: list(job_metas(args, spec))) if m["prediction_id"] in need]
                record = (lambda ref: lambda m, t: two_stage_record(ref[m["prediction_id"]], m, t))(ref)
                schema, valid = SCHEMA_STAGE2, valid_answer
            else:
                metas = [m for m in await asyncio.to_thread(lambda: list(job_metas(args, spec))) if m["prediction_id"] not in done]
                record, schema, valid = prediction_record, SCHEMA, valid_prediction
            print(f"{name}: {len(metas):,} prompts queued", flush=True)
            tasks[name] = [asyncio.create_task(one(name, seed, m, out, schema, valid, record)) for m in metas]
            reporters.append(asyncio.create_task(report(name, time.time(), len(metas))))
        await asyncio.gather(*reporters)
        print(f"\nAll jobs done: {stats['sent']:,} requests ({stats['retried']:,} retries), {stats['failed']:,} not "
              f"answered (start again to retry them)")

    asyncio.run(main())


def cmd_slim(args):
    name = args.job or args.name
    if not name:
        raise SystemExit("give --job or --name")
    src = result_path(args, name)
    dst = src[:-len(".jsonl")] + "_slim.jsonl.gz"
    with gzip.open(dst, "wt", encoding="utf-8") as f:
        for line in B.iter_lines(src):
            r = json.loads(line)
            for k in ("prompt", "full_response", "stage1_response", "thinking"):
                r.pop(k, None)
            f.write(json.dumps(r, default=native) + "\n")
    print(f"Wrote {dst}")


# ---------------------------------------------------------------------------------------------- evaluate

def said(x):
    try:
        return int(float(x["predicted_question_level"]))
    except (TypeError, ValueError):
        return None


def hit(x):
    q = said(x)
    return q is not None and q == int(float(x["actual_score"]))


def run_metrics(recs):
    n = len(recs)
    parsed = [x for x in recs if said(x) is not None]
    corr = [x for x in recs if x["prediction_type"] == "correct"]
    inc = [x for x in recs if x["prediction_type"] == "incorrect"]
    wrong = [x for x in recs if B.is_truly_incorrect(x)]
    mean = lambda xs, f: sum(map(f, xs)) / len(xs) if xs else None
    ca, ia = mean(corr, hit), mean(inc, hit)
    t3 = B.kt_table3(recs)
    return {"n": n, "parse": len(parsed) / n, "fkt": mean(parsed, hit), "strict": mean(recs, hit),
            "balanced": (ca + ia) / 2 if ca is not None and ia is not None else None, "says_correct": mean(recs, lambda x: said(x) == 1),
            "correct": ca, "incorrect": ia, "csm": mean(wrong, B.cognitive_hit),
            "mc1": t3.get(B.MC_SELECT_1, {}).get("cog_acc"), "mcall": t3.get(B.MC_SELECT_ALL, {}).get("cog_acc"),
            "fill": t3.get(B.FILL_IN, {}).get("cog_acc")}


def _level(x, key):
    try:
        return int(float(x.get(key)))
    except (TypeError, ValueError):
        return None


def kt_score(x, with_skill=False):
    """The score AUC ranks by. A job that has a chance (R19: irt_chance) uses it. Otherwise question_level (0/1), and
    with_skill adds skill_level / 2, so the ranking is: correct + mastered > correct > incorrect + mastered > incorrect.
    An unparsed prediction gets the middle (0.5; 0.75 with skill): it carries no information."""
    p = x.get("irt_chance")
    if p is not None:
        return float(p)
    q = _level(x, "predicted_question_level")
    if not with_skill:
        return 0.5 if q is None else q
    s = _level(x, "predicted_skill_level")
    return 0.75 if q is None else q + (0.25 if s is None else s / 2)


def auc(recs, score=kt_score):
    """ROC AUC (Mann-Whitney): the chance that a random right answer (pooled over all students) scores above a
    random wrong one, ties counted half. With 0/1 scores and nothing unparsed this equals balanced accuracy."""
    from collections import Counter
    pos, neg = Counter(), Counter()
    for x in recs:
        (pos if int(float(x["actual_score"])) == 1 else neg)[score(x)] += 1
    n_pos, n_neg = sum(pos.values()), sum(neg.values())
    if not n_pos or not n_neg:
        return None
    below = total = 0.0
    for v in sorted(set(pos) | set(neg)):
        total += pos[v] * (below + neg[v] / 2)
        below += neg[v]
    return total / (n_pos * n_neg)


def compare(ra, rb, iters=2000):
    """b - a on the predictions both have: strict KT, balanced accuracy and CSM on truly wrong answers, each with a
    95% interval from resampling students; McNemar p on strict KT (unparsed = wrong)."""
    import numpy as np
    a = {x["prediction_id"]: x for x in ra}
    b = {x["prediction_id"]: x for x in rb}
    ids = sorted(set(a) & set(b))
    users = sorted({i.rsplit("_", 2)[0] for i in ids})
    ui = {u: k for k, u in enumerate(users)}
    C = np.zeros((len(users), 2, 8))
    only_a = only_b = 0
    for i in ids:
        u = ui[i.rsplit("_", 2)[0]]
        ha, hb = hit(a[i]), hit(b[i])
        only_a += ha and not hb
        only_b += hb and not ha
        for r, x in enumerate((a[i], b[i])):
            h = hit(x)
            row = C[u, r]
            row[0] += 1
            row[1] += h
            if x["prediction_type"] == "correct":
                row[2] += 1
                row[3] += h
            else:
                row[4] += 1
                row[5] += h
            if B.is_truly_incorrect(x):
                row[6] += 1
                row[7] += B.cognitive_hit(x)

    def diffs(S):
        with np.errstate(divide="ignore", invalid="ignore"):
            strict = S[..., 1] / S[..., 0]
            bal = (S[..., 3] / S[..., 2] + S[..., 5] / S[..., 4]) / 2
            csm = S[..., 7] / S[..., 6]
        return [m[..., 1] - m[..., 0] for m in (strict, bal, csm)]

    point = diffs(C.sum(0))
    idx = np.random.default_rng(PICK_SEED).integers(0, len(users), (iters, len(users)))
    boot = diffs(C[idx].sum(1))
    ci = [(float(np.nanpercentile(d, 2.5)), float(np.nanpercentile(d, 97.5))) for d in boot]
    return {"n": len(ids), "students": len(users), "point": [float(p) for p in point], "ci": ci,
            "mcnemar": KP.mcnemar(only_a, only_b), "only_a": only_a, "only_b": only_b}


def pts(x):
    return "N/A" if x is None else f"{100 * x:+.1f}"


def pc(x):
    return "N/A" if x is None else f"{100 * x:.1f}%"


def auc3(x):
    return "N/A" if x is None else f"{x:.3f}"


NOT_BEST = {"R1": "R0 again", "R2": "the baseline", "R8": "a control",
            **{n: "no problem text (KT only)" for n in ("R20", "R21", "R22", "R23", "R24", "R25")}}


def cmd_best(args):
    """The job with the highest strict KT accuracy (its name is the only line on stdout, for run_kt_qwen4_a100.sh).
    Not candidates: NOT_BEST, R18 (its KT is R0's) and R19 (no LLM). Stops if a candidate is not finished."""
    runs = {}
    for name, (_spec, _seed, _refs, _judged, kind, _stage, _what) in JOBS.items():
        if kind == "llm" and name not in NOT_BEST:
            path = KP.result_file(result_path(args, name))
            runs[name] = KP.load_records(path) if path else []
    full = max(len(r) for r in runs.values())
    missing = [name for name, r in runs.items() if not full or len(r) < 0.99 * full]
    if missing:
        raise SystemExit(f"best: not finished yet: {', '.join(missing)} (name the job yourself instead, e.g. JOBS=R0,R2)")
    strict = {name: sum(map(hit, r)) / len(r) for name, r in runs.items()}
    ranked = sorted(strict, key=strict.get, reverse=True)
    for name in ranked:
        print(f"  {name:4} strict KT {pc(strict[name])}  {JOBS[name][6]}", file=sys.stderr)
    print(ranked[0])


def paper_tables(runs, meta):
    """The paper's Table 2 and Table 3 (B.kt_table2 / B.kt_table3, the paper's scoring), every run as a row below the
    paper's published Qwen3-Next-80B-Instruct (its 500 students; the user keeps only that model). Table 2 adds the parse rate and strict KT accuracy."""
    cols = (B.MC_SELECT_1, B.MC_SELECT_ALL, B.FILL_IN)
    t2rows = [[f"{n} (paper, its 500 students)", *(f"{v:.1f}%" for v in vals), "", "", "", ""] for n, vals in B.PAPER_TABLE2.items() if "Inst" in n]
    t3rows = [[f"{n} (paper, its 500 students)", *(f"{v:.1f}%" for v in vals)] for n, vals in B.PAPER_TABLE3.items() if "Qwen" in n and "Instruct" in n]
    first = None
    for name, recs in runs.items():
        t2, t3 = B.kt_table2(recs), B.kt_table3(recs)
        label = f"{name}: {meta[name]['what']}"
        t2rows.append([label, pc(t2["fkt_acc"]), pc(t2["correct"]["fkt_acc"]), pc(t2["correct"]["cog_acc"]),
                       pc(t2["incorrect"]["fkt_acc"]), pc(t2["incorrect"]["cog_acc"]), pc(t2["parse_rate"]),
                       pc(sum(map(hit, recs)) / len(recs)), auc3(auc(recs)),
                       auc3(auc(recs, lambda x: kt_score(x, with_skill=True)))])
        t3rows.append([label, *(pc(t3[c]["cog_acc"]) if c in t3 else "N/A" for c in cols)])
        first = first or t3
    if first:
        t3rows.append(["Random guess (these targets)", *(pc(first[c]["random_baseline"]) if c in first else "N/A" for c in cols)])
    n3 = ", ".join(f"{c} {first[c]['n']:,}" for c in cols if first and c in first)
    return ["\n## Table 2. Knowledge tracing accuracy, by whether the student was correct\n",
            "As the paper's Table 2: FKT Acc. leaves out unparsed predictions; the Correct and Incorrect columns count "
            "them as wrong; Cog. Acc. on Incorrect uses truly wrong answers only. Strict FKT Acc. counts unparsed as "
            "wrong. The first row is the paper's published Qwen3-Next-80B-Instruct on its 500 students; the jobs are on these students. "
            "AUC ranks by the predicted question level (0/1; unparsed = 0.5), so when everything parsed it equals the "
            "average of the Correct and Incorrect FKT columns (balanced accuracy); R19 ranks by its IRT chance, a real probability. AUC (+ skill) breaks the ties with "
            "the predicted skill level: correct + mastered > correct > incorrect + mastered > incorrect.\n",
            B.markdown_table(["Model", "FKT Acc.", "Correct: FKT Acc.", "Correct: Cog. Acc.", "Incorrect: FKT Acc.",
                              "Incorrect: Cog. Acc.", "Parsed", "Strict FKT Acc.", "AUC", "AUC (+ skill)"], t2rows),
            "\n## Table 3. Cognitive accuracy on incorrect answers, by problem type\n",
            f"As the paper's Table 3: exact match, on answers that differ from the key (wrong answers: {n3}).\n",
            B.markdown_table(["Model", "MC (select 1)", "MC (select all)", "Fill-in-blank"], t3rows)]


def cmd_evaluate(args):
    runs, meta = {}, {}
    names = list(JOBS) + sorted(f[:-len(".job.json")] for f in os.listdir(args.out_dir)
                                if f.endswith(".job.json") and f[:-len(".job.json")] not in JOBS) if os.path.isdir(args.out_dir) else []
    for name in names:
        path = KP.result_file(result_path(args, name))
        if not path:
            continue
        side = os.path.join(args.out_dir, f"{name}.job.json")
        if os.path.exists(side):
            with open(side, encoding="utf-8") as f:
                meta[name] = json.load(f)
        else:
            spec, seed, refs, judged, kind, _s, what = JOBS[name]
            meta[name] = {"refs": refs, "judged": judged, "what": what, "variant": spec}
        runs[name] = KP.load_records(path)
    if args.model != DEFAULT_MODEL:   # the same jobs on the 80B (in <split>/), compared pair by pair
        for name in list(runs):
            path = KP.result_file(os.path.join(args.base_dir, f"{name}_{DEFAULT_MODEL}_bin{B.BIN_SIZE}_hist{B.MIN_HISTORY}.jsonl"))
            if path:
                ids = {x["prediction_id"] for x in runs[name]}
                runs[f"80B {name}"] = [x for x in KP.load_records(path) if x["prediction_id"] in ids]
                meta[f"80B {name}"] = {"refs": [], "judged": "KT", "what": f"{meta[name]['what']} (Qwen3-Next-80B)", "variant": ""}
                meta[name]["refs"] = [f"80B {name}"] + list(meta[name].get("refs") or [])
        for name in list(runs):           # does the job still beat the baseline, on each model?
            base = "80B R2" if name.startswith("80B ") else "R2"
            if base in runs and name != base and base not in meta[name]["refs"]:
                meta[name]["refs"] = list(meta[name]["refs"]) + [base]
    for old in [o.strip() for o in (args.old or "").split(",") if o.strip()]:
        if old == "paper":   # the paper's own published predictions for these students
            path = KP.result_file(os.path.join(OLD_DIR, f"paper_qwen3next80b_instruct_bf16_n{len(KP.selected(args))}.jsonl"))
            what = "the paper's Qwen3-Next-80B-Instruct, BF16, published predictions"
        else:
            path = KP.result_file(os.path.join(OLD_DIR, f"{old}_qwen3next80b_awq_bin{B.BIN_SIZE}_hist{B.MIN_HISTORY}.jsonl"))
            what = f"earlier run ({old}, no guided JSON)"
        if path:
            runs[f"old:{old}"] = KP.load_records(path)
            meta[f"old:{old}"] = {"refs": [], "judged": "KT", "what": what, "variant": ""}
        else:
            print(f"old:{old}: not found in {OLD_DIR}")
    if not runs:
        raise SystemExit(f"no results in {args.out_dir}")
    full = max(len(r) for r in runs.values())
    for name in [n for n, r in runs.items() if len(r) < 0.99 * full]:   # a job still running
        print(f"{name}: {len(runs[name]):,} of {full:,} predictions so far" + ("" if args.partial else ": left out (--partial to include)"))
        if not args.partial:
            del runs[name]
    rows = []
    for name, recs in runs.items():
        m = run_metrics(recs)
        rows.append([name, meta[name]["what"], f"{m['n']:,}", pc(m["parse"]), pc(m["fkt"]), pc(m["strict"]), pc(m["balanced"]),
                     pc(m["says_correct"]), pc(m["correct"]), pc(m["incorrect"]), pc(m["csm"]), pc(m["mc1"]), pc(m["mcall"]), pc(m["fill"])])
    report = [f"# KT experiments, {args.split} split, {args.model} ({os.path.relpath(args.out_dir, KP.REPO_DIR)})\n",
              "Strict: an unparsed prediction counts as wrong. FKT: the paper's accuracy on parsed predictions only. "
              "Balanced: the mean of the KT accuracy on Correct and on Incorrect targets. CSM: exact answer on truly wrong "
              "answers (Incorrect), and by problem type (Table 3, exact match). Each run on its own predictions.\n",
              B.markdown_table(["Job", "What", "Predictions", "Parsed", "FKT acc.", "Strict KT", "Balanced", "Says correct",
                                "KT Correct", "KT Incorrect", "CSM Incorrect", "CSM MC (select 1)", "CSM MC (select all)",
                                "CSM Fill-in"], rows)]
    report += paper_tables(runs, meta)
    crow = []
    for name in runs:
        for ref in meta[name].get("refs") or []:
            if ref not in runs:
                continue
            c = compare(runs[ref], runs[name])
            (ds, db, dc), ((sl, sh), (bl, bh), (cl, ch)) = c["point"], c["ci"]
            judged = meta[name].get("judged", "KT")
            verdict = ("better" if (sl > 0 and bl > 0 if judged == "KT" else cl > 0) else
                       "worse" if (sh < 0 and bh < 0 if judged == "KT" else ch < 0) else "no clear difference")
            p = c["mcnemar"]
            crow.append([f"{name} vs {ref}", judged, f"{c['n']:,} ({c['students']})", f"{pts(ds)} [{pts(sl)}, {pts(sh)}]",
                         f"{pts(db)} [{pts(bl)}, {pts(bh)}]", f"{pts(dc)} [{pts(cl)}, {pts(ch)}]",
                         "N/A" if p is None else f"{p:.3g}", verdict])
    if crow:
        report += ["\n## Each job against its references (job minus reference, points, 95% student-bootstrap interval)\n",
                   "Verdict: \"better\" when the interval of the judged measure is above zero (KT: strict and balanced "
                   "both; CSM: CSM on Incorrect), \"worse\" when below. For a job that removes an ingredient (Base - X), "
                   "\"worse\" means the ingredient helps.\n",
                   B.markdown_table(["Job vs reference", "Judged on", "Predictions (students)", "Strict KT", "Balanced",
                                     "CSM Incorrect", "McNemar p (strict KT)", "Verdict"], crow)]
    text = "\n".join(report)
    print("\n" + text)
    out = os.path.join(args.out_dir, f"comparison_{args.split}.md")
    with open(out, "w", encoding="utf-8") as f:
        f.write(text + "\n")
    print(f"\nSaved {out}")


# ---------------------------------------------------------------------------------------------- main

COMMANDS = {"list": cmd_list, "stage": cmd_stage, "pick-test": cmd_pick_test, "show-prompt": cmd_show_prompt,
            "check-base": cmd_check_base, "check-length": cmd_check_length, "run": cmd_run, "queue": cmd_queue,
            "evaluate": cmd_evaluate, "best": cmd_best, "slim": cmd_slim, "run-all": cmd_run_all}


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=list(COMMANDS))
    ap.add_argument("--split", choices=["dev", "test"], default="dev")
    ap.add_argument("--job", help="a fixed job (R0 ... R19)")
    ap.add_argument("--name", help="a custom job's name (stage 2/3), with --spec")
    ap.add_argument("--spec", help="the custom job's variant (kt_variants.py), e.g. 'difficulty=1,irt=1'")
    ap.add_argument("--run-seed", type=int, default=None, help="sampling seed of the run (default: the job's, else 1)")
    ap.add_argument("--refs", default=None, help="custom job: references to compare with (default R0)")
    ap.add_argument("--judged", choices=["KT", "CSM"], default="KT")
    ap.add_argument("--stage", choices=["0", "1", "all"], default="all")
    ap.add_argument("--which", choices=["first", "longest"], default="first")
    ap.add_argument("--jobs", default=None, help="run-all: these jobs, comma-separated (default: R0 ... R19)")
    ap.add_argument("--model", choices=list(MODELS), default=DEFAULT_MODEL,
                    help="run-all / evaluate / slim: the LLM (default: the 80B of every job)")
    ap.add_argument("--server", default="http://localhost:8011/v1", help="run-all: the vLLM server")
    ap.add_argument("--concurrency", type=int, default=256, help="run-all: requests in flight")
    ap.add_argument("--old", default=None, help="evaluate: also these runs of Results/kt_practice_main (paper: the paper's "
                                                "published predictions)")
    ap.add_argument("--partial", action="store_true", help="evaluate: also jobs still running (on fewer predictions)")
    ap.add_argument("--students", type=int, default=0, help="test run on the first N students (folder <split>_testN)")
    ap.add_argument("--num-gpus", type=int, default=1)
    ap.add_argument("--gpu-memory-utilization", type=float, default=0.9)
    ap.add_argument("--max-model-len", type=int, default=None)
    ap.add_argument("--batch-size", type=int, default=None)
    ap.add_argument("--max-num-seqs", type=int, default=None)
    ap.add_argument("--cache-dir", default=None)
    args = ap.parse_args(argv)
    args.base_dir = os.path.join(EXP_DIR, args.split)
    args.out_dir = args.base_dir + ("" if args.model == DEFAULT_MODEL else f"_{args.model}") + (
        f"_test{args.students}" if args.students else "")
    args.seed, args.force, args.n = PICK_SEED, False, 0   # kt_practice_benchmark's pick-users / stage arguments
    return args


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "_job-worker":
        job_worker()
    elif len(sys.argv) > 1 and sys.argv[1] == "_two-stage-worker":
        two_stage_worker()
    else:
        sys.stdout.reconfigure(line_buffering=True)
        a = parse_args()
        COMMANDS[a.command](a)
