// 抓包代理：夹在 Agent 和上游（DeepSeek 或某个网关）之间，原样转发，同时把每一次往返完整记录成 JSONL。
// 记录的就是 Agent 真正发出的线上请求（头、body）和上游真正返回的响应（含逐个 SSE 事件），不做任何改写。
//   TAP_PORT      监听端口（默认 18080）
//   TAP_UPSTREAM  上游 base URL，可带路径前缀（如 https://api.deepseek.com/anthropic）
//   TAP_KEY       上游 key：若设置，则替换 Agent 发来的鉴权头（Agent 只持有占位 key，真实 key 不进 Agent 进程）
//   TAP_OUT       JSONL 输出文件
import http from "node:http";
import https from "node:https";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const PORT = Number(process.env.TAP_PORT ?? 18080);
const HOST = process.env.TAP_HOST ?? "127.0.0.1";
/** 内存里也留一份，供 /_tap/dump 按序号取出（给"网关发往上游"的第二个抓包点用） */
const records: string[] = [];
const UPSTREAM = new URL((process.env.TAP_UPSTREAM ?? "").replace(/\/+$/, "") || "http://127.0.0.1:1");
const KEY = process.env.TAP_KEY ?? "";
const OUT = process.env.TAP_OUT ?? "tap.jsonl";
mkdirSync(dirname(OUT), { recursive: true });

const SECRET = new Set(["authorization", "x-api-key", "x-goog-api-key", "api-key", "proxy-authorization", "cookie"]);
const redact = (h: http.IncomingHttpHeaders | Record<string, unknown>) =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), SECRET.has(k.toLowerCase()) ? "***" : Array.isArray(v) ? v.join(", ") : String(v)]));

function parseSse(text: string): { event?: string; data: string }[] {
  const out: { event?: string; data: string }[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) out.push({ event, data: data.join("\n") });
  }
  return out;
}

let seq = 0;
const server = http.createServer((req, res) => {
  if (req.url === "/_tap/health") return void res.end("ok");
  if (req.url === "/_tap/seq") return void res.end(String(records.length));
  if (req.url?.startsWith("/_tap/dump")) {
    const from = Number(new URL(req.url, "http://x").searchParams.get("from") ?? 0);
    return void res.end(records.slice(from).join("\n"));
  }
  const id = ++seq;
  const t0 = Date.now();
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (["host", "connection", "content-length", "accept-encoding", "transfer-encoding"].includes(k)) continue;
      headers[k] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
    }
    headers["accept-encoding"] = "identity";
    if (KEY) {
      if ("authorization" in headers) headers.authorization = `Bearer ${KEY}`;
      if ("x-api-key" in headers) headers["x-api-key"] = KEY;
      if ("x-goog-api-key" in headers) headers["x-goog-api-key"] = KEY;
      if (!("authorization" in headers) && !("x-api-key" in headers) && !("x-goog-api-key" in headers)) headers.authorization = `Bearer ${KEY}`;
    }
    if (body.length) headers["content-length"] = String(body.length);
    const path = (UPSTREAM.pathname.replace(/\/+$/, "") + (req.url ?? "/")) || "/";
    const mod = UPSTREAM.protocol === "https:" ? https : http;
    const up = mod.request({ hostname: UPSTREAM.hostname, port: UPSTREAM.port || (UPSTREAM.protocol === "https:" ? 443 : 80), method: req.method, path, headers }, (ur) => {
      const rh: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(ur.headers)) if (!["transfer-encoding", "connection"].includes(k) && v !== undefined) rh[k] = v;
      res.writeHead(ur.statusCode ?? 502, rh);
      const rchunks: Buffer[] = [];
      let firstByte = 0;
      ur.on("data", (c: Buffer) => {
        if (!firstByte) firstByte = Date.now() - t0;
        rchunks.push(c);
        res.write(c);
      });
      ur.on("end", () => {
        res.end();
        const text = Buffer.concat(rchunks).toString("utf8");
        const ct = String(ur.headers["content-type"] ?? "");
        const rec: Record<string, unknown> = {
          id,
          t: new Date(t0).toISOString(),
          method: req.method,
          path: req.url,
          upstream: `${UPSTREAM.origin}${path}`,
          request_headers: redact(req.headers),
          request_body: tryParse(body.toString("utf8")),
          status: ur.statusCode,
          response_headers: redact(ur.headers),
          latency_ms: Date.now() - t0,
          ttfb_ms: firstByte,
        };
        if (ct.includes("text/event-stream")) rec.response_events = parseSse(text);
        else rec.response_body = tryParse(text);
        const line = JSON.stringify(rec);
        records.push(line);
        appendFileSync(OUT, line + "\n");
      });
      ur.on("error", () => res.end());
    });
    up.on("error", (e) => {
      appendFileSync(OUT, JSON.stringify({ id, t: new Date(t0).toISOString(), method: req.method, path: req.url, request_body: tryParse(body.toString("utf8")), error: String(e) }) + "\n");
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `tap upstream error: ${String(e)}`, type: "tap_error" } }));
    });
    if (body.length) up.write(body);
    up.end();
  });
});

function tryParse(s: string): unknown {
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return s.length > 20000 ? s.slice(0, 20000) + "…" : s;
  }
}

server.listen(PORT, HOST, () => console.error(`tap :${PORT} → ${UPSTREAM.origin}${UPSTREAM.pathname} → ${OUT}`));
