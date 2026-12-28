// EQMUX 도메인 타입 — PRD C §7.1 · PRD D §4.2.1/§7.1 · PRD G §7.1 스키마의 TS 대응.
// 백엔드(Tauri Rust)와 주고받는 계약이므로 여기 외의 곳에서 도메인 형태를 재정의하지 않는다.
import { t, tf } from "./i18n";
import { humanTyping } from "./backend/pty";
import { settings } from "./backend/settings";

/** PRD D §4.2.1 — 에이전트 어휘 6종을 그대로 채택 (G2) */
export type AgentStatus = "starting" | "busy" | "waiting" | "shell" | "idle" | "dead";

/** 관리 기동이 되는 CLI (M37) — Rust agent.rs의 CLI_CLAUDE·CLI_CODEX와 같은 문자열 */
export type AgentCliId = "claude" | "codex";
export const AGENT_CLI_LABEL: Record<AgentCliId, string> = { claude: "Claude Code", codex: "Codex" };
export const cliOf = (s: { cli?: AgentCliId } | undefined): AgentCliId => s?.cli ?? "claude";
/** 돌고 있는 프로세스의 엔진 — 슬롯 엔진(cli)을 바꿔도 이미 뜬 프로세스는 spawnCli다 (B82 · B267) */
export const runCliOf = (s: { cli?: AgentCliId; spawnCli?: AgentCliId } | undefined): AgentCliId =>
  s?.spawnCli ?? cliOf(s);

/** 감지된 에이전트 표시 이름(Job 트리 실측 `Claude`·`Codex`) → 엔진 id (U42). 모르는 CLI면 undefined */
export const detectedCli = (agent: string | undefined): AgentCliId | undefined =>
  /claude/i.test(agent ?? "") ? "claude" : /codex/i.test(agent ?? "") ? "codex" : undefined;

/** 슬롯 엔진이 돌고 있는 엔진과 다른가 (B82) — 그러면 재시작은 대화 유지가 아니라 새 엔진으로
 *  새로 시작이다. 이 앱이 띄운 기록(spawnCli)이 없으면 모른다 — false */
export const engineSwitched = (s: { cli?: AgentCliId; spawnCli?: AgentCliId }): boolean =>
  !!s.spawnCli && s.spawnCli !== cliOf(s);

/** 역할 파일 frontmatter의 permissions (D5) */
export interface Permissions {
  write: boolean;
  commit: boolean;
  push: boolean;
}

/** PRD D §4.5.1 — permissions → 실행 플래그 번역 결과 */
export interface RuntimeFlags {
  permissionMode: "manual" | "acceptEdits";
  disallowedTools: string[];
  /** 묻지 않고 돌릴 명령 `Bash(<명령> *)` (구현 요청 B 5번 · 사용자 결정 2026-12-24) — 직무 옵트인, 기본은 빈 목록 */
  allowedTools: string[];
}

/** 기동 때 Rust가 스스로 더한 Claude 인자 (구현 요청 B) — 스폰 결과가 싣는다. allowedTools는 실제로 실린 최종 목록
 *  (직무의 명령 중 관문을 지난 것 + 슬롯의 저장소 읽기 규칙), addDirs는 저장소 밖 같은 저장소의 작업 트리 */
export interface LaunchExtra {
  addDirs: string[];
  allowedTools: string[];
}

export interface Job {
  id: string;
  name: string; // 리드 · 구현 · 검증 · 리뷰
  permissions: Permissions;
  responsibility: string;
  forbidden: string;
  model?: string; // 직무별 모델 (0.6 §3 · W4) — frontmatter model:, 빈 값 = 엔진 기본
  owns?: string; // 직함별 담당 경로 (0.6 · W4 · W5) — frontmatter owns: glob 공백 구분, 빈 값 = 키 없음
  allowCommands?: string[]; // 묻지 않고 돌릴 명령 (구현 요청 B 5번 · 사용자 결정 2026-12-24) — frontmatter allow_commands:, 빈 값 = 키 없음
  mtimeMs?: number; // 읽은 시점의 파일 mtime (P-7) — 저장 시 외부 변경 충돌 감지
}

/** 단계별 독립 프로필 — 기본/중급/고급이 판단 성향·말투·성격을 각자 한 벌씩 갖는다 */
export interface PersonaProfile {
  hint: string;
  tone?: string;
  personality?: string;
  examples?: string; // 대사 예시 (0.6 §15-5 · W4) — 중급 전용
}

export interface Persona {
  id: string;
  name: string;
  level?: PersonaLevel | string; // 명시적 단계 — 어느 프로필이 활성인지. 없으면 내용 유추 (구 데이터)
  basic?: PersonaProfile; // 단계별 프로필 3벌 — 저장의 원본 (Tauri 실측이 채움)
  mid?: PersonaProfile;
  adv?: PersonaProfile;
  hint: string; // 활성 프로필 편의 사본 — 목록·캐스팅 표시·역할 합성이 그대로 쓴다
  tone?: string;
  personality?: string;
  // 직무 8색 팔레트와 정렬 (jobs.ts JOB_META) — amber는 구 데이터 호환용으로만 남는다
  color: "blue" | "cyan" | "purple" | "pink" | "green" | "red" | "slate" | "orange" | "amber";
  job?: string; // 기본 직무 — 역할 부여가 직무 선택 없이 따라간다. 빈/없음 = 미지정(부여 시 기본값)
  characterPath?: string; // 고급 캐릭터 시트 절대 경로 — personas/<id>.character.md, 존재가 곧 고급
  characterName?: string; // 시트 frontmatter name — 역할 파일 정체성 줄에 쓴다
  characterSource?: string; // 시트 frontmatter source (원전 — 게임·역사·창작)
  characterIdentity?: string; // 시트 `## 정체성` 첫 줄 (0.6 §15-3 · W4) — 팀원 표 정체성 열
  title?: string; // 직함 (0.5) — 직무 안에서 맡는 영역 이름. 있을 때만 frontmatter에 쓴다
  remind?: boolean; // 매 턴 캐릭터 상기 (0.6 §15-3 · W4) — frontmatter remind: on
  model?: string; // 모델 (0.6 §3 · W4) — 직무 모델보다 우선
  portraitMtimeMs?: number; // 초상 personas/<id>.png mtime (0.6 §15-4 · W4) — 없으면 이니셜
  mtimeMs?: number; // 읽은 시점의 파일 mtime (P-7) — 저장 시 외부 변경 충돌 감지
}

export type PersonaLevel = "basic" | "mid" | "adv";

/** 페르소나 단계 — 명시적 상태(level)가 원본. 없는 구 데이터만 내용으로 유추한다.
 *  단계 전환 = 프로필 통째 교체 — 다른 단계의 내용은 파일에 보존된다. */
export const personaLevel = (p: Persona): PersonaLevel => {
  if (p.level === "basic" || p.level === "mid" || p.level === "adv") return p.level;
  return p.characterPath ? "adv" : p.tone?.trim() || p.personality?.trim() ? "mid" : "basic";
};

/** 단계의 프로필 — 프로필이 없는 구 데이터(목 등)는 최상위 편의 필드로 받친다 */
export const personaProfile = (p: Persona, lvl: PersonaLevel): PersonaProfile =>
  (lvl === "basic" ? p.basic : lvl === "mid" ? p.mid : p.adv) ?? {
    hint: p.hint,
    tone: p.tone,
    personality: p.personality,
  };

/** 목록·카드 한 줄 소개 — 고급은 캐릭터 시트가 전부이므로 캐릭터 이름(출처)을 보여준다 */
export const personaTagline = (p: Persona): string => {
  if (personaLevel(p) !== "adv") return p.hint;
  const name = p.characterName?.trim();
  if (!name) return "캐릭터 시트";
  return p.characterSource?.trim() ? `${name} (${p.characterSource})` : name;
};

/** 세션 = 에이전트 1명 = 페인 1개 (도메인 모델 불변 규칙) */
export interface Session {
  id: string;
  workspaceId: string;
  slot: number; // 1..8 — 상한은 설정 maxSlots (기본 4 · 옵션 6·8), 절대 상한 HARD_MAX_SLOTS=8
  personaId: string;
  jobId: string;
  name?: string; // 세션 표시 이름 (P5 · FR-E-36) — 비우면 페르소나 이름을 쓴다
  agentSessionId?: string; // Claude sessionId (= 앱 발급 UUID, FR-D-01)
  agentVersion?: string;
  pid?: number;
  shell: string;
  cwd: string;
  status: AgentStatus;
  waitingFor?: string; // status=waiting 일 때만 (FR-D-14)
  pendingTool?: PendingTool; // 기다리는 도구와 원문 (0.6 §13-4 · C2) — waiting일 때만. pendingTools의 첫 장
  pendingTools?: PendingTool[]; // 승인 카드 전부 (훅 점검 1번) — 훅이 기다리는 호출마다 한 장
  stalled?: boolean; // busy인데 오래 훅·출력이 없다 (0.6 A5 · C2)
  contextPct?: number; // 컨텍스트 사용률 0–100 (0.6 토큰 #5) — 첫 응답 전에는 없다
  rateLimit?: RateLimit; // 요금제 한도 (0.6 F1) — API 키 사용자는 없다
  stateReason?: StateReason; // 상태를 정한 근거 (0.6 §4 · W2) — 기동 직후·전이 전에는 없다
  activity?: string; // 훅 2차 소스 (FR-D-15)
  costUsd?: number; // statusLine 누적 비용 USD (FR-D-19) — 미보고면 undefined
  subagents: number;
  resumable: boolean;
  resumeReason?: string; // "대화 기록과 작업 폴더가 맞습니다" | "대화 기록 없음" 등 (i18n 키)
  degraded: boolean;
  versionGap?: VersionGap; // 엔진 버전이 검증 범위 밖 (FR-D-62) — 있으면 degraded의 이유다
  exitCode?: number;
  missionId?: string;
  /** 슬롯 단위 권한 오버라이드 (FR-E-34, M31) — 직무 기본값을 이 세션에서만 덮어쓴다.
   *  없으면 직무 기본값. team.json에 영속되고 역할 파일 frontmatter에 반영된다 */
  permOverride?: Permissions;
  restartNeeded: boolean; // 권한 변경 감지 (E11′)
  /** 스폰·재개·재시작 때 실제로 넘긴 실행 플래그 (B39) — 권한 파일이 나중에 바뀌어도
   *  돌고 있는 프로세스의 플래그는 이 값이다. 이 앱이 띄우지 않았으면 undefined */
  spawnFlags?: string;
  /** spawnFlags를 낸 엔진 (B82) — 슬롯 엔진(cli)을 바꿔도 돌고 있는 프로세스는 이 엔진이다 */
  spawnCli?: AgentCliId;
  restored?: boolean; // team.json에서 복원됨 — 에이전트 자동 실행 없음, 재개 칩만 (S3)
  revived?: boolean; // 웹뷰 재시작 복구 (FR-C-06) — PTY가 살아 있어 재부착만 한다 (restored와 배타)
  worktree?: boolean; // 세션 격리 (FR-E-62 · E1′ 옵트인) — cwd가 .eqmux/worktrees/<세션>이다
  /** 격리 슬롯인데 이 머신에 워크트리 디렉터리가 없다 (다른 머신에서 clone 등) — cwd는 repo
   *  루트 폴백이다. 표시 전용: worktree 플래그(team.json 원본)를 이걸로 지우지 않는다 (B40) */
  worktreeMissing?: boolean;
  unseen?: boolean; // 미확인 (FR-G-44·45) — waiting·dead 진입 2종에만 마킹, 열람 시 해제
  sinceMs: number; // 현재 status 진입 이후 경과 (표시값 — sinceTs에서 파생)
  /** 현재 status로 들어간 시각 epoch ms (B19) — 있으면 경과를 여기서 계산한다.
   *  프런트 누산 타이머는 창이 백그라운드면 스로틀돼 덜 세고, 채택 세션은 앱이 붙기 전부터
   *  그 상태였다. 목 시드는 sinceMs를 직접 정하므로 이 값을 두지 않는다 */
  sinceTs?: number;
  scrollbackLines: number;
  memoryMb?: number; // C11 · FR-C-09
  memoryPeakMb?: number;
  /** 감지된 에이전트 CLI (셸 우선 모델) — Job 프로세스 트리 실측 표시 이름 (Claude/Codex 등).
   *  관측 전용: 사용자가 터미널에 직접 띄운 것을 이름만 식별한다. 미검출이면 undefined */
  agent?: string;
  /** Claude Code가 이 페인의 대화창에 붙인 이름 (`redocu-92`) — 피어 메시지(`@redocu-92`)의 주소.
   *  레지스트리 실측 · 표시 전용. 페인 번호 칸이 끝 조각(`92`)을 보인다 (paneNo) */
  peerName?: string;
  /** 관리 기동 엔진 (M37) — 세션 추가 때 고른 CLI. 없으면 claude. `agent`(실측 표시)와 다르다:
   *  이것은 "무엇으로 띄울 것인가"라는 편성이고 team.json에 영속된다 */
  cli?: AgentCliId;
  lastOutput: string;
  /** 마지막 한 줄 요약 (M35) — Stop 훅이 트랜스크립트에서 뽑아 SQLite에 남긴다.
   *  앱을 껐다 켜도 남는 유일한 "무엇을 하고 있었는가" — 라이브 필드(activity)와 다르다 */
  lastRecap?: string;
  /** 직함 덮어쓰기 (0.5) — 이 워크스페이스에서만. 비우면 페르소나 직함 (effectiveTitle) */
  title?: string;
  /** 턴 완료 신호 (0.5 C1) — turn: Stop으로 30초+ 턴이 끝남, report: report --done 받음.
   *  본 것(markSeen·3초 보임·다시 busy)이 지운다 */
  unseenDone?: "turn" | "report";
  doneText?: string; // report --done 본문 한 줄 — 칩 툴팁
  /** 턴은 끝났는데 맡은 handoff에 보고가 아직 없다 — 할 일 신호라 보기만 해서는 안 지워진다 */
  reportPending?: boolean;
  /** reportPending인데 진척 report(--done 없이)는 보냈다 (U31) — '보고 전'이 아니라 '보고함 · 완료 표시 없음' */
  reportProgress?: boolean;
}

/** 기다리는 도구 (0.6 §13-4 · C2) — tool은 도구명, input은 원문 한 줄(Bash 명령 · 편집 경로).
 *  question(AskUserQuestion) · plan(ExitPlanMode)은 답을 고르는 일이라 승인함에서 [페인으로 가기]만 둔다 */
/** 상태 판정 근거 (0.6 §4 · W2) — event는 훅 이름(UserPromptSubmit·Stop…) 또는 registry · pty-exit · process-gone.
 *  stalled면 event/ts는 마지막으로 받은 훅이고 note가 "stalled"다 */
export interface StateReason {
  event: string;
  ts: number; // epoch ms
  note?: string; // adopted · exit N · stalled
}

/** 요금제 한도 (0.6 F1 · W2 statusLine) — 플랜 한도 중 사용률이 가장 높은 창 하나 */
export interface RateLimit {
  window: string; // "five_hour" | "seven_day" | …
  usedPct: number; // 0–100
  resetsAt?: number; // epoch 초
}

/** 한도를 다 썼다 — 넣어도 거절당하므로 메시지를 쌓아 둔다 (F1 전달 보류). 재설정 뒤 상태 이벤트(idle)에 흘러간다 */
export const limitHit = (s: { rateLimit?: RateLimit } | undefined): boolean => (s?.rateLimit?.usedPct ?? 0) >= 100;

/** 엔진 버전이 검증 범위 밖 (FR-D-62) — kind "low": bound보다 낮다 · "major": 실측한 메이저(bound)보다 새 메이저 */
export interface VersionGap {
  found: string;
  kind: "low" | "major";
  bound: string;
}

export interface PendingTool {
  tool: string;
  input: string;
  kind: "tool" | "question" | "plan";
  /** 훅이 앱의 답을 기다리는 칸의 번호 (훅 점검 1번) — 있어야 [허용] · [거부]가 그 칸에 간다. 없으면 페인에서 답한다 */
  id?: number;
  /** 그 훅이 기다리기 시작한 시각 epoch ms (훅 점검 12번) — 카드마다 570초를 따로 잰다 */
  sinceMs?: number;
  /** 저장소 경계가 물은 호출이면 그 사유 (경계 작업 6번) — 있으면 [이 폴더 같이 쓰기]를 걸고 [이 실행 동안 허용]은 걸지 않는다 */
  boundary?: BoundaryAsk;
  /** [이 실행 동안 허용]으로 열 규칙 글 (구현 요청 B 6번 · 사용자 결정 2026-12-24 "이 실행 동안만") — Claude Code의 제안 중
   *  allow인 addRules만, 셸 · 실행기 · 와일드카드만 · 홈 · 루트를 덮는 규칙은 Rust가 걷었다(launch::run_rules). 비면 버튼이 없다 */
  runRules?: string[];
}

/** 저장소 경계가 물은 호출 — 가드의 사유와, 같이 써도 되는 폴더에 넣을 후보 폴더 */
export interface BoundaryAsk {
  reason: string;
  folders: string[];
}

/** agent-state 이벤트·스냅숏의 반영 페이로드 (PRD D §7.1) — 인터페이스·구현·수신부가 공유한다 */
export interface AgentStateApply {
  session: string;
  agentSession: string;
  status?: AgentStatus;
  waitingFor?: string;
  pendingTool?: PendingTool; // 0.6 §13-4 · C2
  pendingTools?: PendingTool[]; // 훅 점검 1번 — 카드 전부
  stalled?: boolean; // 0.6 A5 · C2
  contextPct?: number; // 0.6 토큰 #5
  rateLimit?: RateLimit; // 0.6 F1
  stateReason?: StateReason; // 0.6 §4
  activity?: string; // 훅 2차 소스 (FR-D-15)
  subagents?: number; // FR-D-18
  costUsd?: number; // statusLine 누적 비용 (FR-D-19)
  resumable: boolean;
  version?: string;
  exitCode?: number;
  degraded?: boolean; // 관측 저하 (FR-D-62·63) — 낮은 신뢰 표시 (FR-G-27)
  versionGap?: VersionGap; // 엔진 버전이 검증 범위 밖 (FR-D-62)
  sinceMs?: number; // 이 상태로 들어간 시각 epoch ms (B19) — 없으면 수신 시각을 쓴다
  completed?: boolean; // 턴 완료 (0.5 C1) — 30초 넘은 busy가 Stop으로 idle이 됐다
}

/** team.json 복원 슬롯 + 재개·워크트리 결합 정보 (team_load 반환의 소비 형태) */
export interface TeamSlotHydrate {
  slot: number;
  persona: string;
  job: string;
  name?: string | null; // 세션 표시 이름 (P5) — 페르소나 이름과 분리 가능
  worktree?: boolean;
  permissions?: Permissions | null; // 슬롯 권한 오버라이드 (FR-E-34) — 없으면 직무 기본값
  cli?: string | null; // 관리 기동 엔진 (M37) — team.json 원본, 없으면 claude
  title?: string | null; // 직함 덮어쓰기 (0.5) — 없으면 페르소나 직함
  agentSessionId: string | null;
  resumable: boolean;
  worktreePath?: string | null;
}

/** 유효 권한 (FR-E-34) — 슬롯 오버라이드가 있으면 그것, 없으면 직무 기본값 */
export function effectivePermissions(s: Session, job: Job | undefined): Permissions | undefined {
  return s.permOverride ?? job?.permissions;
}

/** 지금 이 페인에 관리 에이전트가 붙어 있는가.
 *
 *  판정은 status만 본다. `agentSessionId`로 재면 안 된다 — 그것은 "언젠가 붙은 적이 있다"는
 *  과거 기록이라 지워지지 않고(agent_session 매핑은 재시작 때 DB에서 되살아난다), 셸로 돌아온
 *  페인·복원된 슬롯까지 "붙어 있음"으로 오판한다. shell = 맨 셸, dead = 프로세스 없음. */
export const agentAttached = (s: Session): boolean => s.status !== "shell" && s.status !== "dead";

/** 지금 이 세션의 PTY에 텍스트를 입력해도 되는가 (P-2 · G7) — idle일 때만 참.
 *
 *  이 판정을 대화 전달(M3)·임무 브리프(FR-E-55)·역할 갱신 안내(FR-E-44)가 함께 쓴다.
 *  경로마다 따로 재면 한 곳이 빠지고, 빠진 곳은 그대로 사고가 된다:
 *   - shell  → 사람이 치던 미제출 명령 뒤에 붙어 그 명령이 실행된다
 *   - waiting → 승인 다이얼로그가 떠 있다. 본문이 오답이 되고 \r이 기본 항목을 실행한다 (G7)
 *   - busy·starting → 턴 중간에 끼어든다. 대기시켰다가 idle 전이에 흘려보내는 것이 맞다
 *  즉시 넣을 수 없을 때 무엇을 할지(인박스 적재·화면 에코·생략)는 호출부가 각자 정한다.
 *
 *  idle은 "프롬프트가 비어 있다"는 가정이었는데, 에이전트가 idle인 순간이 곧 사람이 그 페인에
 *  무언가 치고 있는 순간이다 (B20). 그때 주입하면 본문이 사람이 치던 줄 뒤에 이어 붙고 \r이
 *  둘을 합쳐 제출한다 — 쓰던 프롬프트는 사라지고 의도하지 않은 문장이 그 세션의 턴을 시작시킨다.
 *  기본 터미널에는 같은 위험 때문에 화면 에코만 하는 가드가 이미 있다 (P-2). */
export const canInject = (s: Session | undefined): boolean =>
  s?.status === "idle" && !humanTyping(s.id) && !limitHit(s);

/** 세션 표시 이름 (P5 · FR-E-36) — 분리된 이름이 있으면 그것, 없으면 페르소나 이름 */
export const sessionDisplayName = (s: Session, personaName: string): string =>
  s.name?.trim() || personaName;

/** 세션 이름 (C6) — 모든 표시가 이것을 쓴다. 기본 터미널은 만들 때 자동 이름이 s.name에 들어간다 */
export const sessionName = (s: Session, persona: Persona | undefined): string =>
  sessionDisplayName(s, persona?.name ?? (s.personaId || t("기본 터미널")));

/** 유효 직함 (C6) — 슬롯 덮어쓰기, 없으면 페르소나 직함, 둘 다 없으면 undefined */
export const effectiveTitle = (s: Session | undefined, persona: Persona | undefined): string | undefined =>
  s?.title?.trim() || persona?.title?.trim() || undefined;

export const TITLE_MAX = 24;
export const SESSION_NAME_MAX = 24;

/** 직함 입력 정리 — 줄바꿈만 막고 나머지(#·|)는 그대로 둔다. 표 이스케이프는 합성 쪽 일이다 */
export const cleanTitle = (v: string): string => v.replace(/[\r\n]+/g, " ").slice(0, TITLE_MAX);

/** 세션 번호 — 슬롯을 두 자리로 (헤더·레일 공통) */
export const slotNo = (slot: number): string => String(slot).padStart(2, "0");

/** 번호 칸 옆 작은 슬롯 번호 (B83) — 번호 칸이 피어 끝 조각(`92`)이면 슬롯 번호(`03`)를 함께 보여
 *  슬롯 번호가 화면에서 사라지지 않게 한다. 번호 칸이 이미 슬롯 번호면 undefined */
export const slotBesideNo = (slot: number, no: string): string | undefined =>
  no !== slotNo(slot) ? slotNo(slot) : undefined;

/** 페인 번호 칸 — Claude Code가 붙인 세션 이름이 있으면 그 끝 조각(`redocu-92` → `92`), 없으면 슬롯 번호.
 *  Claude Code 피어 메시지가 `@redocu-92`로 부르므로 사람이 그 주소를 페인과 맞춰 볼 수 있게 한다.
 *  끝 조각이 다른 슬롯 번호로 읽히면(`-05`인데 슬롯 3) 슬롯 번호를 쓴다 — 두 페인에 같은 번호가 뜬다 (B83).
 *  8 = HARD_MAX_SLOTS (settings.ts — 여기서 가져오면 순환).
 *  앱이 --name으로 붙인 이름("01 EQMUX", conversation.ts label)은 이미 번호를 앞에 달고 있다 — 슬롯 번호 그대로.
 *  `-`가 든 페인 이름(`01 my-app`)의 끝 조각이 번호 칸에 뜨지 않게 */
export function paneNo(s: { slot: number; peerName?: string }): string {
  if (s.peerName && /^\d{2} /.test(s.peerName)) return slotNo(s.slot);
  const tail = s.peerName?.split("-").pop();
  if (!tail || tail === s.peerName) return slotNo(s.slot);
  const n = /^\d+$/.test(tail) ? Number(tail) : 0;
  return n >= 1 && n <= 8 && n !== s.slot ? slotNo(s.slot) : tail;
}

/** 번호 칸 옆에 보일 이름 — 이름 끝 두 자리가 번호 칸 글자와 같으면(자동 이름 `EQMUX03`, 직접 쓴 `app-03`)
 *  번호 칸이 이미 그 숫자를 보이므로 뗀다: `03 EQMUX03` → `03 EQMUX`. 표시만 바꾼다 — 저장된 이름과
 *  `@EQMUX03` 호출은 그대로이고, 툴팁에는 전체 이름을 둔다. 끝 숫자가 번호 칸과 다르면(이름이 겹쳐
 *  다른 번호를 받은 경우, 번호 칸이 피어 끝 조각인 경우) 그대로 둔다 — 슬롯 번호가 화면에서 사라지지 않게 (B83).
 *  no: 번호 칸에 실제로 보이는 글자(paneNo) — 숫자면 슬롯 번호 */
export function nameBesideNo(no: number | string, name: string): string {
  const m = name.match(/^(.*?\D)[-_]?(\d{2})$/u);
  return m && m[2] === (typeof no === "number" ? slotNo(no) : no) ? m[1].replace(/[-_]$/, "") : name;
}

/** 자동 이름의 프로젝트명 — 워크스페이스 표시 이름에서 글자·숫자·-·_만, 16자까지. 대소문자는 그대로 */
export const projectStem = (wsName: string): string =>
  wsName.replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 16) || "session";

/** 자동 이름 `프로젝트명XX` — XX는 만들 때의 슬롯. 이미 쓰이면 비어 있는 가장 작은 번호.
 *  taken은 소문자로 넣는다 (@이름 호출은 대소문자를 가리지 않는다) */
export function pickAutoName(stem: string, slot: number, taken: ReadonlySet<string>): string {
  const first = `${stem}${slotNo(slot)}`;
  if (!taken.has(first.toLowerCase())) return first;
  for (let n = 1; n < 100; n++) {
    const c = `${stem}${slotNo(n)}`;
    if (!taken.has(c.toLowerCase())) return c;
  }
  return `${stem}${Date.now().toString(36).slice(-3)}`;
}

/** 캐스팅 슬롯 계획 (0.5) — 캐스팅에 남는 세션은 지금 슬롯 그대로, 새 세션은 빈 슬롯을 앞에서부터.
 *  current는 그 워크스페이스의 지금 세션 전부. 역할 세션 중 wanted에 없는 것은 비워질 자리로 본다
 *  (기본 터미널은 편성 대상이 아니라 자리를 지킨다). 빈 슬롯이 모자라면 undefined.
 *  applyCasting과 캐스팅 화면의 SLOT 라벨이 같이 쓴다 — 화면이 보인 번호가 곧 적용될 번호다 */
export function planCastingSlots(
  current: readonly { id: string; slot: number; personaId: string }[],
  wantedIds: readonly string[],
  maxSlots: number,
): (number | undefined)[] {
  const want = new Set(wantedIds);
  const keep = current.filter((x) => !x.personaId || want.has(x.id));
  const used = new Set(keep.map((x) => x.slot));
  return wantedIds.map((id) => {
    const ex = keep.find((x) => x.id === id);
    if (ex) return ex.slot;
    for (let n = 1; n <= maxSlots; n++) {
      if (!used.has(n)) {
        used.add(n);
        return n;
      }
    }
    return undefined;
  });
}

/** 캐스팅 적용이 일으킬 변화 (B69·B70) — applyCasting과 같은 규칙으로 미리 센다.
 *  stopped = 목록 밖 역할 세션(PTY 종료) · jobChanged = 남는 세션의 직무 변경(재시작 필요)
 *  · added = 빈 슬롯에 새로 · dropped = 자리가 없어 빠지는 페르소나. plan은 planCasting 결과 */
export function castingChanges(
  current: readonly { id: string; personaId: string; jobId: string }[],
  wanted: readonly { personaId: string; jobId: string }[],
  plan: readonly (number | undefined)[],
  wsId: string,
) {
  const ids = wanted.map((w) => `${w.personaId}@${wsId}`);
  const byId = new Map(current.map((s) => [s.id, s]));
  const fresh = wanted.filter((_, i) => !byId.has(ids[i]));
  return {
    stopped: current.filter((s) => s.personaId && !ids.includes(s.id)).map((s) => s.id),
    jobChanged: wanted.flatMap((w, i) => {
      const s = byId.get(ids[i]);
      return s && s.jobId !== w.jobId ? [{ id: ids[i], from: s.jobId, to: w.jobId }] : [];
    }),
    added: fresh.filter((w) => plan[wanted.indexOf(w)] !== undefined).map((w) => w.personaId),
    dropped: fresh.filter((w) => plan[wanted.indexOf(w)] === undefined).map((w) => w.personaId),
  };
}

/** 세션 이름 검증 — 거부 이유(한국어 원문 = i18n 키) 또는 undefined. 빈 값은 '기본으로 돌아가기'라 통과 */
export function sessionNameError(name: string, taken: ReadonlySet<string>): string | undefined {
  const v = name.trim();
  if (!v) return undefined;
  if (v.length > SESSION_NAME_MAX) return "24자까지 쓸 수 있습니다";
  if (/[\s@]/.test(v)) return "공백과 @는 쓸 수 없습니다";
  if (taken.has(v.toLowerCase())) return "이 워크스페이스에서 이미 쓰는 이름입니다";
  return undefined;
}

export type MissionStatus = "todo" | "in-progress" | "in-review" | "done";

export interface Mission {
  id: string;
  workspaceId: string;
  name: string;
  file: string; // .eqmux/missions/*.md 가 원본
  status: MissionStatus;
  goal: string;
  outputs: string[];
  outputsDone?: boolean[]; // 산출물 체크 (0.5 · C4) — outputs와 같은 순서, 파일의 `- [x]`가 원본
  branch?: string; // 선택 연결 (E12)
  assigned: string[]; // session ids
  isDefault?: boolean; // 워크스페이스 기본 임무 (FR-E-56, M33) — frontmatter default: true
  baseCommit?: string; // 임무 시작점 (0.6 §13-2 · W4) — frontmatter base_commit
  commitsSince?: number; // base_commit 뒤 커밋 수 (W4)
  dependsOn?: string[]; // 선행 임무 id (0.6 §4 · W4) — frontmatter depends_on
}

export interface Workspace {
  id: string;
  name: string;
  path: string;
  remote?: string;
  branch?: string;
  branchNote: string; // "main · 2분 전" | "경로를 찾을 수 없음"
  open: boolean;
  pathMissing: boolean; // 흐름 07 · 재지정 대상
  notRepo?: boolean; // 폴더는 있고 .git만 없다 — git init을 권한다 (0.6 QA P80)
  teamFile: string; // .eqmux/team.json (원본) — result_prd Δ1
  lastUsed?: string;
}

export interface StoreUsage {
  dbFile: string;
  dbSizeMb: number;
  dbPercent: number;
  walLatencyMs: number;
  globalUsage: string; // "1.28G"
}

export interface EventRecord {
  id: string;
  time: string;
  sessionId?: string;
  workspaceId?: string;
  kind: "state" | "store" | "agent" | "git" | "mission" | "app";
  message: string;
}

/** 맡은 일의 보고 상태 (U31) — 원장(시간순)을 끝에서부터 본다. 자기 report --done을 먼저 만나면 닫힘
 *  (undefined), 받은 handoff·ask(사람 "나"의 ask는 질문이라 제외 — Rust messages::open_requesters와 같은
 *  판정)를 먼저 만나면 열림: 그 사이에 진척 report가 있었으면 "progress", 없으면 "none" */
export function handoffReport(msgs: readonly ConversationMessage[], sessionId: string): "none" | "progress" | undefined {
  let progress = false;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.from === sessionId && m.type === "report") {
      if (m.done) return undefined;
      progress = true;
    }
    if (m.to === sessionId && (m.type === "handoff" || (m.type === "ask" && m.from !== "나"))) return progress ? "progress" : "none";
  }
  return undefined;
}

export interface ConversationMessage {
  id: string;
  time: string;
  from: string; // "나" | 발신 표시명
  to: string; // "@all" | 세션 id (표시할 때 페르소나 이름으로 푼다)
  type: "ask" | "handoff" | "report" | "review" | "escalate"; // M2 — 강제 5종
  body: string;
  unread: boolean;
  workspaceId?: string; // 실물 스트림의 스코프 — 목 시드는 미지정
  ts?: number; // epoch ms — 실물 정렬 키
  done?: boolean; // report --done (작업 완료 신호) — 대화 탭 ✓ 배지
  file?: { path: string; size: number }; // send --file 첨부 — 저장소 상대 경로
  rowId?: number; // 원장 행 id — 이전 페이지(beforeId) 커서
  re?: number; // 무엇에 대한 회신인지 — 원장 행 id (W3 §4 `eqmux send --re`)
  severity?: "high"; // escalate --severity high (W3 §4) — 긴급 칩 · 주의 맨 위. normal이면 없다
}

/** 워크스페이스당 메모리에 두는 메시지 수 (CPU·RAM M3) — 원장 첫 페이지(200)보다 넉넉히.
 *  걷어낸 옛 메시지는 원장에 있고 대화 탭 `▲ 이전`이 다시 불러온다 */
export const MESSAGES_PER_WS = 300;

/** wsId 스트림이 cap을 넘으면 가장 오래된 것부터 제자리에서 걷어낸다 (배열은 시간순). 걷어낸 수를 돌려준다 */
export function trimStream(msgs: ConversationMessage[], wsId: string | undefined, cap: number): number {
  let over = msgs.filter((m) => m.workspaceId === wsId).length - cap;
  const removed = Math.max(0, over);
  for (let i = 0; over > 0 && i < msgs.length; ) {
    if (msgs[i].workspaceId === wsId) {
      msgs.splice(i, 1);
      over--;
    } else i++;
  }
  return removed;
}

// ── 묻지 않고 돌릴 명령 (구현 요청 B 5번 · 사용자 결정 2026-12-24) ──
// 직무에 적은 명령을 그 직무 세션에만 `--allowedTools "Bash(<명령> *)"`로 싣는다. 2.1.357 -p 실측: `Bash(npm test *)`는
// `npm test` · `npm test -- --flag`를 묻지 않고 `npm run test`는 묻는다. 여러 명령을 이은 줄은 덮지 않은 부분만 묻는다.
// 같은 규칙이 --disallowedTools에도 있으면 거부가 이긴다 — commit · push 금지는 그대로 선다. auto 모드는 쓰지 않는다.
// 규칙은 앞부분 일치라 뒤에 아무 인자나 붙는다 — 그래서 셸 · 실행기 · 지우기 명령과 도구 전체는 받지 않는다.
// 목록은 Rust launch.rs(마지막 관문)와 같다 — 한쪽을 고치면 다른 쪽도 고친다

/** 첫 낱말이 이것이면 그 뒤에 아무 명령이나 올 수 있다 — 셸 · 해석기 · 남의 명령을 돌리는 실행기 */
const LAUNCHERS = new Set([
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "ash", "busybox", "pwsh", "powershell", "cmd", "wsl",
  "python", "python2", "python3", "py", "pypy", "pypy3", "ipython", "node", "nodejs", "deno", "bunx", "npx", "pnpx",
  "tsx", "ts-node", "ruby", "irb", "perl", "php", "lua", "luajit", "osascript", "uvx", "env", "xargs", "sudo",
  "su", "doas", "eval", "exec", "source", ".", "command", "builtin", "nohup", "nice", "time", "timeout", "watch",
  "stdbuf", "unbuffer", "script", "expect", "parallel", "find", "awk", "gawk", "mawk", "nawk", "ssh", "open",
  "start",
]);
/** 두 낱말로 실행기가 되는 것 — `npm exec`는 npx와 같다 */
const LAUNCHER_PAIRS = new Set([
  "npm exec", "npm x", "pnpm exec", "pnpm dlx", "yarn exec", "yarn dlx", "bun x", "uv run", "uv tool",
  "poetry run", "pipenv run", "bundle exec", "go run", "deno run", "git -c", "git --config-env",
]);
/** 이것만 적으면 도구 전체가 열린다 — 하위 명령까지 적게 한다 */
const MULTI_TOOLS = new Set([
  "npm", "pnpm", "yarn", "bun", "cargo", "go", "make", "git", "uv", "pip", "pip3", "gradle", "gradlew", "mvn",
  "dotnet", "docker", "kubectl", "swift", "xcodebuild", "bundle", "poetry", "pipenv", "composer", "gem", "brew",
  "rake", "just",
]);
/** 스크립트 이름이 없으면 모든 스크립트가 열린다 */
const SCRIPT_RUNNERS = new Set(["npm run", "pnpm run", "yarn run", "bun run"]);
/** 지우기 · 옮기기 · 내려받기 — 뒤에 붙는 인자로 아무 경로나 건드릴 수 있다 */
const RISKY = new Set(["rm", "rmdir", "mv", "dd", "chmod", "chown", "shred", "truncate", "curl", "wget", "scp", "rsync", "kill", "killall", "pkill"]);
// eqmux _hook · _guard · _statusline은 Claude Code 훅이 부르는 앱 내부 명령이다 — 에이전트가 부르면 상태 · 승인함을 꾸민다 (교차 검토 B-1)
const RISKY_PAIRS = new Set(["git clean", "git reset", "eqmux _hook", "eqmux _guard", "eqmux _statusline"]);

export type AllowIssue = "empty" | "wildcard" | "chars" | "launcher" | "risky" | "broad";

/** 화면 문구 (t의 키) — 렌더 시점에 t()로 부른다 */
export const ALLOW_ISSUE_TEXT: Record<AllowIssue, string> = {
  empty: "빈 명령입니다",
  wildcard: "와일드카드(*)는 넣지 않습니다 — 명령 앞부분만 적으면 뒤에 붙는 인자까지 덮입니다",
  chars: "셸 기호 · 따옴표는 넣을 수 없습니다 — 영문 · 숫자와 . _ - + / : @ = 만 씁니다",
  launcher: "셸 · 실행기로 시작하는 명령은 넣을 수 없습니다 — 그 뒤에 아무 명령이나 올 수 있습니다",
  risky: "지우기 · 옮기기 · 내려받기 명령은 넣을 수 없습니다 — 뒤에 붙는 인자로 아무 경로나 건드립니다",
  broad: "하위 명령까지 적습니다 (예: npm test) — 도구 전체를 열면 아무 명령이나 돌 수 있습니다",
};

/** 앞뒤 공백을 걷고 겹친 공백을 하나로 */
export const normalizeAllowCommand = (raw: string): string => raw.trim().split(/\s+/).filter(Boolean).join(" ");

/** 편집 칸의 글 → 명령 목록 — 쉼표 · 줄바꿈으로 가르고, 빈 것 · 중복은 뺀다 */
export function parseAllowCommands(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[,\n\r]/)) {
    const c = normalizeAllowCommand(raw);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

/** 명령 하나의 문제 — 없으면 undefined. Rust launch::command_issue와 같은 판정이다 */
export function allowCommandIssue(cmd: string): AllowIssue | undefined {
  const words = cmd.split(" ");
  if (!cmd || words.some((w) => !w)) return "empty";
  if (cmd.includes("*")) return "wildcard";
  if (!/^[A-Za-z0-9 ._\-+/:@=]+$/.test(cmd)) return "chars";
  const first = words[0];
  const base = (first.split("/").pop() ?? first).toLowerCase().replace(/\.exe$/, "");
  const pair = words.length > 1 ? `${base} ${words[1]}` : undefined;
  if (first.includes("=") || LAUNCHERS.has(base) || (pair && LAUNCHER_PAIRS.has(pair))) return "launcher";
  if (RISKY.has(base) || (pair && RISKY_PAIRS.has(pair))) return "risky";
  if ((words.length === 1 && MULTI_TOOLS.has(base)) || (words.length === 2 && pair && SCRIPT_RUNNERS.has(pair))) return "broad";
  return undefined;
}

/** 직무의 명령 → `--allowedTools` 규칙. 검사를 지나지 못한 명령은 싣지 않는다 */
export function allowRules(cmds: string[] | undefined): string[] {
  const ok: string[] = [];
  for (const raw of cmds ?? []) {
    const c = normalizeAllowCommand(raw);
    if (c && !allowCommandIssue(c) && !ok.includes(c)) ok.push(c);
  }
  return ok.map((c) => `Bash(${c} *)`);
}

/** PRD D §4.5.1 번역표 — allowCommands는 직무의 묻지 않고 돌릴 명령 (구현 요청 B 5번) */
export function translatePermissions(p: Permissions, allowCommands?: string[]): RuntimeFlags {
  const allowedTools = allowRules(allowCommands);
  if (!p.write) {
    return { permissionMode: "manual", disallowedTools: ["Edit", "Write", "NotebookEdit"], allowedTools };
  }
  if (!p.commit) {
    return {
      permissionMode: "acceptEdits",
      disallowedTools: ["Bash(git commit *)", "Bash(git push *)"],
      allowedTools,
    };
  }
  if (!p.push) {
    return { permissionMode: "acceptEdits", disallowedTools: ["Bash(git push *)"], allowedTools };
  }
  return { permissionMode: "acceptEdits", disallowedTools: [], allowedTools };
}

/** extra(스폰 결과)가 있으면 실제로 실린 --allowedTools · --add-dir을 보인다 (구현 요청 B) */
export function flagsToString(f: RuntimeFlags, sessionId?: string, extra?: LaunchExtra): string {
  const parts = [`--permission-mode ${f.permissionMode}`];
  if (f.disallowedTools.length) parts.push(`--disallowedTools ${f.disallowedTools.join(" ")}`);
  const allowed = extra?.allowedTools ?? f.allowedTools;
  if (allowed.length) parts.push(`--allowedTools ${allowed.join(" ")}`);
  for (const d of extra?.addDirs ?? []) parts.push(`--add-dir ${d}`);
  if (sessionId) parts.push(`--session-id ${sessionId}`);
  return parts.join(" ");
}

/** Codex 판 (M37) — Rust agent.rs의 codex_permission_args·codex_git_rules와 같은 번역.
 *  write:false(manual) → 읽기 전용 샌드박스, 그 외 → 워크스페이스 쓰기. 승인은 항상 on-request.
 *  git 금지는 Codex에 도구 금지 플래그가 없어 지시로만 실리므로 그렇게 밝힌다 — 플래그처럼
 *  보이게 두면 "막혀 있다"고 믿게 된다. 세션 id는 Codex가 정하므로 재개 앵커로만 보인다. */
export function codexFlagsToString(f: RuntimeFlags, sessionId?: string): string {
  const parts = [
    `--sandbox ${f.permissionMode === "manual" ? "read-only" : "workspace-write"}`,
    "--ask-for-approval on-request",
  ];
  const git = f.disallowedTools.filter((d) => d.startsWith("Bash(git "));
  if (git.length) parts.push(`(지시로만: ${git.join(" ")})`);
  // 묻지 않고 돌릴 명령은 Codex에 싣지 않는다 (구현 요청 B 5번 — Codex 미검증). 실린 것처럼 보이지 않게 밝힌다
  if (f.allowedTools.length) parts.push(`(Codex 미적용: ${f.allowedTools.join(" ")})`);
  if (sessionId) parts.push(`resume ${sessionId}`);
  return parts.join(" ");
}

/** 엔진별 실행 플래그 문자열 — 세션 상세의 "실제/예상 실행 플래그"와 스폰 기록(B39)이 같이 쓴다.
 *  extra는 스폰 결과(Claude만 — Codex에는 앱이 더하는 인자가 없다) */
export function agentFlagsToString(cli: AgentCliId | undefined, f: RuntimeFlags, sessionId?: string, extra?: LaunchExtra): string {
  return cli === "codex" ? codexFlagsToString(f, sessionId) : flagsToString(f, sessionId, extra);
}

/** 상태 표시 문구 (U29) — 한국어 화면은 한국어, 영어 화면은 원래 표기(busy·waiting… — 모노 대문자).
 *  사전(t)을 쓰지 않는 이유: '작업 중'·'셸' 같은 원문은 사전에 이미 다른 영어(Working·Shell)로 있다 */
const STATUS_KO: Record<AgentStatus, string> = {
  starting: "기동 중",
  busy: "작업 중",
  waiting: "응답 대기",
  shell: "셸",
  idle: "유휴",
  dead: "종료됨",
};
export const statusText = (st: AgentStatus): string => (settings().language === "en" ? st : STATUS_KO[st]);

/** FR-G-07 — 주의 필요 순 정렬 가중치 */
export const ATTENTION_ORDER: Record<AgentStatus, number> = {
  waiting: 0,
  dead: 1,
  busy: 2,
  shell: 3,
  idle: 4,
  starting: 5,
};

export function fmtSince(ms: number): string {
  const m = Math.floor(ms / 60000);
  if (m < 1) return t("방금");
  if (m < 60) return tf("{m}분째", { m });
  return tf("{h}시간째", { h: Math.floor(m / 60) });
}
