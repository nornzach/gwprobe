// Web 控制台后端：只监听本机。提供目标/探针配置、任务执行（SSE 进度）、历史报告与基线快照。
// key 只写入本地 .env，从不回传给浏览器。所有写操作要求自定义头 x-gwprobe，用来挡跨站请求。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Pack } from "../packs.ts";
import { buildAgentReadiness, buildAuditLedger, buildCredibility, buildEvidenceBreakdown, buildLimitsComparison, buildTargetStats } from "../insights.ts";
import { PRESET_LIST } from "../presets.ts";
import { loadProfiles } from "../profiles.ts";
import { loadProbes, loadTargets, readTargetsRaw, setEnvVar, writeTargetsRaw } from "../config.ts";
import { renderHtml, type ReportData, summarizeRun, worstSeverity, writeReport } from "../report.ts";
import { runSelfcheck, runSuite, type SuiteEvent } from "../suite.ts";
import { type Finding, PROTOCOLS, type Protocol, type Target } from "../types.ts";
import { isObj } from "../util.ts";

export interface UiOptions {
  port: number;
  host: string;
  targetsFile: string;
  probesDir: string;
  /** 自动发现的包（探针来自各包的 probes 目录） */
  packs?: Pack[];
  /** 来源档案目录；给定后每次运行都输出来源归属 */
  profileDirs?: string[];
  outDir?: string;
  baselinesDir?: string;
  envFile?: string;
}

interface Job {
  id: string;
  kind: "run" | "selfcheck";
  status: "running" | "done" | "error" | "cancelled";
  events: object[];
  listeners: Set<http.ServerResponse>;
  controller: AbortController;
  report?: string;
  error?: string;
}

const STATIC_DIR = fileURLToPath(new URL(".", import.meta.url));
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

function countFindings(fs: Finding[]) {
  const c: Record<string, number> = { S1: 0, S2: 0, S3: 0, S4: 0, inconclusive: 0 };
  for (const f of fs) c[f.label === "INCONCLUSIVE" ? "inconclusive" : f.severity]++;
  return c;
}

/** SSE 里只发紧凑摘要，完整数据在任务结束后按报告名拉取 */
function compactEvent(e: SuiteEvent): object {
  if (e.type !== "run") return e;
  const r = e.run;
  return {
    type: "run",
    phase: e.phase,
    index: e.index,
    total: e.total,
    probe_id: r.probe_id,
    target: r.target,
    protocol: r.protocol,
    skipped: r.skipped,
    summary: r.skipped ? undefined : summarizeRun(r),
    worst: worstSeverity(e.findings),
    counts: countFindings(e.findings),
    findings: e.findings.map((f) => ({ severity: f.severity, label: f.label, message: f.message })),
  };
}

function loadEnvFile(file: string): void {
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    process.env[key] = val;
  }
}

export function normalizeBaseUrl(raw: string): { base_url: string; detected_protocol?: Protocol } {
  let u = raw.trim().replace(/\/+$/, "");
  let detected_protocol: Protocol | undefined;
  const rules: [RegExp, Protocol | undefined][] = [
    [/\/v1\/chat\/completions$/i, "openai_chat"],
    [/\/v1\/responses$/i, "openai_responses"],
    [/\/v1\/messages$/i, "anthropic_messages"],
    [/\/v1$/i, undefined],
  ];
  for (const [re, proto] of rules) {
    if (re.test(u)) {
      u = u.replace(re, "").replace(/\/+$/, "");
      if (proto) detected_protocol = proto;
      break;
    }
  }
  return { base_url: u, ...(detected_protocol ? { detected_protocol } : {}) };
}

export async function startUi(o: UiOptions): Promise<{ url: string; close(): Promise<void> }> {
  const outDir = resolve(o.outDir ?? "out");
  const baselinesDir = resolve(o.baselinesDir ?? "baselines");
  const envFile = resolve(o.envFile ?? ".env");
  loadEnvFile(envFile);
  const jobs = new Map<string, Job>();
  let active: Job | undefined;

  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const readBody = async (req: http.IncomingMessage): Promise<any> => {
    let raw = "";
    for await (const c of req) raw += c;
    return raw ? JSON.parse(raw) : {};
  };

  function configPayload() {
    const raw = readTargetsRaw(o.targetsFile);
    const resolved = loadTargets(o.targetsFile, false);
    const targets = Object.entries(raw).map(([name, t]) => ({
      name,
      base_url: t.base_url,
      protocols: resolved[name]?.protocols ?? [],
      models: t.models ?? {},
      paths: t.paths ?? {},
      api_key_env: t.api_key_env,
      anthropic_version: t.anthropic_version,
      upstream_mock: t.upstream_mock,
      key_set: !!resolved[name]?.api_key,
      key_inline: !!t.api_key,
    }));
    const allProbes = loadProbes(o.probesDir, o.packs ?? []);
    const probes = allProbes.map((p) => ({
      id: p.id,
      group: p.group,
      title: p.title,
      description: p.description,
      protocols: p.protocols,
      oracle: p.oracle,
      cost: p.cost,
      mock_script: p.mock_script,
      turns: p.agent ? (p.agent.max_turns ?? 8) : p.followup ? 2 : 1,
      samples: p.samples ?? 1,
      mock_only: !!p.mock_only,
      classify: p.classify,
      pack: p.pack,
      limit: !!p.limit,
      file: p.file,
    }));
    const presets = PRESET_LIST.map((ps) => ({
      id: ps.id,
      title: ps.title,
      description: ps.description,
      protocols: ps.protocols,
      allowHighCost: !!ps.allowHighCost,
      probes: allProbes.filter(ps.match).map((p) => p.id),
    }));
    return { targets, probes, protocols: PROTOCOLS, presets, data_dir: outDir };
  }

  function listReports() {
    if (!existsSync(outDir)) return [];
    return readdirSync(outDir)
      .filter((n) => existsSync(join(outDir, n, "results.json")))
      .map((name) => {
        try {
          const d = JSON.parse(readFileSync(join(outDir, name, "results.json"), "utf8")) as ReportData;
          return {
            name,
            started: d.started,
            finished: d.finished,
            targets: d.targets,
            baseline: d.baseline,
            runs: d.runs.length,
            cancelled: d.cancelled,
            counts: countFindings(d.findings),
          };
        } catch {
          return undefined;
        }
      })
      .filter(Boolean)
      .sort((a, b) => (b!.started ?? "").localeCompare(a!.started ?? ""));
  }

  function listBaselines() {
    if (!existsSync(baselinesDir)) return [];
    return readdirSync(baselinesDir)
      .filter((n) => existsSync(join(baselinesDir, n, "index.json")))
      .map((name) => ({ name, path: join(baselinesDir, name), ...JSON.parse(readFileSync(join(baselinesDir, name, "index.json"), "utf8")) }));
  }

  function emit(job: Job, ev: object) {
    job.events.push(ev);
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const l of job.listeners) l.write(line);
  }

  function startJob(body: any): Job {
    if (active?.status === "running") throw Object.assign(new Error("已有任务在运行"), { status: 409 });
    const kind: Job["kind"] = body.kind === "selfcheck" ? "selfcheck" : "run";
    const ids: string[] = Array.isArray(body.probes) ? body.probes : [];
    const probes = loadProbes(o.probesDir, o.packs ?? []).filter((p) => !ids.length || ids.includes(p.id));
    if (!probes.length) throw Object.assign(new Error("没有选中任何探针"), { status: 400 });
    const protocols: Protocol[] = (Array.isArray(body.protocols) && body.protocols.length ? body.protocols : [...PROTOCOLS]).filter((p: Protocol) =>
      PROTOCOLS.includes(p),
    );
    const savedTargets = loadTargets(o.targetsFile, false);
    const allTargets: Record<string, Target> = { ...savedTargets };
    let targetNames: string[] = Array.isArray(body.targets) ? body.targets : [];

    if (kind === "run" && isObj(body.inline_target)) {
      const it = body.inline_target;
      if (typeof it.base_url !== "string" || !/^https?:\/\//i.test(it.base_url.trim())) {
        throw Object.assign(new Error("base_url 必须以 http(s):// 开头"), { status: 400 });
      }
      const { base_url } = normalizeBaseUrl(it.base_url);
      let name = typeof it.name === "string" ? it.name.trim() : "";
      if (!SAFE_NAME.test(name)) {
        try {
          name = new URL(base_url).hostname.replace(/[^A-Za-z0-9._-]/g, "-") || "quick-target";
        } catch {
          name = "quick-target";
        }
      }
      const models: Partial<Record<Protocol, string>> = {};
      const defaultModel = typeof it.model === "string" ? it.model.trim() : "";
      for (const p of protocols) {
        const m = typeof it.models?.[p] === "string" ? it.models[p].trim() : defaultModel;
        if (m) models[p] = m;
      }
      const enabled = protocols.filter((p) => !!models[p]);
      if (!enabled.length) throw Object.assign(new Error("请填写 Model ID"), { status: 400 });
      allTargets[name] = {
        name,
        base_url,
        ...(typeof it.api_key === "string" && it.api_key.trim() ? { api_key: it.api_key.trim() } : {}),
        protocols: enabled,
        models,
        ...(isObj(it.paths) ? { paths: it.paths } : {}),
        ...(typeof it.anthropic_version === "string" && it.anthropic_version.trim() ? { anthropic_version: it.anthropic_version.trim() } : {}),
      };
      targetNames = [name];
    }

    if (kind === "run" && !targetNames.length) throw Object.assign(new Error("至少选择一个目标"), { status: 400 });

    const job: Job = { id: stamp(), kind, status: "running", events: [], listeners: new Set(), controller: new AbortController() };
    jobs.set(job.id, job);
    active = job;
    const onEvent = (e: SuiteEvent) => emit(job, compactEvent(e));
    const work =
      kind === "selfcheck"
        ? runSelfcheck(probes, protocols, onEvent, job.controller.signal)
        : runSuite({
            targets: allTargets,
            targetNames,
            baseline: body.baseline ? { target: String(body.baseline) } : body.baseline_dir ? { dir: join(baselinesDir, String(body.baseline_dir)) } : undefined,
            probes,
            protocols,
            profiles: loadProfiles(o.profileDirs ?? []),
            concurrency: Number.isFinite(Number(body.concurrency)) && Number(body.concurrency) > 0 ? Math.min(Number(body.concurrency), 16) : undefined,
            groupTest: !!body.group_test,
            onEvent,
            signal: job.controller.signal,
          });
    work
      .then((data) => {
        const name = `${job.id}-${kind === "selfcheck" ? "selfcheck" : targetNames.join("+")}`.replace(/[^A-Za-z0-9._+-]/g, "_");
        writeReport(join(outDir, name), data);
        job.report = name;
        job.status = data.cancelled ? "cancelled" : "done";
        emit(job, { type: "done", status: job.status, report: name, counts: countFindings(data.findings) });
      })
      .catch((e) => {
        job.status = "error";
        job.error = e instanceof Error ? e.message : String(e);
        emit(job, { type: "error", message: job.error });
      })
      .finally(() => {
        for (const l of job.listeners) l.end();
        job.listeners.clear();
      });
    return job;
  }

  function saveTarget(name: string, body: any) {
    if (!SAFE_NAME.test(name)) throw Object.assign(new Error("目标名只能包含字母、数字、. _ -"), { status: 400 });
    if (typeof body.base_url !== "string" || !/^https?:\/\//.test(body.base_url)) throw Object.assign(new Error("base_url 必须以 http(s):// 开头"), { status: 400 });
    const protocols = (Array.isArray(body.protocols) ? body.protocols : []).filter((p: Protocol) => PROTOCOLS.includes(p));
    const clean = (m: unknown) => (isObj(m) ? Object.fromEntries(Object.entries(m).filter(([k, v]) => PROTOCOLS.includes(k as Protocol) && typeof v === "string" && v.trim())) : {});
    const all = readTargetsRaw(o.targetsFile);
    const prev = all[name] ?? {};
    const envName = (typeof body.api_key_env === "string" && body.api_key_env.trim()) || prev.api_key_env || `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
    const t: Record<string, unknown> = { base_url: body.base_url.trim(), api_key_env: envName, protocols, models: clean(body.models) };
    const paths = clean(body.paths);
    if (Object.keys(paths).length) t.paths = paths;
    if (body.anthropic_version) t.anthropic_version = String(body.anthropic_version);
    if (body.upstream_mock_url) t.upstream_mock = { journal_url: String(body.upstream_mock_url) };
    if (prev.api_key && !body.api_key) t.api_key = prev.api_key; // 例如 mock 的写死 key
    all[name] = t;
    writeTargetsRaw(o.targetsFile, all);
    if (typeof body.api_key === "string" && body.api_key.trim()) setEnvVar(envFile, envName, body.api_key.trim());
  }

  function saveBaseline(reportName: string, target: string, name: string) {
    if (!SAFE_NAME.test(reportName) || !SAFE_NAME.test(name)) throw Object.assign(new Error("名称不合法"), { status: 400 });
    const d = JSON.parse(readFileSync(join(outDir, reportName, "results.json"), "utf8")) as ReportData;
    const runs = d.runs.filter((r) => r.target === target);
    if (!runs.length) throw Object.assign(new Error(`报告里没有目标 ${target} 的结果`), { status: 400 });
    const dir = join(baselinesDir, name);
    mkdirSync(dir, { recursive: true });
    for (const r of runs) writeFileSync(join(dir, `${r.probe_id}.${r.protocol}.json`), JSON.stringify(r, null, 2));
    writeFileSync(join(dir, "index.json"), JSON.stringify({ target, created: d.finished, from_report: reportName, runs: runs.length }, null, 2));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://ui");
    const p = url.pathname;
    const m = req.method ?? "GET";
    try {
      if (m !== "GET" && req.headers["x-gwprobe"] !== "1") return send(res, 403, { error: "missing x-gwprobe header" });

      // 静态页面
      if (m === "GET" && (p === "/" || /^\/(app\.js|app\.css)$/.test(p))) {
        const file = join(STATIC_DIR, p === "/" ? "index.html" : p.slice(1));
        res.writeHead(200, { "content-type": MIME[extname(file)] ?? "text/plain", "cache-control": "no-store" });
        return res.end(readFileSync(file));
      }

      if (m === "GET" && p === "/api/config") return send(res, 200, configPayload());

      if (m === "POST" && p === "/api/probe-models") {
        const b = await readBody(req);
        if (typeof b.base_url !== "string" || !/^https?:\/\//i.test(b.base_url.trim())) {
          return send(res, 200, { ok: false, error: "base_url 必须以 http(s):// 开头" });
        }
        const { base_url, detected_protocol } = normalizeBaseUrl(b.base_url);
        const proto: Protocol | undefined = PROTOCOLS.includes(b.protocol) ? b.protocol : detected_protocol;
        const key = typeof b.api_key === "string" ? b.api_key.trim() : "";
        const urlEndpoint = proto === "gemini_generate" ? `${base_url}/v1beta/models` : `${base_url}/v1/models`;
        const headers: Record<string, string> = { accept: "application/json" };
        if (key) {
          if (proto === "gemini_generate") headers["x-goog-api-key"] = key;
          else {
            headers.authorization = `Bearer ${key}`;
            headers["x-api-key"] = key;
            headers["anthropic-version"] = "2023-06-01";
          }
        }
        try {
          const upstream = await fetch(urlEndpoint, { headers, signal: AbortSignal.timeout(10_000) });
          const rawText = await upstream.text();
          let json: any;
          try { json = JSON.parse(rawText); } catch { json = undefined; }
          if (!upstream.ok) {
            return send(res, 200, {
              ok: false,
              status: upstream.status,
              error: json?.error?.message || `HTTP ${upstream.status}`,
              normalized_base_url: base_url,
              detected_protocol,
            });
          }
          const ids = new Set<string>();
          if (Array.isArray(json?.data)) {
            for (const x of json.data) if (typeof x?.id === "string" && x.id) ids.add(x.id);
          }
          if (Array.isArray(json?.models)) {
            for (const x of json.models) if (typeof x?.name === "string" && x.name) ids.add(x.name.replace(/^models\//, ""));
          }
          return send(res, 200, {
            ok: true,
            models: [...ids].sort((a, b) => a.localeCompare(b)),
            normalized_base_url: base_url,
            detected_protocol,
          });
        } catch (err: any) {
          return send(res, 200, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            normalized_base_url: base_url,
            detected_protocol,
          });
        }
      }

      let mt = /^\/api\/targets\/([^/]+)$/.exec(p);
      if (mt && m === "PUT") {
        saveTarget(decodeURIComponent(mt[1]), await readBody(req));
        return send(res, 200, configPayload());
      }
      if (mt && m === "DELETE") {
        const all = readTargetsRaw(o.targetsFile);
        delete all[decodeURIComponent(mt[1])];
        writeTargetsRaw(o.targetsFile, all);
        return send(res, 200, configPayload());
      }

      if (m === "POST" && p === "/api/jobs") {
        const job = startJob(await readBody(req));
        return send(res, 200, { id: job.id });
      }
      if (m === "GET" && p === "/api/jobs/current") {
        return send(res, 200, active ? { id: active.id, kind: active.kind, status: active.status, report: active.report } : null);
      }
      mt = /^\/api\/jobs\/([^/]+)\/(events|cancel)$/.exec(p);
      if (mt) {
        const job = jobs.get(mt[1]);
        if (!job) return send(res, 404, { error: "no such job" });
        if (mt[2] === "cancel" && m === "POST") {
          job.controller.abort();
          return send(res, 200, { ok: true });
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        for (const ev of job.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        if (job.status !== "running") return res.end();
        job.listeners.add(res);
        req.on("close", () => job.listeners.delete(res));
        return;
      }

      if (m === "GET" && p === "/api/reports") return send(res, 200, listReports());
      mt = /^\/api\/reports\/([^/]+)(\/report\.md|\/report\.html|\/baseline)?$/.exec(p);
      if (mt) {
        const name = decodeURIComponent(mt[1]);
        if (!SAFE_NAME.test(name)) return send(res, 400, { error: "bad name" });
        if (mt[2] === "/baseline" && m === "POST") {
          const b = await readBody(req);
          saveBaseline(name, String(b.target), String(b.name));
          return send(res, 200, listBaselines());
        }
        if (mt[2] === "/report.html") {
          const htmlFile = join(outDir, name, "report.html");
          if (existsSync(htmlFile)) {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            return res.end(readFileSync(htmlFile));
          }
          const jsonFile = join(outDir, name, "results.json");
          if (!existsSync(jsonFile)) return send(res, 404, { error: "no such report" });
          const html = renderHtml(JSON.parse(readFileSync(jsonFile, "utf8")) as ReportData);
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          return res.end(html);
        }
        const file = join(outDir, name, mt[2] ? "report.md" : "results.json");
        if (!existsSync(file)) return send(res, 404, { error: "no such report" });
        if (!mt[2]) {
          const data = JSON.parse(readFileSync(file, "utf8")) as ReportData;
          const payload = {
            ...data,
            insights: {
              credibility: buildCredibility(data),
              stats: buildTargetStats(data),
              readiness: buildAgentReadiness(data),
              limits: buildLimitsComparison(data),
              evidence: buildEvidenceBreakdown(data),
              ledger: buildAuditLedger(data),
            },
          };
          return send(res, 200, payload);
        }
        res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
        return res.end(readFileSync(file));
      }
      if (m === "GET" && p === "/api/baselines") return send(res, 200, listBaselines());

      send(res, 404, { error: `no route ${m} ${p}` });
    } catch (e: any) {
      send(res, e?.status ?? 500, { error: e instanceof Error ? e.message : String(e) });
    }
  });

  await new Promise<void>((ok) => server.listen(o.port, o.host, ok));
  const addr = server.address() as AddressInfo;
  return { url: `http://${addr.address}:${addr.port}`, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}

