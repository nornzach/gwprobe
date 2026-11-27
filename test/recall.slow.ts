// 召回测试（慢，约 1–2 分钟）：npm run recall
// 把上游 issue 里记录的网关缺陷（test/helpers/fault_catalog.ts）逐个复现到透传网关上，断言 gwprobe 能把它们扫出来。
// 对照组（干净透传网关）必须零发现，否则任何"检出"都不可信。
//
// 两种场景：
//   full  网关的上游渠道就是 gwprobe 的 mock，能读到 mock 日志（自建 LiteLLM / new-api 的情形）
//   bb    黑盒：只有响应 + 直连基线（OpenRouter、商业中转站的情形）；日志 URL 指向一个连不上的地址
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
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

test("recall: every upstream-issue fault is caught; the clean gateway has zero findings", { timeout: 600_000 }, async () => {
  const m = await startMock({ port: 0 });
  const models = Object.fromEntries(PROTOCOLS.map((p) => [p, "mock-model"]));
  const mk = (name: string, url: string, journal: boolean): Target => ({ name, base_url: url, api_key: "mock", protocols: [...PROTOCOLS], models, upstream_mock: { journal_url: journal ? m.url : "http://127.0.0.1:9" } });
  try {
    // 基线只跑一次，存成快照复用
    const base = await runSuite({ targets: { base: mk("base", m.url, false) }, targetNames: ["base"], probes, protocols: [...PROTOCOLS], concurrency: 8 });
    const dir = mkdtempSync(join(tmpdir(), "gwprobe-recall-"));
    for (const r of base.runs) writeFileSync(join(dir, `${r.probe_id}.${r.protocol}.json`), JSON.stringify(r));

    const scan = async (id: string, url: string, journal: boolean) =>
      real((await runSuite({ targets: { gw: mk(id, url, journal) }, targetNames: ["gw"], baseline: { dir }, probes, protocols: [...PROTOCOLS], concurrency: 8 })).findings);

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
        } else if (!found.length) missed.push(`${f.id} [${mode}]: NOT DETECTED — ${f.src}`);
      }
    }
    console.log(rows.join("\n"));
    assert.deepEqual(missed, [], `\n${missed.join("\n")}`);
  } finally {
    await m.close();
  }
});
