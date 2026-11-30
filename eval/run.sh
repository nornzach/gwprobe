#!/usr/bin/env bash
# 在评测镜像里运行真实 Agent，并把结果导出到宿主机目录。
#   eval/run.sh <结果目录> [run_eval.mjs 的参数...]
# 例：eval/run.sh eval/out --agents claude,codex --scenarios config-port --levels default --label direct
# key 从环境变量 DEEPSEEK_API_KEY 或 gwprobe/.env 读取，只传给容器里的抓包代理，不写入镜像也不进 Agent 进程。
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="$1"; shift
mkdir -p "$OUT"
if [ -z "${DEEPSEEK_API_KEY:-}" ] && [ -f .env ]; then DEEPSEEK_API_KEY="$(grep '^DEEPSEEK_API_KEY=' .env | cut -d= -f2-)"; fi
: "${DEEPSEEK_API_KEY:?need DEEPSEEK_API_KEY}"
VOL="gwprobe-out-$$"
docker volume create "$VOL" >/dev/null
trap 'docker volume rm -f "$VOL" >/dev/null 2>&1 || true' EXIT
EXTRA=()
for v in UP_ANTHROPIC UP_OPENAI UP_GEMINI UP_KEY MODEL_ANTHROPIC MODEL_OPENAI MODEL_GEMINI UP_TAP_ANTHROPIC UP_TAP_OPENAI UP_TAP_GEMINI; do
  if [ -n "${!v:-}" ]; then EXTRA+=(-e "$v=${!v}"); fi
done
RC=0
docker run --rm ${GWPROBE_DOCKER_ARGS:-} -e DEEPSEEK_API_KEY="$DEEPSEEK_API_KEY" ${EXTRA[@]+"${EXTRA[@]}"} -v "$VOL:/out" gwprobe-eval --out /out "$@" || RC=$?
docker run --rm --entrypoint tar -v "$VOL:/out:ro" gwprobe-eval -C /out -cf - . | tar -C "$OUT" -xf -
echo "结果已导出到 $OUT"
exit "$RC"
