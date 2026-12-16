// 分组并发（先合后拆 / Group Testing）引擎：将独立的可合并 Schema 关键字探针打包成复合对象一次探测，
// 若 2xx 全过直接归因并省去 (N-1) 次请求；若被 400 拒绝则自动二分定位具体不被支持的关键字，保证与逐条运行结果 100% 等价。
import { validate } from "./jsonschema.ts";
import { probeSkipReason, runProbe } from "./runner.ts";
import { extractSignals } from "./signals.ts";
import type { Obj, Probe, ProbeRun, Protocol, Target } from "./types.ts";
import { clone, isObj, randHex, tryJson } from "./util.ts";

const REJECT_STATUS = new Set([400, 413, 422]);

export function isGroupTestableSchemaProbe(p: Probe): boolean {
  const schema = p.request.response_format?.schema;
  if (
    p.classify !== "schema" ||
    !isObj(schema) ||
    schema.type !== "object" ||
    !isObj(schema.properties) ||
    p.agent ||
    p.followup ||
    p.http ||
    p.limit ||
    p.extra ||
    p.raw ||
    (p.samples ?? 1) > 1
  ) {
    return false;
  }
  const propKeys = Object.keys(schema.properties);
  if (propKeys.length !== 1 || !("v" in schema.properties)) return false;
  if ("$defs" in schema || "definitions" in schema || "if" in schema) return false;
  if (p.id.endsWith("additional-properties-false") || p.id.endsWith("recursive-ref") || p.id.endsWith("optional-property")) {
    return false;
  }
  return true;
}

function buildCompositeProbe(chunk: Probe[], batchId: string, protocol: Protocol): Probe {
  const properties: Obj = {};
  const required: string[] = [];
  chunk.forEach((p, idx) => {
    const k = `k${idx}`;
    properties[k] = clone(p.request.response_format!.schema.properties.v);
    required.push(k);
  });
  const first = chunk[0]!;
  return {
    id: `__BATCH-${batchId}`,
    group: first.group,
    title: `Composite schema batch (${chunk.length} keywords)`,
    protocols: [protocol],
    oracle: ["shape"],
    cost: first.cost,
    classify: "schema",
    tolerate: ["UPSTREAM_INVALID"],
    mock_script: first.mock_script ?? "json_output",
    request: {
      max_tokens: Math.max(first.request.max_tokens ?? 400, 128 * chunk.length),
      messages: [
        {
          role: "user",
          content: `Return a single valid JSON object matching the response_format schema strictly. Populate all required keys (${required.join(", ")}) satisfying every constraint.`,
        },
      ],
      response_format: {
        name: "batch_result",
        strict: true,
        schema: {
          type: "object",
          properties,
          required,
          additionalProperties: false,
        },
      },
    },
  };
}

async function runChunk(
  chunk: Probe[],
  target: Target,
  protocol: Protocol,
  bisected: boolean,
  signal?: AbortSignal,
): Promise<{ runs: ProbeRun[]; calls: number }> {
  if (chunk.length === 0 || signal?.aborted) return { runs: [], calls: 0 };
  if (chunk.length === 1) {
    const r = await runProbe(chunk[0]!, target, protocol, signal);
    if (bisected) {
      r.batch = { id: `bisect-${randHex(4)}`, size: 1, bisected: true };
    }
    return { runs: [r], calls: r.turns.reduce((n, t) => n + (t.exchange.status >= 0 ? 1 : 0), 0) };
  }

  const batchId = randHex(6);
  const composite = buildCompositeProbe(chunk, batchId, protocol);
  const compRun = await runProbe(composite, target, protocol, signal);
  if (signal?.aborted) return { runs: [], calls: 1 };
  const t = compRun.turns.at(-1);

  // 被服务端明确拒绝（400/413/422）：自动二分查找导致拒绝的具体成员
  if (t && !t.ir.ok && REJECT_STATUS.has(t.exchange.status)) {
    const mid = Math.ceil(chunk.length / 2);
    const left = await runChunk(chunk.slice(0, mid), target, protocol, true, signal);
    const right = await runChunk(chunk.slice(mid), target, protocol, true, signal);
    return { runs: [...left.runs, ...right.runs], calls: 1 + left.calls + right.calls };
  }

  // 非明确校验拒绝（网络错/401/429/5xx）：回退原子执行以确保每条真实语义
  if (!t || !t.ir.ok || ["length", "refusal", "content_filter"].includes(t.ir.finish ?? "")) {
    const atomRuns: ProbeRun[] = [];
    let calls = 1;
    for (const p of chunk) {
      if (signal?.aborted) break;
      const r = await runProbe(p, target, protocol, signal);
      r.batch = { id: batchId, size: chunk.length, bisected: true };
      atomRuns.push(r);
      calls += r.turns.length;
    }
    return { runs: atomRuns, calls };
  }

  // 2xx 返回：解析响应 JSON 并逐成员校验各自的子 schema
  const parsed = tryJson(t.ir.text.trim());
  const val = parsed.ok && isObj(parsed.value) ? parsed.value : undefined;
  if (!val) {
    // 返回文本不是 JSON 对象（全部可能 violated）：回退原子执行隔离归因
    const atomRuns: ProbeRun[] = [];
    let calls = 1;
    for (const p of chunk) {
      if (signal?.aborted) break;
      const r = await runProbe(p, target, protocol, signal);
      r.batch = { id: batchId, size: chunk.length, bisected: true };
      atomRuns.push(r);
      calls += r.turns.length;
    }
    return { runs: atomRuns, calls };
  }

  const out: ProbeRun[] = [];
  let extraCalls = 0;
  for (let i = 0; i < chunk.length; i++) {
    if (signal?.aborted) break;
    const member = chunk[i]!;
    const propVal = val[`k${i}`];
    const subSchema = member.request.response_format!.schema.properties.v;
    const missingOrInvalid = propVal === undefined || validate(propVal, subSchema).length > 0;
    if (missingOrInvalid) {
      // 某成员在复合响应里未通过：单独原子重跑确认是 enforced 还是 violated
      const single = await runProbe(member, target, protocol, signal);
      single.batch = { id: batchId, size: chunk.length, bisected: true };
      out.push(single);
      extraCalls += single.turns.length;
    } else {
      const synthesized: ProbeRun = {
        run_id: `${compRun.run_id}_m${i}`,
        probe_id: member.id,
        target: target.name,
        protocol,
        model: compRun.model,
        turns: compRun.turns,
        sent_bodies: compRun.sent_bodies,
        outcome: "enforced",
        mock: compRun.mock,
        batch: { id: batchId, size: chunk.length, bisected: false },
        notes: [`verified via composite schema batch ${batchId} (${chunk.length} probes)`],
      };
      synthesized.signals = extractSignals(member, synthesized);
      out.push(synthesized);
    }
  }
  return { runs: out, calls: 1 + extraCalls };
}

export async function runSchemaGroupBatch(
  probes: Probe[],
  target: Target,
  protocol: Protocol,
  batchSize = 6,
  opts: { signal?: AbortSignal; concurrency?: number } = {},
): Promise<{ runs: ProbeRun[]; savedRequests: number }> {
  const { signal, concurrency = 4 } = opts;
  const runnable: Probe[] = [];
  const skippedRuns: ProbeRun[] = [];
  for (const p of probes) {
    if (probeSkipReason(p, target, protocol)) {
      skippedRuns.push(await runProbe(p, target, protocol, signal));
    } else {
      runnable.push(p);
    }
  }
  // 把已知大概率被该协议 400 拒绝的探针分流单独执行，避免毒化整组正向批次引发额外二分损耗（仍 100% 检出 ACCEPT_FLIP）
  const expectPass = runnable.filter((p) => !p.reference?.[protocol]?.startsWith("rejected"));
  const expectReject = runnable.filter((p) => p.reference?.[protocol]?.startsWith("rejected"));
  const chunks: Probe[][] = [];
  for (let i = 0; i < expectPass.length; i += batchSize) {
    chunks.push(expectPass.slice(i, i + batchSize));
  }
  for (const p of expectReject) chunks.push([p]);
  const chunkResults: { runs: ProbeRun[]; calls: number }[] = new Array(chunks.length);
  const limit = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
  let next = 0;
  const worker = async () => {
    while (next < chunks.length && !signal?.aborted) {
      const idx = next++;
      chunkResults[idx] = await runChunk(chunks[idx]!, target, protocol, false, signal);
    }
  };
  if (chunks.length) await Promise.all(Array.from({ length: Math.min(limit, chunks.length) }, worker));
  const completed = chunkResults.filter((x): x is { runs: ProbeRun[]; calls: number } => !!x);
  const runs = [...skippedRuns, ...completed.flatMap((x) => x.runs)];
  const totalCalls = completed.reduce((s, x) => s + x.calls, 0);
  const savedRequests = Math.max(0, runnable.length - totalCalls);
  return { runs, savedRequests };
}
