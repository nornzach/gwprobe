# 真实 Agent 流量回放探针

这些探针是用 `eval/capture_to_probes.mjs` 从真实 Agent 抓到的请求原样转成的（头与 body 原样，只替换 model），用来把"真实 Agent 实际发出的请求"喂给任意目标，并与直连基线逐字段对比。

这里只收录**许可证允许再分发**的 Agent 的捕获，请求体里包含它们各自的系统提示词与工具定义：

| Agent | 版本 | 许可证 |
|---|---|---|
| Codex CLI | 0.172.0 | Apache-2.0 |
| opencode | 1.19.6 | MIT |
| pi (`@earendil-works/pi-coding-agent`) | 1.6.1 | MIT |

Claude Code 的捕获（`KR-claude-*`）不随仓库分发（专有软件，其系统提示词不在可再分发的许可下）。你可以在本机用评测镜像自己生成：见 [eval/README.md](../../eval/README.md)，生成的 `KR-claude-*.yaml` 已在 `.gitignore` 里。
