#!/usr/bin/env node
// 把评测里抓到的"真实 Agent 请求"转成 gwprobe 的回放探针（probes/K_real/*.yaml）。
// 这样任意目标（网关、本地推理服务、mock）都能被喂入真实 Agent 发出的原始请求，并和直连基线逐字段对比。
//   node capture_to_probes.mjs <结果目录> <输出目录> [--scenarios config-port,bugfix] [--label direct]
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { positionals: [dir, out], values: A } = parseArgs({ allowPositionals: true, options: { scenarios: { type: "string", default: "config-port,bugfix" }, label: { type: "string", default: "direct" } } });
mkdirSync(out, { recursive: true });
const PROTO = (p = "") => (/\/v1\/messages/.test(p) ? "anthropic_messages" : /\/responses/.test(p) ? "openai_responses" : /\/chat\/completions/.test(p) ? "openai_chat" : /\/models\/[^/:]+:(?:stream)?[gG]enerateContent/.test(p) ? "gemini_generate" : undefined);
const want = new Set(A.scenarios.split(","));
let n = 0;
for (const name of readdirSync(dir).sort()) {
  const m = /^(.+?)-(claude|codex|opencode|pi|gemini)-(.+)-default(?:-r\d+)?$/.exec(name);
  if (!m || m[1] !== A.label || !want.has(m[3])) continue;
  const [, , agent, scenario] = m;
  const tap = join(dir, name, "tap.jsonl");
  if (!existsSync(tap)) continue;
  const recs = readFileSync(tap, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.status === 200 && r.request_body && typeof r.request_body === "object" && (r.request_body.tools ?? []).length);
  if (!recs.length) continue;
  const metaPath = join(dir, name, "meta.json");
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : undefined;
  const capturedAt = existsSync(metaPath) ? new Date().toISOString().slice(0, 10) : "unknown";
  const provenanceModel = meta?.model ? `，录制模型 ${meta.model}` : "";
  const picks = [["first", recs[0]], ...(recs.length > 1 ? [["last", recs.at(-1)]] : [])];
  for (const [pos, r] of picks) {
    const proto = PROTO(r.path);
    if (!proto) continue;
    const headers = Object.fromEntries(Object.entries(r.request_headers).filter(([k, v]) => v !== "***" && !/^(host|content-length|connection|accept-encoding|x-stainless-|content-type|accept$)/i.test(k)));
    const ua = headers["user-agent"] || headers["User-Agent"] || "";
    const uaVer = typeof ua === "string" ? /(?:^|\s)[a-z0-9_-]+\/([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s]+)?)/i.exec(ua)?.[1] : undefined;
    const clientVersion = meta?.version ?? uaVer;
    const sourceModel = meta?.model ?? (typeof r.request_body.model === "string" ? r.request_body.model : undefined);
    const turns = Array.isArray(r.request_body.messages) ? r.request_body.messages.length : Array.isArray(r.request_body.input) ? r.request_body.input.length : Array.isArray(r.request_body.contents) ? r.request_body.contents.length : 0;
    const id = `KR-${agent}-${scenario}-${pos}`;
    const isStream = !!r.request_body.stream || /streamGenerateContent/.test(r.path ?? "");
    const captureLines = [
      `  client: ${JSON.stringify(agent)}`,
      ...(clientVersion ? [`  client_version: ${JSON.stringify(String(clientVersion))}`] : []),
      ...(capturedAt !== "unknown" ? [`  captured_at: ${JSON.stringify(capturedAt)}`] : []),
      ...(sourceModel ? [`  source_model: ${JSON.stringify(sourceModel)}`] : []),
      `  scenario: ${JSON.stringify(scenario)}`,
      `  position: ${JSON.stringify(pos)}`,
    ].join("\n");
    const yaml = `id: ${id}
group: KR 真实流量回放
title: ${agent} 的真实请求回放（${scenario}，${pos === "first" ? "首个请求" : `带 ${turns} 条历史的最后一个请求`}）
description: >
  从真实 ${agent} 在评测镜像里（直连上游，经抓包代理）发出的请求原样回放：头与 body 都是实测，只替换 model。
  ${pos === "last" ? "请求里带着完整的多轮历史（含工具调用与工具结果），用来检验网关对真实历史的回放。" : "这是该任务的第一个请求（系统提示、全部工具定义、初始用户消息）。"}
  来源：评测目录 ${name}${provenanceModel}，录制日期 ${capturedAt}，上游响应 ${r.status}。
protocols: [${proto}]
oracle: [shape, baseline_diff]
cost: low
mock_script: text_only
capture:
${captureLines}
raw:
  protocol: ${proto}
  path: ${JSON.stringify(r.path)}
  headers: ${JSON.stringify(headers)}
  body: ${JSON.stringify(r.request_body)}
request:
  messages: [{ role: user, content: "(replaced by raw)" }]
expect: { ok: true${isStream ? ", stream_valid: true" : ""} }
`;
    writeFileSync(join(out, `${id}.yaml`), yaml);
    n++;
  }
}
console.error(`wrote ${n} probes to ${out}`);
