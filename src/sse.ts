import type { SseEvent } from "./types.ts";

/** 增量 SSE 解析器（WHATWG 规则的子集：event / data / 注释 / 空行分发） */
export class SseParser {
  private buf = "";
  private event: string | undefined;
  private data: string[] = [];
  private t0: number;

  constructor(t0 = performance.now()) {
    this.t0 = t0;
  }

  push(chunk: string): SseEvent[] {
    this.buf += chunk;
    const out: SseEvent[] = [];
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      let line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.line(line, out);
    }
    return out;
  }

  end(): SseEvent[] {
    const out: SseEvent[] = [];
    if (this.buf.length) {
      this.line(this.buf.replace(/\r$/, ""), out);
      this.buf = "";
    }
    this.dispatch(out);
    return out;
  }

  private line(line: string, out: SseEvent[]) {
    if (line === "") return this.dispatch(out);
    if (line.startsWith(":")) return;
    const i = line.indexOf(":");
    const field = i < 0 ? line : line.slice(0, i);
    let value = i < 0 ? "" : line.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    else if (field === "data") this.data.push(value);
  }

  private dispatch(out: SseEvent[]) {
    if (this.data.length) {
      out.push({ event: this.event, data: this.data.join("\n"), t: Math.round(performance.now() - this.t0) });
    }
    this.event = undefined;
    this.data = [];
  }
}

export function parseSse(text: string): SseEvent[] {
  const p = new SseParser();
  return [...p.push(text), ...p.end()];
}
