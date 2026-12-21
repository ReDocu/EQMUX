import { expect, test } from "vitest";
import { sanitize } from "./settings";

test("스크롤백 재생은 저장 상한 1,000줄 이하만 — 옛 2,000은 1,000으로 옮긴다 (B78)", () => {
  expect(sanitize({ scrollbackReplay: 250 }).scrollbackReplay).toBe(250);
  expect(sanitize({ scrollbackReplay: 1000 }).scrollbackReplay).toBe(1000);
  expect(sanitize({ scrollbackReplay: 2000 }).scrollbackReplay).toBe(1000);
  expect(sanitize({ scrollbackReplay: 777 }).scrollbackReplay).toBe(500);
});

test("창 닫기 — 기본은 tray, quit만 그대로 받는다 (W1 트레이)", () => {
  expect(sanitize({}).closeAction).toBe("tray");
  expect(sanitize({ closeAction: "quit" }).closeAction).toBe("quit");
  expect(sanitize({ closeAction: "x" as never }).closeAction).toBe("tray");
});

test("같이 써도 되는 폴더 — 글자만, 앞뒤 공백 떼고, 빈 칸 · 중복은 버린다", () => {
  expect(sanitize({}).boundaryAllow).toEqual([]);
  expect(sanitize({ boundaryAllow: [" D:/flutter ", "", "D:/flutter", 3 as never, "D:/x"] }).boundaryAllow).toEqual(["D:/flutter", "D:/x"]);
  expect(sanitize({ boundaryAllow: "D:/x" as never }).boundaryAllow).toEqual([]);
});
