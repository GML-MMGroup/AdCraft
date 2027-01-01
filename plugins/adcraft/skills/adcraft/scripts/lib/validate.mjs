import { AdcraftError } from "./errors.mjs";

const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function invalid(field, problem) {
  throw new AdcraftError("invalid_arguments", `${field} ${problem}.`);
}

function bounds(field, value, min, max, unit) {
  if (value < min || value > max) {
    let range;
    if (min === undefined) range = `at most ${max}`;
    else if (max === undefined) range = `at least ${min}`;
    else range = `between ${min} and ${max}`;
    if (!unit) invalid(field, `must be ${range}`);
    invalid(field, `must contain ${range} ${unit}${(max ?? min) === 1 ? "" : "s"}`);
  }
}

function validateObject(schema, value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field, "must be an object");
  const properties = schema.properties ?? {};
  const result = { ...value };
  if (schema.additionalProperties === false) {
    const allowed = Object.keys(properties).join(", ");
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(properties, key)) continue;
      const hint = allowed ? `Allowed fields are ${allowed}` : "This tool takes no arguments";
      invalid(`${field}.${key}`, `is unknown. ${hint}`);
    }
  }
  for (const [key, child] of Object.entries(properties)) {
    const path = `${field}.${key}`;
    // The wire examples include null for omitted optional fields of nested records.
    if (field !== "arguments" && value[key] === null && !schema.required?.includes(key) && !Object.hasOwn(child, "default")) {
      delete result[key];
    } else if (Object.hasOwn(value, key)) result[key] = validate(child, value[key], path);
    else if (Object.hasOwn(child, "default")) result[key] = structuredClone(child.default);
    else if (schema.required?.includes(key)) invalid(path, "is required");
  }
  return result;
}

/** Validate the schema subset in tools.mjs without changing the caller's arguments or tool defaults. */
export function validate(schema, value, field = "arguments") {
  if (schema.type === "number" || schema.type === "integer") {
    if (typeof value === "string" && DECIMAL.test(value.trim())) value = Number(value);
  }
  if (schema.enum && !schema.enum.includes(value)) invalid(field, `must be one of ${schema.enum.join(", ")}`);

  switch (schema.type) {
    case "object":
      return validateObject(schema, value, field);
    case "array":
      if (typeof value === "string") value = [value];
      if (!Array.isArray(value)) invalid(field, "must be a list");
      bounds(field, value.length, schema.minItems, schema.maxItems, "item");
      return value.map((item, index) => validate(schema.items, item, `${field}[${index}]`));
    case "string":
      if (typeof value !== "string") invalid(field, "must be a string");
      if (schema.minLength !== undefined || schema.maxLength !== undefined) {
        // JSON Schema counts Unicode code points, while String.length counts UTF-16 code units.
        bounds(field, Array.from(value).length, schema.minLength, schema.maxLength, "character");
      }
      break;
    case "boolean":
      if (typeof value !== "boolean") invalid(field, "must be true or false");
      break;
    case "integer":
    case "number":
      if (!Number.isFinite(value)) invalid(field, "must be a finite number");
      if (schema.type === "integer" && !Number.isInteger(value)) invalid(field, "must be an integer");
      bounds(field, value, schema.minimum, schema.maximum);
      break;
    default:
      throw new AdcraftError("internal_error", `Unsupported type for ${field}.`);
  }
  return value;
}
