import assert from "node:assert/strict";
import { test } from "node:test";
import { loadProbes } from "../src/config.ts";
import { diffReports, renderDiffMarkdown } from "../src/diff.ts";
import { makePdf, makePng } from "../src/gen.ts";
import { CORE_MUST_PASS_PROBES, evaluateFailGate } from "../src/insights.ts";
import { inspectImages, inspectPdfs } from "../src/mock/images.ts";
import { startMock } from "../src/mock/server.ts";
import { validateRequest } from "../src/mock/validate.ts";
import { discoverPacks } from "../src/packs.ts";
import { matchPreset } from "../src/presets.ts";
import { inputRule } from "../src/probe_policy.ts";
import { runSuite } from "../src/suite.ts";
import { startNaughtyGateway } from "./helpers/naughty_gateway.ts";
import { mockTarget } from "./helpers/suite.ts";

test("evaluateFailGate and diffReports work end-to-end across clean, degraded, and limited runs", async () => {
  const m = await startMock({ port: 0 });
  const gwDegraded = await startNaughtyGateway(m.url, { dropStop: true });
  const gwLimited = await startNaughtyGateway(m.url, { dropDone: true });
  try {
    const allProbes = loadProbes("probes", discoverPacks(["packs"]));
    const subsetIds = new Set([...CORE_MUST_PASS_PROBES, "P1-stop-sequence"]);
    const probes = allProbes.filter((p) => subsetIds.has(p.id));

    const clean = await runSuite({ targets: { clean: mockTarget("clean", m.url, m.url) }, targetNames: ["clean"], probes, protocols: ["openai_chat"] });
    const degraded = await runSuite({ targets: { gw1: mockTarget("gw1", gwDegraded.url, m.url) }, targetNames: ["gw1"], probes, protocols: ["openai_chat"] });
    const limited = await runSuite({ targets: { gw2: mockTarget("gw2", gwLimited.url, m.url) }, targetNames: ["gw2"], probes, protocols: ["openai_chat"] });

    // Clean gate checks
    assert.equal(evaluateFailGate(clean, "S4").failed, false);
    assert.equal(evaluateFailGate(clean, "degraded").failed, false);

    // Degraded (P1-stop-sequence dropStop -> S2/S3 finding on non-gate probe)
    assert.equal(evaluateFailGate(degraded, "degraded").failed, true);
    assert.equal(evaluateFailGate(degraded, "limited").failed, false);

    // Limited (D1-stream-tool-call dropDone -> gate probe failed)
    assert.equal(evaluateFailGate(limited, "limited").failed, true);
    assert.throws(() => evaluateFailGate(clean, "bogus"), /--fail-on/);

    // Regression diff: clean -> limited (regressed) and limited -> clean (improved)
    const reg = diffReports(clean, limited);
    assert.equal(reg.routes.length, 1);
    assert.equal(reg.routes[0]!.key, "openai_chat");
    assert.equal(reg.routes[0]!.grade_before, "compatible");
    assert.equal(reg.routes[0]!.grade_after, "limited");
    assert.equal(reg.routes[0]!.change, "regressed");
    assert.equal(reg.regressed_routes, 1);
    assert.ok(reg.regressed_probes.some((x) => x.probe_id === "D1-stream-tool-call"));

    const fixed = diffReports(limited, clean);
    assert.equal(fixed.improved_routes, 1);
    assert.ok(fixed.fixed_probes.some((x) => x.probe_id === "D1-stream-tool-call"));

    const md = renderDiffMarkdown(reg);
    assert.match(md, /gwprobe 版本回归对比/);
    assert.match(md, /D1-stream-tool-call/);
  } finally {
    await gwLimited.close();
    await gwDegraded.close();
    await m.close();
  }
});

test("cross-protocol preset matches core translation and boundary probes", () => {
  const probes = loadProbes("probes", discoverPacks(["packs"]));
  const matched = matchPreset("cross-protocol", probes);
  const ids = new Set(matched.map((p) => p.id));
  assert.ok(matched.length >= 25, `expected >= 25 probes, got ${matched.length}`);
  for (const required of [
    "G10-large-tool-result",
    "G2b-empty-tool-result",
    "P2b-max-tokens-zero",
    "P7b-code-snippet-tool-args",
    "V1b-multi-image-readback",
    "V1c-pdf-document-readback",
    "V5b-assistant-empty-content-tool-history",
  ]) {
    assert.ok(ids.has(required), `missing ${required} in cross-protocol preset`);
  }
});

test("mock validator and inputRule reject max_tokens=0 and out-of-range presence_penalty", () => {
  const chatZero = validateRequest("openai_chat", { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 0 });
  assert.ok(chatZero.some((v) => v.level === "error" && /max_tokens/.test(v.msg)));

  const antZero = validateRequest("anthropic_messages", { model: "m", max_tokens: 0, messages: [{ role: "user", content: "hi" }] });
  assert.ok(antZero.some((v) => v.level === "error" && /max_tokens/.test(v.msg)));

  const gemPenalty = validateRequest("gemini_generate", {
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    generationConfig: { presencePenalty: 3.0 },
  });
  assert.ok(gemPenalty.some((v) => v.level === "error" && /presencePenalty/.test(v.msg)));

  assert.equal(inputRule(undefined, "openai_chat", { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 0 })?.scope, "outside");
  assert.equal(inputRule(undefined, "gemini_generate", { contents: [], generationConfig: { presencePenalty: 3.0 } })?.scope, "outside");
});

test("multi-color image and text-embedded PDF generators roundtrip through mock inspectors", () => {
  const red = makePng(16, 16, { rgb: [230, 20, 20] }).toString("base64");
  const blue = makePng(16, 16, { rgb: [20, 20, 230] }).toString("base64");
  const imgs = inspectImages({
    messages: [{
      role: "user",
      content: [
        { type: "image_url", image_url: { url: `data:image/png;base64,${red}` } },
        { type: "image_url", image_url: { url: `data:image/png;base64,${blue}` } },
      ],
    }],
  });
  assert.deepEqual(imgs, { count: 2, colors: ["red", "blue"] });

  const pdfB64 = makePdf(1, "[0 0 200 200]", "GWPROBE-PDF-4091").toString("base64");
  const pdfs = inspectPdfs({
    messages: [{
      role: "user",
      content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: pdfB64 } }],
    }],
  });
  assert.deepEqual(pdfs, { count: 1, texts: ["GWPROBE-PDF-4091"] });
});
