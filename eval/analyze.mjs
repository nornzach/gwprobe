#!/usr/bin/env node
// 从评测结果目录（每个 run 一个子目录：meta.json + tap.jsonl）生成实测汇总：
//   summary.json  结构化数据
//   report.md     表格：任务结果 / 线上请求形状 / thinking 档位→请求字段→推理量 / 错误
// 这里只做"陈述观测到的事实"，不做推断。
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: analyze.mjs <results-dir>");

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const uniq = (a) => [...new Set(a)];
const J = (x) => (x === undefined ? "—" : JSON.stringify(x));

function protoOf(path = "") {
  if (/\/v1\/messages(\/count_tokens)?(\?|$)/.test(path)) return path.includes("count_tokens") ? "anthropic:count_tokens" : "anthropic";
  if (/\/responses(\?|$)/.test(path)) return "responses";
  if (/\/chat\/completions(\?|$)/.test(path)) return "chat";
  if (/\/models\/[^/:]+:(stream)?[gG]enerateContent(\?|$)/.test(path)) return "gemini";
  if (/\/models\/[^/:]+:countTokens(\?|$)/.test(path)) return "gemini:countTokens";
  if (/\/models/.test(path)) return "models";
  return "other:" + path.split("?")[0];
}

/** 从一次响应里取出推理证据与 usage（跨三种协议） */
function responseFacts(rec, proto) {
  const f = { reasoning_blocks: 0, reasoning_chars: 0, reasoning_tokens: undefined, output_tokens: undefined, input_tokens: undefined, cached: undefined, tool_calls: [], finish: undefined, error: undefined };
  const events = rec.response_events;
  const body = rec.response_body;
  if (rec.status >= 400 || rec.error) {
    f.error = typeof body === "string" ? body.slice(0, 200) : JSON.stringify(body ?? rec.error).slice(0, 300);
    return f;
  }
  const usage = (u) => {
    if (!isObj(u)) return;
    f.output_tokens = u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount ?? f.output_tokens;
    f.input_tokens = u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount ?? f.input_tokens;
    f.reasoning_tokens = u.output_tokens_details?.thinking_tokens ?? u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? u.thoughtsTokenCount ?? f.reasoning_tokens;
    f.cached = u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cachedContentTokenCount ?? f.cached;
  };
  if (events) {
    const toolAcc = {};
    for (const e of events) {
      let d;
      try {
        d = JSON.parse(e.data);
      } catch {
        continue;
      }
      if (proto.startsWith("anthropic")) {
        if (d.type === "content_block_start") {
          if (d.content_block?.type === "thinking" || d.content_block?.type === "redacted_thinking") f.reasoning_blocks++;
          if (d.content_block?.type === "tool_use") f.tool_calls.push(d.content_block.name);
        }
        if (d.type === "content_block_delta" && d.delta?.type === "thinking_delta") f.reasoning_chars += d.delta.thinking?.length ?? 0;
        if (d.type === "message_start") usage(d.message?.usage);
        if (d.type === "message_delta") {
          usage(d.usage);
          f.finish = d.delta?.stop_reason ?? f.finish;
        }
      } else if (proto === "chat") {
        const ch = d.choices?.[0];
        const dl = ch?.delta ?? {};
        const r = dl.reasoning_content ?? dl.reasoning ?? dl.reasoning_text;
        if (typeof r === "string" && r.length) {
          f.reasoning_chars += r.length;
          f.reasoning_blocks = 1;
        }
        for (const tc of dl.tool_calls ?? []) if (tc.function?.name) f.tool_calls.push(tc.function.name);
        if (ch?.finish_reason) f.finish = ch.finish_reason;
        if (d.usage) usage(d.usage);
      } else if (proto === "responses") {
        if (d.type === "response.output_item.added" && d.item?.type === "reasoning") f.reasoning_blocks++;
        if (d.type === "response.output_item.added" && (d.item?.type === "function_call" || d.item?.type === "custom_tool_call")) f.tool_calls.push(d.item.name);
        if (d.type === "response.reasoning_summary_text.delta" || d.type === "response.reasoning_text.delta") f.reasoning_chars += d.delta?.length ?? 0;
        if (d.type === "response.completed" || d.type === "response.incomplete") {
          usage(d.response?.usage);
          f.finish = d.response?.status;
        }
      } else if (proto === "gemini") {
        const cand = d.candidates?.[0];
        for (const p of cand?.content?.parts ?? []) {
          if (p?.thought && typeof p.text === "string" && p.text.length) {
            f.reasoning_blocks++;
            f.reasoning_chars += p.text.length;
          }
          if (p?.functionCall?.name) f.tool_calls.push(p.functionCall.name);
        }
        if (cand?.finishReason) f.finish = cand.finishReason;
        if (d.usageMetadata) usage(d.usageMetadata);
      }
    }
  } else if (isObj(body)) {
    if (proto.startsWith("anthropic")) {
      for (const b of body.content ?? []) {
        if (b.type === "thinking" || b.type === "redacted_thinking") {
          f.reasoning_blocks++;
          f.reasoning_chars += b.thinking?.length ?? 0;
        }
        if (b.type === "tool_use") f.tool_calls.push(b.name);
      }
      usage(body.usage);
      f.finish = body.stop_reason;
    } else if (proto === "chat") {
      const m = body.choices?.[0]?.message ?? {};
      const r = m.reasoning_content ?? m.reasoning;
      if (typeof r === "string" && r.length) f.reasoning_chars = r.length;
      for (const tc of m.tool_calls ?? []) f.tool_calls.push(tc.function?.name);
      usage(body.usage);
      f.finish = body.choices?.[0]?.finish_reason;
    } else if (proto === "responses") {
      for (const it of body.output ?? []) {
        if (it.type === "reasoning") f.reasoning_blocks++;
        if (it.type === "function_call" || it.type === "custom_tool_call") f.tool_calls.push(it.name);
      }
      usage(body.usage);
      f.finish = body.status;
    } else if (proto === "gemini") {
      const cand = body.candidates?.[0];
      for (const p of cand?.content?.parts ?? []) {
        if (p?.thought && typeof p.text === "string" && p.text.length) {
          f.reasoning_blocks++;
          f.reasoning_chars += p.text.length;
        }
        if (p?.functionCall?.name) f.tool_calls.push(p.functionCall.name);
      }
      usage(body.usageMetadata);
      f.finish = cand?.finishReason;
    }
  }
  return f;
}

/** 请求里与 thinking / reasoning 有关的字段，原样取出 */
function thinkingFields(b) {
  if (!isObj(b)) return {};
  const out = {};
  for (const k of ["thinking", "output_config", "reasoning", "reasoning_effort", "chat_template_kwargs", "enable_thinking", "thinking_budget", "thinking_token_budget", "include", "text", "verbosity", "service_tier"]) if (b[k] !== undefined) out[k] = b[k];
  if (isObj(b.generationConfig?.thinkingConfig)) out.thinkingConfig = b.generationConfig.thinkingConfig;
  return out;
}

function toolNames(b) {
  if (!isObj(b) || !Array.isArray(b.tools)) return [];
  return b.tools.flatMap((t) => Array.isArray(t.functionDeclarations) ? t.functionDeclarations.map((d) => d.name) : [t.name ?? t.function?.name ?? t.type]);
}

function parseTap(path) {
  const recs = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return recs.map((r) => {
    const proto = protoOf(r.path);
    const b = isObj(r.request_body) ? r.request_body : {};
    const sysVal = b.system ?? b.instructions ?? b.systemInstruction ?? (Array.isArray(b.messages) ? b.messages.find((m) => m.role === "system" || m.role === "developer")?.content : undefined);
    const system = sysVal !== undefined ? (typeof sysVal === "string" ? "string" : Array.isArray(sysVal) ? `array[${sysVal.length}]` : "object") : undefined;
    const model = b.model ?? /\/models\/([^/:]+):/.exec(r.path ?? "")?.[1];
    return { id: r.id, proto, method: r.method, path: r.path, status: r.status, stream: b.stream === true || /streamGenerateContent/.test(r.path ?? ""), model, body_keys: Object.keys(b), thinking: thinkingFields(b), tools: toolNames(b), main: toolNames(b).length > 0, max_tokens: b.max_tokens ?? b.max_completion_tokens ?? b.max_output_tokens ?? b.generationConfig?.maxOutputTokens, header_names: Object.keys(r.request_headers ?? {}), headers: r.request_headers ?? {}, roles: Array.isArray(b.messages) ? b.messages.map((m) => m.role) : Array.isArray(b.input) ? b.input.map((m) => m.role ?? m.type) : Array.isArray(b.contents) ? b.contents.map((c) => c.role ?? "user") : [], system, resp: responseFacts(r, proto), latency_ms: r.latency_ms };
  });
}

const runs = [];
for (const name of readdirSync(dir).sort()) {
  const metaPath = join(dir, name, "meta.json");
  if (!existsSync(metaPath)) continue;
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  runs.push({ ...meta, requests: parseTap(join(dir, name, "tap.jsonl")), upstream: parseTap(join(dir, name, "upstream.jsonl")) });
}

// ---------- 汇总 ----------
const sum = (a) => a.reduce((n, x) => n + (typeof x === "number" ? x : 0), 0);
const lines = [];
const P = (...a) => (a.length ? lines.push(...a) : lines.push(""));

P(`# 评测实测汇总`, "");
P(`目录：\`${dir}\`　运行数：${runs.length}`, "");
P("> 这里只陈述抓包与文件判定观测到的事实；没有做推断。", "");

P("## 1. 任务结果", "");
P("| run | 任务判定 | 退出码 | 耗时 | 请求数 | 状态码 | 判定细节 |", "|---|---|---|---|---|---|---|");
for (const r of runs) {
  const codes = {};
  for (const q of r.requests) codes[q.status ?? "ERR"] = (codes[q.status ?? "ERR"] ?? 0) + 1;
  P(`| ${r.id} | ${r.check?.pass ? "✅ PASS" : "❌ FAIL"}${r.timed_out ? " ⏱" : ""} | ${r.exit_code} | ${Math.round(r.duration_ms / 1000)}s | ${r.requests.length} | ${Object.entries(codes).map(([k, v]) => `${k}×${v}`).join(" ")} | ${String(r.check?.detail ?? "").replace(/\|/g, "\\|")} |`);
}

P("", "## 2. 线上请求形状（每个 Agent 的实测，取所有带工具的请求）", "");
for (const agent of uniq(runs.map((r) => r.agent))) {
  const rs = runs.filter((r) => r.agent === agent);
  const main = rs.flatMap((r) => r.requests.filter((q) => q.main));
  const all = rs.flatMap((r) => r.requests);
  if (!all.length) continue;
  P(`### ${agent}`, "");
  P(`- 端点：${uniq(all.map((q) => `${q.method} ${q.path.split("?")[0]}${q.path.includes("?") ? "?" + q.path.split("?")[1] : ""}`)).join("；")}`);
  P(`- 请求体顶层字段（带工具的请求的并集）：\`${uniq(main.flatMap((q) => q.body_keys)).join("`, `")}\``);
  P(`- 请求头名（并集）：\`${uniq(all.flatMap((q) => q.header_names)).join("`, `")}\``);
  const h0 = main[0]?.headers ?? all[0]?.headers ?? {};
  for (const k of ["user-agent", "anthropic-version", "anthropic-beta", "originator", "x-app", "session-id", "session_id", "x-client-request-id", "x-codex-exclude", "openai-beta"]) if (h0[k]) P(`- \`${k}\`: \`${String(h0[k]).slice(0, 300)}\``);
  P(`- 流式：${uniq(all.map((q) => q.stream)).join("/")}　模型字段：${uniq(all.map((q) => q.model)).join(", ")}　max 输出字段值：${uniq(main.map((q) => q.max_tokens)).join(", ")}`);
  P(`- 工具名（带工具请求的并集，${uniq(main.flatMap((q) => q.tools)).length} 个）：\`${uniq(main.flatMap((q) => q.tools)).join("`, `")}\``);
  const aux = all.filter((q) => !q.main);
  if (aux.length) P(`- 无工具的辅助请求：${aux.length} 个（路径 ${uniq(aux.map((q) => q.path.split("?")[0])).join(", ")}）`);
  P();
}

P("## 3. thinking 档位 → 线上请求字段 → 响应里的推理量", "");
P("| Agent | 场景 | 档位 | 请求里的 thinking/reasoning 相关字段（首个带工具请求） | 请求数 | 推理块数 | 推理字符 | 推理 tokens(上游报告) | 输出 tokens | 判定 |", "|---|---|---|---|---|---|---|---|---|---|");
for (const r of runs) {
  const first = r.requests.find((q) => q.main) ?? r.requests[0];
  if (!first) {
    P(`| ${r.agent} | ${r.scenario} | ${r.level} | （没有抓到请求） | 0 | — | — | — | — | ${r.check?.pass ? "✅" : "❌"} |`);
    continue;
  }
  const fs = r.requests.map((q) => q.resp);
  P(`| ${r.agent} | ${r.scenario} | ${r.level} | \`${J(first.thinking)}\` | ${r.requests.length} | ${sum(fs.map((f) => f.reasoning_blocks))} | ${sum(fs.map((f) => f.reasoning_chars))} | ${fs.some((f) => f.reasoning_tokens !== undefined) ? sum(fs.map((f) => f.reasoning_tokens)) : "—"} | ${fs.some((f) => f.output_tokens !== undefined) ? sum(fs.map((f) => f.output_tokens)) : "—"} | ${r.check?.pass ? "✅" : "❌"} |`);
}

P("", "### 3b. 各 (标签 × Agent × 档位) 的汇总：通过率与推理量（上游报告的 reasoning tokens，对所有请求求和）", "");
P("| 标签 | Agent | 档位 | n | 通过 | 推理 tokens 均值 | 最小–最大 | 输出 tokens 均值 | 请求数均值 |", "|---|---|---|---|---|---|---|---|---|");
{
  const g = {};
  for (const r of runs) (g[`${r.label}|${r.agent}|${r.level}`] ??= []).push(r);
  const mean = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : "—");
  for (const [k, rs] of Object.entries(g)) {
    const [label, agent, level] = k.split("|");
    const rt = rs.map((r) => sum(r.requests.map((q) => q.resp.reasoning_tokens)));
    const ot = rs.map((r) => sum(r.requests.map((q) => q.resp.output_tokens)));
    P(`| ${label} | ${agent} | ${level} | ${rs.length} | ${rs.filter((r) => r.check?.pass).length}/${rs.length} | ${mean(rt)} | ${Math.min(...rt)}–${Math.max(...rt)} | ${mean(ot)} | ${mean(rs.map((r) => r.requests.length))} |`);
  }
}

const withUp = runs.filter((r) => r.upstream.length);
if (withUp.length) {
  P("", "## 3c. 网关改写：客户端发给网关的请求 → 网关发往上游（DeepSeek）的请求", "");
  P("两个抓包点都是实测：前者是 Agent 真正发出的，后者是网关真正发出的。每个 run 取各自第一个带工具的请求比较。", "");
  P("| run | 入站协议 → 上游协议 | thinking/reasoning 字段：客户端 → 上游 | max 输出：客户端 → 上游 | 工具数：客户端 → 上游 | 工具名差异 | 请求体顶层字段差异 |", "|---|---|---|---|---|---|---|");
  for (const r of withUp) {
    const c = r.requests.find((q) => q.main) ?? r.requests[0];
    const u = r.upstream.find((q) => q.main) ?? r.upstream[0];
    if (!c || !u) continue;
    const cn = new Set(c.tools);
    const un = new Set(u.tools);
    const lost = [...cn].filter((x) => !un.has(x));
    const gained = [...un].filter((x) => !cn.has(x));
    const ck = new Set(c.body_keys);
    const uk = new Set(u.body_keys);
    const kd = [...[...ck].filter((x) => !uk.has(x)).map((x) => `−${x}`), ...[...uk].filter((x) => !ck.has(x)).map((x) => `+${x}`)];
    P(`| ${r.id} | ${c.proto} → ${u.proto} | \`${J(c.thinking)}\` → \`${J(u.thinking)}\` | ${c.max_tokens ?? "—"} → ${u.max_tokens ?? "—"} | ${c.tools.length} → ${u.tools.length} | ${lost.length || gained.length ? `${lost.length ? "丢失 " + lost.join(",") : ""}${gained.length ? " 新增 " + gained.join(",") : ""}` : "无"} | ${kd.join(" ") || "无"} |`);
  }
}

P("", "## 4. 非 2xx 响应与连接错误", "");
const errs = runs.flatMap((r) => r.requests.filter((q) => q.status >= 400 || q.status === undefined).map((q) => ({ run: r.id, id: q.id, status: q.status, path: q.path, err: q.resp.error })));
if (!errs.length) P("没有。");
else {
  P("| run | # | 路径 | 状态 | 响应体 |", "|---|---|---|---|---|");
  for (const e of errs) P(`| ${e.run} | ${e.id} | ${e.path} | ${e.status ?? "ERR"} | ${String(e.err ?? "").replace(/\|/g, "\\|").slice(0, 240)} |`);
}

P("", "## 5. 模型实际调用的工具（按 run）", "");
P("| run | 工具调用序列（逐请求的响应里出现的 tool_use / function_call） |", "|---|---|");
for (const r of runs) P(`| ${r.id} | ${r.requests.flatMap((q) => q.resp.tool_calls).join(" → ") || "—"} |`);

writeFileSync(join(dir, "summary.json"), JSON.stringify(runs, null, 2));
writeFileSync(join(dir, "report.md"), lines.join("\n") + "\n");
console.error(`wrote ${join(dir, "report.md")}`);
