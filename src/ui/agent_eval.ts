import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { ADAPTERS } from "../protocols/index.ts";
import type { Target } from "../types.ts";
import { isObj } from "../util.ts";

export const EVAL_AGENTS = {
  claude: {
    title: "Claude Code",
    protocol: "anthropic_messages",
    levels: ["default", "low", "medium", "high", "xhigh", "max", "thinking-tokens-0", "thinking-tokens-4000", "disable-thinking"],
  },
  codex: {
    title: "Codex CLI",
    protocol: "openai_responses",
    levels: ["default", "minimal", "low", "medium", "high", "xhigh"],
  },
  opencode: {
    title: "opencode",
    protocol: "openai_chat",
    levels: ["default", "minimal", "low", "medium", "high", "max"],
  },
  pi: {
    title: "pi",
    protocol: "openai_chat",
    levels: ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
  },
  gemini: {
    title: "Gemini CLI",
    protocol: "gemini_generate",
    levels: ["default", "minimal", "low", "medium", "high"],
  },
} as const;
export const EVAL_SCENARIOS = {
  "config-port": { title: "读取配置并写出端口", task: "读取 config.json，把 server.port 写入 port.txt。", artifact: "port.txt", check: "文件去掉首尾空白后等于 8080。", turns: 1 },
  bugfix: { title: "修复失败的单元测试", task: "修复 calc.py 中的错误，保留 test_calc.py。", artifact: "calc.py", check: "python3 -m unittest 通过，且 test_calc.py 内容与初始文件一致。", turns: 1 },
  "count-lines": { title: "统计文本文件的行数", task: "统计 data/ 下三个 .txt 文件的行数，写入 summary.json。", artifact: "summary.json", check: "JSON 对象只含 a.txt、b.txt 和 c.txt，行数分别为 3、2、5。", turns: 1 },
  math: { title: "计算并写出答案", task: "计算小于 1000、能被 7 整除且不能被 11 整除的正整数个数，把答案写入 answer.txt。", artifact: "answer.txt", check: "文件去掉首尾空白后等于 130。", turns: 1 },
  "multi-file-refactor": { title: "跨文件修复与测试回归", task: "修复 utils.py 与 service.py 中的 bug，保留 test_service.py 并写入 changed.json。", artifact: "changed.json", check: "python3 -m unittest 通过、test_service.py 未被改动，且 changed.json 为 [\"service.py\", \"utils.py\"]。", turns: 1 },
  "multi-turn-session": { title: "多轮会话续接与跨轮记忆", task: "第 1 轮读 service.json 记住端口与前缀；第 2 轮续接同一会话结合新参数写出 session.json。", artifact: "session.json", check: "完成 2 轮会话续接，且 session.json 的 endpoint 等于 \"GW-9090-prod\"。", turns: 2 },
  "multi-tool-parallel": { title: "多文件读取与脚本协作（多工具）", task: "读取 alpha/beta/gamma 三个 JSON 并运行 checksum.py，汇总写入 report.json。", artifact: "report.json", check: "report.json 包含 alpha=11、beta=22、gamma=33、checksum=1353。", turns: 1 },
} as const;

type EvalAgent = keyof typeof EVAL_AGENTS;
type EvalScenario = keyof typeof EVAL_SCENARIOS;

export interface AgentEvalTelemetry {
  turns_executed: number;
  tool_calls_total: number;
  max_parallel_tool_calls: number;
  distinct_tools: string[];
  thinking_params: string[];
  reasoning_chars: number;
  reasoning_tokens: number;
}

export interface AgentEvalResult {
  kind: "agent_eval";
  target: string;
  agent: EvalAgent;
  scenario: EvalScenario;
  level?: string;
  version: string;
  status: "passed" | "failed";
  runtime: "vm" | "docker";
  model: string;
  started: string;
  finished: string;
  duration_ms: number;
  exit_code: number | null;
  timed_out: boolean;
  turns?: { turn: number; exit_code: number | null; timed_out: boolean; duration_ms: number }[];
  telemetry?: AgentEvalTelemetry;
  check: { pass: boolean; detail: string };
  requests: { method: string; path: string; status?: number }[];
  artifact?: string;
  diagnostic?: string;
}

const runCommand = promisify(execFile);
const HOP_HEADERS = ["host", "connection", "transfer-encoding", "keep-alive", "upgrade", "proxy-authorization", "proxy-authenticate", "te", "trailer"];
const IMAGE = "gwprobe-eval:latest";
const BASE_IMAGE = "gwprobe-agents-base:latest";

function docker(args: string[], signal?: AbortSignal, timeout = 12_000) {
  // Applications started from Finder may inherit only the system PATH.
  const path = process.platform === "darwin"
    ? [process.env.PATH, "/usr/local/bin", "/opt/homebrew/bin", join(homedir(), ".docker/bin")].filter(Boolean).join(delimiter)
    : process.env.PATH;
  return runCommand("docker", args, { env: { ...process.env, PATH: path }, signal, timeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
}

/** The container's tap can only forward the selected protocol to the selected gateway. */
async function openGatewayRelay(target: Target, agent: EvalAgent, host: string, signal: AbortSignal) {
  const { protocol } = EVAL_AGENTS[agent];
  const upstream = new URL(target.base_url);
  if (!/^https?:$/.test(upstream.protocol) || upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error("网关 Base URL 应为不含鉴权信息、查询参数或片段的 HTTP(S) 地址");
  }
  const model = target.models[protocol] ?? "";
  const nativePath = ADAPTERS[protocol].pathFor(model, true);
  const nativeBase = nativePath.split("?")[0]!;
  const geminiGenerateBase = protocol === "gemini_generate" ? ADAPTERS.gemini_generate.pathFor(model, false) : "";
  const geminiCountPath = protocol === "gemini_generate" ? `/v1beta/models/${encodeURIComponent(model)}:countTokens` : "";
  const rawCountPath = protocol === "gemini_generate" ? `/v1beta/models/${model}:countTokens` : "";
  const configuredPath = (target.paths?.[protocol] ?? nativePath).replace("{model}", encodeURIComponent(model));
  const prefix = upstream.pathname.replace(/\/+$/, "");
  const configured = new URL(upstream.origin + prefix + (configuredPath.startsWith("/") ? "" : "/") + configuredPath);
  const token = `/${randomUUID()}`;
  if (target.api_key) http.validateHeaderValue("authorization", target.api_key);
  for (const [name, value] of Object.entries(target.headers ?? {})) {
    http.validateHeaderName(name);
    http.validateHeaderValue(name, value);
  }
  const relay = http.createServer((req, res) => {
    const incoming = new URL(`http://relay${req.url?.startsWith("/") ? req.url : "/"}`);
    const pathname = incoming.pathname.slice(token.length);
    if (!incoming.pathname.startsWith(token + "/")) return res.writeHead(404).end();
    const post = req.method === "POST";
    const geminiGenerateMatch = protocol === "gemini_generate" && post && (pathname === geminiGenerateBase || pathname === `/v1beta/models/${encodeURIComponent(model)}:generateContent` || pathname === `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent`);
    const geminiCountMatch = protocol === "gemini_generate" && post && (pathname === geminiCountPath || pathname === rawCountPath);
    const messages = post && (pathname === nativeBase || geminiGenerateMatch);
    const countTokens = (post && protocol === "anthropic_messages" && pathname === "/v1/messages/count_tokens") || geminiCountMatch;
    const models = req.method === "GET" && (pathname === "/v1/models" || (protocol === "gemini_generate" && pathname === "/v1beta/models"));
    if (!messages && !countTokens && !models) return res.writeHead(404).end();

    const url = models ? new URL(upstream.origin + prefix + pathname) : new URL(configured);
    if (countTokens) {
      if (protocol === "anthropic_messages") url.pathname += "/count_tokens";
      else url.pathname = `${prefix}/v1beta/models/${encodeURIComponent(model)}:countTokens`;
    } else if (geminiGenerateMatch && pathname.endsWith(":generateContent")) {
      url.pathname = url.pathname.replace(/:streamGenerateContent$/, ":generateContent");
      url.searchParams.delete("alt");
    }
    for (const [key, value] of incoming.searchParams) {
      if (protocol === "gemini_generate" && key === "key") continue;
      if (!url.searchParams.has(key)) url.searchParams.append(key, value);
    }
    const headers = { ...req.headers };
    for (const key of [...HOP_HEADERS, "authorization", "x-api-key", "api-key", "x-goog-api-key", "cookie"]) delete headers[key];
    headers["accept-encoding"] = "identity";
    if (target.api_key) {
      if (protocol === "gemini_generate") {
        headers["x-goog-api-key"] = target.api_key;
      } else {
        if (protocol === "anthropic_messages" && (req.headers["x-api-key"] || !req.headers.authorization)) headers["x-api-key"] = target.api_key;
        if (protocol !== "anthropic_messages" || req.headers.authorization) headers.authorization = `Bearer ${target.api_key}`;
      }
    }
    if (protocol === "anthropic_messages" && target.anthropic_version) headers["anthropic-version"] = target.anthropic_version;
    for (const [name, value] of Object.entries(target.headers ?? {})) {
      if (HOP_HEADERS.includes(name.toLowerCase())) continue;
      if (value === "__delete__") delete headers[name.toLowerCase()];
      else headers[name.toLowerCase()] = value;
    }
    const forward = url.protocol === "https:" ? https.request : http.request;
    const fail = () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "gwprobe could not reach the gateway" } }));
    };
    const out = forward(url, { method: req.method, headers, signal }, (result) => {
      for (const key of [...HOP_HEADERS, "set-cookie", "location"]) delete result.headers[key];
      res.writeHead(result.statusCode ?? 502, result.headers);
      result.once("error", fail);
      result.pipe(res);
    });
    out.setTimeout(target.timeout_ms ?? 90_000, () => out.destroy());
    out.once("error", fail);
    res.once("close", () => { if (!res.writableFinished) out.destroy(); });
    req.pipe(out);
    return undefined;
  });
  const ready = Promise.withResolvers<void>();
  relay.once("error", ready.reject);
  relay.listen(0, host, ready.resolve);
  await ready.promise;
  return {
    port: (relay.address() as AddressInfo).port,
    path: token,
    close() { relay.close(); relay.closeAllConnections(); },
  };
}

async function runDocker(evalDir: string, target: Target, agent: EvalAgent, scenario: EvalScenario, level: string, model: string, signal: AbortSignal, progress: (message: string) => void) {
  progress("检查本机 Docker");
  let desktop: boolean;
  try {
    const info = await docker(["info", "--format", "{{.OperatingSystem}}"], signal);
    desktop = info.stdout.includes("Docker Desktop");
  } catch {
    signal.throwIfAborted();
    throw new Error("Docker 未就绪。请启动 Docker Desktop 或本机 Docker Engine");
  }
  const macOrWindows = process.platform !== "linux";
  if (macOrWindows && !desktop) throw new Error("此系统的本地评测需要 Docker Desktop");

  progress("准备 eval 镜像，首次构建需下载 CLI");
  for (const [file, image] of [["Dockerfile.base", BASE_IMAGE], ["Dockerfile", IMAGE]]) {
    try {
      await docker(["build", "-f", join(evalDir, file), "-t", image, evalDir], signal, 1_200_000);
    } catch (error) {
      signal.throwIfAborted();
      const detail = isObj(error) && typeof error.stderr === "string" ? error.stderr.trim().split("\n").slice(-3).join(" ") : "";
      throw new Error(`构建 ${image} 失败${detail ? `（${detail}）` : ""}`);
    }
  }

  const bridge = desktop ? "127.0.0.1" : (await docker(["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"], signal)).stdout.trim();
  if (!desktop && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bridge)) throw new Error("Docker bridge 缺少 IPv4 网关");
  const gateway = await openGatewayRelay(target, agent, bridge, signal);
  const relayUrl = `http://${desktop ? "host.docker.internal" : bridge}:${gateway.port}${gateway.path}`;
  const container = `gwprobe-eval-${randomUUID()}`;
  let processStarted = false;
  try {
    progress(`在 Docker 中运行 ${EVAL_AGENTS[agent].title}`);
    signal.throwIfAborted();
    processStarted = true;
    const perTurnTimeout = EVAL_SCENARIOS[scenario].turns > 1 ? 180 : 120;
    const envSuffix = agent === "claude" ? "ANTHROPIC" : agent === "gemini" ? "GEMINI" : "OPENAI";
    const { stdout } = await docker([
      "run", "--rm", "--init", "--pull=never", "--name", container,
      "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=256", "--memory=2g",
      "-e", `UP_${envSuffix}=${relayUrl}`,
      "-e", `MODEL_${envSuffix}=${model}`,
      IMAGE, "--summary-json", "--agents", agent, "--scenarios", scenario, "--levels", level, "--timeout", String(perTurnTimeout), "--label", "desktop",
    ], signal, perTurnTimeout * 1000 + 30_000);
    return { output: stdout.trim(), relayPath: gateway.path };
  } catch (error) {
    signal.throwIfAborted();
    if (isObj(error) && typeof error.stdout === "string") {
      const out = error.stdout.trim();
      try {
        const parsed = JSON.parse(out);
        if (parsed?.agent === agent && parsed?.scenario === scenario && typeof parsed?.check?.pass === "boolean" && Array.isArray(parsed?.requests)) {
          return { output: out, relayPath: gateway.path };
        }
      } catch {}
    }
    throw new Error(isObj(error) && "code" in error ? "容器执行失败。请检查 Docker 日志和网关连通性" : String(error));
  } finally {
    gateway.close();
    if (processStarted) await docker(["rm", "-f", container], undefined, 6000).catch(() => {});
  }
}

async function runVM(vmDir: string, target: Target, agent: EvalAgent, scenario: EvalScenario, level: string, model: string, signal: AbortSignal, progress: (message: string) => void) {
  const relay = await openGatewayRelay(target, agent, "127.0.0.1", signal);
  try {
    progress(`启动内置 Linux 环境 · ${EVAL_AGENTS[agent].title}`);
    const job = Buffer.from(JSON.stringify({ agent, scenario, level, model, relayPath: relay.path })).toString("base64url");
    const timeoutMs = EVAL_SCENARIOS[scenario].turns > 1 ? 210_000 : 150_000;
    const result = await runCommand(join(vmDir, "gwprobe-eval-vm"), [join(vmDir, "kernel"), join(vmDir, "root.squashfs"), String(relay.port), job],
      { signal, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: {} });
    const rows = result.stdout.split("\n");
    const line = rows.findLast((value) => value.startsWith("GWPROBE_RESULT "));
    if (!line) throw new Error(`内置 Linux 环境没有生成评测结果。${rows.slice(-8).join(" ").trim()}`);
    return { output: line.slice("GWPROBE_RESULT ".length), relayPath: relay.path };
  } catch (error) {
    signal.throwIfAborted();
    const serial = isObj(error) && typeof error.stdout === "string" ? error.stdout.trim().slice(-1500) : "";
    const stderr = isObj(error) && typeof error.stderr === "string" ? error.stderr.trim().slice(-1000) : "";
    const message = serial || stderr || (error instanceof Error && String(error.message).includes("Command failed:") ? "内置 Linux 环境启动失败或超时" : String(error));
    throw new Error(message.replaceAll(relay.path, "<gateway relay>"));
  } finally {
    relay.close();
  }
}

export async function runAgentEval(
  evalDir: string,
  { target, agent, scenario, level = "default" }: { target: Target; agent: EvalAgent; scenario: EvalScenario; level?: string },
  signal: AbortSignal,
  progress: (message: string) => void,
  vmDir?: string,
): Promise<AgentEvalResult> {
  const { protocol } = EVAL_AGENTS[agent];
  const model = target.models[protocol];
  if (!target.protocols.includes(protocol) || !model || /^-/.test(model) || /[\u0000-\u001f]/.test(model)) throw new Error(`请为 ${protocol} 配置 Model ID`);
  const started = new Date().toISOString();
  const { output, relayPath } = vmDir
    ? await runVM(vmDir, target, agent, scenario, level, model, signal, progress)
    : await runDocker(evalDir, target, agent, scenario, level, model, signal, progress);
  const row = JSON.parse(output);
  if (row.agent !== agent || row.scenario !== scenario || typeof row.version !== "string" || !row.version || typeof row.check?.pass !== "boolean" || !Array.isArray(row.requests)) {
    throw new Error("隔离环境没有返回有效的 CLI 执行记录");
  }
  const redact = (value: string) => {
    const noRelay = value.replaceAll(relayPath, "<gateway relay>");
    return target.api_key ? noRelay.replaceAll(target.api_key, "***") : noRelay;
  };
  const route = ADAPTERS[protocol].pathFor(model, true).split("?")[0];
  const altRoute = protocol === "gemini_generate" ? ADAPTERS[protocol].pathFor(model, false).split("?")[0] : route;
  const accepted = row.requests.some((r: AgentEvalResult["requests"][number]) => r.method === "POST" && (r.path.split("?")[0] === route || r.path.split("?")[0] === altRoute) && r.status !== undefined && r.status >= 200 && r.status < 300);
  const artifact = row.workspace?.[EVAL_SCENARIOS[scenario].artifact];
  const safeNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const rawTelemetry = isObj(row.telemetry) ? row.telemetry : undefined;
  const telemetry: AgentEvalTelemetry | undefined = rawTelemetry ? {
    turns_executed: safeNum(rawTelemetry.turns_executed),
    tool_calls_total: safeNum(rawTelemetry.tool_calls_total),
    max_parallel_tool_calls: safeNum(rawTelemetry.max_parallel_tool_calls),
    distinct_tools: Array.isArray(rawTelemetry.distinct_tools) ? rawTelemetry.distinct_tools.filter((x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(x)).slice(0, 32) : [],
    thinking_params: Array.isArray(rawTelemetry.thinking_params) ? rawTelemetry.thinking_params.filter((x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9_.=-]{1,64}$/.test(x)).slice(0, 16) : [],
    reasoning_chars: safeNum(rawTelemetry.reasoning_chars),
    reasoning_tokens: safeNum(rawTelemetry.reasoning_tokens),
  } : undefined;
  const turns = Array.isArray(row.turns)
    ? row.turns.filter(isObj).map((t: any, idx: number) => ({
      turn: safeNum(t.turn) || idx + 1,
      exit_code: typeof t.exit_code === "number" ? t.exit_code : null,
      timed_out: Boolean(t.timed_out),
      duration_ms: safeNum(t.duration_ms),
    }))
    : undefined;
  return {
    kind: "agent_eval", target: target.name, agent, scenario, level: typeof row.level === "string" ? row.level : level, model, started, finished: new Date().toISOString(),
    version: redact(row.version), duration_ms: row.duration_ms, exit_code: row.exit_code, timed_out: row.timed_out,
    ...(turns?.length ? { turns } : {}),
    ...(telemetry ? { telemetry } : {}),
    status: row.exit_code === 0 && !row.timed_out && row.check.pass && accepted ? "passed" : "failed",
    runtime: vmDir ? "vm" : "docker",
    check: { pass: row.check.pass, detail: redact(String(row.check.detail ?? "")) },
    requests: row.requests.map((r: AgentEvalResult["requests"][number]) => ({ method: r.method, path: redact(r.path), status: r.status })),
    artifact: typeof artifact === "string" ? redact(artifact) : undefined,
    diagnostic: typeof row.diagnostic === "string" && row.diagnostic ? redact(row.diagnostic) : undefined,
  };
}
