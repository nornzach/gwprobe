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
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SCENARIOS } from "./scenarios.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const { values: A } = parseArgs({
  options: {
    agents: { type: "string", default: "claude,codex,opencode,pi" },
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
};
const KEY = process.env.UP_KEY ?? process.env.DEEPSEEK_API_KEY ?? "";
const MODEL = { anthropic: process.env.MODEL_ANTHROPIC ?? "deepseek-flash", openai: process.env.MODEL_OPENAI ?? "deepseek-flash" };
const PLACEHOLDER = "sk-placeholder-not-a-real-key";
// 可选：网关与上游之间的第二个抓包点（控制端口 URL）。设置后，每个 run 会额外导出"网关实际发往上游的请求"。
const UP_TAP = { anthropic: process.env.UP_TAP_ANTHROPIC, openai: process.env.UP_TAP_OPENAI };

// ---------- 各 Agent 的启动方式 ----------
// levels：该 Agent 自己的 thinking 控制能取的档位；每个档位如何落到命令行 / 环境变量 / 配置，是这里的"被测对象"，
// 最终线上到底发了什么，以抓到的请求为准，而不是以这里的意图为准。
const AGENTS = {
  claude: {
    protocol: "anthropic",
    levels: ["default", "low", "medium", "high", "xhigh", "max", "thinking-tokens-0", "thinking-tokens-4000", "disable-thinking"],
    build({ prompt, ws, tap, level, home }) {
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
      const args = ["-p", prompt, "--dangerously-skip-permissions", "--output-format", "json", "--no-session-persistence", "--model", MODEL.anthropic];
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
    build({ prompt, ws, tap, level, home }) {
      const codexHome = join(home, ".codex");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(
        join(codexHome, "config.toml"),
        `model = ${JSON.stringify(MODEL.openai)}\nmodel_provider = "tap"\n\n[model_providers.tap]\nname = "tap"\nbase_url = "${tap}/v1"\nenv_key = "TAP_KEY"\nwire_api = "responses"\n`,
      );
      const args = ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--ephemeral", "--json", "-C", ws];
      if (level !== "default") args.push("-c", `model_reasoning_effort="${level}"`);
      args.push(prompt);
      return { cmd: "codex", args, env: { CODEX_HOME: codexHome, TAP_KEY: PLACEHOLDER } };
    },
  },
  opencode: {
    protocol: "openai",
    levels: ["default", "minimal", "low", "medium", "high", "max"],
    build({ prompt, ws, tap, level, home }) {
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
      const args = ["run", "--auto", "-m", `tap/${MODEL.openai}`, "--format", "json", "--dir", ws];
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
    build({ prompt, ws, tap, level, home }) {
      const dir = join(home, ".pi", "agent");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify({ providers: { tap: { baseUrl: `${tap}/v1`, api: "openai-completions", apiKey: PLACEHOLDER, models: [{ id: MODEL.openai, name: MODEL.openai, reasoning: true, contextWindow: 128000, maxTokens: 32000 }] } } }, null, 2),
      );
      const args = ["-p", "--provider", "tap", "--model", MODEL.openai, "--api-key", PLACEHOLDER, "--no-session", "--offline"];
      if (level !== "default") args.push("--thinking", level);
      args.push(prompt);
      return { cmd: "pi", args, env: {} };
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

  const launch = agent.build({ prompt: scenario.prompt, ws, tap: `http://127.0.0.1:${port}`, level, home });
  const env = { PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8", TERM: "dumb", CI: "1", NO_COLOR: "1", ...launch.env };
  const t0 = performance.now();
  const r = await sh(launch.cmd, launch.args, { cwd: ws, env, timeoutMs: Number(A.timeout) * 1000 });
  const duration = Math.round(performance.now() - t0);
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
    command: [launch.cmd, ...launch.args.map((a) => (a === scenario.prompt ? "<prompt>" : a))].join(" "),
    exit_code: r.code,
    timed_out: r.timedOut,
    duration_ms: duration,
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
for (const a of agents) {
  if (!AGENTS[a]) throw new Error(`unknown agent ${a}`);
  const levels = A.levels === "all" ? AGENTS[a].levels : A.levels.split(",").filter((l) => AGENTS[a].levels.includes(l));
  for (const s of scenarios) {
    if (!SCENARIOS[s]) throw new Error(`unknown scenario ${s}`);
    for (const l of levels) for (let i = 1; i <= Number(A.repeat); i++) await runOne(a, s, l, i);
  }
}
