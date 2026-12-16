// 이벤트 피드 — 셸 하나의 종료는 한 줄 (U175)
import { expect, test } from "vitest";
import { dropExitTwins, feedLevel, feedTime, mergeFeed, olderCursor } from "./events";
import type { EventRow, FeedEvent } from "./events";
import { headContinues } from "./feedPager";

test("오늘이 아닌 이벤트는 날짜를 붙인다 — 오늘 것은 시각만 (U179)", () => {
  const now = new Date(2026, 10, 3, 21, 45);
  expect(feedTime(new Date(2026, 10, 3, 0, 4).getTime(), now)).toBe("00:04");
  expect(feedTime(new Date(2026, 10, 2, 23, 55).getTime(), now)).toBe("11/02 23:55");
  expect(feedTime(new Date(2025, 10, 3, 9, 5).getTime(), now)).toBe("11/03 09:05"); // 한 해 전 같은 날은 오늘이 아니다
});

const row = (id: number, ts: number, kind: string, payload: string | null, sessionId = "shell1@w"): EventRow => ({ id, ts, sessionId, kind, payload });

test("같은 세션 · 같은 때의 dead와 '프로세스 종료'는 session-exit 한 줄로 접힌다", () => {
  const rows = [
    row(3, 1000, "session-exit", "None"),
    row(2, 1001, "agent-state", "dead"),
    row(1, 1002, "state", "프로세스 종료 · exit ?"),
  ];
  expect(dropExitTwins(rows).map((r) => r.id)).toEqual([3]);
});

test("짝 없는 dead · 다른 세션 · 먼 시각은 남긴다", () => {
  const rows = [
    row(4, 1000, "session-exit", "Some(0)"),
    row(3, 1000, "agent-state", "dead", "shell2@w"), // 다른 세션
    row(2, 60_000, "agent-state", "dead"), // 한참 뒤 — 다른 종료
    row(1, 1000, "agent-state", "busy"),
  ];
  expect(dropExitTwins(rows).map((r) => r.id)).toEqual([4, 3, 2, 1]);
});

// 0.6.2 QA eqmux-32
test("로그 레벨은 번역 전 원문으로 — 에이전트 종료는 '종료됨'으로 보여도 ERROR다 (B309)", () => {
  const lv = (kind: string, payload: string | null) => feedLevel({ kind, payload });
  expect(lv("agent-state", "dead")).toBe("error");
  expect(lv("agent-state", "waiting · 도구 승인")).toBe("warn");
  expect(lv("agent-state", "idle")).toBe("info");
  expect(lv("session-exit", "Some(1)")).toBe("error");
  expect(lv("session-exit", "Some(0)")).toBe("info");
  expect(lv("session-exit", "None")).toBe("info");
  expect(lv("state", "busy → dead")).toBe("error");
  expect(lv("state", "dead → busy · 재개")).toBe("info"); // 재개는 오류가 아니다
  expect(lv("state", "busy → waiting")).toBe("warn");
  expect(lv("state", "프로세스 종료 · exit 2")).toBe("error");
});

const fe = (workspaceId: string, id: number, ts: number): FeedEvent => ({ id, ts, time: "", workspaceId, kind: "app", message: "" });

test("다음 쪽 커서는 워크스페이스마다 보인 가장 오래된 id다 (FR-G-43)", () => {
  const c = olderCursor([fe("a", 9, 900), fe("b", 4, 800), fe("a", 7, 700)]);
  expect(c.get("a")).toBe(7);
  expect(c.get("b")).toBe(4);
  expect(c.has("c")).toBe(false); // 보인 것이 없으면 처음부터 — 첫 쪽에 못 든 것은 전부 더 오래되었다
});

test("쪽을 합치면 새것부터 · 같은 행은 한 번", () => {
  const m = mergeFeed([fe("a", 2, 200), fe("b", 2, 300)], [fe("a", 2, 200), fe("a", 1, 100)]);
  expect(m.map((e) => `${e.workspaceId}${e.id}`)).toEqual(["b2", "a2", "a1"]); // 다른 워크스페이스의 같은 id는 다른 행이다
});

test("새로 읽은 첫 쪽이 앞 첫 쪽과 겹치지 않으면 이어지지 않는다 — 더 읽은 쪽을 버릴 때", () => {
  const prev = [fe("a", 5, 500), fe("a", 4, 400)];
  expect(headContinues(prev, [fe("a", 6, 600), fe("a", 5, 500)], 2)).toBe(true);
  expect(headContinues(prev, [fe("a", 8, 800), fe("a", 7, 700)], 2)).toBe(false); // 사이의 6이 빠진다
  expect(headContinues(prev, [fe("a", 8, 800)], 2)).toBe(true); // 한 쪽을 못 채웠으면 전부 읽은 것이다
  expect(headContinues([], [fe("a", 8, 800), fe("a", 7, 700)], 2)).toBe(true);
});
