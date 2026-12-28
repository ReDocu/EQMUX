// MockBackend — SessionService(PRD C §7.1)의 프런트 소비 표면을 흉내 낸다.
// M1에서 TauriBackend(invoke/Channel)로 교체하며, 화면은 Backend 인터페이스만 안다 (C9 모듈 경계).
// 컬렉션은 createMutable 프록시다 — in-place 변경이 곧 반응성이라, 상세 모달·<For> 행처럼
// tick()을 다시 읽지 않는 표면도 즉시 갱신된다 (B1~B4 재발 방지).
import { invoke } from "@tauri-apps/api/core";
import { createMutable } from "solid-js/store";
import { forgetAgent, isTauri, killPty } from "./pty";
import { killServerTerm } from "./ports";
import { HARD_MAX_SLOTS, maxSlots } from "./settings";

/** 동시에 열어 둘 수 있는 워크스페이스 수 (B9) — 등록은 무제한이고 오픈만 제한된다.
 *  화면(대시보드 "열기")이 상한을 미리 알아야 조용한 no-op이 되지 않는다 */
export const MAX_OPEN_WORKSPACES = 10;
import { AGENT_CLI_LABEL, agentAttached, cliOf, handoffReport, MESSAGES_PER_WS, pickAutoName, planCastingSlots, projectStem, sessionName, sessionNameError, trimStream } from "../types";
import type { AgentCliId } from "../types";
import type { EnvFile } from "./env";
import type { WorktreeInfo } from "./git";
import type {
  AgentStateApply,
  ConversationMessage,
  EventRecord,
  Job,
  Mission,
  Permissions,
  Persona,
  Session,
  StoreUsage,
  TeamSlotHydrate,
  Workspace,
} from "../types";

export interface Backend {
  listWorkspaces(): Workspace[];
  listSessions(): Session[];
  listMissions(): Mission[];
  listJobs(): Job[];
  listPersonas(): Persona[];
  listEvents(): EventRecord[];
  listMessages(): ConversationMessage[];
  /** 저장소 사용량 (목) — wsName을 주면 그 워크스페이스의 db 파일명으로 표기한다 (B6) */
  storeUsage(wsName?: string): StoreUsage;
  /** 상태 변경 방송 (FR-C-43) — MockBackend는 타이머로 경과 시간만 진행시킨다 */
  subscribe(cb: () => void): () => void;

  // ── M0 목 mutation — M1에서 SessionService invoke로 교체 ──
  sendMessage(from: string, to: string, type: ConversationMessage["type"], body: string): void;
  /** 모두 읽음 — wsId를 주면 그 워크스페이스 스트림만 (B51) */
  markAllRead(wsId?: string): void;
  /** 메시지 원장 실측으로 그 워크스페이스 스트림을 교체 (PRD F) — Tauri에서만 호출된다 */
  hydrateMessages(wsId: string, list: ConversationMessage[]): void;
  /** message-new 이벤트 1건 반영 — 이미 있는 id는 무시한다. 상한으로 옛 메시지를 걷어냈으면 true */
  appendMessage(m: ConversationMessage): boolean;
  /** 미확인 해제 (FR-G-44) — 그 세션의 페인을 보거나 상세를 열면 해제된다 */
  markSeen(sessionId: string): void;
  /** 모두 확인 (FR-G-47) */
  markAllSeen(wsIds?: string[]): void;
  /** 턴 완료 칩만 내린다 (0.5) — 창이 포커스인 채 그 페인이 3초 보였을 때 */
  markDoneSeen(sessionId: string): void;
  /** 이 세션이 받은 handoff·ask 가운데 그 뒤로 report --done을 보내지 않은 것이 있는가 */
  openHandoff(sessionId: string): boolean;
  resumeSession(id: string): void;
  stopSession(id: string): void;
  restartSession(id: string, fresh?: boolean): void;
  applyCasting(wsId: string, slots: { personaId: string; jobId: string }[]): void;
  /** 캐스팅이 각 페르소나를 넣을 슬롯 (0.5) — 남는 세션은 지금 슬롯, 새 것은 빈 슬롯. 없으면 undefined */
  planCasting(wsId: string, personaIds: string[]): (number | undefined)[];
  /** 기본 터미널 (S9u2S) — 역할 없는 셸 세션을 빈 슬롯에 시작한다. 이미 있으면 재사용. */
  /** 기본 터미널 열기 — 죽어 있던 세션을 되살린 경우 그 세션을 돌려준다.
   *  호출부가 PTY를 다시 스폰해야 한다 (B58): 상태만 shell로 되돌리면 프로세스 없이
   *  '실행 중'으로 남아 입력이 전부 증발한다 */
  startDefaultTerminal(wsId: string, shell?: string): Session | undefined;
  /** 종료된 역할 없는 셸 세션을 같은 슬롯 · 같은 이름으로 되살린다 (S25) — 되살렸으면 그 세션.
   *  startDefaultTerminal과 같이 호출부가 PTY를 다시 스폰한다 (B58) */
  reviveTerminal(id: string, shell?: string): Session | undefined;
  /** 슬롯에 터미널 추가 — 페르소나·직무 없이 빈 슬롯 하나를 셸 세션으로 채운다.
   *  cwd를 주면 그 경로에서 시작한다 (M36 — git 패널의 워크트리 셸 열기) */
  addTerminal(wsId: string, shell?: string, cwd?: string, name?: string, slot?: number): Session | undefined;
  /** 슬롯에 역할 세션 추가 — 스폰 시점에 권한 플래그가 결정되므로 재시작이 필요 없다.
   *  만들어진 세션을 돌려준다 — 부르는 쪽이 셸이 뜬 뒤의 행동(에이전트 기동)을 걸 수 있게 */
  addRoleSession(
    wsId: string,
    personaId: string,
    jobId: string,
    opts?: { cwd?: string; worktree?: boolean; cli?: AgentCliId; name?: string; slot?: number },
  ): Session | undefined;
  /** 세션 이름 (0.5) — 이 워크스페이스에서 이미 쓰는 이름(세션·페르소나, 소문자). exceptId는 자기 자신 */
  takenNames(wsId: string, exceptId?: string): Set<string>;
  /** 이름 검증 — 거부 이유 문구(번역 전) 또는 undefined */
  sessionNameError(wsId: string, name: string, exceptId?: string): string | undefined;
  /** 비워 두면 붙을 자동 이름 `프로젝트명XX` — 슬롯을 주지 않으면 다음 빈 슬롯 */
  autoSessionName(wsId: string, slot?: number, exceptId?: string): string;
  /** 직함 덮어쓰기 (0.5) — 이 워크스페이스에서만. 비우면 페르소나 직함. 권한 변경이 아니라 재시작 배지 없음 */
  setSessionTitle(id: string, title?: string): void;
  /** 슬롯 엔진 변경 (P1) — 기동 경로가 통째로 바뀌므로 권한 변경처럼 재시작 배지를 띄운다 */
  setSessionCli(id: string, cli: AgentCliId): void;
  /** 기기별 기본 터미널 이름 (layout.json) — 복원 때 한 번 받고, 저장 때 내보낸다 */
  setSavedTerminalNames(map: Record<string, string>): void;
  savedTerminalNames(): Record<string, string>;
  /** 슬롯에서 터미널 제거 — 세션을 삭제하고 임무 배정도 해제한다 */
  removeTerminal(id: string): void;
  /** 셸 세션 cwd 변경 (브랜치 부여) — PTY 재스폰과 짝으로만 부른다.
   *  역할 세션은 대상이 아니다 — cwd가 역할 파일·transcript와 묶여 있다 (FR-E-63) */
  setSessionCwd(id: string, cwd: string): void;
  /** 역할 세션의 페르소나·직무 변경 — 직무가 바뀌면 권한 변경이므로 재시작 필요(E11′) */
  updateSessionRole(id: string, personaId: string, jobId: string): void;
  /** 슬롯 권한 오버라이드 (FR-E-34, M31) — undefined = 해제(직무 기본값 복귀).
   *  유효 권한이 실제로 달라지면 재시작 필요(E11′)로 이어진다 */
  setPermissionOverride(id: string, perms?: Permissions): void;
  /** team.json에서 복원된 슬롯을 세션으로 채운다 — 에이전트는 자동 실행하지 않는다 (S3).
   *  aliveIds에 든 세션은 PTY가 살아 있는 것(웹뷰 재시작, FR-C-06)이라 재개 대기가 아니라 재부착 대상이다 */
  hydrateTeam(wsId: string, slots: TeamSlotHydrate[], aliveIds?: Set<string>): void;
  /** 웹뷰 재시작 복구 (FR-C-06) — 팀 파일에 없는 살아 있는 PTY(기본 터미널)를 화면에 되살린다 */
  reviveOrphan(id: string, wsId: string): void;
  /** 미확인 영속 복원 (G 잔여) — 캐시에 남은 세션 id들에 미확인 점을 되붙인다 */
  hydrateUnseen(wsId: string, ids: string[]): void;
  /** 세션 표시 이름 변경 (P5 · FR-E-36) — 빈 값이면 페르소나 이름으로 복귀 */
  renameSession(id: string, name?: string): void;
  /** 세션 메모리 실측 반영 (FR-C-09) — 최신값·피크만 유지, 이벤트 적재 없음 */
  applyMemory(samples: { id: string; mb: number; peakMb: number }[]): void;
  /** 세션 에이전트 감지 반영 (셸 우선 모델) — Job 트리 실측. 목록에 없는 세션은 표시를 내린다 */
  applyAgents(list: { id: string; agent: string; peer?: string }[]): void;
  /** 실물 에이전트 상태 반영 (PRD D agent-state 이벤트) — Tauri에서만 호출된다 */
  applyAgentState(evt: AgentStateApply): void;
  /** 마지막 한 줄 요약 반영 (M35) */
  applyRecap(id: string, text: string): void;
  /** PTY 종료 실측 반영 — 셸 우선 모델의 1차 dead 신호. 훅 연동 에이전트는 agent-state가 뒤따른다 (FR-D-50) */
  sessionExited(id: string, code: number | null): void;
  createMission(wsId: string, name: string, goal: string, branch?: string): void;
  cycleMissionStatus(id: string): void;
  toggleAssign(missionId: string, sessionId: string): void;
  /** 임무 파일 실측으로 목록을 교체 — 파일이 이긴다 (FR-E-74). Tauri에서만 호출된다 */
  hydrateMissions(wsId: string, list: Mission[]): void;
  addWorkspace(remote?: string): void;
  openWorkspace(id: string): void;
  closeWorkspace(id: string): void;
  repairWorkspace(id: string): void;
  /** 표시 이름 바꾸기 (S23) — 레지스트리 저장은 workspaces.ts가 먼저 한다. 여기서는 화면 목록만 */
  renameWorkspace(id: string, name: string): void;
  /** 실물 레지스트리(workspaces.json)로 목록을 교체 — Tauri 부트스트랩 (PRD E) */
  hydrateWorkspaces(list: Workspace[]): void;
  /** 라이브러리 실파일(jobs/·personas/)로 목 배열을 교체 (FR-E-20~23) — Tauri에서만 */
  hydrateLibrary(jobs: Job[], personas: Persona[]): void;
  /** 등록 해제 (FR-E-09) — 목록에서만 지운다 */
  removeWorkspace(id: string): void;
  /** 스폰 때 실제로 넘긴 실행 플래그를 기록한다 (B39) */
  noteSpawnFlags(sessionId: string, flags: string, cli: AgentCliId): void;
  savePersona(p: Persona): void;
  addPersona(): void;
  saveJob(j: Job): void;
  deleteJob(id: string): void;
  listTurns(sessionId: string): TranscriptTurn[];
  sendInput(sessionId: string, text: string): void;
}

export interface TranscriptTurn {
  role: "user" | "agent";
  time: string;
  text: string;
}

// ── 목 데이터: docs/design.pen의 카피를 그대로 사용 (Academy 팀 시나리오) ──

// 직무 8종 고정 로스터 — 원본은 Rust library.rs fixed_jobs()와 src/jobs.ts (id·배지·색 1:1)
export const JOBS: Job[] = createMutable<Job[]>([
  {
    id: "lead",
    name: "리드",
    permissions: { write: true, commit: true, push: true },
    responsibility: "전체 구조 · 임무 분해 · 통합 · 최종 판단",
    forbidden: "검증 없이 완료 선언 · 검증 없이 push",
  },
  {
    id: "plan",
    name: "기획",
    permissions: { write: true, commit: false, push: false },
    responsibility: "요구 정리 · 조사 · 기획 문서(PRD)",
    forbidden: "근거 없는 요구 확정 · 코드 수정",
  },
  {
    id: "dev",
    name: "개발",
    permissions: { write: true, commit: false, push: false },
    responsibility: "기획 내용에 대한 구현과 자체 검증",
    forbidden: "기획에 없는 임의 구현 · 검증 없이 커밋 요청",
  },
  {
    id: "design",
    name: "디자인",
    permissions: { write: true, commit: false, push: false },
    responsibility: "UI 설계 · 스타일 가이드 · 목업",
    forbidden: "동작 코드의 로직 변경",
  },
  {
    id: "qa",
    name: "QA",
    permissions: { write: false, commit: false, push: false },
    responsibility: "테스트 · 증거 수집 · 변경 검토",
    forbidden: "증거 없는 통과 판정 · 리뷰 없이 승인",
  },
  {
    id: "debug",
    name: "디버거",
    permissions: { write: true, commit: false, push: false },
    responsibility: "재현 · 원인 규명 · 최소 수정",
    forbidden: "원인 불명 상태의 땜질 수정",
  },
  {
    id: "docs",
    name: "문서",
    permissions: { write: true, commit: false, push: false },
    responsibility: "문서화 · 재현 절차 · 가이드",
    forbidden: "코드 동작과 다른 문서",
  },
  {
    id: "release",
    name: "릴리즈",
    permissions: { write: false, commit: true, push: true },
    responsibility: "커밋 정리 · 태그 · 배포",
    forbidden: "검증 안 된 변경의 push",
  },
]);

export const PERSONAS: Persona[] = createMutable<Persona[]>([
  { id: "kai", name: "카이", hint: "전체 구조와 위험을 먼저 본다", color: "blue" },
  { id: "noel", name: "노엘", hint: "작은 단위로 구현하고 검증한다", color: "purple" },
  { id: "lin", name: "린", hint: "경계와 정합성", color: "green" },
  { id: "sol", name: "솔", hint: "증거 없는 완료를 인정하지 않는다", color: "amber" },
  { id: "mira", name: "미라", hint: "운영 비용과 관측", color: "blue" },
  { id: "jun", name: "준", hint: "계약과 인터페이스 우선", color: "purple" },
  { id: "hana", name: "하나", hint: "문서와 재현 절차", color: "green" },
  { id: "luca", name: "루카", hint: "사용자 흐름 중심", color: "blue" },
]);

const WORKSPACES: Workspace[] = createMutable<Workspace[]>([
  {
    id: "academy",
    name: "Academy",
    path: "C:\\workspace\\Academy",
    remote: "github.com/acme/academy",
    branch: "main",
    branchNote: "main · 2분 전",
    open: true,
    pathMissing: false,
    teamFile: ".eqmux/team.json",
    lastUsed: "2026-08-11 10:42",
  },
  {
    id: "eqmux",
    name: "EQMux",
    path: "C:\\workspace\\EQMUX",
    remote: "github.com/acme/eqmux",
    branch: "dev",
    branchNote: "dev · 18분 전",
    open: true,
    pathMissing: false,
    teamFile: ".eqmux/team.json",
    lastUsed: "2026-08-11 09:12",
  },
  {
    id: "atlas",
    name: "Atlas",
    path: "D:\\repos\\Atlas",
    remote: "github.com/acme/atlas",
    branch: "feature/ui",
    branchNote: "feature/ui · 1시간 전",
    open: true,
    pathMissing: false,
    teamFile: ".eqmux/team.json",
  },
  {
    id: "legacy",
    name: "Legacy API",
    path: "D:\\archive\\legacy-api",
    remote: "github.com/acme/legacy",
    branchNote: "경로를 찾을 수 없음",
    open: false,
    pathMissing: true,
    teamFile: ".eqmux/team.json",
  },
  {
    id: "docs",
    name: "Docs",
    path: "C:\\workspace\\docs",
    branchNote: "main · 3일 전",
    open: false,
    pathMissing: false,
    teamFile: ".eqmux/team.json",
  },
]);

const s = (
  id: string,
  ws: string,
  slot: number, // 1..HARD_MAX_SLOTS
  personaId: string,
  jobId: string,
  patch: Partial<Session>,
): Session => ({
  id,
  workspaceId: ws,
  slot,
  personaId,
  jobId,
  shell: "pwsh",
  cwd: `C:\\workspace\\${ws}`,
  status: "idle",
  subagents: 0,
  // 재개는 트랜스크립트가 실재할 때만 참이다 (B56) — 실측이 들어오는 경로(hydrateTeam의
  // sl.resumable · applyAgentState의 evt.resumable)에서만 올린다. 기본값을 참으로 두면
  // 에이전트를 한 번도 안 띄운 맨 셸까지 종료 확인창이 "재개 가능"이라고 말한다.
  resumable: false,
  resumeReason: "대화 기록 없음",
  degraded: false,
  restartNeeded: false,
  sinceMs: 3 * 60000,
  scrollbackLines: 0,
  lastOutput: "",
  ...patch,
});

/** 기기별 기본 터미널 이름 (0.5) — layout.json에서 받은 것. team.json은 역할 슬롯만 담는 커밋 대상이다 */
let SAVED_TERM_NAMES: Record<string, string> = {};

/** 워크스페이스의 첫 빈 슬롯 — 상한은 설정 maxSlots (기본 4 · 옵션 6·8). 없으면 undefined.
 *  want가 비어 있으면 그 번호 — 사람이 누른 빈 슬롯에 만든다 (B208) */
function freeSlot(wsId: string, want?: number): number | undefined {
  const used = new Set(SESSIONS.filter((x) => x.workspaceId === wsId).map((x) => x.slot));
  if (want && want <= maxSlots() && !used.has(want)) return want;
  for (let n = 1; n <= maxSlots(); n++) if (!used.has(n)) return n;
  return undefined;
}

const SESSIONS: Session[] = createMutable<Session[]>([
  s("kai@academy", "academy", 1, "kai", "lead", {
    status: "busy",
    subagents: 3,
    missionId: "auth-refactor",
    agentSessionId: "1cdd7ea4",
    agentVersion: "2.1.226",
    pid: 14764,
    scrollbackLines: 18400,
    memoryMb: 512,
    memoryPeakMb: 640,
    agent: "Claude", // 감지 표시의 목 시드 — Tauri에서는 applyAgents 실측이 대체한다
    lastOutput: "작업 중 · 인증 리팩터",
    sinceMs: 8 * 60000,
  }),
  s("noel@academy", "academy", 2, "noel", "dev", {
    status: "waiting",
    waitingFor: "Bash(npm publish)",
    pendingTool: { tool: "Bash", input: "npm publish", kind: "tool", id: 1 }, // 승인함 목 (0.6 §13-4)
    pendingTools: [{ tool: "Bash", input: "npm publish", kind: "tool", id: 1 }],
    unseen: true,
    missionId: "auth-refactor",
    agentSessionId: "8d19c2aa",
    agentVersion: "2.1.226",
    pid: 13044,
    scrollbackLines: 12900,
    memoryMb: 428,
    memoryPeakMb: 611,
    agent: "Codex",
    lastOutput: "승인 대기 · Bash(npm publish)",
    sinceMs: 12 * 60000,
  }),
  s("lin@academy", "academy", 3, "lin", "qa", {
    status: "busy",
    missionId: "auth-refactor",
    agentSessionId: "77ab01ce",
    agentVersion: "2.1.226",
    pid: 20112,
    scrollbackLines: 9100,
    memoryMb: 302,
    memoryPeakMb: 355,
    restartNeeded: true,
    lastOutput: "리뷰 중 · 승인 게이트",
    sinceMs: 4 * 60000,
  }),
  s("sol@academy", "academy", 4, "sol", "debug", {
    status: "idle",
    cwd: "C:\\workspace\\Academy\\.eqmux\\worktrees\\sol", // 워크트리 격리 세션 — 레일 워크트리 목(MOCK_WORKTREES)과 맞춘다
    missionId: "regression",
    scrollbackLines: 2100,
    memoryMb: 180,
    memoryPeakMb: 240,
    agent: "Claude",
    // 완료 보고 칩(0.5) 시드 — report --done을 받은 뒤 아직 페인을 안 본 상태
    unseenDone: "report",
    doneText: "회귀 검증 완료 — 42건 통과 · 증거 .eqmux/evidence/regression.log",
    lastOutput: "report --done · 회귀 검증 완료",
    sinceMs: 2 * 60000,
  }),
  s("mira@eqmux", "eqmux", 1, "mira", "lead", {
    status: "shell",
    missionId: "storage-metrics",
    scrollbackLines: 4400,
    memoryMb: 210,
    memoryPeakMb: 300,
    lastOutput: "스토리지 계측",
  }),
  s("jun@eqmux", "eqmux", 2, "jun", "dev", {
    status: "busy",
    missionId: "prd-d-impl",
    scrollbackLines: 7300,
    memoryMb: 350,
    memoryPeakMb: 420,
    lastOutput: "PRD D 구현",
  }),
  s("hana@eqmux", "eqmux", 3, "hana", "dev", {
    status: "dead",
    exitCode: 1,
    resumable: true,
    unseen: true,
    scrollbackLines: 5100,
    lastOutput: "종료됨 · exit 1",
    sinceMs: 31 * 60000,
  }),
  s("luca@atlas", "atlas", 1, "luca", "lead", {
    status: "idle",
    scrollbackLines: 900,
    memoryMb: 120,
    lastOutput: "대기 중",
  }),
]);

const MISSIONS: Mission[] = createMutable<Mission[]>([
  {
    id: "auth-refactor",
    workspaceId: "academy",
    name: "인증 리팩터",
    file: ".eqmux/missions/auth-refactor.md",
    status: "in-progress",
    goal: "인증 모듈의 결합을 낮추고 세션 재개 경계를 명확히 한다.",
    outputs: ["src/auth/* 리팩터", "회귀 테스트 통과", "린 리뷰 승인"],
    branch: "feature/auth-refactor",
    assigned: ["noel@academy", "lin@academy"],
  },
  {
    id: "regression",
    workspaceId: "academy",
    name: "회귀 검증",
    file: ".eqmux/missions/regression.md",
    status: "todo",
    goal: "인증 리팩터 산출물의 회귀 검증 증거를 수집한다.",
    outputs: ["테스트 결과", "증거 로그"],
    assigned: ["sol@academy"],
  },
  {
    id: "storage-metrics",
    workspaceId: "eqmux",
    name: "세션 레지스트리",
    file: ".eqmux/missions/mission.md",
    status: "in-review",
    goal: "레지스트리 watch와 폴백 경로 검증",
    outputs: ["watch 구현", "degraded 테스트"],
    assigned: ["mira@eqmux"],
  },
  {
    id: "prd-d-impl",
    workspaceId: "eqmux",
    name: "트랜스크립트 파서",
    file: ".eqmux/missions/mission.md",
    status: "todo",
    goal: "JSONL 턴 파서 + 폴백",
    outputs: ["파서", "폴백 전환"],
    assigned: ["jun@eqmux"],
  },
]);

const EVENTS: EventRecord[] = createMutable<EventRecord[]>([
  { id: "e1", time: "10:42", sessionId: "noel@academy", kind: "state", message: "busy → waiting" },
  { id: "e2", time: "10:38", sessionId: "kai@academy", kind: "agent", message: "서브에이전트 3 시작" },
  { id: "e3", time: "10:31", sessionId: "hana@eqmux", kind: "state", message: "종료됨 · exit 1" },
  { id: "e4", time: "10:20", sessionId: "lin@academy", kind: "mission", message: "임무 배정 · 인증 리팩터" },
  { id: "e5", time: "09:58", sessionId: "jun@eqmux", kind: "agent", message: "역할 파일 다시 읽음" },
  { id: "e6", time: "09:48", kind: "store", message: "scrollback batch committed · 42ms" },
  { id: "e7", time: "09:47", kind: "app", message: "EQMUX 시작 → 워크스페이스 Academy" },
]);

const MESSAGES: ConversationMessage[] = createMutable<ConversationMessage[]>([
  {
    id: "m1",
    time: "10:34",
    from: "노엘",
    to: "린",
    type: "handoff",
    body: "auth/session.ts의 인터페이스 변경을 넘깁니다. migration test를 부탁해요.",
    unread: false,
  },
  {
    id: "m2",
    time: "10:37",
    from: "린",
    to: "카이",
    type: "escalate",
    body: "기존 refresh token 경계가 PRD와 충돌합니다. 전체 교체 여부 판단이 필요합니다.",
    unread: true,
  },
  {
    id: "m3",
    time: "10:39",
    from: "카이",
    to: "@all",
    type: "report",
    body: "교체 승인. 공개 API는 유지하고 내부 저장 계층만 바꿉니다.",
    unread: true,
  },
  {
    id: "m4",
    time: "10:42",
    from: "솔",
    to: "노엘",
    type: "review",
    body: "npm publish 승인은 보류했습니다. dry-run 산출물을 먼저 첨부하세요.",
    unread: true,
  },
  // 완료 보고(report --done)와 프로젝트 간 메시지(0.5) 시드 — from/to가 세션 id라 다른 프로젝트면 배지가 붙는다
  {
    id: "m5",
    time: "10:44",
    from: "sol@academy",
    to: "@all",
    type: "report",
    body: "회귀 검증 완료 — 42건 통과. 증거는 .eqmux/evidence/regression.log",
    unread: true,
    done: true,
  },
  {
    id: "m6",
    time: "10:46",
    from: "mira@eqmux",
    to: "kai@academy",
    type: "ask",
    body: "EQMux 세션 레지스트리가 auth 토큰 포맷을 읽습니다. 바뀌는 필드가 있으면 알려 주세요.",
    unread: true,
  },
  {
    id: "m7",
    time: "10:47",
    from: "kai@academy",
    to: "mira@eqmux",
    type: "report",
    body: "공개 필드는 그대로입니다. 내부 저장 키만 바뀌어요 — 변경 목록은 handoff로 보낼게요.",
    unread: false,
  },
]);

const nowTime = () => new Date().toTimeString().slice(0, 5);
let seq = 100;

// 세션별 목 트랜스크립트 (V1 — 실제로는 에이전트 로그 파일 참조)
const TURNS = new Map<string, TranscriptTurn[]>([
  [
    "kai@academy",
    [
      { role: "user", time: "10:20", text: "인증 리팩터 임무를 시작해줘. 공개 API는 유지." },
      { role: "agent", time: "10:21", text: "auth/ 구조를 파악했습니다. session.ts · token.ts · store.ts 3분할로 진행하고, 노엘에게 구현을 배분합니다." },
      { role: "agent", time: "10:38", text: "서브에이전트 3개로 병렬 분석 중 — 저장 계층 교체 범위를 확정하는 중입니다." },
    ],
  ],
  [
    "noel@academy",
    [
      { role: "agent", time: "10:30", text: "session.ts 인터페이스 변경 완료. migration test가 필요해 린에게 핸드오프했습니다." },
      { role: "agent", time: "10:42", text: "npm publish 실행 승인이 필요합니다 — Bash(npm publish)" },
    ],
  ],
]);

// Tauri에서는 목 시드를 렌더링 전에 비운다 — ws_registry hydrate가 도착하기 전
// 첫 프레임에 가짜 워크스페이스·세션·미확인 점이 노출되는 것을 막는다. 브라우저 dev는 유지.
if (isTauri()) {
  WORKSPACES.length = 0;
  SESSIONS.length = 0;
  MISSIONS.length = 0;
  EVENTS.length = 0;
  MESSAGES.length = 0;
}

/** 이벤트 로그가 바뀐 때만 (P2 최적화 D5) — 피드는 방송(메모리 샘플·프로브까지 매번 온다)이 아니라
 *  이것을 듣고 다시 조회한다. 프런트가 쓰는 logEvent와, Rust가 쓰는 임무 이벤트(임무 재실측)에서 울린다 */
const eventLogListeners = new Set<() => void>();
export function onEventLog(cb: () => void): () => void {
  eventLogListeners.add(cb);
  return () => eventLogListeners.delete(cb);
}
const eventLogged = () => eventLogListeners.forEach((l) => l());

/** 라이브러리(직무·페르소나) 판 번호 (P2 최적화 D3) — 팀 저장 판정이 방송마다 역할 합성을 돌지 않게,
 *  편성 키에 이 번호를 섞는다. 라이브러리를 바꾸는 모든 경로가 올린다 */
let libRev = 0;
export const libraryRev = (): number => libRev;

export class MockBackend implements Backend {
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | undefined;

  private soon: ReturnType<typeof setTimeout> | undefined;

  private broadcast() {
    clearTimeout(this.soon); // 예약된 묶음 방송도 이 방송이 덮는다
    this.soon = undefined;
    this.listeners.forEach((l) => l());
  }

  /** Rust 이벤트발 갱신(훅·샘플·감지) 전용 — 16ms 안의 방송을 한 번으로 묶는다 (CPU 점검 1).
   *  바쁜 팀은 도구 호출마다 상태가 와서 tick 구독 전부가 매번 다시 돌던 자리다.
   *  rAF가 아니라 타이머인 이유: 숨김 중에도 구독자(디렉터리 동기화·고아 해제)는 돌아야 한다 */
  private broadcastSoon() {
    this.soon ??= setTimeout(() => this.broadcast(), 16);
  }

  /** 인메모리 계측(브라우저 데모) + 실행 모드에서는 event 테이블에도 적재한다 (B63).
   *  워크스페이스를 못 풀면(저장소 등록·라이브러리 저장 같은 전역 조작) 데모 계측으로만 남는다 —
   *  DB가 워크스페이스 단위라 둘 자리가 없다 (FR-C-20a). */
  private logEvent(kind: EventRecord["kind"], message: string, sessionId?: string, wsId?: string) {
    EVENTS.unshift({ id: `e${seq++}`, time: nowTime(), kind, message, sessionId });
    if (EVENTS.length > 200) EVENTS.splice(200); // 최적화 D8 — 앱 수명 내내 자라지 않게 (실피드는 DB)
    const ws = wsId ?? SESSIONS.find((x) => x.id === sessionId)?.workspaceId;
    if (isTauri() && ws) {
      void invoke("events_log", { workspace: ws, session: sessionId ?? null, kind, message }).catch(() => {});
    }
    eventLogged();
  }

  listWorkspaces() {
    return WORKSPACES;
  }
  listSessions() {
    return SESSIONS;
  }
  listMissions() {
    return MISSIONS;
  }
  listJobs() {
    return JOBS;
  }
  listPersonas() {
    return PERSONAS;
  }
  listEvents() {
    return EVENTS;
  }
  listMessages() {
    return MESSAGES;
  }
  storeUsage(wsName?: string): StoreUsage {
    return {
      dbFile: `${wsName ?? "Academy"}/session.db`,
      dbSizeMb: 324,
      dbPercent: 64,
      walLatencyMs: 42,
      globalUsage: "1.28G",
    };
  }

  sendMessage(from: string, to: string, type: ConversationMessage["type"], body: string) {
    MESSAGES.push({ id: `m${seq++}`, time: nowTime(), from, to, type, body, unread: false });
    this.broadcast();
  }

  markAllRead(wsId?: string) {
    // MESSAGES는 모든 워크스페이스의 스트림이 한 배열에 섞여 있다 — 범위를 안 좁히면 화면은
    // 전역으로 지우는데 원장(msg_mark_read)은 그 워크스페이스만 갱신해, 앱을 다시 켤 때
    // 다른 팀의 미확인이 아무 설명 없이 되살아난다 (B51). 목 시드(wsId 없음)는 종전대로 함께 내린다.
    for (const m of MESSAGES) {
      if (!wsId || !m.workspaceId || m.workspaceId === wsId) m.unread = false;
    }
    this.broadcast();
  }

  /** 워크스페이스별 메시지 상한 (M3) — `▲ 이전`으로 불러온 옛 페이지가 다음 도착 한 건에 바로
   *  밀려나지 않게, 교체할 때 받은 양 + 100건까지는 둔다 */
  private msgCap = new Map<string, number>();

  hydrateMessages(wsId: string, list: ConversationMessage[]) {
    this.msgCap.set(wsId, Math.max(MESSAGES_PER_WS, list.length + 100));
    // 그 워크스페이스의 기존 스트림과 워크스페이스 없는 목 시드를 걷어내고 실측으로 교체
    for (let i = MESSAGES.length - 1; i >= 0; i--) {
      const w = MESSAGES[i].workspaceId;
      if (w === wsId || w === undefined) MESSAGES.splice(i, 1);
    }
    MESSAGES.push(...list);
    MESSAGES.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
    this.broadcast();
  }

  appendMessage(m: ConversationMessage) {
    if (MESSAGES.some((x) => x.id === m.id)) return false;
    MESSAGES.push(m);
    // 상한 (M3) — 앱을 오래 켜 두면 대화가 끝없이 쌓여 위 중복 검사·대화 탭 렌더·앱 바 미확인 훑기가 같이 무거워진다
    const trimmed =
      trimStream(MESSAGES, m.workspaceId, this.msgCap.get(m.workspaceId ?? "") ?? MESSAGES_PER_WS) > 0;
    // 완료 보고 (0.5) — 실시간 도착분만. 원장 다시 읽기(hydrateMessages)는 지난 보고라 칩을 켜지 않는다.
    // 프로젝트 간 보고는 두 원장에 한 번씩 오지만 같은 세션에 같은 값을 쓰므로 무해하다
    if (m.type === "report" && m.done) {
      const sess = SESSIONS.find((x) => x.id === m.from);
      if (sess) {
        sess.unseenDone = "report";
        sess.doneText = m.body.split("\n")[0];
        sess.reportPending = false;
        sess.reportProgress = false;
      }
    } else if (m.type === "report") {
      // 진척 보고 (U31) — 보고 전 칩을 '보고함 · 완료 표시 없음'으로 바꾼다
      const sess = SESSIONS.find((x) => x.id === m.from);
      if (sess?.reportPending) sess.reportProgress = true;
    }
    // 보고는 Rust(ipc report)가 event 테이블에 직접 적는다 — 프런트 logEvent를 지나지 않으므로
    // 이벤트 로그 구독자(대시보드·로그 탭·이벤트 띠)에게 여기서 알린다 (C4)
    if (m.type === "report") eventLogged();
    this.broadcast();
    return trimmed;
  }

  markSeen(sessionId: string) {
    const sess = SESSIONS.find((x) => x.id === sessionId);
    // 변경 없으면 방송하지 않는다 — 열람 효과의 재귀 방지. reportPending은 할 일이라 보기만 해서는 안 지운다
    if (!sess || (!sess.unseen && !sess.unseenDone)) return;
    sess.unseen = false;
    sess.unseenDone = undefined;
    this.broadcast();
  }

  /** wsIds가 있으면 그 워크스페이스들만 (B86 — 대시보드는 열린 것만 세고 그만큼만 지운다) */
  markAllSeen(wsIds?: string[]) {
    let changed = false;
    for (const sess of SESSIONS) {
      if (wsIds && !wsIds.includes(sess.workspaceId)) continue;
      if (sess.unseen || sess.unseenDone) {
        sess.unseen = false;
        sess.unseenDone = undefined;
        changed = true;
      }
    }
    if (changed) this.broadcast();
  }

  markDoneSeen(sessionId: string) {
    const sess = SESSIONS.find((x) => x.id === sessionId);
    if (sess?.unseenDone !== "turn") return;
    sess.unseenDone = undefined;
    this.broadcast();
  }

  openHandoff(sessionId: string): boolean {
    // 판정은 handoffReport 하나다 (U31) — 진척 보고 여부까지 같은 한 번의 원장 훑기에서 나온다
    return handoffReport(MESSAGES, sessionId) !== undefined;
  }

  resumeSession(id: string) {
    const sess = SESSIONS.find((x) => x.id === id);
    if (!sess || !sess.resumable) return;
    sess.restored = false; // 재개 제안(FR-C-33)을 접는다 — 어느 표면에서 재개했든 동일
    sess.status = "busy";
    sess.sinceMs = 0;
    sess.sinceTs = Date.now();
    sess.exitCode = undefined;
    sess.lastOutput = "재개됨 · transcript 복원";
    this.logEvent("state", "dead → busy · 재개", id);
    this.broadcast();
  }

  sessionExited(id: string, code: number | null) {
    const sess = SESSIONS.find((x) => x.id === id);
    if (!sess) return;
    // 셸 우선 모델 — PTY 종료가 모든 세션의 1차 dead 신호다. 명시적 재개/재시작(훅 연동)의
    // 재기동 경합으로 늦은 exit이 와도 직후 agent-state가 산 상태로 되돌린다 (FR-D-50과 같은 전이).
    if (!sess.personaId) sess.resumable = false; // 셸에는 재개할 transcript가 없다 — 역할 세션은 재개 칩 유지
    sess.agent = undefined; // 트리가 죽었다 — 감지된 에이전트 표시도 내린다
    if (sess.status !== "dead") {
      sess.status = "dead";
      sess.exitCode = code ?? undefined;
      sess.sinceMs = 0;
      sess.sinceTs = Date.now();
      sess.waitingFor = undefined;
      sess.lastOutput = `프로세스 종료 · exit ${code ?? "?"}`;
      // 실행 모드에서는 Rust가 session-exit 줄을 이미 적는다 — 같은 종료를 또 적지 않고 피드만 깨운다 (U175)
      if (isTauri()) eventLogged();
      else this.logEvent("state", `세션 종료 · ${code == null ? "종료 코드 없음" : `exit ${code}`}`, id);
    }
    this.broadcast();
  }

  stopSession(id: string) {
    const sess = SESSIONS.find((x) => x.id === id);
    if (!sess || sess.status === "dead") return;
    sess.status = "dead";
    sess.exitCode = 0;
    sess.sinceMs = 0;
    sess.sinceTs = Date.now();
    sess.subagents = 0;
    sess.waitingFor = undefined;
    sess.lastOutput = "종료됨 · exit 0";
    this.logEvent("state", "중지 · exit 0", id);
    this.broadcast();
  }

  restartSession(id: string, fresh = false) {
    const sess = SESSIONS.find((x) => x.id === id);
    if (!sess) return;
    sess.restartNeeded = false;
    sess.status = "busy";
    sess.sinceMs = 0;
    sess.sinceTs = Date.now();
    // 엔진이 바뀐 재시작은 대화를 잇지 못한다 (B82) — 화면이 '대화 유지'라고 말하면 거짓이다
    sess.lastOutput = fresh ? "재시작됨 · 새 엔진으로 새 대화" : "재시작됨 · 대화 유지";
    this.logEvent("state", fresh ? `엔진 변경 재시작 · ${AGENT_CLI_LABEL[cliOf(sess)]}로 새로 시작` : "재개 기반 재시작 · 권한 반영", id);
    this.broadcast();
  }

  applyCasting(wsId: string, slots: { personaId: string; jobId: string }[]) {
    // 재캐스팅은 대치(reconcile)다 (P-5) — 슬롯의 기존 세션을 제자리에서 다른 페르소나로
    // 덮으면 세션 id(`페르소나@ws` 관례)·상태가 옛 값으로 남아, 자동 배정(id로 찾는다)이
    // 빗나가고 살아 있는 PTY가 옛 정체성에 붙는다. 같은 페르소나는 유지·이동하고,
    // 밀려나는 세션은 PTY·백엔드 잔류 상태까지 함께 끝낸다.
    // 남는 세션은 슬롯(= 헤더 번호)을 그대로 지키고, 새 페르소나만 빈 슬롯에 들어간다 (0.5).
    // 예전에는 1부터 다시 매겨 살아 있는 세션을 옮겼다 — "번호는 그대로"가 캐스팅 한 번에 깨졌다.
    // 기본 터미널은 편성 대상이 아니라 건드리지 않는다
    const ws = WORKSPACES.find((x) => x.id === wsId);
    const wanted = slots.slice(0, maxSlots());
    const plan = this.planCasting(wsId, wanted.map((w) => w.personaId)); // 지우기 전에 — 화면 라벨과 같은 계산
    const wantedIds = new Set(wanted.map((w) => `${w.personaId}@${wsId}`));
    for (let i = SESSIONS.length - 1; i >= 0; i--) {
      const sess = SESSIONS[i];
      if (sess.workspaceId !== wsId || !sess.personaId || wantedIds.has(sess.id)) continue;
      killPty(sess.id);
      forgetAgent(sess.id);
      SESSIONS.splice(i, 1);
      for (const m of MISSIONS) {
        const j = m.assigned.indexOf(sess.id);
        if (j >= 0) m.assigned.splice(j, 1);
      }
    }
    for (const [i, w] of wanted.entries()) {
      const id = `${w.personaId}@${wsId}`;
      const existing = SESSIONS.find((x) => x.workspaceId === wsId && x.id === id);
      if (existing) {
        if (existing.jobId !== w.jobId) {
          existing.jobId = w.jobId;
          existing.permOverride = undefined; // 직무가 바뀌면 이전 직무 기준 오버라이드는 무의미
          existing.restartNeeded = true; // 권한 원천이 바뀌었다 (E11′)
        }
      } else {
        const slot = plan[i];
        if (!slot) {
          this.logEvent("app", `캐스팅 · 빈 슬롯 없음 — ${w.personaId} 건너뜀`, undefined, wsId);
          continue;
        }
        SESSIONS.push(
          s(id, wsId, slot, w.personaId, w.jobId, {
            // 셸 우선 모델 — 캐스팅은 에이전트를 띄우지 않는다. 셸에서 직접 실행하면
            // 감지(applyAgents)가 관제에 표시한다
            status: "shell",
            cwd: ws?.path ?? `C:\\workspace\\${wsId}`, // 실물 경로 — 목 기본값이 Tauri로 새지 않게
            sinceMs: 0,
            sinceTs: Date.now(),
            lastOutput: "셸로 시작 — 에이전트는 터미널에서 직접 실행",
          }),
        );
      }
    }
    this.logEvent("app", "캐스팅 적용 · team.json 저장", undefined, wsId);
    this.broadcast();
  }

  planCasting(wsId: string, personaIds: string[]) {
    return planCastingSlots(
      SESSIONS.filter((x) => x.workspaceId === wsId),
      personaIds.slice(0, maxSlots()).map((p) => `${p}@${wsId}`),
      maxSlots(),
    );
  }

  startDefaultTerminal(wsId: string, shell?: string): Session | undefined {
    const existing = SESSIONS.find((x) => x.workspaceId === wsId && x.personaId === "");
    // 마법사 카드에 보인 셸로 다시 띄운다 (0.6 QA B202). 호출부가 PTY를 다시 스폰한다 (B58)
    if (existing) return this.reviveTerminal(existing.id, shell);
    this.addTerminal(wsId, shell);
    return undefined;
  }

  reviveTerminal(id: string, shell?: string): Session | undefined {
    const existing = SESSIONS.find((x) => x.id === id);
    if (!existing || existing.personaId || existing.status !== "dead") return undefined;
    if (shell) existing.shell = shell;
    existing.status = "shell";
    existing.exitCode = undefined;
    existing.sinceMs = 0;
    existing.sinceTs = Date.now();
    existing.lastOutput = "기본 터미널 · 재시작";
    this.logEvent("state", "기본 터미널 재시작", existing.id);
    this.broadcast();
    return existing;
  }

  addTerminal(wsId: string, shell?: string, cwd?: string, name?: string, want?: number): Session | undefined {
    const ws = WORKSPACES.find((x) => x.id === wsId);
    if (!ws) return undefined;
    const slot = freeSlot(wsId, want);
    if (!slot) {
      this.logEvent("app", `세션 슬롯 가득 참 (${maxSlots()}/${maxSlots()}) · ${ws.name}`);
      this.broadcast();
      return undefined;
    }
    const id = `shell${slot}@${wsId}`;
    const created = s(id, wsId, slot, "", "", {
      // 기본 터미널은 늘 이름이 있다 — 비우면 `프로젝트명XX`. 만들 때 한 번 정해 저장한다 (0.5)
      // 앱을 다시 켜 같은 슬롯에 다시 뜬 기본 터미널은 이 기기에 남은 이름을 되찾는다 (layout.json)
      name: name?.trim() || SAVED_TERM_NAMES[id] || this.autoSessionName(wsId, slot, id),
      status: "shell",
      shell: shell ?? "pwsh",
      cwd: cwd ?? ws.path, // 워크트리 셸 열기 (M36) — 지정 경로에서 시작
      sinceMs: 0,
      sinceTs: Date.now(),
      resumeReason: "일반 셸 · 작업 폴더 유지",
      lastOutput: cwd ? "워크트리 셸" : "기본 터미널",
    });
    SESSIONS.push(created);
    this.logEvent("app", `터미널 추가 · ${ws.name} SLOT ${slot} · ${shell ?? "pwsh"}${cwd ? ` · ${cwd}` : ""}`, undefined, wsId);
    this.broadcast();
    return created;
  }

  removeTerminal(id: string) {
    const i = SESSIONS.findIndex((x) => x.id === id);
    if (i < 0) return;
    const sess = SESSIONS[i];
    SESSIONS.splice(i, 1);
    delete SAVED_TERM_NAMES[id]; // 지운 터미널의 이름을 같은 슬롯의 새 터미널이 물려받지 않게
    forgetAgent(id); // 제거 = 정체성의 끝 — 추적 맵·알림 게이트·토큰 잔류 정리 (P-9)
    for (const m of MISSIONS) {
      const j = m.assigned.indexOf(id);
      if (j >= 0) m.assigned.splice(j, 1);
    }
    this.logEvent("state", `터미널 제거 · SLOT ${sess.slot}`, id);
    this.broadcast();
  }

  setSessionCwd(id: string, cwd: string) {
    const sess = SESSIONS.find((x) => x.id === id);
    if (!sess || sess.personaId) return; // 역할 세션 cwd는 역할 파일·transcript와 묶여 있다 (FR-E-63)
    sess.cwd = cwd;
    // 재스폰 직후 호출된다 — 이동 중 pty-exit가 남긴 dead를 산 셸로 되돌린다
    sess.status = "shell";
    sess.exitCode = undefined;
    sess.sinceMs = 0;
    sess.sinceTs = Date.now();
    sess.lastOutput = "브랜치 부여 · 워크트리 이동";
    this.logEvent("state", `워크트리 이동 · ${cwd}`, id);
    this.broadcast();
  }

  addRoleSession(
    wsId: string,
    personaId: string,
    jobId: string,
    opts?: { cwd?: string; worktree?: boolean; cli?: AgentCliId; name?: string; slot?: number },
  ): Session | undefined {
    const ws = WORKSPACES.find((x) => x.id === wsId);
    if (!ws) return undefined;
    const slot = freeSlot(wsId, opts?.slot);
    if (!slot) {
      this.logEvent("app", `세션 슬롯 가득 참 (${maxSlots()}/${maxSlots()}) · ${ws.name}`);
      this.broadcast();
      return undefined;
    }
    const created = s(`${personaId}@${wsId}`, wsId, slot, personaId, jobId, {
      name: opts?.name?.trim() || undefined, // 비우면 페르소나 이름 (결정 7) — team.json 슬롯 name
      status: "shell", // 셸 우선 모델 — 역할 세션도 셸로 시작한다
      cwd: opts?.cwd ?? ws.path,
      worktree: opts?.worktree ?? false,
      cli: opts?.cli === "codex" ? "codex" : undefined, // claude는 비워 둔다 — team.json에 생략 (M37)
      sinceMs: 0,
      sinceTs: Date.now(),
      lastOutput: "셸로 시작 — 에이전트는 터미널에서 직접 실행",
    });
    SESSIONS.push(created);
    const pName = PERSONAS.find((x) => x.id === personaId)?.name ?? personaId;
    const jName = JOBS.find((x) => x.id === jobId)?.name ?? jobId;
    const iso = opts?.worktree ? " · 워크트리" : "";
    const eng = opts?.cli === "codex" ? " · Codex" : "";
    this.logEvent("app", `역할 세션 추가 · ${pName} · ${jName} · SLOT ${slot}${iso}${eng}`, undefined, wsId);
    this.broadcast();
    return created;
  }

  hydrateTeam(wsId: string, slots: TeamSlotHydrate[], aliveIds?: Set<string>) {
    const ws = WORKSPACES.find((x) => x.id === wsId);
    if (!ws) return;
    let added = 0;
    let revivedCount = 0;
    for (const sl of slots) {
      const slot = sl.slot;
      const used = SESSIONS.some((x) => x.workspaceId === wsId && x.slot === slot);
      // 복원은 설정 상한이 아니라 절대 상한을 본다 — 슬롯 수를 줄여도 저장된 팀을 버리지 않는다
      if (used || slot < 1 || slot > HARD_MAX_SLOTS) continue;
      const id = `${sl.persona}@${wsId}`;
      // PTY 생존 = 웹뷰만 재시작한 것 (FR-C-06) — 재개 대기가 아니라 재부착 대상.
      // 상태는 agent_snapshot이 곧바로 덮는다 (restoreTeams에서 이어 호출).
      const alive = aliveIds?.has(id) ?? false;
      if (alive) revivedCount++;
      // 워크트리 슬롯 (FR-E-62) — 이 머신에 실재할 때만 그 cwd로. 없으면(다른 머신 clone 등)
      // repo 루트 폴백 — 재개는 어차피 cwd 종속이라 불가하고, 새 시작만 남는다
      const worktreeMissing = !!sl.worktree && !sl.worktreePath;
      SESSIONS.push(
        s(id, wsId, slot, sl.persona, sl.job, {
          status: "shell",
          name: sl.name ?? undefined, // 분리된 세션 이름 (P5) — team.json이 원본
          permOverride: sl.permissions ?? undefined, // 슬롯 권한 오버라이드 (FR-E-34)
          cli: sl.cli === "codex" ? "codex" : undefined, // 관리 기동 엔진 (M37) — team.json이 원본
          title: sl.title ?? undefined, // 직함 덮어쓰기 (0.5) — 없으면 페르소나 직함
          cwd: sl.worktreePath ?? ws.path,
          // team.json의 격리 플래그는 그대로 보존한다 (B40) — 경로 실재 여부로 다시 계산하면
          // 워크트리가 없는 머신(.eqmux/worktrees는 gitignore 대상)에서 워크스페이스를 열기만
          // 해도 자동 저장이 그 false를 team.json에 써서 커밋된 격리 설정이 사라진다.
          worktree: !!sl.worktree,
          worktreeMissing: worktreeMissing || undefined,
          sinceMs: 0,
          sinceTs: Date.now(),
          restored: !alive,
          revived: alive,
          resumable: sl.resumable,
          resumeReason: sl.resumable ? "대화 기록과 작업 폴더가 맞습니다" : "대화 기록 없음",
          agentSessionId: sl.agentSessionId?.slice(0, 8),
          lastOutput: alive
            ? "웹뷰 재시작 · 세션 이어짐"
            : worktreeMissing
              ? "복원됨 · 워크트리 없음 — repo 루트 폴백"
              : sl.resumable
                ? "복원됨 · 재개 대기"
                : "복원됨 · 새 시작 필요",
        }),
      );
      added++;
    }
    if (added > 0) {
      this.logEvent(
        "app",
        revivedCount > 0
          ? `팀 복원 · ${ws.name} · ${added}개 슬롯 (실행 중 ${revivedCount}개 재부착)`
          : `팀 복원 · ${ws.name} · ${added}개 슬롯 (team.json)`,
      );
      this.broadcast();
    }
  }

  reviveOrphan(id: string, wsId: string) {
    const ws = WORKSPACES.find((x) => x.id === wsId);
    if (!ws || SESSIONS.some((x) => x.id === id)) return;
    const used = new Set(SESSIONS.filter((x) => x.workspaceId === wsId).map((x) => x.slot));
    // `shell<N>@ws` 이름 관례를 따르는 세션은 원래 슬롯을 되찾고, 아니면 빈 슬롯
    const m = /^shell([1-8])@/.exec(id);
    const preferred = m ? Number(m[1]) : undefined;
    const slot = preferred && !used.has(preferred) ? preferred : freeSlot(wsId);
    if (!slot) {
      this.logEvent("app", `재부착 불가 · 슬롯 가득 참 (${maxSlots()}/${maxSlots()}) · ${id}`);
      this.broadcast();
      return;
    }
    SESSIONS.push(
      s(id, wsId, slot, "", "", {
        name: SAVED_TERM_NAMES[id] ?? this.autoSessionName(wsId, slot, id),
        status: "shell",
        cwd: ws.path,
        sinceMs: 0,
        sinceTs: Date.now(),
        revived: true,
        resumeReason: "일반 셸 · 작업 폴더 유지",
        lastOutput: "웹뷰 재시작 · 세션 이어짐",
      }),
    );
    this.logEvent("state", `웹뷰 재시작 · 기본 터미널 재부착 · SLOT ${slot}`, id);
    this.broadcast();
  }

  renameSession(id: string, name?: string) {
    const sess = SESSIONS.find((x) => x.id === id);
    if (!sess) return;
    // 비우면 역할 세션은 페르소나 이름으로, 기본 터미널은 자동 이름으로 돌아간다
    const next = name?.trim() || (sess.personaId ? undefined : this.autoSessionName(sess.workspaceId, sess.slot, id));
    if (sess.name === next) return;
    sess.name = next;
    this.logEvent("app", name?.trim() ? `세션 이름 변경 · ${next}` : `세션 이름 해제 — ${next ?? "페르소나 이름"}으로`, id);
    this.broadcast();
  }

  setSessionTitle(id: string, title?: string) {
    const sess = SESSIONS.find((x) => x.id === id);
    const next = title?.trim() || undefined;
    if (!sess || sess.title === next) return;
    sess.title = next;
    this.logEvent("app", next ? `직함 덮어쓰기 · ${next}` : "직함 덮어쓰기 해제 — 페르소나 직함으로", id);
    this.broadcast();
  }

  setSessionCli(id: string, cli: AgentCliId) {
    const sess = SESSIONS.find((x) => x.id === id);
    const next = cli === "codex" ? "codex" : undefined; // claude는 비워 둔다 — team.json에 생략 (M37)
    if (!sess || sess.cli === next) return;
    sess.cli = next;
    if (agentAttached(sess)) sess.restartNeeded = true;
    this.logEvent("agent", `엔진 변경 · ${cli === "codex" ? "Codex" : "Claude Code"}${sess.restartNeeded ? " · 재시작 필요" : ""}`, id);
    this.broadcast();
  }

  takenNames(wsId: string, exceptId?: string) {
    const out = new Set<string>();
    for (const x of SESSIONS) {
      if (x.workspaceId !== wsId || x.id === exceptId) continue;
      const p = PERSONAS.find((pp) => pp.id === x.personaId);
      out.add(sessionName(x, p).toLowerCase());
      if (p) out.add(p.name.toLowerCase());
    }
    return out;
  }

  sessionNameError(wsId: string, name: string, exceptId?: string) {
    return sessionNameError(name, this.takenNames(wsId, exceptId));
  }

  autoSessionName(wsId: string, slot?: number, exceptId?: string) {
    const ws = WORKSPACES.find((x) => x.id === wsId);
    return pickAutoName(projectStem(ws?.name ?? wsId), slot ?? freeSlot(wsId) ?? 1, this.takenNames(wsId, exceptId));
  }

  setSavedTerminalNames(map: Record<string, string>) {
    SAVED_TERM_NAMES = { ...map };
    let changed = false;
    for (const x of SESSIONS) {
      const n = SAVED_TERM_NAMES[x.id];
      if (x.personaId || !n || x.name === n) continue;
      x.name = n;
      changed = true;
    }
    if (changed) this.broadcast();
  }

  savedTerminalNames() {
    // 열린 워크스페이스는 지금 세션이 원본, 닫힌 워크스페이스는 받은 값을 그대로 넘긴다
    const live = new Set(SESSIONS.map((x) => x.workspaceId));
    const out: Record<string, string> = {};
    for (const [id, n] of Object.entries(SAVED_TERM_NAMES)) if (!live.has(id.split("@")[1])) out[id] = n;
    for (const x of SESSIONS) if (!x.personaId && x.name) out[x.id] = x.name;
    return out;
  }

  hydrateUnseen(wsId: string, ids: string[]) {
    const want = new Set(ids);
    let changed = false;
    for (const sess of SESSIONS) {
      if (sess.workspaceId !== wsId || !want.has(sess.id) || sess.unseen) continue;
      sess.unseen = true;
      changed = true;
    }
    if (changed) this.broadcast();
  }

  applyMemory(samples: { id: string; mb: number; peakMb: number }[]) {
    let changed = false;
    for (const m of samples) {
      const sess = SESSIONS.find((x) => x.id === m.id);
      if (!sess || (sess.memoryMb === m.mb && sess.memoryPeakMb === m.peakMb)) continue;
      sess.memoryMb = m.mb;
      sess.memoryPeakMb = m.peakMb;
      changed = true;
    }
    if (changed) this.broadcastSoon();
  }

  applyAgents(list: { id: string; agent: string; peer?: string }[]) {
    const found = new Map(list.map((x) => [x.id, x]));
    let changed = false;
    for (const sess of SESSIONS) {
      const next = found.get(sess.id); // 미검출은 undefined — 내려간 에이전트 표시를 지운다
      if (sess.agent === next?.agent && sess.peerName === next?.peer) continue;
      sess.agent = next?.agent;
      sess.peerName = next?.peer; // Claude Code 세션 이름 — 번호 칸이 끝 조각을 보인다
      changed = true;
    }
    if (changed) this.broadcastSoon();
  }

  applyAgentState(evt: AgentStateApply) {
    const sess = SESSIONS.find((x) => x.id === evt.session);
    if (!sess) return;
    sess.restored = false; // 실물 에이전트가 붙었다 — 복원 대기 상태 해제
    const prev = sess.status;
    sess.agentSessionId = evt.agentSession.slice(0, 8);
    if (evt.status) sess.status = evt.status;
    sess.waitingFor = evt.waitingFor;
    sess.pendingTool = evt.pendingTool; // 승인함 (0.6 §13-4) — waiting이 아니면 Rust가 싣지 않아 지워진다
    // 카드 전부 (훅 점검 1번) — 옛 페이로드(카드 목록 없음)는 첫 장 하나로 본다
    sess.pendingTools = evt.pendingTools ?? (evt.pendingTool ? [evt.pendingTool] : undefined);
    sess.stalled = evt.stalled; // 멈춤 배지 (0.6 A5)
    sess.activity = evt.activity; // 훅 2차 소스 (FR-D-15) — 도구명, 없으면 지운다
    if (evt.subagents !== undefined) sess.subagents = evt.subagents; // FR-D-18
    if (evt.costUsd !== undefined) sess.costUsd = evt.costUsd; // statusLine (FR-D-19)
    if (evt.contextPct !== undefined) sess.contextPct = evt.contextPct; // 컨텍스트 배지 (0.6 토큰 #5)
    if (evt.rateLimit !== undefined) sess.rateLimit = evt.rateLimit; // 한도 (0.6 F1)
    sess.stateReason = evt.stateReason; // 판정 근거 (0.6 §4) — 지금 상태의 것이라 없으면 지운다
    if (evt.degraded !== undefined) sess.degraded = evt.degraded; // 낮은 신뢰 (FR-G-27)
    sess.versionGap = evt.versionGap; // 버전 범위 밖 (FR-D-62) — Rust가 매 방송에 싣는다. 없으면 범위 안
    sess.resumable = evt.resumable;
    sess.resumeReason = evt.resumable ? "대화 기록과 작업 폴더가 맞습니다" : "대화 기록 없음";
    if (evt.version) sess.agentVersion = evt.version;
    sess.exitCode = evt.exitCode;
    if (evt.status && prev !== evt.status) {
      // 채택 세션은 앱이 붙기 전부터 그 상태였다 — Rust가 실은 시각이 있으면 그걸 쓴다 (B19)
      sess.sinceTs = evt.sinceMs ?? Date.now();
      sess.sinceMs = Math.max(0, Date.now() - sess.sinceTs);
      // 미확인 마킹은 알림 대상과 같은 2종뿐이다 (FR-G-45)
      if (evt.status === "waiting" || evt.status === "dead") sess.unseen = true;
      // 다시 일을 시작했다 — 턴 완료·보고 전 신호는 지난 턴의 것이다 (완료 보고는 본 것만 지운다)
      if (evt.status === "busy") {
        if (sess.unseenDone === "turn") sess.unseenDone = undefined;
        sess.reportPending = false;
        sess.reportProgress = false;
      }
      if (evt.status !== "dead") sess.restartNeeded = sess.restartNeeded && evt.status === "starting";
      sess.lastOutput =
        evt.status === "waiting"
          ? `승인 대기 · ${evt.waitingFor ?? ""}`
          : evt.status === "dead"
            ? `종료됨 · exit ${evt.exitCode ?? "?"}`
            : evt.status === "busy"
              ? "작업 중"
              : sess.lastOutput;
      this.logEvent("state", `${prev} → ${evt.status}`, sess.id);
    }
    // 턴 완료 (C1) — Rust가 30초+ 턴의 Stop에만 싣는다. 완료 보고가 떠 있으면 더 강한 쪽을 둔다
    if (evt.completed) {
      if (sess.unseenDone !== "report") sess.unseenDone = "turn";
      const r = handoffReport(MESSAGES, sess.id);
      sess.reportPending = r !== undefined;
      sess.reportProgress = r === "progress";
    }
    // busy 중에는 카드 한 줄에 현재 도구를 부연한다 (FR-D-15) — 전이 없는 activity 갱신도 반영
    if (sess.status === "busy") {
      sess.lastOutput = sess.activity ? `작업 중 · ${sess.activity}` : "작업 중";
    }
    this.broadcastSoon();
  }

  /** 한 줄 요약 반영 (M35) — 라이브(session-recap 이벤트)와 복원(session_recaps) 공용 */
  applyRecap(id: string, text: string) {
    const sess = SESSIONS.find((x) => x.id === id);
    if (!sess || sess.lastRecap === text) return;
    sess.lastRecap = text;
    this.broadcastSoon();
  }

  setPermissionOverride(id: string, perms?: Permissions) {
    const sess = SESSIONS.find((x) => x.id === id);
    if (!sess || !sess.personaId) return;
    const jobPerms = JOBS.find((j) => j.id === sess.jobId)?.permissions;
    const prevEffective = JSON.stringify(sess.permOverride ?? jobPerms);
    // 직무 기본값과 같은 오버라이드는 저장하지 않는다 — team.json에 무의미한 항목을 남기지 않기 위해
    const next = perms && jobPerms && JSON.stringify(perms) === JSON.stringify(jobPerms) ? undefined : perms;
    if (JSON.stringify(sess.permOverride) === JSON.stringify(next)) return;
    sess.permOverride = next;
    // 유효 권한이 달라졌으면 실행 플래그가 어긋난다 — 재시작 필요 (E11′)
    if (prevEffective !== JSON.stringify(sess.permOverride ?? jobPerms)) sess.restartNeeded = true;
    const desc = next
      ? `write ${next.write ? "✓" : "—"} · commit ${next.commit ? "✓" : "—"} · push ${next.push ? "✓" : "—"}`
      : "해제 — 직무 기본값";
    this.logEvent("agent", `슬롯 권한 오버라이드 · ${desc}${sess.restartNeeded ? " · 재시작 필요" : ""}`, id);
    this.broadcast();
  }

  noteSpawnFlags(sessionId: string, flags: string, cli: AgentCliId) {
    const sess = SESSIONS.find((x) => x.id === sessionId);
    if (!sess || (sess.spawnFlags === flags && sess.spawnCli === cli)) return;
    sess.spawnFlags = flags;
    sess.spawnCli = cli;
    this.broadcast();
  }

  updateSessionRole(id: string, personaId: string, jobId: string) {
    const sess = SESSIONS.find((x) => x.id === id);
    if (!sess) return;
    const wasRoleless = !sess.personaId;
    const permChanged = sess.jobId !== jobId;
    sess.personaId = personaId;
    sess.jobId = jobId;
    if (permChanged) sess.restartNeeded = true;
    if (permChanged) sess.permOverride = undefined; // 직무가 바뀌면 이전 직무 기준 오버라이드는 무의미하다
    const pName = PERSONAS.find((x) => x.id === personaId)?.name ?? personaId;
    const jName = JOBS.find((x) => x.id === jobId)?.name ?? jobId;
    const suffix = permChanged ? " · 권한 변경 → 재시작 필요" : "";
    if (!personaId) this.logEvent("agent", `역할 해제 · 기본 터미널로 전환${suffix}`, id);
    else if (wasRoleless) this.logEvent("agent", `역할 부여 · ${pName} · ${jName}${suffix}`, id);
    else this.logEvent("agent", `역할 변경 · ${pName} · ${jName}${suffix}`, id);
    this.broadcast();
  }

  createMission(wsId: string, name: string, goal: string, branch?: string) {
    const id = `mission-${seq++}`;
    MISSIONS.push({
      id,
      workspaceId: wsId,
      name,
      file: `.eqmux/missions/${id}.md`,
      status: "todo",
      goal,
      outputs: [],
      branch,
      assigned: [],
    });
    if (!isTauri()) this.logEvent("mission", `임무 생성 · ${name}`, undefined, wsId); // 실물은 Rust가 기록 (C1)
    this.broadcast();
  }

  cycleMissionStatus(id: string) {
    const m = MISSIONS.find((x) => x.id === id);
    if (!m) return;
    const order: Mission["status"][] = ["todo", "in-progress", "in-review", "done"];
    m.status = order[(order.indexOf(m.status) + 1) % order.length];
    this.logEvent("mission", `${m.name} → ${m.status}`, undefined, m.workspaceId);
    this.broadcast();
  }

  hydrateMissions(wsId: string, list: Mission[]) {
    eventLogged(); // 임무 생성·배정·상태 이벤트는 Rust가 쓴다 (C1) — 임무 재실측이 그 신호다
    for (let i = MISSIONS.length - 1; i >= 0; i--) {
      if (MISSIONS[i].workspaceId === wsId) MISSIONS.splice(i, 1);
    }
    MISSIONS.push(...list);
    // 배정의 원본은 역할 파일 (FR-E-58) — 세션의 missionId를 파일 실측에 맞춘다
    for (const sess of SESSIONS) {
      if (sess.workspaceId !== wsId) continue;
      sess.missionId = list.find((m) => m.assigned.includes(sess.id))?.id;
    }
    this.broadcast();
  }

  toggleAssign(missionId: string, sessionId: string) {
    const m = MISSIONS.find((x) => x.id === missionId);
    if (!m) return;
    const i = m.assigned.indexOf(sessionId);
    if (i >= 0) m.assigned.splice(i, 1);
    else {
      // 배정은 이동이다 (U55) — 역할 파일의 임무 블록은 하나라 실모드도 이전 임무에서 빠진다
      for (const o of MISSIONS) {
        const j = o !== m && o.workspaceId === m.workspaceId ? o.assigned.indexOf(sessionId) : -1;
        if (j >= 0) o.assigned.splice(j, 1);
      }
      m.assigned.push(sessionId);
    }
    const sess = SESSIONS.find((x) => x.id === sessionId);
    if (sess) sess.missionId = i >= 0 ? undefined : missionId;
    this.logEvent("mission", `임무 배정 변경 · ${m.name}`, sessionId);
    this.broadcast();
  }

  addWorkspace(remote?: string) {
    const n = seq++;
    const name = remote ? remote.split("/").pop()! : `Repo-${n}`;
    WORKSPACES.push({
      id: `ws${n}`,
      name,
      path: `C:\\workspace\\${name}`,
      remote,
      branch: "main",
      branchNote: remote ? "clone 완료 · 방금" : "main · 방금",
      open: false,
      pathMissing: false,
      teamFile: ".eqmux/team.json",
    });
    this.logEvent("app", `저장소 등록 · ${name}`);
    this.broadcast();
  }

  openWorkspace(id: string) {
    const ws = WORKSPACES.find((x) => x.id === id);
    if (!ws || ws.pathMissing) return;
    if (!ws.open && WORKSPACES.filter((x) => x.open).length >= MAX_OPEN_WORKSPACES) {
      this.logEvent("app", `동시 오픈 상한 ${MAX_OPEN_WORKSPACES} 도달`);
    } else if (!ws.open) {
      ws.open = true;
      this.logEvent("app", `워크스페이스 열림 · ${ws.name}`, undefined, ws.id);
    }
    this.broadcast();
  }

  closeWorkspace(id: string) {
    const ws = WORKSPACES.find((x) => x.id === id);
    if (!ws || !ws.open) return;
    ws.open = false;
    this.logEvent("app", `워크스페이스 닫힘 · ${ws.name} (세션은 백그라운드 유지)`, undefined, ws.id);
    this.broadcast();
  }

  repairWorkspace(id: string) {
    const ws = WORKSPACES.find((x) => x.id === id);
    if (!ws) return;
    ws.pathMissing = false;
    ws.branch = "main";
    ws.branchNote = "main · 경로 재지정됨";
    this.logEvent("app", `경로 재지정 · ${ws.name}`, undefined, ws.id);
    this.broadcast();
  }

  renameWorkspace(id: string, name: string) {
    const i = WORKSPACES.findIndex((x) => x.id === id);
    const ws = WORKSPACES[i];
    if (!ws || ws.name === name) return;
    this.logEvent("app", `워크스페이스 이름 변경 · ${ws.name} → ${name}`, undefined, ws.id);
    // 새 객체로 바꾼다 — 탭 · 행 · 카드의 For는 같은 객체면 다시 그리지 않아 옛 이름이 남는다 (hydrateWorkspaces와 같다)
    WORKSPACES[i] = { ...ws, name };
    this.broadcast();
  }

  hydrateLibrary(jobs: Job[], personas: Persona[]) {
    libRev++;
    // 직무 권한이 바뀌면 그 직무로 도는 세션의 실행 플래그가 어긋난다 — 플래그는 스폰 시점에
    // args로 박히므로 파일만 고쳐서는 돌고 있는 프로세스가 따라오지 않는다. 라이브러리 편집도
    // 슬롯 오버라이드·직무 교체와 같은 자리에서 재시작 필요를 세운다 (E11′ · B39).
    for (const sess of SESSIONS) {
      if (!sess.jobId || !agentAttached(sess)) continue;
      const bj = JOBS.find((j) => j.id === sess.jobId);
      const aj = jobs.find((j) => j.id === sess.jobId);
      if (!bj || !aj) continue;
      // 권한은 슬롯 오버라이드가 있으면 그것이 원천이고, 묻지 않고 돌릴 명령(구현 요청 B 5번)은 늘 직무에서 온다
      const permChanged = !sess.permOverride && JSON.stringify(bj.permissions) !== JSON.stringify(aj.permissions);
      const allowChanged = JSON.stringify(bj.allowCommands ?? []) !== JSON.stringify(aj.allowCommands ?? []);
      if (permChanged || allowChanged) {
        sess.restartNeeded = true;
        this.logEvent("agent", `직무 ${permChanged ? "권한" : "묻지 않고 돌릴 명령"} 변경 · ${sess.jobId} · 재시작 필요`, sess.id);
      }
    }
    // 배열 참조를 바꾸지 않고 내용만 교체 — 화면·합성이 같은 배열을 계속 본다
    JOBS.splice(0, JOBS.length, ...jobs);
    PERSONAS.splice(0, PERSONAS.length, ...personas);
    this.broadcast();
  }

  hydrateWorkspaces(list: Workspace[]) {
    const openIds = new Set(WORKSPACES.filter((w) => w.open).map((w) => w.id));
    const oldIds = WORKSPACES.map((w) => w.id);
    WORKSPACES.length = 0;
    for (const w of list) WORKSPACES.push({ ...w, open: openIds.has(w.id) });
    // 레지스트리에 없는 워크스페이스의 목 세션·임무는 함께 걷어낸다.
    // PTY도 함께 죽인다 — 화면에서만 지우면 재접속 불가능한 고아 프로세스가 계속 돈다
    const valid = new Set(WORKSPACES.map((w) => w.id));
    for (const id of oldIds) if (!valid.has(id)) killServerTerm(id); // 서버 탭 PTY도 (BR-04)
    for (let i = SESSIONS.length - 1; i >= 0; i--) {
      if (!valid.has(SESSIONS[i].workspaceId)) {
        killPty(SESSIONS[i].id);
        forgetAgent(SESSIONS[i].id); // P-9 — 추적 맵·게이트·토큰까지 함께
        SESSIONS.splice(i, 1);
      }
    }
    for (let i = MISSIONS.length - 1; i >= 0; i--) {
      if (!valid.has(MISSIONS[i].workspaceId)) MISSIONS.splice(i, 1);
    }
    this.broadcast();
  }

  removeWorkspace(id: string) {
    const i = WORKSPACES.findIndex((x) => x.id === id);
    if (i < 0) return;
    const ws = WORKSPACES[i];
    WORKSPACES.splice(i, 1);
    killServerTerm(id); // 서버 탭 dev 서버가 포트를 쥐고 남지 않게 (BR-04)
    for (let j = SESSIONS.length - 1; j >= 0; j--) {
      if (SESSIONS[j].workspaceId === id) {
        killPty(SESSIONS[j].id); // 등록 해제 = 세션도 끝 — PTY 고아 방지
        forgetAgent(SESSIONS[j].id); // P-9 — 추적 맵·게이트·토큰까지 함께
        SESSIONS.splice(j, 1);
      }
    }
    for (let j = MISSIONS.length - 1; j >= 0; j--) {
      if (MISSIONS[j].workspaceId === id) MISSIONS.splice(j, 1);
    }
    this.logEvent("app", `등록 해제 · ${ws.name} (디스크는 그대로)`);
    this.broadcast();
  }

  savePersona(p: Persona) {
    libRev++;
    const i = PERSONAS.findIndex((x) => x.id === p.id);
    if (i >= 0) PERSONAS[i] = p;
    this.logEvent("app", `페르소나 저장 · ${p.name}`);
    this.broadcast();
  }

  addPersona() {
    libRev++;
    const n = seq++;
    PERSONAS.push({ id: `p${n}`, name: `새 페르소나`, hint: "판단 성향 1줄 (P3 예산 5~10줄)", color: "blue" });
    this.broadcast();
  }

  saveJob(j: Job) {
    libRev++;
    const i = JOBS.findIndex((x) => x.id === j.id);
    if (i >= 0) JOBS[i] = j;
    else JOBS.push(j);
    this.logEvent("app", `직무 저장 · ${j.name}`);
    this.broadcast();
  }

  deleteJob(id: string) {
    libRev++;
    const i = JOBS.findIndex((x) => x.id === id);
    if (i < 0) return;
    JOBS.splice(i, 1);
    this.broadcast();
  }

  listTurns(sessionId: string): TranscriptTurn[] {
    return TURNS.get(sessionId) ?? [];
  }

  sendInput(sessionId: string, text: string) {
    const turns = TURNS.get(sessionId) ?? [];
    turns.push({ role: "user", time: nowTime(), text });
    turns.push({ role: "agent", time: nowTime(), text: "입력을 PTY로 전달했습니다 (V3) — 목 응답입니다." });
    TURNS.set(sessionId, turns);
    this.broadcast();
  }

  subscribe(cb: () => void) {
    this.listeners.add(cb);
    if (!this.timer) {
      this.timer = setInterval(() => {
        // 기준점(sinceTs)이 있으면 거기서 계산한다 (B19) — 누산은 창이 백그라운드로 내려가
        // 타이머가 스로틀되는 만큼 덜 센다. 기준점 없는 목 시드만 종전대로 누산한다.
        const now = Date.now();
        for (const sess of SESSIONS) {
          sess.sinceMs = sess.sinceTs === undefined ? sess.sinceMs + 30000 : Math.max(0, now - sess.sinceTs);
        }
        // 숨김 동안은 전역 방송을 쉰다 (최적화 D7) — 경과 시간만 갱신하고 다시 그리는 연쇄는 일으키지 않는다
        if (typeof document !== "undefined" && document.hidden) return;
        this.listeners.forEach((l) => l());
      }, 30000);
    }
    return () => {
      this.listeners.delete(cb);
      if (this.listeners.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    };
  }
}

export const backend: Backend = new MockBackend();

// ── 패널 목 데이터 — docs/design.pen PAlmZ(git) · KcL3j(로그) · rBkF0(포트) · AXXhV(diff)의 카피 ──

export interface GitCommit {
  hash: string;
  message: string;
  author: string;
  when: string;
  tag?: string;
}

export interface GitChangedFile {
  status: "M" | "A" | "D";
  path: string;
  stat: string; // "+18 −6"
}

export interface DiffLine {
  no: number | null; // pad 필러 행은 번호가 없다 (B8)
  text: string;
  kind: "add" | "del" | "pad" | null;
}

/** Git Diff & Editor (AXXhV) — feature/auth-refactor의 변경 파일 목 */
export const DIFF_BRANCH = { name: "feature/auth-refactor", ahead: 2, behind: 0 };

// 파일별 diff 원본 — 실측 unified diff와 같은 순서의 ctx/del/add 시퀀스.
// 화면 배열(DIFF_CONTENT)과 목록 stat(DIFF_FILES)을 여기서 파생시켜 수치가 구조적으로 일치한다 (B6).
type DiffSrc = ["ctx" | "del" | "add", string][];

const DIFF_SRC: Record<string, DiffSrc> = {
  "src/auth/session.ts": [
    ["del", 'import { sign, verify } from "./token";'],
    ["add", 'import { signToken, verifyToken } from "./token";'],
    ["ctx", 'import type { User } from "../types";'],
    ["ctx", ""],
    ["ctx", "export async function createSession(user: User) {"],
    ["del", "  const token = sign(user.id);"],
    ["del", "  return { token, user };"],
    ["add", "  const claims = await buildClaims(user);"],
    ["add", "  const token = await signToken(claims);"],
    ["add", "  const expiresAt = Date.now() + SESSION_TTL;"],
    ["add", "  return { token, user, expiresAt };"],
    ["ctx", "}"],
    ["ctx", ""],
    ["ctx", "export async function restoreSession(raw: string) {"],
    ["del", "  return verify(raw);"],
    ["add", "  const result = await verifyToken(raw);"],
    ["add", "  if (!result.valid) return null;"],
    ["add", "  return hydrateSession(result.claims);"],
    ["ctx", "}"],
    ["ctx", ""],
    ["ctx", "export const SESSION_TTL = 1000 * 60 * 60;"],
  ],
  "src/auth/token.ts": [
    ["ctx", 'import { SECRET } from "./config";'],
    ["add", 'import { sealed, unseal } from "./crypto";'],
    ["ctx", ""],
    ["del", "export function sign(id: string) {"],
    ["del", '  return btoa(id + ":" + SECRET);'],
    ["add", "export async function signToken(claims: Claims) {"],
    ["add", "  const payload = JSON.stringify(claims);"],
    ["add", "  return sealed(payload, SECRET);"],
    ["ctx", "}"],
    ["ctx", ""],
    ["del", "export function verify(raw: string) {"],
    ["del", '  return raw.startsWith("v1:");'],
    ["add", "export async function verifyToken(raw: string) {"],
    ["add", "  const opened = unseal(raw, SECRET);"],
    ["add", "  if (!opened) return { valid: false };"],
    ["add", "  return { valid: true, claims: JSON.parse(opened) };"],
    ["ctx", "}"],
    ["ctx", ""],
    ["add", "export type Claims = { sub: string; exp: number };"],
    ["add", "export const TOKEN_VERSION = 2;"],
  ],
  "src/auth/guard.ts": [
    ["add", 'import { verifyToken } from "./token";'],
    ["add", 'import type { Claims } from "./token";'],
    ["add", ""],
    ["add", "export interface GuardResult {"],
    ["add", "  ok: boolean;"],
    ["add", "  claims?: Claims;"],
    ["add", "}"],
    ["add", ""],
    ["add", "export async function guard(raw: string): Promise<GuardResult> {"],
    ["add", "  const r = await verifyToken(raw);"],
    ["add", "  if (!r.valid) return { ok: false };"],
    ["add", "  if (r.claims.exp < Date.now()) return { ok: false };"],
    ["add", "  return { ok: true, claims: r.claims };"],
    ["add", "}"],
  ],
  "tests/auth/session.test.ts": [
    ["ctx", 'import { createSession } from "../../src/auth/session";'],
    ["add", 'import { guard } from "../../src/auth/guard";'],
    ["ctx", ""],
    ["del", 'test("createSession returns token", async () => {'],
    ["add", 'test("createSession returns sealed token + expiry", async () => {'],
    ["ctx", "  const s = await createSession(user);"],
    ["del", "  expect(s.token).toBeDefined();"],
    ["add", "  expect(s.expiresAt).toBeGreaterThan(Date.now());"],
    ["ctx", "});"],
    ["add", ""],
    ["add", 'test("guard rejects expired claims", async () => {'],
    ["add", "  expect((await guard(expired)).ok).toBe(false);"],
    ["add", "});"],
  ],
  "package.json": [
    ["ctx", "{"],
    ["ctx", '  "name": "academy",'],
    ["ctx", '  "dependencies": {'],
    ["del", '    "jsonwebtoken": "^9.0.0",'],
    ["add", '    "iron-webcrypto": "^1.2.1",'],
    ["add", '    "tsx": "^4.19.0",'],
    ["ctx", '    "vitest": "^2.0.0"'],
    ["ctx", "  }"],
    ["ctx", "}"],
  ],
  "src/auth/legacy.ts": [
    ["del", "// legacy session store — v1 토큰 경로"],
    ["del", 'import { SECRET } from "./config";'],
    ["del", ""],
    ["del", "const store = new Map<string, string>();"],
    ["del", ""],
    ["del", "export function put(id: string, raw: string) {"],
    ["del", "  store.set(id, raw + SECRET);"],
    ["del", "}"],
    ["del", ""],
    ["del", "export function take(id: string) {"],
    ["del", "  return store.get(id);"],
    ["del", "}"],
  ],
};

/** 실측 파서(diff.rs)와 같은 정렬 규칙 (B8) — 변경 런의 i번째 del과 i번째 add를 같은 행에 놓고
 *  짧은 쪽은 pad 필러로 채운다. 양측 배열은 항상 같은 길이. 한쪽이 통째로 비면 빈 배열(B5 빈 상태). */
export function alignDiff(src: DiffSrc): { base: DiffLine[]; current: DiffLine[] } {
  const base: DiffLine[] = [];
  const current: DiffLine[] = [];
  let dels: string[] = [];
  let adds: string[] = [];
  const pad = (): DiffLine => ({ no: null, text: "", kind: "pad" });
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
      base.push(i < dels.length ? { no: null, text: dels[i], kind: "del" } : pad());
      current.push(i < adds.length ? { no: null, text: adds[i], kind: "add" } : pad());
    }
    dels = [];
    adds = [];
  };
  for (const [kind, text] of src) {
    if (kind === "del") dels.push(text);
    else if (kind === "add") adds.push(text);
    else {
      flush();
      base.push({ no: null, text, kind: null });
      current.push({ no: null, text, kind: null });
    }
  }
  flush();
  for (const side of [base, current]) {
    let n = 0;
    for (const l of side) if (l.kind !== "pad") l.no = ++n;
  }
  const hasReal = (side: DiffLine[]) => side.some((l) => l.kind !== "pad");
  return { base: hasReal(base) ? base : [], current: hasReal(current) ? current : [] };
}

// 목록 stat도 원본에서 파생 — "+a −d"가 상태바의 add/del 카운트와 항상 같다 (B6)
const statOf = (src: DiffSrc, status: "A" | "M" | "D"): string => {
  const a = src.filter(([k]) => k === "add").length;
  const d = src.filter(([k]) => k === "del").length;
  return status === "A" ? `+${a}` : status === "D" ? `−${d}` : `+${a} −${d}`;
};

export const DIFF_FILES: GitChangedFile[] = (
  [
    ["M", "src/auth/session.ts"],
    ["M", "src/auth/token.ts"],
    ["A", "src/auth/guard.ts"],
    ["M", "tests/auth/session.test.ts"],
    ["M", "package.json"],
    ["D", "src/auth/legacy.ts"],
  ] as ["M" | "A" | "D", string][]
).map(([status, path]) => ({ status, path, stat: statOf(DIFF_SRC[path], status) }));

/** 파일별 BASE/CURRENT 내용 — 모든 변경 파일이 diff를 갖고(B5) 양측 행이 정렬돼 있다(B8) */
export const DIFF_CONTENT: Record<string, { base: DiffLine[]; current: DiffLine[] }> = {};
for (const p of Object.keys(DIFF_SRC)) DIFF_CONTENT[p] = alignDiff(DIFF_SRC[p]);

// git 패널 요약 — 커밋 서사·수치·브랜치를 diff 목에서 파생시켜 화면 간 불일치를 없앤다 (B6·B13)
// ahead 2 = origin/main 태그 위의 커밋 2개. HEAD = commits[0] — diff 화면 BASE 라벨의 출처.
const GIT_COMMITS: GitCommit[] = [
  { hash: "8f31c2a", message: "auth: 토큰 서명을 sealed 방식으로 교체", author: "ReDocu", when: "10분 전", tag: DIFF_BRANCH.name },
  { hash: "3d92b41", message: "auth: 세션 만료(expiresAt) 도입", author: "ReDocu", when: "1시간 전" },
  { hash: "07c0aa9", message: "auth: v1 토큰 경로 정리 준비", author: "ReDocu", when: "1일 전", tag: "origin/main" },
  { hash: "d447777", message: "테스트: vitest 기반으로 전환", author: "ReDocu", when: "2일 전" },
  { hash: "a5bafbe", message: "Initial commit", author: "ReDocu", when: "1주 전" },
];

export const GIT_STATE = {
  repo: "acme/academy", // WORKSPACES의 Academy remote와 같은 저장소 (B13)
  branch: DIFF_BRANCH.name,
  ahead: DIFF_BRANCH.ahead,
  behind: DIFF_BRANCH.behind,
  changed: DIFF_FILES.length,
  added: DIFF_FILES.filter((f) => f.status === "A").length,
  modified: DIFF_FILES.filter((f) => f.status === "M").length,
  deleted: DIFF_FILES.filter((f) => f.status === "D").length,
  lastCommit: GIT_COMMITS[0].message,
  commits: GIT_COMMITS,
};

/** 서버 로그 (KcL3j) — 실시간 스트림 목 */
export interface ServerLog {
  time: string;
  type: "앱" | "세션" | "store" | "agent" | "git";
  message: string;
  level: "info" | "warn" | "error";
  expandable?: boolean;
}

export const SERVER_LOGS: ServerLog[] = [
  { time: "09:47:46", type: "앱", message: "EQMUX 시작 → 워크스페이스 Academy", level: "info" },
  { time: "09:47:46", type: "세션", message: "세션 생성: EQMux/미라 (페르소나 모드)", level: "info" },
  { time: "09:47:46", type: "세션", message: "세션 생성: Academy/카이 (Claude Code)", level: "info" },
  { time: "09:47:46", type: "세션", message: "세션 생성: Academy/노엘 (Claude Code)", level: "info" },
  { time: "09:47:48", type: "세션", message: "세션 생성: Academy/린 (Claude Code)", level: "info" },
  { time: "09:48:02", type: "store", message: "scrollback batch committed · 42ms", level: "info" },
  { time: "09:48:19", type: "agent", message: "노엘 resume mapping restored", level: "warn" },
  { time: "09:49:04", type: "git", message: "git diff --check → exit 1", level: "error", expandable: true },
  { time: "09:49:10", type: "store", message: "cleanup complete · 43MB reclaimed", level: "info" },
];

export const LOG_METRICS = { info: 112, warn: 11, error: 5, total: 128, rate: "4.2 events/s" };

/** 포트 (rBkF0) — 세션 포트 + 시스템 포트 요약 */
export interface SessionPort {
  port: number;
  badge: "LISTENING" | "DEBUG";
  proc: string;
  session: string;
  host: string;
}

export const SESSION_PORTS: SessionPort[] = [
  { port: 5173, badge: "LISTENING", proc: "vite", session: "노엘", host: "127.0.0.1" },
  { port: 3000, badge: "LISTENING", proc: "next dev", session: "카이", host: "127.0.0.1" },
  { port: 9229, badge: "DEBUG", proc: "node inspector", session: "린", host: "127.0.0.1" },
];

/** 관제 레일 워크트리 목 (브라우저 dev) — 본체 + 세션 워크트리(솔) + 사람이 만든 외부 워크트리 */
export const MOCK_WORKTREES: Record<string, WorktreeInfo[]> = {
  "C:\\workspace\\Academy": [
    { path: "C:\\workspace\\Academy", branch: "main", head: "a5be1be", isMain: true, isSession: false },
    { path: "C:\\workspace\\Academy\\.eqmux\\worktrees\\sol", branch: "eqmux/sol", head: "8f31c2a", isMain: false, isSession: true },
    { path: "C:\\workspace\\academy-auth", branch: "feature/auth-refactor", head: "3d92b41", isMain: false, isSession: false },
  ],
};

/** 실행 › 환경변수 목 (브라우저 dev) — 값은 패널이 기본으로 가린다 */
export const MOCK_ENV: EnvFile[] = [
  {
    file: ".env",
    vars: [
      { key: "PORT", value: "5173" },
      { key: "DATABASE_URL", value: "postgres://academy:dev-only@localhost:5432/academy" },
      { key: "AUTH_SECRET", value: "dev-secret-change-me" },
      { key: "SESSION_TTL", value: "3600" },
    ],
  },
  {
    file: ".env.local",
    vars: [
      { key: "API_BASE", value: "http://localhost:3000" },
      { key: "DEBUG", value: "auth:*" },
    ],
  },
];

export const PORT_SUMMARY = { session: 3, system: 28, conflicts: 0, exposed: 0 };

