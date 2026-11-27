// Web 控制台后端：写操作保护、目标保存（key 不回显）、自检任务全流程。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startMock } from "../src/mock/server.ts";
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
  });
});
after(async () => {
  await ui.close();
});

test("writes without the x-gwprobe header are rejected", async () => {
  const r = await fetch(`${ui.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 403);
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

  const report = (await (await fetch(`${ui.url}/api/reports/${done.report}`)).json()) as any;
  assert.ok(report.runs.length > 0);
  assert.ok(report.insights?.credibility && Array.isArray(report.insights?.stats));
  const htmlRes = await fetch(`${ui.url}/api/reports/${done.report}/report.html`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/);
  const htmlText = await htmlRes.text();
  assert.match(htmlText, /<svg\b/);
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

test("ui app.js passes syntax check and is served cleanly", async () => {
  const appJsPath = fileURLToPath(new URL("../src/ui/app.js", import.meta.url));
  execFileSync(process.execPath, ["--check", appJsPath], { stdio: "pipe" });
  const r = await fetch(`${ui.url}/app.js`);
  assert.equal(r.status, 200);
  const ct = r.headers.get("content-type") ?? "";
  assert.ok(ct.includes("javascript"), `unexpected content-type: ${ct}`);
  const body = await r.text();
  assert.equal(body, readFileSync(appJsPath, "utf8"));
  assert.ok(body.length > 0);
});
