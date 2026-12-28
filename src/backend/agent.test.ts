// 순서 역전 가드 단위 테스트 (P-4) — 스냅숏(agent_snapshot)과 실시간 이벤트(agent-state)가
// 겹치는 창(웹뷰 재시작 직후)에서 더 오래된 페이로드가 신선한 상태를 덮지 않아야 한다.
// 화면 반영과 인박스 배출이 이 판정 하나를 공유한다 — 갈리면 버려진 idle로 인박스가 배출돼
// 이미 busy로 넘어간 세션에 주입이 끼어든다 (P-2).
import { describe, expect, test } from "vitest";
import {
  APPROVAL_WAIT_MS,
  approvalExpired,
  canRespondInline,
  cardAnswerable,
  cardExpired,
  cardRunAllowable,
  cardsOf,
  staleSeq,
  stillWaitingFor,
} from "./agent";

describe("staleSeq", () => {
  test("순번이 앞으로 가면 받고, 뒤로 가면 버린다", () => {
    expect(staleSeq("a@ws", 10)).toBe(false);
    expect(staleSeq("a@ws", 11)).toBe(false);
    expect(staleSeq("a@ws", 9)).toBe(true); // 뒤늦게 도착한 스냅숏
    expect(staleSeq("a@ws", 12)).toBe(false); // 하한은 11 그대로 — 버린 값이 덮지 않았다
  });

  test("같은 순번은 통과시킨다 — 재적용은 멱등이고, 막으면 스냅숏 초기값을 잃는다", () => {
    expect(staleSeq("b@ws", 5)).toBe(false);
    expect(staleSeq("b@ws", 5)).toBe(false);
  });

  test("세션마다 하한이 따로다 — 남의 세션 순번이 내 이벤트를 버리지 않는다", () => {
    expect(staleSeq("c@ws", 100)).toBe(false);
    expect(staleSeq("d@ws", 1)).toBe(false);
  });

  test("순번 없는 페이로드는 그대로 받는다 (FR-D-64 부분 파싱)", () => {
    expect(staleSeq("e@ws", 50)).toBe(false);
    expect(staleSeq("e@ws", undefined)).toBe(false);
    expect(staleSeq("e@ws", 49)).toBe(true); // 하한은 여전히 50
  });
});

describe("승인함 (§13-4 · C2)", () => {
  // 훅이 기다리는 칸(id)이 있는 카드 — 앱에서 답한다 (훅 점검 1번)
  const bash = { tool: "Bash", input: "npm publish", kind: "tool" as const, id: 7 };
  const now = 1_000_000_000;
  test("도구 승인만 바로 답하고, 질문·계획은 페인으로", () => {
    expect(canRespondInline({ status: "waiting", pendingTool: bash }, now)).toBe(true);
    expect(canRespondInline({ status: "waiting", pendingTool: { ...bash, kind: "question" } }, now)).toBe(false);
    expect(canRespondInline({ status: "busy", pendingTool: bash }, now)).toBe(false);
  });
  test("칸이 없는 카드는 답할 곳이 없다 — 고정만 남았거나 훅 이전 세션 (훅 점검 1 · 6번)", () => {
    const pinned = { ...bash, id: undefined };
    expect(canRespondInline({ status: "waiting", pendingTool: pinned }, now)).toBe(false);
    expect(cardAnswerable({ status: "waiting" }, pinned, now)).toBe(false);
  });
  test("Codex · 시한(570초)이 지난 대기는 버튼을 내지 않는다 (B212)", () => {
    expect(canRespondInline({ status: "waiting", pendingTool: bash, cli: "codex" }, now)).toBe(false);
    // 칸이 없는 카드(시한이 지나 Rust가 칸을 걷었다)는 세션이 기다린 시간으로 본다
    const pinned = { ...bash, id: undefined };
    expect(approvalExpired({ status: "waiting", pendingTool: pinned, sinceMs: APPROVAL_WAIT_MS }, now)).toBe(true);
    expect(approvalExpired({ status: "waiting", pendingTool: pinned, sinceMs: 1000 }, now)).toBe(false);
    expect(approvalExpired({ status: "waiting", pendingTool: pinned, cli: "codex", sinceMs: APPROVAL_WAIT_MS }, now)).toBe(false);
  });
  test("시한은 카드마다 잰다 — 칸의 시작 시각 기준 (훅 점검 12번)", () => {
    const fresh = { ...bash, sinceMs: now - 1000 };
    const old = { ...bash, id: 8, input: "rm -rf dist", sinceMs: now - APPROVAL_WAIT_MS };
    // 세션은 오래 기다렸어도(앞선 질문 · 다른 요청) 방금 온 요청은 답할 수 있다
    const s = { status: "waiting" as const, pendingTools: [fresh, old], sinceMs: APPROVAL_WAIT_MS * 2 };
    expect(cardAnswerable(s, fresh, now)).toBe(true);
    expect(cardAnswerable(s, old, now)).toBe(false);
    expect(cardExpired(s, old, now)).toBe(true);
    expect(canRespondInline(s, now)).toBe(true);
  });
  test("엔진은 슬롯(cli)이 아니라 돌고 있는 프로세스(spawnCli)로 본다 (B267)", () => {
    // Claude가 기다리는 중 슬롯을 Codex로 바꿨다 — 훅은 그대로 기다린다
    expect(canRespondInline({ status: "waiting", pendingTool: bash, cli: "codex", spawnCli: "claude" }, now)).toBe(true);
    const pinned = { ...bash, id: undefined };
    expect(approvalExpired({ status: "waiting", pendingTool: pinned, cli: "codex", spawnCli: "claude", sinceMs: APPROVAL_WAIT_MS }, now)).toBe(true);
    // 돌고 있는 것이 Codex면 슬롯이 Claude여도 훅 대기가 없다
    expect(canRespondInline({ status: "waiting", pendingTool: bash, spawnCli: "codex" }, now)).toBe(false);
  });
  test("[이 실행 동안 허용]은 바로 답할 수 있는 카드에, 경계가 묻지 않았고 남은 규칙이 있을 때만 (구현 요청 B 6번)", () => {
    const run = { ...bash, runRules: ["Bash(npm publish *)"], sinceMs: now - 1000 };
    const s = { status: "waiting" as const, pendingTools: [run] };
    expect(cardRunAllowable(s, run, now)).toBe(true);
    // 남은 규칙이 없다 — 실행기 · 와일드카드만 · 홈 경로라 Rust가 걷었거나 제안이 없었다
    expect(cardRunAllowable(s, { ...run, runRules: [] }, now)).toBe(false);
    expect(cardRunAllowable(s, { ...run, runRules: undefined }, now)).toBe(false);
    // 저장소 경계가 물은 창 — 세션 규칙으로는 경계가 다시 묻는다
    expect(cardRunAllowable(s, { ...run, boundary: { reason: "저장소 밖 경로", folders: ["/w/other"] } }, now)).toBe(false);
    // 답할 칸이 없다 · 질문 · 시한이 지났다 · Codex
    expect(cardRunAllowable(s, { ...run, id: undefined }, now)).toBe(false);
    expect(cardRunAllowable(s, { ...run, kind: "question" }, now)).toBe(false);
    expect(cardRunAllowable(s, { ...run, sinceMs: now - APPROVAL_WAIT_MS }, now)).toBe(false);
    expect(cardRunAllowable({ ...s, spawnCli: "codex" }, run, now)).toBe(false);
    expect(cardRunAllowable({ status: "busy" }, run, now)).toBe(false);
    // 버튼이 없어도 [허용] · [거부]는 그대로다
    expect(cardAnswerable(s, { ...run, runRules: [] }, now)).toBe(true);
  });
  test("카드 목록이 정본이다 — 없으면 첫 장 하나로 본다 (옛 페이로드 · 목 시드)", () => {
    const other = { ...bash, id: 9, input: "npm test" };
    expect(cardsOf({ status: "waiting", pendingTool: bash, pendingTools: [bash, other] })).toHaveLength(2);
    expect(cardsOf({ status: "waiting", pendingTool: bash })).toEqual([bash]);
    expect(cardsOf({ status: "waiting", pendingTool: bash, pendingTools: [] })).toEqual([]);
    expect(cardsOf({ status: "busy", pendingTool: bash, pendingTools: [bash] })).toEqual([]);
  });
  test("누르기 직전 — 같은 칸 · 도구 · 원문으로 아직 기다릴 때만 넣는다", () => {
    const other = { ...bash, id: 9, input: "npm test" };
    const s = { status: "waiting" as const, pendingTools: [bash, other] };
    expect(stillWaitingFor(s, bash)).toBe(true);
    expect(stillWaitingFor(s, other)).toBe(true); // 두 번째 카드도 답할 수 있다
    expect(stillWaitingFor(s, { ...bash, id: 9 })).toBe(false); // 칸 번호가 다르면 남의 카드다
    expect(stillWaitingFor({ status: "busy", pendingTool: undefined }, bash)).toBe(false);
    expect(stillWaitingFor({ status: "waiting", pendingTool: { ...bash, input: "rm -rf x" } }, bash)).toBe(false);
    expect(stillWaitingFor(undefined, bash)).toBe(false);
  });
});

// 스폰 결과 (구현 요청 B) — 실제로 실린 --allowedTools · --add-dir이 '실제 실행 플래그'에 남아야 한다.
// 이미 살아 있는 에이전트에 다시 붙기만 했으면(P-8) 돌고 있는 프로세스의 플래그를 덮지 않는다
import { afterSpawn } from "./agent";
import { backend } from "./mock";
import { translatePermissions } from "../types";

describe("스폰 결과 (구현 요청 B)", () => {
  test("새로 띄우면 실린 인자를 기억하고, 다시 붙기만 했으면 덮지 않는다", () => {
    const id = "kai@academy";
    const f = translatePermissions({ write: true, commit: true, push: true });
    const out = { uuid: "u1", addDirs: ["/u/wt"], allowedTools: ["Read(//u/r/**)"], trustPrompt: false, reattached: false };
    afterSpawn(id, "claude", f, out, "u1");
    const flags = backend.listSessions().find((x) => x.id === id)?.spawnFlags;
    expect(flags).toBe("--permission-mode acceptEdits --allowedTools Read(//u/r/**) --add-dir /u/wt --session-id u1");
    afterSpawn(id, "claude", f, { ...out, uuid: "u2", addDirs: [], allowedTools: [], reattached: true }, "u2");
    expect(backend.listSessions().find((x) => x.id === id)?.spawnFlags).toBe(flags);
  });
});
