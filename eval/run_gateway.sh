#!/usr/bin/env bash
# 对一个网关跑完整评测：任务场景 + thinking 档位阶梯，各走"Chat 转换路线"（ds-oai）与"Anthropic 透传路线"（ds-anth，仅 Claude Code）。
# 网关与上游之间有第二个抓包点（up-<name>-oai:9001 / up-<name>-anth:9002），每个 run 都会导出"网关实际发往上游的请求"。
#   eval/run_gateway.sh <name> <网关base URL> <网关key> [重复次数]
set -uo pipefail
cd "$(dirname "$0")/.."
NAME="$1"; GW="$2"; GKEY="$3"; REP="${4:-1}"
OAI_TAP="http://up-$NAME-oai:9001"; ANTH_TAP="http://up-$NAME-anth:9002"
export GWPROBE_DOCKER_ARGS="--network gwnet" UP_ANTHROPIC="$GW" UP_OPENAI="$GW" UP_KEY="$GKEY"
R=eval/results
# 1) 任务场景：四个 Agent 走 ds-oai（Anthropic/Responses 入站由网关转换成 Chat）
MODEL_ANTHROPIC=ds-oai MODEL_OPENAI=ds-oai UP_TAP_ANTHROPIC=$OAI_TAP UP_TAP_OPENAI=$OAI_TAP \
  eval/run.sh $R/$NAME-oai-tools --agents claude,codex,opencode,pi --scenarios config-port,bugfix,count-lines --levels default --label $NAME-oai --timeout 300
# 2) 任务场景：Claude Code 走 ds-anth（网关可以透传 Anthropic 消息）
MODEL_ANTHROPIC=ds-anth UP_TAP_ANTHROPIC=$ANTH_TAP \
  eval/run.sh $R/$NAME-anth-tools --agents claude --scenarios config-port,bugfix,count-lines --levels default --label $NAME-anth --timeout 300
# 3) thinking 阶梯（math 场景，全部档位）
MODEL_ANTHROPIC=ds-oai MODEL_OPENAI=ds-oai UP_TAP_ANTHROPIC=$OAI_TAP UP_TAP_OPENAI=$OAI_TAP \
  eval/run.sh $R/$NAME-oai-think --agents claude,codex,opencode,pi --scenarios math --levels all --repeat $REP --label $NAME-oai --timeout 300
MODEL_ANTHROPIC=ds-anth UP_TAP_ANTHROPIC=$ANTH_TAP \
  eval/run.sh $R/$NAME-anth-think --agents claude --scenarios math --levels all --repeat $REP --label $NAME-anth --timeout 300
echo ALL_DONE
