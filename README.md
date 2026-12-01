# gwprobe

[English](README.en.md) · 中文

**LLM API 网关与中转站的黑盒兼容性检测器。** 它回答三个问题：

1. 这个网关/中转，相比直连原厂，**悄悄改了你的请求或响应什么**？（工具调用、`json_schema`、流式事件、推理字段、错误信封、usage……）
2. 它在各种**规模边界**上和原厂差多少？（枚举最多几项、图片最多几张、工具最多几个、`stop` 最多几个……这些数字本身就是来源指纹）
3. 它**到底是谁家的服务**？是不是真的 Claude？是 Anthropic 官方、Bedrock、Vertex 还是 Azure？前面挂的是 LiteLLM、new-api 还是 CLIProxyAPI？

OpenRouter、LiteLLM、new-api / one-api、CLIProxyAPI、sub2api，以及 vLLM / SGLang / llama.cpp 这些服务，对"OpenAI 兼容"和"Anthropic 兼容"的实现各不相同，请求结构、响应结构、冗余逻辑都不一样。gwprobe 不假设谁对谁错，只**用同一批请求去问、把差异逐项量出来**。

支持四种协议：OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Gemini generateContent。

## 它实际测出过什么

下面这些都是在本机用 DeepSeek 作上游、对三个真实网关实测得到的，并用网关上游一侧的抓包核实过原因（测试时间 2026-11，版本：LiteLLM 1.111.0、new-api v1.0.0-rc.51、当时最新的 CLIProxyAPI）：

| 发现 | 怎么发现的 |
|---|---|
| LiteLLM 把 `stop` 数组**截断成前 4 个**再转发（客户端发 64 个，上游只收到 4 个） | `LIM-stop-seqs` 边界搜索：直连上限 16，经 LiteLLM 却"接受 64 个"——上限没放宽，是请求被改了 |
| CLIProxyAPI 的 Anthropic 透传路线**丢掉 `temperature`**（发 4.0，上游请求体里根本没有这个字段） | `LIM-temperature`：直连在 2.0 被拒，经它却接受 4.0 |
| CLIProxyAPI 的 Chat 路线把 `max_completion_tokens` **改写成 `max_tokens`**，于是触发了上游对 `max_tokens` 的上限，而另外两个网关原样转发 | `LIM-max-tokens` 与 `LIM-max-tokens-legacy` 两个探针的结果不同 |
| 某上游对 `response_format` 在 Anthropic / Responses 路线上**静默忽略**——枚举 5000 项也返回 200，只看状态码会得出"没有上限" | `verify: schema_valid`：2xx 还要求响应真的满足 schema，否则标"被忽略" |
| 三个网关的响应头各有稳定的指纹：`x-litellm-*`、`x-cpa-trace-id`、`x-new-api-version` | `gwprobe profile-from-run` 从一次真实运行里学出中间层档案，直连得到"没有中间层" |

完整的实测过程、数据与局限见 [docs/reports/评测完整性审计与来源识别.md](docs/reports/评测完整性审计与来源识别.md)。

## 快速开始

需要 Node ≥ 23.6（直接运行 TypeScript，无需构建）。运行时只有 `yaml` 一个依赖。

```bash
git clone https://github.com/nornzach/gwprobe && cd gwprobe
npm install
npm test                       # 单元 + 端到端：自检零发现，坏网关的各种改写全部被检出
npm run recall                 # 慢（约 2.5 分钟）：58 个上游 issue 缺陷逐个复现，断言全部被检出、干净网关零发现
node src/cli.ts selfcheck      # 起一个临时 mock 上游，所有探针自比，任何发现都是检测器自己的误报
node src/cli.ts list           # 列出探针
npm run ui                     # Web 控制台 http://127.0.0.1:7788（只监听本机）
```

对真实目标测试：

```bash
cp targets.example.yaml targets.yaml    # 填 base_url 与模型名
cp .env.example .env                    # 填 key（只写进本机 .env，不进命令行、不进仓库）

# 网关 vs 原厂：逐字段比较
node --env-file=.env src/cli.ts run --target my-gateway --baseline openai --max-cost low

# 规模边界 + 来源识别（会发较多小请求，成本标为 high）
node --env-file=.env src/cli.ts run --target my-gateway --only LIM,ID- --max-cost high
node src/cli.ts attribute --from out/<结果目录> --target my-gateway
```

**不想花钱、先看看效果**（零成本、不需要任何 key）：

```bash
node src/cli.ts mock --port 8790 &                       # 起 mock 上游
cp targets.mock.example.yaml targets.yaml                # mock 扮演 Anthropic 官方 / Bedrock / Azure Foundry / OpenAI / Azure OpenAI
node src/cli.ts run --target mock-bedrock-claude,mock-anthropic-1p --only LIM-images-count,LIM-temperature --max-cost high --protocol anthropic_messages

# 离线重放仓库里自带的真实实测结果（DeepSeek 直连 + LiteLLM / CLIProxyAPI / new-api）
node src/cli.ts attribute --from examples/results/litellm --target litellm-anth
```

**自己搭网关测试床**：`targets.gateways.example.yaml` 对应 [eval/](eval/) 里的 Docker 网关（LiteLLM / CLIProxyAPI / new-api，上游同一个 DeepSeek），步骤见 [eval/README.md](eval/README.md)。

直连基线可以存成快照复用，不必每次重复花钱；也支持 CI 门禁与跨版本回归对比：

```bash
node src/cli.ts baseline --target openai --out baselines/openai
node src/cli.ts run --target my-gateway --baseline-dir baselines/openai --fail-on limited
node src/cli.ts diff out/before out/after --fail-on regression
```

## 能力一览

- **声明式 YAML 探针**覆盖工具调用、`json_schema`、流式事件、推理、缓存和错误。自动探针提供字段请求夹具，手写场景断言回合结果与原生协议细节。用 `gwprobe list` 查看当前清单。
- **三档判定**：静态不变量（协议规定的类型、信封、流式语法、usage 算术）→ 直连基线逐字段差分 → mock 上游日志（网关把请求改成了什么、推理签名是否原样回传）。
- **边界自动二分**（`limit:` 探针）：把 `${n}` 从小加到大再二分，收敛到"最大被接受的取值"，同时记下拒绝时的错误原文。只把 400 / 413 / 422 当作"被拒"，限流与连接错误不会被误读成上限；`verify` 防止"功能被静默忽略"被误读成"没有上限"。
- **来源识别**：自动抽取响应 id 形状、响应头、usage 字段集、错误措辞、边界数值等特征，用档案（`profiles/*.yaml`）打分，给出排序、命中/不符证据、支持度与覆盖率；**证据不够时明说"不认识"**，不会硬挑一个。上游来源与中间层分开判定。
- **完整性审计**：`gwprobe spec-diff` 拿官方机器可读的请求面（OpenAI / Anthropic 官方 SDK 类型、Gemini discovery 文档）逐字段、逐枚举值对照现有探针，列出确定的缺口；`spec-gen` 为每个顶层字段、枚举值、工具类型、`anthropic-beta` 头自动生成接受度探针。官方新增了什么，重跑一次就知道。
- **可插拔**：新能力 = 往 `packs/` 加 YAML（探针、能力清单、来源档案，必要时一个 `plugin.mjs`），不改核心代码。
- **mock 上游**：会说四种协议，确定性地吐出各种边界响应、下发并校验推理签名、模拟缓存，还能扮演 `anthropic-1p`、`bedrock-claude`、`azure-openai` 等"人格"来验证检测机制本身。
- **Web 控制台**：差异矩阵、证据抽屉（脱敏的请求、一键复制的 curl、SSE 时间线）、实测边界表、来源归属、历史与基线管理。
- **评测镜像**（[eval/](eval/)）：Docker 里跑真实的 Claude Code、Codex、opencode、pi、Gemini CLI，经抓包代理记录它们真正发出的请求，再放到不同网关后面对比。

## 能扫出什么，取决于你站在哪

同一个缺陷，在不同场景下能不能被看见是不一样的。`npm run recall` 把 58 个来自 LiteLLM / new-api / sub2api / CLIProxyAPI / OpenRouter 上游 issue 的真实缺陷逐个复现到透传网关上，断言它们被检出、且干净网关零发现：

| 场景 | 你有什么 | 能看见什么 |
|---|---|---|
| 自建网关，上游渠道指向 gwprobe 的 mock | 网关发给上游的请求原文 | 全部，包括静默改写请求（丢字段、改 id、插占位文本、改写 model） |
| 黑盒中转站 + 直连基线 | 响应 + 官方响应 | 流式语法、工具参数、结束信号、usage 算术、图片/system 是否生效、流式与非流式是否一致、model 回显等；**看不见**"改了请求但上游没报错"这一类 |
| 黑盒、没有基线 | 只有响应 | 静态不变量与探针自带的期望，能力最弱 |

两条要点：**请求被悄悄改写但回答恰好还对**，只有 mock 日志看得见；mock 的缓存按 run 而不是前缀内容模拟，`tool_choice` 降级这类也要在真实上游上由 G6 / H3 / B3 判定。召回测试里的 `JOURNAL_ONLY` / `MOCK_LIMITED` 两个集合就是这两类的清单。

## 诚实性

- **没有实测的东西不会被当成结论。** 来自厂商文档、没有对真实服务测过的规则，在档案里一律 `verified: false`，报告里标 ◌；对真实服务跑一次后用 `profile-from-run` 才会变成实测规则（✔）。
- **OpenRouter 目前没有实测档案**，只有少量响应特征规则（多数标为 weak）；它在上游 issue 里暴露的缺陷已写进召回测试的故障目录，但没有对真实服务跑过。
- 仓库里的**实测档案涵盖 DeepSeek 与四个网关**（`profiles/measured/`：其中 `examples/results/` 收录了 DeepSeek 直连与 LiteLLM / CLIProxyAPI / new-api 的离线实测结果，`gateway-sub2api` 为单实例实测的手工精简档案）。Anthropic 官方 / Bedrock / Vertex / Azure / OpenAI / Gemini 的档案目前都是文档假设——欢迎有这些服务访问权限的人跑一遍、提交实测档案。
- "语义探针"（带可判定预期）与"接受度探针"（只说明字段被接受/转发）在 `gwprobe coverage` 里分开统计，后者不证明功能生效。
- 响应头指纹会随网关版本变化；`spec-diff` 的"覆盖"按名字匹配，会高估。

## 扩展

```
packs/<名字>/
  probes/       探针 YAML（可用 $gen 生成器、limit、http、signals、capability）
  capabilities/ 能力清单
  profiles/     来源档案
  plugin.mjs    可选：registerGenerator / registerOp
```

```bash
gwprobe packs          # 已加载的包
gwprobe lint           # 引用、信号、档案规则是否悬空
gwprobe coverage       # 能力清单 × 探针
./specs/fetch.sh && gwprobe spec-diff --openai-sdk specs/openai-sdk-types --gemini specs/gemini.json --anthropic-sdk specs/anthropic-sdk-types
```

详细文档：[使用指南](docs/guide.md)（探针格式、判定逻辑、可插拔架构、边界探针写法）、[评测镜像](eval/README.md)、`docs/reports/` 下的调研与实测报告。

## 目录

```
examples/   真实实测结果（精简版，不含请求体）：可离线跑 attribute / profile-from-run
src/        检测器：协议适配、执行、判定、边界搜索、信号与档案、spec 抽取、mock、Web 控制台
probes/     核心探针        packs/   各厂商与主题的包（含 spec-gen 生成的 auto 包）
profiles/   来源档案        eval/    真实 Agent 评测镜像
test/       测试            docs/    使用指南与报告
```

## 安全与成本

- key 只放环境变量或本机 `.env`（已在 `.gitignore`），控制台里粘贴的 key 只写入 `.env`，不回显。
- 边界探针（`LIM-*`，成本 `high`）每个会发二十次左右的小请求，有的请求体可达十几 MB；默认 `--max-cost low` 不会运行它们。
- 评测镜像里的 Agent 以"跳过权限确认"模式运行，只在容器里改临时工作区；不要把宿主机目录或真实凭据挂进去。

## 许可

[MIT](LICENSE)
