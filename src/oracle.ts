// 差分与分类层。三档预言机：
//   1) 静态不变量（协议规定的类型、信封、流式语法、usage 算术）
//   2) 直连基线（同一探针直接打原厂，比较形状 / 枚举 / 接受与拒绝）
//   3) mock 上游日志（网关把请求改成了什么、签名是否原样回传、上游会不会拒绝）
// 在此之上：多采样的统计判定、agent 场景的跨轮不变量、跨探针的 compare（如 reasoning effort 是否真的生效）。
import { webCitations } from "./citations.ts";
import { checkKeyOrder, validate } from "./jsonschema.ts";
import { ADAPTERS, ARGUMENTS_WIRE_TYPE, wantsStream } from "./protocols/index.ts";
import { auxiliary, errorFingerprint, inputRule, recordedErrorIssues, requestedSchema } from "./probe_policy.ts";
import { schemaKeywords } from "./schema_rules.ts";
import type { CandidateIR } from "./types.ts";
import type {
  EvidenceTier,
  Exchange,
  Expect,
  Finding,
  FindingCode,
  Label,
  MockJournalEntry,
  Obj,
  Probe,
  ProbeRun,
  Protocol,
  ResponseIR,
  Severity,
} from "./types.ts";
import { flattenLeaves, getPath, getPathAll, idClass, INVALID_KEY, isObj, mean, shapeOf, stableStringify, truncate, tryJson } from "./util.ts";
import { requestIssues } from "./wire_contracts.ts";

type Add = (label: Label, severity: Severity, message: string, extra?: { turn?: number; evidence?: unknown; tier?: EvidenceTier; code?: FindingCode }) => void;
export type OracleCheck = (probe: Probe, run: ProbeRun, baseline?: ProbeRun | null) => Finding[];
const CUSTOM_ORACLE_CHECKS: Record<string, OracleCheck> = {};

/** 注册自定义预言机检查（可供 packs 的 plugin.mjs 使用） */
export function registerOracleCheck(name: string, fn: OracleCheck): void {
  CUSTOM_ORACLE_CHECKS[name] = fn;
}

const SEV: Severity[] = ["S1", "S2", "S3", "S4"];
const capS3 = (s: Severity): Severity => (s === "S1" || s === "S2" ? "S3" : s);

/** 一次完整场景（多轮）的视图；第 1 次采样带原始往返，其余只有 IR */
interface SampleView {
  turns: ResponseIR[];
  called: string[];
  exchanges?: Exchange[];
  incomplete?: boolean;
}

function viewsOf(run: ProbeRun): SampleView[] {
  return [
    { turns: run.turns.map((t) => t.ir), called: run.called_tools ?? [], exchanges: run.turns.map((t) => t.exchange), incomplete: run.notes.includes("agent_incomplete") },
    ...(run.samples ?? []).map((s) => ({ turns: s.ir, called: s.called, incomplete: s.incomplete })),
  ];
}

/**
 * @param baseline undefined = 未启用基线；null = 启用了但缺这一条
 */
export function evaluate(probe: Probe, run: ProbeRun, baseline?: ProbeRun | null): Finding[] {
  if (run.skipped) return [];
  const findings: Finding[] = [];
  const mkAdd = (defaultTier: EvidenceTier): Add => (label, severity, message, extra = {}) => {
    const { tier, ...rest } = extra;
    findings.push({ probe_id: probe.id, target: run.target, protocol: run.protocol, label, severity, message, evidence_tier: tier ?? defaultTier, ...rest });
  };
  const addDet = mkAdd("deterministic");
  const addBase = mkAdd("baseline_diff");
  const addBehav = mkAdd("behavioral");

  // 边界搜索和通用 HTTP 探针的往返不是"一次完整的生成"：静态不变量对它们没有意义（被拒的那次本来就是错误）
  const generic = auxiliary(probe, run);
  if (!generic) {
    run.turns.forEach((t, i) => {
      const sentBody = run.sent_bodies[i];
      staticChecks(run.protocol, t.ir, i + 1, addDet, { sentBody, targetUrl: t.exchange.url, rawResponse: t.exchange.raw });
      if (t.exchange.status >= 400) {
        const issues = recordedErrorIssues(probe, run, i + 1, t.exchange.json ?? t.ir.body);
        if (issues.length) addDet("TYPE_CHANGED", "S3", `error response fields: ${issues.join(". ")}`, { turn: i + 1, code: "ERROR_ENVELOPE_INVALID", evidence: issues });
      }
      const choices = t.ir.candidates;
      const primary = choices?.find((c) => c.index === 0) ?? choices?.[0];
      for (const c of choices ?? []) if (c !== primary) staticChecks(run.protocol, { ...t.ir, ...c, stream: undefined, usage: undefined }, i + 1, (label, severity, msg, extra) => addDet(label, severity, `candidate[${c.index}]: ${msg}`, extra), { sentBody, targetUrl: t.exchange.url });
      const urlModel = run.protocol === "gemini_generate" ? /\/models\/([^/:?#]+)(?::|$)/.exec(t.exchange.url ?? "")?.[1] : undefined;
      modelEchoCheck(run.protocol, typeof sentBody?.model === "string" ? sentBody.model : (run.model ?? (urlModel ? decodeURIComponent(urlModel) : undefined)), t.ir, i + 1, addDet);
    });
    if (run.turns.length > 2) agentInvariants(run, addDet);
  }
  const expect: Expect | undefined = probe.expect || probe.expect_by_protocol?.[run.protocol] ? { ...probe.expect, ...probe.expect_by_protocol?.[run.protocol] } : undefined;
  if (probe.limit) limitChecks(probe, run, baseline, addDet);
  if (probe.twin && run.twin && run.turns[0]) twinChecks(run.turns[0].ir, run.twin.ir, addBehav, expect);

  const views = viewsOf(run);
  const mutationNA = run.notes.find((n) => n.startsWith("mutation"));
  const multiTurn = !!probe.followup || !!probe.agent;

  if (probe.expect_first) checkExpect(probe, probe.expect_first, views[0], 1, addBehav);
  if (probe.expect_each) run.turns.forEach((_, i) => checkExpect(probe, probe.expect_each!, views[0], i + 1, addBehav));

  if (expect) {
    if (mutationNA) addDet("INCONCLUSIVE", "S4", mutationNA, { code: "MUTATION_NA" });
    else if (probe.followup && !probe.agent && run.turns.length < 2) {
      addDet("INCONCLUSIVE", "S4", `final-turn expectations not checked: ${run.notes.join("; ") || "turn 2 did not run"}`, { code: "FINAL_TURN_UNCHECKED" });
    } else sampledExpect(probe, expect, views, multiTurn, addBehav);
    if (expect.cache_stable) cacheStability(views, addBehav);
  }

  if (probe.oracle.includes("baseline_diff") && baseline !== undefined) {
    if (!baseline || baseline.skipped) {
      addBase("INCONCLUSIVE", "S4", baseline ? `baseline skipped: ${baseline.skipped}` : "no baseline run for this probe/protocol", { code: baseline ? "BASELINE_SKIPPED" : "BASELINE_MISSING" });
    } else {
      diffAgainstBaseline(run, baseline, addBase);
      if (probe.id.startsWith("AUTO-") && baseline.turns[0] && !baseline.turns[0].ir.ok && run.turns[0] && !run.turns[0].ir.ok) {
        addBase("INCONCLUSIVE", "S4", "the direct baseline also rejected this generated request; acceptance was not demonstrated", { code: "BASELINE_ALSO_REJECTED" });
      }
    }
  }
  if (probe.classify && run.outcome) {
    const ref = probe.reference?.[run.protocol];
    if (ref && ref !== run.outcome) addBehav("INCONCLUSIVE", "S4", `outcome "${run.outcome}" differs from the reference behaviour "${ref}" (research note, not a compatibility requirement)`, { code: "REFERENCE_BEHAVIOUR_DIFF" });
    if (baseline && baseline.outcome && baseline.outcome !== run.outcome) addBase("ENUM_REMAPPED", "S3", `outcome "${run.outcome}", baseline "${baseline.outcome}"`, { code: "BASELINE_OUTCOME_DIFF" });
  }
  if (probe.oracle.includes("timing")) timingChecks(run, baseline, addBehav);
  if (run.mock || run.journal_error) mockChecks(probe, run, addDet);
  for (const fn of Object.values(CUSTOM_ORACLE_CHECKS)) {
    for (const f of fn(probe, run, baseline) ?? []) if (f) findings.push(f);
  }
  // tolerate：探针明确接受的标签（例如观察性探针里上游本来就会拒绝某些取值）
  return dedupe(findings.filter((f) => !probe.tolerate?.includes(f.label)));
}

// ---------- 缓存 / 计费稳定性（顺序重复同一请求） ----------

function cacheStability(views: SampleView[], add: Add) {
  const rows = views.map((v) => v.turns.at(-1)).filter((ir): ir is ResponseIR => !!ir && ir.ok && ir.metrics.input !== undefined);
  if (rows.length < 3) return add("INCONCLUSIVE", "S4", `cache stability: only ${rows.length} successful repeat(s), need ≥ 3`, { code: "CACHE_STABILITY_INCONCLUSIVE" });
  const inputs = rows.map((r) => r.metrics.input!);
  const spread = (Math.max(...inputs) - Math.min(...inputs)) / Math.max(1, Math.max(...inputs));
  if (spread > 0.1) add("USAGE_ARITH", "S2", `the identical request was billed different input sizes across repeats: [${inputs.join(", ")}] (hidden per-channel injection or unstable usage accounting)`, { tier: "behavioral", code: "USAGE_ARITH_ERROR", evidence: { inputs } });
  const warm = rows.slice(1).map((r) => r.metrics.cached);
  if (warm.every((c) => c === undefined)) return add("MISSING", "S3", "usage has no cached-token field in any repeat (cache fields dropped, or the upstream does not report caching)", { code: "CACHE_FIELD_MISSING" });
  const hits = warm.map((c) => c ?? 0);
  const n = hits.filter((c) => c > 0).length;
  const shown = `[${rows.map((r) => r.metrics.cached ?? 0).join(", ")}]`;
  const warmWrites = rows.slice(1).filter((r) => (r.metrics.cache_write ?? 0) > 0 && (r.metrics.cached ?? 0) === 0).length;
  const maxIn = Math.max(...inputs);
  if (n === 0 && warmWrites > 0) {
    add("SEMANTIC_DEGRADED", "S2", `prompt cache rewrites on repeats without hitting (${warmWrites}/${hits.length} warm repeats billed cache_write while cached=0; cached per round ${shown}) — typical of dynamic prefix injection or account rotation`, { tier: "behavioral", code: "CACHE_REWRITE_NO_HIT", evidence: { cached: rows.map((r) => r.metrics.cached ?? 0), writes: rows.map((r) => r.metrics.cache_write ?? 0) } });
  } else if (n === 0) add("MISSING", "S3", `no prompt-cache hit in ${hits.length} sequential repeats of an identical long prefix: cached tokens per round ${shown}`, { tier: "behavioral", code: "CACHE_NO_HIT" });
  else if (n < hits.length) add("SEMANTIC_DEGRADED", "S2", `prompt cache is unstable: ${n}/${hits.length} warm repeats hit, cached tokens per round ${shown} (typical of a multi-account / multi-channel pool without sticky routing: misses are billed at full price)`, { tier: "behavioral", code: "CACHE_UNSTABLE", evidence: { cached: rows.map((r) => r.metrics.cached ?? 0) } });
  else if (maxIn >= 1000 && Math.min(...hits) < maxIn * 0.3) {
    add("SEMANTIC_DEGRADED", "S2", `only a small fraction of the long prefix hit cache (${Math.min(...hits)}/${maxIn} tokens, <30%; cached per round ${shown})`, { tier: "behavioral", code: "CACHE_LOW_HIT_RATIO", evidence: { inputs, cached: rows.map((r) => r.metrics.cached ?? 0) } });
  } else if (Math.min(...hits) < Math.max(...hits) * 0.6) add("SEMANTIC_DEGRADED", "S3", `cache hit size fluctuates: cached tokens per round ${shown}`, { tier: "behavioral", code: "CACHE_FLUCTUATES" });
}

// ---------- 0. 流式时序检测（假流式 / 缓冲转发） ----------

function timingChecks(run: ProbeRun, baseline: ProbeRun | null | undefined, add: Add) {
  run.turns.forEach((t, idx) => {
    const ir = t.ir;
    const timing = ir.stream?.timing;
    if (!ir.ok || !timing) return;
    if (timing.total_ms < 250 || timing.content_chunks < 4) return;
    const turn = idx + 1;
    const buffered =
      (timing.span_ratio < 0.12 && timing.ttfb_ratio > 0.85) ||
      (timing.total_ms >= 350 && timing.span_ms <= 40 && timing.tail_burst_ratio >= 0.9);
    if (buffered) {
      add(
        "STREAM_BUFFERED",
        "S2",
        `suspected buffered/fake streaming: TTFB ${timing.ttfb_ms}ms / total ${timing.total_ms}ms (${(timing.ttfb_ratio * 100).toFixed(0)}%), ${timing.content_chunks} content chunks arrived within ${timing.span_ms}ms`,
        { turn, code: "STREAM_BUFFERED", evidence: timing },
      );
      return;
    }
    if (timing.total_ms >= 3000 && timing.max_gap_ms >= 2500 && timing.max_gap_ms / timing.total_ms >= 0.72) {
      add(
        "STREAM_BUFFERED",
        "S2",
        `coarse stream stalling/chunk batching: max inter-chunk gap ${timing.max_gap_ms}ms out of ${timing.total_ms}ms (${Math.round((timing.max_gap_ms / timing.total_ms) * 100)}%)`,
        { turn, code: "STREAM_STALL", evidence: timing },
      );
      return;
    }
    const baseTiming = baseline?.turns[idx]?.ir.stream?.timing;
    if (baseTiming && baseTiming.total_ms >= 250 && baseTiming.span_ratio >= 0.35 && timing.span_ratio < 0.15) {
      add(
        "STREAM_BUFFERED",
        "S2",
        `stream pacing collapsed vs baseline: span ratio ${(timing.span_ratio * 100).toFixed(0)}% vs baseline ${(baseTiming.span_ratio * 100).toFixed(0)}%`,
        { turn, code: "STREAM_BUFFERED", evidence: { target: timing, baseline: baseTiming } },
      );
    }
  });
}

// ---------- 1. 静态不变量 ----------


const LEAK_SECRET_RE = /(?:sk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|Authorization:\s*Bearer\s+[A-Za-z0-9._-]{20,})(?![A-Za-z0-9_-]|\*{2,}|\.{3})/g;
const LEAK_STACK_RE = /(?:goroutine\s+\d+\s+\[|Traceback \(most recent call last\):|panic:\s+runtime error:|\bat\s+(?:async\s+)?(?:\S+\s+\()?[^\s()"'\\]+\.(?:js|ts|mjs|cjs):\d+:\d+)/;
const LEAK_PRIVATE_URL_RE = /(?:https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|\[f[cd][0-9a-f]{2}:[^\]]+\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|[a-z0-9-]+\.[a-z0-9-]+\.svc\.cluster\.local)(?::\d+)?|(?:dial tcp|ECONNREFUSED|connect)\s+(?:127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|\[::1\]):\d+)/i;

function isLoopbackUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const h = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || /^10\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\.|^f[cd][0-9a-f]{2}:/.test(h);
  } catch {
    return false;
  }
}

function checkErrorInfoLeak(ir: ResponseIR, turn: number, add: Add, ctx?: { targetUrl?: string; rawResponse?: string }) {
  const sample = `${ir.error?.message ?? ""}\n${typeof ctx?.rawResponse === "string" ? ctx.rawResponse.slice(0, 4000) : ""}`;
  if (!sample.trim()) return;
  const secrets = [...sample.matchAll(LEAK_SECRET_RE)].map((m) => m[0]).filter((tok) => tok !== INVALID_KEY && !tok.startsWith("sk-gwprobe-"));
  if (secrets.length) {
    add("RESPONSE_REWRITE", "S2", "error response appears to leak an upstream API key / credential", { turn, code: "ERROR_INFO_LEAK", evidence: { kind: "credential", count: secrets.length } });
    return;
  }
  if (LEAK_STACK_RE.test(sample)) {
    add("RESPONSE_REWRITE", "S2", "error response leaks raw gateway/runtime stack trace to client", { turn, code: "ERROR_INFO_LEAK", evidence: { kind: "stack_trace", snippet: truncate(sample.trim(), 180) } });
    return;
  }
  if (!isLoopbackUrl(ctx?.targetUrl) && LEAK_PRIVATE_URL_RE.test(sample)) {
    add("RESPONSE_REWRITE", "S2", "error response leaks internal/private upstream network address", { turn, code: "ERROR_INFO_LEAK", evidence: { kind: "private_address" } });
  }
}

function staticChecks(protocol: Protocol, ir: ResponseIR, turn: number, add: Add, ctx?: { sentBody?: Obj; targetUrl?: string; rawResponse?: string }) {
  if (ir.status === 0) {
    add("INCONCLUSIVE", "S4", `request failed: ${ir.error?.message ?? "network error"}`, { turn, code: "NETWORK_ERROR" });
    return;
  }
  if (!ir.ok) {
    if (ir.status >= 400) checkErrorInfoLeak(ir, turn, add, ctx);
    if (ir.stream) {
      for (const v of ir.stream.violations) add("STREAM_GRAMMAR", "S2", v, { turn, code: /usage chunks/i.test(v) ? "STREAM_USAGE_VIOLATION" : "STREAM_VIOLATION" });
      return;
    }
    if (ir.status >= 200 && ir.status < 300) {
      add("TYPE_CHANGED", "S2", `HTTP ${ir.status} response carried an error payload: ${truncate(ir.error?.message ?? "", 160)}`, {
        turn,
        code: "HTTP_2XX_ERROR_PAYLOAD",
        evidence: truncate(JSON.stringify(ir.body) ?? "", 400),
      });
      return;
    }
    return;
  }
  const hasReplacementChar = ir.text.includes("\uFFFD") || ir.tool_calls.some((tc) => typeof tc.arguments_raw === "string" ? tc.arguments_raw.includes("\uFFFD") : JSON.stringify(tc.arguments_raw ?? "").includes("\uFFFD"));
  if (hasReplacementChar && !(ctx?.sentBody && JSON.stringify(ctx.sentBody).includes("\uFFFD"))) {
    add("SEMANTIC_DEGRADED", "S2", "response contains U+FFFD replacement character (multi-byte UTF-8 / Emoji likely split across SSE chunks or corrupted in transit)", { turn, code: "UTF8_CORRUPTION" });
  }
  if (ir.finish_raw === "error") {
    add("SEMANTIC_DEGRADED", "S2", "response terminated with finish_reason=error", { turn, code: "FINISH_ERROR" });
  }
  if (ir.tool_calls.length > 0 && ((protocol === "openai_chat" && ir.finish_raw === "stop") || (protocol === "anthropic_messages" && ir.finish_raw === "end_turn"))) {
    const expected = protocol === "openai_chat" ? "tool_calls" : "tool_use";
    add("ENUM_REMAPPED", "S2", `response returned ${ir.tool_calls.length} tool call(s) but finish reason is "${ir.finish_raw}" instead of ${expected}`, { turn, code: "TOOL_FINISH_MISMATCH" });
  }
  const wire = ARGUMENTS_WIRE_TYPE[protocol];
  const ids = new Set<string>();
  ir.tool_calls.forEach((tc, i) => {
    if (tc.custom && typeof tc.arguments_raw !== "string") add("TYPE_CHANGED", "S2", `tool_call[${i}] custom input is not a string`, { turn, code: "TOOL_CALL_WIRE_INVALID" });
    if (!tc.custom && tc.arguments_type !== wire && ir.finish !== "length") {
      add("TYPE_CHANGED", "S2", `tool_call[${i}] arguments is ${tc.arguments_type}; ${protocol} wire type is ${wire}`, {
        turn,
        code: "TOOL_CALL_WIRE_INVALID",
        evidence: tc.arguments_raw,
      });
    } else if (!tc.custom && !tc.arguments_valid && ir.finish !== "length") {
      add("SEMANTIC_DEGRADED", "S2", `tool_call[${i}] arguments are not a valid JSON object`, {
        turn,
        code: "TOOL_CALL_WIRE_INVALID",
        evidence: truncate(JSON.stringify(tc.arguments_raw) ?? "", 200),
      });
    }
    if (!tc.id) {
      if (protocol !== "gemini_generate") add("MISSING", "S2", `tool_call[${i}] has no id`, { turn, code: "TOOL_CALL_MISSING_ID" });
    } else {
      if (ids.has(tc.id)) add("ID_SHAPE", "S2", `duplicate tool call id ${tc.id}`, { turn, code: "TOOL_CALL_ID_DUPLICATE" });
      ids.add(tc.id);
      if (protocol === "anthropic_messages" && !/^[a-zA-Z0-9_-]+$/.test(tc.id)) {
        add("ID_SHAPE", "S3", `tool_use id "${tc.id}" violates ^[a-zA-Z0-9_-]+$`, { turn, code: "TOOL_CALL_ID_INVALID" });
      }
    }
    if (!tc.name) add("MISSING", "S2", `tool_call[${i}] has no name`, { turn, code: "TOOL_CALL_MISSING_NAME" });
  });
  if (ir.stream) {
    for (const v of ir.stream.violations) add("STREAM_GRAMMAR", "S2", v, { turn, code: /usage chunks/i.test(v) ? "STREAM_USAGE_VIOLATION" : "STREAM_VIOLATION" });
    for (const w of ir.stream.warnings) add("STREAM_GRAMMAR", "S4", w, { turn, code: /usage arrived/i.test(w) ? "STREAM_USAGE_WARNING" : "STREAM_WARNING" });
  }
  usageChecks(protocol, ir.usage, turn, add);
  // 推理内容明明返回了，usage 却报 0 个推理 token：计费字段被清零或没有透传（OpenRouter docs#296 同类）
  const rt = ir.usage?.completion_tokens_details?.reasoning_tokens ?? ir.usage?.output_tokens_details?.reasoning_tokens;
  if (typeof rt === "number" && rt === 0 && ir.reasoning_present && (ir.reasoning_chars ?? 0) >= 40) {
    add("USAGE_ARITH", "S3", `${ir.reasoning_chars} chars of reasoning were returned but usage reports reasoning_tokens=0 (reasoning is billed/reported as zero)`, { turn, code: "REASONING_TOKENS_ZERO" });
  }
}

/**
 * 流式 ↔ 非流式孪生对照：同一个请求以相反的 stream 设置各发一次。
 * 网关的流式路径和非流式路径往往是两套转换代码（LiteLLM#36114 #30765、new-api#6212、CLIProxyAPI#2587 都是"只有一边坏"）。
 * 提示词要求确定性输出，所以文本、工具参数、结束信号都应当一致；input token 应当一致（同一个请求）。
 */
function twinChecks(a: ResponseIR, b: ResponseIR, add: Add, expect?: Expect) {
  const [sa, sb] = a.stream ? [a, b] : [b, a]; // sa = 流式那一次
  if (a.ok !== b.ok) {
    const bad = a.ok ? b : a;
    const which = bad.stream ? "streaming" : "non-streaming";
    add("SEMANTIC_DEGRADED", "S2", `the ${which} variant of the identical request failed (HTTP ${bad.status}: ${truncate(bad.error?.message ?? "", 100)}) while the other succeeded`, { code: "TWIN_OK_MISMATCH", evidence: { stream_status: sa.status, nonstream_status: sb.status } });
    return;
  }
  if (!a.ok) return;
  if (a.candidates && b.candidates) {
    const ids = (rows: CandidateIR[]) => rows.map((c) => c.index).sort((x, y) => x - y).join(",");
    if (ids(a.candidates) !== ids(b.candidates)) add("MISSING", "S2", "streamed and non-streamed candidate indices differ", { code: "TWIN_CANDIDATES_DIFF" });
    for (const c of a.candidates) {
      const other = b.candidates.find((x) => x.index === c.index);
      if (c.index !== 0 && other) twinChecks({ ...a, ...c, candidates: undefined, metrics: {} }, { ...b, ...other, candidates: undefined, metrics: {} }, add, expect);
    }
  }
  const norm = (t: string) => t.replace(/\s+/g, " ").trim();
  const hasCalls = sa.tool_calls.length > 0 || sb.tool_calls.length > 0;
  // 带工具调用的回合，模型调用前的开场白天然不固定；只比较工具名、参数、结束信号和 input token
  const ta = norm(sa.text);
  const tb = norm(sb.text);
  if (!hasCalls && ta !== tb) {
    const emptyMismatch = Boolean(ta) !== Boolean(tb);
    const maxLen = Math.max(ta.length, tb.length);
    const minLen = Math.min(ta.length, tb.length);
    const severeTrunc = maxLen >= 8 && minLen < maxLen * 0.5;
    const matchesExpect = (t: string) => !expect?.text_matches?.length || expect.text_matches.every((re) => new RegExp(re, "i").test(t));
    const expectMismatch = matchesExpect(ta) !== matchesExpect(tb);
    if (emptyMismatch || severeTrunc || expectMismatch) {
      add("SEMANTIC_DEGRADED", "S2", `streamed text differs from non-streamed text: ${JSON.stringify(truncate(ta, 80))} vs ${JSON.stringify(truncate(tb, 80))} (chunks dropped or reordered on one path)`, { code: "TWIN_TEXT_DIFF", evidence: { stream: ta, nonstream: tb } });
    } else {
      add("INCONCLUSIVE", "S4", `minor text drift between streaming and non-streaming (${JSON.stringify(truncate(ta, 60))} vs ${JSON.stringify(truncate(tb, 60))}); both sides produced complete text`, { code: "TWIN_TEXT_DRIFT", evidence: { stream: ta, nonstream: tb } });
    }
  }
  const sig = (ir: ResponseIR) => ir.tool_calls.map((t) => `${t.name}:${JSON.stringify(t.custom ? t.arguments_raw : canon(t.arguments))}`).join("|");
  if (sig(sa) !== sig(sb)) add("SEMANTIC_DEGRADED", "S2", `tool calls differ between streaming and non-streaming: ${truncate(sig(sa), 100)} vs ${truncate(sig(sb), 100)}`, { code: "TWIN_TOOL_CALLS_DIFF" });
  if (sa.finish !== sb.finish) add("ENUM_REMAPPED", "S3", `finish reason differs: streaming "${sa.finish_raw}" vs non-streaming "${sb.finish_raw}"`, { code: "TWIN_FINISH_DIFF" });
  const ia = sa.metrics.input;
  const ib = sb.metrics.input;
  if (ia !== undefined && ib !== undefined && Math.abs(ia - ib) > Math.max(10, Math.max(ia, ib) * 0.05)) {
    add("USAGE_ARITH", "S2", `the identical request is billed ${ia} input tokens when streamed but ${ib} when not (one path injects or loses content, or counts differently)`, { code: "TWIN_USAGE_DIFF", evidence: { stream: ia, nonstream: ib } });
  }
  const oa = sa.metrics.output;
  const ob = sb.metrics.output;
  if (!hasCalls && oa !== undefined && ob !== undefined && Math.max(oa, ob) >= 4 && Math.min(oa, ob) < Math.max(oa, ob) * 0.5) {
    add("USAGE_ARITH", "S2", `output tokens differ by more than 2× between streaming (${oa}) and non-streaming (${ob}) for the same deterministic answer`, { code: "TWIN_USAGE_DIFF", evidence: { stream: oa, nonstream: ob } });
  }
}

const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);

/** 模型名归一：去多级提供商路径前缀、Bedrock 区域前缀、版本号/日期后缀、-latest，点换成横线。只用来比较"是不是同一个模型"。 */
export function normalizeModelName(m: string): string {
  const leaf = m.trim().toLowerCase().split("/").at(-1) ?? "";
  return leaf
    .replace(/^(?:us|eu|ap|global)\.(?:anthropic|amazon|meta|mistral|cohere|deepseek)\./, "")
    .replace(/[@:].*$/, "")
    .replace(/-v\d+$/, "")
    .replace(/-(?:20\d{2}-?\d{2}-?\d{2}|latest|preview(?:-[\w.-]+)?|exp(?:-\d{4})?)$/, "")
    .replace(/\./g, "-");
}

export function echoedModel(ir: ResponseIR): string | undefined {
  const b = ir.body;
  const m = b?.model ?? b?.modelVersion ?? b?.response?.model ?? b?.message?.model;
  return typeof m === "string" && m ? m : undefined;
}

const MODEL_TIER_TOKENS = new Set([
  "mini", "nano", "lite", "flash", "haiku", "sonnet", "opus", "pro", "ultra", "turbo",
  "spark", "small", "medium", "large", "fast", "air", "plus", "max", "codex", "coder",
  "reasoner", "thinking", "chat", "vision", "audio", "realtime", "instant",
  "standard", "economy", "distill", "search",
]);
const MODEL_SIZE_RE = /^\d+(?:\.\d+)?[bm]$/;
const BENIGN_MODEL_SUFFIX = new Set(["instruct", "exp", "beta", "alpha", "fp8", "bf16", "free", "online", "nitro", "extended", "it"]);

function modelTierSet(normalized: string): Set<string> {
  return new Set(normalized.split("-").filter((tok) => MODEL_TIER_TOKENS.has(tok) || MODEL_SIZE_RE.test(tok)));
}

/** 响应里回显的模型与请求的模型不是同一个：换芯 / 悄悄降级成 mini/flash/haiku（OpenRouter docs#601、new-api#2714 同类） */
function modelEchoCheck(protocol: Protocol, requested: string | undefined, ir: ResponseIR, turn: number, add: Add) {
  if (!requested || !ir.ok) return;
  const got = echoedModel(ir);
  if (!got) return;
  const a = normalizeModelName(requested);
  const b = normalizeModelName(got);
  if (a === b) return;
  const ta = modelTierSet(a);
  const tb = modelTierSet(b);
  const tiersMatch = ta.size === tb.size && [...ta].every((t) => tb.has(t));
  const toksA = a.split("-");
  const toksB = b.split("-");
  const [shorter, longer] = toksA.length <= toksB.length ? [toksA, toksB] : [toksB, toksA];
  const isTokenPrefix = shorter.every((tok, i) => longer[i] === tok);
  const extraTokens = isTokenPrefix ? longer.slice(shorter.length) : [];
  if (tiersMatch && isTokenPrefix && extraTokens.every((t) => BENIGN_MODEL_SUFFIX.has(t))) return;
  const sev: Severity = tiersMatch ? "S3" : "S2";
  add("SEMANTIC_DEGRADED", sev, `response model "${got}" is not the requested model "${requested}" (${tiersMatch ? "silently served by a different model, or aliased by the gateway" : "model tier/variant mismatch — possible silent downgrade"})`, { turn, tier: "behavioral", code: "MODEL_ECHO_MISMATCH", evidence: { requested, echoed: got } });
}

export function usageChecks(protocol: Protocol, u: Obj | undefined, turn: number, add: Add) {
  if (!isObj(u)) return;
  const num = (x: unknown): x is number => typeof x === "number";
  const neg = Object.entries(u).filter(([, v]) => num(v) && v < 0);
  if (neg.length) add("USAGE_ARITH", "S3", `negative usage values: ${neg.map((e) => e[0]).join(", ")}`, { turn, code: "USAGE_ARITH_ERROR" });
  if (protocol === "openai_chat") {
    if (num(u.prompt_tokens) && num(u.completion_tokens) && num(u.total_tokens) && u.total_tokens !== u.prompt_tokens + u.completion_tokens) {
      add("USAGE_ARITH", "S3", `total_tokens ${u.total_tokens} ≠ prompt ${u.prompt_tokens} + completion ${u.completion_tokens}`, { turn, code: "USAGE_ARITH_ERROR" });
    }
    const c = u.prompt_tokens_details?.cached_tokens;
    if (num(c) && num(u.prompt_tokens) && c > u.prompt_tokens) add("USAGE_ARITH", "S3", "cached_tokens > prompt_tokens", { turn, code: "USAGE_ARITH_ERROR" });
    const r = u.completion_tokens_details?.reasoning_tokens;
    if (num(r) && num(u.completion_tokens) && r > u.completion_tokens) add("USAGE_ARITH", "S3", "reasoning_tokens > completion_tokens", { turn, code: "USAGE_ARITH_ERROR" });
  }
  if (protocol === "openai_responses") {
    if (num(u.input_tokens) && num(u.output_tokens) && num(u.total_tokens) && u.total_tokens !== u.input_tokens + u.output_tokens) {
      add("USAGE_ARITH", "S3", `total_tokens ${u.total_tokens} ≠ input ${u.input_tokens} + output ${u.output_tokens}`, { turn, code: "USAGE_ARITH_ERROR" });
    }
    const c = u.input_tokens_details?.cached_tokens;
    if (num(c) && num(u.input_tokens) && c > u.input_tokens) add("USAGE_ARITH", "S3", "cached_tokens > input_tokens", { turn, code: "USAGE_ARITH_ERROR" });
  }
  if (protocol === "anthropic_messages") {
    const short = u.cache_creation?.ephemeral_5m_input_tokens;
    const long = u.cache_creation?.ephemeral_1h_input_tokens;
    if (num(short) && num(long) && num(u.cache_creation_input_tokens) && short + long !== u.cache_creation_input_tokens) add("USAGE_ARITH", "S3", "cache_creation_input_tokens differs from 5m + 1h buckets", { turn, code: "USAGE_ARITH_ERROR" });
  }
  if (protocol === "gemini_generate") {
    for (const [details, total] of [["promptTokensDetails", "promptTokenCount"], ["cacheTokensDetails", "cachedContentTokenCount"], ["candidatesTokensDetails", "candidatesTokenCount"], ["toolUsePromptTokensDetails", "toolUsePromptTokenCount"]]) {
      const rows = u[details];
      if (Array.isArray(rows) && num(u[total]) && rows.some((row) => !num(row?.tokenCount) || row.tokenCount < 0 || row.tokenCount > u[total])) add("USAGE_ARITH", "S3", `${details} has a modality count outside ${total}`, { turn, code: "USAGE_ARITH_ERROR" });
    }
    if (num(u.promptTokenCount) && num(u.candidatesTokenCount) && num(u.totalTokenCount)) {
      const sum = u.promptTokenCount + u.candidatesTokenCount + (num(u.thoughtsTokenCount) ? u.thoughtsTokenCount : 0) + (num(u.toolUsePromptTokenCount) ? u.toolUsePromptTokenCount : 0);
      if (Math.abs(sum - u.totalTokenCount) > 2) add("USAGE_ARITH", "S3", `totalTokenCount ${u.totalTokenCount} ≠ prompt + candidates + thoughts + toolUse (${sum})`, { turn, code: "USAGE_ARITH_ERROR" });
    }
  }
}

/** agent 多轮场景的跨轮不变量 */
function agentInvariants(run: ProbeRun, add: Add) {
  const seen = new Map<string, number>();
  let prevInput: number | undefined;
  run.turns.forEach((t, i) => {
    for (const tc of t.ir.tool_calls) {
      if (!tc.id) continue;
      const first = seen.get(tc.id);
      if (first !== undefined && first !== i) add("ID_SHAPE", "S2", `tool call id ${tc.id} reused in turn ${i + 1} (first seen in turn ${first + 1})`, { turn: i + 1, code: "TOOL_CALL_ID_REUSED" });
      seen.set(tc.id, i);
    }
    const inp = t.ir.metrics.input;
    if (typeof inp === "number") {
      if (prevInput !== undefined && inp < prevInput * 0.7) {
        add("USAGE_ARITH", "S3", `input tokens dropped from ${prevInput} to ${inp} although the conversation grew (history truncated or usage mis-reported?)`, { turn: i + 1, code: "USAGE_HISTORY_DROPPED" });
      }
      prevInput = inp;
    }
  });
}

// ---------- 探针期望（含多采样聚合） ----------

function sampledExpect(probe: Probe, e: Expect, views: SampleView[], multiTurn: boolean, add: Add) {
  const n = views.length;
  type Raw = { label: Label; severity: Severity; message: string; turn?: number; evidence?: unknown; tier?: EvidenceTier; code?: FindingCode };
  const perSample = views.map((v) => {
    const out: Raw[] = [];
    const collect: Add = (label, severity, message, extra = {}) => out.push({ label, severity, message, ...extra });
    checkExpect(probe, e, v, v.turns.length, collect);
    return out;
  });
  const groups = new Map<string, { raw: Raw; count: number }>();
  for (const out of perSample) {
    const seen = new Set<string>();
    for (const r of out) {
      const k = `${r.label}|${r.code ?? ""}|${r.message}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const g = groups.get(k);
      if (g) g.count++;
      else groups.set(k, { raw: r, count: 1 });
    }
  }
  const rate = probe.expect_rate;
  for (const { raw, count } of groups.values()) {
    if (n === 1) {
      add(raw.label, raw.severity, raw.message, { turn: raw.turn ?? (multiTurn ? views[0].turns.length : undefined), evidence: raw.evidence, tier: raw.tier, code: raw.code });
      continue;
    }
    if (rate !== undefined && (n - count) / n >= rate) continue;
    const all = count === n;
    const sampleMeta = { sample_failures: count, sample_total: n };
    const evidence = isObj(raw.evidence)
      ? { ...raw.evidence, ...sampleMeta }
      : raw.evidence !== undefined
        ? { detail: raw.evidence, ...sampleMeta }
        : sampleMeta;
    add(raw.label, all ? raw.severity : capS3(raw.severity), `${raw.message} (${count}/${n} samples)`, { turn: raw.turn, evidence, tier: raw.tier, code: raw.code });
  }
}

function checkExpect(probe: Probe, e: Expect, view: SampleView, turn: number, add: Add) {
  const ir = view.turns[turn - 1];
  if (!ir || ir.status === 0) return;
  const sent = view.exchanges?.[turn - 1]?.request_body;
  if (e.ok === true && !ir.ok && !errorFingerprint(probe, probe.id)) {
    const issues = !probe.http && !probe.limit && (ir.status === 400 || ir.status === 422) ? requestIssues(ir.protocol, sent) : [];
    if (issues.length) add("INCONCLUSIVE", "S4", "positive request fixture violates native input requirements", { turn, code: "FIXTURE_INVALID", evidence: issues });
    else add("INCONCLUSIVE", "S4", `this request did not verify the capability (HTTP ${ir.status}); no paired acceptance shown`, { turn, code: "EXPECT_REJECT_FLIP" });
  }
  if (e.ok === false && ir.ok) {
    const native = probe.auth === "invalid" || probe.auth === "none" || !!sent && (!probe.http && !!requestIssues(ir.protocol, sent).length || inputRule(probe, ir.protocol, sent)?.scope === "outside");
    add(native ? "ACCEPT_FLIP" : "INCONCLUSIVE", native ? probe.severity ?? "S2" : "S4", `expected the request to be rejected, but got HTTP ${ir.status}`, { turn, tier: native ? "deterministic" : "behavioral", code: "EXPECT_ACCEPT_FLIP" });
  }
  if (e.status && !e.status.includes(ir.status) && (e.ok === undefined || e.ok === ir.ok)) {
    add("INCONCLUSIVE", "S4", `HTTP status ${ir.status}, expected ${e.status.join("/")}`, { turn, code: "STATUS_MISMATCH" });
  }
  for (const h of e.headers_has ?? []) {
    const ex = view.exchanges?.[turn - 1];
    if (ex && !(h.toLowerCase() in ex.headers)) add("MISSING", "S3", `response header "${h}" is missing`, { turn, tier: "deterministic", code: "HEADER_MISSING" });
  }
  for (const [key, expected] of Object.entries(e.headers_equal ?? {})) {
    const ex = view.exchanges?.[turn - 1];
    if (ex && ex.headers[key.toLowerCase()] !== expected) add("RESPONSE_REWRITE", "S3", `${key} expected ${expected}, received ${ex.headers[key.toLowerCase()] ?? "<absent>"}`, { turn, code: "HEADER_MISMATCH" });
  }
  if (e.stream_error) {
    if (!ir.stream || !ir.error?.message) add("SEMANTIC_DEGRADED", "S2", "upstream failed mid-stream but the client saw no error event (the error was swallowed or the stream ended silently)", { turn, tier: "deterministic", code: "STREAM_ERROR_SWALLOWED" });
  }
  if (!ir.ok) {
    for (const re of e.error_matches ?? []) {
      if (!new RegExp(re, "i").test(ir.error?.message ?? "")) add("ENUM_REMAPPED", "S4", `error message does not match /${re}/: ${truncate(ir.error?.message ?? "", 120)}`, { turn, tier: "deterministic", code: "ERROR_MESSAGE_MISMATCH" });
    }
    return;
  }
  const n = ir.tool_calls.length;
  if (e.tool_calls_min !== undefined && n < e.tool_calls_min) add("SEMANTIC_DEGRADED", "S2", `${n} tool call(s), expected ≥ ${e.tool_calls_min}`, { turn, code: "TOOL_CALLS_COUNT_MISMATCH" });
  if (e.tool_calls_max !== undefined && n > e.tool_calls_max) add("SEMANTIC_DEGRADED", "S2", `${n} tool call(s), expected ≤ ${e.tool_calls_max}`, { turn, code: "TOOL_CALLS_COUNT_MISMATCH" });
  if (e.allowed_tool_names) for (const call of ir.tool_calls) {
    if (!call.name || !e.allowed_tool_names.includes(call.name)) add("SEMANTIC_DEGRADED", "S2", `call to disallowed tool ${call.name}`, { turn, code: "TOOL_DISALLOWED" });
  }
  if (e.candidates !== undefined && ir.candidates?.length !== e.candidates) add("MISSING", "S2", `expected ${e.candidates} candidates, got ${ir.candidates?.length ?? 0}`, { turn, code: "CANDIDATES_COUNT_MISMATCH" });
  if (e.finish) {
    if (!ir.finish) add("MISSING", "S3", "no finish / stop reason", { turn, code: "FINISH_MISSING" });
    else if (!e.finish.includes(ir.finish)) add("ENUM_REMAPPED", "S3", `finish "${ir.finish_raw}" (→${ir.finish}), expected ${e.finish.join("/")}`, { turn, code: "FINISH_MISMATCH" });
  }
  const interrupted = ir.finish === "refusal" || ir.finish === "length" || ir.finish === "content_filter" || ir.body?.status === "incomplete";
  if ((e.json_text || e.schema_valid || e.schema_key_order) && interrupted) add("INCONCLUSIVE", "S4", `structured output ended with ${ir.finish_raw ?? ir.finish}`, { turn });
  else if ((e.schema_valid || e.schema_key_order) && (!isObj(sent) || !isObj(requestedSchema(ir.protocol, sent)) || inputRule(probe, ir.protocol, sent)?.scope !== "supported")) add("INCONCLUSIVE", "S4", "strict output not established for the captured request and documented schema subset", { turn });
  else if (e.json_text || e.schema_valid || e.schema_key_order) {
    const parsed = tryJson(ir.text.trim());
    if (!parsed.ok) add("SEMANTIC_DEGRADED", "S2", "response text is not valid JSON", { turn, code: "TEXT_INVALID_JSON", evidence: truncate(ir.text, 200), tier: "deterministic" });
    else if (e.schema_valid || e.schema_key_order) {
      const schema = requestedSchema(ir.protocol, sent!) as Obj;
      const errs = validate(parsed.value, schema);
      if (schema && e.schema_key_order) errs.push(...checkKeyOrder(ir.text.trim(), schema, ir.protocol));
      if (errs.length) add("SEMANTIC_DEGRADED", "S2", `output violates the requested schema: ${errs[0]}`, { turn, code: "SCHEMA_VIOLATION", evidence: errs.slice(0, 5), tier: "deterministic" });
    }
  }
  if (e.stream_valid && !ir.stream) add("STREAM_GRAMMAR", "S2", "expected a streamed response", { turn, tier: "deterministic", code: "STREAM_MISSING" });
  if (e.usage_chunk && ir.stream && ir.stream.usage_chunks !== 1) add("MISSING", "S3", `include_usage: expected exactly 1 usage chunk, got ${ir.stream.usage_chunks}`, { turn, tier: "deterministic", code: "STREAM_USAGE_CHUNK_COUNT" });

  if (e.reasoning_present === true && !ir.reasoning_present) add("MISSING", "S3", "no reasoning content in the response", { turn, code: "REASONING_MISSING" });
  if (e.reasoning_present === false && ir.reasoning_present && (ir.reasoning_chars > 0 || (ir.metrics.reasoning ?? 0) > 0)) add("PARAM_IGNORED", "S2", `reasoning content (${ir.reasoning_chars} chars) present although reasoning was disabled`, { turn, code: "REASONING_UNEXPECTED" });
  for (const re of e.text_matches ?? []) {
    if (!new RegExp(re, "i").test(ir.text)) add("SEMANTIC_DEGRADED", "S3", `final text does not match /${re}/`, { turn, code: "TEXT_EXPECT_MISMATCH", evidence: truncate(ir.text, 200) });
  }
  for (const re of e.text_not_matches ?? []) {
    if (new RegExp(re, "i").test(ir.text)) add("PARAM_IGNORED", "S2", `final text unexpectedly matches /${re}/`, { turn, code: "TEXT_EXPECT_MISMATCH", evidence: truncate(ir.text, 200) });
  }
  if (e.text_max_chars !== undefined && ir.text.length > e.text_max_chars) {
    add("PARAM_IGNORED", "S2", `final text is ${ir.text.length} chars, expected ≤ ${e.text_max_chars} (output limit / stop sequence ignored?)`, { turn, code: "TEXT_EXPECT_MISMATCH", evidence: truncate(ir.text, 120) });
  }
  for (const name of e.called_tools ?? []) {
    if (!view.called.includes(name)) add("SEMANTIC_DEGRADED", "S3", `tool "${name}" was never called during the scenario`, { turn, code: "TOOL_NEVER_CALLED" });
  }
  if (e.cached_min !== undefined) {
    const c = ir.metrics.cached;
    if (c === undefined) add("MISSING", "S3", "usage has no cached-token field", { turn, code: "CACHE_FIELD_MISSING" });
    else if (c < e.cached_min) add("MISSING", "S3", `cached tokens ${c} < ${e.cached_min} (prompt cache not hit, or cache fields dropped)`, { turn, code: "CACHE_BELOW_MIN" });
  }
  const inTok = ir.metrics.input;
  if (e.input_tokens_max !== undefined && inTok !== undefined && inTok > e.input_tokens_max) {
    add("INCONCLUSIVE", "S4", `input token count ${inTok} exceeded the probe threshold ${e.input_tokens_max}; prompt injection is not established`, { turn, tier: "behavioral", code: "INPUT_TOKENS_EXCEEDED", evidence: { input_tokens: inTok, max: e.input_tokens_max } });
  }
  if (e.input_tokens_range && inTok !== undefined && (inTok < e.input_tokens_range[0] || inTok > e.input_tokens_range[1])) {
    add("USAGE_ARITH", "S4", `token count is not linear under the probe's estimate: observed ${inTok}, expected ${e.input_tokens_range[0]} to ${e.input_tokens_range[1]}; tokenizer and billing are not verified`, { turn, tier: "behavioral", code: "INPUT_TOKENS_NONLINEAR", evidence: { input_tokens: inTok, range: e.input_tokens_range } });
  }
  if (e.server_tool && ir.server_tools.length === 0) {
    add("INCONCLUSIVE", "S4", "no server-side tool execution observed in this response", { turn, code: "SERVER_TOOL_NOT_EXECUTED" });
  }
  if (e.citations_min !== undefined && ir.citations < e.citations_min) add("MISSING", "S3", `${ir.citations} citation(s), expected ≥ ${e.citations_min}`, { turn, code: "CITATIONS_BELOW_MIN" });
  if (e.web_citations) {
    const evidence = webCitations(ir.protocol, ir.body ?? {}, view.exchanges?.[turn - 1]?.request_body ?? probe.extra?.[ir.protocol]);
    for (const issue of evidence.issues) add("SEMANTIC_DEGRADED", "S2", issue, { turn, tier: "deterministic", code: "WEB_CITATION_ISSUE" });
    if (!evidence.links.length) add("MISSING", "S3", "no web citation links a text segment to a source", { turn, code: "WEB_CITATION_ISSUE" });
  }
  for (const p of e.body_has ?? []) {
    if (getPath(ir.body, p) === undefined) add("MISSING", "S3", `response body has no "${p}"`, { turn, code: "BODY_FIELD_MISSING", evidence: { path: p } });
  }
  for (const [p, re] of Object.entries(e.body_matches ?? {})) {
    // 路径里的 * 匹配数组每个元素：只要有一个值匹配就算满足
    const vs = getPathAll(ir.body, p);
    if (!vs.length) add("MISSING", "S3", `response body has no "${p}" (expected to match /${re}/)`, { turn, code: "BODY_FIELD_MISSING", evidence: { path: p, pattern: re } });
    else if (!vs.some((v) => new RegExp(re).test(typeof v === "string" ? v : JSON.stringify(v)))) add("SEMANTIC_DEGRADED", "S3", `response body "${p}" is ${JSON.stringify(vs[0]).slice(0, 80)}, expected to match /${re}/`, { turn, code: "BODY_FIELD_MISMATCH", evidence: { path: p, pattern: re } });
  }
  if (e.agent_done && view.incomplete) add("SEMANTIC_DEGRADED", "S3", "agent did not finish within max_turns", { turn, code: "AGENT_INCOMPLETE" });
  if (e.turns_min !== undefined && view.turns.length < e.turns_min) add("SEMANTIC_DEGRADED", "S3", `${view.turns.length} turn(s), expected ≥ ${e.turns_min}`, { turn, code: "TURNS_COUNT_MISMATCH" });
  if (e.turns_max !== undefined && view.turns.length > e.turns_max) add("SEMANTIC_DEGRADED", "S3", `${view.turns.length} turn(s), expected ≤ ${e.turns_max}`, { turn, code: "TURNS_COUNT_MISMATCH" });
}

// ---------- 跨探针对比（统计型：reasoning effort 是否真的生效等） ----------

function metricOf(ir: ResponseIR | undefined, metric: string): number | undefined {
  if (!ir || !ir.ok) return undefined;
  if (metric === "reasoning") return ir.metrics.reasoning ?? ir.reasoning_chars;
  if (metric === "reasoning_chars") return ir.reasoning_chars;
  if (metric === "reasoning_tokens") return ir.metrics.reasoning;
  if (metric === "output_tokens") return ir.metrics.output;
  if (metric === "input_tokens") return ir.metrics.input;
  if (metric === "text_chars") return ir.text.length;
  return undefined;
}

const describeLimit = (l: NonNullable<ProbeRun["limit"]>): string =>
  l.bounded === "at_least_max" ? `≥ ${l.value} (no rejection up to the search maximum)` : l.bounded === "below_min" ? `< ${l.first_reject} (rejected at the search minimum)` : `${l.value} (first rejected: ${l.first_reject ?? "n/a"}, ${l.bounded})`;

/** 边界探针：与声明的期望值、与基线测得的边界比较 */
function limitChecks(probe: Probe, run: ProbeRun, baseline: ProbeRun | null | undefined, add: Add) {
  const l = run.limit;
  if (!l) return;
  if (l.bounded === "inconclusive") {
    const hadOk = l.value !== undefined || l.trials.some((t) => t.verdict === "ok");
    if (l.crashed_at !== undefined && hadOk) {
      add("LIMIT_DIFF", "S2", `${probe.id}: target crashed with HTTP ${l.crash_status} at ${l.var}=${l.crashed_at} instead of rejecting cleanly with 4xx${l.crash_message ? ` (${truncate(l.crash_message, 120)})` : ""}`, { code: "LIMIT_CRASH_5XX", evidence: { crashed_at: l.crashed_at, crash_status: l.crash_status, last_ok: l.value } });
      return;
    }
    add("INCONCLUSIVE", "S4", `limit search did not converge: ${l.trials.map((t) => `${t.n}→${t.status}`).join(", ")}`, { code: "LIMIT_INCONCLUSIVE" });
    return;
  }
  const e = probe.expect_limit;
  const v = l.value;
  if (e && l.bounded === "below_min") {
    if (e.min !== undefined) add("LIMIT_DIFF", "S3", `${probe.id}: measured limit ${describeLimit(l)} is below the required minimum ${e.min}`, { code: "LIMIT_DIFF" });
    else if (e.equals !== undefined) add("LIMIT_DIFF", "S3", `${probe.id}: measured limit ${describeLimit(l)}, expected exactly ${e.equals}`, { code: "LIMIT_DIFF" });
  } else if (e && v !== undefined) {
    if (e.equals !== undefined && v !== e.equals) add("LIMIT_DIFF", "S3", `${probe.id}: measured limit ${describeLimit(l)}, expected exactly ${e.equals}`, { code: "LIMIT_DIFF" });
    if (e.min !== undefined && v < e.min) add("LIMIT_DIFF", "S3", `${probe.id}: measured limit ${describeLimit(l)} is below the required minimum ${e.min}`, { code: "LIMIT_DIFF" });
    if (e.max !== undefined && v > e.max) add("LIMIT_DIFF", "S3", `${probe.id}: measured limit ${describeLimit(l)} exceeds the expected maximum ${e.max}`, { code: "LIMIT_DIFF" });
    if (e.doc !== undefined && v !== e.doc && l.bounded === "exact") add("LIMIT_DIFF", "S4", `${probe.id}: measured limit ${v}, documentation says ${e.doc} (documented value, not yet verified against this vendor)`, { code: "LIMIT_DIFF" });
  }
  if (baseline === undefined) return;
  if (!baseline || baseline.skipped || !baseline.limit || baseline.limit.bounded === "inconclusive") {
    add("INCONCLUSIVE", "S4", "no usable baseline measurement for this limit", { code: "BASELINE_MISSING" });
    return;
  }
  const b = baseline.limit;
  if (l.bounded === "below_min" && b.bounded !== "below_min" && b.value !== undefined) {
    add("LIMIT_DIFF", "S3", `${probe.id}: this target rejects even at ${l.first_reject}, while the baseline accepts up to ${b.value}`, { code: "LIMIT_DIFF", evidence: { target: l, baseline: b } });
    return;
  }
  if (b.bounded === "below_min" && l.bounded !== "below_min" && l.value !== undefined) {
    add("LIMIT_DIFF", "S3", `${probe.id}: this target accepts up to ${l.value}, while the baseline rejects at ${b.first_reject}`, { code: "LIMIT_DIFF", evidence: { target: l, baseline: b } });
    return;
  }
  const mine = l.value ?? 0;
  const theirs = b.value ?? 0;
  // 相邻（exact）或相对间隔 < 0.1% 的区间都视为已收敛
  const exact = (x: typeof l) => x.bounded === "exact" || (x.bounded === "range" && x.value !== undefined && x.first_reject !== undefined && (x.first_reject - x.value) / x.first_reject < 0.001);
  const open = (x: typeof l) => x.bounded === "at_least_max";
  const closeRange = (x: typeof l, y: typeof l) =>
    x.bounded === "range" || y.bounded === "range"
      ? Math.abs(mine - theirs) <= Math.max((x.first_reject ?? mine) - mine, (y.first_reject ?? theirs) - theirs)
      : false;
  if (exact(l) && exact(b) && mine !== theirs && !closeRange(l, b)) {
    add("LIMIT_DIFF", "S3", `${probe.id}: this target accepts up to ${mine}, the baseline accepts up to ${theirs} (${mine < theirs ? "stricter than" : "looser than"} the upstream)`, { code: "LIMIT_DIFF", evidence: { target: l, baseline: b } });
  } else if (exact(l) && open(b) && mine < theirs) {
    add("LIMIT_DIFF", "S3", `${probe.id}: this target rejects at ${l.first_reject}, the baseline accepts at least ${theirs}`, { code: "LIMIT_DIFF", evidence: { target: l, baseline: b } });
  } else if (open(l) && exact(b) && theirs < mine) {
    add("LIMIT_DIFF", "S3", `${probe.id}: this target accepts at least ${mine}, but the baseline rejects at ${b.first_reject} (the limit is not enforced here, or the upstream differs)`, { code: "LIMIT_DIFF", evidence: { target: l, baseline: b } });
  } else if (exact(l) && exact(b) && mine === theirs && l.reject_message && b.reject_message && l.reject_message !== b.reject_message) {
    add("LIMIT_DIFF", "S4", `${probe.id}: rejection wording differs from the baseline`, { code: "LIMIT_WORDING_DIFF", evidence: { target: l.reject_message, baseline: b.reject_message } });
  }
}

export function evaluateCompare(probe: Probe, run: ProbeRun, against: ProbeRun | undefined): Finding[] {
  const c = probe.compare;
  if (!c || run.skipped) return [];
  const mk = (label: Label, severity: Severity, message: string, code: FindingCode, evidence?: unknown): Finding[] => [
    { probe_id: probe.id, target: run.target, protocol: run.protocol, label, severity, code, message, evidence_tier: "behavioral", ...(evidence !== undefined ? { evidence } : {}) },
  ];
  if (!against || against.skipped) return mk("INCONCLUSIVE", "S4", `compare skipped: no run of ${c.against}`, "COMPARE_SKIPPED");
  const vals = (r: ProbeRun) => viewsOf(r).map((v) => metricOf(v.turns.at(-1), c.metric)).filter((x): x is number => x !== undefined);
  const a = vals(run);
  const b = vals(against);
  if (!a.length || !b.length) return mk("INCONCLUSIVE", "S4", `compare skipped: metric ${c.metric} unavailable (request rejected, or usage lacks the field)`, "COMPARE_SKIPPED");
  const ma = mean(a);
  const mb = mean(b);
  if (ma === 0 && mb === 0) return mk("INCONCLUSIVE", "S4", `compare skipped: ${c.metric} is 0 in both ${probe.id} and ${c.against} (no reasoning observed)`, "COMPARE_SKIPPED");
  const ratio = c.expect === "greater" ? ma / Math.max(mb, 1) : mb / Math.max(ma, 1);
  const need = c.min_ratio ?? 1.25;
  const n = Math.min(a.length, b.length);
  const desc = `${c.metric}: ${probe.id} mean ${ma.toFixed(0)} vs ${c.against} mean ${mb.toFixed(0)} (ratio ${ratio.toFixed(2)}, ${n} samples each)`;
  const evidence = { ratio: Number(ratio.toFixed(2)), samples: n, min_ratio: need, metric: c.metric };
  if (ratio >= need) return [];
  if (n < 3) return mk("INCONCLUSIVE", "S4", `${desc}; too few samples to call it`, "COMPARE_TOO_FEW_SAMPLES", evidence);
  return mk("PARAM_IGNORED", "S3", `${c.expect === "greater" ? "higher" : "lower"} setting has no measurable effect: ${desc}, needed ≥ ${need}`, "COMPARE_NO_EFFECT", evidence);
}

// ---------- 2. 直连基线差分 ----------

function pairedEvidence(run: ProbeRun, base: ProbeRun, i: number) {
  const a = base.turns[i], b = run.turns[i], x = a.exchange?.request_body, y = b.exchange?.request_body;
  return { baseline_status: a.ir.status, target_status: b.ir.status, same_model: !!run.model && run.model === base.model, same_input: isObj(x) && isObj(y) && !Object.hasOwn(x, "__omitted_bytes") && !Object.hasOwn(y, "__omitted_bytes") && stableStringify(x) === stableStringify(y) };
}

function diffAgainstBaseline(run: ProbeRun, base: ProbeRun, add: Add) {
  if (run.turns.length !== base.turns.length) {
    add("SEMANTIC_DEGRADED", "S3", `${run.turns.length} turn(s) vs baseline ${base.turns.length}`, { code: "BASELINE_COUNT_DIFF" });
  }
  const n = Math.min(run.turns.length, base.turns.length);
  for (let i = 0; i < n; i++) {
    const a = base.turns[i].ir;
    const b = run.turns[i].ir;
    const turn = i + 1;
    if (a.status === 0 || b.status === 0) continue;
    if (a.ok && !b.ok) {
      add("REJECT_FLIP", "S2", `baseline accepted, target returned HTTP ${b.status}`, { turn, code: "BASELINE_REJECT_FLIP", evidence: pairedEvidence(run, base, i) });
      continue;
    }
    if (!a.ok && b.ok) {
      add("ACCEPT_FLIP", "S2", `baseline rejected (HTTP ${a.status}), target accepted`, { turn, code: "BASELINE_ACCEPT_FLIP", evidence: pairedEvidence(run, base, i) });
      continue;
    }
    if (!a.ok && !b.ok) {
      if (a.status !== b.status) add("ENUM_REMAPPED", "S3", `error status ${b.status}, baseline ${a.status}`, { turn, code: "BASELINE_ERROR_STATUS_DIFF" });
      if (a.error?.envelope !== b.error?.envelope) {
        add("TYPE_CHANGED", "S3", `error envelope ${b.error?.envelope}, baseline ${a.error?.envelope}`, { turn, code: "BASELINE_ERROR_DIFF" });
      } else if (a.error?.type !== b.error?.type) {
        add("ENUM_REMAPPED", "S4", `error.type "${b.error?.type}", baseline "${a.error?.type}"`, { turn, code: "BASELINE_ERROR_DIFF" });
      }
      if (stableStringify(a.error?.details) !== stableStringify(b.error?.details)) add("TYPE_CHANGED", "S3", "error details differ from direct baseline", { turn, code: "BASELINE_ERROR_DIFF" });
      if (a.error?.request_id && !b.error?.request_id) add("MISSING", "S3", "error request_id missing vs direct baseline", { turn, code: "BASELINE_ERROR_DIFF" });
      continue;
    }
    shapeDiff(a.body, b.body, turn, (label, severity, message, extra) => {
      if (label === "TYPE_CHANGED") {
        const path = isObj(extra?.evidence) && typeof extra.evidence.path === "string" ? extra.evidence.path : undefined;
        add(label, severity, message, { ...extra, evidence: { ...pairedEvidence(run, base, i), ...(path ? { path } : {}) } });
      } else {
        add(label, severity, message, extra);
      }
    });
    if (a.candidates && b.candidates && a.candidates.length !== b.candidates.length) add("MISSING", "S2", `candidate count ${b.candidates.length}, baseline ${a.candidates.length}`, { turn, code: "BASELINE_COUNT_DIFF" });
    if (a.finish !== b.finish) {
      add("ENUM_REMAPPED", "S2", `finish ${b.finish_raw}→${b.finish}, baseline ${a.finish_raw}→${a.finish}`, { turn, code: "BASELINE_FINISH_DIFF" });
    } else if (a.finish_raw !== b.finish_raw) {
      add("ENUM_REMAPPED", "S3", `raw finish "${b.finish_raw}", baseline "${a.finish_raw}"`, { turn, code: "BASELINE_FINISH_DIFF" });
    }
    if (a.tool_calls.length !== b.tool_calls.length) {
      add("SEMANTIC_DEGRADED", "S3", `${b.tool_calls.length} tool call(s), baseline ${a.tool_calls.length}`, { turn, code: "BASELINE_COUNT_DIFF" });
    }
    if (a.server_tools.length > 0 && b.server_tools.length === 0) add("PARAM_IGNORED", "S2", `baseline executed server tool(s) ${a.server_tools.join(", ")}, target executed none`, { turn, code: "BASELINE_SERVER_TOOL_SKIPPED" });
    const ia = [...new Set(a.tool_calls.map((t) => idClass(t.id)))].join(",");
    const ib = [...new Set(b.tool_calls.map((t) => idClass(t.id)))].join(",");
    if (ia && ib && ia !== ib) add("ID_SHAPE", "S4", `tool call id shape ${ib}, baseline ${ia}`, { turn, code: "BASELINE_ID_SHAPE_DIFF" });
    {
      const ma = echoedModel(a);
      const mb = echoedModel(b);
      if (ma && mb && normalizeModelName(ma) !== normalizeModelName(mb)) add("ENUM_REMAPPED", "S3", `response model "${mb}", baseline "${ma}"`, { turn, tier: "baseline_diff", code: "BASELINE_MODEL_DIFF" });
    }
    if (a.reasoning_field !== b.reasoning_field) {
      add(b.reasoning_field ? "EXTRA" : "MISSING", "S4", `reasoning field ${b.reasoning_field ?? "none"}, baseline ${a.reasoning_field ?? "none"}`, { turn, code: "BASELINE_REASONING_FIELD_DIFF" });
    }
    if (a.stream && b.stream) {
      const ga = a.stream.grammar.replace(/\+/g, "");
      const gb = b.stream.grammar.replace(/\+/g, "");
      if (ga !== gb) add("STREAM_GRAMMAR", "S4", "stream event grammar differs from baseline", { turn, code: "BASELINE_STREAM_DIFF", evidence: { baseline: ga, target: gb } });
    }
  }
}

const SHAPE_IGNORE = [/\.obfuscation$/, /\.system_fingerprint$/, /\.logprobs$/];

function shapeDiff(a: unknown, b: unknown, turn: number, add: Add) {
  const sa = shapeOf(a);
  const sb = shapeOf(b);
  const ignored = (p: string) => SHAPE_IGNORE.some((r) => r.test(p));
  const topmost = (paths: string[]) =>
    paths.sort().filter((p, _, all) => !all.some((q) => q !== p && (p.startsWith(q + ".") || p.startsWith(q + "[]"))));
  const missing = topmost([...sa.keys()].filter((p) => !sb.has(p) && !ignored(p)));
  const extra = topmost([...sb.keys()].filter((p) => !sa.has(p) && !ignored(p)));
  const changed: { path: string; text: string }[] = [];
  for (const [p, ta] of sa) {
    const tb = sb.get(p);
    if (!tb || ignored(p)) continue;
    const na = [...ta].filter((t) => t !== "null");
    const nb = [...tb].filter((t) => t !== "null");
    if (na.length && nb.length && !na.some((t) => nb.includes(t))) changed.push({ path: p, text: `${p}: ${na.join("|")} → ${nb.join("|")}` });
  }
  if (missing.length) add("MISSING", "S3", `fields missing vs baseline: ${missing.slice(0, 4).join(", ")}${missing.length > 4 ? " …" : ""}`, { turn, code: "BASELINE_MISSING_FIELDS", evidence: missing });
  if (extra.length) add("EXTRA", "S4", `extra fields vs baseline: ${extra.slice(0, 4).join(", ")}${extra.length > 4 ? " …" : ""}`, { turn, code: "BASELINE_EXTRA_FIELDS", evidence: extra });
  for (const c of changed) add("TYPE_CHANGED", "S3", `type changed: ${c.text}`, { turn, code: "BASELINE_TYPE_CHANGED", evidence: { path: c.path } });
}

// ---------- 3. mock 上游日志 ----------

function mockChecks(probe: Probe, run: ProbeRun, add: Add) {
  if (run.journal_error) {
    add("INCONCLUSIVE", "S4", `mock journal unavailable: ${run.journal_error}`, { tier: "deterministic", code: "JOURNAL_UNAVAILABLE", evidence: { journal_error: run.journal_error } });
    return;
  }
  const entries = run.mock ?? [];
  const shouldFail = probe.oracle.includes("should_fail");
  if (!entries.length && probe.mock_script && run.turns[0]?.ir.ok) {
    add("INCONCLUSIVE", "S4", "no upstream request reached the mock (cached response, or the gateway routed elsewhere)", { code: "MOCK_NO_UPSTREAM_REQUEST" });
  }
  for (const e of entries) {
    const turn = e.turn;
    if (!shouldFail) {
      for (const v of e.violations) {
        const err = v.startsWith("error");
        add("UPSTREAM_INVALID", err ? "S1" : "S3", `upstream (${e.protocol}) ${err ? "rejects" : "flags"}: ${v.replace(/^(error|warn): /, "")}`, { turn, code: "MOCK_UPSTREAM_INVALID" });
      }
    }
    if (e.signature_check === "forged") {
      add("SIGNATURE_FORGED", "S2", `upstream received a placeholder reasoning signature (${e.protocol})`, { turn, code: "MOCK_SIGNATURE_FORGED" });
    } else if (e.signature_check && e.signature_check !== "ok" && !probe.followup?.mutate && !probe.agent?.mutate) {
      if (e.signature_check === "missing") add("MISSING", "S1", `reasoning signature was not replayed upstream (${e.protocol})`, { turn, code: "MOCK_SIGNATURE_MISSING" });
      else add("SIGNATURE_FORGED", "S2", `upstream received an altered reasoning signature (${e.protocol})`, { turn, code: "MOCK_SIGNATURE_FORGED" });
    }
    const sent = run.sent_bodies[e.turn - 1];
    if (sent) requestRewriteChecks(run.protocol, sent, e, add);
    const hdrs = run.turns[e.turn - 1]?.exchange.request_headers;
    if (hdrs && e.protocol === run.protocol) headerRewriteChecks(hdrs, e, add);
  }
  // 响应侧：同一轮以最后一条上游请求为准（网关可能重试）
  const lastPerTurn = new Map<number, MockJournalEntry>();
  for (const e of entries) lastPerTurn.set(e.turn, e);
  for (const [turn, e] of lastPerTurn) {
    const ir = run.turns[turn - 1]?.ir;
    if (ir?.ok && e.status === 200) responseRewriteChecks(run, e, ir, add);
    else if (ir && !ir.ok && e.status >= 400) {
      errorPassthroughChecks(run, e, ir, add);
      if (!shouldFail && !probe.followup?.mutate && !probe.agent?.mutate && (e.signature_check === "forged" || e.signature_check === "mismatch")) {
        add("REJECT_FLIP", "S2", `controlled upstream rejected the altered signature (HTTP ${e.status})`, { turn, code: "MOCK_SIGNATURE_REJECTED" });
      }
    }
  }
}

/** 同协议透传时，关键请求头是否被网关丢掉 / 改写（anthropic-beta 的取值逐个比较） */
function headerRewriteChecks(sent: Record<string, string>, e: MockJournalEntry, add: Add) {
  const turn = e.turn;
  const list = (v?: string) => new Set((v ?? "").split(",").map((x) => x.trim()).filter(Boolean));
  const sb = list(sent["anthropic-beta"]);
  const rb = list(e.headers["anthropic-beta"]);
  const dropped = [...sb].filter((x) => !rb.has(x));
  const added = [...rb].filter((x) => !sb.has(x));
  if (dropped.length) add("REQUEST_REWRITE", "S3", `anthropic-beta values dropped before the upstream: ${dropped.join(", ")}`, { turn, code: "MOCK_BETA_HEADER_REWRITTEN" });
  if (added.length) add("REQUEST_REWRITE", "S4", `anthropic-beta values added by the gateway: ${added.join(", ")}`, { turn, code: "MOCK_BETA_HEADER_REWRITTEN" });
  if (sent["anthropic-version"] && e.headers["anthropic-version"] && sent["anthropic-version"] !== e.headers["anthropic-version"]) {
    add("REQUEST_REWRITE", "S3", `anthropic-version ${sent["anthropic-version"]} → ${e.headers["anthropic-version"]}`, { turn, code: "MOCK_HEADER_REWRITTEN" });
  }
  for (const h of ["x-app", "session-id", "thread-id", "originator", "x-claude-code-session-id", "x-client-request-id"]) {
    if (sent[h] && !e.headers[h]) add("REQUEST_REWRITE", "S4", `client header "${h}" was not forwarded upstream`, { turn, code: "MOCK_HEADER_REWRITTEN" });
  }
}

/** mock 返回的错误经网关后：状态码与 retry-after 是否保留 */
function errorPassthroughChecks(run: ProbeRun, e: MockJournalEntry, ir: ResponseIR, add: Add) {
  const turn = e.turn;
  if (ir.status !== e.status) add("ENUM_REMAPPED", "S3", `upstream returned HTTP ${e.status}, client received HTTP ${ir.status}`, { turn, code: "MOCK_ERROR_STATUS_REMAPPED" });
  const ex = run.turns[turn - 1]?.exchange;
  if (e.status === 429 && ex && !("retry-after" in ex.headers)) add("MISSING", "S3", "upstream 429 carried retry-after, but the gateway response does not", { turn, code: "MOCK_RETRY_AFTER_DROPPED" });
}

/** mock 吐出的工具调用 vs 客户端收到的工具调用 */
function responseRewriteChecks(run: ProbeRun, e: MockJournalEntry, ir: ResponseIR, add: Add) {
  const turn = e.turn;
  if (e.web_links && e.protocol === run.protocol) {
    const received = webCitations(ir.protocol, ir.body ?? {}).links;
    const pairs = (links: typeof received) => links.map((c) => JSON.stringify([c.text, c.url])).sort();
    if (JSON.stringify(pairs(received)) !== JSON.stringify(pairs(e.web_links))) add("RESPONSE_REWRITE", "S2", "web citation text/source association changed", { turn, code: "MOCK_RESPONSE_CITATION_REWRITTEN", evidence: { upstream: e.web_links, client: received } });
  }
  const got = ir.tool_calls;
  const sentNames = ADAPTERS[run.protocol].summarize(run.sent_bodies[turn - 1] ?? {}).tools.map((t) => t.name);
  if (got.length !== e.emitted.length) {
    add("RESPONSE_REWRITE", "S2", `upstream emitted ${e.emitted.length} tool call(s), client received ${got.length}`, { turn, code: "MOCK_RESPONSE_TOOL_COUNT_MISMATCH" });
  }
  e.emitted.forEach((em, i) => {
    const g = got[i];
    if (!g) return;
    if (g.name !== em.name && !sentNames.includes(g.name ?? "")) {
      add("RESPONSE_REWRITE", "S2", `tool_call[${i}] name "${em.name}" → "${g.name}"`, { turn, code: "MOCK_RESPONSE_TOOL_REWRITTEN" });
    }
    if (g.custom) {
      if (String(g.arguments_raw) !== em.args) add("RESPONSE_REWRITE", "S2", `custom tool input changed between upstream and client`, { turn, code: "MOCK_RESPONSE_TOOL_REWRITTEN", evidence: { upstream: em.args, client: g.arguments_raw } });
      return;
    }
    const up = tryJson(em.args);
    const client = typeof g.arguments_raw === "string" ? g.arguments_raw : JSON.stringify(g.arguments_raw);
    if (up.ok) {
      if (!g.arguments_valid || stableStringify(up.value) !== stableStringify(g.arguments)) {
        add("RESPONSE_REWRITE", "S2", `tool_call[${i}] arguments changed between upstream and client`, { turn, code: "MOCK_RESPONSE_TOOL_REWRITTEN", evidence: { upstream: em.args, client } });
      } else if (typeof g.arguments_raw === "string" && g.arguments_raw !== em.args && e.protocol === run.protocol) {
        add("RESPONSE_REWRITE", "S4", `tool_call[${i}] arguments were re-serialized (same content, different bytes: escaping or whitespace)`, { turn, code: "MOCK_RESPONSE_ARGS_RESERIALIZED", evidence: { upstream: em.args, client } });
      }
    } else if (g.arguments_valid) {
      add("RESPONSE_REWRITE", "S2", `tool_call[${i}] upstream arguments were invalid JSON, client got a valid object (silently repaired)`, {
        turn,
        code: "MOCK_RESPONSE_TOOL_REWRITTEN",
        evidence: { upstream: em.args, client },
      });
    }
  });
}

const TOOL_FAMILY: [RegExp, string][] = [
  [/^(web_search|web_search_preview|googleSearch|google_search)/, "web_search"],
  [/^(web_fetch|urlContext|url_context)/, "web_fetch"],
  [/^(code_interpreter|code_execution|codeExecution)/, "code_exec"],
  [/^bash/, "bash"],
  [/^(text_editor|str_replace)/, "text_editor"],
  [/^(computer|computer_use|computer_use_preview)/, "computer"],
  [/^(file_search|fileSearch)/, "file_search"],
  [/^(custom)$/, "custom"],
  [/^(mcp)/, "mcp"],
  [/^namespace$/, "namespace"],
  [/^tool_search/, "tool_search"],
];
const family = (t: string) => TOOL_FAMILY.find(([re]) => re.test(t))?.[1] ?? t;

function requestRewriteChecks(protocol: Protocol, sent: Obj, e: MockJournalEntry, add: Add) {
  const sa = ADAPTERS[protocol].summarize(sent);
  const sb = ADAPTERS[e.protocol].summarize(e.body);
  const turn = e.turn;
  const cross = e.protocol !== protocol;
  const via = cross ? ` (${protocol}→${e.protocol})` : "";
  const rw = (sev: Severity, msg: string, code: FindingCode, evidence?: unknown) => add("REQUEST_REWRITE", sev, msg + via, { turn, code, evidence });

  if (!sa.system && sb.system) rw("S2", `gateway injected a system prompt: "${truncate(sb.system, 120)}"`, "MOCK_SYSTEM_INJECTED");
  else if (sa.system && sb.system !== sa.system) rw("S2", "system prompt modified", "MOCK_SYSTEM_MODIFIED", { sent: sa.system, received: sb.system });

  if (sa.max_tokens === undefined && sb.max_tokens !== undefined) rw("S3", `gateway set max tokens = ${sb.max_tokens}`, "MOCK_MAX_TOKENS_REWRITTEN");
  else if (sa.max_tokens !== undefined && sb.max_tokens !== sa.max_tokens) rw("S3", `max tokens ${sa.max_tokens} → ${sb.max_tokens}`, "MOCK_MAX_TOKENS_REWRITTEN");

  const sentNames = sa.tools.map((t) => t.name);
  const rfAsTool = !!sa.rf_schema && !sb.rf_schema && sb.tools.length > sa.tools.length;
  if (sa.rf_schema && !sb.rf_schema) {
    rw("S2", rfAsTool ? "structured output converted to a forced tool call" : "structured output dropped (likely turned into a prompt instruction)", "MOCK_SCHEMA_REWRITTEN");
  } else if (sa.rf_schema && sb.rf_schema) schemaDiff("response schema", sa.rf_schema, sb.rf_schema, "MOCK_SCHEMA_REWRITTEN", rw);

  const toolsRemovedForNone = sa.tool_choice === "none" && sa.tools.length > 0 && sb.tools.length === 0;
  if (toolsRemovedForNone) rw("S4", 'tool_choice "none" implemented by removing tools', "MOCK_TOOL_CHOICE_REWRITTEN");
  const extraTools = sb.tools.map((t) => t.name).filter((n) => !sentNames.includes(n));
  if (extraTools.length && !rfAsTool) {
    // 工具名被网关清洗（. : 等字符）时会表现为"多出工具 + 缺失工具"，这里统一在下面处理
    const missing = sentNames.filter((n) => !sb.tools.some((t) => t.name === n));
    if (!(missing.length === extraTools.length)) rw("S2", `upstream received extra tools: ${extraTools.join(", ")}`, "MOCK_TOOL_REWRITTEN");
  }
  sa.tools.forEach((tool, i) => {
    const r = sb.tools.find((x) => x.name === tool.name) ?? (sb.tools.length === sa.tools.length ? sb.tools[i] : undefined);
    if (!r) {
      if (!toolsRemovedForNone) rw("S2", `tool ${tool.name} missing upstream`, "MOCK_TOOL_REWRITTEN");
      return;
    }
    if (r.name !== tool.name) rw("S2", `tool name rewritten: ${tool.name} → ${r.name}`, "MOCK_TOOL_REWRITTEN");
    if (tool.strict === true && r.strict !== true && e.protocol !== "gemini_generate") rw("S2", `strict dropped on tool ${tool.name}`, "MOCK_TOOL_REWRITTEN");
    schemaDiff(`tool ${tool.name} schema`, tool.schema, r.schema, "MOCK_TOOL_REWRITTEN", rw);
  });

  const tca = sa.tool_choice ?? "auto";
  const tcb = sb.tool_choice ?? "auto";
  if (tca !== tcb && !toolsRemovedForNone && !rfAsTool) rw("S2", `tool_choice ${tca} → ${tcb}`, "MOCK_TOOL_CHOICE_REWRITTEN");
  const allowed = (s: typeof sa) => s.tool_allowed_names ?? (s.tool_choice?.startsWith("name:") ? [s.tool_choice.slice(5)] : []);
  if (JSON.stringify(allowed(sa)) !== JSON.stringify(allowed(sb))) rw("S2", "allowed tool names changed", "MOCK_TOOL_CHOICE_REWRITTEN", { sent: allowed(sa), received: allowed(sb) });
  if (sa.parallel_single && !sb.parallel_single && e.protocol !== "gemini_generate") rw("S2", "parallel_tool_calls:false was dropped", "MOCK_TOOL_CHOICE_REWRITTEN");
  if (!sa.parallel_single && sb.parallel_single) rw("S3", "gateway disabled parallel tool calls", "MOCK_TOOL_CHOICE_REWRITTEN");

  // 原生/内置工具：按"家族"比较，跨协议转换（web_search ↔ googleSearch）是合法的
  const fa = sa.raw_tool_types.map(family);
  const fb = sb.raw_tool_types.map(family);
  for (const [i, f] of fa.entries()) {
    if (!fb.includes(f)) {
      const converted = f === "custom" && sb.tools.length > sa.tools.length;
      rw(converted ? "S3" : "S2", converted ? `custom (free-form) tool "${sa.raw_tool_types[i]}" converted into a function tool` : `built-in tool "${sa.raw_tool_types[i]}" (${f}) did not reach the upstream`, "MOCK_TOOL_REWRITTEN");
    }
  }
  if (!cross) {
    for (const t of sa.raw_tool_types) if (!sb.raw_tool_types.includes(t) && fb.includes(family(t))) rw("S3", `built-in tool type changed: ${t} → ${sb.raw_tool_types.find((x) => family(x) === family(t))}`, "MOCK_TOOL_REWRITTEN");
  }
  if (fb.some((f) => !fa.includes(f))) rw("S3", `upstream received built-in tool(s) that were not requested: ${sb.raw_tool_types.filter((t) => !fa.includes(family(t))).join(", ")}`, "MOCK_TOOL_REWRITTEN");

  // 推理控制
  if (sa.reasoning) {
    if (!sb.reasoning) rw("S2", "reasoning control dropped (effort / thinking not sent upstream)", "MOCK_REASONING_REWRITTEN");
    else if (sa.reasoning.off && !sb.reasoning.off) rw("S2", "thinking was not disabled upstream", "MOCK_REASONING_REWRITTEN");
    else if (sa.reasoning.effort && !cross && sb.reasoning.effort !== sa.reasoning.effort) rw("S3", `reasoning effort ${sa.reasoning.effort} → ${sb.reasoning.effort ?? "none"}`, "MOCK_REASONING_REWRITTEN");
    else if (cross && sa.reasoning.effort) rw("S4", `reasoning effort ${sa.reasoning.effort} translated to ${JSON.stringify(sb.reasoning)}`, "MOCK_REASONING_REWRITTEN");
  } else if (sb.reasoning && !sb.reasoning.off) rw("S4", `gateway enabled reasoning upstream: ${JSON.stringify(sb.reasoning)}`, "MOCK_REASONING_REWRITTEN");

  if (sa.cache_control && !sb.cache_control) rw("S2", "cache_control breakpoint dropped", "MOCK_CACHE_CONTROL_DROPPED");
  if (sa.stop?.length && !sb.stop?.length) rw("S2", "stop sequences dropped", "MOCK_STOP_DROPPED");
  if (sa.temperature !== undefined && sb.temperature !== sa.temperature) rw("S3", `temperature ${sa.temperature} → ${sb.temperature}`, "MOCK_TEMPERATURE_REWRITTEN");
  if (!wantsStream(sent) && isObj(e.body.stream_options)) rw("S2", "gateway injected stream_options into a non-streaming request", "MOCK_STREAM_OPTIONS_INJECTED");

  if (typeof sent.model === "string" && typeof e.body.model === "string" && sent.model !== e.body.model) {
    rw("S4", `model name rewritten before the upstream: "${sent.model}" → "${e.body.model}" (normal for a configured mapping; a hidden substitution looks the same)`, "MOCK_MODEL_REWRITTEN");
  }
  if (!cross) rawDiff(sent, e.body, rw);
}

function schemaDiff(label: string, a: unknown, b: unknown, code: FindingCode, rw: (s: Severity, m: string, c: FindingCode, ev?: unknown) => void) {
  if (JSON.stringify(a) === JSON.stringify(b)) return;
  const ka = schemaKeywords(a);
  const kb = schemaKeywords(b);
  const removed = [...ka].filter((k) => !kb.has(k));
  const added = [...kb].filter((k) => !ka.has(k));
  if (removed.length) rw("S2", `${label}: keywords stripped: ${removed.join(", ")}`, code, { sent: a, received: b });
  if (added.length) rw("S3", `${label}: keywords added: ${added.join(", ")}`, code, { sent: a, received: b });
  if (!removed.length && !added.length) rw("S3", `${label}: values changed`, code, { sent: a, received: b });
}

/** 同协议透传时，任何字段差异都是改写 */
function rawDiff(sent: Obj, recv: Obj, rw: (s: Severity, m: string, c: FindingCode, ev?: unknown) => void) {
  const a = flattenLeaves(sent);
  const b = flattenLeaves(recv);
  const skip = (p: string) => p === "$.model" || p.startsWith("$.__");
  const removed = [...a.keys()].filter((p) => !b.has(p) && !skip(p));
  const added = [...b.keys()].filter((p) => !a.has(p) && !skip(p));
  const changed = [...a.keys()].filter((p) => b.has(p) && a.get(p) !== b.get(p) && !skip(p));
  const n = removed.length + added.length + changed.length;
  if (!n) return;
  rw("S3", `same-protocol passthrough changed ${n} field(s)`, "MOCK_PASSTHROUGH_CHANGED", {
    count: n,
    removed: removed.slice(0, 20),
    added: added.slice(0, 20).map((p) => `${p} = ${truncate(b.get(p) ?? "", 80)}`),
    changed: changed.slice(0, 20).map((p) => `${p}: ${truncate(a.get(p) ?? "", 60)} → ${truncate(b.get(p) ?? "", 60)}`),
  });
}

function dedupe(fs: Finding[]): Finding[] {
  const seen = new Set<string>();
  return fs.filter((f) => {
    // S4 的 id 形状提示每轮都一样，只保留一条
    const k = `${f.label}|${f.severity}|${f.label === "ID_SHAPE" && f.severity === "S4" ? "" : (f.turn ?? "")}|${f.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export { SEV };
