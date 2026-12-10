#!/usr/bin/env bash
# The KT experiment queue (deck "rough 2", slides 66-70) on the A100, one job after another on the one GPU:
#   stage the dev students -> check-base (R0 == Filtered + practice) -> Stage 0 (R0, R1, R2) -> Stage 1 (R3-R17, then
#   R18 two-stage from R0 and R19 IRT alone) -> the tables (Results/kt_experiments/dev/comparison_dev.md).
# About 68 h. Starting it again resumes: finished jobs are skipped, a half-done job continues where it stopped.
#
#   cd ~/knowledge_tracing_foundationalASSIST/Code
#   PYTHONUNBUFFERED=1 nohup bash run_kt_experiments_a100.sh > kt_experiments.log 2>&1 &
#   PYTHONUNBUFFERED=1 nohup bash run_kt_experiments_a100.sh 1 > kt_experiments.log 2>&1 &   # only stage 1
#
# Progress: tail -f kt_experiments.log ; grep -E "########|FAILED|timing" kt_experiments.log
# Settings: MAXLEN (default 196608), UTIL (GPU memory share, default 0.9).
set -u
cd "$(dirname "$0")"
export VLLM_USE_FLASHINFER_SAMPLER=0
export PYTHONUNBUFFERED=1
MAXLEN=${MAXLEN:-196608}
UTIL=${UTIL:-0.9}
STAGES=("$@")
[ ${#STAGES[@]} -eq 0 ] && STAGES=(0 1)
VLLM=(--max-model-len "$MAXLEN" --gpu-memory-utilization "$UTIL")

echo "=== $(date) KT experiments: stages ${STAGES[*]} (max-model-len $MAXLEN) ==="
python3 kt_experiments.py stage || exit 1
python3 kt_experiments.py check-base || { echo "check-base failed: R0 is not Filtered + practice; stopping"; exit 1; }
for s in "${STAGES[@]}"; do
  echo "=== $(date) stage $s ==="
  python3 kt_experiments.py queue --stage "$s" "${VLLM[@]}"
done
echo "=== $(date) tables ==="
python3 kt_experiments.py evaluate --old baseline,filtered_practice
echo "=== $(date) done ==="
