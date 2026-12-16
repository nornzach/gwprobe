// 来源档案与归属判定。
//
// 档案（profiles/*.yaml）是"某个来源应该长什么样"的声明式规则集：每条规则 = 一个信号 + 一个比较 + 权重。
// 判定只做一件事：把目标的特征向量（signals.ts）对每个档案打分，给出排序、命中/不符/缺失的证据，
// 以及 "是不是 Claude / 来自 Anthropic 官方还是 Bedrock/Vertex/Azure" 这类问题的置信度。
//
// 诚实性约束：
//   - 规则有 verified 标记。来自文档、没有实测过的规则 verified:false，报告里会单独标出"未经实测的依据"。
//   - 缺失（没测到）不等于不符：覆盖率（coverage）与支持度（support）分开给，避免"什么都没测"也得高分。
//   - decisive 规则不符 = 直接排除该档案（例如响应里出现了另一家云才有的头）。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { normalizeMessage, type FeatureEvidence, type FeatureVector } from "./signals.ts";
import { isObj } from "./util.ts";

export type Op = "eq" | "ne" | "in" | "regex" | "present" | "absent" | "contains" | "gt" | "ge" | "lt" | "le" | "between";

export interface Rule {
  id?: string;
  /** 信号 id；`*.hdr.x-amzn-requestid` 里的 * 匹配任意协议 */
  signal: string;
  op: Op;
  value?: unknown;
  weight?: number;
  /** 不符即排除该档案；符合则额外加权 */
  decisive?: boolean;
  /** 多个观测值时：any（默认，任一满足）或 all */
  mode?: "any" | "all";
  /** 为什么这条规则成立 */
  why?: string;
  source?: string;
  /** 是否经过对真实服务的实测；缺省 false */
  verified?: boolean;
}

export interface Profile {
  id: string;
  title: string;
  /** 部署面：anthropic-1p / aws-bedrock / gcp-vertex / azure-foundry / openai / azure-openai / … */
  family: string;
  /** 模型家族：claude / gpt / gemini / deepseek … 用于回答"是不是 Claude" */
  model_family?: string;
  /** 这个档案整体是否来自实测（profile-from-run 生成的为 true） */
  verified?: boolean;
  /** upstream：模型/云来源（默认）；gateway：中间层（LiteLLM / new-api …），两层分开判定 */
  layer?: "upstream" | "gateway";
  notes?: string;
  rules: Rule[];
  file?: string;
}

export function loadProfiles(dirs: string[]): Profile[] {
  const out: Profile[] = [];
  const seen = new Set<string>();
  const visit = (p: string) => {
    if (!existsSync(p)) return;
    if (statSync(p).isDirectory()) {
      for (const n of readdirSync(p).sort()) visit(join(p, n));
      return;
    }
    if (!/\.ya?ml$/.test(p)) return;
    const raw = parse(readFileSync(p, "utf8"));
    const list = Array.isArray(raw?.profiles) ? raw.profiles : isObj(raw) && raw.id ? [raw] : [];
    for (const pr of list) {
      if (!pr.id || !Array.isArray(pr.rules)) throw new Error(`${p}: profile needs id and rules`);
      if (seen.has(pr.id)) throw new Error(`${p}: duplicate profile id ${pr.id}`);
      seen.add(pr.id);
      out.push({ family: pr.id, title: pr.id, ...pr, file: p });
    }
  };
  for (const d of dirs) visit(d);
  return out;
}

// ---------- 规则求值 ----------

const flat = (evs: FeatureEvidence[]): unknown[] => evs.map((e) => e.value as unknown);

/** 自定义比较算子（包的 plugin.mjs 可以 registerOp） */
export const OPS: Record<string, (observed: unknown, expected: unknown) => boolean> = {
  eq: (o, e) => JSON.stringify(o) === JSON.stringify(e),
  ne: (o, e) => JSON.stringify(o) !== JSON.stringify(e),
  in: (o, e) => Array.isArray(e) && e.some((x) => JSON.stringify(x) === JSON.stringify(o)),
  regex: (o, e) => typeof o === "string" && new RegExp(String(e)).test(o),
  contains: (o, e) => (Array.isArray(o) ? o.includes(e) : typeof o === "string" && o.includes(String(e))),
  gt: (o, e) => typeof o === "number" && o > Number(e),
  ge: (o, e) => typeof o === "number" && o >= Number(e),
  lt: (o, e) => typeof o === "number" && o < Number(e),
  le: (o, e) => typeof o === "number" && o <= Number(e),
  between: (o, e) => typeof o === "number" && Array.isArray(e) && o >= Number(e[0]) && o <= Number(e[1]),
};
export function registerOp(name: string, fn: (o: unknown, e: unknown) => boolean): void {
  OPS[name] = fn;
}

function lookup(fv: FeatureVector, signal: string): FeatureEvidence[] {
  if (!signal.startsWith("*.")) return fv.get(signal) ?? [];
  const suffix = signal.slice(1); // ".hdr.x"
  return [...fv.entries()].filter(([k]) => k.endsWith(suffix) && k.length > suffix.length).flatMap(([, v]) => v);
}

export interface RuleHit {
  rule: Rule;
  observed: unknown[];
  probes: string[];
}
export type RuleStatus = { status: "match" | "mismatch" | "missing"; hit: RuleHit };

export function evalRule(rule: Rule, fv: FeatureVector): RuleStatus {
  const evs = lookup(fv, rule.signal);
  const hit = (observed: unknown[] = [], probes: string[] = []): RuleHit => ({ rule, observed, probes });
  const opFn = OPS[rule.op];
  if (!opFn && rule.op !== "present" && rule.op !== "absent") return { status: "missing", hit: hit() };

  // present / absent 针对响应头：还要看 hdr.names（不在"值得记录"清单里的头只出现在名字集合里）
  const hdr = /^(.*)\.hdr\.(.+)$/.exec(rule.signal);
  const headerSeen = (): { seen: boolean; measured: boolean; seenProbes: string[] } => {
    if (!hdr) return { seen: evs.length > 0, measured: false, seenProbes: [] };
    const protocols = hdr[1] === "*" ? [...new Set([...fv.keys()].map((k) => k.split(".")[0]!))] : [hdr[1]!];
    let measured = false;
    let seen = evs.length > 0;
    const seenProbes: string[] = [];
    for (const p of protocols) {
      const names = fv.get(`${p}.hdr.names`);
      if (names) {
        measured = true;
        for (const n of names) {
          if (Array.isArray(n.value) && (n.value as string[]).includes(hdr[2]!.toLowerCase())) {
            seen = true;
            seenProbes.push(...n.probes);
          }
        }
      }
    }
    return { seen, measured, seenProbes: [...new Set(seenProbes)] };
  };

  if (rule.op === "present") {
    const { seen, measured, seenProbes } = headerSeen();
    const obsVals = evs.length ? evs.map((e) => e.value) : (seen && hdr ? [hdr[2]!.toLowerCase()] : []);
    const obsProbes = evs.length ? evs.flatMap((e) => e.probes) : seenProbes;
    return seen ? { status: "match", hit: hit(obsVals, obsProbes) } : { status: hdr && measured ? "mismatch" : "missing", hit: hit() };
  }
  if (rule.op === "absent") {
    const { seen, measured, seenProbes } = headerSeen();
    if (hdr) {
      if (!measured) return { status: "missing", hit: hit() };
      const obsVals = evs.length ? evs.map((e) => e.value) : (seen ? [hdr[2]!.toLowerCase()] : []);
      const obsProbes = evs.length ? evs.flatMap((e) => e.probes) : seenProbes;
      return seen ? { status: "mismatch", hit: hit(obsVals, obsProbes) } : { status: "match", hit: hit() };
    }
    return evs.length ? { status: "mismatch", hit: hit(evs.map((e) => e.value), evs.flatMap((e) => e.probes)) } : { status: "missing", hit: hit() };
  }
  if (!evs.length) return { status: "missing", hit: hit() };
  const rawValues = flat(evs);
  const normErr = rule.op === "contains" && (rule.signal.includes(".err.message.") || rule.signal.endsWith(".reject_message"));
  const values = normErr ? rawValues.map((v) => (typeof v === "string" ? normalizeMessage(v) : v)) : rawValues;
  const expected = normErr && typeof rule.value === "string" ? normalizeMessage(rule.value) : rule.value;
  const probes = [...new Set(evs.flatMap((e) => e.probes))];
  const results = values.map((v) => opFn!(v, expected));
  const ok = rule.mode === "all" ? results.every(Boolean) : results.some(Boolean);
  return { status: ok ? "match" : "mismatch", hit: hit(rawValues, probes) };
}

// ---------- 归属 ----------

export interface ProfileScore {
  profile: Profile;
  matched: RuleHit[];
  mismatched: RuleHit[];
  missing: Rule[];
  w_matched: number;
  w_mismatched: number;
  w_missing: number;
  /** 已测规则里符合的权重占比 */
  support: number;
  /** 已测规则的权重占全部规则权重的比例 */
  coverage: number;
  score: number;
  excluded?: string;
  /** 符合的规则里有多少是未经实测的（来自文档） */
  unverified_matched: number;
}

export interface BehavioralHint {
  id: string;
  title: string;
  signals: string[];
  weight: number;
}

export interface Attribution {
  ranked: ProfileScore[];
  /** 通过门槛（支持度、覆盖率、命中权重）的最佳档案；没有就是 undefined——"不认识这个来源"也是一种结论 */
  best?: ProfileScore;
  /** 即使没过门槛，得分最高的档案（供人参考，不要当结论） */
  closest?: ProfileScore;
  confidence: "high" | "medium" | "low" | "none";
  /** 按模型家族聚合后的最佳得分，回答"是不是 Claude" */
  by_model_family: { model_family: string; best_profile: string; score: number; support: number }[];
  /** 响应头被剥离时，仅凭非响应头行为特征命中的中间层线索 */
  behavioral_hints?: BehavioralHint[];
  notes: string[];
}

const W = (r: Rule) => r.weight ?? 1;

export function scoreProfile(profile: Profile, fv: FeatureVector): ProfileScore {
  const matched: RuleHit[] = [];
  const mismatched: RuleHit[] = [];
  const missing: Rule[] = [];
  let excluded: string | undefined;
  for (const rule of profile.rules) {
    const r = evalRule(rule, fv);
    if (r.status === "match") matched.push(r.hit);
    else if (r.status === "mismatch") {
      mismatched.push(r.hit);
      if (rule.decisive && !excluded) excluded = `${rule.id ?? rule.signal} ${rule.op} ${JSON.stringify(rule.value)}: observed ${JSON.stringify(r.hit.observed).slice(0, 120)}`;
    } else missing.push(rule);
  }
  const sum = (xs: { rule: Rule }[]) => xs.reduce((n, h) => n + W(h.rule) * (h.rule.decisive ? 2 : 1), 0);
  const wm = sum(matched);
  const wx = sum(mismatched);
  const wu = missing.reduce((n, r) => n + W(r) * (r.decisive ? 2 : 1), 0);
  const tested = wm + wx;
  return {
    profile,
    matched,
    mismatched,
    missing,
    w_matched: wm,
    w_mismatched: wx,
    w_missing: wu,
    support: tested ? wm / tested : 0,
    coverage: tested + wu ? tested / (tested + wu) : 0,
    score: wm - 1.5 * wx,
    excluded,
    unverified_matched: matched.filter((h) => !h.rule.verified).length,
  };
}

/** 命名一个来源所需的最低证据：证据太少或大量不符，就不该给出"这是 X" */
export const MIN_SUPPORT = 0.6;
export const MIN_COVERAGE = 0.25;
export const MIN_MATCHED_WEIGHT = 4;

export function attribute(profiles: Profile[], fv: FeatureVector, layer: "upstream" | "gateway" = "upstream"): Attribution {
  const ranked = profiles
    .filter((p) => (p.layer ?? "upstream") === layer)
    .map((p) => scoreProfile(p, fv))
    .sort((a, b) => Number(!!a.excluded) - Number(!!b.excluded) || b.score - a.score);
  const live = ranked.filter((r) => !r.excluded && r.w_matched > 0);
  const passes = (r: ProfileScore) => r.support >= MIN_SUPPORT && r.coverage >= MIN_COVERAGE && r.w_matched >= MIN_MATCHED_WEIGHT;
  // best：通过门槛的里面得分最高的；closest：没有通过时给人参考的"最接近"——按 支持度×命中权重 选，避免挑一个只测了一条规则的档案
  const best = live.find(passes);
  const closest = best ?? [...live].sort((a, b) => b.support * b.w_matched - a.support * a.w_matched)[0];
  const second = live.find((r) => r !== best);
  const notes: string[] = [];
  let confidence: Attribution["confidence"] = "none";
  const behavioral_hints: BehavioralHint[] = [];
  if (layer === "gateway" && !best) {
    for (const r of ranked) {
      if (r.excluded) continue;
      const nonHdrMatched = r.matched.filter((m) => !m.rule.signal.includes(".hdr.") && !(m.rule.op === "present" && m.rule.signal.includes(".hdr.")));
      const matchedWeight = nonHdrMatched.reduce((n, m) => n + W(m.rule) * (m.rule.decisive ? 2 : 1), 0);
      const onlyHdrMismatched = r.mismatched.length > 0 && r.mismatched.every((m) => m.rule.signal.includes(".hdr.") && m.rule.op === "present");
      if (nonHdrMatched.length >= 1 && matchedWeight >= 4 && onlyHdrMismatched) {
        const sigs = nonHdrMatched.map((m) => `${m.rule.signal}=${JSON.stringify(m.rule.value)}`);
        behavioral_hints.push({ id: r.profile.id, title: r.profile.title, signals: sigs, weight: matchedWeight });
        notes.push(`响应头缺失（可能被反代/CDN 剥离），但命中了 ${r.profile.id} 的行为特征（${sigs.join(", ")}），疑似经由该中间层。`);
      }
    }
  }
  if (closest && !best && !behavioral_hints.length) notes.push(`没有已知档案达到命名门槛（支持度 ≥ ${MIN_SUPPORT * 100}%、覆盖率 ≥ ${MIN_COVERAGE * 100}%、命中权重 ≥ ${MIN_MATCHED_WEIGHT}）。最接近的是 ${closest.profile.id}（支持度 ${(closest.support * 100).toFixed(0)}%，覆盖率 ${(closest.coverage * 100).toFixed(0)}%），只供参考。`);
  if (best) {
    const margin = best.score - (second?.score ?? 0);
    if (best.support >= 0.9 && best.w_matched >= 10 && margin >= 5) confidence = "high";
    else if (best.support >= 0.75 && best.w_matched >= 5 && margin >= 2) confidence = "medium";
    else confidence = "low";
    if (best.unverified_matched === best.matched.length && best.matched.length) notes.push("命中的规则全部来自文档、未经实测：这是假设，不是结论。用真实服务跑一次并执行 profile-from-run 才能把它们变成实测依据。");
    if (second && margin < 2) notes.push(`与 ${second.profile.id} 难以区分（分差 ${margin.toFixed(1)}）：缺少能区分两者的探针结果。`);
  } else if (!closest && !behavioral_hints.length) notes.push("没有任何已知档案得到支持：可能是新的来源，或者探针覆盖不足。");
  const fam = new Map<string, ProfileScore>();
  for (const r of ranked) {
    const f = r.profile.model_family;
    if (!f || r.excluded || r.w_matched <= 0 || r.score <= 0) continue;
    const cur = fam.get(f);
    if (!cur || r.score > cur.score) fam.set(f, r);
  }
  return {
    ranked,
    best,
    closest,
    confidence,
    by_model_family: [...fam.entries()].map(([model_family, r]) => ({ model_family, best_profile: r.profile.id, score: r.score, support: r.support })).sort((a, b) => b.score - a.score),
    ...(behavioral_hints.length ? { behavioral_hints } : {}),
    notes,
  };
}

/** 从用户填写的 model ID 自动推断其声称的模型家族，用于换芯/冒充校验 */
export function inferModelFamily(model: string): string | undefined {
  const m = model.trim().toLowerCase().replace(/^[^/]+\//, "");
  if (/^(anthropic\.)?claude/.test(m)) return "claude";
  if (/^(gpt-|o[134]($|[-_])|chatgpt)/.test(m)) return "openai";
  if (/^gemini/.test(m)) return "gemini";
  if (/^deepseek/.test(m)) return "deepseek";
  if (/^qwen/.test(m)) return "qwen";
  return undefined;
}

/** 目标声明的来源与归属结果是否一致 */
export function checkClaim(claim: { family?: string; model_family?: string } | undefined, a: Attribution): string[] {
  if (!claim || !a.best) return [];
  const out: string[] = [];
  if (claim.family && a.best.profile.family !== claim.family) {
    out.push(`声明来源是 ${claim.family}，但证据最支持 ${a.best.profile.family}（${a.best.profile.id}，置信度 ${a.confidence}）`);
  }
  if (claim.model_family) {
    const top = a.by_model_family[0];
    if (top && top.model_family !== claim.model_family) out.push(`声明模型家族是 ${claim.model_family}，但证据最支持 ${top.model_family}`);
    else if (!top) out.push(`声明模型家族是 ${claim.model_family}，没有可用的模型家族证据`);
  }
  return out;
}

/** 可写进 results.json 的精简版归属结果（不带整份档案规则） */
export interface AttributionSummary {
  confidence: Attribution["confidence"];
  closest?: { id: string; support: number; coverage: number };
  best?: { id: string; title: string; family: string; model_family?: string; score: number; support: number; coverage: number; unverified_matched: number; matched: { signal: string; op: string; value: unknown; observed: unknown[]; probes: string[]; weight: number; verified: boolean; why?: string }[]; mismatched: { signal: string; op: string; value: unknown; observed: unknown[]; probes: string[]; weight: number; why?: string }[] };
  ranked: { id: string; family: string; score: number; support: number; coverage: number; excluded?: string }[];
  by_model_family: Attribution["by_model_family"];
  behavioral_hints?: BehavioralHint[];
  notes: string[];
  claim_issues: string[];
}

export function summarizeAttribution(a: Attribution, claim?: { family?: string; model_family?: string }): AttributionSummary {
  const b = a.best;
  const fmt = (h: RuleHit) => ({ signal: h.rule.signal, op: h.rule.op, value: h.rule.value, observed: h.observed.slice(0, 3), probes: h.probes.slice(0, 8), weight: h.rule.weight ?? 1, verified: !!h.rule.verified, why: h.rule.why });
  return {
    confidence: a.confidence,
    closest: a.closest && !b ? { id: a.closest.profile.id, support: a.closest.support, coverage: a.closest.coverage } : undefined,
    best: b && {
      id: b.profile.id,
      title: b.profile.title,
      family: b.profile.family,
      model_family: b.profile.model_family,
      score: b.score,
      support: b.support,
      coverage: b.coverage,
      unverified_matched: b.unverified_matched,
      matched: b.matched.map(fmt),
      mismatched: b.mismatched.map(fmt),
    },
    ranked: a.ranked.slice(0, 8).map((r) => ({ id: r.profile.id, family: r.profile.family, score: r.score, support: r.support, coverage: r.coverage, excluded: r.excluded })),
    by_model_family: a.by_model_family,
    ...(a.behavioral_hints?.length ? { behavioral_hints: a.behavioral_hints } : {}),
    notes: a.notes,
    claim_issues: checkClaim(claim, a),
  };
}

// ---------- 从一次真实运行学习档案 ----------

const LEARN_WEIGHT: [RegExp, number][] = [
  // token 计数锚点：固定提示词的 input_tokens 与差值向量由分词器决定，是"到底是哪个模型"的强证据
  [/^anchor\.tok_delta\./, 5],
  [/^anchor\./, 4],
  [/\.resp\.id_head$/, 4],
  [/\.resp\.tool_id_head$/, 3],
  [/^limit\.[^.]+\.[^.]+\.bounded$/, 1],
  [/^limit\.[^.]+\.[^.]+\.reject_message$/, 1],
  [/^limit\.[^.]+\.[^.]+$/, 5],
  [/\.err\.wrapper$/, 4],
  [/\.resp\.usage_keys$/, 2],
  [/\.resp\.reasoning_field$/, 2],
  [/\.hdr\.(?!names$|content-type$)/, 3],
  [/\.err\.(envelope|type|code)$/, 2],
  [/\.err\.message\./, 1],
  [/\.stream\.grammar$/, 1],
  [/\.resp\.keys$/, 1],
  [/\.resp\.finish_raw$/, 1],
];
/** 到处都有的通用头：没有区分度 */
const COMMON_HEADERS = /^(content-(type|length|encoding|security-policy)|date|connection|keep-alive|transfer-encoding|vary|cache-control|server|via|etag|access-control-allow-credentials|strict-transport-security|x-content-type-options|x-frame-options|alt-svc|age|expires|pragma)$/;

/** 不学习：每次都变，或本身不稳定（瞬态 CDN/边缘节点头、长度、随机 id、分协议冗余边界、未做差值的原始 token 锚点） */
const LEARN_SKIP = /(\.resp\.id_len$|\.resp\.tool_id_len$|\.resp\.model$|\.hdr\.(date|content-length|x-request-id|request-id|cf-ray|apim-request-id|x-amzn-requestid|x-amz-cf-pop|x-amz-cf-id|via|x-served-by|x-cache|x-cache-hits|x-envoy-upstream-service-time)$|\.hdr\.x-ratelimit|retry-after|\.err\.status\.|^(openai_chat|anthropic_messages|openai_responses|gemini_generate)\.limit\.|^anchor\.tok\.|^anchor\.tok_delta\.(openai_chat|anthropic_messages|openai_responses|gemini_generate)\.)/;

/** 提取核心错误短语（剥离前导 JSON 路径与尾部 request_id/列号），供 contains 规则匹配并避免对包装敏感 */
function coreErrorPhrase(msg: string): string {
  let s = normalizeMessage(msg);
  // 去掉开头的路径前缀，如 ".messages[0].content[0]: " 或 "messages.0.content.0: "
  s = s.replace(/^\.?[a-z_][a-z0-9_[\].]*:\s+/i, "");
  // 截断至首个 <n> / <uuid> 之前过长的可变尾部或限制在 120 字符内
  if (s.length > 120) s = s.slice(0, 120).replace(/\s+\S*$/, "");
  return s.trim();
}

/** 把一个目标的特征向量里"稳定"的特征（只观测到唯一取值）变成 verified:true 的规则 */
export function profileFromFeatures(fv: FeatureVector, meta: { id: string; title?: string; family: string; model_family?: string; notes?: string; layer?: "upstream" | "gateway" }, minus?: FeatureVector): Profile {
  const rules: Rule[] = [];
  const seenErrorPhrases = new Set<string>();
  const seenWrappers = new Set<string>();
  // minus：只学"相对基线多出来 / 不同"的特征——用直连结果做基线，剩下的就是中间层自己的指纹
  const same = (signal: string, evs: FeatureEvidence[]) => {
    const b = minus?.get(signal);
    return !!b && JSON.stringify(b.map((e) => e.value).sort()) === JSON.stringify(evs.map((e) => e.value).sort());
  };
  for (const [signal, evs] of [...fv.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (LEARN_SKIP.test(signal) || same(signal, evs)) continue;
    // 中间层（gateway）学习：响应头存在性 + 剥不掉的错误包装（err.wrapper）+ 相对直连明确改变的边界（如截断 stop）
    if (meta.layer === "gateway") {
      if (/\.err\.wrapper$/.test(signal) && evs.length === 1 && typeof evs[0]!.value === "string") {
        const wv = evs[0]!.value;
        if (!seenWrappers.has(wv)) {
          seenWrappers.add(wv);
          rules.push({ id: `err.wrapper.${wv}`, signal: "*.err.wrapper", op: "eq", value: wv, weight: 4, verified: true, why: "gateway error wrapper observed in error responses (survives header stripping)" });
        }
      }
      if (/^limit\.[^.]+\.[^.]+$/.test(signal) && !signal.endsWith(".bounded") && !signal.endsWith(".reject_message") && evs.length === 1 && typeof evs[0]!.value === "number") {
        const baseEvs = minus?.get(signal);
        if (baseEvs && baseEvs.length === 1 && typeof baseEvs[0]!.value === "number" && baseEvs[0]!.value !== evs[0]!.value) {
          rules.push({ id: `gw.${signal}`, signal, op: "eq", value: evs[0]!.value, weight: 2, verified: true, why: `gateway modified effective limit (${baseEvs[0]!.value} → ${evs[0]!.value})` });
        }
      }
      continue;
    }
    // 跳过批量生成的 AUTO-* 错误消息，避免同源报错权重淹没高价值指纹
    if (/\.err\.message\.AUTO-/.test(signal)) continue;
    const w = LEARN_WEIGHT.find(([re]) => re.test(signal))?.[1];
    if (!w || evs.length !== 1) continue;
    const v = evs[0]!.value;
    if (v === null || v === undefined) continue;
    const isErrMsg = /\.err\.message\./.test(signal) || /\.reject_message$/.test(signal);
    if (isErrMsg && typeof v === "string") {
      const phrase = coreErrorPhrase(v);
      if (!phrase || phrase.length < 10 || seenErrorPhrases.has(phrase)) continue;
      seenErrorPhrases.add(phrase);
      rules.push({ id: signal, signal, op: "contains", value: phrase, weight: w, verified: true, why: `measured on ${evs[0]!.probes.length} probe(s) (normalized error phrase)` });
      continue;
    }
    const isHdr = /\.hdr\./.test(signal);
    rules.push({ id: signal, signal, op: "eq", value: v, weight: w, verified: true, why: `measured on ${evs[0]!.probes.length} probe(s)${isHdr ? " (header value shape)" : ""}` });
  }
  // 响应头存在性：把所有响应里出现过的头名取并集（Content-Length 之类每次不同的头不影响），
  // 减去基线里出现过的，剩下的"有区分度的头"就是这个来源自己的指纹（x-litellm-*、x-new-api-version、x-cpa-trace-id、x-amzn-requestid …）
  const union = (v?: FeatureVector) => new Set<string>([...(v?.entries() ?? [])].filter(([k]) => /\.hdr\.names$/.test(k)).flatMap(([, evs]) => evs.flatMap((e) => (e.value as string[]) ?? [])));
  const seen = union(fv);
  const baseSeen = union(minus);
  for (const name of [...seen].sort()) {
    if (baseSeen.has(name) || COMMON_HEADERS.test(name)) continue;
    rules.push({ id: `hdr.${name}`, signal: `*.hdr.${name}`, op: "present", weight: 3, verified: true, why: "header observed in a response of this source" });
  }
  return { id: meta.id, title: meta.title ?? meta.id, family: meta.family, model_family: meta.model_family, verified: true, ...(meta.layer ? { layer: meta.layer } : {}), notes: meta.notes, rules };
}
