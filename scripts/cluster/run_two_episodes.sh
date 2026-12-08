#!/usr/bin/env bash
set -euo pipefail

CONFIG="${1:-./pipeline.cluster.json}"
shift || true

NODE_BIN="${NODE_BIN:-/home/zitong/.vscode-server/bin/e4c7e7b1d6d060162f4aa7f8225271b67ce1df75/node}"
export PATH="$(dirname "$NODE_BIN"):/home/zitong/bin:/home/zitong/miniforge3/pkgs/ffmpeg-9.0.1-gpl_hc45e1dd_900/bin:$PATH"
export LIANHUA_FFMPEG_PATH="${LIANHUA_FFMPEG_PATH:-/home/zitong/bin/ffmpeg}"
export LIANHUA_FFPROBE_PATH="${LIANHUA_FFPROBE_PATH:-/home/zitong/miniforge3/envs/ai4m/bin/ffprobe}"

if [[ -z "${WEBAIPROXY_API_KEY:-}" ]]; then
  echo "ERROR: WEBAIPROXY_API_KEY is not set." >&2
  exit 1
fi

if [[ -f ./pipeline/dist/cli.mjs ]]; then
  "$NODE_BIN" ./pipeline/dist/cli.mjs run --config "$CONFIG" "$@"
else
  "$NODE_BIN" ./node_modules/tsx/dist/cli.mjs ./pipeline/cli.ts run --config "$CONFIG" "$@"
fi
