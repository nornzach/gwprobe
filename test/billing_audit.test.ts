// 计费审计：逆向中转站的隐藏提示词注入、token 虚高、缓存时有时无、以及模型冒充/换芯。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startMock, type MockServer } from "../src/mock/server.ts";
import { reviewProbe } from "../src/probe_assessment.ts";
import { inferModelFamily } from "../src/profiles.ts";
import { collectFeatures } from "../src/signals.ts";
import { checkModelSpoofing } from "../src/suite.ts";
import type { ProbeRun } from "../src/types.ts";
import { startNaughtyGateway } from "./helpers/naughty_gateway.ts";
import { describeFindings, has, mockTarget, probeOnce } from "./helpers/suite.ts";

let mock: MockServer;
before(async () => {
  mock = await startMock({ port: 0 });
});
after(async () => {
  await mock.close();
});

test("hello billed 5000 tokens by a hidden prompt is flagged as S2 on every protocol", async () => {
  const gw = await startNaughtyGateway(mock.url, { hiddenPromptWords: 5000 });
  try {
    for (const proto of ["openai_chat", "anthropic_messages", "openai_responses"] as const) {
      const { findings, run } = await probeOnce(mockTarget("rev", gw.url, mock.url), "H1-hidden-prompt-overhead", proto);
      assert.ok(has(findings, "INCONCLUSIVE", "probe threshold"), describeFindings(findings));
      assert.ok(has(findings, "REQUEST_REWRITE", "injected a system prompt"), `${proto}: ${describeFindings(findings)} input=${run.turns[0]?.ir.metrics.input}`);
      assert.ok(findings.some((f) => f.severity === "S2"));
    }
    const { findings } = await probeOnce(mockTarget("rev", gw.url, mock.url), "H2-token-count-linearity", "openai_chat");
    assert.ok(has(findings, "USAGE_ARITH", "not linear"), describeFindings(findings));
  } finally {
    await gw.close();
  }
});

test("clean passthrough passes H1/H2/H3 with zero findings", async () => {
  for (const id of ["H1-hidden-prompt-overhead", "H2-token-count-linearity", "H3-cache-stability"]) {
    const { findings } = await probeOnce(mockTarget("direct", mock.url, mock.url), id, "openai_chat");
    assert.equal(findings.length, 0, `${id}: ${describeFindings(findings)}`);
  }
});

test("cache that hits only every other request is flagged as unstable", async () => {
  const gw = await startNaughtyGateway(mock.url, { flapCache: true });
  try {
    const { findings } = await probeOnce(mockTarget("flap", gw.url, mock.url), "H3-cache-stability", "openai_chat");
    assert.ok(has(findings, "SEMANTIC_DEGRADED", "unstable"), describeFindings(findings));
  } finally {
    await gw.close();
  }
});

test("cache rewrite without hit (<0 read, >0 write) and tiny cache hit ratio (<30%) are flagged as S2", async () => {
  const { evaluate } = await import("../src/oracle.ts");
  const { PROBES } = await import("./helpers/suite.ts");
  const h3 = PROBES.find((p) => p.id === "H3-cache-stability")!;
  const dummyEx = { url: "http://x", request_headers: {}, request_body: {}, status: 200, headers: {}, raw: "{}", latency_ms: 10, ttfb_ms: 10 };
  const mkIr = (input: number, cached: number, cache_write = 0) => ({
    protocol: "anthropic_messages" as const,
    status: 200,
    ok: true,
    text: "OK",
    reasoning_present: false,
    reasoning_chars: 0,
    tool_calls: [],
    server_tools: [],
    citations: 0,
    finish: "stop" as const,
    metrics: { input, output: 5, cached, cache_write },
  });
  const baseRun = (irs: ReturnType<typeof mkIr>[]): ProbeRun => ({
    probe_id: h3.id,
    target: "t",
    protocol: "anthropic_messages",
    run_id: "r1",
    turns: [{ exchange: dummyEx, ir: irs[0]! }],
    sent_bodies: [{}],
    notes: [],
    samples: irs.slice(1).map((ir) => ({ ir: [ir], called: [] })),
    signals: [],
  });

  const rewriteFindings = evaluate(h3, baseRun([mkIr(4500, 0, 4500), mkIr(4500, 0, 4500), mkIr(4500, 0, 4500), mkIr(4500, 0, 4500)]));
  assert.ok(has(rewriteFindings, "SEMANTIC_DEGRADED", "rewrites on repeats without hitting"), describeFindings(rewriteFindings));

  const tinyFindings = evaluate(h3, baseRun([mkIr(4500, 0, 4500), mkIr(4500, 500, 0), mkIr(4500, 500, 0), mkIr(4500, 500, 0)]));
  assert.ok(has(tinyFindings, "SEMANTIC_DEGRADED", "small fraction"), describeFindings(tinyFindings));
});

test("inferModelFamily + checkModelSpoofing catches gpt-4o backed by a 1-digit tokenizer", () => {
  assert.equal(inferModelFamily("gpt-4o"), "openai");
  assert.equal(inferModelFamily("claude-sonnet-5-5"), "claude");
  assert.equal(inferModelFamily("deepseek-chat"), "deepseek");
  assert.equal(inferModelFamily("mock-model"), undefined);

  const dummyEx = { url: "http://x", request_headers: {}, request_body: {}, status: 200, headers: {}, raw: "{}", latency_ms: 10, ttfb_ms: 10 };
  const mkRun = (id: string, digitsInput: number): ProbeRun => ({
    probe_id: id,
    target: "fake-oai",
    protocol: "openai_chat",
    run_id: "r",
    turns: [{ exchange: dummyEx, ir: { protocol: "openai_chat", status: 200, ok: true, text: "OK", reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: "stop", metrics: { input: digitsInput, output: 2 } } }],
    sent_bodies: [{}],
    notes: [],
    signals: [{ id: `anchor.tok.${id === "ID-tok-anchor-base" ? "base" : "digits"}`, probe_id: id, protocol: "openai_chat", value: digitsInput }],
  });

  const fakeRuns = [mkRun("ID-tok-anchor-base", 10), mkRun("ID-tok-anchor-digits", 46)]; // delta=36 -> 1-digit tokenizer!
  const f1 = checkModelSpoofing("fake-oai", "openai", collectFeatures(fakeRuns), fakeRuns);
  assert.ok(has(f1, "USAGE_ARITH", "suspected model spoofing"), describeFindings(f1));

  const realRuns = [mkRun("ID-tok-anchor-base", 10), mkRun("ID-tok-anchor-digits", 24)]; // delta=14 -> OpenAI 3-digit BPE
  const f2 = checkModelSpoofing("fake-oai", "openai", collectFeatures(realRuns), realRuns);
  assert.equal(f2.length, 0, describeFindings(f2));

  // 实测：真 DeepSeek-V4.1-flash 的数字差值是 14（和 GPT-6 相同），不能因此判它"换芯"
  const ds = checkModelSpoofing("deepseek-direct", "deepseek", collectFeatures(realRuns), realRuns);
  assert.equal(ds.length, 0, describeFindings(ds));
  // 差值落在物理上不可能的范围（后端隐藏开销波动，实测 new-api 出现过 -1020）：既不报也不当证据
  const noisy = [mkRun("ID-tok-anchor-base", 2000), mkRun("ID-tok-anchor-digits", 980)];
  assert.equal(checkModelSpoofing("noisy", "openai", collectFeatures(noisy), noisy).length, 0);
});

test("P12-cache-control-effective classifies warm hits as pass, write-without-read as S2 difference, and 200-without-cache as unverified", async () => {
  const { evaluate } = await import("../src/oracle.ts");
  const { PROBES } = await import("./helpers/suite.ts");
  const p12 = PROBES.find((p) => p.id === "P12-cache-control-effective")!;
  assert.ok(p12);
  const direct = await probeOnce(mockTarget("direct", mock.url, mock.url), p12.id, "anthropic_messages");
  assert.equal(direct.findings.length, 0, describeFindings(direct.findings));
  const passReview = reviewProbe(p12, direct.run, direct.findings);
  assert.equal(passReview.verdict, "pass");
  assert.match(passReview.summary.actual, /均命中缓存/);

  const dummyEx = { url: "https://example.test/v1/messages", request_headers: {}, request_body: { model: "claude-test", max_tokens: 16, messages: [{ role: "user", content: "OK" }] }, status: 200, headers: {}, json: { type: "message", content: [{ type: "text", text: "OK" }] }, raw: "{}", latency_ms: 10, ttfb_ms: 5 };
  const mkIr = (input: number, cached?: number, cache_write?: number) => ({
    protocol: "anthropic_messages" as const,
    status: 200,
    ok: true,
    text: "OK",
    reasoning_present: false,
    reasoning_chars: 0,
    tool_calls: [],
    server_tools: [],
    citations: 0,
    finish: "stop" as const,
    metrics: { input, output: 5, ...(cached !== undefined ? { cached } : {}), ...(cache_write !== undefined ? { cache_write } : {}) },
  });
  const mkRun = (irs: ReturnType<typeof mkIr>[]): ProbeRun => ({
    probe_id: p12.id, target: "gw", protocol: "anthropic_messages", run_id: "r1",
    turns: [{ exchange: dummyEx, ir: irs[0]! }],
    sent_bodies: [dummyEx.request_body], notes: [],
    samples: irs.slice(1).map((ir) => ({ ir: [ir], called: [] })),
    signals: [],
  });

  const rewriteRun = mkRun([mkIr(4500, 0, 4500), mkIr(4500, 0, 4500), mkIr(4500, 0, 4500)]);
  const rewriteFindings = evaluate(p12, rewriteRun);
  const rewriteReview = reviewProbe(p12, rewriteRun, rewriteFindings);
  assert.equal(rewriteReview.verdict, "difference");
  assert.equal(rewriteReview.summary.issue?.severity, "S2");

  const uncachedRun = mkRun([mkIr(4500, 0, 0), mkIr(4500, 0, 0), mkIr(4500, 0, 0)]);
  const uncachedFindings = evaluate(p12, uncachedRun);
  const uncachedReview = reviewProbe(p12, uncachedRun, uncachedFindings);
  assert.equal(uncachedReview.verdict, "unverified");
});
