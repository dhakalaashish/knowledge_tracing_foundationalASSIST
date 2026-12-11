#!/usr/bin/env bash
# The best KT job and the baseline (R2) again on Qwen4-35B-A3B (official FP8 checkpoint, thinking on) on the A100.
# Qwen4 needs a newer vLLM than the one the 80B jobs use, so it gets its own environment (~/vllm-qwen4): the running
# jobs and their vLLM are not touched.
#
#   bash run_kt_qwen4_a100.sh setup            # once, any time: the environment + the model (60 GB). No GPU needed.
#   nohup bash run_kt_qwen4_a100.sh > kt_qwen4.log 2>&1 &      # best,R2; waits until the 80B jobs are finished
#   JOBS=R15,R2 nohup bash run_kt_qwen4_a100.sh > kt_qwen4.log 2>&1 &
#
# Order: wait for the GPU -> server -> a 2-student check (stops if under 90% of it parses) -> the jobs -> the tables,
# against the same jobs on the 80B: Results/kt_experiments/dev_qwen4_35b/comparison_dev.md. Starting again resumes.
# Progress: grep -E "===|\[done\]|check:|refused" kt_qwen4.log ; server log: kt_qwen4_server.log
# "best" is the 80B job with the highest strict KT accuracy (kt_experiments.py best).
# Settings: JOBS (best,R2), MODEL (qwen4_35b | qwen4_35b_low | qwen4_35b_nothink), UTIL (0.92), CONCURRENCY (128),
#   MAXLEN (262144, as the 80B's: R2 reads the full history), PORT (8012), EXTRA (more vllm serve flags, e.g. EXTRA="--kv-cache-dtype nvfp4").
set -u
cd "$(dirname "$0")"
export PYTHONUNBUFFERED=1 VLLM_USE_FLASHINFER_SAMPLER=0 VLLM_ENGINE_READY_TIMEOUT_S=3600
VENV="${VENV:-$HOME/vllm-qwen4}"
HF_ID="${HF_ID:-Qwen/Qwen4-35B-A3B-FP8}"
JOBS=${JOBS:-best,R2}
MODEL=${MODEL:-qwen4_35b}
PORT=${PORT:-8012}
UTIL=${UTIL:-0.92}
CONCURRENCY=${CONCURRENCY:-128}
MAXLEN=${MAXLEN:-262144}
EXTRA=${EXTRA:-}

if [ "${1:-}" = setup ]; then
  set -e
  python3 -m uv --version >/dev/null 2>&1 || python3 -m pip install --user uv
  [ -x "$VENV/bin/python" ] || python3 -m uv venv --python 3.12 "$VENV"
  python3 -m uv pip install --python "$VENV/bin/python" -U vllm tiktoken huggingface_hub --torch-backend=auto \
      --extra-index-url https://wheels.vllm.ai/nightly
  "$VENV/bin/hf" download "$HF_ID"
  "$VENV/bin/vllm" --version
  echo "setup done"
  exit 0
fi
[ -x "$VENV/bin/vllm" ] || { echo "run first: bash run_kt_qwen4_a100.sh setup"; exit 1; }

used() { nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits | head -1; }
busy() { pgrep -f run_kt_experiments_a100.sh >/dev/null || [ "$(used)" -gt 4000 ]; }
echo "=== $(date) Qwen4: $MODEL, jobs $JOBS; waiting for the 80B jobs to finish and the GPU to be free ==="
while busy; do sleep 120; done
sleep 60; while busy; do sleep 120; done
if [[ ",$JOBS," == *,best,* ]]; then
  echo "=== $(date) the best job on the 80B ==="
  BEST=$(python3 kt_experiments.py best) || exit 1
  BEST="${BEST##*$'\n'}"
  JOBS="${JOBS//best/$BEST}"
  echo "=== best: $BEST; jobs: $JOBS ==="
fi

echo "=== $(date) vLLM server for $HF_ID on port $PORT (log: Code/kt_qwen4_server.log) ==="
"$VENV/bin/vllm" serve "$HF_ID" --port "$PORT" --trust-remote-code --reasoning-parser qwen4 \
     --gpu-memory-utilization "$UTIL" --max-model-len "$MAXLEN" --max-num-seqs "$CONCURRENCY" --enable-prefix-caching \
     --disable-flashinfer-autotune --limit-mm-per-prompt '{"image":0,"video":0}' $EXTRA > kt_qwen4_server.log 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null' EXIT
for i in $(seq 1 360); do
  if python3 -c "import urllib.request; urllib.request.urlopen('http://localhost:$PORT/v1/models', timeout=5)" 2>/dev/null; then
    echo "=== $(date) server ready ==="; break
  fi
  if ! kill -0 "$SERVER" 2>/dev/null; then echo "=== the vLLM server stopped while loading:"; tail -40 kt_qwen4_server.log; exit 1; fi
  if [ "$i" = 360 ]; then echo "=== the vLLM server is not ready after 60 minutes"; tail -40 kt_qwen4_server.log; exit 1; fi
  sleep 10
done

RUN=(python3 kt_experiments.py run-all --model "$MODEL" --server "http://localhost:$PORT/v1" --concurrency "$CONCURRENCY")
echo "=== $(date) check on 2 students (R0) ==="
"${RUN[@]}" --jobs R0 --students 2
python3 - "../Results/kt_experiments/dev_${MODEL}_test2/R0_${MODEL}_bin10_hist50.jsonl" <<'PY' || exit 1
import json, os, sys
rows = [json.loads(x) for x in open(sys.argv[1], encoding="utf-8")] if os.path.exists(sys.argv[1]) else []
ok = [r for r in rows if r.get("predicted_question_level") is not None]
tokens = [r["completion_tokens"] for r in rows if r.get("completion_tokens")]
thought = sum(1 for r in rows if r.get("thinking"))
print(f"check: {len(rows)} of 92 predictions, {len(ok)} parsed, {thought} with thinking, "
      f"{sum(tokens) / max(len(tokens), 1):,.0f} tokens written per prediction")
if len(rows) < 92 or len(ok) < 0.9 * len(rows):
    sys.exit("check: FAILED, the jobs are not started (see kt_qwen4_server.log and the lines above)")
PY

echo "=== $(date) jobs $JOBS ==="
"${RUN[@]}" --jobs "$JOBS"
kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null
echo "=== $(date) tables ==="
python3 kt_experiments.py evaluate --model "$MODEL"
echo "=== $(date) done ==="
