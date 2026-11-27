// 各家 strict / 结构化输出的 JSON Schema 子集规则（静态不变量）。
// 来源见调研报告「关键字支持矩阵」。标 UNVERIFIED 的规则尚未在真实上游实测。
import type { Obj } from "./types.ts";
import { isObj } from "./util.ts";

export interface Violation {
  level: "error" | "warn";
  msg: string;
}

export function walkSchema(node: unknown, path: string, visit: (n: Obj, p: string) => void): void {
  if (!isObj(node)) return;
  visit(node, path);
  for (const k of ["properties", "$defs", "definitions", "patternProperties"]) {
    if (isObj(node[k])) for (const [name, sub] of Object.entries(node[k])) walkSchema(sub, `${path}.${k}.${name}`, visit);
  }
  for (const k of ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames"]) {
    if (isObj(node[k])) walkSchema(node[k], `${path}.${k}`, visit);
  }
  for (const k of ["anyOf", "oneOf", "allOf", "prefixItems", "items"]) {
    if (Array.isArray(node[k])) node[k].forEach((s: unknown, i: number) => walkSchema(s, `${path}.${k}[${i}]`, visit));
  }
}

const isObjectNode = (n: Obj) =>
  n.type === "object" || (Array.isArray(n.type) && n.type.includes("object")) || isObj(n.properties);

const OPENAI_UNSUPPORTED = ["allOf", "not", "if", "then", "else", "dependentRequired", "dependentSchemas"];

/** OpenAI Structured Outputs / strict function calling */
export function checkOpenAIStrict(schema: unknown): Violation[] {
  const out: Violation[] = [];
  if (!isObj(schema)) return [{ level: "error", msg: "schema must be a JSON object" }];
  if (schema.type !== "object" || "anyOf" in schema) {
    out.push({ level: "error", msg: "$: root schema must be type object (root anyOf is not allowed)" });
  }
  walkSchema(schema, "$", (n, p) => {
    if (isObjectNode(n)) {
      if (n.additionalProperties !== false) out.push({ level: "error", msg: `${p}: additionalProperties must be false` });
      const props = Object.keys(isObj(n.properties) ? n.properties : {});
      const req: unknown[] = Array.isArray(n.required) ? n.required : [];
      const missing = props.filter((k) => !req.includes(k));
      if (missing.length) {
        out.push({ level: "error", msg: `${p}: every property must be in required (missing: ${missing.join(", ")})` });
      }
    }
    for (const kw of OPENAI_UNSUPPORTED) {
      if (kw in n) out.push({ level: "error", msg: `${p}: keyword "${kw}" is not supported in strict mode` });
    }
  });
  return out;
}

const ANTHROPIC_UNSUPPORTED = [
  "oneOf",
  "not",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
];

/** Anthropic 结构化输出（output_config.format）与 strict 工具 */
export function checkAnthropicStrict(schema: unknown): Violation[] {
  const out: Violation[] = [];
  if (!isObj(schema)) return [{ level: "error", msg: "schema must be a JSON object" }];
  walkSchema(schema, "$", (n, p) => {
    if (isObjectNode(n)) {
      if ("additionalProperties" in n && n.additionalProperties !== false) {
        out.push({ level: "error", msg: `${p}: additionalProperties must be false` });
      } else if (!("additionalProperties" in n)) {
        // UNVERIFIED：官方是自动补 false 还是返回 400，调研时未找到定论
        out.push({ level: "warn", msg: `${p}: additionalProperties:false is missing (official behaviour unverified)` });
      }
    }
    for (const kw of ANTHROPIC_UNSUPPORTED) {
      if (kw in n) out.push({ level: "error", msg: `${p}: keyword "${kw}" is not supported` });
    }
    if (typeof n.minItems === "number" && n.minItems > 1) {
      out.push({ level: "error", msg: `${p}: minItems only supports 0 or 1` });
    }
    if (typeof n.$ref === "string" && !n.$ref.startsWith("#")) {
      out.push({ level: "error", msg: `${p}: external $ref is not supported` });
    }
  });
  return out;
}

/** schema 中用到的关键字集合（不含属性名），用来发现网关剥离/添加了哪些关键字 */
export function schemaKeywords(schema: unknown): Set<string> {
  const s = new Set<string>();
  walkSchema(schema, "$", (n) => Object.keys(n).forEach((k) => s.add(k)));
  return s;
}

/** 从 schema 生成一个最小合法样例（mock 用） */
export function sampleFromSchema(s: unknown, depth = 0): unknown {
  if (!isObj(s) || depth > 80) return null;
  if ("const" in s) return s.const;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  for (const k of ["anyOf", "oneOf"]) if (Array.isArray(s[k]) && s[k].length) return sampleFromSchema(s[k][0], depth + 1);
  const t = Array.isArray(s.type) ? s.type.find((x: string) => x !== "null") : s.type;
  switch (t ?? (isObj(s.properties) ? "object" : undefined)) {
    case "object": {
      const o: Obj = {};
      for (const [k, sub] of Object.entries(isObj(s.properties) ? s.properties : {})) o[k] = sampleFromSchema(sub, depth + 1);
      return o;
    }
    case "array": {
      const n = Math.max(typeof s.minItems === "number" ? s.minItems : 1, 1);
      return Array.from({ length: n }, () => sampleFromSchema(s.items, depth + 1));
    }
    case "string":
      if (s.format === "date-time") return "2026-01-01T00:00:00Z";
      if (s.format === "date") return "2026-01-01";
      if (s.format === "email") return "mock@example.com";
      return "x".repeat(Math.max(typeof s.minLength === "number" ? s.minLength : 1, 1));
    case "integer":
      return typeof s.minimum === "number" ? Math.ceil(s.minimum) : 1;
    case "number":
      return typeof s.minimum === "number" ? s.minimum : 1.5;
    case "boolean":
      return true;
    default:
      return null;
  }
}
