// 包 / 生成器 / 边界搜索 / 信号 / 档案归属 / 覆盖：新增架构层的测试。
// 端到端部分用 mock 的"人格"当夹具：验证 gwprobe 自己能否收敛到夹具设定的边界、能否把夹具排在归属第一位。
// 夹具数值来自厂商文档的假设，所以这里验证的是"检测机制"，不是"真实服务就是这样"。
import assert from "node:assert/strict";
import { test } from "node:test";
import { lint, loadCapabilities, matchesProbe } from "../src/capabilities.ts";
import { loadProbes } from "../src/config.ts";
import { hasGen, resolveGens } from "../src/gen.ts";
import { searchLimit } from "../src/limits.ts";
import { discoverPacks } from "../src/packs.ts";
import { attribute, evalRule, loadProfiles, type Profile } from "../src/profiles.ts";
import { startMock } from "../src/mock/server.ts";
import { collectFeatures, idHead, normalizeMessage, valueShape, type FeatureVector } from "../src/signals.ts";
import { runSuite } from "../src/suite.ts";
import type { Target } from "../src/types.ts";
import { PROTOCOLS } from "../src/types.ts";

// ---------- 边界搜索 ----------

const threshold = (T: number) => async (n: number) => (n <= T ? { status: 200, ok: true } : { status: 400, ok: false, message: `too many: ${n} > ${T}` });

test("limit search: converges to the exact boundary from both directions", async () => {
  for (const T of [1, 7, 20, 128, 129, 600, 4999]) {
    const r = await searchLimit({ min: 1, max: 6000, start: 16 }, threshold(T));
    assert.equal(r.bounded, "exact", `T=${T}`);
    assert.equal(r.value, T);
    assert.equal(r.first_reject, T + 1);
    assert.match(r.reject_message ?? "", /too many/);
  }
});

test("limit search: reports at_least_max, below_min and does not mistake rate limits for boundaries", async () => {
  assert.equal((await searchLimit({ min: 1, max: 50, start: 8 }, threshold(1000))).bounded, "at_least_max");
  const below = await searchLimit({ min: 10, max: 50, start: 20 }, threshold(3));
  assert.equal(below.bounded, "below_min");
  const limited = await searchLimit({ min: 1, max: 100, start: 8, retry_delay_ms: 0 }, async (n) => (n > 20 ? { status: 429, ok: false, message: "slow down" } : { status: 200, ok: true }));
  assert.equal(limited.bounded, "inconclusive");
  assert.equal(limited.value, 16);
  const ignored = await searchLimit({ min: 1, max: 100, start: 8 }, async () => ({ status: 200, ok: false, ignored: true, message: "feature ignored" }));
  assert.equal(ignored.ignored, true);
  assert.equal(ignored.bounded, "inconclusive");
});

// ---------- 生成器 ----------

test("generators: sizes are exact and values are unique", () => {
  const e = resolveGens({ $gen: "enum_values", count: 300, len: 6 }) as string[];
  assert.equal(e.length, 300);
  assert.equal(new Set(e).size, 300);
  assert.ok(e.every((x) => x.length === 6));
  const tools = resolveGens({ $gen: "tools", count: 5 }) as { name: string }[];
  assert.equal(new Set(tools.map((t) => t.name)).size, 5);
  assert.equal((resolveGens({ $gen: "tool_name", len: 77 }) as string).length, 77);
  let depth = 0;
  let s: any = resolveGens({ $gen: "nested_schema", depth: 6 });
  while (s.properties) {
    depth++;
    s = s.properties.c;
  }
  assert.equal(depth, 6);
  const imgs = resolveGens({ $gen: "images", count: 3, w: 8, h: 8 }) as { data: string }[];
  assert.equal(new Set(imgs.map((i) => i.data)).size, 3, "each image must be different");
  assert.ok(Buffer.from(imgs[0]!.data, "base64").subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
  const pdf = (resolveGens({ $gen: "pdf", pages: 7 }) as { data: string }[])[0]!;
  assert.match(Buffer.from(pdf.data, "base64").toString("latin1"), /^%PDF-1\.4[\s\S]*\/Count 7/);
  assert.equal(resolveGens({ $gen: "div", value: 17, by: 10 }), 1.7);
  assert.ok(hasGen({ a: [{ $gen: "string", len: 1 }] }));
  assert.throws(() => resolveGens({ $gen: "no_such_generator" }), /unknown generator/);
});

test("generators: a noise PNG approaches the requested byte size", () => {
  const [img] = resolveGens({ $gen: "images", count: 1, bytes_target: 300000 }) as { data: string }[];
  const bytes = Buffer.from(img!.data, "base64").length;
  assert.ok(bytes > 285000 && bytes < 330000, `got ${bytes}`);
});

// ---------- 信号 ----------

test("signals: id heads, shapes and message normalisation", () => {
  assert.equal(idHead("msg_01XFDUDYJgAACzvnptvVoYEL"), "msg_01");
  assert.equal(idHead("msg_bdrk_01XFDUDYJgAACzvnptvVoYEL"), "msg_bdrk_01");
  assert.equal(idHead("chatcmpl-AbCdEf123456"), "chatcmpl-");
  assert.equal(idHead("toolu_vrtx_01ABCDEFGH"), "toolu_vrtx_01");
  assert.equal(valueShape("3f2b8c1e-0d4a-4b7e-9f10-1a2b3c4d5e6f"), "<uuid>");
  assert.equal(valueShape("req_011CVabcdefgh1234"), "req_<b62:17>");
  const n = normalizeMessage("max_tokens: 99999 > 64000 (request_id: 9bb95af3-556f-4395-9c05-82991b4f56f1) at 2026-11-26T10:11:12Z");
  assert.match(n, /99999 > 64000/);
  assert.doesNotMatch(n, /9bb95af3|2026-11-26T/);
});

// ---------- 档案 ----------

const fv = (entries: Record<string, unknown[]>): FeatureVector => {
  const m: FeatureVector = new Map();
  for (const [k, vs] of Object.entries(entries)) m.set(k, vs.map((value) => ({ value: value as any, probes: ["p"] })));
  return m;
};

test("profile rules: present/absent need a measured response, wildcard matches any protocol, decisive mismatch excludes", () => {
  const f = fv({ "anthropic_messages.hdr.names": [["content-type", "x-amzn-requestid"]], "anthropic_messages.hdr.x-amzn-requestid": ["<uuid>"] });
  assert.equal(evalRule({ signal: "*.hdr.x-amzn-requestid", op: "present" }, f).status, "match");
  assert.equal(evalRule({ signal: "*.hdr.apim-request-id", op: "absent" }, f).status, "match", "header names were measured, apim is not among them");
  assert.equal(evalRule({ signal: "*.hdr.x-amzn-requestid", op: "absent" }, f).status, "mismatch");
  assert.equal(evalRule({ signal: "*.hdr.apim-request-id", op: "absent" }, fv({})).status, "missing", "nothing measured: absence is unknown, not a match");
  assert.equal(evalRule({ signal: "limit.images.max", op: "eq", value: 20 }, fv({ "limit.images.max": [20] })).status, "match");
  assert.equal(evalRule({ signal: "limit.x", op: "between", value: [10, 20] }, fv({ "limit.x": [25] })).status, "mismatch");
  const profiles: Profile[] = [
    { id: "a", title: "a", family: "fa", rules: [{ signal: "limit.x", op: "eq", value: 1, weight: 5 }] },
    { id: "b", title: "b", family: "fb", rules: [{ signal: "limit.x", op: "eq", value: 2, weight: 5 }, { signal: "limit.y", op: "eq", value: 9, weight: 5, decisive: true }] },
  ];
  const a = attribute(profiles, fv({ "limit.x": [2], "limit.y": [8] }));
  assert.equal(a.best?.profile.id, undefined, "b matches limit.x but is excluded by the decisive mismatch; a does not match");
  assert.ok(a.ranked.find((r) => r.profile.id === "b")?.excluded);
  assert.equal(attribute(profiles, fv({ "limit.x": [1] })).best?.profile.id, "a");
});

// ---------- 包与覆盖 ----------

test("packs: discovered from packs/, probes carry their pack name and limit probes keep their generators", () => {
  const packs = discoverPacks(["packs"]);
  assert.ok(packs.some((p) => p.name === "boundaries"));
  const probes = loadProbes("probes", packs);
  const lim = probes.find((p) => p.id === "LIM-images-count")!;
  assert.equal(lim.pack, "boundaries");
  assert.ok(lim.limit && hasGen(lim.request), "limit probe must keep $gen until each trial");
  const auto = probes.find((p) => p.id.startsWith("AUTO-ant-"))!;
  assert.ok(!hasGen(auto), "non-limit probes are resolved at load time");
  assert.ok(new Set(probes.map((p) => p.id)).size === probes.length);
});

test("capabilities: wildcard links and a clean lint over the whole repository", () => {
  assert.ok(matchesProbe("AUTO-oai-*-store", "AUTO-oai-resp-store"));
  assert.ok(!matchesProbe("A1*", "B1-x"));
  const packs = discoverPacks(["packs"]);
  const probes = loadProbes("probes", packs);
  const caps = loadCapabilities(["capabilities", ...packs.map((p) => p.capabilitiesDir).filter((x): x is string => !!x)]);
  const profiles = loadProfiles(["profiles", ...packs.map((p) => p.profilesDir).filter((x): x is string => !!x)]);
  const errors = lint(probes, caps, profiles).filter((i) => i.level === "error");
  assert.deepEqual(errors, []);
  assert.ok(caps.length > 100);
});

// ---------- 端到端：人格夹具 ----------

test("e2e: boundary search and attribution on mock personas", async () => {
  const m = await startMock({ port: 0 });
  try {
    const packs = discoverPacks(["packs"]);
    const probes = loadProbes("probes", packs).filter((p) => ["LIM-images-count", "LIM-tool-name-len", "LIM-temperature", "LIM-image-bytes", "ID-ant-shape-fixed-prompt"].includes(p.id));
    assert.equal(probes.length, 5);
    const profiles = loadProfiles(packs.map((p) => p.profilesDir).filter((x): x is string => !!x));
    const mk = (persona: string): Target => ({
      name: persona,
      base_url: `${m.url}/p/${persona}`,
      api_key: "mock",
      protocols: [...PROTOCOLS],
      models: Object.fromEntries(PROTOCOLS.map((p) => [p, "mock-model"])),
      upstream_mock: { journal_url: m.url },
    });
    const names = ["anthropic-1p", "bedrock-claude", "azure-foundry-claude"];
    const data = await runSuite({ targets: Object.fromEntries(names.map((n) => [n, mk(n)])), targetNames: names, probes, protocols: ["anthropic_messages"], profiles, concurrency: 6 });
    const limit = (t: string, id: string) => data.runs.find((r) => r.target === t && r.probe_id === id)!.limit!;
    assert.equal(limit("bedrock-claude", "LIM-images-count").value, 20);
    assert.equal(limit("anthropic-1p", "LIM-images-count").value, 600);
    assert.equal(limit("bedrock-claude", "LIM-tool-name-len").value, 64);
    assert.equal(limit("anthropic-1p", "LIM-tool-name-len").value, 128);
    assert.equal(limit("anthropic-1p", "LIM-temperature").value, 10);
    for (const n of names) {
      const a = data.attribution![n]!;
      assert.equal(a.best?.id, n === "anthropic-1p" ? "anthropic-1p-claude" : n, `${n}: ${JSON.stringify(a.ranked.slice(0, 3))}`);
      assert.equal(a.best?.model_family, "claude");
    }
    // 夹具里 Foundry 与 1P 只有"apim 头"和"ratelimit 头"两处不同：必须被分开
    const f = data.attribution!["azure-foundry-claude"]!;
    assert.equal(f.ranked.find((r) => r.id === "anthropic-1p-claude")?.excluded !== undefined, true, "1P profile must be excluded by the decisive apim header");
    // 全部命中的规则都是文档假设：归属必须明说"这是假设"
    assert.ok(a_notes(data.attribution!["bedrock-claude"]!).some((x) => /文档/.test(x)));
    // 特征向量可以离线重新归属
    const fvs = collectFeatures(data.runs.filter((r) => r.target === "bedrock-claude"));
    assert.equal(attribute(profiles, fvs).best?.profile.id, "bedrock-claude");
  } finally {
    await m.close();
  }
});

const a_notes = (a: { notes: string[] }) => a.notes;

// ---------- 语义探针：body_matches / 通配路径 / real_only ----------

test("semantic probes: body_matches with array wildcards passes on the mock, fails when the pattern is wrong, and real_only skips on mocks", async () => {
  const m = await startMock({ port: 0 });
  try {
    const packs = discoverPacks(["packs"]);
    const all = loadProbes("probes", packs);
    const thoughts = all.find((p) => p.id === "CAP-gem-include-thoughts")!;
    const wrong = { ...thoughts, id: "CAP-wrong", expect: { ok: true, body_matches: { "candidates.0.content.parts.*.thought": "^false$" } } };
    const realOnly = all.find((p) => p.id === "CAP-gem-media-res-high")!;
    assert.equal(realOnly.real_only, true);
    const t: Target = { name: "mock", base_url: m.url, api_key: "mock", protocols: [...PROTOCOLS], models: Object.fromEntries(PROTOCOLS.map((p) => [p, "mock-model"])), upstream_mock: { journal_url: m.url } };
    const data = await runSuite({ targets: { mock: t }, targetNames: ["mock"], probes: [thoughts, wrong, realOnly], protocols: ["gemini_generate"] });
    const real = data.findings.filter((f) => f.label !== "INCONCLUSIVE");
    assert.deepEqual(real.filter((f) => f.probe_id === thoughts.id), [], "the real expectation must hold on the mock");
    assert.ok(real.some((f) => f.probe_id === "CAP-wrong" && f.label === "SEMANTIC_DEGRADED"), "a wrong pattern must be reported");
    assert.match(data.runs.find((r) => r.probe_id === realOnly.id)!.skipped ?? "", /real-only/);
  } finally {
    await m.close();
  }
});
