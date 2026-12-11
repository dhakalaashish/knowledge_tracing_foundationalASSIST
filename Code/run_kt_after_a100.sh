#!/usr/bin/env bash
# Queue more 80B jobs behind whatever is on the GPU: waits until neither run_kt_experiments_a100.sh nor
# run_kt_qwen4_a100.sh is running and the GPU is free, then runs run_kt_experiments_a100.sh with the same settings.
#
#   JOBS=R20,R21,R22,R23 nohup bash run_kt_after_a100.sh > kt_after.log 2>&1 &
#
# Started now, it runs after the 80B jobs and after the Qwen4 jobs (the Qwen4 script also waits for the 80B jobs).
set -u
cd "$(dirname "$0")"
used() { nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits | head -1; }
busy() { pgrep -f 'run_kt_(experiments|qwen4)_a100[.]sh' >/dev/null || [ "$(used)" -gt 4000 ]; }
echo "=== $(date) jobs ${JOBS:-all}: waiting for the running jobs and the GPU ==="
while busy; do sleep 300; done
sleep 120; while busy; do sleep 300; done    # the Qwen4 script may only just be starting its server
echo "=== $(date) starting ==="
exec bash run_kt_experiments_a100.sh
