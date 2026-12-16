import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calculateActualCost,
  computeUsd,
  estimateProbeTokens,
  estimateSuiteCost,
  formatMTokens,
  formatUsd,
  hasPricing,
  sanitizePricing,
  sanitizeTargetPricing,
} from "../src/cost.ts";
import { loadProbes } from "../src/config.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import type { Probe, ProbeRun, Protocol, Target } from "../src/types.ts";

test("sanitizePricing and sanitizeTargetPricing validate ranges and preserve zero", () => {
  assert.deepEqual(sanitizePricing({ prompt: "3.0", completions: 0, cache_read: "", cache_write: -1 }), {
    prompt: 3,
    completions: 0,
  });
  assert.equal(sanitizePricing({ prompt: NaN, completions: 1_000_000 }), undefined);
  assert.equal(hasPricing({ prompt: 0 }), true);
  assert.equal(hasPricing({}), false);
  assert.deepEqual(
    sanitizeTargetPricing({
      openai_chat: { prompt: 2.5, completions: 10 },
      unknown_proto: { prompt: 1 },
      anthropic_messages: {},
    }),
    { openai_chat: { prompt: 2.5, completions: 10 } },
  );
});

test("computeUsd calculates USD per M tokens and respects explicit 0 vs fallback", () => {
  const tokens = { prompt: 500_000, completions: 100_000, cache_read: 1_000_000, cache_write: 200_000 };
  const explicitZero = computeUsd(tokens, { prompt: 2, completions: 8, cache_read: 0, cache_write: 2.5 });
  assert.equal(explicitZero.prompt_usd, 1);
  assert.equal(explicitZero.completions_usd, 0.8);
  assert.equal(explicitZero.cache_read_usd, 0);
  assert.equal(explicitZero.cache_write_usd, 0.5);
  assert.equal(explicitZero.total_usd, 2.3);

  const fallback = computeUsd(tokens, { prompt: 2, completions: 8 });
  assert.equal(fallback.cache_read_usd, 2);
  assert.equal(fallback.cache_write_usd, 0.4);
  assert.equal(fallback.total_usd, 4.2);

  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(0.00005), "< $0.0001");
  assert.equal(formatUsd(0.23456), "$0.2346");
  assert.equal(formatUsd(12.345), "$12.35");
  assert.equal(formatMTokens(0), "0 M tokens");
  assert.equal(formatMTokens(15_400), "0.0154 M tokens");
  assert.equal(formatMTokens(2_500_000), "2.50 M tokens");
});

test("estimateProbeTokens handles attachments, caching, zero-cost, and limits sensibly", () => {
  const probes = loadProbes("probes");
  const byId = new Map(probes.map((p) => [p.id, p]));

  const v1 = byId.get("V1-image-readback")!;
  const v1Est = estimateProbeTokens(v1, "openai_chat");
  assert.ok(v1Est.expected.prompt >= 500 && v1Est.expected.prompt < 5000, `unexpected V1 prompt est: ${v1Est.expected.prompt}`);

  const p12 = byId.get("P12-cache-control-effective")!;
  const p12Est = estimateProbeTokens(p12, "anthropic_messages");
  assert.ok(p12Est.expected.cache_write > 0, "first sample should estimate cache_write");
  assert.ok(p12Est.expected.cache_read > 0, "subsequent samples should estimate cache_read");

  const f1 = byId.get("F1-invalid-key")!;
  const f1Est = estimateProbeTokens(f1, "openai_chat");
  assert.equal(f1Est.expected.prompt, 0);
  assert.equal(f1Est.expected.completions, 0);

  const limitProbe: Probe = {
    id: "LIM-test",
    group: "limits",
    title: "limit test",
    cost: "low",
    oracle: ["shape"],
    protocols: ["openai_chat"],
    limit: { min: 1, max: 64, signal: "test" },
    request: { messages: [{ role: "user", content: "hi" }], max_tokens: 32 },
  };
  const limEst = estimateProbeTokens(limitProbe, "openai_chat");
  assert.ok(limEst.requests_expected >= 6);
  assert.ok(limEst.high.prompt > limEst.low.prompt);
});

test("estimateSuiteCost handles multi-route pricing and selfcheck=$0", () => {
  const probes = loadProbes("probes").slice(0, 6);
  const targets: Record<string, Target> = {
    gw: {
      name: "gw",
      base_url: "https://gw.example.com",
      protocols: ["openai_chat", "anthropic_messages"],
      models: { openai_chat: "m1", anthropic_messages: "m2" },
      pricing: { openai_chat: { prompt: 2, completions: 10, cache_read: 0.2, cache_write: 2.5 } },
    },
    base: {
      name: "base",
      base_url: "https://base.example.com",
      protocols: ["openai_chat"],
      models: { openai_chat: "m1" },
      pricing: { openai_chat: { prompt: 3, completions: 15 } },
    },
  };
  const est = estimateSuiteCost({
    targets,
    targetNames: ["gw"],
    baseline: { target: "base" },
    probes,
    protocols: ["openai_chat", "anthropic_messages"],
  }, false);
  assert.equal(est.selfcheck, false);
  assert.equal(est.priced_routes, 2);
  assert.equal(est.unpriced_routes, 1);
  assert.ok(est.usd.expected.total_usd > 0);
  assert.ok(est.target_usd.expected.total_usd > 0);
  assert.ok(est.baseline_usd.expected.total_usd > 0);

  const selfEst = estimateSuiteCost({
    targets,
    targetNames: ["gw"],
    probes,
    protocols: ["openai_chat"],
  }, true);
  assert.equal(selfEst.selfcheck, true);
  assert.equal(selfEst.usd.expected.total_usd, 0);
});

test("calculateActualCost accounts for Anthropic uncached + cache read/write + OpenAI cached without double counting", () => {
  const antIr = ADAPTERS.anthropic_messages.parse(200, {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-test",
    stop_reason: "end_turn",
    content: [{ type: "text", text: "ok" }],
    usage: {
      input_tokens: 100,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 500,
      output_tokens: 200,
    },
  });
  const oaiIr = ADAPTERS.openai_chat.parse(200, {
    id: "chat_1",
    object: "chat.completion",
    model: "gpt-test",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 400 },
    },
  });

  const makeRun = (target: string, protocol: Protocol, ir: any): ProbeRun => ({
    run_id: `${target}-${protocol}`,
    probe_id: "A1",
    target,
    protocol,
    turns: [{
      exchange: { url: "https://api.example.com", request_headers: {}, request_body: {}, status: 200, headers: {}, raw: "", latency_ms: 10, ttfb_ms: 5 },
      ir,
    }],
    sent_bodies: [],
    notes: [],
  });

  const summary = calculateActualCost({
    runs: [
      makeRun("t1", "anthropic_messages", antIr),
      makeRun("t1", "openai_chat", oaiIr),
    ],
    meta: {
      gwprobe_version: "0.1.0",
      node_version: process.version,
      oracle_modes: [],
      target_models: { t1: { anthropic_messages: "claude-test", openai_chat: "gpt-test" } },
      target_pricing: {
        t1: {
          anthropic_messages: { prompt: 3, completions: 15, cache_read: 0.3, cache_write: 3.75 },
          openai_chat: { prompt: 2, completions: 8, cache_read: 0.5 },
        },
      },
    },
  });

  const ant = summary.routes.find((r) => r.protocol === "anthropic_messages")!;
  assert.deepEqual(ant.tokens, { prompt: 100, completions: 200, cache_read: 900, cache_write: 500 });
  assert.ok(Math.abs(ant.usd!.total_usd - ((100 * 3 + 200 * 15 + 900 * 0.3 + 500 * 3.75) / 1e6)) < 1e-12);

  const oai = summary.routes.find((r) => r.protocol === "openai_chat")!;
  assert.deepEqual(oai.tokens, { prompt: 600, completions: 100, cache_read: 400, cache_write: 0 });
  assert.ok(Math.abs(oai.usd!.total_usd - ((600 * 2 + 100 * 8 + 400 * 0.5) / 1e6)) < 1e-12);
});
