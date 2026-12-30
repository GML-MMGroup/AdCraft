import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export function example(name) {
  const url = new URL("../../docs/superpowers/codex-executor/examples/" + name + ".json", import.meta.url);
  return JSON.parse(readFileSync(url, "utf8"));
}

const definitions = example("schemas").$defs;

// The generated schemas use local references and nullable anyOfs. Keep the mock dependency-free.
function check(schema, value, path) {
  if (schema.$ref) return check(definitions[schema.$ref.split("/").at(-1)], value, path);
  if (schema.anyOf) {
    const alternatives = schema.anyOf.filter(option => (option.type === "null") === (value === null));
    assert.equal(alternatives.length, 1, path);
    return check(alternatives[0], value, path);
  }
  if (schema.enum) assert.ok(schema.enum.includes(value), path + " invalid enum value " + value);
  if ("const" in schema) assert.equal(value, schema.const, path);
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (schema.type === "integer") assert.ok(Number.isInteger(value), path);
  else if (schema.type) assert.equal(type, schema.type, path);
  if (type === "object") {
    for (const key of schema.required ?? []) assert.ok(Object.hasOwn(value, key), path + " missing " + key);
    for (const [key, child] of Object.entries(value)) {
      if (schema.propertyNames) check(schema.propertyNames, key, path);
      const sub = schema.properties?.[key] ?? schema.additionalProperties;
      assert.notEqual(sub, false, path + " unknown field " + key);
      if (sub) check(sub, child, path + "." + key);
    }
  } else if (type === "array") {
    if (schema.items) value.forEach((item, i) => check(schema.items, item, path + "[" + i + "]"));
    assert.ok(value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity), path);
  } else if (type === "string") {
    const size = [...value].length;
    assert.ok(size >= (schema.minLength ?? 0) && size <= (schema.maxLength ?? Infinity), path);
    if (schema.pattern) assert.match(value, new RegExp(schema.pattern), path);
    if (schema.format === "date-time") assert.ok(Number.isFinite(Date.parse(value)), path);
  } else if (type === "number") {
    assert.ok(value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity), path);
    assert.ok(value > (schema.exclusiveMinimum ?? -Infinity), path);
  }
}

export function validateWire(type, data) {
  const schema = definitions[type + "V1"];
  assert.ok(schema, type);
  check(schema, data, type);
  return data;
}
