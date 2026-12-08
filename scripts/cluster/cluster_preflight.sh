#!/usr/bin/env bash
set -euo pipefail

NODE_BIN="${NODE_BIN:-/home/zitong/.vscode-server/bin/e4c7e7b1d6d060162f4aa7f8225271b67ce1df75/node}"
export PATH="$(dirname "$NODE_BIN"):/home/zitong/bin:/home/zitong/miniforge3/pkgs/ffmpeg-9.0.1-gpl_hc45e1dd_900/bin:$PATH"
export LIANHUA_FFMPEG_PATH="${LIANHUA_FFMPEG_PATH:-/home/zitong/bin/ffmpeg}"
export LIANHUA_FFPROBE_PATH="${LIANHUA_FFPROBE_PATH:-/home/zitong/miniforge3/envs/ai4m/bin/ffprobe}"

echo "=== Node ==="
node -v
echo "=== FFmpeg / FFprobe ==="
"$LIANHUA_FFMPEG_PATH" -version | head -n 1
"$LIANHUA_FFPROBE_PATH" -version | head -n 1
echo "=== GPUs ==="
nvidia-smi --query-gpu=index,name,memory.total,memory.free,utilization.gpu --format=csv,noheader
echo "=== MiniMax-H3-Turbo Weights Check ==="
python3 /home/zitong/videogen_dl/overnight/check_ref2va_ready.py /home/zitong/videogen_dl/ref2v_turbo_4step_v0.1_bf16.safetensors || true
ls -lh /home/zitong/videogen_dl/ref2v_turbo_4step_v0.1_bf16.safetensors /home/zitong/videogen_dl/turbo_8step_v1.0.safetensors
echo "=== WebAIProxy Reachability ==="
curl -sS -m 5 -o /dev/null -w "https://webaiproxy.top/v1/models -> HTTP %{http_code}\n" https://webaiproxy.top/v1/models
