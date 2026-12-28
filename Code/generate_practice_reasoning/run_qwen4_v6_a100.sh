#!/usr/bin/env bash
# v6 labels (label_v6.py: the labeling app's setup in five prompts) with Qwen4-35B-A3B (official FP8, thinking on,
# effort high) on the A100, through one vLLM server (the ~/vllm-qwen4 environment of Code/run_kt_qwen4_a100.sh; run
# "bash ../run_kt_qwen4_a100.sh setup" once if it is not there). The problems are problems_rendered_context.jsonl (the
# 293 fixable incomplete problems have the earlier part of their set in front).
#
#   P   prompt 1 only (the problem-solving process) for the labeling app's 100 problems (--rows sample --until 1),
#       into runs/qwen4_35b_v6_psp and the Data/Problems.csv column qwen4_35b_v6_psp_psp (a prefix of its own, so the
#       prompts 2-5 still being rewritten don't clash with this run's manifest)
#   S   the labeling app's 100 problems (--rows sample)          } both into runs/qwen4_35b_v6 and the Data/Problems.csv
#   A   all 3,395 problems (--rows all); skips rows S finished   } columns qwen4_35b_v6_*, Data/wrong_answer_diagnosis_qwen4_35b_v6.csv
# Wrong answers: given by 2+ students on their first try without help (Results/practice_analysis/common_wrong_answers.csv).
# WRONG=app with step S: the app's own wrong-answer list of each card instead (3+ students, with or without help),
# under the prefix qwen4_35b_v6_applist. Each step runs once more with --retry-failed, and resumes after a stop.
#
#   nohup bash run_qwen4_v6_a100.sh P > qwen4_v6_psp.log 2>&1 & the 100 sample problems' PSP only (about 20-30 min with the server start)
#   SMOKE=1 bash run_qwen4_v6_a100.sh S                         6 problems and their wrong answers, into runs/smoke_qwen4_35b_v6/
#   nohup bash run_qwen4_v6_a100.sh S > qwen4_v6.log 2>&1 &     the 100 sample problems (about 1-1.5 h)
#   nohup bash run_qwen4_v6_a100.sh A > qwen4_v6.log 2>&1 &     all problems (about 30-35 h)
#   nohup bash run_qwen4_v6_a100.sh S A > qwen4_v6.log 2>&1 &   both, in one server session
# Progress: grep -E "^===" qwen4_v6.log ; grep PROGRESS logs/qwen4_v6_S.log | tail -n 1 ; ls runs/qwen4_35b_v6/rows | wc -l
# Settings: WORKERS (128), MAX_TOKENS (32768), PORT (8012), UTIL (0.92), MAXLEN (131072), EFFORT (high), FORCE (0).
set -u
cd "$(dirname "$0")"
STEPS="$*"
if [ -z "$STEPS" ]; then
  echo "usage: bash run_qwen4_v6_a100.sh P | S | A | S A"
  echo "       P: prompt 1 (the problem-solving process) only, for the labeling app's 100 problems"
  echo "       S: all five prompts for the labeling app's 100 problems; A: all five prompts for all 3,395 problems"
  echo "       SMOKE=1 bash run_qwen4_v6_a100.sh S      (a 6-problem test first)"
  echo "       WRONG=app bash run_qwen4_v6_a100.sh S    (the app's wrong-answer list, prefix qwen4_35b_v6_applist)"
  exit 2
fi
mkdir -p logs
export PYTHONUNBUFFERED=1 VLLM_USE_FLASHINFER_SAMPLER=0 VLLM_ENGINE_READY_TIMEOUT_S=3600
export PROBLEMS_JSONL=problems_rendered_context.jsonl
VENV="${VENV:-$HOME/vllm-qwen4}"
MODEL="${MODEL:-Qwen/Qwen4-35B-A3B-FP8}"
PORT=${PORT:-8012}
UTIL=${UTIL:-0.92}
MAXLEN=${MAXLEN:-131072}
WORKERS=${WORKERS:-128}
MAX_TOKENS=${MAX_TOKENS:-32768}
EFFORT=${EFFORT:-high}
SMOKE=${SMOKE:-0}
WRONG=${WRONG:-csv}
[ -x "$VENV/bin/vllm" ] || { echo "run first: bash ../run_kt_qwen4_a100.sh setup"; exit 1; }
[ -f "$PROBLEMS_JSONL" ] || { echo "$PROBLEMS_JSONL is missing (git pull, or node tools/build_context_problems.js)"; exit 1; }
[ -f ../../labeling_app/practices.txt ] || { echo "../../labeling_app/practices.txt is missing (git pull)"; exit 1; }
for step in $STEPS; do case "$step" in P|S|A) ;; *) echo "unknown step $step (use P, S and/or A)"; exit 2 ;; esac; done
if [ "$WRONG" = app ] && [ "$STEPS" != S ]; then echo "WRONG=app works only with step S alone"; exit 2; fi

# thinking on, the model card's sampling for thinking (as kt_experiments.py MODELS["qwen4_35b"])
COMMON=(--provider openai --base-url "http://localhost:$PORT/v1" --model "$MODEL"
        --workers "$WORKERS" --max-tokens "$MAX_TOKENS" --temperature 1.0
        --extra-body "{\"chat_template_kwargs\": {\"reasoning_effort\": \"$EFFORT\"}, \"top_k\": 20, \"top_p\": 0.95, \"min_p\": 0.0}")
[ "${FORCE:-0}" = 1 ] && COMMON+=(--force)
PREFIX=qwen4_35b_v6
if [ "$WRONG" = app ]; then PREFIX=qwen4_35b_v6_applist; COMMON+=(--wrong-answers app); fi
if [ "$SMOKE" = 1 ]; then
  # a multi-skill grade-4 problem, a grade-7 fill-in, an ordering item, MC (select 1), MC (select all), a fixable one
  SMOKE_ROWS="${SMOKE_ROWS:-1,9,809,2221,2232,1522}"
  PREFIX="smoke_$PREFIX"
  rm -rf "runs/$PREFIX" "runs/${PREFIX}_psp" logs/smoke_qwen4_v6_*
  mkdir -p "runs/$PREFIX"
  cp ../../Data/Problems.csv "runs/$PREFIX/Problems.csv"
  COMMON+=(--problems-csv "runs/$PREFIX/Problems.csv" --diagnosis-out "runs/$PREFIX/wrong_answer_diagnosis.csv")
  LOG=logs/smoke_qwen4_v6_
else
  LOG=logs/qwen4_v6_
fi

used() { nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits | head -1; }
busy() { pgrep -f 'run_kt_(experiments|qwen4|after)_a100[.]sh|run_qwen4_labels_a100[.]sh' >/dev/null || [ "$(used)" -gt 4000 ]; }
echo "=== $(date) steps $STEPS (prefix $PREFIX); waiting for the GPU ==="
while busy; do sleep 120; done

echo "=== $(date) vLLM server for $MODEL on port $PORT (log: logs/qwen4_server.log) ==="
"$VENV/bin/vllm" serve "$MODEL" --port "$PORT" --trust-remote-code --reasoning-parser qwen4 \
     --gpu-memory-utilization "$UTIL" --max-model-len "$MAXLEN" --max-num-seqs "$WORKERS" --enable-prefix-caching \
     --disable-flashinfer-autotune --limit-mm-per-prompt '{"image":0,"video":0}' > logs/qwen4_server.log 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null' EXIT
for i in $(seq 1 360); do
  if python3 -c "import urllib.request; urllib.request.urlopen('http://localhost:$PORT/v1/models', timeout=5)" 2>/dev/null; then
    echo "=== $(date) server ready ==="; break
  fi
  if ! kill -0 "$SERVER" 2>/dev/null; then echo "=== the vLLM server stopped while loading:"; tail -40 logs/qwen4_server.log; exit 1; fi
  if [ "$i" = 360 ]; then echo "=== the vLLM server is not ready after 60 minutes"; tail -40 logs/qwen4_server.log; exit 1; fi
  sleep 10
done

DONE=()
for step in $STEPS; do
  if [ "$SMOKE" = 1 ]; then ROWS="$SMOKE_ROWS"; elif [ "$step" = A ]; then ROWS=all; else ROWS=sample; fi
  if [ "$step" = P ]; then SP="${PREFIX}_psp"; EXTRA=(--until 1); else SP="$PREFIX"; EXTRA=(); fi
  label() { python3 -u label_v6.py "${COMMON[@]}" --column-prefix "$SP" ${EXTRA[@]+"${EXTRA[@]}"} "$@"; }
  echo "=== $(date) step $step (--rows $ROWS, prefix $SP) started (log: $LOG$step.log) ==="
  { label --rows "$ROWS" && label --rows "$ROWS" --retry-failed; } >> "$LOG$step.log" 2>&1
  rc=$?
  echo "=== $(date) step $step finished (exit $rc) ==="
  [ $rc = 0 ] || { echo "=== step $step failed: see $LOG$step.log"; tail -20 "$LOG$step.log"; exit $rc; }
  case " ${DONE[*]} " in *" runs/$SP "*) ;; *) DONE+=("runs/$SP") ;; esac
done

# per prompt that ran: ok / failed, calls, tokens per call and cut-offs, from each run folder
for d in "${DONE[@]}"; do python3 - "$d" <<'PY'
import glob, json, os, sys
d = sys.argv[1]
files = glob.glob(os.path.join(d, "rows", "*.json"))
rows = {}
parts = {f"p{n}": {} for n in range(1, 6)}
toks, cut, calls = [], 0, 0
for p in files:
    r = json.load(open(p, encoding="utf-8"))
    rows[r["final"]["status"]] = rows.get(r["final"]["status"], 0) + 1
    each = [(k, r[k]) for k in ("p1", "p2", "p3")] + [(k, w[k]) for w in r["wrong"].values() for k in ("p4", "p5")]
    for k, part in each:
        s = part["final"]["status"]
        parts[k][s] = parts[k].get(s, 0) + 1
        for a in part["attempts"]:
            c = a.get("call") or {}
            calls += 1
            toks.append((c.get("usage") or {}).get("completion_tokens") or 0)
            cut += c.get("stop_reason") == "length"
print(f"=== {d}: {len(files)} problems: " + ", ".join(f"{k} {v}" for k, v in sorted(rows.items())))
names = {"p1": "1 process", "p2": "2 practice steps", "p3": "3 order and top", "p4": "4 students' process", "p5": "5 kind of error"}
for k, c in parts.items():
    if set(c) == {"pending"}:                  # not run (--until)
        continue
    print(f"===   prompt {names[k]}: " + ", ".join(f"{s} {n}" for s, n in sorted(c.items())))
print(f"===   {calls} calls, {sum(toks) / max(len(toks), 1):,.0f} tokens written per call, {cut} cut off at the limit")
PY
done
echo "=== $(date) done ==="
