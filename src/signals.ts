// 来源特征（signals）：从每次往返里抽取"这是谁家的服务"的证据，汇总成目标的特征向量。
//
// 两路来源：
//   自动  —— 对每个探针都抽（响应 id 形状、工具调用 id 形状、响应头名与"值的形状"、usage 字段集、finish 原文、
//            错误信封、SSE 语法）。新来源出现时不需要事先声明就已经被记录下来。
//   声明  —— 探针 YAML 的 signals: 列表，指向 body 路径 / 头 / 错误消息 / 状态码；limit 探针的结果也会写成 limit.* 信号。
//
// 特征值只是"观察到了什么"；"这说明是谁"由 profiles.ts 里的档案规则判定，两者分开，所以新增来源不改这里。
import type { Exchange, Obj, Probe, ProbeRun, Protocol, SignalObs, SignalSpec, Turn } from "./types.ts";
import { getPath, isObj } from "./util.ts";

/** 把错误消息里每次都变的部分（请求 id、uuid、时间戳、长随机串）抹掉，保留措辞和数字（数字常常就是上限） */
export function normalizeMessage(msg: string): string {
  return msg
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\b(req|request|msg|resp|chatcmpl|toolu|call|rs|fc)[_-][A-Za-z0-9_-]{8,}\b/g, "<$1-id>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, "<ts>")
    .replace(/\b[A-Za-z0-9_-]{28,}\b/g, "<id>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

/** id 的"头部"：能区分来源的那一截（msg_01、msg_bdrk_01、chatcmpl-、resp_、toolu_vrtx_01 …） */
export function idHead(id: string): string {
  // 没有字母前缀的 id（uuid / 纯十六进制）：头部没有信息，只有形状
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return "<uuid>";
  if (/^[0-9a-f]{16,}$/i.test(id)) return `<hex:${id.length}>`;
  const m = /^([A-Za-z]+[_-](?:[a-z]+[_-])?(?:0\d)?)/.exec(id);
  return m ? m[1]! : id.slice(0, 4);
}

/** 值的形状：uuid / 数字 / 前缀+base62 / 其余取前 16 字符 */
export function valueShape(v: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return "<uuid>";
  if (/^\d+(\.\d+)?$/.test(v)) return "<num>";
  const m = /^([A-Za-z]+[_-])([A-Za-z0-9]{8,})$/.exec(v);
  if (m) return `${m[1]}<b62:${m[2]!.length}>`;
  if (/^[0-9a-f]{16,}$/i.test(v)) return `<hex:${v.length}>`;
  return v.slice(0, 16);
}

const INTERESTING_HEADER = /^(request-id|x-request-id|x-amzn-|x-amz-|x-ms-|apim-|azureml|x-goog-|x-guploader|anthropic-|openai-|x-ratelimit|retry-after|server$|via$|cf-ray|x-envoy|x-litellm|x-new-api|x-oneapi|x-openrouter|x-vercel|x-cloud-trace|alt-svc|x-should-retry|x-api-|llm_provider|x-.*-region|x-served-by|x-powered-by|content-type$)/i;

const lastTurn = (run: ProbeRun): Turn | undefined => run.turns.at(-1);

function bodyOf(ex: Exchange): unknown {
  return ex.json;
}

/** 从一个往返里读 response id（各协议字段不同） */
function responseId(p: Protocol, body: unknown): string | undefined {
  if (!isObj(body)) return undefined;
  const id = p === "gemini_generate" ? body.responseId : body.id;
  return typeof id === "string" ? id : undefined;
}

function toolIds(ir: Turn["ir"]): string[] {
  return ir.tool_calls.map((t) => t.id).filter((x): x is string => typeof x === "string");
}

/** 自动信号：对每个探针都抽 */
export function autoSignals(probe: Probe, run: ProbeRun): SignalObs[] {
  const out: SignalObs[] = [];
  const p = run.protocol;
  const add = (id: string, value: SignalObs["value"]) => out.push({ id: `${p}.${id}`, value, probe_id: probe.id, protocol: p });
  const t = lastTurn(run);
  if (!t) return out;
  const ex = t.exchange;
  const ir = t.ir;

  // 响应头：名字集合 + 有区分度的头的"值的形状"
  const names = Object.keys(ex.headers).map((h) => h.toLowerCase()).sort();
  if (names.length) add("hdr.names", names);
  for (const [k, v] of Object.entries(ex.headers)) {
    if (INTERESTING_HEADER.test(k) && !/^(x-ratelimit|anthropic-ratelimit|content-type$)/i.test(k)) add(`hdr.${k.toLowerCase()}`, valueShape(String(v)));
    else if (/^(x-ratelimit|anthropic-ratelimit)/i.test(k)) add(`hdr.${k.toLowerCase()}`, "<present>");
    else if (/^content-type$/i.test(k)) add("hdr.content-type", String(v).split(";")[0]!.trim().toLowerCase());
  }

  if (ex.status >= 200 && ex.status < 300 && ir.ok && !probe.http) {
    const body = bodyOf(ex) ?? ir.body;
    const id = responseId(p, body);
    if (id) {
      add("resp.id_head", idHead(id));
      add("resp.id_len", id.length);
    }
    const tids = toolIds(ir);
    if (tids.length) {
      add("resp.tool_id_head", idHead(tids[0]!));
      add("resp.tool_id_len", tids[0]!.length);
    }
    if (isObj(body)) {
      add("resp.keys", Object.keys(body).sort());
      const model = body.model ?? body.modelVersion;
      if (typeof model === "string") add("resp.model", model);
      if (typeof body.system_fingerprint === "string") add("resp.fingerprint_head", body.system_fingerprint.slice(0, 3));
      if (isObj(ir.usage)) add("resp.usage_keys", Object.keys(ir.usage).sort());
    }
    if (ir.finish_raw) add("resp.finish_raw", ir.finish_raw);
    if (ir.stream) add("stream.grammar", ir.stream.grammar);
    if (ir.reasoning_field) add("resp.reasoning_field", ir.reasoning_field);
  } else if (ex.status >= 400 && ir.error) {
    add("err.envelope", ir.error.envelope);
    if (ir.error.type) add("err.type", String(ir.error.type));
    if (ir.error.code !== undefined && ir.error.code !== null) add("err.code", String(ir.error.code));
    if (ir.error.message) add(`err.message.${probe.id}`, normalizeMessage(ir.error.message));
    add(`err.status.${probe.id}`, ex.status);
  }
  return out;
}

function transform(v: unknown, as: string | undefined): SignalObs["value"] | undefined {
  if (v === undefined) return undefined;
  const mode = as ?? "raw";
  if (mode === "present") return true;
  if (mode === "type") return Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
  if (mode === "keys") return isObj(v) ? Object.keys(v).sort() : undefined;
  if (mode === "len") return typeof v === "string" || Array.isArray(v) ? v.length : undefined;
  if (mode === "head") return typeof v === "string" ? idHead(v) : undefined;
  if (mode === "shape") return typeof v === "string" ? valueShape(v) : undefined;
  if (mode === "normalized") return typeof v === "string" ? normalizeMessage(v) : undefined;
  const pm = /^prefix:(\d+)$/.exec(mode);
  if (pm) return typeof v === "string" ? v.slice(0, Number(pm[1])) : undefined;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  return JSON.stringify(v).slice(0, 200);
}

function declared(spec: SignalSpec, probe: Probe, run: ProbeRun): SignalObs | undefined {
  const t = spec.turn ? run.turns[spec.turn - 1] : lastTurn(run);
  if (!t) return undefined;
  const ex = t.exchange;
  const ir = t.ir;
  let raw: unknown;
  switch (spec.from) {
    case "status":
      raw = ex.status;
      break;
    case "header": {
      const want = (spec.path ?? "").toLowerCase();
      const hit = Object.entries(ex.headers).find(([k]) => k.toLowerCase() === want);
      raw = hit?.[1];
      if (raw === undefined && spec.as === "present") return { id: spec.id, value: false, probe_id: probe.id, protocol: run.protocol };
      break;
    }
    case "error":
      raw = ir.error?.message;
      break;
    case "body":
      raw = getPath(ex.json ?? ir.body, spec.path ?? "");
      break;
    case "text":
      raw = ir.text;
      break;
    case "stream":
      raw = ir.stream?.grammar;
      break;
  }
  const as = spec.as ?? (spec.from === "error" ? "normalized" : undefined);
  const value = transform(raw, as);
  return value === undefined ? undefined : { id: spec.id, value, probe_id: probe.id, protocol: run.protocol };
}

/** 一次运行抽到的全部信号（自动 + 声明 + limit 结果） */
export function extractSignals(probe: Probe, run: ProbeRun): SignalObs[] {
  if (run.skipped) return [];
  const out = autoSignals(probe, run);
  for (const s of probe.signals ?? []) {
    const o = declared(s, probe, run);
    if (o) out.push(o);
  }
  if (run.limit) {
    const base = `limit.${probe.limit?.signal ?? probe.id}`;
    const l = run.limit;
    const here = { probe_id: probe.id, protocol: run.protocol };
    if (l.value !== undefined && l.bounded !== "inconclusive") out.push({ id: base, value: l.value, ...here });
    out.push({ id: `${base}.bounded`, value: l.bounded, ...here });
    if (l.reject_message) out.push({ id: `${base}.reject_message`, value: normalizeMessage(l.reject_message), ...here });
  }
  return out;
}

// ---------- 目标级特征向量 ----------

export interface FeatureEvidence {
  value: SignalObs["value"];
  probes: string[];
}
export type FeatureVector = Map<string, FeatureEvidence[]>;

const key = (v: SignalObs["value"]) => JSON.stringify(v);

export function collectFeatures(runs: ProbeRun[]): FeatureVector {
  const out: FeatureVector = new Map();
  for (const r of runs) {
    for (const s of r.signals ?? []) {
      const list = out.get(s.id) ?? [];
      const hit = list.find((e) => key(e.value) === key(s.value));
      if (hit) {
        if (!hit.probes.includes(s.probe_id)) hit.probes.push(s.probe_id);
      } else list.push({ value: s.value, probes: [s.probe_id] });
      out.set(s.id, list);
    }
  }
  return out;
}

export function featuresToJson(fv: FeatureVector): Obj {
  return Object.fromEntries([...fv.entries()].sort(([a], [b]) => a.localeCompare(b)));
}
