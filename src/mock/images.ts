// mock 上游"看图"：在请求体里找出内联 PNG，解出第一个像素，归成 red / green / blue / other。
// 只有图片完整、字节没被改坏地到达上游，mock 才能答对——网关悄悄丢图或把图换成占位符，答案就会变。
import { inflateSync } from "node:zlib";
import type { Obj } from "../types.ts";

const PNG_B64 = /^(?:data:image\/png;base64,)?(iVBORw0KGgo[A-Za-z0-9+/=]+)$/;

function walk(x: unknown, out: string[]): void {
  if (typeof x === "string") {
    const m = PNG_B64.exec(x);
    if (m) out.push(m[1]!);
  } else if (Array.isArray(x)) for (const v of x) walk(v, out);
  else if (x && typeof x === "object") for (const v of Object.values(x as Obj)) walk(v, out);
}

export function nameColor(r: number, g: number, b: number): string {
  if (r > 160 && g < 100 && b < 100) return "red";
  if (g > 160 && r < 100 && b < 100) return "green";
  if (b > 160 && r < 100 && g < 100) return "blue";
  return "other";
}

/** 解 8 位 RGB、无交错的 PNG 的第一个像素；解不了返回 undefined */
export function firstPixel(b64: string): [number, number, number] | undefined {
  try {
    const buf = Buffer.from(b64, "base64");
    let o = 8;
    const idat: Buffer[] = [];
    while (o + 8 <= buf.length) {
      const len = buf.readUInt32BE(o);
      const type = buf.toString("ascii", o + 4, o + 8);
      if (type === "IDAT") idat.push(buf.subarray(o + 8, o + 8 + len));
      if (type === "IEND") break;
      o += 12 + len;
    }
    if (!idat.length) return undefined;
    const raw = inflateSync(Buffer.concat(idat));
    return [raw[1]!, raw[2]!, raw[3]!]; // raw[0] 是 filter 字节
  } catch {
    return undefined;
  }
}

export function inspectImages(body: Obj): { count: number; colors: string[] } {
  const found: string[] = [];
  walk(body, found);
  return { count: found.length, colors: found.map((b) => { const p = firstPixel(b); return p ? nameColor(...p) : "other"; }) };
}
