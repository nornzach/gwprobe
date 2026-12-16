// 边界搜索：找"最大被接受的取值"。纯算法，不知道 HTTP 也不知道协议；runner 提供 trial(n)。
//
//   攀升：从 start 起每次乘 growth，直到被拒绝或到 max
//   下探：start 就被拒绝时反向除，直到找到通过的取值或探到 min
//   二分：在 (通过, 被拒) 之间收敛到相邻整数
//
// 只有"被明确拒绝"（reject_status）才算拒绝；429/5xx/超时/401/404 是"不确定"，重试一次仍不确定就中止，
// 不能把限流误读成"边界是 N"。
import type { LimitResult, LimitSpec, LimitTrial } from "./types.ts";

export interface TrialOutcome {
  status: number;
  /** 2xx 且没有错误体 */
  ok: boolean;
  message?: string;
  /** 2xx 但没有真正生效（verify 失败） */
  ignored?: boolean;
}

export const DEFAULT_REJECT_STATUS = [400, 413, 422];

export function verdictOf(o: TrialOutcome, rejectStatus: number[]): LimitTrial["verdict"] {
  if (o.ok) return "ok";
  return rejectStatus.includes(o.status) ? "reject" : "inconclusive";
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function searchLimit(spec: LimitSpec, trial: (n: number) => Promise<TrialOutcome>, signal?: AbortSignal): Promise<LimitResult> {
  const name = spec.var ?? "n";
  const growth = Math.max(1.5, spec.growth ?? 2);
  const maxTrials = spec.max_trials ?? 24;
  const rejectStatus = spec.reject_status ?? DEFAULT_REJECT_STATUS;
  const trials: LimitTrial[] = [];
  const cache = new Map<number, LimitTrial["verdict"]>();
  let rejectAt: number | undefined;
  let rejectMessage: string | undefined;
  let rejectStatusSeen: number | undefined;
  let crashedAt: number | undefined;
  let crashStatus: number | undefined;
  let crashMessage: string | undefined;

  let ignored = false;
  const probe = async (n: number): Promise<LimitTrial["verdict"]> => {
    if (signal?.aborted) return "inconclusive";
    const hit = cache.get(n);
    if (hit) return hit;
    let o = await trial(n);
    if (o.ignored) {
      ignored = true;
      trials.push({ n, status: o.status, verdict: "inconclusive", message: o.message });
      return "inconclusive";
    }
    let v = verdictOf(o, rejectStatus);
    // 限流 / 连接被重置 / 超时：退避后最多再试两次。大请求体并发时偶发的网络错误不能被当成"边界"
    for (let attempt = 1; v === "inconclusive" && attempt <= 2; attempt++) {
      if (signal?.aborted) break;
      await sleepAbortable(spec.retry_delay_ms ?? 400 * attempt, signal);
      if (signal?.aborted) break;
      o = await trial(n);
      if (o.ignored) {
        ignored = true;
        trials.push({ n, status: o.status, verdict: "inconclusive", message: o.message });
        return "inconclusive";
      }
      v = verdictOf(o, rejectStatus);
    }
    trials.push({ n, status: o.status, verdict: v, message: o.ok ? undefined : o.message });
    if (v !== "inconclusive") cache.set(n, v);
    if (!signal?.aborted && v === "inconclusive" && o.status >= 500 && o.status <= 599 && (crashedAt === undefined || n < crashedAt)) {
      crashedAt = n;
      crashStatus = o.status;
      crashMessage = o.message;
    }
    // 记下"最小的被拒取值"的错误消息：它最接近边界，措辞里常带着上限数字
    if (v === "reject" && (rejectAt === undefined || n < rejectAt)) {
      rejectAt = n;
      rejectMessage = o.message;
      rejectStatusSeen = o.status;
    }
    return v;
  };
  const done = (r: Omit<LimitResult, "var" | "trials">): LimitResult => ({
    var: name,
    trials,
    reject_message: rejectMessage,
    reject_status: rejectStatusSeen,
    ...(crashedAt !== undefined ? { crashed_at: crashedAt, crash_status: crashStatus, crash_message: crashMessage } : {}),
    ...(ignored ? { ignored: true } : {}),
    ...r,
  });
  const room = () => trials.length < maxTrials && !signal?.aborted;

  let lo: number | undefined;
  let hi: number | undefined;
  let n = Math.min(spec.max, Math.max(spec.min, spec.start ?? spec.min));
  const first = await probe(n);
  if (first === "inconclusive") return done({ bounded: "inconclusive" });

  if (first === "ok") {
    lo = n;
    while (lo < spec.max && room()) {
      const next = Math.min(spec.max, Math.max(lo + 1, Math.ceil(lo * growth)));
      const v = await probe(next);
      if (v === "inconclusive") return done({ value: lo, bounded: "inconclusive" });
      if (v === "ok") lo = next;
      else {
        hi = next;
        break;
      }
    }
    if (hi === undefined) return done({ value: lo, bounded: lo >= spec.max ? "at_least_max" : "range" });
  } else {
    hi = n;
    while (hi > spec.min && room()) {
      const next = Math.max(spec.min, Math.min(hi - 1, Math.floor(hi / growth)));
      if (next >= hi) break;
      const v = await probe(next);
      if (v === "inconclusive") return done({ first_reject: hi, bounded: "inconclusive" });
      if (v === "ok") {
        lo = next;
        break;
      }
      hi = next;
    }
    if (lo === undefined) return done({ first_reject: hi, bounded: hi <= spec.min ? "below_min" : "range" });
  }

  while (hi - lo > 1 && room()) {
    const mid = Math.floor((lo + hi) / 2);
    const v = await probe(mid);
    if (v === "inconclusive") return done({ value: lo, first_reject: hi, bounded: "inconclusive" });
    if (v === "ok") lo = mid;
    else hi = mid;
  }
  return done({ value: lo, first_reject: hi, bounded: hi - lo === 1 ? "exact" : "range" });
}
