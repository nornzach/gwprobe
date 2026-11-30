#!/usr/bin/env node
// 评测编排：对每个 (Agent × 场景 × thinking 档位) 启动一次抓包代理 + 一次真实 Agent 进程，
// 保存抓到的线上流量、Agent 输出、最终工作区，并按"文件状态"判定任务是否完成。
//
// 例：node run_eval.mjs --agents claude,codex --scenarios config-port --levels default --out /out
// 环境变量：
//   UP_ANTHROPIC  Anthropic 协议的上游 base URL（Claude Code 用），默认 https://api.deepseek.com/anthropic
//   UP_OPENAI     OpenAI 协议的上游 base URL（Codex / opencode / pi 用，不含 /v1），默认 https://api.deepseek.com
//   UP_KEY        上游 key（只给抓包代理；Agent 进程拿到的是占位 key）
//   MODEL_ANTHROPIC / MODEL_OPENAI  模型名，默认 deepseek-flash
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SCENARIOS } from "./scenarios.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const { values: A } = parseArgs({
  options: {
    agents: { type: "string", default: "claude,codex,opencode,pi,gemini" },
    scenarios: { type: "string", default: "config-port" },
    levels: { type: "string", default: "default" },
    out: { type: "string", default: "/out" },
    label: { type: "string", default: "direct" },
    timeout: { type: "string", default: "300" },
    port: { type: "string", default: "19100" },
    repeat: { type: "string", default: "1" },
    "summary-json": { type: "boolean", default: false },
  },
});

const UP = {
  anthropic: (process.env.UP_ANTHROPIC ?? "https://api.deepseek.com/anthropic").replace(/\/+$/, ""),
  openai: (process.env.UP_OPENAI ?? "https://api.deepseek.com").replace(/\/+$/, ""),
  gemini: (process.env.UP_GEMINI ?? "https://generativelanguage.googleapis.com").replace(/\/+$/, ""),
};
const KEY = process.env.UP_KEY ?? process.env.DEEPSEEK_API_KEY ?? "";
const MODEL = { anthropic: process.env.MODEL_ANTHROPIC ?? "deepseek-flash", openai: process.env.MODEL_OPENAI ?? "deepseek-flash", gemini: process.env.MODEL_GEMINI ?? "gemini-2.5-flash" };
const PLACEHOLDER = "sk-placeholder-not-a-real-key";
// 可选：网关与上游之间的第二个抓包点（控制端口 URL）。设置后，每个 run 会额外导出"网关实际发往上游的请求"。
const UP_TAP = { anthropic: process.env.UP_TAP_ANTHROPIC, openai: process.env.UP_TAP_OPENAI, gemini: process.env.UP_TAP_GEMINI };

// ---------- 各 Agent 的启动方式 ----------
// levels：该 Agent 自己的 thinking 控制能取的档位；每个档位如何落到命令行 / 环境变量 / 配置，是这里的"被测对象"，
// 最终线上到底发了什么，以抓到的请求为准，而不是以这里的意图为准。
const AGENTS = {
  claude: {
    protocol: "anthropic",
    levels: ["default", "low", "medium", "high", "xhigh", "max", "thinking-tokens-0", "thinking-tokens-4000", "disable-thinking"],
    build({ prompt, ws, tap, level, home, turnIndex = 0, multiTurn = false, sessionId }) {
      const env = {
        ANTHROPIC_BASE_URL: tap,
        ANTHROPIC_AUTH_TOKEN: PLACEHOLDER,
        ANTHROPIC_MODEL: MODEL.anthropic,
        ANTHROPIC_DEFAULT_OPUS_MODEL: MODEL.anthropic,
        ANTHROPIC_DEFAULT_SONNET_MODEL: MODEL.anthropic,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: MODEL.anthropic,
        ANTHROPIC_SMALL_FAST_MODEL: MODEL.anthropic,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
      };
      const sessionArgs = multiTurn ? (turnIndex === 0 ? ["--session-id", sessionId] : ["--resume", sessionId]) : ["--no-session-persistence"];
      const args = ["-p", prompt, "--dangerously-skip-permissions", "--output-format", "json", ...sessionArgs, "--model", MODEL.anthropic];
      if (["low", "medium", "high", "xhigh", "max"].includes(level)) args.push("--effort", level);
      if (level === "thinking-tokens-0") env.MAX_THINKING_TOKENS = "0";
      if (level === "thinking-tokens-4000") env.MAX_THINKING_TOKENS = "4000";
      if (level === "disable-thinking") env.CLAUDE_CODE_DISABLE_THINKING = "1";
      return { cmd: "claude", args, env };
    },
  },
  codex: {
    protocol: "openai",
    levels: ["default", "minimal", "low", "medium", "high", "xhigh"],
    build({ prompt, ws, tap, level, home, turnIndex = 0, multiTurn = false }) {
      const codexHome = join(home, ".codex");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(
        join(codexHome, "config.toml"),
        `model = ${JSON.stringify(MODEL.openai)}\nmodel_provider = "tap"\n\n[model_providers.tap]\nname = "tap"\nbase_url = "${tap}/v1"\nenv_key = "TAP_KEY"\nwire_api = "responses"\n`,
      );
      const args = multiTurn && turnIndex > 0
        ? ["exec", "resume", "--last", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--json", "-C", ws]
        : ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", ...(multiTurn ? [] : ["--ephemeral"]), "--json", "-C", ws];
      if (level !== "default") args.push("-c", `model_reasoning_effort="${level}"`);
      args.push(prompt);
      return { cmd: "codex", args, env: { CODEX_HOME: codexHome, TAP_KEY: PLACEHOLDER } };
    },
  },
  opencode: {
    protocol: "openai",
    levels: ["default", "minimal", "low", "medium", "high", "max"],
    build({ prompt, ws, tap, level, home, turnIndex = 0, multiTurn = false }) {
      writeFileSync(
        join(ws, "opencode.json"),
        JSON.stringify(
          {
            $schema: "https://opencode.ai/config.json",
            provider: {
              tap: {
                npm: "@ai-sdk/openai-compatible",
                name: "tap",
                options: { baseURL: `${tap}/v1`, apiKey: PLACEHOLDER },
                models: { [MODEL.openai]: { name: MODEL.openai, reasoning: true, tool_call: true, limit: { context: 128000, output: 32000 } } },
              },
            },
          },
          null,
          2,
        ),
      );
      const args = ["run", "--auto", ...(multiTurn && turnIndex > 0 ? ["--continue"] : []), "-m", `tap/${MODEL.openai}`, "--format", "json", "--dir", ws];
      if (level !== "default") args.push("--variant", level);
      args.push(prompt);
      return {
        cmd: "opencode", args, env: {
          XDG_CACHE_HOME: join(home, ".cache"),
          XDG_DATA_HOME: join(home, ".local", "share"),
          OPENCODE_DISABLE_AUTOUPDATE: "1",
          OPENCODE_DISABLE_MODELS_FETCH: "1",
        },
      };
    },
  },
  pi: {
    protocol: "openai",
    levels: ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
    build({ prompt, ws, tap, level, home, multiTurn = false, sessionFile }) {
      const dir = join(home, ".pi", "agent");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify({ providers: { tap: { baseUrl: `${tap}/v1`, api: "openai-completions", apiKey: PLACEHOLDER, models: [{ id: MODEL.openai, name: MODEL.openai, reasoning: true, contextWindow: 128000, maxTokens: 32000 }] } } }, null, 2),
      );
      const args = ["-p", "--provider", "tap", "--model", MODEL.openai, "--api-key", PLACEHOLDER, ...(multiTurn ? ["--session", sessionFile] : ["--no-session"]), "--offline"];
      if (level !== "default") args.push("--thinking", level);
      args.push(prompt);
      return { cmd: "pi", args, env: {} };
    },
  },
  gemini: {
    protocol: "gemini",
    levels: ["default", "minimal", "low", "medium", "high"],
    build({ prompt, tap, level, home, turnIndex = 0, multiTurn = false }) {
      const geminiDir = join(home, ".gemini");
      mkdirSync(geminiDir, { recursive: true });
      const settings = {
        general: { disableAutoUpdate: true },
        telemetry: { enabled: false },
        ...(level !== "default" ? { model: { thinkingLevel: level } } : {}),
      };
      writeFileSync(join(geminiDir, "settings.json"), JSON.stringify(settings, null, 2));
      const args = ["-m", MODEL.gemini, "--yolo", "-o", "json", ...(multiTurn && turnIndex > 0 ? ["--resume", "latest"] : []), "-p", prompt];
      return {
        cmd: "gemini",
        args,
        env: {
          GOOGLE_GEMINI_BASE_URL: tap,
          GEMINI_API_KEY: PLACEHOLDER,
          GEMINI_MODEL: MODEL.gemini,
          GEMINI_TELEMETRY_ENABLED: "false",
        },
      };
    },
  },
};

// ---------- 执行 ----------
function sh(cmd, args, opts) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {}
    }, opts.timeoutMs);
    p.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: err + String(e), timedOut });
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, timedOut });
    });
  });
}

async function waitTap(port) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/_tap/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

function snapshot(dir) {
  const out = {};
  const walk = (d, rel = "") => {
    for (const n of readdirSync(d)) {
      if (["node_modules", ".git", "__pycache__", ".opencode"].includes(n)) continue;
      const p = join(d, n);
      const r = rel ? `${rel}/${n}` : n;
      if (statSync(p).isDirectory()) walk(p, r);
      else if (statSync(p).size < 20000) out[r] = readFileSync(p, "utf8").slice(0, 2000);
    }
  };
  walk(dir);
  return out;
}

function summarizeTap(tapFile, turnsExecuted) {
  const thinkingSet = new Set();
  const toolsSet = new Set();
  let toolCallsTotal = 0;
  let maxParallel = 0;
  let reasoningChars = 0;
  let reasoningTokens = 0;
  if (existsSync(tapFile)) {
    for (const line of readFileSync(tapFile, "utf8").split("\n")) {
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const req = rec.request_body;
      if (req && typeof req === "object") {
        if (req.thinking?.type) thinkingSet.add(`thinking.type=${String(req.thinking.type)}`);
        if (typeof req.thinking?.budget_tokens === "number") thinkingSet.add(`thinking.budget_tokens=${req.thinking.budget_tokens}`);
        if (typeof req.thinking === "string") thinkingSet.add(`thinking=${req.thinking}`);
        if (req.output_config?.effort) thinkingSet.add(`output_config.effort=${String(req.output_config.effort)}`);
        if (req.reasoning?.effort) thinkingSet.add(`reasoning.effort=${String(req.reasoning.effort)}`);
        if (req.reasoning_effort) thinkingSet.add(`reasoning_effort=${String(req.reasoning_effort)}`);
        if (req.enable_thinking !== undefined) thinkingSet.add(`enable_thinking=${String(req.enable_thinking)}`);
        if (req.chat_template_kwargs?.enable_thinking !== undefined) thinkingSet.add(`chat_template_kwargs.enable_thinking=${String(req.chat_template_kwargs.enable_thinking)}`);
        if (req.generationConfig?.thinkingConfig?.thinkingLevel) thinkingSet.add(`thinkingConfig.thinkingLevel=${String(req.generationConfig.thinkingConfig.thinkingLevel)}`);
        if (typeof req.generationConfig?.thinkingConfig?.thinkingBudget === "number") thinkingSet.add(`thinkingConfig.thinkingBudget=${req.generationConfig.thinkingConfig.thinkingBudget}`);
      }
      let roundCalls = 0;
      const chatIndices = new Set();
      if (Array.isArray(rec.response_events)) {
        for (const ev of rec.response_events) {
          if (!ev?.data || ev.data === "[DONE]") continue;
          let d;
          try { d = JSON.parse(ev.data); } catch { continue; }
          if (d?.type === "content_block_start" && d.content_block?.type === "tool_use") {
            roundCalls++;
            if (typeof d.content_block.name === "string") toolsSet.add(d.content_block.name);
          } else if (d?.type === "content_block_delta" && d.delta?.type === "thinking_delta" && typeof d.delta.thinking === "string") {
            reasoningChars += d.delta.thinking.length;
          } else if (d?.type === "response.output_item.added" && (d.item?.type === "function_call" || d.item?.type === "custom_tool_call")) {
            roundCalls++;
            if (typeof d.item.name === "string") toolsSet.add(d.item.name);
          } else if (d?.type === "response.reasoning_summary_text.delta" && typeof d.delta === "string") {
            reasoningChars += d.delta.length;
          } else if (d?.type === "response.completed" && typeof d.response?.usage?.output_tokens_details?.reasoning_tokens === "number") {
            reasoningTokens += d.response.usage.output_tokens_details.reasoning_tokens;
          }
          const delta = d?.choices?.[0]?.delta;
          if (delta) {
            for (const key of ["reasoning_content", "reasoning", "reasoning_text"]) {
              if (typeof delta[key] === "string") reasoningChars += delta[key].length;
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const idx = tc?.index ?? chatIndices.size;
                if (!chatIndices.has(idx)) {
                  chatIndices.add(idx);
                  roundCalls++;
                }
                if (typeof tc?.function?.name === "string" && tc.function.name) toolsSet.add(tc.function.name);
              }
            }
          }
          if (typeof d?.usage?.completion_tokens_details?.reasoning_tokens === "number") {
            reasoningTokens += d.usage.completion_tokens_details.reasoning_tokens;
          }
          const gemParts = d?.candidates?.[0]?.content?.parts;
          if (Array.isArray(gemParts)) {
            for (const p of gemParts) {
              if (p?.thought && typeof p.text === "string") reasoningChars += p.text.length;
              if (p?.functionCall) { roundCalls++; if (typeof p.functionCall.name === "string") toolsSet.add(p.functionCall.name); }
            }
          }
          if (typeof d?.usageMetadata?.thoughtsTokenCount === "number") {
            reasoningTokens += d.usageMetadata.thoughtsTokenCount;
          }
        }
      } else if (rec.response_body && typeof rec.response_body === "object") {
        const rb = rec.response_body;
        if (Array.isArray(rb.content)) {
          for (const block of rb.content) {
            if (block?.type === "tool_use") { roundCalls++; if (typeof block.name === "string") toolsSet.add(block.name); }
            if (block?.type === "thinking" && typeof block.thinking === "string") reasoningChars += block.thinking.length;
          }
        }
        const msg = rb.choices?.[0]?.message;
        if (msg) {
          for (const key of ["reasoning_content", "reasoning", "reasoning_text"]) {
            if (typeof msg[key] === "string") reasoningChars += msg[key].length;
          }
          if (Array.isArray(msg.tool_calls)) {
            roundCalls += msg.tool_calls.length;
            for (const tc of msg.tool_calls) if (typeof tc?.function?.name === "string") toolsSet.add(tc.function.name);
          }
        }
        if (Array.isArray(rb.output)) {
          for (const item of rb.output) {
            if (item?.type === "function_call" || item?.type === "custom_tool_call") { roundCalls++; if (typeof item.name === "string") toolsSet.add(item.name); }
          }
        }
        if (typeof rb.usage?.completion_tokens_details?.reasoning_tokens === "number") reasoningTokens += rb.usage.completion_tokens_details.reasoning_tokens;
        if (typeof rb.usage?.output_tokens_details?.reasoning_tokens === "number") reasoningTokens += rb.usage.output_tokens_details.reasoning_tokens;
        const gemParts = rb.candidates?.[0]?.content?.parts;
        if (Array.isArray(gemParts)) {
          for (const p of gemParts) {
            if (p?.thought && typeof p.text === "string") reasoningChars += p.text.length;
            if (p?.functionCall) { roundCalls++; if (typeof p.functionCall.name === "string") toolsSet.add(p.functionCall.name); }
          }
        }
        if (typeof rb.usageMetadata?.thoughtsTokenCount === "number") reasoningTokens += rb.usageMetadata.thoughtsTokenCount;
      }
      toolCallsTotal += roundCalls;
      if (roundCalls > maxParallel) maxParallel = roundCalls;
    }
  }
  return {
    turns_executed: turnsExecuted,
    tool_calls_total: toolCallsTotal,
    max_parallel_tool_calls: maxParallel,
    distinct_tools: [...toolsSet].slice(0, 32),
    thinking_params: [...thinkingSet].slice(0, 16),
    reasoning_chars: reasoningChars,
    reasoning_tokens: reasoningTokens,
  };
}

let portSeq = Number(A.port);
async function runOne(agentName, scenarioId, level, rep) {
  const agent = AGENTS[agentName];
  const scenario = SCENARIOS[scenarioId];
  const id = `${A.label}-${agentName}-${scenarioId}-${level}${rep > 1 ? `-r${rep}` : ""}`;
  const runDir = join(A.out, id);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const ws = join("/tmp/work", id);
  const home = join("/tmp/home", id);
  rmSync(ws, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(home, { recursive: true });
  scenario.setup(ws);

  const upTap = UP_TAP[agent.protocol];
  let upFrom = 0;
  if (upTap) upFrom = Number(await (await fetch(`${upTap}/_tap/seq`)).text());
  const port = portSeq++;
  const tapFile = join(runDir, "tap.jsonl");
  const tap = spawn("node", [join(HERE, "tap.ts")], { env: { ...process.env, TAP_PORT: String(port), TAP_UPSTREAM: UP[agent.protocol], TAP_KEY: KEY, TAP_OUT: tapFile }, stdio: ["ignore", "ignore", "pipe"] });
  let tapErr = "";
  tap.stderr.on("data", (d) => (tapErr += d));
  if (!(await waitTap(port))) {
    tap.kill();
    return { id, error: `tap failed to start: ${tapErr}` };
  }

  const prompts = Array.isArray(scenario.turns) && scenario.turns.length ? scenario.turns : [scenario.prompt];
  const multiTurn = prompts.length > 1;
  const sessionId = randomUUID();
  const sessionFile = join(home, "pi-session.jsonl");
  const baseEnv = { PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8", TERM: "dumb", CI: "1", NO_COLOR: "1" };
  let lastCmd = [];
  let lastEnv = baseEnv;
  let totalOut = "";
  let totalErr = "";
  let finalCode = 0;
  let anyTimedOut = false;
  const turnResults = [];
  const t0 = performance.now();
  for (let turnIndex = 0; turnIndex < prompts.length; turnIndex++) {
    const launch = agent.build({ prompt: prompts[turnIndex], ws, tap: `http://127.0.0.1:${port}`, level, home, turnIndex, multiTurn, sessionId, sessionFile });
    const env = { ...baseEnv, ...launch.env };
    lastCmd = [launch.cmd, ...launch.args.map((a) => (a === prompts[turnIndex] ? "<prompt>" : a))];
    lastEnv = env;
    const tTurn = performance.now();
    const resTurn = await sh(launch.cmd, launch.args, { cwd: ws, env, timeoutMs: Number(A.timeout) * 1000 });
    const durTurn = Math.round(performance.now() - tTurn);
    turnResults.push({ turn: turnIndex + 1, exit_code: resTurn.code, timed_out: resTurn.timedOut, duration_ms: durTurn });
    totalOut += (turnIndex ? `\n--- turn ${turnIndex + 1} ---\n` : "") + resTurn.out;
    totalErr += (turnIndex ? `\n--- turn ${turnIndex + 1} ---\n` : "") + resTurn.err;
    finalCode = resTurn.code;
    if (resTurn.timedOut) anyTimedOut = true;
    if (resTurn.code !== 0 || resTurn.timedOut) break;
  }
  const duration = Math.round(performance.now() - t0);
  const r = { code: finalCode, out: totalOut, err: totalErr, timedOut: anyTimedOut };
  const launch = { cmd: lastCmd[0] };
  const env = lastEnv;
  tap.kill();
  let upstreamRecords = 0;
  if (upTap) {
    const dump = await (await fetch(`${upTap}/_tap/dump?from=${upFrom}`)).text();
    writeFileSync(join(runDir, "upstream.jsonl"), dump ? dump + "\n" : "");
    upstreamRecords = dump ? dump.split("\n").length : 0;
  }

  writeFileSync(join(runDir, "stdout.txt"), r.out);
  writeFileSync(join(runDir, "stderr.txt"), r.err);
  let check;
  try {
    check = scenario.check(ws);
  } catch (e) {
    check = { pass: false, detail: `check error: ${e.message}` };
  }
  const workspace = snapshot(ws);
  const telemetry = summarizeTap(tapFile, turnResults.length);
  writeFileSync(join(runDir, "workspace.json"), JSON.stringify(workspace, null, 2));
  const meta = {
    id,
    label: A.label,
    agent: agentName,
    scenario: scenarioId,
    level,
    protocol: agent.protocol,
    upstream: UP[agent.protocol],
    model: MODEL[agent.protocol],
    command: lastCmd.join(" "),
    exit_code: r.code,
    timed_out: r.timedOut,
    duration_ms: duration,
    turns: turnResults,
    telemetry,
    check,
    upstream_records: upstreamRecords,
    tap_records: existsSync(tapFile) ? readFileSync(tapFile, "utf8").split("\n").filter(Boolean).length : 0,
  };
  writeFileSync(join(runDir, "meta.json"), JSON.stringify(meta, null, 2));
  console.error(`${check.pass ? "PASS" : "FAIL"}  ${id}  exit=${r.code}${r.timedOut ? " TIMEOUT" : ""}  ${Math.round(duration / 1000)}s  tap=${meta.tap_records}  ${check.detail}`);
  if (A["summary-json"]) {
    const requests = [];
    if (existsSync(tapFile)) for (const line of readFileSync(tapFile, "utf8").split("\n")) {
      if (!line) continue;
      const { method, path, status } = JSON.parse(line);
      requests.push({ method, path, status });
    }
    const version = execFileSync(launch.cmd, ["--version"], { cwd: ws, env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const { upstream: _relay, ...result } = meta;
    const diagnostic = r.code !== 0 || !check.pass ? (r.err.trim() || r.out.trim()).slice(-2000) : undefined;
    console.log(JSON.stringify({ ...result, version, workspace, requests, diagnostic }));
  }
  return meta;
}

const agents = A.agents.split(",");
const scenarios = A.scenarios.split(",");
mkdirSync(A.out, { recursive: true });
let hasFailure = false;
for (const a of agents) {
  if (!AGENTS[a]) throw new Error(`unknown agent ${a}`);
  const levels = A.levels === "all" ? AGENTS[a].levels : A.levels.split(",").filter((l) => AGENTS[a].levels.includes(l));
  for (const s of scenarios) {
    if (!SCENARIOS[s]) throw new Error(`unknown scenario ${s}`);
    for (const l of levels) {
      for (let i = 1; i <= Number(A.repeat); i++) {
        const meta = await runOne(a, s, l, i);
        if (meta?.error || !meta?.check?.pass || meta?.exit_code !== 0 || meta?.timed_out) hasFailure = true;
      }
    }
  }
}
if (hasFailure && !A["summary-json"]) process.exitCode = 1;
