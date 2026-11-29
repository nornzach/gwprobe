// 时序预言机（假流式检测）、分词器差值锚点、去过拟合归属、Python TypedDict 继承、根因聚类与 HTML 报告测试。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lint, loadCapabilities } from "../src/capabilities.ts";
import { loadProbes } from "../src/config.ts";
import { buildAgentReadiness, buildCredibility, buildEvidenceBreakdown, buildLimitsComparison, buildTargetStats, clusterFindings, wilsonCI } from "../src/insights.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import { startMock } from "../src/mock/server.ts";
import { discoverPacks } from "../src/packs.ts";
import { findPreset, matchPreset } from "../src/presets.ts";
import { attribute, loadProfiles, profileFromFeatures } from "../src/profiles.ts";
import { renderHtml, renderMarkdown, type ReportData } from "../src/report.ts";
import { collectFeatures, enrichFeatures, normalizeMessage, type FeatureVector } from "../src/signals.ts";
import { extractAnthropic } from "../src/spec.ts";
import { runSuite } from "../src/suite.ts";
import { PROTOCOLS, type Obj, type Probe, type ProbeRun, type Target } from "../src/types.ts";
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

test("compatibility presets cover full round trips, field acceptance, and high-cost checks at the chosen scope", () => {
  const catalog = loadProbes("probes", discoverPacks(["packs"]));
  const regular = matchPreset("compatibility", catalog);
  for (const protocol of PROTOCOLS) {
    const ids = new Set(regular.filter((p) => p.protocols.includes(protocol) && !p.mock_only).map((p) => p.id));
    for (const id of ["A1-single-tool-roundtrip", "D1-stream-tool-call", "E4-json-schema-output", "F1-invalid-key", "G3-parallel-reverse-results", "T1-web-search-stream"]) {
      assert.ok(ids.has(id), `${id} is missing for ${protocol}`);
    }
  }
  assert.ok(!regular.some((p) => p.pack === "auto" || p.cost === "high" || p.limit));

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
});
