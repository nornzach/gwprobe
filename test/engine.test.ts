// 第 1-5 期新增的引擎能力：校验器、模拟工具、模板展开、统计对比、以及更多种网关改写的检出。
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validate } from "../src/jsonschema.ts";
import { startMock, type MockServer } from "../src/mock/server.ts";
import { makeResolver, safeCalc } from "../src/sim.ts";
import { runSuite } from "../src/suite.ts";
import { startNaughtyGateway, type Naughty } from "./helpers/naughty_gateway.ts";
import { PROBES, describeFindings, has, mockTarget, probeOnce } from "./helpers/suite.ts";

describe("mini JSON Schema validator", () => {
  test("string / number / array constraints", () => {
    assert.equal(validate("hi", { type: "string", minLength: 3 }).length, 1);
    assert.equal(validate("abc", { type: "string", pattern: "^[a-z]+$" }).length, 0);
    assert.equal(validate(3, { type: "integer", minimum: 10 }).length, 1);
    assert.equal(validate(7, { type: "integer", multipleOf: 5 }).length, 1);
    assert.equal(validate([1, 1], { type: "array", uniqueItems: true }).length, 1);
    assert.equal(validate(["a"], { type: "array", minItems: 2 }).length, 1);
  });
  test("objects, $ref, anyOf, if/then", () => {
    const s = { type: "object", properties: { v: { $ref: "#/$defs/short" } }, required: ["v"], additionalProperties: false, $defs: { short: { type: "string", maxLength: 3 } } };
    assert.equal(validate({ v: "abcd" }, s).length, 1);
    assert.equal(validate({ v: "ab", extra: 1 }, s).length, 1);
    assert.equal(validate({ v: "ab" }, s).length, 0);
    assert.equal(validate("x", { anyOf: [{ type: "integer" }, { type: "string", maxLength: 2 }] }).length, 0);
    assert.equal(validate({ kind: "a", x: 1 }, { if: { properties: { kind: { const: "a" } } }, then: { properties: { x: { minimum: 10 } } } }).length, 1);
  });
});

describe("tool simulator", () => {
  test("calculator is safe and flaky fails once", () => {
    assert.equal(safeCalc("38 * 2"), 76);
    assert.equal(safeCalc("process.exit(1)"), undefined);
    const r = makeResolver({ sim: { t: { builtin: "flaky", result: { ok: 1 } } } });
    const call = { name: "t", arguments_raw: {}, arguments_type: "object", arguments: {}, arguments_valid: true };
    assert.equal(r(call).is_error, true);
    assert.equal(r(call).is_error, undefined);
  });
});

describe("probe loading", () => {
  test("expand templates and tools_ref", () => {
    const dependency = PROBES.find((p) => p.id === "SM-dependentRequired")!.request.response_format!.schema;
    assert.deepEqual(dependency.properties.v.dependentRequired.trigger, ["reason"]);
    assert.equal(PROBES.find((p) => p.id === "G1-research-loop")!.request.tools?.length, 3);
    assert.equal(PROBES.find((p) => p.id === "R1-effort-high")!.compare?.against, "R1-effort-low");
    assert.ok(!PROBES.some((p) => p.id.includes("${")), "unsubstituted template variable");
    assert.ok(PROBES.length >= 190, `only ${PROBES.length} probes`);
  });
});

let mock: MockServer;
before(async () => {
  mock = await startMock({ port: 0 });
});
after(async () => {
  await mock.close();
});

describe("more gateway rewrites are detected", () => {
  const cases: { name: string; naughty: Naughty; probe: string; protocol: any; expect: [string, string?][] }[] = [
    { name: "reasoning control dropped", naughty: { dropReasoning: true }, probe: "R2-thinking-off", protocol: "anthropic_messages", expect: [["REQUEST_REWRITE", "thinking"], ["PARAM_IGNORED"]] },
    { name: "cache_control dropped", naughty: { dropCacheControl: true }, probe: "G6-prompt-cache-multiturn", protocol: "anthropic_messages", expect: [["REQUEST_REWRITE", "cache_control"]] },
    { name: "stop sequences dropped", naughty: { dropStop: true }, probe: "P1-stop-sequence", protocol: "gemini_generate", expect: [["REQUEST_REWRITE", "stop sequences dropped"]] },
    { name: "built-in web_search tool dropped", naughty: { dropBuiltinTools: true }, probe: "T1-web-search-sync", protocol: "openai_responses", expect: [["REQUEST_REWRITE", "did not reach the upstream"], ["INCONCLUSIVE", "no server-side tool execution"]] },
    { name: "Gemini googleSearch dropped", naughty: { dropBuiltinTools: true }, probe: "T1-web-search-sync", protocol: "gemini_generate", expect: [["REQUEST_REWRITE", "did not reach the upstream"]] },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const gw = await startNaughtyGateway(mock.url, c.naughty);
      try {
        const { findings } = await probeOnce(mockTarget("naughty", gw.url, mock.url), c.probe, c.protocol);
        for (const [label, text] of c.expect) assert.ok(has(findings, label, text), `expected ${label}${text ? ` "${text}"` : ""}, got:\n${describeFindings(findings)}`);
      } finally {
        await gw.close();
      }
    });
  }

  test("dropped anthropic-beta values are detected (header rewrite)", async () => {
    // 一个会丢掉 anthropic-beta 里未知值的网关
    const { createServer } = await import("node:http");
    const srv = createServer(async (req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      const headers: Record<string, string> = { "content-type": "application/json" };
      for (const h of ["x-api-key", "anthropic-version", "x-app"]) if (typeof req.headers[h] === "string") headers[h] = req.headers[h] as string;
      headers["anthropic-beta"] = String(req.headers["anthropic-beta"] ?? "").split(",").filter((x) => !x.includes("zz-test")).join(",");
      const r = await fetch(mock.url + req.url, { method: "POST", headers, body: raw });
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(await r.text());
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    try {
      const url = `http://127.0.0.1:${(srv.address() as import("node:net").AddressInfo).port}`;
      const { findings } = await probeOnce(mockTarget("gw", url, mock.url), "K-CC3-beta-unknown-value", "anthropic_messages");
      assert.ok(has(findings, "REQUEST_REWRITE", "anthropic-beta values dropped"), describeFindings(findings));
    } finally {
      await new Promise((ok) => srv.close(ok));
    }
  });

  test("effort that has no effect is caught by the cross-probe comparison", async () => {
    const gw = await startNaughtyGateway(mock.url, { dropReasoning: true });
    try {
      const probes = PROBES.filter((p) => p.id === "R1-effort-low" || p.id === "R1-effort-high");
      const t = mockTarget("naughty", gw.url, mock.url);
      const data = await runSuite({ targets: { naughty: t }, targetNames: ["naughty"], probes, protocols: ["openai_chat"] });
      assert.ok(has(data.findings, "PARAM_IGNORED", "no measurable effect"), describeFindings(data.findings));
      // 对照：不改写的网关，高强度的推理量明显更大
      const clean = await runSuite({ targets: { m: mockTarget("m", mock.url, mock.url) }, targetNames: ["m"], probes, protocols: ["openai_chat"] });
      assert.ok(!has(clean.findings, "PARAM_IGNORED"), describeFindings(clean.findings));
    } finally {
      await gw.close();
    }
  });

  test("schema matrix classifies rejected / enforced / violated against the mock", async () => {
    const t = mockTarget("m", mock.url, mock.url);
    const a = await probeOnce(t, "SM-minimum", "anthropic_messages");
    assert.equal(a.run.outcome, "rejected(400)"); // Anthropic 不支持 minimum
    const o = await probeOnce(t, "SM-enum", "openai_chat");
    assert.equal(o.run.outcome, "enforced");
  });

  test("custom tool and previous_response_id chain round-trip through the mock", async () => {
    const t = mockTarget("m", mock.url, mock.url);
    const c = await probeOnce(t, "T3-custom-tool", "openai_responses");
    assert.equal(c.findings.length, 0, describeFindings(c.findings));
    const p = await probeOnce(t, "T5-previous-response-id", "openai_responses");
    assert.equal(p.findings.length, 0, describeFindings(p.findings));
    const bogus = await probeOnce(t, "T6-previous-response-id-bogus", "openai_responses");
    assert.equal(bogus.findings.length, 0, describeFindings(bogus.findings));
  });
});
