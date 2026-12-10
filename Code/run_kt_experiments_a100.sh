#!/usr/bin/env bash
# All KT experiment jobs (deck "rough 2", slides 66-70) on the A100, unattended:
#   stage the dev students -> check-base (R0 == Filtered + practice) -> ONE vLLM server (the model loaded once) ->
#   run-all: every job's prompts share one queue (up to CONCURRENCY requests in flight), so the GPU stays full and the
#   next request starts as soon as one finishes; jobs finish roughly in order (R0, R1, R2, R3 ...); R18 starts when R0
#   is done; R19 needs no GPU -> the server is stopped -> the tables (Results/kt_experiments/dev/comparison_dev.md).
# Starting it again resumes: every answer is saved the moment it arrives.
#
#   cd ~/knowledge_tracing_foundationalASSIST/Code
#   nohup bash run_kt_experiments_a100.sh > kt_experiments.log 2>&1 &
#   JOBS=R0,R1,R2 nohup bash run_kt_experiments_a100.sh > kt_experiments.log 2>&1 &     # only some jobs
#   SPLIT=test JOBS=... bash run_kt_experiments_a100.sh                                 # stage 3 (after pick-test)
#   STUDENTS=2 JOBS=R0,R18,R19 bash run_kt_experiments_a100.sh                          # quick test of this script
#
# Progress: grep -E "########|\[done\]|refused|FAILED" kt_experiments.log ; server log: kt_vllm_server.log
# Settings: JOBS (default all), SPLIT (dev), PORT (8011), UTIL (GPU memory share, 0.92), CONCURRENCY (256).
set -u
cd "$(dirname "$0")"
export VLLM_USE_FLASHINFER_SAMPLER=0
export PYTHONUNBUFFERED=1
MODEL="${KT_MODEL_ID:-cyankiwi/Qwen3-Next-80B-A3B-Instruct-AWQ-4bit}"
SPLIT=${SPLIT:-dev}
PORT=${PORT:-8011}
UTIL=${UTIL:-0.92}
CONCURRENCY=${CONCURRENCY:-256}
JOBARG=()
[ -n "${JOBS:-}" ] && JOBARG=(--jobs "$JOBS")
STUD=()
[ -n "${STUDENTS:-}" ] && STUD=(--students "$STUDENTS")   # a quick test on the first N students (folder <split>_testN)

echo "=== $(date) KT experiments: split $SPLIT, jobs ${JOBS:-all} ==="
python3 kt_experiments.py stage --split "$SPLIT" "${STUD[@]}" || exit 1
if [ "$SPLIT" = dev ] && [ -z "${STUDENTS:-}" ]; then
  python3 kt_experiments.py check-base || { echo "check-base failed: R0 is not Filtered + practice; stopping"; exit 1; }
fi

echo "=== $(date) vLLM server for $MODEL on port $PORT (log: Code/kt_vllm_server.log) ==="
vllm serve "$MODEL" --port "$PORT" --gpu-memory-utilization "$UTIL" --enable-prefix-caching \
     --trust-remote-code --max-num-seqs "$CONCURRENCY" > kt_vllm_server.log 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null' EXIT
for i in $(seq 1 180); do
  if python3 -c "import urllib.request; urllib.request.urlopen('http://localhost:$PORT/v1/models', timeout=5)" 2>/dev/null; then
    echo "server ready ($(date))"; break
  fi
  if ! kill -0 "$SERVER" 2>/dev/null; then echo "the vLLM server stopped while loading:"; tail -40 kt_vllm_server.log; exit 1; fi
  if [ "$i" = 180 ]; then echo "the vLLM server is not ready after 30 minutes"; tail -40 kt_vllm_server.log; exit 1; fi
  sleep 10
done

echo "=== $(date) all jobs ==="
python3 kt_experiments.py run-all --split "$SPLIT" --server "http://localhost:$PORT/v1" --concurrency "$CONCURRENCY" "${JOBARG[@]}" "${STUD[@]}"
kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null

echo "=== $(date) tables ==="
if [ "$SPLIT" = dev ]; then
  python3 kt_experiments.py evaluate --split dev --old baseline,filtered_practice "${STUD[@]}"
else
  python3 kt_experiments.py evaluate --split "$SPLIT" "${STUD[@]}"
fi
echo "=== $(date) done ==="
