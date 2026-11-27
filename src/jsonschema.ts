// 迷你 JSON Schema 校验器：只覆盖 schema 关键字矩阵探针会用到的关键字。
// 目的是判断"模型输出是否满足 schema"，从而区分约束被执行（enforced）还是被忽略（violated）。
import type { Obj } from "./types.ts";
import { isObj } from "./util.ts";

const FORMATS: Record<string, RegExp> = {
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  "date-time": /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/,
  date: /^\d{4}-\d{2}-\d{2}$/,
  time: /^\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  ipv4: /^(\d{1,3})(\.\d{1,3}){3}$/,
  hostname: /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i,
};

const typeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);

function resolveRef(ref: string, root: Obj): Obj | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let cur: any = root;
  for (const part of ref.slice(2).split("/")) cur = cur?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  return isObj(cur) ? cur : undefined;
}

export function validate(value: unknown, schema: unknown, root: Obj = schema as Obj, path = "$", depth = 0): string[] {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${path}: schema is false`];
  if (!isObj(schema) || depth > 40) return [];
  const errs: string[] = [];
  const s = schema;
  if (typeof s.$ref === "string") {
    const target = resolveRef(s.$ref, root);
    if (target) errs.push(...validate(value, target, root, path, depth + 1));
  }
  const t = typeOf(value);
  if (s.type !== undefined) {
    const types: string[] = Array.isArray(s.type) ? s.type : [s.type];
    const ok = types.some((x) => x === t || (x === "number" && t === "integer"));
    if (!ok) errs.push(`${path}: type ${t} is not ${types.join("|")}`);
  }
  if (Array.isArray(s.enum) && !s.enum.some((e: unknown) => JSON.stringify(e) === JSON.stringify(value))) errs.push(`${path}: not in enum`);
  if ("const" in s && JSON.stringify(s.const) !== JSON.stringify(value)) errs.push(`${path}: not equal to const`);
  if (typeof value === "string") {
    const len = [...value].length;
    if (typeof s.minLength === "number" && len < s.minLength) errs.push(`${path}: length ${len} < minLength ${s.minLength}`);
    if (typeof s.maxLength === "number" && len > s.maxLength) errs.push(`${path}: length ${len} > maxLength ${s.maxLength}`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value)) errs.push(`${path}: does not match pattern ${s.pattern}`);
    if (typeof s.format === "string" && FORMATS[s.format] && !FORMATS[s.format].test(value)) errs.push(`${path}: not a valid ${s.format}`);
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) errs.push(`${path}: ${value} < minimum ${s.minimum}`);
    if (typeof s.maximum === "number" && value > s.maximum) errs.push(`${path}: ${value} > maximum ${s.maximum}`);
    if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) errs.push(`${path}: ${value} <= exclusiveMinimum ${s.exclusiveMinimum}`);
    if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) errs.push(`${path}: ${value} >= exclusiveMaximum ${s.exclusiveMaximum}`);
    if (typeof s.multipleOf === "number" && Math.abs(value / s.multipleOf - Math.round(value / s.multipleOf)) > 1e-9) errs.push(`${path}: ${value} not a multiple of ${s.multipleOf}`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) errs.push(`${path}: ${value.length} items < minItems ${s.minItems}`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems) errs.push(`${path}: ${value.length} items > maxItems ${s.maxItems}`);
    if (s.uniqueItems && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) errs.push(`${path}: items are not unique`);
    const prefix: unknown[] = Array.isArray(s.prefixItems) ? s.prefixItems : [];
    value.forEach((v, i) => {
      if (i < prefix.length) errs.push(...validate(v, prefix[i], root, `${path}[${i}]`, depth + 1));
      else if (s.items !== undefined) errs.push(...validate(v, s.items, root, `${path}[${i}]`, depth + 1));
    });
  }
  if (isObj(value)) {
    const props: Obj = isObj(s.properties) ? s.properties : {};
    for (const k of Array.isArray(s.required) ? s.required : []) if (!(k in value)) errs.push(`${path}: missing required "${k}"`);
    for (const [k, v] of Object.entries(value)) {
      if (k in props) errs.push(...validate(v, props[k], root, `${path}.${k}`, depth + 1));
      else if (s.additionalProperties === false) errs.push(`${path}: additional property "${k}"`);
      else if (isObj(s.additionalProperties)) errs.push(...validate(v, s.additionalProperties, root, `${path}.${k}`, depth + 1));
    }
    const n = Object.keys(value).length;
    if (typeof s.minProperties === "number" && n < s.minProperties) errs.push(`${path}: ${n} properties < minProperties ${s.minProperties}`);
    if (typeof s.maxProperties === "number" && n > s.maxProperties) errs.push(`${path}: ${n} properties > maxProperties ${s.maxProperties}`);
    if (isObj(s.dependentRequired)) {
      for (const [k, deps] of Object.entries(s.dependentRequired)) {
        if (k in value) for (const d of deps as string[]) if (!(d in value)) errs.push(`${path}: "${k}" requires "${d}"`);
      }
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
