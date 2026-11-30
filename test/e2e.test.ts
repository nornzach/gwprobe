// 端到端：(1) 直连 mock 自比应零发现；(2) 坏网关的每种改写都应被检测到。
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { fingerprint } from "../src/fingerprint.ts";
import { loadProbes } from "../src/config.ts";
import { discoverPacks } from "../src/packs.ts";
import { startMock, type MockServer } from "../src/mock/server.ts";
import { evaluate } from "../src/oracle.ts";
import { runProbe } from "../src/runner.ts";
import { runSuite } from "../src/suite.ts";
import { startNaughtyGateway, type Naughty } from "./helpers/naughty_gateway.ts";
import { PROBES, describeFindings, has, mockTarget, probeOnce } from "./helpers/suite.ts";

let mock: MockServer;
before(async () => {
  mock = await startMock({ port: 0 });
});
after(async () => {
  await mock.close();
});

test("self-check: every probe against the mock, diffed against itself, yields no findings", async () => {
  const target = mockTarget("mock-direct", mock.url, mock.url);
  const problems: string[] = [];
  for (const p of PROBES) {
    for (const proto of p.protocols) {
      const base = await runProbe(p, target, proto);
      const run = await runProbe(p, target, proto);
      const fs = evaluate(p, run, base);
      if (fs.length) problems.push(`${p.id}/${proto}:\n${describeFindings(fs)}`);
    }
  }
  assert.equal(problems.length, 0, problems.join("\n\n"));
});

describe("naughty gateway: each rewrite is detected", () => {
  const cases: { name: string; naughty: Naughty; probe: string; protocol: any; expect: [string, string?][] }[] = [
    {
      name: "injected system prompt",
      naughty: { injectSystem: true },
      probe: "A1-single-tool-roundtrip",
      protocol: "openai_chat",
      expect: [["REQUEST_REWRITE", "injected a system prompt"]],
    },
    {
      name: "strict dropped → invalid strict schema slips through",
      naughty: { dropStrict: true },
      probe: "E2-strict-tool-missing-ap",
      protocol: "openai_chat",
      expect: [["ACCEPT_FLIP"], ["REQUEST_REWRITE", "strict dropped"]],
    },
    {
      name: "arguments string → object",
      naughty: { argsToObject: true },
      probe: "A1-single-tool-roundtrip",
      protocol: "openai_chat",
      expect: [["TYPE_CHANGED", "arguments is object"]],
    },
    {
      name: "placeholder thought signature (Anthropic upstream rejects)",
      naughty: { forgeSignature: true },
      probe: "C1-reasoning-signature-roundtrip",
      protocol: "anthropic_messages",
      expect: [["SIGNATURE_FORGED"], ["REJECT_FLIP"]],
    },
    {
      name: "placeholder thought signature (Gemini-style upstream accepts silently)",
      naughty: { forgeSignature: true },
      probe: "C1-reasoning-signature-roundtrip",
      protocol: "openai_chat",
      expect: [["SIGNATURE_FORGED"]],
    },
    {
      name: "missing [DONE]",
      naughty: { dropDone: true },
      probe: "D1-stream-tool-call",
      protocol: "openai_chat",
      expect: [["STREAM_GRAMMAR", "missing [DONE]"]],
    },
    {
      name: "default max_tokens fills a malformed request",
      naughty: { defaultMaxTokens: 32000 },
      probe: "F2-malformed-request",
      protocol: "anthropic_messages",
      expect: [["ACCEPT_FLIP"], ["REQUEST_REWRITE", "max tokens = 32000"]],
    },
    {
      name: "invalid upstream arguments silently repaired",
      naughty: { repairArgs: true },
      probe: "A4-upstream-invalid-args",
      protocol: "openai_chat",
      expect: [["RESPONSE_REWRITE", "silently repaired"]],
    },
    {
      name: "disable_parallel_tool_use dropped",
      naughty: { dropParallel: true },
      probe: "B2-parallel-false",
      protocol: "anthropic_messages",
      expect: [["REQUEST_REWRITE", "parallel_tool_calls:false was dropped"], ["SEMANTIC_DEGRADED", "expected ≤ 1"]],
    },
  ];

  for (const c of cases) {
    test(c.name, async () => {
      const gw = await startNaughtyGateway(mock.url, c.naughty);
      try {
        const { findings } = await probeOnce(mockTarget("naughty", gw.url, mock.url), c.probe, c.protocol);
        for (const [label, text] of c.expect) {
          assert.ok(has(findings, label, text), `expected ${label}${text ? ` "${text}"` : ""}, got:\n${describeFindings(findings)}`);
        }
      } finally {
        await gw.close();
      }
    });
  }

  test("default max_tokens 32000 is fingerprinted as CLIProxyAPI", async () => {
    const gw = await startNaughtyGateway(mock.url, { defaultMaxTokens: 32000 });
    try {
      const { run } = await probeOnce(mockTarget("naughty", gw.url, mock.url), "F2-malformed-request", "anthropic_messages");
      const hints = fingerprint([run]).naughty ?? [];
      assert.ok(hints.some((h) => h.hint.family === "CLIProxyAPI"), JSON.stringify(hints));
    } finally {
      await gw.close();
    }
  });

  test("clean passthrough gateway yields no findings", async () => {
    const gw = await startNaughtyGateway(mock.url, {});
    try {
      const problems: string[] = [];
      for (const p of PROBES) {
        for (const proto of p.protocols) {
          const { findings } = await probeOnce(mockTarget("clean", gw.url, mock.url), p.id, proto);
          if (findings.length) problems.push(`${p.id}/${proto}:\n${describeFindings(findings)}`);
        }
      }
      assert.equal(problems.length, 0, problems.join("\n\n"));
    } finally {
      await gw.close();
    }
  });

  test("suite path covers pack bad-role probes and cross-probe reasoning compare cleanly", async () => {
    const allProbes = loadProbes("probes", discoverPacks(["packs"]));
    const wanted = new Set(["ID-ant-err-bad-role", "ID-oai-err-bad-role", "R1-effort-low", "R1-effort-high"]);
    const probes = allProbes.filter((p) => wanted.has(p.id));
    assert.equal(probes.length, 4);
    const data = await runSuite({
      targets: { direct: mockTarget("direct", mock.url, mock.url) },
      targetNames: ["direct"],
      probes,
      protocols: ["openai_chat", "anthropic_messages", "openai_responses", "gemini_generate"],
    });
    const real = data.findings.filter((f) => f.label !== "INCONCLUSIVE");
    assert.equal(real.length, 0, describeFindings(real));
  });
});
