#!/usr/bin/env node
// 对重复采样的 run（同一 Agent × 档位 × 场景）做分布统计：推理 tokens 的均值/标准差/中位数，
// 以及档位之间差异的排列检验 p 值（单次 run 的推理量噪声很大，不能凭一两个样本下结论）。
//   node stats.mjs <结果目录...>   （每个目录下是 run 子目录，需先跑过 analyze.mjs 生成 summary.json）
import { readFileSync, existsSync, writeFileSync } from "node:fs";
const dirs = process.argv.slice(2);
const runs = dirs.flatMap((d) => (existsSync(`${d}/summary.json`) ? JSON.parse(readFileSync(`${d}/summary.json`, "utf8")) : []));
const sum = (a) => a.reduce((n, x) => n + (typeof x === "number" ? x : 0), 0);
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sd = (a) => (a.length < 2 ? 0 : Math.sqrt(a.reduce((s, x) => s + (x - mean(a)) ** 2, 0) / (a.length - 1)));
const median = (a) => { const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
function permP(a, b, iters = 20000) {
  const obs = Math.abs(mean(a) - mean(b));
  const all = [...a, ...b];
  let ge = 0;
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < iters; i++) {
    for (let j = all.length - 1; j > 0; j--) { const k = Math.floor(rnd() * (j + 1)); [all[j], all[k]] = [all[k], all[j]]; }
    if (Math.abs(mean(all.slice(0, a.length)) - mean(all.slice(a.length))) >= obs - 1e-9) ge++;
  }
  return (ge + 1) / (iters + 1);
}
const g = {};
for (const r of runs.filter((r) => r.scenario === "math")) (g[`${r.label}|${r.agent}|${r.level}`] ??= []).push(r);
const out = [];
out.push("# thinking 档位的推理量分布（math 场景，重复采样）", "", "推理 tokens = 该次运行所有请求里上游报告的 reasoning/thinking tokens 之和。", "");
const agents = [...new Set(runs.map((r) => r.agent))];
for (const agent of agents) {
  out.push(`## ${agent}`, "", "| 档位 | n | 通过 | 推理 tokens 均值 | 标准差 | 中位数 | 最小–最大 | 线上 thinking/reasoning 字段（首个带工具请求） |", "|---|---|---|---|---|---|---|---|");
  const rows = Object.entries(g).filter(([k]) => k.split("|")[1] === agent && k.startsWith("stat") || (k.split("|")[1] === agent && k.startsWith("direct")));
  const merged = {};
  for (const [k, rs] of rows) { const lvl = k.split("|")[2]; (merged[lvl] ??= []).push(...rs); }
  const lv = Object.keys(merged);
  const vals = {};
  for (const l of lv) {
    const rs = merged[l];
    const reported = rs.filter((r) => r.requests.some((q) => typeof q.resp?.reasoning_tokens === "number"));
    const rt = reported.map((r) => sum(r.requests.map((q) => q.resp.reasoning_tokens)));
    vals[l] = rt;
    const first = rs[0].requests.find((q) => q.main) ?? rs[0].requests[0];
    const statsCell = rt.length
      ? `${mean(rt).toFixed(0)} | ${sd(rt).toFixed(0)} | ${median(rt)} | ${Math.min(...rt)}–${Math.max(...rt)}`
      : "— | — | — | —";
    out.push(`| ${l} | ${rs.length} | ${rs.filter((r) => r.check?.pass).length}/${rs.length} | ${statsCell} | \`${JSON.stringify(first?.thinking ?? {})}\` |`);
  }
  out.push("", "两两比较（均值差，排列检验 p；p<0.05 才视为样本里有可见差异）：", "");
  const pairs = [["low", "high"], ["low", "xhigh"], ["low", "max"], ["minimal", "high"], ["default", "low"], ["off", "high"], ["off", "low"], ["thinking-tokens-0", "default"], ["disable-thinking", "default"]];
  for (const [x, y] of pairs) if (vals[x]?.length > 1 && vals[y]?.length > 1) out.push(`- ${x}(n=${vals[x].length}, 均值 ${mean(vals[x]).toFixed(0)}) vs ${y}(n=${vals[y].length}, 均值 ${mean(vals[y]).toFixed(0)}): 差 ${(mean(vals[y]) - mean(vals[x])).toFixed(0)}，p=${permP(vals[x], vals[y]).toFixed(3)}`);
  out.push("");
}
writeFileSync("/dev/stdout", out.join("\n") + "\n");
