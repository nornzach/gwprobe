// 召回测试（慢，约 1–2 分钟）：npm run recall
// 把上游 issue 里记录的网关缺陷（test/helpers/fault_catalog.ts）逐个复现到透传网关上，断言 gwprobe 能把它们扫出来。
// 对照组（干净透传网关）必须零发现，否则任何"检出"都不可信。
//
// 两种场景：
//   full  网关的上游渠道就是 gwprobe 的 mock，能读到 mock 日志（自建 LiteLLM / new-api 的情形）
//   bb    黑盒：只有响应 + 直连基线（OpenRouter、商业中转站的情形）；日志 URL 指向一个连不上的地址
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadProbes } from "../src/config.ts";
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

const KNOWN_LABELS = [
  "MISSING", "EXTRA", "TYPE_CHANGED", "ENUM_REMAPPED", "ORDER_CHANGED", "ID_SHAPE",
  "ACCEPT_FLIP", "REJECT_FLIP", "SEMANTIC_DEGRADED", "PARAM_IGNORED", "STREAM_GRAMMAR",
  "STREAM_BUFFERED", "USAGE_ARITH", "REQUEST_REWRITE", "RESPONSE_REWRITE", "UPSTREAM_INVALID",
  "SIGNATURE_FORGED", "LIMIT_DIFF",
] as const;

const FAULT_EXPECTED_LABELS: Record<string, string[]> = {
  "error-envelope-newapi": ["ENUM_REMAPPED", "MISSING", "TYPE_CHANGED"],
  "count-tokens-404": ["REJECT_FLIP", "MISSING"],
  "finish-reason-tool-as-stop": ["ENUM_REMAPPED", "SEMANTIC_DEGRADED"],
  "cache-control-stripped-all": ["USAGE_ARITH", "PARAM_IGNORED", "SEMANTIC_DEGRADED", "ACCEPT_FLIP", "REQUEST_REWRITE"],
  "usage-in-final-choice-chunk": ["STREAM_GRAMMAR", "USAGE_ARITH", "MISSING"],
  "internal-param-leak": ["REQUEST_REWRITE", "UPSTREAM_INVALID"],
  "model-name-rewritten": ["ENUM_REMAPPED", "REQUEST_REWRITE"],
  "tool-name-sanitized": ["ENUM_REMAPPED", "SEMANTIC_DEGRADED", "REQUEST_REWRITE", "ACCEPT_FLIP"],
  "responses-fc-name-dropped": ["REQUEST_REWRITE", "UPSTREAM_INVALID", "REJECT_FLIP"],
};

const EXPECTED_S4_FAULTS = new Set([
  "error-envelope-newapi",
  "sse-id-changes",
  "usage-in-final-choice-chunk",
]);

function expectedLabels(fault: (typeof FAULTS)[number], journal: boolean): Set<string> {
  const s = new Set<string>(FAULT_EXPECTED_LABELS[fault.id] ?? []);
  for (const label of KNOWN_LABELS) {
    if (fault.note.includes(label)) s.add(label);
  }
  if (/\bREJECT\b/.test(fault.note)) s.add("REJECT_FLIP");
  if (/错误信封/.test(fault.note)) { s.add("MISSING"); s.add("TYPE_CHANGED"); }
  if (/签名/.test(fault.note)) { s.add("SIGNATURE_FORGED"); s.add("MISSING"); s.add("REJECT_FLIP"); }
  if (/P11-count-tokens|H2|D2-stream-include-usage|G6|K-CC6|H3/.test(fault.note)) {
    s.add("USAGE_ARITH"); s.add("MISSING"); s.add("SEMANTIC_DEGRADED"); s.add("PARAM_IGNORED");
    if (journal) s.add("REQUEST_REWRITE");
  }
  if (/E4-json-schema|P1-stop|P2-max-tokens|R4-effort|B3-forced|P5-consecutive|LIM-image|系统|system|回显|model/i.test(fault.note)) {
    s.add("SEMANTIC_DEGRADED"); s.add("PARAM_IGNORED"); s.add("MISSING"); s.add("ENUM_REMAPPED"); s.add("REJECT_FLIP");
    if (journal) { s.add("REQUEST_REWRITE"); s.add("UPSTREAM_INVALID"); }
  }
  if (/工具参数不是合法 JSON/.test(fault.note)) { s.add("STREAM_GRAMMAR"); s.add("TYPE_CHANGED"); s.add("SEMANTIC_DEGRADED"); }
  // In black-box mode, request-side mutations surface via downstream rejection or semantic degradation.
  if (!journal && s.has("REQUEST_REWRITE")) {
    s.add("UPSTREAM_INVALID"); s.add("REJECT_FLIP"); s.add("SEMANTIC_DEGRADED"); s.add("PARAM_IGNORED"); s.add("MISSING");
  }
  return s;
}

test("recall: every upstream-issue fault is caught; the clean gateway has zero findings", { timeout: 600_000 }, async () => {
  const m = await startMock({ port: 0 });
  const models = Object.fromEntries(PROTOCOLS.map((p) => [p, "mock-model"]));
  const mk = (name: string, url: string, journal: boolean): Target => ({ name, base_url: url, api_key: "mock", protocols: [...PROTOCOLS], models, upstream_mock: { journal_url: journal ? m.url : "http://127.0.0.1:9" } });
  let dir: string | undefined;
  try {
    // 基线只跑一次，存成快照复用
    const base = await runSuite({ targets: { base: mk("base", m.url, false) }, targetNames: ["base"], probes, protocols: [...PROTOCOLS], concurrency: 8 });
    const baselineDir = mkdtempSync(join(tmpdir(), "gwprobe-recall-"));
    dir = baselineDir;
    for (const r of base.runs) writeFileSync(join(baselineDir, `${r.probe_id}.${r.protocol}.json`), JSON.stringify(r));

    const scan = async (id: string, url: string, journal: boolean) =>
      real((await runSuite({ targets: { gw: mk(id, url, journal) }, targetNames: ["gw"], baseline: { dir: baselineDir }, probes, protocols: [...PROTOCOLS], concurrency: 8 })).findings);

    for (const journal of [true, false]) {
      const clean = await startFaultGateway(m.url, null);
      const cleanFindings = await scan("clean", clean.url, journal);
      await clean.close();
      assert.equal(cleanFindings.length, 0, `clean gateway (${journal ? "full" : "bb"}) must have zero findings, got:\n${cleanFindings.slice(0, 5).map((f) => `${f.probe_id}/${f.protocol} ${f.label}: ${f.message}`).join("\n")}`);
    }

    const missed: string[] = [];
    const rows: string[] = [];
    for (const f of FAULTS) {
      for (const journal of [true, false]) {
        if (!journal && (JOURNAL_ONLY.has(f.id) || MOCK_LIMITED.has(f.id) || BENIGN.has(f.id))) continue;
        const gw = await startFaultGateway(m.url, f);
        const found = await scan(f.id, gw.url, journal);
        const applied = gw.state.applied;
        await gw.close();
        const mode = journal ? "full" : "bb";
        const worst = found.map((x) => x.severity).sort()[0] ?? "-";
        rows.push(`${f.id.padEnd(40)} ${mode.padEnd(5)} applied=${String(applied).padStart(4)} findings=${String(found.length).padStart(5)} worst=${worst}`);
        if (applied === 0) missed.push(`${f.id} [${mode}]: the fault never took effect (a probe must exercise this scenario, or the fault hook is broken)`);
        else if (BENIGN.has(f.id)) {
          if (worst === "S1" || worst === "S2" || worst === "S3") missed.push(`${f.id} [${mode}]: a benign re-serialization was reported as ${worst}`);
        } else if (!found.length) {
          missed.push(`${f.id} [${mode}]: NOT DETECTED — ${f.src}`);
        } else {
          const want = expectedLabels(f, journal);
          const gotLabels = [...new Set(found.map((x) => x.label))];
          if (want.size && !gotLabels.some((l) => want.has(l))) {
            missed.push(`${f.id} [${mode}]: wrong label(s) [${gotLabels.join(",")}] (expected one of [${[...want].join(",")}]) — ${f.note}`);
          }
          if (worst === "S4" && !/S4/.test(f.note) && !EXPECTED_S4_FAULTS.has(f.id)) {
            missed.push(`${f.id} [${mode}]: only S4 finding(s) [${gotLabels.join(",")}] — too weak for fault (${f.note})`);
          }
        }
      }
    }
    console.log(rows.join("\n"));
    assert.deepEqual(missed, [], `\n${missed.join("\n")}`);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
    await m.close();
  }
});
