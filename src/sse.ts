import type { SseEvent } from "./types.ts";

/** 增量 SSE 解析器（WHATWG 规则的子集：event / data / 注释 / 空行分发） */
export class SseParser {
  private buf = "";
  private event: string | undefined;
  private data: string[] = [];
  private t0: number;
  private comments: string[] = [];
  private noSpaceLines = 0;
  private started = false;

  constructor(t0 = performance.now()) {
    this.t0 = t0;
  }

  get meta(): { comments: string[]; noSpaceLines: number } {
    return { comments: [...this.comments], noSpaceLines: this.noSpaceLines };
  }

  push(chunk: string): SseEvent[] {
    if (!this.started && chunk.length) {
      this.started = true;
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    }
    this.buf += chunk;
    const out: SseEvent[] = [];
    let pos = 0;
    while (pos < this.buf.length) {
      const n = this.buf.indexOf("\n", pos);
      const r = this.buf.indexOf("\r", pos);
      if (n < 0 && r < 0) break;
      const idx = n >= 0 && r >= 0 ? Math.min(n, r) : Math.max(n, r);
      if (this.buf[idx] === "\r") {
        // Wait for the next chunk when \r sits at the end of the buffer, in case \n follows.
        if (idx + 1 >= this.buf.length) break;
        const line = this.buf.slice(pos, idx);
        pos = this.buf[idx + 1] === "\n" ? idx + 2 : idx + 1;
        this.line(line, out);
      } else {
        const line = this.buf.slice(pos, idx);
        pos = idx + 1;
        this.line(line, out);
      }
    }
    this.buf = this.buf.slice(pos);
    return out;
  }

  end(): SseEvent[] {
    const out: SseEvent[] = [];
    if (this.buf.length) {
      this.line(this.buf === "\r" ? "" : this.buf.replace(/\r$/, ""), out);
      this.buf = "";
    }
    this.dispatch(out);
    return out;
  }

  private line(line: string, out: SseEvent[]) {
    if (line === "") return this.dispatch(out);
    if (line.startsWith(":")) {
      const c = line.slice(1).trim();
      if (c && this.comments.length < 20 && !this.comments.includes(c)) this.comments.push(c);
      return;
    }
    const i = line.indexOf(":");
    const field = i < 0 ? line : line.slice(0, i);
    const rawVal = i < 0 ? "" : line.slice(i + 1);
    if ((field === "event" || field === "data") && rawVal.length > 0 && !rawVal.startsWith(" ")) {
      this.noSpaceLines++;
    }
    const value = rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal;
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
