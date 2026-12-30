import {
  expectArray,
  expectBoolean,
  expectFiniteNumber,
  expectLiteral,
  expectRecord,
  expectString,
  fail,
  forbidUnknownFields,
} from "../model/normalizers.ts";

type ReadField<T> = (value: unknown, path: string) => T;
type Fields = Record<string, ReadField<unknown>>;

// The same field list defines the TypeScript result and the allowed response keys.
export function record<F extends Fields>(name: string, fields: F) {
  const keys = Object.keys(fields);
  return (value: unknown, path = name) => {
    const source = expectRecord(value, path);
    forbidUnknownFields(source, keys, path);
    const entries = keys.map(key => [key, fields[key](source[key], `${path}.${key}`)]);
    return Object.fromEntries(entries) as { [Key in keyof F]: ReturnType<F[Key]> };
  };
}

export function checked<T>(read: ReadField<T>, valid: (value: T) => boolean, reason: string): ReadField<T> {
  return (value, path) => {
    const result = read(value, path);
    if (!valid(result)) fail(path, reason);
    return result;
  };
}

export function nullable<T>(read: ReadField<T>): ReadField<T | null> {
  return (value, path) => value == null ? null : read(value, path);
}

export function optional<T>(read: ReadField<T>): ReadField<T | undefined> {
  return (value, path) => value === undefined ? undefined : read(value, path);
}

export function defaulted<T>(read: ReadField<T>, fallback: T): ReadField<T> {
  return (value, path) => value === undefined ? fallback : read(value, path);
}

export function list<T>(read: ReadField<T>): ReadField<T[]> {
  return (value, path) => value === undefined
    ? []
    : expectArray(value, path).map((item, index) => read(item, `${path}[${index}]`));
}

export function oneOf<T extends string>(values: ReadonlySet<T>): ReadField<T> {
  return (value, path) => expectLiteral(value, values, path);
}

export function choice<T extends string>(...values: T[]) {
  return oneOf(new Set(values));
}

export function text(max: number, required = false) {
  return checked(
    expectString,
    value => (!required || !!value.trim()) && (value.length <= max || Array.from(value).length <= max),
    `expected ${required ? "non-empty " : ""}text of at most ${max} characters`,
  );
}

export const identifier = text(160, true);
export const optionalId = nullable(text(160));
export const title = text(400, true);
export const timestamp = checked(
  expectString,
  value => /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)),
  "expected ISO date and time",
);
export const positive = checked(expectFiniteNumber, value => value > 0, "expected positive number");
export const nonNegative = checked(expectFiniteNumber, value => value >= 0, "expected non-negative number");
export const flag = defaulted(expectBoolean, false);
export const assetUrl = checked(
  text(600),
  value => value.startsWith("/api/v2/assets/"),
  "expected an asset URL",
);
export const mediaUrl = nullable(assetUrl);
