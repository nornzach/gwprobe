// Web 控制台后端：写操作保护、目标保存（key 不回显）、自检任务全流程。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startMock } from "../src/mock/server.ts";
import type { TargetColumnStats } from "../src/insights.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import type { ReportData } from "../src/report.ts";
import type { Probe, ProbeRun, Protocol } from "../src/types.ts";
import { normalizeBaseUrl, startUi } from "../src/ui/server.ts";

const dir = mkdtempSync(join(tmpdir(), "gwprobe-ui-"));
let ui: { url: string; close(): Promise<void> };
const H = { "content-type": "application/json", "x-gwprobe": "1" };

before(async () => {
  ui = await startUi({
    port: 0,
    host: "127.0.0.1",
    targetsFile: join(dir, "targets.yaml"),
    probesDir: fileURLToPath(new URL("../probes", import.meta.url)),
    outDir: join(dir, "out"),
    baselinesDir: join(dir, "baselines"),
    envFile: join(dir, ".env"),
    evalDir: fileURLToPath(new URL("../eval", import.meta.url)),
  });
});
after(async () => {
  await ui.close();
});

test("writes without the x-gwprobe header are rejected", async () => {
  const r = await fetch(`${ui.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 403);
});

test("Docker jobs reject unknown agents and missing protocol-specific targets before launching", async () => {
  for (const [body, message] of [
    [{ kind: "agent_eval", agent: "toString" }, /请选择支持的 CLI/],
    [{ kind: "agent_eval", agent: "codex", protocols: ["anthropic_messages"], inline_target: { base_url: "http://127.0.0.1:1", model: "fixture" } }, /openai_responses/],
    [{ kind: "agent_eval", agent: "pi", protocols: ["openai_responses"], inline_target: { base_url: "http://127.0.0.1:1", model: "fixture" } }, /openai_chat/],
  ] as const) {
    const res = await fetch(`${ui.url}/api/jobs`, { method: "POST", headers: H, body: JSON.stringify(body) });
    assert.equal(res.status, 400);
    assert.match(await res.text(), message);
  }
});

test("saving a target stores the key in .env only and never echoes it", async () => {
  const secret = "sk-test-not-a-real-key-123456";
  const r = await fetch(`${ui.url}/api/targets/demo`, {
    method: "PUT",
    headers: H,
    body: JSON.stringify({ base_url: "https://api.example.com", protocols: ["openai_chat"], models: { openai_chat: "m" }, api_key: secret }),
  });
  const text = await r.text();
  assert.equal(r.status, 200, text);
  assert.ok(!text.includes(secret), "key leaked in response");
  const cfg = JSON.parse(text);
  const t = cfg.targets.find((x: any) => x.name === "demo");
  assert.equal(t.key_set, true);
  assert.equal(t.api_key_env, "DEMO_API_KEY");
  assert.ok(readFileSync(join(dir, ".env"), "utf8").includes(`DEMO_API_KEY=${secret}`));
  assert.ok(!readFileSync(join(dir, "targets.yaml"), "utf8").includes(secret), "key written to targets.yaml");
});

test("self-check job streams progress and produces a clean report", async () => {
  const r = await fetch(`${ui.url}/api/jobs`, { method: "POST", headers: H, body: JSON.stringify({ kind: "selfcheck", probes: [], protocols: ["openai_chat"] }) }); // probes 为空 = 全部
  const { id } = (await r.json()) as { id: string };
  const sse = await (await fetch(`${ui.url}/api/jobs/${id}/events`)).text();
  const events = sse
    .split("\n\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => JSON.parse(l.slice(6)));
  const done = events.find((e) => e.type === "done");
  assert.ok(done, `no done event: ${sse.slice(0, 500)}`);
  assert.ok(events.some((e) => e.type === "run"));
  assert.deepEqual(done.counts, { S1: 0, S2: 0, S3: 0, S4: 0, inconclusive: 0 });
  const cfg = await (await fetch(`${ui.url}/api/config`)).json() as any;
  assert.ok(Array.isArray(cfg.presets) && cfg.presets.some((p: any) => p.id === "quick"));
  assert.deepEqual(cfg.agent_eval_agents, {
    claude: { title: "Claude Code", protocol: "anthropic_messages", levels: ["default", "low", "medium", "high", "xhigh", "max", "thinking-tokens-0", "thinking-tokens-4000", "disable-thinking"] },
    codex: { title: "Codex CLI", protocol: "openai_responses", levels: ["default", "minimal", "low", "medium", "high", "xhigh"] },
    opencode: { title: "opencode", protocol: "openai_chat", levels: ["default", "minimal", "low", "medium", "high", "max"] },
    pi: { title: "pi", protocol: "openai_chat", levels: ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"] },
    gemini: { title: "Gemini CLI", protocol: "gemini_generate", levels: ["default", "minimal", "low", "medium", "high"] },
  });

  const report = (await (await fetch(`${ui.url}/api/reports/${done.report}`)).json()) as any;
  assert.ok(report.runs.length > 0);
  assert.ok(report.insights?.credibility && Array.isArray(report.insights?.stats));
  const htmlRes = await fetch(`${ui.url}/api/reports/${done.report}/report.html`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/);
  const htmlText = await htmlRes.text();
  assert.match(htmlText, /<svg\b/);
  const summaryRes = await fetch(`${ui.url}/api/reports/${done.report}/summary.md`);
  assert.equal(summaryRes.status, 200);
  assert.match(summaryRes.headers.get("content-type") ?? "", /text\/markdown/);
  const summaryText = await summaryRes.text();
  assert.match(summaryText, /# 网关兼容性评估摘要/);
  assert.doesNotMatch(summaryText, /data:image\/svg\+xml;base64,/);
  const list = (await (await fetch(`${ui.url}/api/reports`)).json()) as any[];
  assert.ok(list.some((x: any) => x.name === done.report));
});

test("normalizeBaseUrl strips endpoint suffixes and detects protocol", () => {
  assert.deepEqual(normalizeBaseUrl("https://api.example.com/v1/chat/completions/"), {
    base_url: "https://api.example.com",
    detected_protocol: "openai_chat",
  });
  assert.deepEqual(normalizeBaseUrl("https://api.example.com/v1/messages"), {
    base_url: "https://api.example.com",
    detected_protocol: "anthropic_messages",
  });
  assert.deepEqual(normalizeBaseUrl("https://api.example.com/v1/responses"), {
    base_url: "https://api.example.com",
    detected_protocol: "openai_responses",
  });
  assert.deepEqual(normalizeBaseUrl("https://openrouter.ai/api/v1"), {
    base_url: "https://openrouter.ai/api",
  });
});

test("probe-models discovers models and inline_target runs cleanly without touching targets.yaml or leaking key", async () => {
  const m = await startMock({ port: 0 });
  try {
    const pm = await (
      await fetch(`${ui.url}/api/probe-models`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ base_url: `${m.url}/v1/chat/completions`, api_key: "sk-inline-secret-999" }),
      })
    ).json() as any;
    assert.equal(pm.ok, true);
    assert.deepEqual(pm.models, ["mock-model"]);
    assert.equal(pm.normalized_base_url, m.url);
    assert.equal(pm.detected_protocol, "openai_chat");

    const secret = "sk-inline-secret-dont-persist-777";
    const r = await fetch(`${ui.url}/api/jobs`, {
      method: "POST",
      headers: H,
      body: JSON.stringify({
        kind: "run",
        inline_target: { base_url: `${m.url}/v1/chat/completions`, api_key: secret, model: "mock-model" },
        probes: ["F1-invalid-key", "D1-stream-tool-call"],
        protocols: ["openai_chat"],
      }),
    });
    assert.equal(r.status, 200);
    const { id } = (await r.json()) as { id: string };
    const sse = await (await fetch(`${ui.url}/api/jobs/${id}/events`)).text();
    const done = sse
      .split("\n\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)))
      .find((e) => e.type === "done");
    assert.ok(done && done.status === "done", sse);
    const report = await (await fetch(`${ui.url}/api/reports/${done.report}`)).json() as any;
    assert.equal(report.runs.length, 2);
    assert.ok(!JSON.stringify(report).includes(secret), "inline secret leaked into report");
    assert.ok(!readFileSync(join(dir, ".env"), "utf8").includes(secret), "inline secret leaked into .env");
    assert.ok(!readFileSync(join(dir, "targets.yaml"), "utf8").includes(secret), "inline secret leaked into targets.yaml");
  } finally {
    await m.close();
  }
});

test("confirmed scope matches actual executions, including baseline and skipped routes", async () => {
  const m = await startMock({ port: 0 });
  try {
    const save = await fetch(`${ui.url}/api/targets/preview-baseline`, {
      method: "PUT", headers: H,
      body: JSON.stringify({ base_url: m.url, protocols: ["openai_chat"], models: { openai_chat: "mock-model" }, upstream_mock_url: m.url }),
    });
    assert.equal(save.status, 200);
    const secret = "preview-must-not-echo-key";
    const request = {
      kind: "run", probes: ["F1-invalid-key", "E6-structured-refusal"], protocols: ["openai_chat", "gemini_generate"],
      inline_target: { base_url: m.url, model: "mock-model", api_key: secret }, baseline: "preview-baseline",
    };
    const submit = (path: string, body: object) => fetch(`${ui.url}/api/jobs${path}`, { method: "POST", headers: H, body: JSON.stringify(body) });
    const preview = await submit("/preview", request);
    assert.equal(preview.status, 200);
    const text = await preview.text();
    assert.ok(!text.includes(secret));
    const scope = JSON.parse(text);
    assert.deepEqual(scope.counts, { target: 2, baseline: 2, skipped: 4, fixed_requests: 4, adaptive_runs: 0 });
    assert.deepEqual(scope.entries.find((p: any) => p.id === "F1-invalid-key").expect, { ok: false, status: [401] });
    const stale = await submit("", { ...request, probes: ["F1-invalid-key"], revision: scope.revision });
    assert.equal(stale.status, 409);
    assert.equal((await submit("/preview", { ...request, probes: [] })).status, 400);
    const run = await submit("", { ...request, revision: scope.revision });
    assert.equal(run.status, 200);
    const { id } = (await run.json()) as { id: string };
    const sse = await (await fetch(`${ui.url}/api/jobs/${id}/events`)).text();
    const events = sse.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
    assert.equal(events.find((event) => event.type === "plan").total, 8);
    const rows = events.filter((event) => event.type === "run");
    assert.equal(rows.filter((event) => event.phase === "target" && !event.skipped).length, scope.counts.target);
    assert.equal(rows.filter((event) => event.phase === "baseline" && !event.skipped).length, scope.counts.baseline);
    assert.equal(rows.filter((event) => event.skipped).length, scope.counts.skipped);
  } finally {
    await m.close();
  }
});

test("CLI preview exposes the task and its pass condition without creating a job", async () => {
  const before = await (await fetch(`${ui.url}/api/jobs/current`)).json();
  const response = await fetch(`${ui.url}/api/jobs/preview`, {
    method: "POST", headers: H,
    body: JSON.stringify({ kind: "agent_eval", agent: "pi", scenario: "config-port", protocols: ["openai_chat"], inline_target: { base_url: "http://127.0.0.1:1", model: "test-model" } }),
  });
  assert.equal(response.status, 200);
  const preview = await response.json() as any;
  assert.equal(preview.protocol, "openai_chat");
  assert.equal(preview.level, "default");
  assert.equal(preview.task.artifact, "port.txt");
  assert.match(preview.task.check, /8080/);

  const multi = await fetch(`${ui.url}/api/jobs/preview`, {
    method: "POST", headers: H,
    body: JSON.stringify({ kind: "agent_eval", agent: "claude", scenario: "multi-turn-session", level: "high", protocols: ["anthropic_messages"], inline_target: { base_url: "http://127.0.0.1:1", model: "test-model" } }),
  });
  assert.equal(multi.status, 200);
  const multiPreview = await multi.json() as any;
  assert.equal(multiPreview.level, "high");
  assert.equal(multiPreview.task.turns, 2);
  assert.equal(multiPreview.task.artifact, "session.json");

  const badLevel = await fetch(`${ui.url}/api/jobs/preview`, {
    method: "POST", headers: H,
    body: JSON.stringify({ kind: "agent_eval", agent: "pi", scenario: "config-port", level: "disable-thinking", protocols: ["openai_chat"], inline_target: { base_url: "http://127.0.0.1:1", model: "test-model" } }),
  });
  assert.equal(badLevel.status, 400);
  assert.deepEqual(await (await fetch(`${ui.url}/api/jobs/current`)).json(), before);
});

test("stored reports gate compatibility on generation and keep expected rejections separate", async () => {
  const failed = "gemini-404";
  const negative = "negative-only";
  const empty = "http-200-empty";
  const probe: Probe = {
    id: "normal", title: "Generate text", group: "test", cost: "low", oracle: ["shape"],
    protocols: ["openai_chat", "gemini_generate"], request: { messages: [{ role: "user", content: "Say OK" }] },
  };
  const auth: Probe = { ...probe, id: "invalid-key", oracle: ["should_fail"], auth: "invalid", expect: { ok: false, status: [401] } };
  const models: Probe = { ...probe, id: "models", http: { path: "/v1beta/models" } };
  const invalidEnum: Probe = { ...probe, id: "invalid-enum", capability: "identity.error_wording" };
  function observed(target: string, protocol: Protocol, definition: Probe, status: number, body?: object): ProbeRun {
    const url = `http://gateway.invalid${definition.http?.path ?? ADAPTERS[protocol].pathFor("test-model", false)}`;
    const ir = ADAPTERS[protocol].parse(status, body ?? "Not Found");
    return {
      run_id: `${target}-${protocol}-${definition.id}`, probe_id: definition.id, protocol, target, model: "test-model", notes: [], sent_bodies: [{}],
      turns: [{ ir, exchange: { url, status, json: body, raw: body ? JSON.stringify(body) : "Not Found", headers: {}, request_headers: {}, request_body: {}, latency_ms: 1, ttfb_ms: 1 } }],
    };
  }
  const time = new Date().toISOString();
  const previous: ReportData = {
    started: time, finished: time, targets: [failed, negative, empty], probes: [probe, auth, models, invalidEnum], fingerprints: {},
    runs: [
      observed(failed, "gemini_generate", probe, 404),
      observed(failed, "gemini_generate", models, 404),
      observed(failed, "openai_chat", probe, 200, { choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }),
      observed(negative, "openai_chat", auth, 401, { error: { type: "invalid_request_error", message: "Bad key" } }),
      observed(negative, "openai_chat", invalidEnum, 404),
      observed(empty, "gemini_generate", probe, 200, {}),
    ],
    findings: [{ label: "TYPE_CHANGED", severity: "S3", message: "Unexpected error envelope", target: failed, protocol: "gemini_generate", probe_id: probe.id }],
  };
  const folder = join(dir, "out", "access-regression");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "results.json"), JSON.stringify(previous));
  for (const ext of ["md", "html"]) writeFileSync(join(folder, `report.${ext}`), "旧结论：基本兼容");
  const url = `${ui.url}/api/reports/access-regression`;
  const report = await (await fetch(url)).json() as { insights: { stats: TargetColumnStats[] } };
  const overview = await (await fetch(`${url}/overview`)).json() as { runs?: unknown; insights: { customer_html: string; ledger: { http_requests: number }; credibility: { executed_runs: number } } };
  assert.equal(overview.runs, undefined);
  assert.equal(overview.insights.credibility.executed_runs, previous.runs.length);
  assert.equal(overview.insights.ledger.http_requests, previous.runs.length);
  assert.match(overview.insights.customer_html, /Gemini GenerateContent.*?接入失败/s);
  assert.match(overview.insights.customer_html, /OpenAI Responses.*?未执行/s);
  const sample = await (await fetch(`${url}/evidence?target=negative-only&protocol=openai_chat&probe=invalid-key`)).json() as { run: ProbeRun; review: { verdict: string }; walkthrough: { turns: { actualResponse: string }[] } };
  assert.equal(sample.run.turns[0].exchange.status, 401);
  assert.equal(sample.review.verdict, "expected");
  assert.match(sample.walkthrough.turns[0].actualResponse, /HTTP 401/);
  assert.equal((await fetch(`${url}/evidence?target=unknown&protocol=openai_chat&probe=invalid-key`)).status, 404);
  const stats = new Map(report.insights.stats.map((s) => [s.key, s]));
  const gemini = stats.get(`${failed}/gemini_generate`)!;
  assert.equal(gemini.access, "failed");
  assert.deepEqual(gemini.http_statuses, { 404: 2 });
  assert.equal(gemini.rejected_unverified, 2);
  assert.equal(gemini.passed + gemini.rejected_ok, 0);
  assert.equal(stats.get(`${failed}/openai_chat`)?.access, "verified");
  const onlyNegative = stats.get(`${negative}/openai_chat`)!;
  assert.equal(onlyNegative.rejected_ok, 1);
  assert.equal(onlyNegative.rejected_unverified, 1);
  assert.equal(onlyNegative.access, "unverified");
  assert.equal(stats.get(`${empty}/gemini_generate`)?.access, "unverified");
  assert.equal(stats.get(`${empty}/gemini_generate`)?.passed, 0);
  for (const extension of ["html", "md"]) {
    const html = await (await fetch(`${url}/report.${extension}`)).text();
    assert.match(html, /接入失败/);
    assert.match(html, /HTTP 404 ×2/);
    assert.doesNotMatch(html, /基本兼容/);
    const customer = await (await fetch(`${url}/customer.${extension}`)).text();
    assert.match(customer, /HTTP 404 ×2/);
    assert.match(customer, /http:\/\/gateway\.invalid\/v1beta\/models\/test-model:generateContent/);
    assert.doesNotMatch(customer, /内部技术记录|Not Found|gemini-404\/gemini_generate/);
  }
});

test("ui static JS modules pass syntax check, have valid ES imports, and are served cleanly", async () => {
  const modules = ["app.js", "ui_utils.js", "ui_targets.js", "ui_run.js", "ui_results.js", "ui_drawer.js"];
  const exportsByFile = new Map<string, Set<string>>();
  const sourceByFile = new Map<string, string>();

  for (const name of modules) {
    const filePath = fileURLToPath(new URL(`../src/ui/${name}`, import.meta.url));
    execFileSync(process.execPath, ["--check", filePath], { stdio: "pipe" });
    const r = await fetch(`${ui.url}/${name}`);
    assert.equal(r.status, 200);
    const ct = r.headers.get("content-type") ?? "";
    assert.ok(ct.includes("javascript"), `${name} unexpected content-type: ${ct}`);
    const body = await r.text();
    assert.equal(body, readFileSync(filePath, "utf8"));
    assert.ok(body.length > 0);
    sourceByFile.set(name, body);

    const ex = new Set<string>();
    for (const m of body.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) ex.add(m[1]!);
    for (const m of body.matchAll(/export\s*\{([^}]+)\}/g)) {
      for (const spec of m[1]!.split(",")) {
        const alias = spec.trim().split(/\s+as\s+/).at(-1)?.trim();
        if (alias) ex.add(alias);
      }
    }
    exportsByFile.set(name, ex);
  }

  for (const [name, body] of sourceByFile) {
    const imported = new Set<string>();
    for (const m of body.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']\.\/([^"']+)["']/g)) {
      const target = m[2]!;
      const targetExports = exportsByFile.get(target);
      assert.ok(targetExports, `${name} imports unknown module ${target}`);
      for (const spec of m[1]!.split(",")) {
        const clean = spec.trim();
        if (!clean) continue;
        const [orig, alias] = clean.split(/\s+as\s+/).map((x) => x.trim());
        assert.ok(targetExports.has(orig!), `${name} imports missing symbol "${orig}" from ${target}`);
        imported.add(alias || orig!);
      }
    }
    if (name !== "ui_utils.js") {
      for (const fn of ["safeUrl", "safePath"]) {
        if (new RegExp(`\\b${fn}\\s*\\(`).test(body)) {
          assert.ok(imported.has(fn), `${name} calls ${fn}() without importing it from ui_utils.js`);
        }
      }
    }
  }
});

test("listReports reads meta.json index without parsing results.json when meta.json is present", async () => {
  const reportDir = join(dir, "out", "indexed-report");
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, "meta.json"), JSON.stringify({ started: "2099-01-01T00:00:00Z", finished: "2099-01-01T00:00:01Z", targets: ["meta-target"], runs: 42 }));
  writeFileSync(join(reportDir, "results.json"), "{invalid-json-not-read-by-list");
  const list = (await (await fetch(`${ui.url}/api/reports`)).json()) as any[];
  const hit = list.find((x) => x.name === "indexed-report");
  assert.ok(hit);
  assert.deepEqual(hit.targets, ["meta-target"]);
  assert.equal(hit.runs, 42);
});

test("ui enforces Origin check, body size cap, and security headers", async () => {
  const crossOrigin = await fetch(`${ui.url}/api/config`, { headers: { origin: "https://evil.example" } });
  assert.equal(crossOrigin.status, 403);

  const sameOrigin = await fetch(`${ui.url}/api/config`, { headers: { origin: ui.url } });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.headers.get("x-content-type-options"), "nosniff");

  const huge = await fetch(`${ui.url}/api/probe-models`, {
    method: "POST",
    headers: { ...H, origin: ui.url },
    body: JSON.stringify({ base_url: "http://127.0.0.1:9", padding: "x".repeat(2 * 1024 * 1024 + 64) }),
  });
  assert.equal(huge.status, 413);
});

test("ui rejects SAFE_NAME path traversal on baseline/report endpoints and bounds probe-models upstream response", async () => {
  const rBaselineTraversal = await fetch(`${ui.url}/api/reports/valid-report/baseline`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ target: "gw", name: ".." }),
  });
  assert.equal(rBaselineTraversal.status, 400);
  assert.equal(existsSync(join(dir, "index.json")), false);

  const rDotTraversal = await fetch(`${ui.url}/api/reports/.hidden`, { headers: H });
  assert.equal(rDotTraversal.status, 400);

  const rJobBaseline = await fetch(`${ui.url}/api/jobs`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ kind: "run", targets: ["demo"], protocols: ["openai_chat"], probes: ["M1-models"], baseline_dir: ".." }),
  });
  assert.equal(rJobBaseline.status, 400);

  const bigModelServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(`{"data":[{"id":"${"a".repeat(2 * 1024 * 1024 + 1024)}"}]}`);
  });
  await new Promise<void>((ok) => bigModelServer.listen(0, "127.0.0.1", ok));
  const port = (bigModelServer.address() as AddressInfo).port;
  try {
    const res = await fetch(`${ui.url}/api/probe-models`, {
      method: "POST",
      headers: H,
      body: JSON.stringify({ base_url: `http://127.0.0.1:${port}`, protocol: "openai_chat" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.ok, false);
    assert.match(body.error, /2 MiB/);
  } finally {
    bigModelServer.close();
    bigModelServer.closeAllConnections();
  }
});

test("target pricing persists in targets.yaml and previews compute USD cost estimates", async () => {
  const putRes = await fetch(`${ui.url}/api/targets/priced-gw`, {
    method: "PUT",
    headers: H,
    body: JSON.stringify({
      base_url: "https://api.example.com",
      protocols: ["openai_chat"],
      models: { openai_chat: "gpt-priced" },
      pricing: {
        openai_chat: { prompt: 2.5, completions: 10, cache_read: 0.25, cache_write: 3.125 },
      },
    }),
  });
  assert.equal(putRes.status, 200);
  const cfg = (await putRes.json()) as any;
  const savedTarget = cfg.targets.find((t: any) => t.name === "priced-gw");
  assert.deepEqual(savedTarget.pricing.openai_chat, {
    prompt: 2.5,
    completions: 10,
    cache_read: 0.25,
    cache_write: 3.125,
  });

  const savedPreviewRes = await fetch(`${ui.url}/api/jobs/preview`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({
      kind: "run",
      targets: ["priced-gw"],
      protocols: ["openai_chat"],
      probes: ["A1-single-tool-roundtrip", "G6-prompt-cache-multiturn"],
    }),
  });
  assert.equal(savedPreviewRes.status, 200);
  const savedPreview = (await savedPreviewRes.json()) as any;
  assert.equal(savedPreview.cost_estimate.selfcheck, false);
  assert.equal(savedPreview.cost_estimate.priced_routes, 1);
  assert.ok(savedPreview.cost_estimate.usd.expected.total_usd > 0);
  assert.ok(savedPreview.cost_estimate.tokens.expected.cache_write > 0);
  assert.ok(savedPreview.cost_estimate.tokens.expected.cache_read > 0);

  const inlinePreviewRes = await fetch(`${ui.url}/api/jobs/preview`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({
      kind: "run",
      protocols: ["openai_chat"],
      probes: ["A1-single-tool-roundtrip"],
      inline_target: {
        base_url: "https://api.example.com",
        model: "gpt-inline",
        pricing: { prompt: 5, completions: 20, cache_read: 0.5, cache_write: 6.25 },
      },
    }),
  });
  assert.equal(inlinePreviewRes.status, 200);
  const inlinePreview = (await inlinePreviewRes.json()) as any;
  assert.equal(inlinePreview.cost_estimate.priced_routes, 1);
  assert.ok(inlinePreview.cost_estimate.usd.expected.total_usd > 0);

  const selfPreviewRes = await fetch(`${ui.url}/api/jobs/preview`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({
      kind: "selfcheck",
      protocols: ["openai_chat"],
      probes: ["A1-single-tool-roundtrip"],
    }),
  });
  assert.equal(selfPreviewRes.status, 200);
  const selfPreview = (await selfPreviewRes.json()) as any;
  assert.equal(selfPreview.cost_estimate.selfcheck, true);
  assert.equal(selfPreview.cost_estimate.usd.expected.total_usd, 0);
});

test("round4: job ids stay unique, cancel after completion is 409, and HEAD/GET on job subroutes is 405", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${ui.url}/api/jobs`, { method: "POST", headers: H, body: JSON.stringify({ kind: "selfcheck", probes: ["A1-single-tool-roundtrip"], protocols: ["openai_chat"] }) });
    assert.equal(r.status, 200);
    const id = ((await r.json()) as { id: string }).id;
    ids.push(id);
    const sse = await (await fetch(`${ui.url}/api/jobs/${id}/events`)).text();
    assert.ok(sse.includes('"type":"done"'), "job did not finish");
  }
  assert.equal(new Set(ids).size, 3, `job ids collided: ${ids.join(",")}`);
  const last = ids[2]!;
  const cancel = await fetch(`${ui.url}/api/jobs/${last}/cancel`, { method: "POST", headers: H });
  assert.equal(cancel.status, 409);
  assert.match(await cancel.text(), /任务已结束/);
  assert.equal((await fetch(`${ui.url}/api/jobs/${last}/cancel`, { headers: H })).status, 405);
  const head = await fetch(`${ui.url}/api/jobs/${last}/events`, { method: "HEAD", headers: H });
  assert.equal(head.status, 405);
  assert.equal((await head.text()).length, 0, "HEAD must not return a body");
});

test("round4: baseline endpoint is POST-only and a corrupted snapshot index does not break the list", async () => {
  const probe: Probe = { id: "A1-single-tool-roundtrip", title: "t", group: "test", cost: "low", oracle: ["shape"], protocols: ["openai_chat"], request: { messages: [{ role: "user", content: "hi" }] }, expect: { ok: true } };
  const json = { object: "chat.completion", id: "c1", model: "demo", created: 1, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
  const run: ProbeRun = { run_id: "r1", probe_id: probe.id, target: "fixture", protocol: "openai_chat", model: "demo", notes: [], sent_bodies: [{ model: "demo" }], turns: [{ ir: ADAPTERS.openai_chat.parse(200, json), exchange: { status: 200, latency_ms: 10, ttfb_ms: 4, url: "https://example.test/v1/chat/completions", headers: {}, request_headers: {}, request_body: { model: "demo" }, json, raw: JSON.stringify(json) } }] };
  const reportDir = join(dir, "out", "r4-baseline");
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, "results.json"), JSON.stringify({ started: "2026-12-01T00:00:00Z", finished: "2026-12-01T00:00:01Z", targets: ["fixture"], probes: [probe], runs: [run], findings: [], fingerprints: {} } satisfies ReportData));
  assert.equal((await fetch(`${ui.url}/api/reports/r4-baseline/baseline`, { headers: H })).status, 405);
  const post = () => fetch(`${ui.url}/api/reports/r4-baseline/baseline`, { method: "POST", headers: H, body: JSON.stringify({ target: "fixture", name: "good" }) });
  assert.equal((await post()).status, 200);
  const badDir = join(dir, "baselines", "bad");
  mkdirSync(badDir, { recursive: true });
  writeFileSync(join(badDir, "index.json"), "{not-json");
  const list = (await (await post()).json()) as any[];
  assert.ok(Array.isArray(list));
  assert.ok(list.some((b) => b.name === "good"), "valid snapshot missing");
  assert.ok(!list.some((b) => b.name === "bad"), "corrupted snapshot should be skipped, not crash the list");
});

test("round5: target save validates env name before writing YAML and normalizes base_url", async () => {
  const before = readFileSync(join(dir, "targets.yaml"), "utf8");
  const bad = await fetch(`${ui.url}/api/targets/9demo`, { method: "PUT", headers: H, body: JSON.stringify({ base_url: "https://api.example.com", protocols: ["openai_chat"], models: { openai_chat: "m" }, api_key: "sk-x" }) });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /key 环境变量名/);
  assert.equal(readFileSync(join(dir, "targets.yaml"), "utf8"), before, "invalid env name must not partially write YAML");
  const norm = await fetch(`${ui.url}/api/targets/normtest`, { method: "PUT", headers: H, body: JSON.stringify({ base_url: "https://api.example.com/v1/chat/completions", protocols: ["openai_chat"], models: { openai_chat: "m" } }) });
  assert.equal(norm.status, 200);
  const cfg = (await norm.json()) as any;
  assert.equal(cfg.targets.find((t: any) => t.name === "normtest").base_url, "https://api.example.com");
  await fetch(`${ui.url}/api/targets/normtest`, { method: "DELETE", headers: H });
});

test("round4: large report payloads negotiate gzip and disable range requests", async () => {
  const r = await fetch(`${ui.url}/api/jobs`, { method: "POST", headers: H, body: JSON.stringify({ kind: "selfcheck", probes: [], protocols: ["openai_chat"] }) });
  const { id } = (await r.json()) as { id: string };
  const sse = await (await fetch(`${ui.url}/api/jobs/${id}/events`)).text();
  const done = sse.split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))).find((e) => e.type === "done");
  assert.ok(done?.report, "no report");
  const u = new URL(`${ui.url}/api/reports/${done.report}/report.html`);
  const raw = await new Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }>((resolve) => {
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { "accept-encoding": "gzip" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c as Buffer));
      res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.end();
  });
  assert.equal(raw.headers["accept-ranges"], "none");
  assert.ok(raw.body.length > 32768, `report.html too small to exercise gzip: ${raw.body.length}`);
  assert.equal(raw.headers["content-encoding"], "gzip");
  assert.equal(raw.body[0], 0x1f);
  assert.equal(raw.body[1], 0x8b);
});
