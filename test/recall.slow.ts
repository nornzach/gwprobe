// 召回测试（慢，约 2.5 分钟）：npm run recall
// 把上游 issue 里记录的网关缺陷（test/helpers/fault_catalog.ts）逐个复现到透传网关上，断言 gwprobe 能把它们扫出来。
// 对照组（干净透传网关）必须零发现，否则任何"检出"都不可信。
//
// 两种场景：
//   full  网关的上游渠道就是 gwprobe 的 mock，能读到 mock 日志（自建 LiteLLM / new-api 的情形）
//   bb    黑盒：只有响应 + 直连基线（OpenRouter、商业中转站的情形）；不配置 upstream_mock
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadProbes } from "../src/config.ts";
import { confirmedFindings } from "../src/insights.ts";
import { startMock } from "../src/mock/server.ts";
import { discoverPacks, packRoots } from "../src/packs.ts";
import { runSuite } from "../src/suite.ts";
import { PROTOCOLS, type Finding, type Target } from "../src/types.ts";
import { FAULTS } from "./helpers/fault_catalog.ts";
import { startFaultGateway } from "./helpers/fault_gateway.ts";

/** 只有读得到 mock 日志才看得见的改写（黑盒下上游不报错就没有任何可观测差异） */
const JOURNAL_ONLY = new Set(["empty-content-sanitized", "dots-in-tool-only-turn", "stop-seq-as-string", "tool-result-is-error-dropped", "tool-id-rewritten", "internal-param-leak", "system-to-developer", "responses-fc-name-dropped"]);
/** mock 本身模拟不出差别（缓存按 run 而不是前缀计；mock 总是会调用强制工具）：黑盒下不下结论，真实上游上由 G6/H3/B3 负责 */
const MOCK_LIMITED = new Set(["cache-prefix-perturbed", "tool-choice-downgraded"]);
/** 本身无害（只是重新序列化），只要求不被当成 S1/S2 */
const BENIGN = new Set(["tool-args-pretty-whitespace"]);

const probes = loadProbes("probes", discoverPacks(packRoots([])))
  .filter((p) => !p.id.startsWith("AUTO") && p.cost !== "high")
  .map((p) => ({ ...p, reference: undefined }));

const real = (fs: Finding[]) => fs.filter((f) => f.label !== "INCONCLUSIVE");

const FAULT_EXPECTED_LABELS: Record<string, string[]> = {
  "ghost-tool-call": ["STREAM_GRAMMAR", "EXTRA", "SEMANTIC_DEGRADED", "MISSING"],
  "drop-text-after-thinking": ["SEMANTIC_DEGRADED", "MISSING"],
  "truncated-args-looks-ok": ["STREAM_GRAMMAR", "TYPE_CHANGED", "SEMANTIC_DEGRADED"],
  "empty-content-sanitized": ["REQUEST_REWRITE"],
  "dots-in-tool-only-turn": ["REQUEST_REWRITE", "UPSTREAM_INVALID"],
  "reasoning-tokens-zero": ["USAGE_ARITH", "MISSING"],
  "stream-usage-missing": ["MISSING", "STREAM_GRAMMAR"],
  "cached-tokens-zero": ["MISSING", "SEMANTIC_DEGRADED", "USAGE_ARITH"],
  "model-substituted": ["ENUM_REMAPPED", "RESPONSE_REWRITE"],
  "reasoning-replay-stripped": ["MISSING", "SIGNATURE_FORGED", "REJECT_FLIP", "REQUEST_REWRITE"],
  "thinking-to-text-downgrade": ["REQUEST_REWRITE", "UPSTREAM_INVALID", "SEMANTIC_DEGRADED", "MISSING"],
  "error-envelope-newapi": ["ENUM_REMAPPED", "MISSING", "TYPE_CHANGED"],
  "count-tokens-404": ["REJECT_FLIP", "MISSING"],
  "stop-seq-as-string": ["REQUEST_REWRITE", "UPSTREAM_INVALID"],
  "responses-keepalive-event": ["STREAM_GRAMMAR", "EXTRA"],
  "midstream-error-string-code": ["STREAM_GRAMMAR"],
  "finish-reason-tool-as-stop": ["ENUM_REMAPPED", "SEMANTIC_DEGRADED"],
  "length-as-stop": ["ENUM_REMAPPED", "PARAM_IGNORED", "SEMANTIC_DEGRADED"],
  "cache-control-stripped-all": ["USAGE_ARITH", "PARAM_IGNORED", "SEMANTIC_DEGRADED", "ACCEPT_FLIP", "REQUEST_REWRITE"],
  "tool-choice-downgraded": ["REQUEST_REWRITE"],
  "images-dropped": ["REQUEST_REWRITE", "PARAM_IGNORED", "SEMANTIC_DEGRADED", "ACCEPT_FLIP"],
  "response-format-dropped": ["PARAM_IGNORED", "SEMANTIC_DEGRADED", "REQUEST_REWRITE", "MISSING"],
  "usage-inflated": ["USAGE_ARITH", "RESPONSE_REWRITE"],
  "effort-saturated-high": ["REQUEST_REWRITE", "SEMANTIC_DEGRADED", "PARAM_IGNORED"],
  "merge-adjacent-same-role": ["REQUEST_REWRITE", "REJECT_FLIP", "SEMANTIC_DEGRADED"],
  "sse-id-changes": ["STREAM_GRAMMAR"],
  "thinking-delta-in-text-block": ["STREAM_GRAMMAR", "MISSING"],
  "duplicate-block-stop": ["STREAM_GRAMMAR"],
  "text-as-empty-input-json": ["STREAM_GRAMMAR", "SEMANTIC_DEGRADED", "MISSING"],
  "usage-in-final-choice-chunk": ["STREAM_GRAMMAR", "USAGE_ARITH", "MISSING"],
  "stream-drops-all-tool-args": ["STREAM_GRAMMAR", "TYPE_CHANGED", "SEMANTIC_DEGRADED"],
  "duplicate-args-delta": ["STREAM_GRAMMAR", "TYPE_CHANGED", "SEMANTIC_DEGRADED"],
  "tool-result-is-error-dropped": ["REQUEST_REWRITE", "UPSTREAM_INVALID"],
  "blank-assistant-after-tool-calls": ["REQUEST_REWRITE", "UPSTREAM_INVALID", "REJECT_FLIP"],
  "tool-id-rewritten": ["REQUEST_REWRITE", "UPSTREAM_INVALID", "REJECT_FLIP"],
  "reasoning-leaks-into-content": ["SEMANTIC_DEGRADED", "MISSING", "RESPONSE_REWRITE"],
  "null-body-200": ["SEMANTIC_DEGRADED", "MISSING", "STREAM_GRAMMAR"],
  "internal-param-leak": ["REQUEST_REWRITE", "UPSTREAM_INVALID"],
  "stream-usage-undercount": ["USAGE_ARITH", "MISSING", "STREAM_GRAMMAR"],
  "anthropic-stream-no-terminal": ["STREAM_GRAMMAR", "MISSING"],
  "stream-cut-midway": ["STREAM_GRAMMAR", "MISSING"],
  "responses-usage-lost": ["MISSING", "USAGE_ARITH"],
  "responses-args-object": ["TYPE_CHANGED", "STREAM_GRAMMAR"],
  "system-to-developer": ["REQUEST_REWRITE", "UPSTREAM_INVALID"],
  "model-name-rewritten": ["ENUM_REMAPPED", "REQUEST_REWRITE"],
  "tool-name-sanitized": ["ENUM_REMAPPED", "SEMANTIC_DEGRADED", "REQUEST_REWRITE", "ACCEPT_FLIP"],
  "cache-control-overflow": ["UPSTREAM_INVALID", "REJECT_FLIP", "REQUEST_REWRITE"],
  "responses-nonfunction-tools-dropped": ["REQUEST_REWRITE", "PARAM_IGNORED", "REJECT_FLIP", "SEMANTIC_DEGRADED"],
  "system-prompt-dropped": ["REQUEST_REWRITE", "SEMANTIC_DEGRADED", "PARAM_IGNORED", "MISSING"],
  "nonstream-empty-content": ["SEMANTIC_DEGRADED", "MISSING"],
  "responses-callid-inconsistent": ["STREAM_GRAMMAR", "ID_SHAPE", "MISSING"],
  "cache-prefix-perturbed": ["REQUEST_REWRITE", "USAGE_ARITH", "SEMANTIC_DEGRADED"],
  "cache-hit-deducted-twice": ["USAGE_ARITH"],
  "count-tokens-fake-200": ["SEMANTIC_DEGRADED", "USAGE_ARITH", "ACCEPT_FLIP", "RESPONSE_REWRITE", "MISSING"],
  "max-tokens-below-thinking-budget": ["REJECT_FLIP", "UPSTREAM_INVALID", "REQUEST_REWRITE"],
  "responses-fc-name-dropped": ["REQUEST_REWRITE", "UPSTREAM_INVALID", "REJECT_FLIP"],
  "responses-foreign-event-leak": ["STREAM_GRAMMAR"],
};

const EXPECTED_S4_FAULTS = new Set([
  "error-envelope-newapi",
  "sse-id-changes",
  "usage-in-final-choice-chunk",
]);

/** 仅产出原始观察（raw finding）、有意不升级为 effective finding 的缺陷集合（例如未对照账单/非必选/别名类观察） */
const RAW_ONLY_FULL = new Set([
  "drop-text-after-thinking",
  "cached-tokens-zero",
  "model-substituted",
  "error-envelope-newapi",
  "count-tokens-404",
  "sse-id-changes",
  "reasoning-leaks-into-content",
  "responses-usage-lost",
  "count-tokens-fake-200",
]);

/** 无 mock 上游日志的黑盒模式下，缺乏直连同输入配对因果证据而退化为仅 raw finding 的缺陷集合 */
const RAW_ONLY_BB = new Set([
  ...RAW_ONLY_FULL,
  "reasoning-replay-stripped",
  "thinking-to-text-downgrade",
  "images-dropped",
  "merge-adjacent-same-role",
  "stream-drops-all-tool-args",
  "blank-assistant-after-tool-calls",
  "model-name-rewritten",
  "cache-control-overflow",
  "responses-nonfunction-tools-dropped",
  "nonstream-empty-content",
]);

function expectedLabels(fault: (typeof FAULTS)[number]): Set<string> {
  const list = FAULT_EXPECTED_LABELS[fault.id];
  if (!list?.length) throw new Error(`missing explicit FAULT_EXPECTED_LABELS for ${fault.id}`);
  return new Set(list);
}

test("recall: every upstream-issue fault is caught; the clean gateway has zero findings", { timeout: 600_000 }, async () => {
  const m = await startMock({ port: 0 });
  const models = Object.fromEntries(PROTOCOLS.map((p) => [p, "mock-model"]));
  const mk = (name: string, url: string, journal: boolean): Target => ({ name, base_url: url, api_key: "mock", protocols: [...PROTOCOLS], models, upstream_mock: journal ? { journal_url: m.url } : {} });
  let dir: string | undefined;
  try {
    // 基线只跑一次，存成快照复用
    const base = await runSuite({ targets: { base: mk("base", m.url, false) }, targetNames: ["base"], probes, protocols: [...PROTOCOLS], concurrency: 8 });
    const baselineDir = mkdtempSync(join(tmpdir(), "gwprobe-recall-"));
    dir = baselineDir;
    for (const r of base.runs) writeFileSync(join(baselineDir, `${r.probe_id}.${r.protocol}.json`), JSON.stringify(r));

    const scan = async (id: string, url: string, journal: boolean) => {
      const data = await runSuite({ targets: { gw: mk(id, url, journal) }, targetNames: ["gw"], baseline: { dir: baselineDir }, probes, protocols: [...PROTOCOLS], concurrency: 8 });
      return { raw: real(data.findings), effective: real([...confirmedFindings(data)]) };
    };

    for (const journal of [true, false]) {
      const clean = await startFaultGateway(m.url, null);
      const { raw: cleanRaw, effective: cleanEff } = await scan("clean", clean.url, journal);
      await clean.close();
      assert.equal(cleanRaw.length, 0, `clean gateway (${journal ? "full" : "bb"}) raw must have zero findings, got:\n${cleanRaw.slice(0, 5).map((f) => `${f.probe_id}/${f.protocol} ${f.label}: ${f.message}`).join("\n")}`);
      assert.equal(cleanEff.length, 0, `clean gateway (${journal ? "full" : "bb"}) effective must have zero findings`);
    }

    const perFaultRows: string[][] = Array.from({ length: FAULTS.length }, () => []);
    const perFaultMissed: string[][] = Array.from({ length: FAULTS.length }, () => []);
    let faultIdx = 0;
    const worker = async () => {
      while (faultIdx < FAULTS.length) {
        const idx = faultIdx++;
        const f = FAULTS[idx]!;
        for (const journal of [true, false]) {
          if (!journal && (JOURNAL_ONLY.has(f.id) || MOCK_LIMITED.has(f.id) || BENIGN.has(f.id))) continue;
          const gw = await startFaultGateway(m.url, f);
          const { raw: found, effective } = await scan(f.id, gw.url, journal);
          const applied = gw.state.applied;
          await gw.close();
          const mode = journal ? "full" : "bb";
          const worst = found.map((x) => x.severity).sort()[0] ?? "-";
          const effWorst = effective.map((x) => x.severity).sort()[0] ?? "-";
          perFaultRows[idx]!.push(`${f.id.padEnd(40)} ${mode.padEnd(5)} applied=${String(applied).padStart(4)} raw=${String(found.length).padStart(4)} eff=${String(effective.length).padStart(4)} worst=${worst}/${effWorst}`);
          if (applied === 0) perFaultMissed[idx]!.push(`${f.id} [${mode}]: the fault never took effect (a probe must exercise this scenario, or the fault hook is broken)`);
          else if (BENIGN.has(f.id)) {
            if (worst === "S1" || worst === "S2" || worst === "S3" || effWorst === "S1" || effWorst === "S2" || effWorst === "S3") perFaultMissed[idx]!.push(`${f.id} [${mode}]: a benign re-serialization was reported as ${worst}/${effWorst}`);
          } else if (!found.length) {
            perFaultMissed[idx]!.push(`${f.id} [${mode}]: NOT DETECTED — ${f.src}`);
          } else {
            const want = expectedLabels(f);
            const gotLabels = [...new Set(found.map((x) => x.label))];
            if (!gotLabels.some((l) => want.has(l))) {
              perFaultMissed[idx]!.push(`${f.id} [${mode}]: wrong raw label(s) [${gotLabels.join(",")}] (expected one of [${[...want].join(",")}]) — ${f.note}`);
            }
            if (worst === "S4" && !/S4/.test(f.note) && !EXPECTED_S4_FAULTS.has(f.id)) {
              perFaultMissed[idx]!.push(`${f.id} [${mode}]: only S4 finding(s) [${gotLabels.join(",")}] — too weak for fault (${f.note})`);
            }
            const allowRawOnly = journal ? RAW_ONLY_FULL.has(f.id) : RAW_ONLY_BB.has(f.id);
            if (!allowRawOnly && !effective.length) {
              perFaultMissed[idx]!.push(`${f.id} [${mode}]: expected at least 1 effectiveFinding, got 0 (raw=[${gotLabels.join(",")}])`);
            }
          }
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    const rows = perFaultRows.flat();
    const missed = perFaultMissed.flat();
    console.log(rows.join("\n"));
    assert.deepEqual(missed, [], `\n${missed.join("\n")}`);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
    await m.close();
  }
});
