// 에이전트 런타임 브리지 (PRD D) — agent_* 커맨드 + agent-state 이벤트 수신.
// 역할의 permissions → 실행 플래그 번역(§4.5.1)은 types.ts의 translatePermissions가 담당한다.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { flushInboxOnState } from "./conversation";
import { backend } from "./mock";
import { isTauri } from "./pty";
import { saveRoleFile } from "./roles";
import { settings } from "./settings";
import { beepWaiting } from "./sound";
import { noteCost } from "./budget";
import type { AgentCliId, AgentStatus, LaunchExtra, PendingTool, Permissions, RateLimit, RuntimeFlags, Session, StateReason, VersionGap } from "../types";
import { agentFlagsToString, cliOf, engineSwitched, runCliOf, sessionName, translatePermissions } from "../types";

/** 스폰 결과 (구현 요청 B) — Rust agent_spawn · agent_resume · agent_restart가 돌려준다 (launch::SpawnOut) */
export interface SpawnOut extends LaunchExtra {
  uuid: string;
  trustPrompt: boolean; // Claude가 폴더 신뢰 창을 띄운다 — 기본값이 'No, exit'라 사람이 페인에서 Yes를 골라야 한다
  reattached: boolean; // 이미 살아 있는 에이전트에 다시 붙었다 — 새로 띄운 것이 없다
}

/** 직무의 묻지 않고 돌릴 명령 (구현 요청 B 5번) — 슬롯 오버라이드와 무관하게 직무에서 온다 */
function allowCommandsOf(sessionId: string): string[] | undefined {
  const jobId = backend.listSessions().find((x) => x.id === sessionId)?.jobId;
  return backend.listJobs().find((j) => j.id === jobId)?.allowCommands;
}

/** 스폰 뒤 — 실제로 실린 플래그를 기억하고(B39), 신뢰 창이 뜰 폴더면 사람에게 알린다 (구현 요청 B 2번).
 *  다시 붙기만 했으면(P-8) 돌고 있는 프로세스의 플래그가 그대로이므로 덮지 않는다 */
export function afterSpawn(sessionId: string, cli: AgentCliId, f: RuntimeFlags, out: SpawnOut, flagsUuid: string | undefined, name?: string): void {
  if (out.reattached) return;
  backend.noteSpawnFlags(sessionId, agentFlagsToString(cli, f, flagsUuid, out), cli);
  if (out.trustPrompt) {
    const s = backend.listSessions().find((x) => x.id === sessionId);
    const label = name ?? (s ? sessionName(s, backend.listPersonas().find((p) => p.id === s.personaId)) : sessionId);
    // 토스트는 부를 때 싣는다 (pty.ts와 같다) — 화면 부품을 맨 위에서 import하면 node 테스트가 이 모듈을 못 싣는다
    void Promise.all([import("../components/ui"), import("../i18n")])
      .then(([ui, i18n]) => ui.notify(i18n.tf("{name} · 처음 여는 폴더 — 페인에서 Yes를 고르세요(기본값이 No, exit)", { name: label })))
      .catch(() => {});
  }
}

export interface AgentStateEvt {
  session: string;
  agentSession: string;
  status: string;
  waitingFor: string | null;
  sinceMs: number | null; // 이 상태로 들어간 시각 epoch ms (B19)
  activity: string | null; // 훅 2차 소스 (FR-D-15) — 현재 도구명
  subagents: number; // 동시 실행 서브에이전트 수 (FR-D-18)
  costUsd: number | null; // statusLine 누적 비용 (FR-D-19)
  resumable: boolean;
  version: string | null;
  exitCode: number | null;
  degraded: boolean; // 관측 저하 (FR-D-62·63, M34) — 낮은 신뢰 표시 (FR-G-27)
  seq?: number; // 순번 (P-4) — 전역 단조 증가. 스냅숏·이벤트 순서 역전 가드
  completed?: boolean; // 턴 완료 (0.5 C1) — Rust가 30초+ 턴의 Stop → idle에만 싣는다
  pendingTool?: PendingTool; // 기다리는 도구와 원문 (0.6 §13-4 · C2) — waiting일 때만
  pendingTools?: PendingTool[]; // 승인 카드 전부 (훅 점검 1번) — 훅이 기다리는 칸마다 한 장, 없으면 빈 칸이라 싣지 않는다
  stalled?: boolean; // 멈춘 세션 (0.6 A5 · C2) — busy일 때만
  contextPct?: number; // 컨텍스트 사용률 0–100 (0.6 토큰 #5 · W2) — 첫 응답 전에는 없다
  rateLimit?: RateLimit; // 요금제 한도 (0.6 F1 · W2) — API 키 사용자는 없다
  reason?: StateReason; // 상태 판정 근거 (0.6 §4 · W2)
  versionGap?: VersionGap; // 엔진 버전이 검증 범위 밖 (FR-D-62) — 있으면 degraded도 참
}

const STATUSES: AgentStatus[] = ["starting", "busy", "waiting", "shell", "idle", "dead"];

// 순서 역전 가드 (P-4) — 스냅숏(agent_snapshot)과 실시간 이벤트(agent-state)가 겹치는
// 창(웹뷰 재시작 직후)에서 더 오래된 페이로드가 나중에 도착해 신선한 상태를 덮지 않게 한다
const lastSeq = new Map<string, number>();

/** 이 페이로드가 이미 지나간 순번인가 (P-4). 참이면 통째로 버린다.
 *  통과한 순번은 그 세션의 새 하한이 된다 — 판정과 기록이 한 함수인 이유다. */
export function staleSeq(session: string, seq?: number): boolean {
  if (typeof seq !== "number") return false; // 순번 없는 옛 페이로드는 그대로 받는다
  const last = lastSeq.get(session);
  if (last !== undefined && seq < last) return true;
  lastSeq.set(session, seq);
  return false;
}

/** 이벤트 1건 반영 — 화면과 인박스는 순서 역전 가드를 같이 통과해야 한다.
 *  가드를 화면 쪽(applyEvt)에만 두면, 버려진 스테일 idle 페이로드로 인박스가 배출돼
 *  이미 busy로 넘어간 세션에 사람이 치던 줄로 주입이 끼어든다 (P-2). */
function accept(p: AgentStateEvt, fromSnapshot = false): void {
  if (staleSeq(p.session, p.seq)) return;
  applyEvt(p, fromSnapshot);
  // 인박스 전달 (M3) — idle 전이가 곧 턴 종료 신호다. 잠깐 두고 본다 (훅 점검 5번)
  if (p.status === "idle") settleThenFlush(p.session);
}

/** idle을 받고 인박스를 비우기까지 기다리는 시간 — Rust STOP_SETTLE(2초)과 같은 값. 다른 Stop 훅이 멈춤을 막으면(block)
 *  Claude는 곧 일을 잇는다: 그 사이 넣으면 이어지는 작업 한가운데 대화가 끼어든다 (훅 점검 5번) */
export const IDLE_SETTLE_MS = 2_000;
const settling = new Map<string, ReturnType<typeof setTimeout>>();

/** 그 세션이 IDLE_SETTLE_MS 뒤에도 쉬고 있으면 인박스를 비운다 — 그 사이 다시 온 idle은 시계를 새로 잰다 */
export function settleThenFlush(session: string): void {
  clearTimeout(settling.get(session));
  settling.set(
    session,
    setTimeout(() => {
      settling.delete(session);
      const s = backend.listSessions().find((x) => x.id === session);
      if (s?.status === "idle") flushInboxOnState(session, "idle");
    }, IDLE_SETTLE_MS),
  );
}

/** waiting 사운드 합침 간격 (FR-G-32) — Rust의 OS 알림 게이트(NOTIFY_MIN_INTERVAL_MS)와 같은 값.
 *  승인을 자주 묻는 에이전트에서 waiting↔busy가 오갈 때마다 울리던 것을 막는다 (B55) */
const SOUND_MIN_INTERVAL_MS = 60_000;
const lastBeep = new Map<string, number>();

/** Rust 이벤트(null 표기) → 목 백엔드 반영 페이로드(undefined 표기) — 수신부 공용 변환.
 *  fromSnapshot: 웹뷰 복구 스냅숏 반영 — '전이'가 아니므로 사운드를 내지 않는다 (B55) */
function applyEvt(p: AgentStateEvt, fromSnapshot = false): void {
  // waiting 사운드 (FR-G-34) — 진입 전이에만, 설정이 켜져 있을 때만 (기본 꺼짐, G6).
  // 음소거(FR-G-35) 대상이면 내지 않는다 — 세션 id 또는 소속 워크스페이스 id
  const prevSess = backend.listSessions().find((x) => x.id === p.session);
  const mutedList = settings().muted;
  const isMuted = mutedList.includes(p.session) || (prevSess && mutedList.includes(prevSess.workspaceId));
  if (p.status === "waiting" && prevSess?.status !== "waiting" && settings().waitingSound && !isMuted) {
    // OS 알림과 같은 게이트를 통과시킨다 (B55) — 설정 카드가 "창 포커스 시 · 억제 (FR-G-31)"를
    // 고정 정책으로 선언하는데 사운드만 그 밖에 있었다. 스냅숏은 전이가 아니라 초기값이다.
    const now = Date.now();
    const recent = (lastBeep.get(p.session) ?? 0) + SOUND_MIN_INTERVAL_MS > now;
    if (!fromSnapshot && !document.hasFocus() && !recent) {
      lastBeep.set(p.session, now);
      beepWaiting();
    }
  }
  noteCost(p.session, p.costUsd); // 하루 예산 (0.6 §13-6) — 스냅숏도 기준선으로 받는다(첫 값은 증분 0)
  backend.applyAgentState({
    session: p.session,
    agentSession: p.agentSession,
    status: STATUSES.includes(p.status as AgentStatus) ? (p.status as AgentStatus) : undefined,
    waitingFor: p.waitingFor ?? undefined,
    pendingTool: p.pendingTool ?? undefined,
    pendingTools: p.pendingTools ?? [],
    stalled: !!p.stalled,
    contextPct: p.contextPct,
    rateLimit: p.rateLimit,
    stateReason: p.reason,
    activity: p.activity ?? undefined,
    subagents: p.subagents,
    costUsd: p.costUsd ?? undefined,
    resumable: p.resumable,
    version: p.version ?? undefined,
    exitCode: p.exitCode ?? undefined,
    degraded: p.degraded,
    versionGap: p.versionGap,
    sinceMs: p.sinceMs ?? undefined,
    // 스냅숏은 전이가 아니다 — 지난 완료를 웹뷰 재시작 때 다시 켜지 않는다
    completed: !fromSnapshot && !!p.completed,
  });
}

let ready: Promise<void> | undefined;

/** agent-state 이벤트 → 목 백엔드 세션 갱신 → 전 화면(대시보드·셀·뱃지) 자동 반영 */
export function ensureAgentListeners(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  if (!ready) {
    ready = listen<AgentStateEvt>("agent-state", (e) => accept(e.payload)).then(() => {});
  }
  return ready;
}

/** 웹뷰 재시작 복구 (FR-C-06) — 살아 있는 PTY의 에이전트 상태 스냅숏을 끌어와
 *  목 백엔드에 반영한다. 스트림(agent-state)은 다음 변화부터만 오므로 초기값이 필요하다. */
export async function applyAgentSnapshot(): Promise<void> {
  if (!isTauri()) return;
  const states = await invoke<AgentStateEvt[]>("agent_snapshot").catch(() => [] as AgentStateEvt[]);
  // 스냅숏 시점에 이미 idle로 주차된 세션에는 앞으로 올 전이가 없다 (B49) — 여기서도 배출한다.
  // 그 사이 실시간 이벤트가 앞서 갔다면 스냅숏은 스테일이므로 accept가 통째로 버린다.
  for (const p of states) accept(p, true);
}

/** 에이전트 기동 (FR-D-01·02·40) — UUID는 Rust가 발급하고 반환한다.
 *  스폰 전에 역할 파일을 합성해 (FR-E-31) 주입(FR-D-05)이 항상 성립하게 한다.
 *  cli는 관리 기동 엔진 (M37) — 없으면 claude. 권한 플래그는 Claude 모양 하나로 보내고 Rust가
 *  엔진별로 번역한다 (권한의 원천과 번역표는 하나여야 한다). */
export async function spawnAgent(
  sessionId: string,
  wsId: string,
  cwd: string,
  name: string,
  permissions: Permissions,
  cols: number,
  rows: number,
  cli: AgentCliId = "claude",
  carryRecap = false, // 새로 시작 (토큰 #6) — Rust가 마지막 요약을 시작 안내문 끝에 자료로 붙인다
): Promise<string> {
  await ensureAgentListeners();
  await saveRoleFile(sessionId);
  const f = translatePermissions(permissions, allowCommandsOf(sessionId));
  const out = await invoke<SpawnOut>("agent_spawn", {
    id: sessionId,
    workspace: wsId,
    cwd,
    name,
    permissionMode: f.permissionMode,
    disallowedTools: f.disallowedTools,
    allowedTools: f.allowedTools,
    cols,
    rows,
    cli,
    ...(carryRecap ? { carryRecap: true } : {}),
  });
  // 실제로 넘긴 플래그를 그대로 기억한다 (B39) — 권한 파일이 나중에 바뀌어도 돌고 있는
  // 프로세스의 플래그는 이 값이다. 다시 계산하면 '실제'가 아니라 '현재 설정'이 된다.
  // Codex의 uuid는 자리표시라 여기 싣지 않는다 — 진짜 id는 SessionStart 훅이 agent-state로 알려준다
  afterSpawn(sessionId, cli, f, out, cli === "codex" ? undefined : out.uuid, name);
  return out.uuid;
}

/** 새로 시작 (요약 이월) 버튼을 보일까 — 죽은 역할 세션이고 넘길 요약이 있을 때만.
 *  요약이 없으면 그냥 기동과 같아 뜻이 없다 */
export const canStartFresh = (s: Session): boolean => s.status === "dead" && !!s.personaId && !!s.lastRecap;

/** 새로 시작 (요약 이월) — 새 uuid로 새 대화를 연다(재개 아님). 첫 프롬프트로 넣지 않으므로 사람이
 *  치기 전에는 턴이 돌지 않는다. 이전 대화의 재개 앵커는 새 uuid로 바뀐다. 실패는 오류 문구로 돌려준다 */
export async function startFresh(s: Session, cols: number, rows: number): Promise<string | undefined> {
  if (!isTauri()) return undefined;
  const p = s.permOverride ?? backend.listJobs().find((j) => j.id === s.jobId)?.permissions;
  if (!p) return "직무 권한을 찾을 수 없습니다 — 역할을 다시 지정하세요";
  const persona = backend.listPersonas().find((x) => x.id === s.personaId);
  try {
    await spawnAgent(s.id, s.workspaceId, s.cwd, sessionName(s, persona), p, cols, rows, cliOf(s), true);
  } catch (err) {
    return String(err);
  }
  return undefined;
}

/** 재개 (FR-D-21~23) — 사용자 트리거 전용. 앱 재시작 후엔 스토어 매핑으로 복원된다. */
export async function resumeAgent(
  sessionId: string,
  wsId: string,
  cwd: string,
  name: string,
  permissions: Permissions,
  cols: number,
  rows: number,
  cli: AgentCliId = "claude",
): Promise<string> {
  await saveRoleFile(sessionId); // 복원 세션도 최신 편성으로 합성한 뒤 재개한다
  const f = translatePermissions(permissions, allowCommandsOf(sessionId));
  const out = await invoke<SpawnOut>("agent_resume", {
    id: sessionId,
    workspace: wsId,
    cwd,
    name,
    permissionMode: f.permissionMode,
    disallowedTools: f.disallowedTools,
    allowedTools: f.allowedTools,
    cols,
    rows,
    cli,
  });
  // 재개는 돌던 묻지 않고 돌릴 명령을 잇는다(Rust) — 실제로 실린 목록은 out.allowedTools가 말한다
  afterSpawn(sessionId, cli, f, out, out.uuid, name);
  return out.uuid;
}

/** 권한 변경 재시작 (E11′ · FR-D-26) — 재개 기반, 대화 유지. 슬롯 엔진(cli)을 함께 보낸다 (B82):
 *  돌던 엔진과 다르면 Rust가 새 엔진으로 새로 시작한다(엔진 사이에 대화 이월 없음) */
export async function restartAgent(
  sessionId: string,
  permissions: Permissions,
  cols: number,
  rows: number,
  cli: AgentCliId = "claude",
): Promise<string> {
  await saveRoleFile(sessionId); // 바뀐 permissions가 frontmatter에 실려야 한다 (FR-E-46)
  const f = translatePermissions(permissions, allowCommandsOf(sessionId));
  const out = await invoke<SpawnOut>("agent_restart", {
    id: sessionId,
    permissionMode: f.permissionMode,
    disallowedTools: f.disallowedTools,
    allowedTools: f.allowedTools,
    cols,
    rows,
    cli,
  });
  // Codex로 새로 뜬 uuid는 자리표시다 — spawnAgent와 같은 규칙 (B82)
  const fresh = engineSwitched({ ...backend.listSessions().find((x) => x.id === sessionId), cli });
  afterSpawn(sessionId, cli, f, out, cli === "codex" && fresh ? undefined : out.uuid);
  return out.uuid;
}

// ── 승인함 응답 (0.6 §13-4 · C2 approval_respond — W2) ──
// 사람이 누른 [허용] · [거부] · [이 실행 동안 허용]을 전달만 한다. 오래 남는 "항상 허용"은 없다(역할 파일 권한 ·
// 묻지 않고 돌릴 명령의 일). [이 실행 동안 허용]의 규칙은 Claude Code 프로세스의 메모리(행선지 session)에만 걸리고,
// 앱은 어디에도 저장하지 않는다 — 재개 · 권한 재시작하면 다시 묻는다 (구현 요청 B 6번 · 사용자 결정 2026-12-24).
// 누르기 직전에 같은 도구로 아직 기다리는지 본다 — 그사이 페인에서 먼저 답했으면 아무것도 넣지 않는다.
// Rust도 같은 확인을 한 번 더 한다(키를 넣는 순간 기준).

/** 훅이 앱의 답을 기다려 주는 시간 — Rust APPROVAL_WAIT(570초)와 같은 값. 넘으면 훅이 손을 뗀다 (B212) */
export const APPROVAL_WAIT_MS = 570_000;

type Inline = Pick<Session, "status" | "pendingTool" | "pendingTools"> & { cli?: AgentCliId; spawnCli?: AgentCliId; sinceMs?: number };

/** 승인 카드 전부 (훅 점검 1번) — 카드 목록이 없는 옛 페이로드 · 목 시드는 첫 장 하나로 본다. waiting이 아니면 없다. 순수 함수 */
export const cardsOf = (s: Inline): PendingTool[] =>
  s.status !== "waiting" ? [] : (s.pendingTools ?? (s.pendingTool ? [s.pendingTool] : []));

/** 훅이 기다리는 도구 승인 카드인가 — 엔진은 슬롯(cli)이 아니라 돌고 있는 프로세스(spawnCli)로 본다 (B267):
 *  승인 대기 중 슬롯을 Codex로 바꾸면 버튼이 사라졌고, 반대면 버튼이 보이고 NO_HOOK이 났다 */
const hookCard = (s: Inline, p: PendingTool): boolean => s.status === "waiting" && p.kind === "tool" && runCliOf(s) !== "codex";

/** 그 카드의 훅이 기다린 시간 — 칸의 시작 시각이 있으면 카드마다 잰다 (훅 점검 12번). 칸이 없는 카드(시한이 지나
 *  Rust가 칸을 걷은 뒤)는 세션이 기다린 시간으로 본다 (B212) */
const cardAge = (s: Inline, p: PendingTool, now: number): number => {
  const waited = s.sinceMs ?? 0; // 늘 읽는다 — 30초마다 갱신되는 이 값이 카드의 시한도 다시 재게 한다(화면 반응성)
  return p.sinceMs ? now - p.sinceMs : waited;
};

/** 도구 승인 카드인데 앱이 기다리는 시간이 지났다 — 버튼 대신 '페인에서 답하세요'를 보인다 (B212). 순수 함수 */
export const cardExpired = (s: Inline, p: PendingTool, now = Date.now()): boolean =>
  hookCard(s, p) && cardAge(s, p, now) >= APPROVAL_WAIT_MS;

/** 이 카드에서 바로 답할 수 있는가 — 훅이 기다리는 칸(id)이 있는 도구 승인만. 질문 · 계획 승인은 답을 고르는 일이라
 *  페인에서 한다. Codex는 훅 대기를 만들지 않고, 칸이 없는 카드(고정만 남았다 · 레지스트리만 본 대기)는 답이 갈 곳이 없다. 순수 함수 */
export const cardAnswerable = (s: Inline, p: PendingTool, now = Date.now()): boolean =>
  hookCard(s, p) && !!p.id && !cardExpired(s, p, now);

/** 이 카드에 [이 실행 동안 허용]을 거는가 (구현 요청 B 6번 · 사용자 결정 2026-12-24 "이 실행 동안만") — 바로 답할 수 있는
 *  도구 승인(칸 id · Codex 아님 · 시한 안)이고, 저장소 경계가 물은 창이 아니고(가드가 규칙보다 먼저 돌아 세션 규칙으로는
 *  경계가 다시 묻는다), 걸러 내고 남은 규칙이 있다. 순수 함수 */
export const cardRunAllowable = (s: Inline, p: PendingTool, now = Date.now()): boolean =>
  cardAnswerable(s, p, now) && !p.boundary && (p.runRules?.length ?? 0) > 0;

/** 승인함에서 바로 답할 카드가 하나라도 있는가 (대화 탭 안내). 순수 함수 */
export function canRespondInline(s: Inline, now = Date.now()): boolean {
  return cardsOf(s).some((p) => cardAnswerable(s, p, now));
}

/** 세션의 첫 카드가 시한을 넘겼다 (옛 경로 — 카드 하나짜리 화면). 순수 함수 */
export const approvalExpired = (s: Inline, now = Date.now()): boolean => cardsOf(s).some((p) => cardExpired(s, p, now));

/** 누르기 직전 확인 — 화면에 보인 카드를 훅이 아직 기다리는가. 칸 번호가 있으면 그 칸이어야 하고, 도구 · 원문도 같아야 한다.
 *  순수 함수 */
export function stillWaitingFor(s: Inline | undefined, seen: PendingTool): boolean {
  if (!s) return false;
  return cardsOf(s).some((p) => (!seen.id || p.id === seen.id) && p.tool === seen.tool && p.input === seen.input);
}

/** 응답 실패 이유 (C2 — W2가 코드로 준다). NOT_WAITING=이미 답함 · OTHER_TOOL=다른 도구를 기다림 · NO_HOOK=앱이 답할 길이 없다
 *  ERROR=호출 자체가 실패했다 (B212 — 예전엔 NO_HOOK으로 바꿔 같은 문구가 나왔다) */
export type ApprovalReason = "NOT_WAITING" | "OTHER_TOOL" | "NO_HOOK" | "ERROR" | "BAD_FOLDER";

/** 답은 엔진의 권한 훅이 기다리다 받는다 (Q1 (b)) — 페인의 승인 창도 그대로 떠 있고, 먼저 온 답이 이긴다.
 *  사람이 본 도구 · 원문도 함께 보낸다 — Rust는 훅이 기다리는 원문과 같을 때만 넘긴다 (훅 점검 4번: 이름만 같은
 *  다른 명령이 허용되지 않게). forRun: [이 실행 동안 허용] — 카드에 보인 규칙 글도 보내고, Rust는 칸의 규칙과 같을 때만
 *  허용 결정에 싣는다 (구현 요청 B 6번) */
export async function approvalRespond(
  sessionId: string,
  seen: PendingTool,
  allow: boolean,
  forRun = false,
  share?: string,
): Promise<{ ok: boolean; reason?: ApprovalReason; shared?: string }> {
  const s = backend.listSessions().find((x) => x.id === sessionId);
  if (!s || s.status !== "waiting") return { ok: false, reason: "NOT_WAITING" };
  if (!stillWaitingFor(s, seen)) return { ok: false, reason: "OTHER_TOOL" };
  // 규칙 없이 [이 실행 동안 허용]을 보내면 한 번 허용이 된다 — 사람이 고른 것과 다르니 보내지 않는다
  if (forRun && !(allow && seen.runRules?.length)) return { ok: false, reason: "OTHER_TOOL" };
  if (!isTauri()) return { ok: false, reason: "NO_HOOK" };
  // 칸 번호(id)로 그 훅에 보낸다 — Rust는 훅이 받는 순간 아직 붙어 있었는지까지 보고 ok를 준다 (훅 점검 1번)
  const args = {
    session: sessionId,
    allow,
    seenTool: seen.tool,
    seenInput: seen.input,
    id: seen.id ?? null,
    runRules: forRun ? seen.runRules : null,
    // [이 폴더 같이 쓰기] (경계 작업 10번) — Rust가 폴더를 다시 보고, 허용이 훅에 닿았을 때만 shared로 돌려준다
    share: allow && !forRun && share ? share : null,
  };
  return invoke<{ ok: boolean; reason?: ApprovalReason; shared?: string }>("approval_respond", args).catch(() => ({
    ok: false,
    reason: "ERROR" as const,
  }));
}
