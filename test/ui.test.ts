// Web 控制台后端：写操作保护、目标保存（key 不回显）、自检任务全流程。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startUi } from "../src/ui/server.ts";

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
  const report = (await (await fetch(`${ui.url}/api/reports/${done.report}`)).json()) as any;
  assert.ok(report.runs.length > 0);
  const list = (await (await fetch(`${ui.url}/api/reports`)).json()) as any[];
  assert.ok(list.some((x: any) => x.name === done.report));
});
