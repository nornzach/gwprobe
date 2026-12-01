// 时序预言机（假流式检测）、分词器差值锚点、去过拟合归属、Python TypedDict 继承、根因聚类与 HTML 报告测试。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lint, loadCapabilities } from "../src/capabilities.ts";
import { loadProbes } from "../src/config.ts";
import { buildAgentReadiness, buildCredibility, buildEvidenceBreakdown, buildLimitsComparison, buildTargetStats, clusterFindings, wilsonCI } from "../src/insights.ts";
import { evaluate } from "../src/oracle.ts";
import { reviewProbe } from "../src/probe_assessment.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import { startMock } from "../src/mock/server.ts";
import { discoverPacks } from "../src/packs.ts";
import { findPreset, matchPreset } from "../src/presets.ts";
import { probeLayer } from "../src/probe_policy.ts";
import { attribute, loadProfiles, profileFromFeatures } from "../src/profiles.ts";
import { renderHtml, renderMarkdown, type ReportData } from "../src/report.ts";
import { collectFeatures, enrichFeatures, normalizeMessage, type FeatureVector } from "../src/signals.ts";
import { extractAnthropic } from "../src/spec.ts";
import { runSuite } from "../src/suite.ts";
import { PROTOCOLS, type Obj, type Probe, type ProbeRun, type Protocol, type Target } from "../src/types.ts";
import { startNaughtyGateway } from "./helpers/naughty_gateway.ts";
import { PROBES, describeFindings, has, mockTarget, probeOnce } from "./helpers/suite.ts";

test("timing oracle: real streaming passes while buffered fake streaming triggers S2 STREAM_BUFFERED", async () => {
  const m = await startMock({ port: 0, streamDelayMs: 45 });
  const gw = await startNaughtyGateway(m.url, { bufferStreamMs: 350 });
  try {
    const clean = await probeOnce(mockTarget("direct", m.url, m.url), "D3-stream-pacing", "openai_chat");
    assert.equal(clean.findings.length, 0, describeFindings(clean.findings));
    const timing = clean.run.turns[0]?.ir.stream?.timing;
    assert.ok(timing && timing.content_chunks >= 4 && timing.span_ms >= 150 && timing.span_ratio > 0.3, JSON.stringify(timing));

    const buffered = await probeOnce(mockTarget("buffered-gw", gw.url, m.url), "D3-stream-pacing", "openai_chat");
    assert.ok(has(buffered.findings, "STREAM_BUFFERED", "buffered/fake streaming"), describeFindings(buffered.findings));
  } finally {
    await gw.close();
    await m.close();
  }
});

test("delta token anchors stay invariant under gateway system-prompt injection", async () => {
  const m = await startMock({ port: 0 });
  const gw = await startNaughtyGateway(m.url, { injectSystem: true });
  try {
    const allProbes = loadProbes("probes", discoverPacks(["packs"]));
    const anchors = allProbes.filter((p) => p.id.startsWith("ID-tok-anchor-"));
    assert.equal(anchors.length, 4);
    const tDirect: Target = mockTarget("direct", m.url, m.url);
    const tInjected: Target = mockTarget("injected", gw.url, m.url);
    const d1 = await runSuite({ targets: { direct: tDirect }, targetNames: ["direct"], probes: anchors, protocols: ["openai_chat"] });
    const d2 = await runSuite({ targets: { injected: tInjected }, targetNames: ["injected"], probes: anchors, protocols: ["openai_chat"] });
    const f1 = d1.features!.direct!;
    const f2 = d2.features!.injected!;
    const b1 = Number(f1["anchor.tok.openai_chat.base"]![0]!.value);
    const b2 = Number(f2["anchor.tok.openai_chat.base"]![0]!.value);
    assert.ok(b2 - b1 >= 5, `expected injected system prompt to inflate raw tokens (${b1} -> ${b2})`);
    for (const k of ["digits", "code", "unicode"]) {
      const v1 = Number(f1[`anchor.tok_delta.${k}`]![0]!.value);
      const v2 = Number(f2[`anchor.tok_delta.${k}`]![0]!.value);
      assert.ok(Math.abs(v1 - v2) <= 1, `${k}: delta shifted too much (${v1} vs ${v2})`);
    }
    // profileFromFeatures 只学跨协议去重后的 anchor.tok_delta.<k>，不学绝对 token 数且 lint 零警告
    const prof = profileFromFeatures(collectFeatures(d1.runs), { id: "tok-test", family: "tok" });
    assert.ok(prof.rules.some((r) => r.signal.startsWith("anchor.tok_delta.")), "should learn anchor.tok_delta.*");
    assert.ok(!prof.rules.some((r) => r.signal.startsWith("anchor.tok.")), "should skip raw anchor.tok.*");
    const packs = discoverPacks(["packs"]);
    const caps = loadCapabilities(["capabilities", ...packs.map((p) => p.capabilitiesDir!).filter(Boolean)]);
    assert.deepEqual(lint(allProbes, caps, [prof]), []);
  } finally {
    await gw.close();
    await m.close();
  }
});

test("attribution & profileFromFeatures: anti-overfitting, header-stripped wrapper detection, and litellm offline recognition", () => {
  const n = normalizeMessage("Failed at line 1 column 148 (request_id: 9bb95af3-556f-4395-9c05-82991b4f56f1)");
  assert.match(n, /at line <n> column <n>/);
  assert.doesNotMatch(n, /request_id/);

  // 瞬态 CDN 头与 AUTO-* 重复报错不应被学习
  const fv: FeatureVector = new Map([
    ["openai_chat.hdr.x-amz-cf-pop", [{ value: "LAX53-P6", probes: ["p1"] }]],
    ["openai_chat.hdr.via", [{ value: "1.1 abc", probes: ["p1"] }]],
    ["openai_chat.hdr.names", [{ value: ["content-type", "x-amz-cf-pop", "via", "x-litellm-version"], probes: ["p1"] }]],
    ["openai_chat.err.message.AUTO-a", [{ value: "unknown variant `a`", probes: ["AUTO-a"] }]],
    ["openai_chat.err.message.ID-1", [{ value: "Invalid temperature value at line 1 column 20 (request_id: 11111111-1111-1111-1111-111111111111)", probes: ["ID-1"] }]],
    ["openai_chat.err.message.ID-2", [{ value: "Invalid temperature value at line 1 column 99", probes: ["ID-2"] }]],
  ]);
  const prof = profileFromFeatures(fv, { id: "t", family: "t" });
  assert.ok(!prof.rules.some((r) => /via|AUTO-a/.test(r.signal) || (r.signal.includes("x-amz-cf-pop") && r.op === "eq")));
  assert.equal(prof.rules.filter((r) => r.signal.includes(".err.message.")).length, 1, "duplicate error phrase should collapse to 1 rule");

  // 用真实 litellm 数据离线测试：1) 正常识别 deepseek-direct >= 60%；2) 剥掉所有 x-litellm-* 头后仍能靠 err.wrapper 识别 gateway-litellm
  const packs = discoverPacks(["packs"]);
  const profiles = loadProfiles(["profiles", ...packs.map((p) => p.profilesDir!).filter(Boolean)]);
  const litellm = JSON.parse(readFileSync("examples/results/litellm/results.json", "utf8")) as ReportData;
  for (const t of ["litellm-oai", "litellm-anth"]) {
    const tfv = enrichFeatures(new Map(Object.entries(litellm.features![t]!)) as FeatureVector);
    const up = attribute(profiles, tfv, "upstream");
    assert.equal(up.best?.profile.id, "deepseek-direct", `${t} support=${up.closest?.support}`);
    assert.ok(up.best!.support >= 0.75);

    // 模拟反代剥掉全部 x-litellm-* 响应头
    const stripped: FeatureVector = new Map();
    for (const [k, v] of tfv) {
      if (k.includes("x-litellm")) continue;
      if (k.endsWith(".hdr.names")) {
        stripped.set(
          k,
          v.map((e) => ({ ...e, value: (e.value as string[]).filter((h) => !h.startsWith("x-litellm")) })),
        );
      } else stripped.set(k, v);
    }
    const gwAttr = attribute(profiles, stripped, "gateway");
    assert.ok(gwAttr.ranked.find((r) => r.profile.id === "gateway-litellm")?.matched.some((m) => m.rule.signal === "*.err.wrapper"));
    assert.ok(gwAttr.behavioral_hints?.some((bh) => bh.id === "gateway-litellm"), "stripped headers should produce behavioral_hints");
  }
  // 负对照：直连 deepseek 不得误触发任何 gateway behavioral_hints
  const ds = JSON.parse(readFileSync("examples/results/deepseek-direct/results.json", "utf8")) as ReportData;
  const dsFv = enrichFeatures(new Map(Object.entries(ds.features!.deepseek!)) as FeatureVector);
  const dsGw = attribute(profiles, dsFv, "gateway");
  assert.equal(dsGw.best, undefined);
  assert.equal(dsGw.behavioral_hints, undefined);
});

test("spec.ts: Python TypedDict extractor expands inherited base class fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "gwprobe-py-"));
  try {
    writeFileSync(
      join(dir, "types.py"),
      `
class BaseParams(TypedDict, total=False):
    inherited_field: str
    mode: Literal["fast", "accurate"]

class ChildParams(BaseParams):
    own_field: int
`,
    );
    const leaves = extractAnthropic([dir], ["ChildParams"]);
    const keys = new Set(leaves.map((l) => `${l.owner}.${l.kind === "enum" ? `${l.field}=${l.name}` : l.name}`));
    assert.ok(keys.has("ChildParams.own_field"));
    assert.ok(keys.has("BaseParams.inherited_field"));
    assert.ok(keys.has("BaseParams.mode=fast"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("insights, presets & report rendering: clusters findings cleanly and renders valid HTML with SVG", () => {
  const litellm = JSON.parse(readFileSync("examples/results/litellm/results.json", "utf8")) as ReportData;
  const clusters = clusterFindings(litellm);
  const tiers = buildEvidenceBreakdown(litellm), realCount = Object.values(tiers).reduce((sum, t) => sum + t.total, 0);
  assert.equal(realCount, 0, "legacy status-only records cannot substantiate their original discrepancy labels");
  assert.equal(clusters.reduce((n, g) => n + g.count, 0), realCount, "each confirmed finding belongs to exactly one evidence tier and one cluster");

  const readiness = buildAgentReadiness(litellm);
  assert.ok(readiness.length >= 4);
  const cred = buildCredibility(litellm);
  assert.equal(cred.total_runs, litellm.runs.length);
  const limits = buildLimitsComparison(litellm);
  assert.ok(limits.some((r) => r.differs), "litellm-oai vs litellm-anth should highlight limit differences");
  const stats = buildTargetStats(litellm);
  for (const s of stats) {
    const sum = s.passed + s.rejected_ok + s.rejected_unverified + s.runs_s1 + s.runs_s2 + s.runs_s3 + s.runs_s4 + s.runs_inconclusive + s.network_errors;
    assert.equal(sum, s.executed, `${s.key}: mutually exclusive run buckets must sum to executed`);
    assert.equal(Object.values(s.verdicts).reduce((a, b) => a + b, 0), s.total_runs);
    assert.equal(s.scored_runs, s.verdicts.pass + s.verdicts.expected + s.verdicts.difference);
  }

  const md = renderMarkdown(litellm);
  assert.match(md, /## 总体结论[\s\S]*## 技术附录[\s\S]*customer\.html#review\?executed=1/);
  assert.doesNotMatch(md, /litellm-oai\/openai_chat/);

  const html = renderHtml(litellm);
  assert.match(html, /^<!doctype html>/i);
  assert.equal([...html.matchAll(/id="review"/g)].length, 1);
  assert.ok(!html.includes("https://cdn."), "HTML report must have zero external CDN dependencies");
  assert.ok(!html.includes("data-curl="), "offline report must keep request replay in the desktop evidence view");
  for (const r of limits) assert.ok(html.includes(r.probe_id), `HTML limits chart missing ${r.probe_id}`);

  const quick = matchPreset("quick", PROBES);
  assert.ok(quick.length >= 15 && quick.length <= 25);
  assert.deepEqual(findPreset("agent:claude")?.protocols, ["anthropic_messages"]);
  const bounds = matchPreset("boundaries", PROBES);
  assert.ok(bounds.every((p) => !!p.limit || p.id.startsWith("LIM-")));
  assert.ok(PROTOCOLS.length === 4);
});

test("compatibility presets cover full round trips, platform separation, field acceptance, and high-cost checks at the chosen scope", () => {
  const catalog = loadProbes("probes", discoverPacks(["packs"]));
  const regular = matchPreset("compatibility", catalog);
  const compatFull = matchPreset("compatibility-full", catalog);
  for (const protocol of PROTOCOLS) {
    const ids = new Set(regular.filter((p) => p.protocols.includes(protocol) && !p.mock_only).map((p) => p.id));
    for (const id of ["A1-single-tool-roundtrip", "D1-stream-tool-call", "E4-json-schema-output", "F1-invalid-key", "G3-parallel-reverse-results"]) {
      assert.ok(ids.has(id), `${id} is missing for ${protocol}`);
    }
  }
  assert.ok(regular.every((p) => probeLayer(p) === "core" && !p.mock_only && !/^(?:K-|KR-)/.test(p.id)));
  assert.ok(regular.some((p) => p.id === "P12-cache-control-effective"));
  assert.ok(regular.some((p) => p.id === "E4b-json-schema-nested-nullable"));
  assert.ok(!compatFull.some((p) => p.pack === "auto" || p.pack === "identity" || p.cost === "high" || p.limit || p.scope === "platform" || p.mock_only || /^(?:K-|KR-)/.test(p.id)));
  for (const platformId of ["T1-web-search-stream", "CAP-ant-computer-use", "CAP-ant-code-execution", "CAP-oai-code-interpreter", "CAP-gem-google-maps"]) {
    assert.ok(!regular.some((p) => p.id === platformId), `${platformId} must not be in compatibility preset`);
    assert.ok(!compatFull.some((p) => p.id === platformId), `${platformId} must not be in compatibility-full preset`);
  }

  const agentCursor = matchPreset("agent:cursor", catalog);
  for (const id of ["G9-replay-cursor", "G9b-cursor-parallel-tools", "G9c-cursor-json-schema"]) {
    assert.ok(agentCursor.some((p) => p.id === id), `${id} is missing from agent:cursor`);
  }
  const agentAll = matchPreset("agent:all", catalog);
  assert.ok(agentAll.some((p) => p.id.startsWith("K-")));
  assert.ok(agentAll.some((p) => p.id.startsWith("KR-")));
  assert.ok(agentAll.some((p) => p.id === "G7b-claude-code-parallel-tools"));

  for (const presetId of ["agent:claude", "agent:codex", "agent:opencode", "agent:pi"]) {
    const set = matchPreset(presetId, catalog);
    assert.ok(set.some((p) => (p.agent?.then?.length ?? 0) > 0), `${presetId} missing multi-turn (agent.then) probe`);
    assert.ok(set.some((p) => (p.expect_first?.tool_calls_min ?? 0) >= 2 || (p.expect?.tool_calls_min ?? 0) >= 2), `${presetId} missing parallel multi-tool probe`);
    assert.ok(set.some((p) => !!p.compare), `${presetId} missing thinking level compare probe`);
  }

  for (const boundId of [
    "P12-cache-control-effective", "P12c-cache-control-over-limit",
    "P13b-temperature-out-of-range", "P14b-top-p-out-of-range",
    "P15-top-k-valid-one", "P15b-top-k-out-of-range",
    "P1b-stop-multi-valid", "P1c-stop-over-limit",
    "E4b-json-schema-nested-nullable", "E1b-strict-missing-required",
  ]) {
    assert.ok(compatFull.some((p) => p.id === boundId), `${boundId} is missing from compatibility-full preset`);
  }

  const platform = matchPreset("platform", catalog);
  for (const platformId of ["T1-web-search-stream", "CAP-ant-computer-use", "CAP-ant-code-execution", "CAP-oai-code-interpreter", "CAP-gem-google-maps"]) {
    assert.ok(platform.some((p) => p.id === platformId), `${platformId} is missing from platform preset`);
  }
  assert.ok(!platform.some((p) => p.id === "A1-single-tool-roundtrip"));

  const fields = matchPreset("fields", catalog);
  for (const protocol of PROTOCOLS) assert.ok(fields.some((p) => p.protocols.includes(protocol) && p.covers?.length));
  assert.ok(!fields.some((p) => p.id === "A1-single-tool-roundtrip"));

  const full = matchPreset("all", catalog);
  assert.equal(full.length, catalog.length);
  assert.ok(full.some((p) => p.pack === "auto" && p.covers?.length));
  assert.ok(full.some((p) => p.mock_only));
  assert.ok(full.some((p) => p.id === "LIM-images-count" && p.cost === "high"));
});

test("statistics and replay readiness use evidenced cases, not old severities or experimental client variants", () => {
  const protocol = "openai_chat", q = ADAPTERS[protocol], b = { model: "test", messages: [{ role: "user", content: "hello" }] };
  const ok = { choices: [{ message: { role: "assistant", content: "OK" }, index: 0, finish_reason: "stop" }] };
  const err = { error: { type: "invalid_request_error", message: "invalid", code: null, param: null } };
  const def = (id: string, opts: Partial<Probe> = {}): Probe => ({ id, group: "test", title: id, protocols: [protocol], cost: "low", oracle: ["shape"], request: { messages: [] }, ...opts });
  const probes = [def("basic"), def("bad-role", { capability: "identity.error_wording" }), def("CAP-oai-logprobs", { expect: { ok: true } }), def("AUTO-fixture"), def("K-OC3-dialect"), def("KR-opencode-one", { raw: { protocol, body: b } }), def("unknown-route"), def("duplicate")];
  const runs: ProbeRun[] = [];
  const add = (index: number, sent: Obj, status: number, json: Obj) => runs.push({ probe_id: probes[index].id, target: "t", model: "test", protocol, run_id: String(index), sent_bodies: [sent], notes: [], turns: [{ exchange: { url: "https://example.test/v1/chat/completions", request_headers: {}, request_body: sent, status, headers: { "content-type": "application/json" }, json, raw: "", latency_ms: 3, ttfb_ms: 1 }, ir: q.parse(status, json) }] });
  add(0, b, 200, ok); add(1, { ...b, messages: [{ role: "wizard", content: "x" }] }, 400, err);
  add(2, { ...b, logprobs: true }, 400, err); add(3, { ...b, top_logprobs: 5 }, 400, err);
  add(4, { ...b, thinking: "none" }, 400, err); add(5, b, 200, ok); add(6, b, 404, {});
  const call = { type: "function", id: "opaque", function: { name: "run", arguments: "{}" } };
  add(7, b, 200, { choices: [{ message: { role: "assistant", tool_calls: [call, call] }, index: 0, finish_reason: "tool_calls" }] });
  const data: ReportData = { started: "", finished: "", targets: ["t"], probes, runs, fingerprints: {}, findings: runs.slice(1, 5).map(r => ({ probe_id: r.probe_id, target: "t", protocol, label: "REJECT_FLIP", severity: "S1", message: "expected success, got HTTP 400" })) };
  const [s] = buildTargetStats(data);
  assert.deepEqual(s.verdicts, { pass: 2, difference: 1, expected: 1, optional: 1, observation: 1, setup: 1, unverified: 0, access: 1, skipped: 0 });
  assert.equal(s.scored_runs, 4); assert.equal(s.pass_rate, 3 / 4); assert.deepEqual(s.pass_rate_ci, wilsonCI(3, 4));
  assert.equal(s.s1, 0); assert.equal(s.s2, 1); assert.equal(s.generated, 3); assert.equal(s.latency_samples, 3);
  const agent = buildAgentReadiness(data, [s]).find(a => a.agent === "opencode")!;
  assert.equal(agent.tested_probes, 1); assert.equal(agent.status, "ready"); assert.equal(agent.rejected_replays, 0);
  assert.equal(agent.variant_probes, 1); assert.equal(agent.variant_optional, 1);

  const antBody = { model: "test", max_tokens: 128, messages: [{ role: "user", content: "hello" }] };
  const antOk = { type: "message", id: "msg_1", role: "assistant", model: "test", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }], usage: { input_tokens: 1, output_tokens: 1 } };
  const extraProbes: Probe[] = [
    def("G9-replay-cursor", { expect: { ok: true, text_matches: ["OK"] } }),
    def("K-PI5-anthropic-beta", { protocols: ["anthropic_messages"], expect: { ok: true } }),
  ];
  const extraRuns: ProbeRun[] = [
    { probe_id: "G9-replay-cursor", target: "t", model: "test", protocol: "openai_chat", run_id: "g9", sent_bodies: [b], notes: [], turns: [{ exchange: { url: "https://example.test/v1/chat/completions", request_headers: {}, request_body: b, status: 200, headers: { "content-type": "application/json" }, json: ok, raw: "", latency_ms: 2, ttfb_ms: 1 }, ir: ADAPTERS.openai_chat.parse(200, ok) }] },
    { probe_id: "K-PI5-anthropic-beta", target: "t", model: "test", protocol: "anthropic_messages", run_id: "kpi5", sent_bodies: [antBody], notes: [], turns: [{ exchange: { url: "https://example.test/v1/messages", request_headers: {}, request_body: antBody, status: 200, headers: { "content-type": "application/json" }, json: antOk, raw: "", latency_ms: 2, ttfb_ms: 1 }, ir: ADAPTERS.anthropic_messages.parse(200, antOk) }] },
  ];
  const extraReadiness = buildAgentReadiness({ ...data, probes: [...probes, ...extraProbes], runs: [...runs, ...extraRuns] });
  const cursor = extraReadiness.find((a) => a.agent === "Cursor / Cline")!;
  assert.equal(cursor.status, "ready");
  assert.equal(cursor.tested_probes, 1);
  const pi = extraReadiness.find((a) => a.agent === "pi")!;
  assert.equal(pi.variant_probes, 1);
  assert.ok(pi.probe_ids.includes("K-PI5-anthropic-beta"));
});

test("scoring prevents 400-heavy gateways from inflating rate, enforces S1/gate downgrade, and fixes agent readiness states", () => {
  const protocol = "openai_chat", q = ADAPTERS[protocol];
  const b = { model: "test", messages: [{ role: "user", content: "hello" }] };
  const ok = { choices: [{ message: { role: "assistant", content: "OK" }, index: 0, finish_reason: "stop" }] };
  const err = { error: { type: "invalid_request_error", message: "unsupported", code: null, param: null } };
  const def = (id: string, opts: Partial<Probe> = {}): Probe => ({ id, group: "test", title: id, protocols: [protocol], cost: "low", oracle: ["shape"], request: { messages: [] }, ...opts });
  const makeRun = (id: string, proto: Protocol, sent: Obj, status: number, json: Obj): ProbeRun => ({
    probe_id: id, target: "gw", model: "test", protocol: proto, run_id: `${id}-${proto}`, sent_bodies: [sent], notes: [],
    turns: [{ exchange: { url: "https://example.test/v1/chat/completions", request_headers: {}, request_body: sent, status, headers: { "content-type": "application/json" }, json, raw: "", latency_ms: 5, ttfb_ms: 2 }, ir: ADAPTERS[proto].parse(status, json) }],
  });

  // 1) 防分母失真：5 个普通文本通过 + 10 个反向测试 400 + 20 个条件工具/Schema 400（含 A1/E4 被拒，无基线）
  const probes: Probe[] = [
    ...Array.from({ length: 5 }, (_, i) => def(`text-${i}`)),
    ...Array.from({ length: 10 }, (_, i) => def(`neg-${i}`, { oracle: ["should_fail"], expect: { ok: false, status: [400] } })),
    def("A1-single-tool-roundtrip", { expect: { ok: true } }),
    def("E4-json-schema-output", { expect: { ok: true, schema_valid: true } }),
    ...Array.from({ length: 18 }, (_, i) => def(`cond-${i}`, { expect: { ok: true } })),
  ];
  const condBody = { ...b, tools: [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }] };
  const runs: ProbeRun[] = [
    ...Array.from({ length: 5 }, (_, i) => makeRun(`text-${i}`, protocol, b, 200, ok)),
    ...Array.from({ length: 10 }, (_, i) => makeRun(`neg-${i}`, protocol, b, 400, err)),
    makeRun("A1-single-tool-roundtrip", protocol, condBody, 400, err),
    makeRun("E4-json-schema-output", protocol, { ...b, response_format: { type: "json_schema", json_schema: { name: "p", strict: true, schema: { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false } } } }, 400, err),
    ...Array.from({ length: 18 }, (_, i) => makeRun(`cond-${i}`, protocol, condBody, 400, err)),
  ];
  const [gwStats] = buildTargetStats({ started: "", finished: "", targets: ["gw"], probes, runs, fingerprints: {}, findings: [] });
  assert.equal(gwStats.core_passed, 5);
  assert.equal(gwStats.core_expected, 10);
  assert.equal(gwStats.core_positive_rate, 1);
  assert.ok(gwStats.core_coverage_rate < 0.5, `expected coverage < 0.5, got ${gwStats.core_coverage_rate}`);
  assert.ok(gwStats.gate_checks.rejected.includes("A1-single-tool-roundtrip"));
  assert.equal(gwStats.grade, "limited");

  // 2) S1 一票降级：核心 S1 差异直接判为 limited（非门禁探针 + 完成度 > 50%）
  const s1Probes = [def("auth-bypass", { auth: "invalid", severity: "S1", oracle: ["should_fail"], expect: { ok: false, status: [401] } }), ...Array.from({ length: 5 }, (_, i) => def(`ok-${i}`))];
  const s1Runs = [
    makeRun("auth-bypass", protocol, b, 200, ok),
    ...Array.from({ length: 5 }, (_, i) => makeRun(`ok-${i}`, protocol, b, 200, ok)),
  ];
  const [s1Stats] = buildTargetStats({ started: "", finished: "", targets: ["gw"], probes: s1Probes, runs: s1Runs, fingerprints: {}, findings: [] });
  assert.equal(s1Stats.core_s1, 1);
  assert.equal(s1Stats.gate_checks.failed.length, 0);
  assert.equal(s1Stats.grade, "limited");

  // 3) Agent 就绪度状态机修复：聊天已接入但 Agent 核心回放全 400 应判 blocked；仅跑 variant 不应误判 ready
  const antBody = { model: "test", max_tokens: 128, messages: [{ role: "user", content: "hello" }] };
  const antOk = { type: "message", id: "msg_1", role: "assistant", model: "test", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }], usage: { input_tokens: 1, output_tokens: 1 } };
  const agentProbes: Probe[] = [
    def("basic-ant", { protocols: ["anthropic_messages"] }),
    def("G7-replay-claude-code", { protocols: ["anthropic_messages"], expect: { ok: true } }),
    def("K-CC9-multiturn-session", { protocols: ["anthropic_messages"], expect: { ok: true } }),
    def("K-CX7-parallel-tools", { protocols: ["openai_responses"], expect: { ok: true } }),
    def("K-OC2-reasoning-dialect", { protocols: [protocol], expect: { ok: true } }),
  ];
  const agentRuns: ProbeRun[] = [
    makeRun("basic-ant", "anthropic_messages", antBody, 200, antOk),
    makeRun("G7-replay-claude-code", "anthropic_messages", antBody, 400, err),
    makeRun("K-CC9-multiturn-session", "anthropic_messages", antBody, 400, err),
    makeRun("K-CX7-parallel-tools", "openai_responses", b, 200, { id: "resp_1", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }] }),
    makeRun("K-OC2-reasoning-dialect", protocol, b, 200, ok),
  ];
  const readiness = buildAgentReadiness({ started: "", finished: "", targets: ["gw"], probes: agentProbes, runs: agentRuns, fingerprints: {}, findings: [] });
  const ccReady = readiness.find((a) => a.agent === "Claude Code")!;
  assert.equal(ccReady.status, "blocked");
  assert.equal(ccReady.tested_probes, 2);
  assert.equal(readiness.find((a) => a.agent === "Codex CLI")?.tested_probes, 1);
  assert.equal(readiness.find((a) => a.agent === "opencode")?.status, "untested");
  assert.ok(q);
});

test("edge/observation probes never downgrade core compatibility grade, while core failures/differences distinguish degraded vs limited", () => {
  const protocol = "openai_chat";
  const b = { model: "test", messages: [{ role: "user", content: "hello" }] };
  const ok = { choices: [{ message: { role: "assistant", content: "OK" }, index: 0, finish_reason: "stop" }] };
  const def = (id: string, opts: Partial<Probe> = {}): Probe => ({ id, group: "test", title: id, protocols: [protocol], cost: "low", oracle: ["shape"], request: { messages: [] }, ...opts });
  const makeRun = (id: string, sent: Obj, status: number, json: Obj): ProbeRun => ({
    probe_id: id, target: "gw", model: "test", protocol, run_id: `${id}-${protocol}`, sent_bodies: [sent], notes: [],
    turns: [{ exchange: { url: "https://example.test/v1/chat/completions", request_headers: {}, request_body: sent, status, headers: { "content-type": "application/json" }, json, raw: "", latency_ms: 5, ttfb_ms: 2 }, ir: ADAPTERS[protocol].parse(status, json) }],
  });

  // 1) All core pass + edge lenient 200 (E1-*, R3-*) + observation (SM-*, P6-*) -> grade stays "compatible"
  const coreProbes = [
    def("F1-invalid-key", { auth: "invalid", oracle: ["should_fail"], expect: { ok: false, status: [401] } }),
    ...Array.from({ length: 5 }, (_, i) => def(`core-ok-${i}`, { expect: { ok: true, text_matches: ["OK"] } })),
  ];
  const edgeProbes = [
    def("E1-strict-root-anyof", { oracle: ["should_fail"], expect: { ok: false, status: [400, 422] } }),
    def("R3-effort-bogus", { oracle: ["should_fail"], expect: { ok: false, status: [400, 422] } }),
    ...Array.from({ length: 10 }, (_, i) => def(`SM-kw-${i}`, { classify: "schema" })),
    ...Array.from({ length: 10 }, (_, i) => def(`P6-tool-name-${i}`, { classify: "tool_name" })),
  ];
  const err401 = { error: { type: "authentication_error", message: "invalid key", code: "invalid_api_key", param: null } };
  const cleanRuns: ProbeRun[] = [
    makeRun("F1-invalid-key", b, 401, err401),
    ...Array.from({ length: 5 }, (_, i) => makeRun(`core-ok-${i}`, b, 200, ok)),
    makeRun("E1-strict-root-anyof", { ...b, response_format: { type: "json_schema", json_schema: { name: "bad", strict: true, schema: { anyOf: [{ type: "string" }] } } } }, 200, ok),
    makeRun("R3-effort-bogus", { ...b, reasoning_effort: "bogus" }, 200, ok),
    ...Array.from({ length: 10 }, (_, i) => makeRun(`SM-kw-${i}`, b, 200, ok)),
    ...Array.from({ length: 10 }, (_, i) => makeRun(`P6-tool-name-${i}`, b, 200, ok)),
  ];
  const [cleanEdgeStats] = buildTargetStats({ started: "", finished: "", targets: ["gw"], probes: [...coreProbes, ...edgeProbes], runs: cleanRuns, fingerprints: {}, findings: [] });
  assert.equal(cleanEdgeStats.edge_differences, 2);
  assert.equal(cleanEdgeStats.core_differences, 0);
  assert.equal(cleanEdgeStats.core_rejected, 0);
  assert.equal(cleanEdgeStats.grade, "compatible");
  assert.equal(cleanEdgeStats.layer_counts.edge, 22);
  assert.equal(cleanEdgeStats.layer_counts.core, 6);

  // 2) Core functional difference (B2-parallel-false, non-gate S2) with passing gates -> "degraded"
  const b2Probe = def("B2-parallel-false", { expect: { ok: true, tool_calls_min: 1, tool_calls_max: 1 } });
  const twoCalls = {
    choices: [{
      index: 0, finish_reason: "tool_calls",
      message: {
        role: "assistant", content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "a", arguments: "{}" } },
          { id: "call_2", type: "function", function: { name: "b", arguments: "{}" } },
        ],
      },
    }],
  };
  const b2Req = { ...b, parallel_tool_calls: false, tools: [{ type: "function", function: { name: "a", parameters: { type: "object", properties: {} } } }] };
  const b2Run = makeRun("B2-parallel-false", b2Req, 200, twoCalls);
  const [degradedStats] = buildTargetStats({ started: "", finished: "", targets: ["gw"], probes: [...coreProbes, ...edgeProbes, b2Probe], runs: [...cleanRuns, b2Run], fingerprints: {}, findings: [] });
  assert.equal(degradedStats.core_differences, 1);
  assert.equal(degradedStats.grade, "degraded");

  // 3) Core majority failure (core_pass_rate < 0.5) -> "limited"
  const jsonReq = { ...b, response_format: { type: "json_object" } };
  const extraCore = Array.from({ length: 7 }, (_, i) => def(`core-fail-${i}`, { expect: { ok: true, json_text: true } }));
  const extraRuns = Array.from({ length: 7 }, (_, i) => makeRun(`core-fail-${i}`, jsonReq, 200, ok));
  const [limitedStats] = buildTargetStats({ started: "", finished: "", targets: ["gw"], probes: [...coreProbes, ...extraCore], runs: [...cleanRuns.slice(0, 6), ...extraRuns], fingerprints: {}, findings: [] });
  assert.ok(limitedStats.core_pass_rate < 0.5, `expected core_pass_rate < 0.5, got ${limitedStats.core_pass_rate}`);
  assert.equal(limitedStats.grade, "limited");
});

test("twinChecks tolerates minor surface text drift while still catching truncation/missing text", () => {
  const probe: Probe = {
    id: "V3-twin-text", group: "V", title: "twin", protocols: ["openai_chat"], cost: "low", oracle: ["shape"], twin: true,
    request: { messages: [{ role: "user", content: "Reply PONG-7731" }] }, expect: { ok: true, text_matches: ["PONG-7731"] },
  };
  const mkIr = (stream: boolean, text: string) => ({
    protocol: "openai_chat" as const, status: 200, ok: true, text, finish: "stop" as const, tool_calls: [], server_tools: [],
    reasoning_present: false, reasoning_chars: 0, citations: 0,
    metrics: { input: 10, output: 5 },
    ...(stream ? { stream: { events: 2, grammar: "delta+done", violations: [], warnings: [], done_sentinel: true, usage_chunks: 0 } } : {}),
  });
  const mkExchange = (status: number) => ({ url: "https://example.test/v1/chat/completions", request_headers: {}, request_body: { model: "m", messages: [] }, status, headers: {}, json: { choices: [] }, raw: "", latency_ms: 2, ttfb_ms: 1 });
  const minorRun: ProbeRun = {
    run_id: "t1", probe_id: probe.id, target: "t", protocol: "openai_chat", sent_bodies: [{}], notes: [],
    turns: [{ ir: mkIr(true, "PONG-7731"), exchange: mkExchange(200) }],
    twin: { ir: mkIr(false, "PONG-7731."), exchange: mkExchange(200) },
  };
  const minorFindings = evaluate(probe, minorRun);
  assert.ok(!minorFindings.some((f) => f.label === "SEMANTIC_DEGRADED" && f.severity === "S2"), describeFindings(minorFindings));
  assert.ok(minorFindings.some((f) => f.label === "INCONCLUSIVE" && f.severity === "S4"), describeFindings(minorFindings));

  const truncRun: ProbeRun = { ...minorRun, twin: { ir: mkIr(false, ""), exchange: mkExchange(200) } };
  const truncFindings = evaluate(probe, truncRun);
  assert.ok(truncFindings.some((f) => f.label === "SEMANTIC_DEGRADED" && f.severity === "S2"), describeFindings(truncFindings));
});

test("parameter boundary over-limit probes emit S2 ACCEPT_FLIP on 200 and expected on 400", () => {
  const catalog = loadProbes("probes", discoverPacks(["packs"]));
  const cases: { id: string; protocol: Protocol; body: Obj; okJson: Obj; errJson: Obj }[] = [
    {
      id: "P13b-temperature-out-of-range", protocol: "openai_chat",
      body: { model: "m", temperature: 2.5, messages: [{ role: "user", content: "hi" }] },
      okJson: { choices: [{ message: { role: "assistant", content: "OK" }, index: 0, finish_reason: "stop" }] },
      errJson: { error: { type: "invalid_request_error", message: "temperature must be <= 2", code: null, param: null } },
    },
    {
      id: "P14b-top-p-out-of-range", protocol: "gemini_generate",
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { topP: 1.5 } },
      okJson: { candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }] },
      errJson: { error: { code: 400, message: "topP invalid", status: "INVALID_ARGUMENT" } },
    },
    {
      id: "P15b-top-k-out-of-range", protocol: "anthropic_messages",
      body: { model: "m", max_tokens: 32, top_k: 0, messages: [{ role: "user", content: "hi" }] },
      okJson: { type: "message", id: "m1", role: "assistant", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" },
      errJson: { type: "error", error: { type: "invalid_request_error", message: "top_k >= 1" } },
    },
    {
      id: "P1c-stop-over-limit", protocol: "openai_chat",
      body: { model: "m", stop: ["S1", "S2", "S3", "S4", "S5"], messages: [{ role: "user", content: "hi" }] },
      okJson: { choices: [{ message: { role: "assistant", content: "OK" }, index: 0, finish_reason: "stop" }] },
      errJson: { error: { type: "invalid_request_error", message: "stop max 4", code: null, param: null } },
    },
    {
      id: "P12c-cache-control-over-limit", protocol: "anthropic_messages",
      body: {
        model: "m", max_tokens: 32,
        system: [1, 2, 3, 4, 5].map((n) => ({ type: "text", text: `b${n}`, cache_control: { type: "ephemeral" } })),
        messages: [{ role: "user", content: "hi" }],
      },
      okJson: { type: "message", id: "m1", role: "assistant", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" },
      errJson: { type: "error", error: { type: "invalid_request_error", message: "max 4 cache_control blocks" } },
    },
  ];
  for (const c of cases) {
    const probe = catalog.find((p) => p.id === c.id)!;
    assert.ok(probe, `missing ${c.id}`);
    const mk = (status: number, json: Obj): ProbeRun => ({
      run_id: `${c.id}-${status}`, probe_id: c.id, target: "gw", protocol: c.protocol, sent_bodies: [c.body], notes: [],
      turns: [{ exchange: { url: "https://example.test/v1/x", request_headers: {}, request_body: c.body, status, headers: { "content-type": "application/json" }, json, raw: "", latency_ms: 2, ttfb_ms: 1 }, ir: ADAPTERS[c.protocol].parse(status, json) }],
    });
    const revOk = reviewProbe(probe, mk(400, c.errJson), []);
    assert.equal(revOk.verdict, "expected", `${c.id} should be expected on 400`);
    const revBad = reviewProbe(probe, mk(200, c.okJson), []);
    assert.equal(revBad.verdict, "difference", `${c.id} should be difference on 200`);
    assert.equal(revBad.summary.issue?.label, "ACCEPT_FLIP");
    assert.equal(revBad.summary.issue?.severity, "S2");
  }
});
