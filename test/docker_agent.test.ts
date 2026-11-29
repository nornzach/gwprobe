import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderJson, renderSse, type Resolved } from "../src/mock/render.ts";
import type { Obj, Protocol } from "../src/types.ts";
import { type AgentEvalResult } from "../src/ui/agent_eval.ts";
import { startUi } from "../src/ui/server.ts";

// Opt-in smoke with the real CLI binaries and a local protocol fixture instead of a paid model.
const vmDir = process.env.GWPROBE_TEST_VM_DIR;
test("isolated evaluation launches all four real CLIs and verifies their streamed tool results and artifacts", { skip: !vmDir && process.env.GWPROBE_TEST_DOCKER !== "1", timeout: 210_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gwprobe-agent-eval-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authKey = "local-fixture-auth";
  const command = `python3 -c 'import json; from pathlib import Path; Path("port.txt").write_text(str(json.load(open("config.json"))["server"]["port"]))'`;
  const seen: { path: string; authorized: boolean; toolOutput: boolean; streaming: boolean }[] = [];
  const gateway = http.createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://gateway").pathname;
    if (req.method === "GET") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "gpt-5.4", object: "model" }] }));
    if (path.endsWith("/count_tokens")) return res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":30}');
    const claude = path.endsWith("/messages");
    const proto: Protocol = claude ? "anthropic_messages" : path.endsWith("/responses") ? "openai_responses" : "openai_chat";
    const authorized = req.headers.authorization === `Bearer ${authKey}` || (claude && req.headers["x-api-key"] === authKey);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const toolOutput = proto === "openai_responses"
      ? body.input.some((item: Obj) => item.type === "function_call_output")
      : body.messages.some((message: Obj) => claude
        ? Array.isArray(message.content) && message.content.some((part: Obj) => part.type === "tool_result")
        : message.role === "tool");
    seen.push({ path, authorized, toolOutput, streaming: body.stream === true });
    const plan: Resolved = { finish: "stop", text: "DONE", calls: [], input_tokens: 30, output_tokens: 12, cached_tokens: 0, reasoning_tokens: 0 };
    // opencode also uses the model for a separate, tool-free session title request.
    if (!toolOutput && body.tools?.length) {
      const name = claude ? "Bash" : proto === "openai_responses" ? "exec_command"
        : body.tools.find((tool: Obj) => ["bash", "shell"].includes(tool.function?.name))?.function.name;
      if (!name) return res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"CLI did not advertise a shell tool"}}');
      const args = proto === "openai_responses" ? { cmd: command } : { command, description: "Read config.json and write the port" };
      plan.calls = [{ id: claude ? "toolu_file" : "call_file", item_id: "fc_file", name, args_obj: args, args_str: JSON.stringify(args) }];
      plan.finish = "tool";
      plan.text = undefined;
    }
    if (body.stream) return res.writeHead(200, { "content-type": "text/event-stream" }).end(renderSse(proto, plan, body.model, body.stream_options?.include_usage === true));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(renderJson(proto, plan, body.model)));
  });
  const ready = Promise.withResolvers<void>();
  gateway.once("error", ready.reject);
  gateway.listen(0, "127.0.0.1", ready.resolve);
  await ready.promise;
  t.after(() => { gateway.close(); gateway.closeAllConnections(); });
  const url = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
  const ui = await startUi({ port: 0, host: "127.0.0.1", targetsFile: join(dir, "targets.yaml"), probesDir: "probes", outDir: join(dir, "out"), envFile: join(dir, ".env"), evalVmDir: vmDir });
  t.after(() => ui.close());
  for (const [agent, protocol, model, path, version] of [
    ["claude", "anthropic_messages", "claude-sonnet-4-6", "/custom/messages", /2\.1\.332 \(Claude Code\)/],
    ["codex", "openai_responses", "gpt-5.4", "/custom/responses", /codex-cli 0\.172\.0/],
    ["opencode", "openai_chat", "gwprobe-opencode", "/custom/opencode/chat/completions", /^1\.19\.6$/],
    ["pi", "openai_chat", "gwprobe-pi", "/custom/pi/chat/completions", /^1\.6\.1$/],
  ] as const) {
    const start = await fetch(`${ui.url}/api/jobs`, {
      method: "POST", headers: { "content-type": "application/json", "x-gwprobe": "1" },
      body: JSON.stringify({ kind: "agent_eval", agent, scenario: "config-port", protocols: [protocol], inline_target: { base_url: url, model, api_key: authKey, paths: { [protocol]: path } } }),
    });
    assert.equal(start.status, 200);
    const { id } = await start.json() as { id: string };
    const stream = await (await fetch(`${ui.url}/api/jobs/${id}/events`)).text();
    const done = stream.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6))).find((e) => e.type === "done");
    assert.ok(done?.report, stream);
    const text = await (await fetch(`${ui.url}/api/reports/${done.report}`)).text();
    assert.ok(!text.includes(authKey));
    const report = JSON.parse(text) as AgentEvalResult;
    assert.equal(report.status, "passed", JSON.stringify({ report, seen }));
    assert.equal(report.runtime, vmDir ? "vm" : "docker");
    assert.equal(report.agent, agent);
    assert.match(report.version, version);
    assert.equal(report.artifact?.trim(), "8080");
    assert.ok(seen.some((r) => r.path === path && r.authorized && r.toolOutput && r.streaming), JSON.stringify(seen));
    t.diagnostic(`${agent} ${report.version} wrote ${report.check.detail} after ${report.requests.length} requests`);
  }
});
