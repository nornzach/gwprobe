import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadProbes } from "../src/config.ts";
import { discoverPacks } from "../src/packs.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import { anthropicFields } from "../src/specgen.ts";
import type { Protocol } from "../src/types.ts";
import { deepMerge } from "../src/util.ts";
import { requestIssues } from "../src/wire_contracts.ts";

const probes = new Map(loadProbes("probes", discoverPacks(["packs"])).map((probe) => [probe.id, probe]));

function fixture(id: string, protocol: Protocol) {
  const probe = probes.get(id);
  assert.ok(probe?.protocols.includes(protocol), id);
  const body = deepMerge(ADAPTERS[protocol].render(probe!.request, "model-fixture"), probe!.extra?.[protocol] ?? {}, true);
  assert.deepEqual(requestIssues(protocol, body), [], id);
  return body;
}

test("SDK traversal resolves the defining module and pins required BaseModel fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "gwprobe-sdk-"));
  try {
    writeFileSync(join(dir, "a.py"), `class Shared(BaseModel):
    type: Literal["a"]
    value: str
    nullable: Optional[str]
Payload: TypeAlias = Shared
`);
    writeFileSync(join(dir, "b.py"), `class Shared(TypedDict, total=False):
    type: Required[Literal["b"]]
    count: Required[int]
Payload: TypeAlias = Shared
`);
    writeFileSync(join(dir, "root.py"), `from .a import Payload as Left
from .b import Payload as Right
class Example(TypedDict, total=False):
    parts: Union[Left, Iterable[Right]]
`);
    const { fields } = anthropicFields([dir], "Example");
    assert.deepEqual(fields.find((f) => f.variant === "a")?.value, { type: "a", value: "gwprobe", nullable: "gwprobe" });
    assert.deepEqual(fields.find((f) => f.variant === "b")?.value, [{ type: "b", count: 1 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Anthropic fixtures supply a matched client tool history and a supported thinking budget", () => {
  const b = fixture("AUTO-ant-BetaToolResultBlockParam-tool-use-id", "anthropic_messages");
  const [prompt, call, result] = b.messages;
  assert.deepEqual([prompt.role, call.role, result.role], ["user", "assistant", "user"]);
  assert.equal(call.content[0].id, result.content[0].tool_use_id);
  assert.equal(b.tools[0].name, call.content[0].name);
  const thinking = fixture("AUTO-ant-BetaThinkingConfigEnabledParam-budget-tokens", "anthropic_messages");
  assert.equal(thinking.thinking.budget_tokens, 1024);
  assert.ok(thinking.max_tokens > thinking.thinking.budget_tokens);
  const task = fixture("AUTO-ant-BetaTokenTaskBudgetParam-total", "anthropic_messages");
  assert.equal(task.output_config.task_budget.total, 20_000);
  assert.equal(probes.get("AUTO-ant-BetaTokenTaskBudgetParam-total")?.headers?.anthropic_messages?.["anthropic-beta"], "task-budgets-2026-03-13");
  const forced = fixture("AUTO-ant-BetaToolChoiceToolParam-name", "anthropic_messages");
  assert.equal(forced.tool_choice.name, forced.tools[0].name);
  const tool = fixture("AUTO-ant-BetaToolParam-description", "anthropic_messages");
  assert.ok(tool.tools[0].description);
  assert.equal(typeof tool.messages[0].content, "string");
  const replay = fixture("AUTO-ant-BetaCompactionBlockParam-signature", "anthropic_messages");
  assert.equal(replay.messages[0].content[0].type, "compaction");
});

test("OpenAI fixtures supply native tool prerequisites and retain valid frame arguments", () => {
  const choose = fixture("AUTO-oai-resp-ToolChoiceFunction-name", "openai_responses");
  assert.equal(choose.tool_choice.name, choose.tools[0].name);
  const follow = fixture("AUTO-oai-sdk-resp-FunctionCallOutput-name", "openai_responses");
  const [, call, output] = follow.input;
  assert.equal(call.call_id, output.call_id);
  assert.deepEqual(JSON.parse(call.arguments), {});
  assert.equal(follow.tools[0].name, call.name);
});

test("Gemini uses native effort enums and supplies descriptions for synthesized tool history", () => {
  const gemini = ADAPTERS.gemini_generate;
  const body = gemini.render({ messages: [{ role: "user", content: "OK" }], reasoning: { effort: "high" } }, "model-fixture");
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "HIGH");
  const negative = probes.get("R3-effort-bogus")!;
  assert.equal(negative.extra?.gemini_generate?.generationConfig.thinkingConfig.thinkingLevel, "bogus");
  assert.equal(negative.expect?.ok, false);
  const b = fixture("AUTO-gem-FunctionResponse-name", "gemini_generate");
  assert.equal(b.contents[1].parts[0].functionCall.name, b.contents[2].parts[0].functionResponse.name);
  assert.equal(b.tools[0].functionDeclarations[0].name, b.contents[1].parts[0].functionCall.name);
  assert.ok(b.tools[0].functionDeclarations[0].description);
  const log = fixture("AUTO-gem-GenerationConfig-logprobs", "gemini_generate");
  assert.equal(log.generationConfig.responseLogprobs, true);
});

test("zero-cost discovery omits generation inputs and disables endpoint authentication", () => {
  for (const id of ["EP-oai-compact", "EP-oai-embeddings", "EP-oai-images", "EP-gem-embed", "EP-gem-interactions"]) {
    const probe = probes.get(id)!;
    assert.equal(probe.cost, "zero", id);
    assert.equal(probe.http?.no_auth, true, id);
    assert.deepEqual(probe.http?.body, {}, id);
  }
  const retrieve = probes.get("EP-oai-conversations")!;
  assert.equal(retrieve.http?.method, "GET");
  assert.equal(retrieve.http?.path, "/v1/conversations/conv_gwprobe_missing");
  assert.equal(retrieve.http?.body, undefined);
  const negative = probes.get("ID-ant-err-bad-role")!;
  assert.equal(negative.extra?.anthropic_messages?.messages[0].role, "wizard");
  assert.deepEqual(negative.expect?.status, [400, 422]);
});
