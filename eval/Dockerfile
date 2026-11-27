# 评测镜像：真实 Agent（基础层）+ 抓包代理 + 场景 + 编排脚本。
# 构建：docker build -f eval/Dockerfile.base -t gwprobe-agents-base eval && docker build -f eval/Dockerfile -t gwprobe-eval eval
FROM gwprobe-agents-base:latest
RUN mkdir -p /out /tmp/work /tmp/home /home/node/.cache /home/node/.local/share \
 && chown -R node:node /out /tmp/work /tmp/home /home/node
USER node
WORKDIR /eval
COPY --chown=node:node tap.ts scenarios.mjs run_eval.mjs /eval/
ENV NODE_OPTIONS=--no-warnings
ENTRYPOINT ["node", "/eval/run_eval.mjs"]
