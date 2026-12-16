#!/usr/bin/env node
// gwprobe 命令行：run / baseline / mock / selfcheck / ui / list
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { capabilityCoverage, loadCapabilities, lint } from "./capabilities.ts";
import { costAllowed, loadProbes, loadTargets } from "./config.ts";
import { startMock } from "./mock/server.ts";
import { formatMTokens, formatUsd } from "./cost.ts";
import { accessEvidence, buildAuditLedger, buildTargetStats, confirmedFindings, evaluateFailGate } from "./insights.ts";
import { diffReports, loadReportInput, renderDiffMarkdown } from "./diff.ts";
import { type ReportData, worstSeverity, writeReport, writeReportViews } from "./report.ts";
import { runSelfcheck, runSuite, type SuiteEvent } from "./suite.ts";
import { type Cost, PROTOCOLS, type Probe, type Protocol } from "./types.ts";
import { discoverPacks, filterPacks, loadPlugins, packRoots } from "./packs.ts";
import { findPreset, matchPreset, PRESET_LIST } from "./presets.ts";
import { attribute, loadProfiles, type Profile, profileFromFeatures, summarizeAttribution } from "./profiles.ts";
import { collectFeatures, enrichFeatures, type FeatureVector } from "./signals.ts";
import { anthropicFields, geminiFields, geminiToolNames, openaiFields, renderProbeFile, renderToolProbeFile, unionVariants } from "./specgen.ts";
import { coverage, extractAnthropic, extractCovers, extractGemini, extractOpenAI, loadCorpus, renderSpecDiff, specDiff, type IgnoreRule } from "./spec.ts";
import { startUi } from "./ui/server.ts";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const HELP = `gwprobe — LLM 网关黑盒兼容性检测器

用法:
  gwprobe ui        [--port 7788]                           打开 Web 控制台（推荐）
  gwprobe run       --target <名[,名]> [--baseline <名> | --baseline-dir <目录>] [选项]
  gwprobe baseline  --target <名> --out <目录> [选项]       把直连原厂的结果存成基线快照
  gwprobe mock      [--port 8787] [--host 127.0.0.1] [--lenient] [--verbose]
  gwprobe selfcheck                                          起一个 mock，自比全部探针（应为零发现）
  gwprobe list
  gwprobe packs                                              列出自动发现的包（packs/*）
  gwprobe coverage  [--json]                                 能力清单 × 探针：哪些能力没有任何探针
  gwprobe lint                                               检查引用/信号/档案是否悬空
  gwprobe spec-diff --openai-sdk <types 目录> --gemini <discovery.json> --anthropic-sdk <types 目录>
                    [--check | --update] [--tier all]        官方 spec 的请求面 vs 现有探针：列出缺口
  gwprobe spec-gen  --openai-sdk <types 目录> --gemini <discovery.json> --anthropic-sdk <types 目录> [--out packs/auto]
                                                             从官方 spec 自动生成"字段接受度探针"（顶层字段 + 枚举值 + anthropic-beta 名）
  gwprobe attribute --from <结果目录> [--target <名>]        用当前档案对已保存的结果重新做来源归属（不联网）
  gwprobe render    --from <结果目录> [--out <目录>] [--reattribute]
                                                             从已有 results.json 生成客户版及带技术附录的 HTML 和 Markdown
  gwprobe diff      <before> <after> [--json] [--fail-on regression|S1|S2|S3|S4|degraded|limited|failed]
                                                             对比两次评测结果（目录或 results.json），输出回归/修复摘要
  gwprobe profile-from-run --from <结果目录> --target <名> --id <档案id> --family <来源> [--model-family <模型>]
                           [--layer gateway --minus-from <直连结果目录> [--minus-target <名>]]   只学相对直连多出来的特征 = 中间层指纹
                                                             把一次真实运行里稳定的特征固化成实测档案

通用选项:
  --targets <文件>     目标配置（默认 targets.yaml；key 放在 .env）
  --probes <目录>      探针目录（默认 probes）
  --only <id,...>      只跑这些探针（前缀匹配）
  --preset <名>        预设套件 ${PRESET_LIST.map((p) => p.id).join(" / ")}
  --group-test         对可合并的 SM Schema 探针启用先合后拆分组探测（省流）
  --protocol <p,...>   只跑这些协议：${PROTOCOLS.join(", ")}
  --max-cost <c>       zero | low | high（默认 low，含高成本的预设默认 high）
  --concurrency <n>    同时在途的运行数（默认 4；被测服务限流敏感时调低）
  --out <目录>         输出目录（默认 out/<时间戳>）
  --fail-on <阈值>     S1..S4 / core:S1..core:S4 或 compatibility 等级 degraded|limited|failed（CI 门禁）
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    targets: { type: "string", default: "targets.yaml" },
    target: { type: "string" },
    baseline: { type: "string" },
    "baseline-dir": { type: "string" },
    probes: { type: "string", default: "probes" },
    only: { type: "string" },
    preset: { type: "string" },
    "group-test": { type: "boolean", default: false },
    reattribute: { type: "boolean", default: false },
    protocol: { type: "string" },
    "max-cost": { type: "string" },
    concurrency: { type: "string" },
    out: { type: "string" },
    "fail-on": { type: "string" },
    port: { type: "string" },
    host: { type: "string", default: "127.0.0.1" },
    lenient: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
    packs: { type: "string" },
    "no-packs": { type: "string" },
    "packs-dir": { type: "string" },
    profiles: { type: "string", default: "profiles" },
    from: { type: "string" },
    openai: { type: "string" },
    "openai-sdk": { type: "string" },
    gemini: { type: "string" },
    "anthropic-sdk": { type: "string" },
    json: { type: "boolean", default: false },
    check: { type: "boolean", default: false },
    update: { type: "boolean", default: false },
    tier: { type: "string", default: "core" },
    id: { type: "string" },
    family: { type: "string" },
    "model-family": { type: "string" },
    layer: { type: "string" },
    "minus-from": { type: "string" },
    "minus-target": { type: "string" },
  },
});

// 包：自动发现；插件在探针加载之前执行（它们可能注册 $gen 生成器）
const PACKS = filterPacks(discoverPacks(packRoots(values["packs-dir"] ? values["packs-dir"].split(delimiter) : [])), values.packs, values["no-packs"]);
await loadPlugins(PACKS);
const profileDirs = () => [values.profiles!, ...PACKS.map((p) => p.profilesDir).filter((x): x is string => !!x)];
const capabilityDirs = () => ["capabilities", ...PACKS.map((p) => p.capabilitiesDir).filter((x): x is string => !!x)];

const cmd = positionals[0];
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const err = (...a: unknown[]) => console.error(...a);

const VALID_COSTS = new Set<string>(["zero", "low", "high"]);

function parseConcurrency(): number | undefined {
  if (values.concurrency === undefined) return undefined;
  const n = Number(values.concurrency);
  if (!Number.isInteger(n) || n < 1) throw new Error(`invalid --concurrency "${values.concurrency}" (expected positive integer)`);
  return n;
}

function selectProbes(): Probe[] {
  const all = loadProbes(values.probes!, PACKS);
  const preset = values.preset ? findPreset(values.preset) : undefined;
  if (values.preset && !preset) throw new Error(`unknown preset "${values.preset}" (available: ${PRESET_LIST.map((p) => p.id).join(", ")})`);
  let probes = preset ? matchPreset(values.preset!, all) : all;
  const maxCost = (values["max-cost"] ?? (preset?.allowHighCost ? "high" : "low")).trim();
  if (!VALID_COSTS.has(maxCost)) throw new Error(`invalid --max-cost "${maxCost}" (expected: zero, low, high)`);
  probes = probes.filter((p) => costAllowed(p.cost, maxCost as Cost));
  if (values.only) {
    const ids = values.only.split(",").map((s) => s.trim()).filter(Boolean);
    probes = probes.filter((p) => ids.some((id) => p.id.startsWith(id)));
  }
  return probes;
}

const protocolFilter = (): Protocol[] => {
  if (values.protocol) {
    const list = [...new Set(values.protocol.split(",").map((s) => s.trim()).filter(Boolean))];
    const bad = list.filter((p) => !(PROTOCOLS as readonly string[]).includes(p));
    if (bad.length) throw new Error(`unknown --protocol "${bad.join(", ")}" (available: ${PROTOCOLS.join(", ")})`);
    return list as Protocol[];
  }
  const preset = values.preset ? findPreset(values.preset) : undefined;
  return preset?.protocols?.length ? [...preset.protocols] : [...PROTOCOLS];
};

function progress(e: SuiteEvent) {
  if (e.type === "phase") err(`${e.phase === "baseline" ? "基线" : "目标"}: ${e.target}`);
  else if (e.type === "log") err(e.message);
  else if (e.type === "run") {
    const r = e.run;
    const status = r.skipped ? `skip (${r.skipped})` : r.turns.map((t) => t.exchange.status).join("→");
    const n = e.findings.filter((f) => f.label !== "INCONCLUSIVE").length;
    err(`  [${e.index}/${e.total}] ${r.target}/${r.protocol}  ${r.probe_id}  ${status}${n ? `  ⚠ ${n}` : ""}`);
  }
}

function finish(data: ReportData, outDir: string) {
  const { md, html, json } = writeReport(outDir, data);
  const worst = worstSeverity([...confirmedFindings(data)]);
  err(`\n报告: ${md}\n网页: ${html}\n数据: ${json}\n最严重: ${worst ?? "无"}`);
  const cost = buildAuditLedger(data).cost;
  if (cost && cost.priced_routes > 0) {
    const t = cost.tokens;
    const u = cost.usd;
    err(`费用估算: ${formatUsd(u.total_usd)} (Prompt ${formatMTokens(t.prompt)} / ${formatUsd(u.prompt_usd)}, Completions ${formatMTokens(t.completions)} / ${formatUsd(u.completions_usd)}, Cache Read ${formatMTokens(t.cache_read)} / ${formatUsd(u.cache_read_usd)}, Cache Write ${formatMTokens(t.cache_write)} / ${formatUsd(u.cache_write_usd)})`);
  }
  const failed = buildTargetStats(data).filter((s) => s.access === "failed");
  for (const stats of failed) err(`接入失败 ${stats.key} · ${accessEvidence(stats)}`);
  const failOn = values["fail-on"];
  if (failOn) {
    const gate = evaluateFailGate(data, failOn);
    if (gate.failed) {
      for (const reason of gate.reasons) err(`门禁未通过: ${reason}`);
      process.exitCode = 1;
    }
  }
}

async function cmdRun() {
  if (!values.target) throw new Error("--target is required");
  const targetNames = [...new Set(values.target.split(",").map((s) => s.trim()).filter(Boolean))];
  const data = await runSuite({
    targets: loadTargets(values.targets!),
    targetNames,
    baseline: values.baseline ? { target: values.baseline } : values["baseline-dir"] ? { dir: values["baseline-dir"] } : undefined,
    probes: selectProbes(),
    protocols: protocolFilter(),
    profiles: loadProfiles(profileDirs()),
    concurrency: parseConcurrency(),
    groupTest: values["group-test"],
    onEvent: progress,
  });
  finish(data, values.out ?? join("out", stamp()));
}

async function cmdBaseline() {
  if (!values.target || !values.out) throw new Error("--target and --out are required");
  const data = await runSuite({
    targets: loadTargets(values.targets!),
    targetNames: [values.target.trim()],
    probes: selectProbes(),
    protocols: protocolFilter(),
    concurrency: parseConcurrency(),
    groupTest: values["group-test"],
    onEvent: progress,
  });
  mkdirSync(values.out, { recursive: true, mode: 0o700 });
  for (const f of readdirSync(values.out)) if (f.endsWith(".json")) unlinkSync(join(values.out, f));
  for (const r of data.runs) writeFileSync(join(values.out, `${r.probe_id}.${r.protocol}.json`), JSON.stringify(r, null, 2), { mode: 0o600 });
  writeFileSync(join(values.out, "index.json"), JSON.stringify({ target: values.target.trim(), created: data.finished, runs: data.runs.length }, null, 2), { mode: 0o600 });
  err(`已保存 ${data.runs.length} 条基线到 ${resolve(values.out)}`);
}

async function cmdMock() {
  const m = await startMock({ port: Number(values.port ?? 8787), host: values.host, lenient: values.lenient, log: values.verbose });
  err(`gwprobe mock 上游已启动: ${m.url}
  OpenAI Chat      POST ${m.url}/v1/chat/completions
  Anthropic        POST ${m.url}/v1/messages
  OpenAI Responses POST ${m.url}/v1/responses
  上游日志         GET  ${m.url}/_mock/journal?run=<run_id>`);
}

async function cmdSelfcheck() {
  const data = await runSelfcheck(selectProbes(), protocolFilter(), progress);
  finish(data, values.out ?? join("out", `selfcheck-${stamp()}`));
  const confirmed = [...confirmedFindings(data)];
  const rawReal = data.findings.filter((f) => f.label !== "INCONCLUSIVE");
  const bad = confirmed.length > 0 || rawReal.length > 0;
  err(bad ? `\n自检失败：${confirmed.length} 条确认差异，${rawReal.length} 条原始非 INCONCLUSIVE 发现` : "\n自检通过：零发现");
  if (bad) process.exitCode = 1;
}

async function cmdUi() {
  const ui = await startUi({ port: Number(values.port ?? 7788), host: values.host, targetsFile: values.targets!, probesDir: values.probes!, outDir: values.out, packs: PACKS, profileDirs: profileDirs() });
  err(`gwprobe 控制台: ${ui.url}`);
}

function cmdList() {
  for (const p of selectProbes()) {
    console.log(`${p.id.padEnd(34)} ${p.cost.padEnd(5)} ${p.oracle.join("+").padEnd(22)} ${p.protocols.join(",")}\n    ${p.title}`);
  }
}


function cmdPacks() {
  if (!PACKS.length) return console.log("没有包。把目录放进 packs/（或设置 GWPROBE_PACKS）即可。");
  const all = loadProbes(values.probes!, PACKS);
  // 能力要一起加载：links 可以跨包引用
  const caps = loadCapabilities(capabilityDirs());
  for (const p of PACKS) {
    const n = all.filter((x) => x.pack === p.name).length;
    const nc = p.capabilitiesDir ? caps.filter((c) => c.file?.includes(`${p.capabilitiesDir}/`)).length : 0;
    const profs = p.profilesDir ? loadProfiles([p.profilesDir]).length : 0;
    console.log(`${p.name.padEnd(22)} 探针 ${String(n).padStart(3)} · 能力 ${String(nc).padStart(3)} · 档案 ${String(profs).padStart(2)}${p.plugin ? " · plugin" : ""}  ${p.description ?? ""}`);
  }
}

function cmdCoverage() {
  const caps = loadCapabilities(capabilityDirs());
  const rows = capabilityCoverage(caps, loadProbes(values.probes!, PACKS));
  if (values.json) return console.log(JSON.stringify(rows.map((r) => ({ id: r.capability.id, vendor: r.capability.vendor, since: r.capability.since, state: r.state, probes: r.probes })), null, 1));
  const by = new Map<string, typeof rows>();
  for (const r of rows) (by.get(r.capability.vendor) ?? by.set(r.capability.vendor, []).get(r.capability.vendor)!).push(r);
  for (const [vendor, rs] of by) {
    const cov = rs.filter((r) => r.state === "covered").length;
    const acc = rs.filter((r) => r.state === "accept_only").length;
    const nt = rs.filter((r) => r.state === "not_testable").length;
    console.log(`\n${vendor}: ${cov}/${rs.length - nt} 有语义探针 · ${acc} 只有接受度探针 · ${rs.length - nt - cov - acc} 没有探针${nt ? `（${nt} 项标记为不可测）` : ""}`);
    for (const r of rs.filter((r) => r.state === "uncovered")) console.log(`  ✘ ${r.capability.id.padEnd(46)} ${(r.capability.since ?? "").slice(0, 30).padEnd(30)} ${r.capability.title ?? ""}`);
    for (const r of rs.filter((r) => r.state === "accept_only")) console.log(`  ◐ ${r.capability.id.padEnd(46)} ${r.capability.semantic_blocked ? `缺前提：${r.capability.semantic_blocked}` : "（还没写语义探针）"}`);
  }
  if (!caps.length) console.log("没有能力清单（capabilities/*.yaml）。");
}

function cmdLint() {
  const issues = lint(loadProbes(values.probes!, PACKS), loadCapabilities(capabilityDirs()), loadProfiles(profileDirs()));
  for (const i of issues) console.log(`${i.level === "error" ? "错误" : "警告"}  ${i.where}: ${i.message}`);
  const errors = issues.filter((i) => i.level === "error").length;
  console.log(`\n${errors} 个错误，${issues.length - errors} 个警告`);
  if (errors) process.exitCode = 1;
}

function cmdSpecDiff() {
  const rows = [];
  const probeDirs = [values.probes!, ...PACKS.map((p) => p.probesDir).filter((x): x is string => !!x)];
  const corpus = loadCorpus([...probeDirs, "src/protocols"]);
  const exactKeys = extractCovers(probeDirs);
  if (values.openai) rows.push(...coverage(extractOpenAI(values.openai), corpus, exactKeys));
  if (values["openai-sdk"]) {
    const T = values["openai-sdk"];
    rows.push(...coverage(extractAnthropic([T, join(T, "shared_params"), join(T, "chat")], ["CompletionCreateParamsBase"], "openai"), corpus, exactKeys));
    rows.push(...coverage(extractAnthropic([T, join(T, "shared_params"), join(T, "responses")], ["ResponseCreateParamsBase"], "openai"), corpus, exactKeys));
  }
  if (values.gemini) rows.push(...coverage(extractGemini(values.gemini), corpus, exactKeys));
  if (values["anthropic-sdk"]) {
    const T = values["anthropic-sdk"];
    // GA 与 beta 两套类型；beta 目录里的同名结构覆盖 GA 的
    const ga = coverage(extractAnthropic([T], ["MessageCreateParamsBase"]), corpus, exactKeys);
    const beta = coverage(extractAnthropic([T, join(T, "beta")], ["MessageCreateParamsBase"]), corpus, exactKeys);
    const seen = new Set(beta.map((r) => `${r.owner}.${r.name}.${r.field}`));
    rows.push(...beta, ...ga.filter((r) => !seen.has(`${r.owner}.${r.name}.${r.field}`)));
  }
  if (!rows.length) throw new Error("spec-diff 需要 --openai / --openai-sdk / --gemini / --anthropic-sdk 至少一个");
  const ignoreFile = "spec_ignore.yaml";
  const ignore: IgnoreRule[] = existsSync(ignoreFile) ? (parseYaml(readFileSync(ignoreFile, "utf8"))?.ignore ?? []) : [];
  const d = specDiff(rows, ignore);
  const dir = values.out ?? join("out", "spec-diff");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "spec-diff.json"), JSON.stringify(d, null, 1));
  writeFileSync(join(dir, "spec-diff.md"), renderSpecDiff(d, { tier: values.tier === "all" ? "all" : "core" }));
  const core = d.uncovered.filter((r) => r.tier === "core");
  err(`未覆盖叶子：核心 ${core.length}，扩展 ${d.uncovered.length - core.length}；报告 ${join(dir, "spec-diff.md")}`);
  // CI 门禁：与已提交的快照相比出现"新的"核心缺口（= 厂商新增了请求面而我们没跟上）
  const snap = "spec_baseline.json";
  const keys = [...new Set(core.map((r) => r.key))].sort();
  if (values.update) {
    writeFileSync(snap, JSON.stringify({ generated: d.generated, uncovered_core: keys }, null, 1));
    err(`已更新 ${snap}（${keys.length} 项已知缺口）`);
  } else if (values.check) {
    const known = new Set<string>(existsSync(snap) ? JSON.parse(readFileSync(snap, "utf8")).uncovered_core : []);
    const fresh = keys.filter((k) => !known.has(k));
    if (fresh.length) {
      err(`出现 ${fresh.length} 个新的未覆盖请求面（相对 ${snap}）：\n  ${fresh.slice(0, 40).join("\n  ")}`);
      process.exitCode = 1;
    } else err("没有新增缺口");
  }
}

function cmdSpecGen() {
  const out = values.out ?? join("packs", "auto");
  const dir = join(out, "probes");
  mkdirSync(dir, { recursive: true });
  const put = (name: string, text: string, n: number) => {
    writeFileSync(join(dir, name), text);
    err(`  ${name}: ${n} 个探针`);
  };
  writeFileSync(join(out, "pack.yaml"), stringifyYaml({ name: "auto", vendor: "generic", description: "由 spec-gen 从官方 spec 自动生成的字段接受度探针（重新生成会覆盖）" }));
  if (values.openai) {
    for (const [file, ep, proto, prefix] of [["openai-chat.yaml", "/chat/completions", "openai_chat", "oai-chat"], ["openai-responses.yaml", "/responses", "openai_responses", "oai-resp"]] as const) {
      const fields = openaiFields(values.openai, ep);
      put(file, renderProbeFile({ prefix, protocol: proto, vendor: "openai", spec: `${values.openai} ${ep}`, fields }), fields.length);
    }
  }
  if (values["openai-sdk"]) {
    const T = values["openai-sdk"];
    for (const [file, dirs, root, proto, prefix] of [["openai-sdk-chat.yaml", [T, join(T, "shared_params"), join(T, "chat")], "CompletionCreateParamsBase", "openai_chat", "oai-sdk-chat"], ["openai-sdk-responses.yaml", [T, join(T, "shared_params"), join(T, "responses")], "ResponseCreateParamsBase", "openai_responses", "oai-sdk-resp"]] as const) {
      const { fields } = anthropicFields([...dirs], root);
      put(file, renderProbeFile({ prefix, protocol: proto, vendor: "openai", spec: `${T} ${root}`, fields }), fields.length);
    }
    const tools = unionVariants([T, join(T, "shared_params"), join(T, "responses")], "ToolParam").filter((t) => t.value.type !== "function");
    put("openai-tools.yaml", renderToolProbeFile({ prefix: "oai-resp", protocol: "openai_responses", spec: `${T} ToolParam`, tools: tools.map((t) => ({ key: String(t.value.type), tool: t.value })) }), tools.length);
  }
  if (values.gemini) {
    const fields = geminiFields(values.gemini);
    put("gemini-generate.yaml", renderProbeFile({ prefix: "gem", protocol: "gemini_generate", vendor: "gemini", spec: values.gemini, fields }), fields.length);
    const names = geminiToolNames(values.gemini);
    put("gemini-tools.yaml", renderToolProbeFile({ prefix: "gem", protocol: "gemini_generate", spec: `${values.gemini} Tool`, tools: names.map((n) => ({ key: n, tool: { [n]: {} } })) }), names.length);
  }
  if (values["anthropic-sdk"]) {
    const T = values["anthropic-sdk"];
    const { fields, betas } = anthropicFields([T, join(T, "beta")]);
    put("anthropic-messages.yaml", renderProbeFile({ prefix: "ant", protocol: "anthropic_messages", vendor: "anthropic", spec: `${T} MessageCreateParams`, fields, note: "beta 字段可能需要对应的 anthropic-beta 头才会被官方接受。" }), fields.length);
    const tv = unionVariants([T, join(T, "beta")], "BetaToolUnionParam");
    put("anthropic-tools.yaml", renderToolProbeFile({ prefix: "ant", protocol: "anthropic_messages", spec: `${T} BetaToolUnionParam`, tools: tv.map((t) => ({ key: String(t.value.type), tool: t.value })), note: "多数服务端工具需要对应的 anthropic-beta 头才会被官方接受。" }), tv.length);
    const hdr = betas.map((b) => ({ path: "header:anthropic-beta", value: b, variant: b }));
    put("anthropic-beta-headers.yaml", renderProbeFile({ prefix: "ant-beta", protocol: "anthropic_messages", vendor: "anthropic", spec: `${T} AnthropicBetaParam`, fields: hdr, note: "每个已知的 beta 头名一个探针：看目标是转发、剥掉还是拒绝。" }), hdr.length);
  }
}

function loadResults(dir: string): ReportData {
  const f = existsSync(join(dir, "results.json")) ? join(dir, "results.json") : dir;
  return JSON.parse(readFileSync(f, "utf8")) as ReportData;
}
const featuresOf = (data: ReportData, target: string): FeatureVector => {
  const f = data.features?.[target];
  if (!f) throw new Error(`结果里没有目标 ${target} 的特征向量（可用：${Object.keys(data.features ?? {}).join(", ") || "无"}）`);
  const fv: FeatureVector = new Map();
  for (const [k, v] of Object.entries(f)) fv.set(k, v as { value: any; probes: string[] }[]);
  return enrichFeatures(fv);
};

function cmdAttribute() {
  if (!values.from) throw new Error("--from <结果目录> is required");
  const data = loadResults(values.from);
  const profiles = loadProfiles(profileDirs());
  const targets = values.target ? values.target.split(",") : Object.keys(data.features ?? {});
  for (const t of targets) {
    const a = summarizeAttribution(attribute(profiles, featuresOf(data, t)));
    console.log(`\n== ${t}`);
    if (!a.best && a.closest) console.log(`不认识这个来源：最接近 ${a.closest.id}（支持 ${(a.closest.support * 100).toFixed(0)}%，覆盖 ${(a.closest.coverage * 100).toFixed(0)}%），未达命名门槛`);
    else console.log(a.best ? `最可能: ${a.best.title} [${a.best.family}${a.best.model_family ? "/" + a.best.model_family : ""}]  置信度 ${a.confidence}  支持度 ${(a.best.support * 100).toFixed(0)}%  覆盖率 ${(a.best.coverage * 100).toFixed(0)}%` : "没有任何档案得到支持");
    for (const r of a.ranked.slice(0, 6)) console.log(`  ${r.id.padEnd(30)} 得分 ${r.score.toFixed(1).padStart(6)}  支持 ${(r.support * 100).toFixed(0).padStart(3)}%  覆盖 ${(r.coverage * 100).toFixed(0).padStart(3)}%${r.excluded ? "  排除: " + r.excluded.slice(0, 60) : ""}`);
    for (const n of a.notes) console.log(`  ⚠ ${n}`);
    if (a.by_model_family.length) console.log(`  模型家族: ${a.by_model_family.map((m) => `${m.model_family} ${m.score.toFixed(1)}`).join(" · ")}`);
    if (profiles.some((p) => p.layer === "gateway")) {
      const g = summarizeAttribution(attribute(profiles, featuresOf(data, t), "gateway"));
      console.log(g.best ? `  中间层: ${g.best.title}  置信度 ${g.confidence}  支持度 ${(g.best.support * 100).toFixed(0)}%  覆盖率 ${(g.best.coverage * 100).toFixed(0)}%` : `  中间层: 没有已知的中间层匹配${g.closest ? `（最接近 ${g.closest.id}，支持 ${(g.closest.support * 100).toFixed(0)}%）` : ""}`);
      for (const h of g.behavioral_hints ?? []) console.log(`  ⚠ 剥头行为线索: 疑似 ${h.title}（${h.signals.join(", ")}）`);
    }
  }
}

/** 多个目标取交集：只保留在每个目标里都出现的特征——跨路由 / 跨协议都稳定的才是来源自己的指纹。
 *  响应头名先在各目标内取并集（Content-Length 之类每次不同），再跨目标取交集。 */
function intersect(fvs: FeatureVector[]): FeatureVector {
  if (fvs.length === 1) return fvs[0]!;
  const namesOf = (f: FeatureVector) => new Set<string>([...f.entries()].filter(([k]) => /\.hdr\.names$/.test(k)).flatMap(([, evs]) => evs.flatMap((e) => (e.value as string[]) ?? [])));
  const common = [...namesOf(fvs[0]!)].filter((n) => fvs.slice(1).every((f) => namesOf(f).has(n))).sort();
  const out: FeatureVector = new Map();
  for (const [k, evs] of fvs[0]!) {
    if (/\.hdr\.names$/.test(k)) continue;
    const others = fvs.slice(1).map((f) => f.get(k));
    if (others.every((o) => o && JSON.stringify(o.map((e) => e.value).sort()) === JSON.stringify(evs.map((e) => e.value).sort()))) out.set(k, evs);
  }
  out.set("all.hdr.names", [{ value: common, probes: ["(intersection)"] }]);
  return out;
}

function cmdProfileFromRun() {
  if (!values.from || !values.target || !values.id || !values.family) throw new Error("--from --target --id --family are required");
  const data = loadResults(values.from);
  const targets = values.target.split(",");
  const minus = values["minus-from"] ? featuresOf(loadResults(values["minus-from"]), values["minus-target"] ?? targets[0]!) : undefined;
  const profile: Profile = profileFromFeatures(
    intersect(targets.map((t) => featuresOf(data, t))),
    {
      id: values.id,
      family: values.family,
      model_family: values["model-family"],
      layer: values.layer === "gateway" ? "gateway" : undefined,
      notes: `learned from target "${values.target}" at ${data.finished}${minus ? `, minus the baseline "${values["minus-target"] ?? targets[0]}"` : ""}`,
    },
    minus,
  );
  const dir = join(values.profiles!, "measured");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${values.id}.yaml`);
  const { file: _f, ...plain } = profile;
  writeFileSync(file, stringifyYaml(plain));
  err(`已写入 ${file}（${profile.rules.length} 条实测规则）`);
}

function cmdRender() {
  if (!values.from) throw new Error("--from <结果目录> is required");
  const data = loadResults(values.from);
  if (values.reattribute) {
    const profiles = loadProfiles(profileDirs());
    const attribution: NonNullable<ReportData["attribution"]> = {};
    const gateway: NonNullable<ReportData["gateway"]> = {};
    for (const t of data.targets ?? Object.keys(data.features ?? {})) {
      if (!data.features?.[t]) continue;
      const fv = featuresOf(data, t);
      if (profiles.some((p) => (p.layer ?? "upstream") === "upstream")) attribution[t] = summarizeAttribution(attribute(profiles, fv));
      if (profiles.some((p) => p.layer === "gateway")) gateway[t] = summarizeAttribution(attribute(profiles, fv, "gateway"));
    }
    if (Object.keys(attribution).length) data.attribution = attribution;
    if (Object.keys(gateway).length) data.gateway = gateway;
  }
  if (values.out) {
    finish(data, values.out);
    return;
  }
  const dir = existsSync(join(values.from, "results.json")) ? values.from : resolve(values.from, "..");
  const { customer, md, html } = writeReportViews(dir, data);
  err(`\n客户版 ${customer}\n技术报告 ${md}\n技术网页 ${html}`);
}

function cmdDiff() {
  const beforePath = positionals[1];
  const afterPath = positionals[2];
  if (!beforePath || !afterPath) throw new Error("用法: gwprobe diff <before> <after> [--json] [--fail-on regression|S1|...|limited]");
  const before = loadReportInput(beforePath);
  const after = loadReportInput(afterPath);
  const diff = diffReports(before, after);
  console.log(values.json ? JSON.stringify(diff, null, 2) : renderDiffMarkdown(diff));
  const failOn = values["fail-on"];
  if (failOn) {
    if (failOn.toLowerCase() === "regression") {
      if (diff.regressed_routes > 0 || diff.regressed_probes.length > 0) process.exitCode = 1;
    } else {
      const gate = evaluateFailGate(after, failOn);
      if (gate.failed) {
        for (const reason of gate.reasons) err(`门禁未通过: ${reason}`);
        process.exitCode = 1;
      }
    }
  }
}

const COMMANDS: Record<string, () => unknown> = {
  packs: cmdPacks,
  coverage: cmdCoverage,
  lint: cmdLint,
  "spec-diff": cmdSpecDiff,
  "spec-gen": cmdSpecGen,
  attribute: cmdAttribute,
  render: cmdRender,
  diff: cmdDiff,
  "profile-from-run": cmdProfileFromRun,
  run: cmdRun,
  baseline: cmdBaseline,
  mock: cmdMock,
  selfcheck: cmdSelfcheck,
  ui: cmdUi,
  list: cmdList,
};

if (values.help || !cmd || !COMMANDS[cmd]) {
  console.log(HELP);
  process.exitCode = cmd && !values.help ? 2 : 0;
} else {
  Promise.resolve(COMMANDS[cmd]()).catch((e) => {
    err(`错误: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
  });
}
