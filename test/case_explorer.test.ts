import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, Script } from "node:vm";
import type { CaseEntry } from "../src/casebook.ts";
import { caseExplorerHtml } from "../src/case_explorer_render.ts";

interface Page {
  total: number; observations: number; wireSamples: number; findingCount: number; page: number; pages: number; size: number;
  items: { row: CaseEntry; peak?: number }[];
}
const script = new Script(readFileSync(new URL("../src/ui/case_explorer.js", import.meta.url), "utf8"));
const doc = Object.assign(new EventTarget(), { readyState: "loading" });
const win = new EventTarget() as EventTarget & { gwprobeExplore: {
  select(rows: CaseEntry[], params: URLSearchParams): Page;
  caseHref(params: URLSearchParams, changes: Record<string, string | number | null>): string;
} };
const context = createContext({ document: doc, window: win, location: { hash: "" }, history: { state: null }, URLSearchParams });
script.runInContext(context);
const page = (rows: CaseEntry[], q = "") => win.gwprobeExplore.select(rows, new URLSearchParams(q));
const turn = (n: number, kind: "main" | "twin" | "sample" | "limit" = "main") => ({ turn: n, kind, expectedRequest: "原生字段应为字符串", actualRequest: "已发送字符串", expectedResponse: "应验证返回值", actualResponse: "已记录回复结构", reason: "按保存的记录核对。" });
function entry(extra: Partial<CaseEntry> = {}): CaseEntry {
  return {
    id: "shared-id", title: "逐轮验证", group: "tools", target: "甲 + & 乙", protocol: "openai_chat", feature: "工具结果配对", verdict: "pass", label: "验证通过", policy: "场景验收", generated: true,
    notes: ["ID 命名是观察项"], walkthrough: { purpose: "验证配对", policy: "场景验收", verdict: "验证通过", reason: "已按调用标识回填", impact: "客户端可继续", next: "保留调用标识", turns: [turn(1)] },
    exchanges: [{ turn: 1, status: 200, total: 72, ttfb: 5 }], statuses: [200], times: [72], ttfb: [5], severity: [], tiers: [], findings: [], outcome: "passed", wire: [], capabilities: [], ...extra,
  };
}

test("the offline shell ships safe summaries, not raw exchanges or executable report text", () => {
  const title = '</script><img src=x onerror="bad">&\u2028\u2029';
  const row = entry({ title, endpoint: "POST https://demo.test/v1/chat/completions", target: "<unsafe&target>" });
  const raw = "original-private-wire-content";
  const noisy = { ...row, raw, exchange: { request_body: raw, json: raw }, exchanges: row.exchanges.map(x => ({ ...x, headers: { Authorization: raw } })),
    walkthrough: { ...row.walkthrough, turns: row.walkthrough.turns.map(t => ({ ...t, request_body: raw, events: [raw] })) } };
  const html = caseExplorerHtml([noisy], false);
  const block = html.match(/<script type="application\/json" class="ce-data">([\s\S]*?)<\/script>/)![1]!;
  assert.doesNotMatch(block, /[<>&\u2028\u2029]/);
  assert.doesNotMatch(html, /original-private-wire-content|<unsafe&target>|<img src|<script src=/);
  assert.deepEqual(JSON.parse(block), [row]);
  assert.match(html, /data-desktop="0"/);
  assert.match(caseExplorerHtml([row], true), /data-desktop="1"/);
  script.runInContext(context);
  assert.equal(getEventListeners(doc, "click").length, 1, "remounting a report cannot duplicate document click handling");
});

test("applying a form, following a page and removing a chip leave the rule group without losing route scope", () => {
  const original = new URLSearchParams({ target: "a + b", protocol: "openai_chat", wireStatus: "mixed", tier: "behavioral" });
  original.append("probe", "a"); original.append("probe", "b");
  const url = (changes: Record<string, string | number | null>) => {
    const href = win.gwprobeExplore.caseHref(original, changes);
    assert.match(href, /^#review\?/);
    const filters = new URLSearchParams(href.slice(8));
    assert.equal(filters.has("wireStatus"), false);
    assert.equal(filters.get("target"), "a + b"); assert.equal(filters.get("protocol"), "openai_chat");
    assert.deepEqual(filters.getAll("probe"), ["a", "b"]);
    return filters;
  };
  assert.equal(url({ http: "4xx", page: null }).get("http"), "4xx");
  assert.equal(url({ page: 3, size: 50 }).get("page"), "3");
  assert.equal(url({ tier: null, page: null }).has("tier"), false);
  assert.equal(original.get("wireStatus"), "mixed", "return to the unmodified source fragment");
});

test("filters keep the target, protocol, wire rule, round and observation provenance together", () => {
  const base = entry(), mixed = entry({
    verdict: "expected", outcome: "expected", capabilities: [0], severity: ["S3", "S4"], tiers: ["behavioral", "deterministic"], statuses: [200, 400, 401, 302],
    walkthrough: { ...base.walkthrough, turns: [turn(1), turn(2), turn(1, "twin"), { ...turn(1, "sample"), sample: 2 }] },
    exchanges: [{ turn: 1, status: 200, total: 80, ttfb: 9, stream: true }, { turn: 2, status: 400 }, { turn: 1, status: 401, twin: true }, { turn: 1, sample: 2, status: 302 }],
    wire: [{ rule: 0, turn: 1, ok: true }, { rule: 1, turn: 2, ok: false }, { rule: 0, turn: 1, twin: true, ok: false }],
    findings: [{ severity: "S3", tier: "behavioral", label: "TYPE_CHANGED", turn: 2 }, { severity: "S4", tier: "deterministic", label: "ID_SHAPE", turn: 1 }],
  });
  const shared = entry({ id: "shared-batch", exchanges: [{ turn: 1, status: 400, counted: false }], statuses: [400] });
  const rows = [mixed, shared, { ...mixed, target: "另一目标" }, { ...mixed, protocol: "openai_responses" as const }, entry()];
  const scope = new URLSearchParams({ target: mixed.target, protocol: mixed.protocol });
  const find = (filters: string) => page(rows, `${scope}&${filters}`);
  assert.equal(find("http=4xx&hide200=1").total, 2);
  assert.equal(find("http=4xx&hide200=1").observations, 2, "401 and 400 in the mixed case; the shared 400 is not a second request");
  assert.equal(find("http=400&turn=1&probe=shared-id").total, 0);
  assert.equal(find("http=401&turn=1&twin=1&rule=0&wire=fail").wireSamples, 1);
  assert.equal(find("http=401&turn=1&twin=0&rule=0&wire=fail").total, 0);
  assert.equal(find("http=400&rule=0&wire=fail").total, 0);
  assert.equal(find("http=other&sample=2&turn=1").observations, 1);
  assert.equal(find("http=other&rule=0").total, 0);
  assert.equal(find("sev=S3&tier=deterministic").total, 0);
  assert.equal(find("sev=S3&tier=behavioral&turn=1").total, 0);
  assert.equal(find("sev=S3&tier=behavioral&turn=2").findingCount, 1);
  assert.equal(find("outcome=expected&capability=0&http=400").total, 1);
  assert.equal(find("timing=ttfb&http=401").total, 0);
  assert.equal(find("timing=stream").total, 1);
  assert.equal(find("timing=buffered").total, 0);
  assert.equal(find("probe=shared-id&probe=shared-batch&verdict=pass,expected").total, 3);
  assert.equal(find("verdict=expected&verdict=pass").total, 3);
  assert.equal(find("q=工具结果配对").total, 3);
  assert.equal(find("q=已按调用标识回填").total, 3);
});

test("page sizes are bounded; timing samples, generation and skips have distinct denominators", () => {
  const rows = Array.from({ length: 57 }, (_, i) => entry({ id: `case-${i}`, exchanges: [{ turn: 1, status: 200, total: i + 1 }, { turn: 2, status: 200, total: i + 2 }] }));
  rows.push(entry({ id: "skip", skipped: "未配置模型", generated: false, statuses: [], exchanges: [] }));
  rows.push(entry({ id: "limit", generated: false, statuses: [200, 0], exchanges: [{ turn: 1, trial: 1, status: 200 }, { turn: 2, trial: 2, status: 0 }],
    walkthrough: { ...rows[0]!.walkthrough, turns: [turn(1, "limit"), turn(2, "limit")] } }));
  assert.equal(page(rows).items.length, 25);
  const last = page(rows, "size=50&page=999");
  assert.deepEqual([last.total, last.page, last.pages, last.items.length, last.items[0]!.row.id], [59, 2, 2, 9, "case-50"]);
  assert.equal(page(rows, "page=-3&size=100000").items.length, 25);
  assert.equal(page(rows, "generated=1").total, 57);
  assert.equal(page(rows, "executed=0").total, 1);
  const timed = page(rows, "executed=1&timing=total");
  assert.deepEqual([timed.total, timed.observations, timed.items[0]!.row.id], [57, 114, "case-56"]);
  assert.equal(page(rows, "timing=ttfb").total, 0, "timings come from counted, typed exchanges, not summary arrays");
  assert.equal(page(rows, "trial=2&turn=2&http=0").total, 1);
  assert.equal(page(rows, "trial=1&http=0").total, 0);
  assert.equal(page(rows, "generated=1&hide200=1").total, 0);
  assert.equal(page([entry({ statuses: [201], exchanges: [{ turn: 1, status: 201 }] }), entry({ exchanges: [{ turn: 1, status: 200 }, { turn: 2 }] })], "hide200=1").total, 2);
  const streams = [entry({ exchanges: [{ turn: 1, status: 200, stream: true }, { turn: 2, status: 200, stream: true }] })];
  assert.equal(page(streams, "timing=stream").observations, 1, "stream chart counts cases");
  assert.equal(page(streams, "timing=stream&http=200").observations, 2, "HTTP counts the matching exchanges");
});

test("select sorts access failures and core S1/S2 differences ahead of S3/S4, pass, and skipped while preserving tie order", () => {
  const passA = entry({ id: "pass-a", verdict: "pass", outcome: "passed" });
  const passB = entry({ id: "pass-b", verdict: "pass", outcome: "passed" });
  const skipped = entry({ id: "skipped-a", verdict: "skipped", outcome: "skipped", skipped: "no model" });
  const edgeS2 = entry({ id: "edge-s2", layer: "edge", verdict: "difference", outcome: "difference", severity: ["S2"] });
  const coreS3 = entry({ id: "core-s3", layer: "core", verdict: "difference", outcome: "difference", severity: ["S3"] });
  const coreS1 = entry({ id: "core-s1", layer: "core", verdict: "difference", outcome: "difference", severity: ["S1"] });
  const coreS2 = entry({ id: "core-s2", layer: "core", verdict: "difference", outcome: "difference", severity: ["S2"] });
  const access = entry({ id: "access-err", layer: "core", verdict: "access", outcome: "refused" });
  const sorted = Array.from(page([skipped, passA, edgeS2, coreS3, passB, coreS2, coreS1, access]).items, (x) => x.row.id);
  assert.deepEqual(sorted, ["access-err", "core-s1", "core-s2", "edge-s2", "core-s3", "pass-a", "pass-b", "skipped-a"]);
});
