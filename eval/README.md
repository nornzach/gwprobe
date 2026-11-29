# 评测镜像：真实 Agent + 抓包代理

目的：不靠文档和猜测，让**真实的** Claude Code、Codex CLI、opencode、pi 在容器里干活，抓下它们真正发出的线上请求，
再把请求经过不同网关（LiteLLM / CLIProxyAPI / new-api）送到同一个上游（DeepSeek），对照网关真正发往上游的请求。
所有结论都来自抓包和"任务产物是否正确"的文件判定。

```
 Agent ──► 抓包点 A(tap) ──► [网关] ──► 抓包点 B(tap) ──► DeepSeek
            客户端真实请求      被测        网关真实发往上游的请求
```

## 镜像

| 镜像 | 内容 |
|---|---|
| `gwprobe-agents-base` | node:24 + 四个 Agent，版本钉死（Claude Code 2.1.332、Codex 0.172.0、opencode 1.19.6、pi 1.6.1），`/etc/agent-versions.txt` 记录实际版本 |
| `gwprobe-eval` | 叠加抓包代理 `tap.ts`、场景 `scenarios.mjs`、编排 `run_eval.mjs`；以非 root 用户 `node` 运行 |

```bash
docker build -f eval/Dockerfile.base -t gwprobe-agents-base eval   # 慢，只在升级 Agent 版本时重建
docker build -f eval/Dockerfile      -t gwprobe-eval        eval   # 快
```

## 场景（只看最终产物，不看 Agent 自己怎么说）

| 场景 | 任务 | 判定 |
|---|---|---|
| `config-port` | 读 config.json，把端口写入 port.txt | port.txt == 8080 |
| `bugfix` | 修好 calc.py 让 unittest 通过，不许改测试 | unittest 通过且测试文件哈希不变 |
| `count-lines` | 统计 data/*.txt 的行数写入 summary.json | JSON 内容精确匹配 |
| `math` | 需要推理的计数题，答案写入 answer.txt | answer.txt == 130（用来测 thinking 档位） |

## 各 Agent 的 thinking 档位（`--levels`）

| Agent | 档位 → 实际传给 Agent 的方式 |
|---|---|
| claude | `low|medium|high|xhigh|max` → `--effort`；`thinking-tokens-0` → `MAX_THINKING_TOKENS=0`；`thinking-tokens-4000`；`disable-thinking` → `CLAUDE_CODE_DISABLE_THINKING=1` |
| codex | `minimal|low|medium|high|xhigh` → `-c model_reasoning_effort=…` |
| opencode | `minimal|low|medium|high|max` → `--variant` |
| pi | `off|minimal|low|medium|high|xhigh|max` → `--thinking` |

线上最终发了什么字段，以抓到的请求为准（见 `analyze.mjs` 的第 3 节），而不是以这里的意图为准。

## 使用

Apple Silicon 安装包在「真实 CLI 测试（内置 Linux）」中运行 Claude Code、Codex CLI、opencode 和 pi。版本与 Docker 评测镜像一致。构建安装包时使用 `npm run dist:dmg`，构建机需要 Xcode 和 Docker。两种运行方式的报告都可在「历史」查看。

下面是命令行批量评测示例。

```bash
# 直连 DeepSeek（key 只给抓包代理，Agent 进程拿到的是占位 key）
eval/run.sh eval/results/direct --agents claude,codex,opencode,pi --scenarios config-port,bugfix,count-lines --label direct
# thinking 阶梯，每档重复 6 次
eval/run.sh eval/results/direct-think --agents claude --scenarios math --levels all --repeat 6 --label direct
# 汇总：任务结果 / 线上请求形状 / thinking 档位→请求字段→推理量 / 网关改写
node eval/analyze.mjs eval/results/direct
```

结果目录里每个 run 有：`tap.jsonl`（Agent→网关的完整往返，含 SSE 逐事件）、`upstream.jsonl`（网关→上游，仅配置了第二个抓包点时）、
`stdout.txt` / `stderr.txt`、`workspace.json`（最终文件快照）、`meta.json`（命令行、退出码、耗时、判定）。

## 网关

`eval/gateways/` 里是三个网关的配置（上游都指向各自的第二个抓包点 `up-<name>-oai:9001` / `up-<name>-anth:9002`）：

- `litellm/config.yaml`：`ds-oai`（openai/ 提供方，Anthropic / Responses 入站由 LiteLLM 转换）与 `ds-anth`（anthropic/ 提供方，可透传）
- `cliproxy/config.template.yaml`：`ds-oai`（openai-compatibility）与 `ds-anth`（claude 组）；`__KEY__` 启动时替换
- `newapi/setup.mjs`：初始化 new-api（管理员、两个渠道、令牌），打印令牌 key。初始管理员密码从环境变量 `NEWAPI_ROOT_PASSWORD` 读取（随便定一个，只用于这个一次性容器），`add_quota.mjs` 也读它

```bash
docker network create gwnet
# 第二个抓包点（每个网关两个：Chat 路线与 Anthropic 路线）
docker run -d --name up-litellm-oai  --network gwnet -e TAP_HOST=0.0.0.0 -e TAP_PORT=9001 -e TAP_UPSTREAM=https://api.deepseek.com           -e TAP_KEY=$DEEPSEEK_API_KEY -e TAP_OUT=/tmp/up.jsonl --entrypoint node gwprobe-eval /eval/tap.ts
docker run -d --name up-litellm-anth --network gwnet -e TAP_HOST=0.0.0.0 -e TAP_PORT=9002 -e TAP_UPSTREAM=https://api.deepseek.com/anthropic -e TAP_KEY=$DEEPSEEK_API_KEY -e TAP_OUT=/tmp/up.jsonl --entrypoint node gwprobe-eval /eval/tap.ts
# 网关（配置文件用 docker cp 放进容器：这台机器上单文件 bind mount 会变成目录）
docker create --name gw-litellm --network gwnet -e DEEPSEEK_API_KEY ghcr.io/berriai/litellm:main-stable --config /app/config.yaml --port 4000
docker cp eval/gateways/litellm/config.yaml gw-litellm:/app/config.yaml && docker start gw-litellm
# 跑完整评测（任务场景 + thinking 阶梯，Chat 转换路线与 Anthropic 透传路线各一遍）
eval/run_gateway.sh litellm http://gw-litellm:4000 sk-litellm-test
```

## 真实流量回放（gwprobe）

> `probes/K_real/` 不随仓库分发（它含各 Agent 的完整系统提示词）；下面的命令会在本机重新生成它。

`eval/capture_to_probes.mjs` 把抓到的真实请求转成 gwprobe 探针（`probes/K_real/KR-*.yaml`，头与 body 原样，只替换 model），
这样任何目标（网关、本地推理服务、mock）都能被喂入真实 Agent 的请求，并与直连基线逐字段对比：

```bash
node eval/capture_to_probes.mjs eval/results/direct-tools probes/K_real --scenarios config-port,bugfix
node src/cli.ts run --target litellm-oai --only KR --baseline-dir baselines/deepseek-full
```

## 注意

- 容器里的 Agent 以 `--dangerously-skip-permissions` / `--dangerously-bypass-approvals-and-sandbox` / `--auto` 运行：它们只能改自己的临时工作区，容器是隔离边界。不要把宿主机目录或真实凭据挂进去。
- 单次评测的任务判定有随机性（模型输出）；`--repeat` 才能给出通过率与推理量的分布。第一次与第二次网关评测的失败集合并不完全相同，见实测报告。
