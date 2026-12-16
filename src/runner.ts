// 单个 (探针 × 目标 × 协议) 的执行：渲染 → 发送 → 规范化 →（agent 循环 / 多用户轮次 / 多次采样）→（mock 模式）拉取上游日志。
import { attachToWire } from "./attachments.ts";
import { genericIR, send, toIR } from "./executor.ts";
import { resolveGens } from "./gen.ts";
import { validate } from "./jsonschema.ts";
import { searchLimit } from "./limits.ts";
import { ADAPTERS } from "./protocols/index.ts";
import { extractSignals } from "./signals.ts";
import { makeResolver } from "./sim.ts";
import type { Agent, LimitResult, MockJournalEntry, Obj, Probe, ProbeRun, Protocol, ResponseIR, SampleRecord, Target, Turn } from "./types.ts";
import { clone, deepMerge, mockMarker, randHex, subst, tryJson } from "./util.ts";

interface ScenarioResult {
  turns: Turn[];
  sent: Obj[];
  notes: string[];
  called: string[];
  incomplete: boolean;
}

/** extra 整体替换了消息数组时，剧本标记会丢；这里把它补进 wire body 的最后一条用户文本里 */
function injectMarkerIntoWire(body: Obj, marker: string): void {
  const append = (content: unknown, isResponses: boolean): unknown => {
    if (typeof content === "string") return `${content}\n${marker}`;
    if (Array.isArray(content)) {
      const types = content.map((b: Obj) => b?.type);
      const i = types.lastIndexOf("text") >= 0 ? types.lastIndexOf("text") : types.lastIndexOf("input_text");
      if (i >= 0) content[i] = { ...content[i], text: `${content[i].text}\n${marker}` };
      else content.push({ type: isResponses ? "input_text" : "text", text: marker });
    }
    return content;
  };
  if (typeof body.input === "string") {
    body.input = `${body.input}\n${marker}`;
    return;
  }
  const lists: [Obj[], boolean][] = [];
  if (Array.isArray(body.messages)) lists.push([body.messages, false]);
  if (Array.isArray(body.input)) lists.push([body.input, true]);
  for (const [list, isResponses] of lists) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].role === "user") {
        list[i] = { ...list[i], content: append(list[i].content, isResponses) };
        return;
      }
    }
  }
  if (Array.isArray(body.contents)) {
    for (let i = body.contents.length - 1; i >= 0; i--) {
      if (body.contents[i].role === "user") {
        const parts: Obj[] = body.contents[i].parts ?? [];
        const j = parts.map((p) => typeof p.text).lastIndexOf("string");
        if (j >= 0) parts[j] = { ...parts[j], text: `${parts[j].text}\n${marker}` };
        else parts.push({ text: marker });
        return;
      }
    }
  }
}

async function runScenario(probe: Probe, target: Target, protocol: Protocol, model: string, runId: string, flipStream = false, signal?: AbortSignal): Promise<ScenarioResult> {
  const adapter = ADAPTERS[protocol];
  const notes: string[] = [];
  const called: string[] = [];
  const req = clone(probe.request);
  if (flipStream) req.stream = !req.stream;
  if (target.upstream_mock && probe.mock_script) {
    // 剧本标记放进最后一条用户消息：任何协议转换都会原样带过去
    const last = [...req.messages].reverse().find((m) => m.role === "user");
    if (last) last.content += `\n${mockMarker(probe.mock_script, runId)}`;
  }
  let body = probe.raw ? clone(probe.raw.body) : adapter.render(req, model);
  if (probe.raw) body.model = model;
  else attachToWire(protocol, body, req.attachments);
  const extra = probe.extra?.[protocol];
  if (extra) body = deepMerge(body, extra, true);
  for (const field of probe.omit?.[protocol] ?? []) delete body[field];
  if (target.upstream_mock && probe.mock_script && !JSON.stringify(body).includes(mockMarker(probe.mock_script, runId))) injectMarkerIntoWire(body, mockMarker(probe.mock_script, runId));
  const rawHeaders = probe.raw?.headers ? Object.fromEntries(Object.entries(probe.raw.headers).filter(([k, v]) => v !== "***" && !/^(host|content-length|connection|accept-encoding|x-stainless-|authorization|x-api-key)/i.test(k))) : undefined;
  const sendOpts = { invalidAuth: probe.auth === "invalid", noAuth: probe.auth === "none", headers: { ...(rawHeaders ?? {}), ...(probe.headers?.[protocol] ?? {}) }, path: probe.path?.[protocol] ?? (probe.raw?.path ? `+${probe.raw.path.includes("?") ? "?" + probe.raw.path.split("?")[1] : ""}` : undefined), signal };

  const turns: Turn[] = [];
  const sent: Obj[] = [];
  const doSend = async (b: Obj): Promise<ResponseIR> => {
    const ex = await send(target, adapter, b, sendOpts);
    const ir = toIR(adapter, ex, b.stream === true || b.__stream === true);
    turns.push({ exchange: ex, ir });
    sent.push(b);
    return ir;
  };

  let ir = await doSend(body);

  // 旧写法 followup = 2 轮的 agent
  const agent: Agent | undefined = probe.agent ?? (probe.followup ? { max_turns: 2, mutate: probe.followup.mutate } : undefined);
  let incomplete = false;
  if (agent) {
    const resolver = makeResolver(probe.agent, probe.followup);
    const maxTurns = agent.max_turns ?? 8;
    const thenQ = [...(agent.then ?? [])];
    let cur = body;
    let mutate = agent.mutate;
    for (const t of ir.tool_calls) if (t.name) called.push(t.name);
    while (turns.length < maxTurns && ir.ok && !signal?.aborted) {
      if (ir.tool_calls.length || (protocol === "anthropic_messages" && ir.finish === "pause")) {
        const next = adapter.nextTurn(cur, ir, resolver, { mutate, reverse: agent.reverse_results, chain: agent.chain, reasoning_replay: agent.reasoning_replay, tool_result_name: agent.tool_result_name, tool_output: agent.tool_output });
        if (mutate && !next.applied) notes.push(`mutation "${mutate}" not applicable: turn ${turns.length} carried no signature`);
        mutate = undefined;
        cur = next.body;
      } else if (thenQ.length) {
        const step = thenQ.shift()!;
        cur = adapter.appendUser(cur, ir, step.user);
        if (step.tools) cur = adapter.setTools(cur, step.tools);
        if (step.system) cur = adapter.setSystem(cur, step.system);
      } else break;
      ir = await doSend(cur);
      for (const t of ir.tool_calls) if (t.name) called.push(t.name);
    }
    if (probe.followup && !probe.agent && turns.length < 2 && ir.ok && !ir.tool_calls.length) notes.push("followup skipped: turn 1 produced no tool calls");
    if (probe.agent && ir.ok && (ir.tool_calls.length > 0 || ir.finish === "pause" || thenQ.length > 0) && turns.length >= maxTurns) {
      incomplete = true;
      notes.push("agent_incomplete");
    }
  }
  return { turns, sent, notes, called, incomplete };
}

/** profile 探针：把结果归类 */
function classify(probe: Probe, samples: ResponseIR[][]): string | undefined {
  if (!probe.classify) return undefined;
  const first = samples[0]?.[0];
  if (!first) return undefined;
  if (first.status === 0) return "error";
  if (!first.ok) return `rejected(${first.status})`;
  if (probe.classify === "tool_name") {
    const sent = probe.request.tools?.[0]?.name;
    const call = first.tool_calls[0];
    if (!call) return "not_called";
    return call.name === sent ? "accepted" : `renamed:${call.name}`;
  }
  if (probe.classify === "sampling_conflict") return "accepted";
  const schema = probe.request.response_format?.schema;
  for (const s of samples) {
    const ir = s.at(-1);
    if (!ir?.ok) continue;
    if (ir.finish === "refusal" || ir.finish === "content_filter" || ir.finish === "length") return ir.finish;
    const p = tryJson(ir.text.trim());
    if (!p.ok) return "violated";
    if (validate(p.value, schema).length) return "violated";
  }
  return "enforced";
}

/** 带 ${var} 与 $gen 的探针 → 某个取值下的具体探针（limit 与 expect_limit 原样保留） */
export function materialize(probe: Probe, vars: Obj): Probe {
  const { limit, expect_limit, ...rest } = probe;
  return { ...resolveGens(subst(rest, vars)), limit, expect_limit } as Probe;
}

/** 通用 HTTP 探针：一次往返，不假设是"生成"请求 */
async function runHttp(probe: Probe, target: Target, protocol: Protocol, model: string, signal?: AbortSignal): Promise<{ turns: Turn[]; sent: Obj[] }> {
  const h = probe.http!;
  const adapter = ADAPTERS[protocol];
  const method = h.method ?? "GET";
  const body: Obj = h.body ? JSON.parse(JSON.stringify(h.body).replaceAll("{model}", model)) : {};
  const ex = await send(target, adapter, body, {
    method,
    path: h.path.replace("{model}", encodeURIComponent(model)),
    headers: { ...(h.headers ?? {}), ...(probe.headers?.[protocol] ?? {}) },
    noBody: !h.body || method === "GET" || method === "DELETE" || method === "OPTIONS",
    noAuth: h.no_auth || probe.auth === "none",
    invalidAuth: probe.auth === "invalid",
    signal,
  });
  return { turns: [{ exchange: ex, ir: genericIR(adapter, ex) }], sent: [body] };
}

/**
 * 同一个目标上的边界搜索一次只跑一个：它们会发很大的请求体（几十 MB 的图、几千个工具），
 * 与其它请求并发时，服务端提前关闭连接会让同一连接池里的其它请求报 "fetch failed"，被误读成边界。
 */
const limitLocks = new Map<string, Promise<unknown>>();
function withLimitLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = limitLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  limitLocks.set(key, next.catch(() => {}));
  return next;
}

/** wire body 太大时（噪声图、几千项枚举）只留一个占位，免得结果文件膨胀 */
const MAX_KEPT_BODY = 200_000;
function slim(b: Obj): Obj {
  const n = JSON.stringify(b).length;
  return n > MAX_KEPT_BODY ? { __omitted_bytes: n } : b;
}

function verifies(kind: NonNullable<Probe["limit"]>["verify"], ir: ResponseIR, probe: Probe): boolean {
  if (kind === "tool_call") return ir.tool_calls.length > 0;
  const parsed = tryJson(ir.text.trim());
  if (!parsed.ok) return false;
  if (kind === "json_text") return true;
  const schema = probe.request.response_format?.schema;
  return !schema || validate(parsed.value, schema).length === 0;
}

/** 边界搜索：每次试验展开一个具体探针并执行；证据只保留"最大通过"与"最小被拒"两次往返 */
async function runLimit(probe: Probe, target: Target, protocol: Protocol, model: string, runId: string, signal?: AbortSignal): Promise<{ turns: Turn[]; sent: Obj[]; limit: LimitResult }> {
  const spec = probe.limit!;
  const vname = spec.var ?? "n";
  let ok: { n: number; sc: ScenarioResult } | undefined;
  let bad: { n: number; sc: ScenarioResult } | undefined;
  let crash: { n: number; sc: ScenarioResult } | undefined;
  const limit = await searchLimit(spec, async (n) => {
    const concrete = materialize(probe, { [vname]: n });
    let sc = await runScenario(concrete, target, protocol, model, runId, false, signal);
    // 模型偶尔会"选择不调用工具"：verify 没过时再试一次，两次都没过才算功能被忽略
    if (!signal?.aborted && spec.verify && sc.turns.at(-1)?.ir.ok && !verifies(spec.verify, sc.turns.at(-1)!.ir, concrete)) sc = await runScenario(concrete, target, protocol, model, runId, false, signal);
    const t = sc.turns.at(-1);
    if (!t) return { status: 0, ok: false, message: "no response" };
    const message = t.ir.error?.message ?? t.exchange.error ?? (t.ir.ok ? undefined : t.exchange.raw.slice(0, 300));
    if (t.ir.ok && spec.verify && !verifies(spec.verify, t.ir, concrete)) {
      return { status: t.ir.status, ok: false, ignored: true, message: `2xx but the response does not satisfy verify:${spec.verify} — the feature is silently ignored (or the model declined), so no boundary can be measured` };
    }
    const rejectStatuses = spec.reject_status ?? [400, 413, 422];
    if (t.ir.ok) {
      if (!ok || n > ok.n) ok = { n, sc };
    } else if (rejectStatuses.includes(t.ir.status)) {
      if (!bad || n < bad.n) bad = { n, sc };
    } else if (t.ir.status >= 500 && t.ir.status <= 599) {
      if (!crash || n < crash.n) crash = { n, sc };
    }
    return { status: t.ir.status, ok: t.ir.ok, message };
  }, signal);
  const pick = [ok, bad ?? crash].filter((x): x is { n: number; sc: ScenarioResult } => !!x);
  // 证据里的请求体也可能很大（几千个工具、噪声图）：只留占位，复现靠探针本身
  const turns = pick.map((x) => {
    const t = x.sc.turns.at(-1)!;
    return { ...t, exchange: { ...t.exchange, request_body: slim(t.exchange.request_body) } };
  });
  return { turns, sent: pick.map((x) => slim(x.sc.sent.at(-1)!)), limit };
}

export function probeSkipReason(probe: Probe, target: Target, protocol: Protocol): string | undefined {
  if (!target.protocols.includes(protocol)) return "protocol not enabled on target";
  if (!target.models[protocol]) return `no model configured for ${protocol}`;
  if (probe.real_only && target.upstream_mock) return "real-only probe (the mock upstream cannot produce this behaviour)";
  if (probe.mock_only && !target.upstream_mock) return "mock-only probe (target has no mock upstream)";
}

export async function runProbe(probe: Probe, target: Target, protocol: Protocol, signal?: AbortSignal): Promise<ProbeRun> {
  const run: ProbeRun = {
    run_id: randHex(6),
    probe_id: probe.id,
    target: target.name,
    protocol,
    model: target.models[protocol],
    turns: [],
    sent_bodies: [],
    notes: [],
  };
  const skipped = probeSkipReason(probe, target, protocol);
  if (skipped) return { ...run, skipped };
  if (signal?.aborted) return { ...run, skipped: "cancelled" };

  if (probe.http || probe.limit) {
    if (probe.http) {
      const r = await runHttp(probe, target, protocol, run.model!, signal);
      run.turns = r.turns;
      run.sent_bodies = r.sent;
    } else {
      const r = await withLimitLock(target.name, () => runLimit(probe, target, protocol, run.model!, run.run_id, signal));
      if (signal?.aborted) return { ...run, skipped: "cancelled" };
      run.turns = r.turns;
      run.sent_bodies = r.sent;
      run.limit = r.limit;
    }
    // 边界搜索会发几十次请求：mock 日志按 run 聚合，全部拉回来既没意义又会撑爆结果文件
    const journalUrl = target.upstream_mock?.journal_url;
    if (journalUrl && !probe.limit && !signal?.aborted) {
      const j = await fetchJournal(journalUrl, run.run_id, signal);
      run.mock = j.entries;
      if (j.error) {
        run.journal_error = j.error;
        run.notes.push(`journal_error:${j.error}`);
      }
    }
    run.signals = extractSignals(probe, run);
    return run;
  }

  const k = Math.max(1, probe.samples ?? 1);
  // 所有采样并发；第 1 次用 run_id（带 mock 日志），其余用派生的 id
  let results: Awaited<ReturnType<typeof runScenario>>[];
  if (probe.sequential_ms !== undefined) {
    // 缓存 / 计费稳定性审计：必须顺序发送同一请求，并发的请求谈不上命中缓存
    results = [];
    for (let i = 0; i < k; i++) {
      if (signal?.aborted) break;
      if (i > 0 && probe.sequential_ms > 0 && !target.upstream_mock) {
        await new Promise<void>((ok) => {
          const onAbort = () => { clearTimeout(t); ok(); };
          const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); ok(); }, probe.sequential_ms);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
        if (signal?.aborted) break;
      }
      results.push(await runScenario(probe, target, protocol, run.model!, run.run_id, false, signal));
    }
    if (!results.length) return { ...run, skipped: "cancelled" };
  } else {
    results = await Promise.all(Array.from({ length: k }, (_, i) => runScenario(probe, target, protocol, run.model!, i === 0 ? run.run_id : `${run.run_id}s${i}`, false, signal)));
  }
  const [first, ...initialRest] = results;
  let rest = initialRest;
  if (!signal?.aborted && k === 1 && !target.upstream_mock && !probe.raw && probe.sequential_ms === undefined && needsBehavioralResample(probe, protocol, first)) {
    rest = await Promise.all([1, 2].map((i) => runScenario(probe, target, protocol, run.model!, `${run.run_id}r${i}`, false, signal)));
    first.notes.push("auto_resampled_on_behavioral_miss");
  }
  run.turns = first.turns;
  run.sent_bodies = first.sent;
  run.notes = first.notes;
  run.called_tools = first.called;
  if (rest.length) {
    run.samples = rest.map(
      (r): SampleRecord => ({
        ir: r.turns.map((t) => ({ ...t.ir, body: undefined, usage: t.ir.usage })),
        called: r.called,
        incomplete: r.incomplete,
      }),
    );
  }
  run.outcome = classify(probe, [first, ...rest].map((r) => r.turns.map((t) => t.ir)));
  const extraSampleIds = rest.map((_, idx) => `${run.run_id}${run.notes.includes("auto_resampled_on_behavioral_miss") ? `r${idx + 1}` : `s${idx + 1}`}`);
  if (!signal?.aborted && probe.twin) {
    const t = await runScenario(probe, target, protocol, run.model!, `${run.run_id}t`, true, signal);
    run.twin = t.turns[0];
  }
  const journalUrl = target.upstream_mock?.journal_url;
  if (journalUrl && !signal?.aborted) {
    const mainJournal = await fetchJournal(journalUrl, run.run_id, signal);
    run.mock = mainJournal.entries;
    if (mainJournal.error) {
      run.journal_error = mainJournal.error;
      run.notes.push(`journal_error:${mainJournal.error}`);
    }
    if (probe.twin && !signal?.aborted) {
      const twinJournal = await fetchJournal(journalUrl, `${run.run_id}t`, signal);
      if (twinJournal.entries.length) run.twin_mock = twinJournal.entries;
    }
    if (extraSampleIds.length && !signal?.aborted) {
      const sampleJournals = await Promise.all(extraSampleIds.map((id) => fetchJournal(journalUrl, id, signal)));
      if (sampleJournals.some((j) => j.entries.length)) run.sample_mocks = sampleJournals.map((j) => j.entries);
    }
  }
  run.signals = extractSignals(probe, run);
  return run;
}

function needsBehavioralResample(probe: Probe, protocol: Protocol, first: ScenarioResult): boolean {
  if (!first.turns.length || first.turns.some((t) => !t.ir.ok)) return false;
  if (first.turns.some((t) => (t.ir.stream?.violations?.length ?? 0) > 0 || t.ir.tool_calls.some((tc) => !tc.arguments_valid))) return false;
  const e = { ...probe.expect, ...probe.expect_by_protocol?.[protocol] };
  if (
    e.ok === false || e.schema_valid || e.schema_key_order || e.json_text
    || e.cache_stable || e.usage_chunk || e.web_citations
    || !!e.body_has?.length || !!e.body_matches || !!e.headers_has?.length || !!e.headers_equal
  ) return false;
  const last = first.turns.at(-1)!.ir;
  if (first.incomplete) return true;
  if (e.tool_calls_min !== undefined && last.tool_calls.length < e.tool_calls_min) return true;
  if (probe.expect_first?.tool_calls_min !== undefined && (first.turns[0]?.ir.tool_calls.length ?? 0) < probe.expect_first.tool_calls_min) return true;
  if (e.called_tools?.length && e.called_tools.some((n) => !first.called.includes(n))) return true;
  if (e.text_matches?.length && e.text_matches.some((re) => !new RegExp(re, "i").test(last.text ?? ""))) return true;
  return false;
}

async function fetchJournal(url: string, run: string, signal?: AbortSignal): Promise<{ entries: MockJournalEntry[]; error?: string }> {
  try {
    const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(5000), signal]) : AbortSignal.timeout(5000);
    const r = await fetch(`${url.replace(/\/+$/, "")}/_mock/journal?run=${run}`, { signal: reqSignal });
    if (!r.ok) return { entries: [], error: `HTTP ${r.status}` };
    return { entries: (await r.json()) as MockJournalEntry[] };
  } catch (e) {
    return { entries: [], error: e instanceof Error ? e.message : String(e) };
  }
}
