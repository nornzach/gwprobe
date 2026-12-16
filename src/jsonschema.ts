// 迷你 JSON Schema 校验器：只覆盖 schema 关键字矩阵探针会用到的关键字。
// 目的是判断"模型输出是否满足 schema"，从而区分约束被执行（enforced）还是被忽略（violated）。
import type { Obj, Protocol } from "./types.ts";
import { isObj, stableStringify } from "./util.ts";

const FORMATS: Record<string, RegExp> = {
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  "date-time": /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/,
  date: /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/,
  time: /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  ipv4: /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/,
  hostname: /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i,
};

const typeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);

function resolveRef(ref: string, root: Obj): { found: boolean; target: unknown } {
  if (ref === "#") return { found: true, target: root };
  if (!ref.startsWith("#/")) return { found: false, target: undefined };
  let cur: any = root;
  for (const rawPart of ref.slice(2).split("/")) {
    let part = rawPart.replace(/~1/g, "/").replace(/~0/g, "~");
    try { part = decodeURIComponent(part); } catch { /* keep raw */ }
    if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, part)) return { found: false, target: undefined };
    cur = cur[part];
  }
  return { found: true, target: cur };
}

function safeRegex(pattern: string): RegExp | undefined {
  try { return new RegExp(pattern, "u"); } catch {
    try { return new RegExp(pattern); } catch { return undefined; }
  }
}

export function validate(value: unknown, schema: unknown, root: Obj = schema as Obj, path = "$", depth = 0): string[] {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${path}: schema is false`];
  if (!isObj(schema)) return [`${path}: invalid schema (expected object)`];
  if (depth > 40) return [`${path}: schema nesting depth exceeded limit (40)`];
  const errs: string[] = [];
  const s = schema;
  if (typeof s.$ref === "string") {
    const resolved = resolveRef(s.$ref, root);
    if (!resolved.found) errs.push(`${path}: unresolved $ref ${s.$ref}`);
    else errs.push(...validate(value, resolved.target, root, path, depth + 1));
  }
  const t = typeOf(value);
  if (s.type !== undefined) {
    const types = (Array.isArray(s.type) ? s.type : [s.type]).map((type: string) => type.toLowerCase());
    if (s.nullable === true && !types.includes("null")) types.push("null");
    const ok = types.some((x) => x === t || (x === "number" && t === "integer"));
    if (!ok) errs.push(`${path}: type ${t} is not ${types.join("|")}`);
  }
  if (Array.isArray(s.enum) && !s.enum.some((e: unknown) => stableStringify(e) === stableStringify(value))) errs.push(`${path}: not in enum`);
  if ("const" in s && stableStringify(s.const) !== stableStringify(value)) errs.push(`${path}: not equal to const`);
  if (typeof value === "string") {
    const len = [...value].length;
    if (typeof s.minLength === "number" && len < s.minLength) errs.push(`${path}: length ${len} < minLength ${s.minLength}`);
    if (typeof s.maxLength === "number" && len > s.maxLength) errs.push(`${path}: length ${len} > maxLength ${s.maxLength}`);
    if (typeof s.pattern === "string") {
      const re = safeRegex(s.pattern);
      if (re && !re.test(value)) errs.push(`${path}: does not match pattern ${s.pattern}`);
    }
    if (typeof s.format === "string" && FORMATS[s.format] && !FORMATS[s.format].test(value)) errs.push(`${path}: not a valid ${s.format}`);
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number") {
      if (s.exclusiveMinimum === true ? value <= s.minimum : value < s.minimum) errs.push(`${path}: ${value} ${s.exclusiveMinimum === true ? "<=" : "<"} minimum ${s.minimum}`);
    }
    if (typeof s.maximum === "number") {
      if (s.exclusiveMaximum === true ? value >= s.maximum : value > s.maximum) errs.push(`${path}: ${value} ${s.exclusiveMaximum === true ? ">=" : ">"} maximum ${s.maximum}`);
    }
    if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) errs.push(`${path}: ${value} <= exclusiveMinimum ${s.exclusiveMinimum}`);
    if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) errs.push(`${path}: ${value} >= exclusiveMaximum ${s.exclusiveMaximum}`);
    if (typeof s.multipleOf === "number") {
      if (s.multipleOf <= 0 || !Number.isFinite(s.multipleOf)) errs.push(`${path}: invalid multipleOf ${s.multipleOf}`);
      else {
        const q = value / s.multipleOf;
        const eps = Math.max(1e-9, Math.abs(q) * 1e-12);
        if (Math.abs(q - Math.round(q)) > eps) errs.push(`${path}: ${value} not a multiple of ${s.multipleOf}`);
      }
    }
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) errs.push(`${path}: ${value.length} items < minItems ${s.minItems}`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems) errs.push(`${path}: ${value.length} items > maxItems ${s.maxItems}`);
    if (s.uniqueItems && new Set(value.map((v) => stableStringify(v))).size !== value.length) errs.push(`${path}: items are not unique`);
    const prefix: unknown[] = Array.isArray(s.prefixItems) ? s.prefixItems : Array.isArray(s.items) ? s.items : [];
    const restSchema = Array.isArray(s.items) ? s.additionalItems : s.items;
    value.forEach((v, i) => {
      if (i < prefix.length) errs.push(...validate(v, prefix[i], root, `${path}[${i}]`, depth + 1));
      else if (restSchema !== undefined) errs.push(...validate(v, restSchema, root, `${path}[${i}]`, depth + 1));
    });
  }
  if (isObj(value)) {
    const props: Obj = isObj(s.properties) ? s.properties : {};
    const patProps: [RegExp, unknown][] = isObj(s.patternProperties)
      ? Object.entries(s.patternProperties).flatMap(([pat, sub]) => { const re = safeRegex(pat); return re ? [[re, sub] as [RegExp, unknown]] : []; })
      : [];
    for (const k of Array.isArray(s.required) ? s.required : []) if (!Object.hasOwn(value, k)) errs.push(`${path}: missing required "${k}"`);
    for (const [k, v] of Object.entries(value)) {
      let matched = false;
      if (Object.hasOwn(props, k)) { matched = true; errs.push(...validate(v, props[k], root, `${path}.${k}`, depth + 1)); }
      for (const [re, sub] of patProps) {
        if (re.test(k)) { matched = true; errs.push(...validate(v, sub, root, `${path}.${k}`, depth + 1)); }
      }
      if (!matched) {
        if (s.additionalProperties === false) errs.push(`${path}: additional property "${k}"`);
        else if (isObj(s.additionalProperties)) errs.push(...validate(v, s.additionalProperties, root, `${path}.${k}`, depth + 1));
      }
    }
    const n = Object.keys(value).length;
    if (typeof s.minProperties === "number" && n < s.minProperties) errs.push(`${path}: ${n} properties < minProperties ${s.minProperties}`);
    if (typeof s.maxProperties === "number" && n > s.maxProperties) errs.push(`${path}: ${n} properties > maxProperties ${s.maxProperties}`);
    if (isObj(s.dependentRequired)) {
      for (const [k, deps] of Object.entries(s.dependentRequired)) {
        if (Object.hasOwn(value, k) && Array.isArray(deps)) for (const d of deps) if (!Object.hasOwn(value, d)) errs.push(`${path}: "${k}" requires "${d}"`);
      }
    }
    if (isObj(s.dependentSchemas)) for (const [key, sub] of Object.entries(s.dependentSchemas)) {
      if (Object.hasOwn(value, key)) errs.push(...validate(value, sub, root, path, depth + 1));
    }
  }
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) errs.push(...validate(value, sub, root, path, depth + 1));
  if (Array.isArray(s.anyOf) && !s.anyOf.some((sub: unknown) => validate(value, sub, root, path, depth + 1).length === 0)) errs.push(`${path}: matches none of anyOf`);
  if (Array.isArray(s.oneOf)) {
    const n = s.oneOf.filter((sub: unknown) => validate(value, sub, root, path, depth + 1).length === 0).length;
    if (n !== 1) errs.push(`${path}: matches ${n} of oneOf (expected exactly 1)`);
  }
  if (s.not !== undefined && validate(value, s.not, root, path, depth + 1).length === 0) errs.push(`${path}: matches "not" schema`);
  if (s.if !== undefined) {
    const ok = validate(value, s.if, root, path, depth + 1).length === 0;
    if (ok && s.then !== undefined) errs.push(...validate(value, s.then, root, path, depth + 1));
    if (!ok && s.else !== undefined) errs.push(...validate(value, s.else, root, path, depth + 1));
  }
  return errs;
}

/** Validate the vendor's serialized property order, including integer-shaped keys that JSON.parse reorders. */
export function checkKeyOrder(text: string, schema: Obj, protocol: Protocol): string[] {
  // Prefix member names before parsing. String values, including escaped quotes and colons, stay intact.
  const ordered = JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"(\s*:)?/gs, (token, colon) => colon ? `"#${token.slice(1)}` : token));
  const errors: string[] = [];
  const visit = (value: unknown, node: unknown, path: string, depth: number): void => {
    if (!isObj(node) || depth > 40) return;
    if (typeof node.$ref === "string") {
      const resolved = resolveRef(node.$ref, schema);
      if (resolved.found) visit(value, resolved.target, path, depth + 1);
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => visit(v, node.prefixItems?.[i] ?? (Array.isArray(node.items) ? node.items[i] : node.items), `${path}[${i}]`, depth + 1));
    } else if (isObj(value) && isObj(node.properties)) {
      const keys = Object.keys(node.properties);
      let expected = keys;
      if (protocol === "gemini_generate" && Array.isArray(node.propertyOrdering)) expected = [...new Set<string>([...node.propertyOrdering.filter((k: unknown) => typeof k === "string" && Object.hasOwn(node.properties, k)), ...keys])];
      if (protocol === "anthropic_messages" && Array.isArray(node.required)) {
        const required = new Set(node.required);
        expected = [...keys.filter((k) => required.has(k)), ...keys.filter((k) => !required.has(k))];
      }
      const actual = Object.keys(value).map((k) => k.slice(1)).filter((k) => Object.hasOwn(node.properties, k));
      if (actual.join("\0") !== expected.filter((k) => Object.hasOwn(value, `#${k}`)).join("\0")) errors.push(`${path}: property order differs from schema`);
      for (const key of actual) visit(value[`#${key}`], node.properties[key], `${path}.${key}`, depth + 1);
    }
  };
  visit(ordered, schema, "$", 0);
  return errors;
}
