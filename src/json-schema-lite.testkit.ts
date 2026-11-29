/**
 * A draft-04 JSON Schema validator covering exactly the keywords the vendored SARIF 2.1.0 schema uses
 * (type, properties, required, additionalProperties, items, minItems, uniqueItems, minimum, maximum, pattern,
 * enum, anyOf, oneOf, $ref to #/definitions). `format` is not enforced (the schema's formats are uri/date-time
 * hints). It is a test aid, not a general validator: an unknown keyword throws, so a schema update that adds
 * one cannot pass silently.
 */
type S = Record<string, unknown>;
const KNOWN = new Set(["description", "type", "$ref", "default", "items", "uniqueItems", "minItems", "additionalProperties", "properties", "required", "minimum", "pattern", "format", "enum", "anyOf", "maximum", "$schema", "title", "id", "definitions", "oneOf"]);

const typeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const isType = (v: unknown, t: string): boolean => (t === "number" ? typeof v === "number" : t === "integer" ? typeof v === "number" && Number.isInteger(v) : typeOf(v) === t);

export function validateSchema(root: S, value: unknown): string[] {
  const errors: string[] = [];
  const resolve = (ref: string): S => {
    if (!ref.startsWith("#/")) throw new Error(`unsupported $ref ${ref}`);
    let cur: unknown = root;
    for (const part of ref.slice(2).split("/")) cur = (cur as S)[part];
    if (!cur) throw new Error(`unresolved $ref ${ref}`);
    return cur as S;
  };
  const check = (schema: S, v: unknown, at: string): string[] => {
    const errs: string[] = [];
    for (const k of Object.keys(schema)) if (!KNOWN.has(k)) throw new Error(`unsupported schema keyword '${k}' at ${at}`);
    if (typeof schema.$ref === "string") return check(resolve(schema.$ref), v, at);
    if (schema.type !== undefined) {
      const ts = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
      if (!ts.some((t) => isType(v, t))) return [`${at}: expected ${ts.join("|")}, got ${typeOf(v)}`];
    }
    if (schema.enum && !(schema.enum as unknown[]).some((e) => e === v)) errs.push(`${at}: ${JSON.stringify(v)} not in enum`);
    if (typeof v === "string" && typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(v)) errs.push(`${at}: does not match ${schema.pattern}`);
    if (typeof v === "number") {
      if (typeof schema.minimum === "number" && v < schema.minimum) errs.push(`${at}: ${v} < ${schema.minimum}`);
      if (typeof schema.maximum === "number" && v > schema.maximum) errs.push(`${at}: ${v} > ${schema.maximum}`);
    }
    if (Array.isArray(v)) {
      if (typeof schema.minItems === "number" && v.length < schema.minItems) errs.push(`${at}: fewer than ${schema.minItems} items`);
      if (schema.uniqueItems === true && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) errs.push(`${at}: items not unique`);
      if (schema.items) v.forEach((x, i) => errs.push(...check(schema.items as S, x, `${at}[${i}]`)));
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as S; const props = (schema.properties as Record<string, S> | undefined) ?? {};
      for (const r of (schema.required as string[] | undefined) ?? []) if (!(r in o)) errs.push(`${at}: missing required '${r}'`);
      for (const [k, x] of Object.entries(o)) {
        if (props[k]) errs.push(...check(props[k]!, x, `${at}.${k}`));
        else if (schema.additionalProperties === false) errs.push(`${at}: unexpected property '${k}'`);
        else if (schema.additionalProperties && typeof schema.additionalProperties === "object") errs.push(...check(schema.additionalProperties as S, x, `${at}.${k}`));
      }
    }
    if (Array.isArray(schema.anyOf) && !(schema.anyOf as S[]).some((s) => check(s, v, at).length === 0)) errs.push(`${at}: matches none of anyOf`);
    if (Array.isArray(schema.oneOf) && (schema.oneOf as S[]).filter((s) => check(s, v, at).length === 0).length !== 1) errs.push(`${at}: does not match exactly one of oneOf`);
    return errs;
  };
  errors.push(...check(root, value, "$"));
  return errors;
}
