#!/usr/bin/env bash
# Practice labels and wrong-answer diagnoses with Qwen4-35B-A3B (official FP8, thinking on, effort high) on the A100,
# descriptors-only prompts (--framework no_examples), through one vLLM server (the ~/vllm-qwen4 environment of
# Code/run_kt_qwen4_a100.sh; run "bash ../run_kt_qwen4_a100.sh setup" once if it is not there).
# The problems are problems_rendered_context.jsonl: the 293 fixable incomplete problems have the earliest part of
# their problem set, with its answer, in front (tools/build_context_problems.js); every other problem is unchanged.
#
#   L   labels for all 3,395 problems       -> Data/Problems.csv columns qwen4_35b_noex_*      (runs/qwen4_35b_noex)
#   D   diagnoses of the common wrong answers (2+ students, Results/practice_analysis/common_wrong_answers.csv),
#       with the L labels                   -> Data/wrong_answer_diagnosis_qwen4_35b_noex_diag.csv (runs/qwen4_35b_noex_diag)
# Each step runs once more with --retry-failed for anything that failed all its attempts, and resumes after a stop.
#
#   SMOKE=1 bash run_qwen4_labels_a100.sh                       8 problems and their wrong answers, into runs/smoke_qwen4*/
#   nohup bash run_qwen4_labels_a100.sh > qwen4_labels.log 2>&1 &     L then D
#   nohup bash run_qwen4_labels_a100.sh D > qwen4_labels.log 2>&1 &   only D
# Progress: grep -E "^===" qwen4_labels.log ; ls runs/qwen4_35b_noex/rows | wc -l ; ls runs/qwen4_35b_noex_diag/items | wc -l
# Settings: WORKERS (128), MAX_TOKENS (32768), PORT (8012), UTIL (0.92), MAXLEN (131072), EFFORT (high), FORCE (0).
# Redo after a first run (labels as before; the diagnoses' token limit raised):
#   nohup sh -c 'bash run_qwen4_labels_a100.sh L && MAX_TOKENS=65536 FORCE=1 bash run_qwen4_labels_a100.sh D' > qwen4_labels_redo.log 2>&1 &
set -u
cd "$(dirname "$0")"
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
STEPS="${*:-L D}"
[ -x "$VENV/bin/vllm" ] || { echo "run first: bash ../run_kt_qwen4_a100.sh setup"; exit 1; }
[ -f "$PROBLEMS_JSONL" ] || { echo "$PROBLEMS_JSONL is missing (git pull, or node tools/build_context_problems.js)"; exit 1; }

# thinking on, the model card's sampling for thinking (as kt_experiments.py MODELS["qwen4_35b"])
COMMON=(--provider openai --base-url "http://localhost:$PORT/v1" --model "$MODEL" --framework no_examples
        --workers "$WORKERS" --max-tokens "$MAX_TOKENS" --temperature 1.0
        --extra-body "{\"chat_template_kwargs\": {\"reasoning_effort\": \"$EFFORT\"}, \"top_k\": 20, \"top_p\": 0.95, \"min_p\": 0.0}")
# FORCE=1: let a resumed run use settings that differ from its manifest (e.g. MAX_TOKENS=65536 for the diagnoses that hit
# the 32,768-token limit); each invocation's settings stay in the run folder's invocations.jsonl
[ "${FORCE:-0}" = 1 ] && COMMON+=(--force)
if [ "$SMOKE" = 1 ]; then
  TAG=smoke_
  # one problem per question type (as run_gb300.sh's smoke test) + two fixable ones (sets PSBB6QW part 2, PSBBACU part 5)
  ROWS="${SMOKE_ROWS:-1,6,9,809,2221,2232,1522,2476}"
  rm -rf runs/smoke_qwen4_35b_noex runs/smoke_qwen4_35b_noex_diag runs/smoke_qwen4 logs/smoke_qwen4_*
  mkdir -p runs/smoke_qwen4
  cp ../../Data/Problems.csv runs/smoke_qwen4/Problems.csv
  EXTRA=(--rows "$ROWS" --problems-csv runs/smoke_qwen4/Problems.csv)
  DIAG_EXTRA=()
  DIAG_OUT=runs/smoke_qwen4/wrong_answer_diagnosis_smoke_qwen4_35b_noex_diag.csv
else
  TAG=
  EXTRA=()
  DIAG_EXTRA=()
  DIAG_OUT=../../Data/wrong_answer_diagnosis_qwen4_35b_noex_diag.csv
fi
LOG=logs/${TAG}qwen4_

used() { nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits | head -1; }
busy() { pgrep -f 'run_kt_(experiments|qwen4|after)_a100[.]sh' >/dev/null || [ "$(used)" -gt 4000 ]; }
echo "=== $(date) steps $STEPS; waiting for the GPU ==="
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

label() { python3 -u generate.py "${COMMON[@]}" ${EXTRA[@]+"${EXTRA[@]}"} --column-prefix "${TAG}qwen4_35b_noex" "$@"; }
diagnose() { python3 -u diagnose.py "${COMMON[@]}" ${EXTRA[@]+"${EXTRA[@]}"} ${DIAG_EXTRA[@]+"${DIAG_EXTRA[@]}"} \
               --practice-prefix "${TAG}qwen4_35b_noex" --name "${TAG}qwen4_35b_noex_diag" --min-students 2 \
               --out "$DIAG_OUT" "$@"; }
for step in $STEPS; do
  echo "=== $(date) step $step started (log: $LOG$step.log) ==="
  case "$step" in
    L) label && label --retry-failed ;;
    D) diagnose && diagnose --retry-failed ;;
    *) echo "unknown step $step"; exit 1 ;;
  esac >> "$LOG$step.log" 2>&1
  rc=$?
  echo "=== $(date) step $step finished (exit $rc) ==="
  [ $rc = 0 ] || { echo "=== step $step failed: see $LOG$step.log"; tail -20 "$LOG$step.log"; exit $rc; }
done

# ok / failed, attempts and tokens per call, from the run folders
python3 - "runs/${TAG}qwen4_35b_noex" "runs/${TAG}qwen4_35b_noex_diag" <<'PY'
import glob, json, os, sys
for d in sys.argv[1:]:
    files = glob.glob(os.path.join(d, "rows", "*.json")) + glob.glob(os.path.join(d, "items", "*.json"))
    if not files:
        continue
    st, toks, cut, calls = {}, [], 0, 0
    for p in files:
        r = json.load(open(p, encoding="utf-8"))
        st[r["final"]["status"]] = st.get(r["final"]["status"], 0) + 1
        for a in r.get("attempts", []):
            for c in a.get("calls", []):
                calls += 1
                toks.append((c.get("usage") or {}).get("completion_tokens") or 0)
                cut += c.get("stop_reason") == "length"
    print(f"=== {d}: {len(files)} done: " + ", ".join(f"{k} {v}" for k, v in sorted(st.items()))
          + f"; {calls} calls, {sum(toks) / max(len(toks), 1):,.0f} tokens written per call, {cut} cut off at the limit")
PY
echo "=== $(date) done ==="
