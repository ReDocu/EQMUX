// 명령 기록 (FR-C-26) — 걸린 시간 표시
import { expect, test } from "vitest";
import { fmtDuration } from "./commands";

test("걸린 시간은 크기에 맞는 단위 하나로", () => {
  expect(fmtDuration(42)).toBe("42ms");
  expect(fmtDuration(1499)).toBe("1s");
  expect(fmtDuration(59_400)).toBe("59s");
  expect(fmtDuration(125_000)).toBe("2m 5s");
  expect(fmtDuration(-5)).toBe("0ms");
});
