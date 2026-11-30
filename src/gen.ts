// 生成器注册表：探针 YAML 里任何位置写 `{ $gen: <name>, ...参数 }`，运行时展开成具体值。
// 这是"边界测试"不用写代码的关键：枚举 1000 项、300 张图、128 个工具、深度 10 的嵌套 schema 都只是一行声明。
// 新增一种生成器 = 往这个表里加一个函数（或在包的 plugin.mjs 里 registerGenerator），不碰执行/判定逻辑。
import { crc32, deflateSync } from "node:zlib";
import type { Attachment, Obj, SemanticMessage, SemanticTool } from "./types.ts";
import { clone, isObj } from "./util.ts";

export type Generator = (args: Obj) => unknown;
export const GENERATORS: Record<string, Generator> = {};

export function registerGenerator(name: string, fn: Generator): void {
  GENERATORS[name] = fn;
}

const num = (v: unknown, dflt: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : dflt);

/** 展开所有 $gen；先展开子节点再展开自身，所以参数里也可以嵌套 $gen */
export function resolveGens(v: any): any {
  if (Array.isArray(v)) return v.map(resolveGens);
  if (!isObj(v)) return v;
  const resolved: Obj = {};
  for (const [k, x] of Object.entries(v)) resolved[k] = resolveGens(x);
  if (typeof resolved.$gen === "string") {
    const fn = GENERATORS[resolved.$gen];
    if (!fn) throw new Error(`unknown generator "$gen: ${resolved.$gen}" (have: ${Object.keys(GENERATORS).sort().join(", ")})`);
    const { $gen: _g, ...args } = resolved;
    return fn(args);
  }
  return resolved;
}

export const hasGen = (v: unknown): boolean => JSON.stringify(v ?? null).includes('"$gen"');

// ---------- 字符串 / 序列 ----------

const ALPHABET = "abcdefghijklmnopqrstuvwxyz";
/** 固定长度、两两不同的词（用于枚举值：长度固定，才能把"项数"和"总长度"两个限制分开测） */
function uniqueWord(i: number, len: number, prefix = ""): string {
  let s = "";
  let x = i;
  do {
    s = ALPHABET[x % 26] + s;
    x = Math.floor(x / 26);
  } while (x > 0);
  const core = (prefix + s).padStart(len, "x");
  return core.length > len ? core.slice(core.length - len) : core;
}

registerGenerator("string", (a) => String(a.char ?? "a").repeat(num(a.len, 10)));
registerGenerator("repeat", (a) => String(a.text ?? "x").repeat(num(a.times, 1)));
/** 约 chars 个字符的确定性填充文本（词表循环，避免被压缩成一个重复片段） */
registerGenerator("text", (a) => {
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"];
  const chars = a.tokens !== undefined ? num(a.tokens, 0) * 4 : num(a.chars, 100);
  let out = "";
  for (let i = 0; out.length < chars; i++) out += `${words[i % words.length]}${i % 97} `;
  return out.slice(0, chars);
});
registerGenerator("seq", (a) => Array.from({ length: num(a.count, 0) }, (_, i) => `${a.prefix ?? "item"}${i + num(a.start, 0)}`));
registerGenerator("list", (a) => Array.from({ length: num(a.count, 0) }, () => clone(a.item)));
registerGenerator("unicode", (a) => String(a.char ?? "é").repeat(num(a.len, 10)));

// ---------- JSON Schema ----------

registerGenerator("enum_values", (a) => Array.from({ length: num(a.count, 0) }, (_, i) => uniqueWord(i, num(a.len, 6), String(a.prefix ?? ""))));
registerGenerator("enum_numbers", (a) => Array.from({ length: num(a.count, 0) }, (_, i) => i + num(a.start, 0)));
/** 对象的 count 个同类型属性 */
registerGenerator("props", (a) => {
  const schema = isObj(a.schema) ? a.schema : { type: a.type ?? "string" };
  return Object.fromEntries(Array.from({ length: num(a.count, 0) }, (_, i) => [`${a.prefix ?? "p"}${i}`, clone(schema)]));
});
registerGenerator("names", (a) => Array.from({ length: num(a.count, 0) }, (_, i) => `${a.prefix ?? "p"}${i}`));
/** depth 层嵌套的 object schema：{type:object, properties:{k:{type:object, ...}}}，最内层是 leaf */
registerGenerator("nested_schema", (a) => {
  const key = String(a.key ?? "c");
  const leaf = isObj(a.leaf) ? a.leaf : { type: "string" };
  let s: Obj = clone(leaf);
  for (let i = 0; i < num(a.depth, 1); i++) {
    s = { type: "object", properties: { [key]: s }, required: [key], additionalProperties: false };
  }
  return s;
});
/** anyOf 有 count 个分支 */
registerGenerator("anyof_branches", (a) => ({ anyOf: Array.from({ length: num(a.count, 1) }, (_, i) => ({ type: "object", properties: { [`b${i}`]: { type: "string" } }, required: [`b${i}`], additionalProperties: false })) }));

// ---------- 工具 / 消息 ----------

registerGenerator("tools", (a): SemanticTool[] => {
  const nameLen = a.name_len === undefined ? 0 : num(a.name_len, 0);
  return Array.from({ length: num(a.count, 0) }, (_, i) => ({
    name: nameLen ? uniqueWord(i, nameLen, "t") : `${a.prefix ?? "tool_"}${i}`,
    description: a.desc_len ? "d".repeat(num(a.desc_len, 0)) : typeof a.desc === "string" ? a.desc : `Tool number ${i}.`,
    parameters: isObj(a.parameters) ? clone(a.parameters) : { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false },
    ...(a.strict !== undefined ? { strict: !!a.strict } : {}),
  }));
});
/** 长度恰为 len 的合法工具名（[A-Za-z0-9_]） */
registerGenerator("tool_name", (a) => uniqueWord(0, num(a.len, 8), "t"));
/** count 条交替的 user/assistant 消息，以 user 结尾 */
registerGenerator("messages", (a): SemanticMessage[] => {
  const n = num(a.count, 1);
  const out: SemanticMessage[] = [];
  for (let i = 0; i < n; i++) {
    const user = (n - i) % 2 === 1;
    out.push({ role: user ? "user" : "assistant", content: user ? String(a.user ?? `Message ${i + 1}.`) : String(a.assistant ?? "OK.") });
  }
  return out;
});

// ---------- 多模态 ----------

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

/** w×h 的 RGB PNG。noise=false：纯色（几个字节就能表达很大的像素数，用来测"像素上限"）；noise=true：伪随机像素（几乎不可压缩，用来测"字节上限"） */
export function makePng(w: number, h: number, opts: { noise?: boolean; seed?: number; rgb?: [number, number, number] } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + w * 3;
  const raw = Buffer.alloc(stride * h);
  let x = (opts.seed ?? 1) >>> 0 || 1;
  for (let y = 0; y < h; y++) {
    const o = y * stride;
    if (opts.noise) {
      for (let i = 1; i < stride; i++) {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        raw[o + i] = x >>> 24;
      }
    } else {
      // 纯色，颜色随 seed 变化，让每张图的字节都不同（避免被去重）；rgb 指定时用指定颜色
      raw[o + 1] = opts.rgb ? opts.rgb[0] : (opts.seed ?? 0) & 255;
      raw[o + 2] = opts.rgb ? opts.rgb[1] : ((opts.seed ?? 0) >> 8) & 255;
      if (opts.rgb) raw[o + 3] = opts.rgb[2];
      for (let i = 4; i < stride; i++) raw[o + i] = raw[o + 1 + ((i - 1) % 3)]!;
    }
  }
  return Buffer.concat([PNG_SIG, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * images：count 张图。size 用 w/h（像素），或 bytes_target（用噪声图逼近这个字节数，单张）。
 * 默认 8×8，约 70 字节，所以"300 张"也只有几十 KB，测的是"张数上限"而不是体积。
 */
const COLORS: Record<string, [number, number, number]> = { red: [230, 20, 20], green: [20, 200, 20], blue: [20, 20, 230] };
registerGenerator("images", (a): Attachment[] => {
  let w = num(a.w, 8);
  let h = num(a.h, 8);
  let noise = !!a.noise;
  if (a.bytes_target !== undefined) {
    const side = Math.max(8, Math.floor(Math.sqrt(num(a.bytes_target, 1000) / 3)));
    w = h = side;
    noise = true;
  }
  const colors = Array.isArray(a.colors) ? a.colors.map((c) => String(c)) : undefined;
  return Array.from({ length: num(a.count, 1) }, (_, i) => {
    const colorName = colors ? (colors[i] ?? "") : String(a.color ?? "");
    return {
      kind: "image" as const,
      media_type: "image/png",
      data: makePng(w, h, { noise, seed: i + 1 + num(a.seed, 0), rgb: COLORS[colorName] }).toString("base64"),
      name: `img${i}.png`,
    };
  });
});

/** 最小合法 PDF：pages 页（可选在首页绘制一行可读文本，供多模态 PDF 回读测试） */
export function makePdf(pages: number, mediaBox = "[0 0 200 200]", text?: string): Buffer {
  const safeText = text ? text.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)") : "";
  const streamBody = safeText ? `BT /F1 18 Tf 20 120 Td (${safeText}) Tj ET\n` : "";
  const objs: string[] = [];
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  const firstPageId = 3;
  const pageCount = Math.max(1, pages);
  const kids = Array.from({ length: pageCount }, (_, i) => `${firstPageId + i} 0 R`).join(" ");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  const fontObjId = firstPageId + pageCount;
  const streamObjId = fontObjId + 1;
  for (let i = 0; i < pageCount; i++) {
    if (i === 0 && streamBody) {
      objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox ${mediaBox} /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${streamObjId} 0 R >>`);
    } else {
      objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox ${mediaBox} >>`);
    }
  }
  if (streamBody) {
    objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
    objs.push(`<< /Length ${Buffer.byteLength(streamBody, "latin1")} >>\nstream\n${streamBody}endstream`);
  }
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
registerGenerator("pdf", (a): Attachment[] => [{ kind: "document", media_type: "application/pdf", data: makePdf(num(a.pages, 1), "[0 0 200 200]", typeof a.text === "string" ? a.text : undefined).toString("base64"), name: "doc.pdf" }]);
/** 把若干附件列表拼起来：[{$gen: images,...}, {$gen: pdf,...}] */
registerGenerator("concat", (a) => (Array.isArray(a.lists) ? a.lists.flat() : []));

// ---------- 其他常用形态 ----------

/** 对象 {k0:"v…", k1:…}：count 个键，值长度 value_len（metadata、logit_bias 之类） */
registerGenerator("kv", (a) => Object.fromEntries(Array.from({ length: num(a.count, 0) }, (_, i) => [`${a.prefix ?? "k"}${i}`, a.number ? num(a.number, 0) : "v".repeat(num(a.value_len, 4))])));
/** 数值运算：value / by（温度之类需要小数的边界用整数搜索再除） */
registerGenerator("div", (a) => Number(a.value) / Number(a.by ?? 1));
/** Anthropic system 块列表：count 个文本块，每块带 cache_control（用来测缓存断点数上限） */
registerGenerator("system_blocks", (a) => Array.from({ length: num(a.count, 1) }, (_, i) => ({ type: "text", text: `Block ${i}. ${a.pad ? "x".repeat(num(a.pad, 0)) : ""}`.trim(), ...(a.cache_control === false ? {} : { cache_control: { type: "ephemeral" } }) })));

/** 裸 base64 字符串（不是 Attachment）：用在 extra 里手写 inlineData / tool_result 图片块这类位置 */
registerGenerator("png_b64", (a) => makePng(num(a.w, 8), num(a.h, 8), { noise: !!a.noise, seed: num(a.seed, 1) }).toString("base64"));
registerGenerator("pdf_b64", (a) => makePdf(num(a.pages, 1)).toString("base64"));
