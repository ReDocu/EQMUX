// idle 뒤 인박스 배출 (훅 점검 5번) — 다른 Stop 훅이 멈춤을 막으면(block) Claude는 곧 일을 잇는다.
// idle을 받자마자 비우면 이어지는 작업 한가운데 대화가 끼어든다 — 잠깐 두고 여전히 쉬면 비운다
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
vi.mock("./conversation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./conversation")>()),
  flushInboxOnState: vi.fn(),
}));
import { flushInboxOnState } from "./conversation";
import { IDLE_SETTLE_MS, settleThenFlush } from "./agent";
import { backend } from "./mock";

describe("idle 뒤 인박스 배출 (훅 점검 5번)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(flushInboxOnState).mockClear();
  });
  const sess = () => backend.listSessions()[0];

  test("기다린 뒤에도 쉬면 비운다", () => {
    const s = sess();
    s.status = "idle";
    settleThenFlush(s.id);
    vi.advanceTimersByTime(IDLE_SETTLE_MS - 1);
    expect(flushInboxOnState).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(flushInboxOnState).toHaveBeenCalledWith(s.id, "idle");
  });

  test("그 사이 다시 일하면 두고, 다시 온 idle은 시계를 새로 잰다", () => {
    const s = sess();
    s.status = "idle";
    settleThenFlush(s.id);
    s.status = "busy"; // 다른 Stop 훅이 막아 일을 잇는다
    vi.advanceTimersByTime(IDLE_SETTLE_MS);
    expect(flushInboxOnState).not.toHaveBeenCalled();
    s.status = "idle";
    settleThenFlush(s.id);
    vi.advanceTimersByTime(IDLE_SETTLE_MS - 500);
    settleThenFlush(s.id); // 또 idle — 새로 잰다
    vi.advanceTimersByTime(IDLE_SETTLE_MS - 1);
    expect(flushInboxOnState).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(flushInboxOnState).toHaveBeenCalledTimes(1);
  });
});
