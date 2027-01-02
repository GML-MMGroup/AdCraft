import { expect, it } from "vitest";
import { formatTimeCode } from "../vendor/cutia/src/lib/time";

it.each([
  [4.6, 30, "00:00:04:18"],
  [60.3, 30, "00:01:00:09"],
  [3661.1, 30, "01:01:01:03"],
  [10 + 1 / 24, 24, "00:00:10:01"],
  [4.59999, 30, "00:00:04:17"],
  [2.9999999999999996, 30, "00:00:02:29"],
  [0.9999, 29.97, "00:00:00:29"],
] as const)("displays %s seconds at %s fps", (timeInSeconds, fps, expected) => {
  expect(formatTimeCode({ timeInSeconds, format: "HH:MM:SS:FF", fps })).toBe(expected);
});
