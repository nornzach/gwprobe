// 故障注入网关：透传到上游，但按 Fault 里的钩子改写请求 / 响应 / SSE 事件。
// 和 naughty_gateway.ts 的区别：那个是固定的一组开关；这个由 fault_catalog.ts 里的故障目录驱动，每项对应一个上游 issue。
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tryJson } from "../../src/util.ts";
import type { Fault } from "./fault_catalog.ts";

type Obj = Record<string, any>;
export interface SseEv {
  event?: string;
  data: any;
}

export function parseSseEvents(text: string): SseEv[] {
  const out: SseEv[] = [];
  for (const blk of text.split("\n\n")) {
    if (!blk.trim()) continue;
    let event: string | undefined;
    const datas: string[] = [];
    for (const l of blk.split("\n")) {
      if (l.startsWith("event:")) event = l.slice(6).trim();
      else if (l.startsWith("data:")) datas.push(l.slice(5).replace(/^ /, ""));
    }
    const d = datas.join("\n");
    const j = tryJson(d);
    out.push({ event, data: j.ok ? j.value : d });
  }
  return out;
}

export const renderSseEvents = (evs: SseEv[]) => evs.map((e) => (e.event ? `event: ${e.event}\n` : "") + `data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`).join("");

const FORWARD_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "anthropic-version", "anthropic-beta", "x-app", "session-id", "thread-id", "originator", "x-client-request-id", "x-claude-code-session-id"];
const DROP_RESPONSE_HEADERS = new Set(["content-length", "content-encoding", "transfer-encoding", "connection", "content-type"]);

/** fault 为 null 时是干净透传（对照组：必须零发现） */
export async function startFaultGateway(upstream: string, fault: Fault | null) {
  const state = { applied: 0 };
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const path = (req.url ?? "/").split("?")[0]!;
    const parsed = tryJson(raw);
    const body: Obj = parsed.ok ? parsed.value : {};
    if (fault?.req && parsed.ok) {
      const before = JSON.stringify(body);
      fault.req(path, body);
      if (JSON.stringify(body) !== before) state.applied++;
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const h of FORWARD_HEADERS) {
      const v = req.headers[h];
      if (typeof v === "string") headers[h] = v;
    }
    if (fault?.shortCircuit) {
      const r = fault.shortCircuit(path, body);
      if (r) {
        state.applied++;
        res.writeHead(r.status, { "content-type": "application/json" });
        return res.end(JSON.stringify(r.body));
      }
    }
    const noBody = req.method === "GET" || req.method === "HEAD" || req.method === "DELETE";
    const r = await fetch(upstream + path, { method: req.method, headers, body: noBody ? undefined : parsed.ok ? JSON.stringify(body) : raw });
    let text = await r.text();
    const ct = r.headers.get("content-type") ?? "application/json";
    let status = r.status;
    if (ct.includes("event-stream")) {
      if (fault?.sse) {
        let evs = parseSseEvents(text);
        const before = renderSseEvents(evs);
        evs = fault.sse(path, evs) ?? evs;
        text = renderSseEvents(evs);
        if (text !== before) state.applied++;
      }
      if (fault?.sseText) text = fault.sseText(path, text);
    } else {
      const j = tryJson(text);
      if (j.ok && typeof j.value === "object" && j.value) {
        if (fault?.json) {
          const before = JSON.stringify(j.value);
          const o = fault.json(path, j.value, status);
          if (o?.status) status = o.status;
          if (JSON.stringify(j.value) !== before) state.applied++;
        }
        text = JSON.stringify(j.value);
      }
    }
    const out: Record<string, string> = { "content-type": ct };
    r.headers.forEach((v, k) => {
      if (!DROP_RESPONSE_HEADERS.has(k)) out[k] = v;
    });
    res.writeHead(status, out);
    res.end(text);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, state, close: () => new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections(); }) };
}
