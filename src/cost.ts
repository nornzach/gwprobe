// 模型单价、测试前成本预估与测试后费用核算。所有金额单位为美元（USD），token 计价与展示单位为 M tokens（百万 token）。
import { isGroupTestableSchemaProbe } from "./group_test.ts";
import type { ReportData } from "./report.ts";
import { probeSkipReason } from "./runner.ts";
import type { SuiteOptions } from "./suite.ts";
import { PROTOCOLS, type ModelPricing, type Probe, type Protocol, type ResponseIR, type Target } from "./types.ts";
import { isObj } from "./util.ts";

export const TOKENS_PER_MILLION = 1_000_000;
const MAX_PRICE_PER_M = 100_000;
const PRICING_FIELDS = ["prompt", "completions", "cache_read", "cache_write"] as const;

export interface TokenBucket {
  prompt: number;
  completions: number;
  cache_read: number;
  cache_write: number;
}

export interface TokenEstimateRange {
  low: TokenBucket;
  expected: TokenBucket;
  high: TokenBucket;
}

export interface CostBreakdown {
  prompt_usd: number;
  completions_usd: number;
  cache_read_usd: number;
  cache_write_usd: number;
  total_usd: number;
}

export interface UsdEstimateRange {
  low: CostBreakdown;
  expected: CostBreakdown;
  high: CostBreakdown;
}

export interface RouteCostEstimate {
  phase: "target" | "baseline";
  target: string;
  protocol: Protocol;
  model?: string;
  runs: number;
  requests_expected: number;
  pricing?: ModelPricing;
  priced: boolean;
  tokens: TokenEstimateRange;
  usd?: UsdEstimateRange;
}

export interface SuiteCostEstimate {
  selfcheck: boolean;
  priced_routes: number;
  unpriced_routes: number;
  tokens: TokenEstimateRange;
  usd: UsdEstimateRange;
  target_usd: UsdEstimateRange;
  baseline_usd: UsdEstimateRange;
  routes: RouteCostEstimate[];
}

export interface CliCostEstimate {
  selfcheck: false;
  scenario: string;
  target: string;
  protocol: Protocol;
  model?: string;
  priced: boolean;
  pricing?: ModelPricing;
  tokens: TokenEstimateRange;
  usd?: UsdEstimateRange;
}

export interface RouteActualCost {
  target: string;
  protocol: Protocol;
  model?: string;
  pricing?: ModelPricing;
  priced: boolean;
  tokens: TokenBucket;
  usd?: CostBreakdown;
}

export interface ActualCostSummary {
  priced_routes: number;
  unpriced_routes: number;
  tokens: TokenBucket;
  usd: CostBreakdown;
  routes: RouteActualCost[];
}

export function emptyTokenBucket(): TokenBucket {
  return { prompt: 0, completions: 0, cache_read: 0, cache_write: 0 };
}

export function emptyCostBreakdown(): CostBreakdown {
  return { prompt_usd: 0, completions_usd: 0, cache_read_usd: 0, cache_write_usd: 0, total_usd: 0 };
}

function addTokens(acc: TokenBucket, add: TokenBucket): TokenBucket {
  acc.prompt += add.prompt;
  acc.completions += add.completions;
  acc.cache_read += add.cache_read;
  acc.cache_write += add.cache_write;
  return acc;
}

function addCost(acc: CostBreakdown, add: CostBreakdown): CostBreakdown {
  acc.prompt_usd += add.prompt_usd;
  acc.completions_usd += add.completions_usd;
  acc.cache_read_usd += add.cache_read_usd;
  acc.cache_write_usd += add.cache_write_usd;
  acc.total_usd += add.total_usd;
  return acc;
}

function zeroTokenRange(): TokenEstimateRange {
  return { low: emptyTokenBucket(), expected: emptyTokenBucket(), high: emptyTokenBucket() };
}

function zeroUsdRange(): UsdEstimateRange {
  return { low: emptyCostBreakdown(), expected: emptyCostBreakdown(), high: emptyCostBreakdown() };
}

function toValidPrice(value: unknown): number | undefined {
  if (value === "" || value === null || value === undefined || typeof value === "boolean") return undefined;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE_PER_M) return undefined;
  return n;
}

export function sanitizePricing(raw: unknown): ModelPricing | undefined {
  if (!isObj(raw)) return undefined;
  const out: ModelPricing = {};
  for (const field of PRICING_FIELDS) {
    const n = toValidPrice(raw[field]);
    if (n !== undefined) out[field] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

export function sanitizeTargetPricing(raw: unknown): Partial<Record<Protocol, ModelPricing>> | undefined {
  if (!isObj(raw)) return undefined;
  const out: Partial<Record<Protocol, ModelPricing>> = {};
  for (const proto of PROTOCOLS) {
    const cleaned = sanitizePricing(raw[proto]);
    if (cleaned) out[proto] = cleaned;
  }
  return Object.keys(out).length ? out : undefined;
}

export function hasPricing(p?: ModelPricing): boolean {
  if (!p) return false;
  return PRICING_FIELDS.some((field) => {
    const v = p[field];
    return typeof v === "number" && Number.isFinite(v) && v >= 0;
  });
}

export function computeUsd(tokens: TokenBucket, pricing: ModelPricing): CostBreakdown {
  const promptRate = toValidPrice(pricing.prompt) ?? 0;
  const completionsRate = toValidPrice(pricing.completions) ?? 0;
  // 显式填 0 才按 $0/M 算；未填时回落到 prompt 单价，避免静默漏计缓存类 token
  const cacheReadRate = toValidPrice(pricing.cache_read) ?? promptRate;
  const cacheWriteRate = toValidPrice(pricing.cache_write) ?? promptRate;
  const prompt_usd = (tokens.prompt * promptRate) / TOKENS_PER_MILLION;
  const completions_usd = (tokens.completions * completionsRate) / TOKENS_PER_MILLION;
  const cache_read_usd = (tokens.cache_read * cacheReadRate) / TOKENS_PER_MILLION;
  const cache_write_usd = (tokens.cache_write * cacheWriteRate) / TOKENS_PER_MILLION;
  return {
    prompt_usd,
    completions_usd,
    cache_read_usd,
    cache_write_usd,
    total_usd: prompt_usd + completions_usd + cache_read_usd + cache_write_usd,
  };
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.0001) return "< $0.0001";
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatMTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0 M tokens";
  if (tokens < 100) return `${Math.round(tokens)} tokens`;
  const m = tokens / TOKENS_PER_MILLION;
  if (m < 1) return `${m.toFixed(4)} M tokens`;
  return `${m.toFixed(2)} M tokens`;
}

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 0.75 + other / 3.8);
}

function looksLikeBase64(s: string): boolean {
  return s.length > 400 && /^[A-Za-z0-9+/=\r\n]+$/.test(s.slice(0, 256));
}

function estimateValueTokens(value: unknown, keyHint?: string): number {
  if (typeof value === "string") {
    if (looksLikeBase64(value) || value.startsWith("data:image/") || value.startsWith("data:application/pdf")) {
      return value.includes("pdf") || keyHint === "document" ? 1200 : 800;
    }
    return estimateTextTokens(value);
  }
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) total += estimateValueTokens(item, keyHint);
    return total;
  }
  if (isObj(value)) {
    // 附件对象 / 内联 base64 block（图片 ~800 tokens，PDF/文档 ~1200 tokens）
    if (typeof value.data === "string" && value.data.length > 200) {
      return value.kind === "document" || value.media_type === "application/pdf" ? 1200 : 800;
    }
    let total = 0;
    for (const [k, v] of Object.entries(value)) {
      total += 2 + estimateValueTokens(v, k);
    }
    return total;
  }
  return value === undefined || value === null ? 0 : 1;
}

function detectCacheableTokens(probe: Probe, protocol: Protocol): number {
  if (probe.request?.cache_system) {
    const sysTokens = probe.request.system ? estimateTextTokens(probe.request.system) : 0;
    const toolsTokens = probe.request.tools?.length ? estimateValueTokens(probe.request.tools) : 0;
    return sysTokens + toolsTokens;
  }
  const rawBody = probe.raw?.body;
  const extraBody = probe.extra?.[protocol];
  const serialized = `${rawBody ? JSON.stringify(rawBody) : ""}${extraBody ? JSON.stringify(extraBody) : ""}`;
  if (!serialized.includes("cache_control")) return 0;
  if (rawBody && isObj(rawBody)) {
    let cached = 0;
    if (rawBody.system !== undefined && JSON.stringify(rawBody.system).includes("cache_control")) {
      cached += estimateValueTokens(rawBody.system);
    }
    if (Array.isArray(rawBody.tools) && JSON.stringify(rawBody.tools).includes("cache_control")) {
      cached += estimateValueTokens(rawBody.tools);
    }
    if (cached > 0) return cached;
  }
  return probe.request?.system ? estimateTextTokens(probe.request.system) : 0;
}

function accumulateMultiTurn(
  target: TokenBucket,
  baseIn: number,
  cacheable: number,
  perOut: number,
  turns: number,
  samples: number,
): void {
  const cappedCache = Math.min(baseIn, Math.max(0, cacheable));
  for (let s = 0; s < samples; s++) {
    for (let t = 0; t < turns; t++) {
      const turnIn = baseIn + t * (perOut + 120);
      if (cappedCache > 0 && s === 0 && t === 0) {
        target.cache_write += cappedCache;
        target.prompt += Math.max(0, turnIn - cappedCache);
      } else if (cappedCache > 0) {
        target.cache_read += cappedCache;
        target.prompt += Math.max(0, turnIn - cappedCache);
      } else {
        target.prompt += turnIn;
      }
      target.completions += perOut;
    }
  }
}

export function estimateProbeTokens(
  probe: Probe,
  protocol: Protocol,
  opts?: { batched?: boolean },
): TokenEstimateRange & { requests_expected: number } {
  const out = zeroTokenRange();
  if (probe.http || probe.auth === "invalid" || probe.cost === "zero") {
    const highFallback = probe.http ? 0 : 120;
    if (highFallback > 0) {
      out.high.prompt = highFallback;
      out.high.completions = Math.min(probe.request?.max_tokens ?? 32, 32);
    }
    return { ...out, requests_expected: 1 };
  }

  const basePayload = probe.raw?.body ?? probe.request;
  const extraTokens = probe.extra?.[protocol] ? estimateValueTokens(probe.extra[protocol]) : 0;
  const rawBase = Math.max(20, estimateValueTokens(basePayload) + extraTokens);
  // group_test 合并多条 schema 探针共同发出，若全部通过可分摊共用上下文开销
  const baseIn = opts?.batched ? Math.max(25, Math.round(rawBase * 0.25)) : rawBase;
  const rawCap = probe.request?.max_tokens;
  const cap = typeof rawCap === "number" && Number.isFinite(rawCap) ? rawCap : 1024;
  const hasToolsOrSchema = !!(probe.request?.tools?.length || probe.request?.raw_tools?.[protocol]?.length || probe.request?.response_format);
  const hasReasoning = !!(probe.request?.reasoning && probe.request.reasoning.mode !== "off");
  const budget = probe.request?.reasoning?.budget;

  const outExpectedBase = hasReasoning
    ? Math.max(200, Math.round((budget ?? cap) * 0.5))
    : hasToolsOrSchema
      ? 160
      : 120;
  const outExpected = cap <= 0 ? 0 : cap <= 64 ? Math.min(cap, Math.max(8, Math.round(cap * 0.6))) : Math.min(cap, outExpectedBase);
  const outLowFinal = Math.min(outExpected, Math.max(0, Math.round(outExpected * 0.5)));
  const outHigh = Math.min(cap, Math.max(outExpected, Math.min(cap, Math.max(outExpected * 2, Math.round(cap * 0.85)))));

  const maxTurns = probe.agent ? (probe.agent.max_turns ?? 8) : probe.followup ? 2 : 1;
  const turnsLow = probe.agent ? Math.max(1, probe.expect?.turns_min ?? 2) : maxTurns;
  const turnsExpected = probe.agent ? Math.min(maxTurns, Math.max(probe.expect?.turns_min ?? 2, Math.min(3, maxTurns))) : maxTurns;
  const turnsHigh = maxTurns;

  const samples = Math.max(1, probe.samples ?? 1);
  const cacheable = detectCacheableTokens(probe, protocol);

  if (probe.limit) {
    const span = Math.max(2, probe.limit.max - probe.limit.min + 1);
    const trialsExpected = Math.min(18, Math.ceil(Math.log2(span)) + 2);
    const trialsLow = 3;
    const trialsHigh = trialsExpected + 4;
    accumulateMultiTurn(out.low, baseIn, cacheable, outLowFinal, 1, trialsLow);
    accumulateMultiTurn(out.expected, baseIn, cacheable, outExpected, 1, trialsExpected);
    accumulateMultiTurn(out.high, baseIn, cacheable, outHigh, 1, trialsHigh);
    return { ...out, requests_expected: trialsExpected };
  }

  accumulateMultiTurn(out.low, baseIn, cacheable, outLowFinal, turnsLow, samples);
  accumulateMultiTurn(out.expected, baseIn, cacheable, outExpected, turnsExpected, samples);
  accumulateMultiTurn(out.high, baseIn, cacheable, outHigh, turnsHigh, samples);

  if (probe.twin) {
    accumulateMultiTurn(out.low, baseIn, cacheable, outLowFinal, 1, 1);
    accumulateMultiTurn(out.expected, baseIn, cacheable, outExpected, 1, 1);
    accumulateMultiTurn(out.high, baseIn, cacheable, outHigh, 1, 1);
  }

  const requests_expected = samples * turnsExpected + (probe.twin ? 1 : 0);
  return { ...out, requests_expected };
}

function computeUsdRange(tokens: TokenEstimateRange, pricing: ModelPricing): UsdEstimateRange {
  return {
    low: computeUsd(tokens.low, pricing),
    expected: computeUsd(tokens.expected, pricing),
    high: computeUsd(tokens.high, pricing),
  };
}

export function estimateSuiteCost(job: SuiteOptions, selfcheck: boolean): SuiteCostEstimate {
  const routes: RouteCostEstimate[] = [];
  const totalTokens = zeroTokenRange();
  const totalUsd = zeroUsdRange();
  const targetUsd = zeroUsdRange();
  const baselineUsd = zeroUsdRange();

  const liveBaseline = !selfcheck && job.baseline && "target" in job.baseline ? job.baseline.target : undefined;
  const phases: { phase: "target" | "baseline"; name: string }[] = [
    ...(liveBaseline ? [{ phase: "baseline" as const, name: liveBaseline }] : []),
    ...job.targetNames.map((name) => ({ phase: "target" as const, name })),
  ];

  let priced_routes = 0;
  let unpriced_routes = 0;

  for (const { phase, name } of phases) {
    const target = job.targets[name];
    if (!target) continue;
    for (const protocol of job.protocols) {
      const pricing = selfcheck ? undefined : sanitizePricing(target.pricing?.[protocol]);
      const priced = !selfcheck && hasPricing(pricing);
      const routeTokens = zeroTokenRange();
      let runs = 0;
      let requests_expected = 0;

      for (const probe of job.probes) {
        if (!probe.protocols.includes(protocol)) continue;
        if (probeSkipReason(probe, target, protocol)) continue;
        runs++;
        const batched = !!job.groupTest && isGroupTestableSchemaProbe(probe);
        const est = estimateProbeTokens(probe, protocol, { batched });
        requests_expected += est.requests_expected;
        addTokens(routeTokens.low, est.low);
        addTokens(routeTokens.expected, est.expected);
        addTokens(routeTokens.high, est.high);
      }

      if (runs === 0) continue;

      addTokens(totalTokens.low, routeTokens.low);
      addTokens(totalTokens.expected, routeTokens.expected);
      addTokens(totalTokens.high, routeTokens.high);

      let usd: UsdEstimateRange | undefined;
      if (selfcheck) {
        usd = zeroUsdRange();
      } else if (priced && pricing) {
        priced_routes++;
        usd = computeUsdRange(routeTokens, pricing);
        addCost(totalUsd.low, usd.low);
        addCost(totalUsd.expected, usd.expected);
        addCost(totalUsd.high, usd.high);
        const bucket = phase === "baseline" ? baselineUsd : targetUsd;
        addCost(bucket.low, usd.low);
        addCost(bucket.expected, usd.expected);
        addCost(bucket.high, usd.high);
      } else {
        unpriced_routes++;
      }

      routes.push({
        phase,
        target: name,
        protocol,
        model: target.models?.[protocol],
        runs,
        requests_expected,
        ...(pricing ? { pricing } : {}),
        priced,
        tokens: routeTokens,
        ...(usd ? { usd } : {}),
      });
    }
  }

  return {
    selfcheck,
    priced_routes,
    unpriced_routes,
    tokens: totalTokens,
    usd: totalUsd,
    target_usd: targetUsd,
    baseline_usd: baselineUsd,
    routes,
  };
}

export function estimateCliEvalCost(scenario: string, target: Target, protocol: Protocol): CliCostEstimate {
  const isMultiTurn = scenario === "multi-turn-session";
  const expected: TokenBucket = isMultiTurn
    ? { prompt: 60_000, completions: 4_000, cache_read: 45_000, cache_write: 15_000 }
    : { prompt: 25_000, completions: 2_000, cache_read: 20_000, cache_write: 10_000 };
  const scale = (k: number): TokenBucket => ({
    prompt: Math.round(expected.prompt * k),
    completions: Math.round(expected.completions * k),
    cache_read: Math.round(expected.cache_read * k),
    cache_write: Math.round(expected.cache_write * k),
  });
  const tokens: TokenEstimateRange = { low: scale(0.5), expected, high: scale(2.5) };
  const pricing = sanitizePricing(target.pricing?.[protocol]);
  const priced = hasPricing(pricing);
  const usd = priced && pricing ? computeUsdRange(tokens, pricing) : undefined;
  return {
    selfcheck: false,
    scenario,
    target: target.name,
    protocol,
    model: target.models?.[protocol],
    priced,
    ...(pricing ? { pricing } : {}),
    tokens,
    ...(usd ? { usd } : {}),
  };
}

function addIrTokens(acc: TokenBucket, ir: ResponseIR | undefined): void {
  const m = ir?.metrics;
  if (!m) return;
  const cacheRead = Math.max(0, m.cached ?? 0);
  const cacheWrite = Math.max(0, m.cache_write ?? 0);
  const totalIn = Math.max(0, (m.input ?? 0) + (m.tool_input ?? 0));
  const prompt = Math.max(0, totalIn - cacheRead - cacheWrite);
  const completions = Math.max(0, m.output ?? 0);
  acc.prompt += prompt;
  acc.completions += completions;
  acc.cache_read += cacheRead;
  acc.cache_write += cacheWrite;
}

export function calculateActualCost(data: Pick<ReportData, "runs" | "meta">): ActualCostSummary {
  const seenBatch = new Set<string>();
  const routeTokens = new Map<string, { target: string; protocol: Protocol; model?: string; tokens: TokenBucket }>();

  for (const r of data.runs ?? []) {
    if (r.skipped) continue;
    if (r.batch && !r.batch.bisected) {
      const bk = `${r.target}|${r.protocol}|${r.batch.id}`;
      if (seenBatch.has(bk)) continue;
      seenBatch.add(bk);
    }
    const key = `${r.target}\0${r.protocol}`;
    let entry = routeTokens.get(key);
    if (!entry) {
      entry = {
        target: r.target,
        protocol: r.protocol,
        model: r.model ?? data.meta?.target_models?.[r.target]?.[r.protocol],
        tokens: emptyTokenBucket(),
      };
      routeTokens.set(key, entry);
    } else if (!entry.model && r.model) {
      entry.model = r.model;
    }

    for (const t of r.turns ?? []) addIrTokens(entry.tokens, t.ir);
    if (r.twin) addIrTokens(entry.tokens, r.twin.ir);
    for (const s of r.samples ?? []) {
      for (const ir of s.ir) addIrTokens(entry.tokens, ir);
    }
  }

  const routes: RouteActualCost[] = [];
  const totals = emptyTokenBucket();
  const usdTotals = emptyCostBreakdown();
  let priced_routes = 0;
  let unpriced_routes = 0;

  for (const { target, protocol, model, tokens } of routeTokens.values()) {
    addTokens(totals, tokens);
    const pricing = sanitizePricing(data.meta?.target_pricing?.[target]?.[protocol]);
    const priced = hasPricing(pricing);
    let usd: CostBreakdown | undefined;
    if (priced && pricing) {
      priced_routes++;
      usd = computeUsd(tokens, pricing);
      addCost(usdTotals, usd);
    } else {
      unpriced_routes++;
    }
    routes.push({
      target,
      protocol,
      ...(model ? { model } : {}),
      ...(pricing ? { pricing } : {}),
      priced,
      tokens,
      ...(usd ? { usd } : {}),
    });
  }

  return { priced_routes, unpriced_routes, tokens: totals, usd: usdTotals, routes };
}
