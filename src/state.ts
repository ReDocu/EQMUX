// 앱 셸 상태 — 내비게이션은 result_prd.md §2 순서도의 계약을 따른다:
// 상태를 바꾸는 것은 언제나 사용자 버튼이며, 자동 실행 경로는 없다.
import { invoke } from "@tauri-apps/api/core";
import { createSignal } from "solid-js";
import { backend, MAX_OPEN_WORKSPACES } from "./backend/mock";
import { tf } from "./i18n";
import { isTauri } from "./backend/pty";
import { IS_MAC } from "./platform";
import { settings } from "./backend/settings";
import { stepIndex } from "./components/keynav";
import type { Workspace } from "./types";

export type View =
  | { kind: "control" } // 관제 고정 탭 (FR-G-01·02) — 다중 워크스페이스 대시보드
  | { kind: "workspace"; id: string } // 워크스페이스 탭 = 컨트롤 센터 (bi8Au)
  | { kind: "launch"; wsId: string } // 레인 01 — 실행 방식 선택 (ChIvy)
  | { kind: "terminalSetup"; wsId: string } // 레인 01 — 기본 터미널 구성 (S9u2S)
  // 레인 01 — 팀 캐스팅 · 팀 편성. wizard: 첫 세션 마법사로 왔다 — 단계 표시와 [← 실행 방식]을 보인다 (P49).
  // 관제·대시보드 메뉴로 온 재캐스팅에는 마법사 단계가 없다
  | { kind: "casting"; wsId: string; wizard?: boolean }
  | { kind: "composition"; wsId: string; wizard?: boolean }
  | { kind: "missions"; wsId: string } // 임무 배정 (화면 #8)
  // Git Diff (AXXhV) — wsId 없으면 활성 워크스페이스, ✕/Esc는 back으로 복귀 (U11).
  // commit이 있으면 부모 커밋 ↔ 이 커밋 비교(UI 리파인 §git), 없으면 HEAD ↔ 워크트리
  | { kind: "gitdiff"; wsId?: string; back?: View; commit?: { hash: string; message: string; file?: string } } // file — 이 파일로 연다 (U192)
  // git 화면 (§17 W5) — 그래프 · 브랜치 사이드바 · 상세 · 작업 트리. file이 있으면 그 파일의 히스토리 · blame으로 연다
  | { kind: "git"; wsId?: string; back?: View; file?: string }
  | { kind: "history"; wsId?: string; back?: View } // 과거 세션 검색 (§4 W3) — ✕/Esc는 back으로
  | { kind: "review"; wsId: string; missionId: string; back?: View }; // 임무 검토 (§13-3 W4)
// 워크스페이스 연결·역할 라이브러리·설정은 View가 아니라 팝업(OverlayKind)이다 — 아래 overlay 참조

/** 전체 화면 팝업 (M25 확장) — NAV 도구 4종(임무·워크스페이스·역할·설정)이 전부 팝업이다.
 *  신호가 하나라서 동시에 하나만 열린다. 화면 전환(setView)은 열린 팝업을 닫는다. */
export type OverlayKind = "explorer" | "connect" | "roles" | "shared" | "settings";
const [overlay, setOverlayRaw] = createSignal<OverlayKind | undefined>(undefined);
export { overlay };
/** 지금 팝업이 닫히기를 거부하는가 — 역할 라이브러리의 미저장 편집(B225). 막을 때 묻는 창은 건 쪽이 띄운다.
 *  next는 가려던 팝업(닫기면 undefined) — 확인 뒤 그리로 다시 가게 */
let overlayGuard: ((next: OverlayKind | undefined) => boolean) | undefined;
/** 팝업 닫기 거부 조건을 건다 — 돌려준 함수로 푼다(그사이 다른 팝업이 바꿔 걸었으면 그대로 둔다) */
export function guardOverlay(g: (next: OverlayKind | undefined) => boolean): () => void {
  overlayGuard = g;
  return () => {
    if (overlayGuard === g) overlayGuard = undefined;
  };
}
/** 팝업 열기·닫기·바꾸기 — ESC·✕·앱 바 도구·화면 이동이 모두 이 길로 온다(B72). 지금 팝업이
 *  닫히기를 거부하면(미저장 편집) 그대로 두고 false — 예전엔 ESC만 막고 이동·✕는 편집을 버렸다 */
export function setOverlay(k: OverlayKind | undefined): boolean {
  if (overlay() === k) return true;
  if (overlay() && overlayGuard?.(k)) return false;
  setOverlayRaw(k);
  return true;
}
export function toggleOverlay(k: OverlayKind): void {
  setOverlay(overlay() === k ? undefined : k);
}
/** 설정 팝업의 카테고리 — 앱 셸 상태라 밖에서 지정해 열 수 있다 (벨 [알림 설정] → "notify", U34) */
export const [settingsCat, setSettingsCat] = createSignal("general");

/** 화면 위 레이어 스택 (P30) — 전체 화면 팝업·확인창·배치 창·종료 창·메뉴·벨이 열릴 때 쌓고
 *  닫힐 때 뺀다. ESC는 맨 위 하나만 닫는다. 예전엔 각자 window에 ESC를 걸어서, 팝업 위에 뜬
 *  확인창·메뉴에서 누른 ESC가 밑의 팝업을 닫았다 (B73). 쓰는 쪽: `onCleanup(pushLayer(close))`
 *  모달(확인창·종료·배치·복구)은 대화상자 요소를 함께 넘긴다 — Tab이 그 안에서만 돌고(U37),
 *  떠 있는 동안 단축키·OS 토스트가 뒤에서 화면을 옮기지 않는다(B72) */
interface Layer {
  close: () => void;
  /** 모달의 대화상자 요소 — 마운트 전이라 ref가 비어 있을 수 있어 getter다 */
  box?: () => HTMLElement | undefined;
}
const layers: Layer[] = [];
export function pushLayer(close: () => void, box?: () => HTMLElement | undefined): () => void {
  const layer: Layer = { close, box };
  layers.push(layer);
  return () => {
    const i = layers.lastIndexOf(layer);
    if (i >= 0) layers.splice(i, 1);
  };
}
/** ESC 한 번 — 맨 위 레이어를 닫으라고 했으면 true */
export function escapeTopLayer(): boolean {
  const top = layers[layers.length - 1];
  top?.close();
  return top !== undefined;
}
/** 모달이 떠 있나 — 화면을 옮기는 단축키·OS 토스트가 본다 (B72). 모달 안의 버튼(복구 창 [세션으로 가기] 등)은
 *  사람이 그 창에서 고른 이동이라 막지 않는다 — 그래서 jumpToSession이 아니라 입구가 본다 */
export const modalOpen = (): boolean => layers.some((l) => l.box);
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
/** 입력칸(xterm 제외) — 그 칸의 ESC(이름 바꾸기 취소 등)가 레이어 닫기보다 먼저다 */
const editableTarget = (t: EventTarget | null): HTMLElement | undefined => {
  const el = t as HTMLElement | null;
  return el?.matches?.("input, textarea, select, [contenteditable]") && !el.closest(".xterm") ? el : undefined;
};
if (typeof window !== "undefined") {
  // 모듈이 처음 실릴 때 건다 = 다른 어떤 keydown 리스너보다 앞이다. 캡처 단계에서 끊어
  // 아래 깔린 화면(전체 화면 터미널의 ESC·xterm·다른 window 캡처 리스너)이 함께 돌지 않게 한다
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || layers.length === 0 || editableTarget(e.target)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      escapeTopLayer();
    },
    true,
  );
  // Tab 가두기 (U37) — 맨 위가 모달이면 그 대화상자 안에서만 돈다. 메뉴처럼 모달 위에 뜬 것이 맨 위면 손대지 않는다
  window.addEventListener(
    "keydown",
    (e) => {
      const box = e.key === "Tab" ? layers[layers.length - 1]?.box?.() : undefined;
      if (!box) return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      const next = items[stepIndex(items.length, items.indexOf(document.activeElement as HTMLElement), e.shiftKey)];
      e.preventDefault();
      next?.focus();
    },
    true,
  );
  // 입력칸의 ESC는 칸의 처리가 끝난 뒤 칸에서 빠져나오기만 한다 — 다음 ESC가 레이어를 닫는다
  window.addEventListener("keydown", (e) => {
    const el = e.key === "Escape" && layers.length > 0 ? editableTarget(e.target) : undefined;
    if (!el) return;
    e.stopImmediatePropagation();
    el.blur();
  });
}

/** 임무 팝업 · 파일 탐색기 입구 (0.3.7 → 0.6 결정 21) — 탐색기는 사이드 패널 코드 그룹(files)으로 갔고,
 *  팝업("explorer" 오버레이)은 임무만 그린다. 입구가 이름대로 열린다: 앱 바 "임무"는 팝업,
 *  컨트롤 센터 "로컬 폴더"는 패널 files. 이미 그 자리를 보고 있으면 토글로 닫는다.
 *  임무는 워크스페이스 문맥이 있어야 성립하므로, 없으면 파일 패널로 착지한다 (첫 실행 관제). */
export function toggleExplorer(tab: "explorer" | "missions"): void {
  if (tab === "explorer" || !scopeWorkspace()) {
    if (panelOpen() && panelTab() === "files") setPanelOpen(false);
    else openPanel("files");
    return;
  }
  setOverlay(overlay() === "explorer" ? undefined : "explorer");
}

export type PanelTab =
  | "conversation"
  | "git"
  | "ports"
  | "server"
  | "logs"
  | "browser"
  | "mdview"
  | "env"
  | "files" // 코드 그룹 [git | 파일 | 문서] (결정 21 · W6)
  | "mcp" // 확장 그룹 [MCP | 플러그인 | 스킬]
  | "plugins"
  | "skills";

const [viewSig, setViewRaw] = createSignal<View>({ kind: "control" });
export const view = viewSig;
/** 마지막으로 있던 워크스페이스 — 관제·설정 같은 전역 화면에서도 패널 스코프가 유지되게 한다 */
export const [lastWorkspaceId, setLastWorkspaceId] = createSignal<string | undefined>(undefined);
export function setView(v: View): View {
  // 워크스페이스 문맥을 가진 화면 전부가 기록 대상이다 — 임무 배정·캐스팅·diff에서
  // 대화를 열어도 그 워크스페이스의 스트림이 나와야 한다
  const wsId = v.kind === "workspace" ? v.id : "wsId" in v ? v.wsId : undefined;
  // 화면 전환 = 팝업 문맥을 떠난다 — 열린 팝업이 새 화면을 가리지 않게. 미저장 편집이 막으면 이동하지 않는다
  if (!setOverlay(undefined)) return viewSig();
  if (wsId) setLastWorkspaceId(wsId);
  // 같은 화면이면 건너뛴다 (최적화 C1) — 새 객체를 넣으면 관제 화면이 통째로 다시 만들어져
  // 터미널 재부착·폴링 재시작·줌 소실이 난다. 값이 같으면 지금 것을 그대로 둔다
  const cur = viewSig();
  if (JSON.stringify(cur) === JSON.stringify(v)) return cur;
  return setViewRaw(v);
}
export const [selectedSession, setSelectedSession] = createSignal<string | undefined>(undefined);
export const [exitOpen, setExitOpen] = createSignal(false);

/** 패널 스코프의 단일 소스 — 대화·임무 탐색기·git 패널이 전부 이 판정을 본다.
 *  규칙: 워크스페이스 문맥이 있는 화면이 활성이면 그것, 아니면 마지막으로 있던 워크스페이스.
 *  "첫 번째 열린 것" 폴백은 없다 — 조용히 다른 팀을 보여주는 것이 최악이라서다. */
export function activeWorkspaceId(): string | undefined {
  const v = view();
  if (v.kind === "workspace") return v.id;
  if ("wsId" in v && v.wsId) return v.wsId;
  return lastWorkspaceId();
}

/** activeWorkspaceId를 실제 워크스페이스로 해석 — 등록 해제됐으면 undefined (스코프 없음) */
export function scopeWorkspace(): Workspace | undefined {
  tick();
  const id = activeWorkspaceId();
  return id ? backend.listWorkspaces().find((w) => w.id === id) : undefined;
}

/** 사이드 패널 (M1 — 대화는 패널 탭이며 메인 화면이 아니다) */
const [panelOpenRaw, setPanelOpenRaw] = createSignal(false);
export const panelOpen = panelOpenRaw;
/** 사이드 패널 닫기 가드 (W6 · 결정 21) — 파일 탭 편집기의 미저장 편집. 닫는 길이 여럿이라 한 곳에서 막는다.
 *  참이면 닫지 않고 panelCloseAsk를 세운다 — SidePanel이 확인창을 띄우고 [버리고 닫기]가 force로 닫는다.
 *  ponytail: 전체 화면 터미널이 패널을 가리는 것은 닫기가 아니라 막지 않는다 */
let panelGuard: (() => boolean) | undefined;
export function setPanelGuard(g: () => boolean): () => void {
  panelGuard = g;
  return () => {
    if (panelGuard === g) panelGuard = undefined;
  };
}
export const [panelCloseAsk, setPanelCloseAsk] = createSignal(false);
export function setPanelOpen(v: boolean, force = false): void {
  if (!v && !force && panelOpenRaw() && panelGuard?.()) {
    setPanelCloseAsk(true);
    return;
  }
  setPanelOpenRaw(v);
}
/** 관제 화면 왼쪽 레일(슬롯 · 로컬 폴더 · 워크트리) 펼침 — 접으면 번호 띠만 남는다. layout.json에 남는다 */
export const [railOpen, setRailOpen] = createSignal(true);
export const [panelTab, setPanelTab] = createSignal<PanelTab>("conversation");
/** 사이드 패널 위치 — 패널 탭 줄의 전환 버튼이 토글하고 layout.json에 영속된다 */
export const [panelSide, setPanelSide] = createSignal<"left" | "right">("right");
/** 세그먼트 줄 오른쪽 한 줄 요약 (0.5 시안) — 보고 있는 하위 패널이 자기 요약을 올린다(포트 `실측 3 · 새 1` 등) */
export const [panelNote, setPanelNote] = createSignal("");

/** 패널 탭을 지정해 열기 — 앱 바 도구 버튼(DdrkL)의 진입 경로 */
export function openPanel(tab: PanelTab) {
  setPanelTab(tab);
  setPanelOpen(true);
}

/** 브라우저 패널 열기 요청 (M31) — 포트 패널의 "열기"가 남기고 브라우저 패널이 받는다.
 *  포트 패널이 웹뷰를 직접 부르지 않는 이유: 웹뷰 바운드는 브라우저 패널의 DOM 자리에서만
 *  읽을 수 있어서다. 같은 주소를 다시 눌러도 열려야 하므로 값이 아니라 매번 새 객체다
 *  (focusRequest와 같은 이유). 요청을 소비한 쪽이 undefined로 비운다. */
export const [browserRequest, setBrowserRequest] = createSignal<{ url: string } | undefined>(undefined);
export function openInBrowserPanel(url: string) {
  setBrowserRequest({ url });
  openPanel("browser");
}

/** 페인 배치 (srpYm) — 6종 배치 모드. 배치 적용은 즉시 터미널 그리드에 반영된다. */
export type PaneLayout = "grid-col" | "grid-row" | "stack-v" | "row-h" | "main-right" | "main-bottom";
export const PANE_LAYOUTS: { key: PaneLayout; name: string; desc: string }[] = [
  { key: "grid-col", name: "그리드 · 열 우선", desc: "열을 먼저 채웁니다" },
  { key: "grid-row", name: "그리드 · 행 우선", desc: "행을 먼저 채웁니다" },
  { key: "stack-v", name: "세로 스택", desc: "위에서 아래로 나열" },
  { key: "row-h", name: "가로 나열", desc: "왼쪽에서 오른쪽으로 나열" },
  { key: "main-right", name: "메인 + 우측 스택", desc: "첫 세션 크게, 나머지 우측" },
  { key: "main-bottom", name: "메인 + 하단 나열", desc: "첫 세션 크게, 나머지 하단" },
];
/** 배치는 워크스페이스별이다 (U7) — EQMux에서 바꾼 배치가 Atlas까지 따라가지 않는다.
 *  paneLayout()/setPaneLayout()은 기존 시그니처를 유지하고 현재 워크스페이스 탭에 바인딩된다. */
export const [paneLayouts, setPaneLayouts] = createSignal<Partial<Record<string, PaneLayout>>>({});
const layoutScope = () => {
  const v = view();
  return v.kind === "workspace" ? v.id : "_default";
};
export function paneLayout(): PaneLayout {
  return paneLayouts()[layoutScope()] ?? "grid-row";
}
export function setPaneLayout(l: PaneLayout): void {
  setPaneLayouts({ ...paneLayouts(), [layoutScope()]: l });
}
export const [layoutPickerOpen, setLayoutPickerOpen] = createSignal(false);

/** 분할선 드래그 (PRD B 잔여, M30) — 배치별 트랙 비율. 축이 있는 배치만 해당 축을 갖는다.
 *  합은 1, 트랙당 최소 0.08. layout.json에 배치별로 영속된다 (FR-C-22와 같은 파일). */
export interface PaneRatio {
  cols?: number[];
  rows?: number[];
}
/** 균등 n분할 비율 */
const even = (n: number): number[] => Array.from({ length: n }, () => 1 / n);
/** 배치별 기본 비율 — 트랙 수가 슬롯 상한(설정 maxSlots)을 따라간다.
 *  그리드는 2행 고정 · 열이 늘어난다 (4→2×2, 6→3×2, 8→4×2). */
export function defaultRatios(layout: PaneLayout): PaneRatio {
  const max = settings().maxSlots; // 4 | 6 | 8
  switch (layout) {
    case "grid-col":
    case "grid-row":
      return { cols: even(max / 2), rows: even(2) };
    case "stack-v":
      return { rows: even(max) };
    case "row-h":
      return { cols: even(max) };
    case "main-right":
      return { cols: [2 / 3, 1 / 3] };
    case "main-bottom":
      return { rows: [2 / 3, 1 / 3] };
  }
}
/** 배치 창 축소 그림의 트랙 (0.6 QA U151) — 실제 그리드(screens.css .terminal-grid.layout-*)처럼 슬롯 상한만큼
 *  칸을 둔다. 앞 칸부터 지금 세션 수만큼 채우고 나머지는 빈 슬롯('+ 세션 추가' 자리)으로 그린다 */
export function previewTracks(layout: PaneLayout, max: number): { cols: string; rows: string } {
  const rep = (n: number) => `repeat(${n}, 1fr)`;
  switch (layout) {
    case "grid-col":
    case "grid-row":
      return { cols: rep(max / 2), rows: rep(2) };
    case "stack-v":
      return { cols: rep(1), rows: rep(max) };
    case "row-h":
      return { cols: rep(max), rows: rep(1) };
    case "main-right":
      return { cols: "2fr 1fr", rows: rep(max - 1) };
    case "main-bottom":
      return { cols: rep(max - 1), rows: "2fr 1fr" };
  }
}
/** 비율은 배치별이면서 워크스페이스별이다 (B21) — '어떤 배치를 쓰는가'가 워크스페이스별인데
 *  (U7) 비율만 배치 키 하나로 두면, 한 팀에서 분할선을 끌 때 같은 배치를 쓰는 다른 팀의
 *  비율까지 함께 바뀐다. 워크스페이스마다 세션 수·용도가 다르다는 U7의 근거가 비율에도 같다. */
export const [paneRatios, setPaneRatios] =
  createSignal<Record<string, Partial<Record<PaneLayout, PaneRatio>>>>({});
/** 현재 배치의 유효 비율 — 저장본이 없거나 트랙 수가 다르면(슬롯 상한 변경) 기본값 */
export function ratioFor(layout: PaneLayout): PaneRatio {
  const d = defaultRatios(layout);
  const o = paneRatios()[layoutScope()]?.[layout];
  const axis = (ov: number[] | undefined, def: number[] | undefined) =>
    ov && def && ov.length === def.length ? ov : def;
  return { cols: axis(o?.cols, d.cols), rows: axis(o?.rows, d.rows) };
}
/** 한 축 갱신 — 분할선 드래그가 부른다 */
export function setRatioAxis(layout: PaneLayout, axis: "cols" | "rows", fractions: number[]): void {
  const ws = layoutScope();
  const forWs = { ...paneRatios()[ws], [layout]: { ...ratioFor(layout), [axis]: fractions } };
  setPaneRatios({ ...paneRatios(), [ws]: forWs });
}

/** 터미널 전체 화면 (포커스 모드) — 앱 바는 유지되고 그 아래 영역만 덮는다 */
export const [terminalFull, setTerminalFull] = createSignal(false);

// 임무 탐색기 팝업(M25)의 explorerOpen은 overlay("explorer")로 통합됐다 — 위 OverlayKind 참조

/** 새 터미널 셸 선택 — 실패 시 Rust 쪽 폴백 체인(Windows: pwsh → powershell → cmd · macOS: $SHELL → zsh → bash)이 받친다 */
export interface ShellChoice {
  label: string; // Session.shell에 기록되는 식별자
  name: string;
  /** pty_spawn에 넘길 실행 파일. 없으면 Rust가 로그인 셸($SHELL)을 띄운다 */
  cmd?: string;
  /** 메뉴 둘째 줄 — 로그인 셸이 실제로 무엇인지 (기본 cmd) */
  note?: string;
}
const WINDOWS_SHELLS: ShellChoice[] = [
  { label: "pwsh", name: "PowerShell 7", cmd: "pwsh.exe" },
  { label: "powershell", name: "Windows PowerShell", cmd: "powershell.exe" },
  { label: "git-bash", name: "Git Bash", cmd: "C:\\Program Files\\Git\\bin\\bash.exe" },
  { label: "cmd", name: "cmd", cmd: "cmd.exe" },
];
/** macOS 기본 목록 (B114) — pwsh.exe를 골라도 $SHELL이 뜨고 라벨만 'PowerShell 7'로 남았다.
 *  기본은 사용자의 로그인 셸이고, 늘 있는 시스템 셸 둘만 둔다. fish·pwsh처럼 설치에 따라 갈리는 셸은
 *  Rust가 실제로 찾은 것만 loadShells()가 더한다 — GUI로 띄운 앱은 PATH에 Homebrew가 없어 이름만으로는 못 찾는다 */
const MAC_SHELLS: ShellChoice[] = [
  { label: "login", name: "로그인 셸 ($SHELL)", note: "$SHELL" },
  { label: "zsh", name: "zsh", cmd: "/bin/zsh" },
  { label: "bash", name: "bash", cmd: "/bin/bash" },
];
/** 셸 목록 — 배열은 그대로 두고 내용만 채운다 (layout 복원·설정 화면이 같은 참조를 읽는다) */
export const SHELLS: ShellChoice[] = [...(IS_MAC ? MAC_SHELLS : WINDOWS_SHELLS)];
export const [defaultShell, setDefaultShell] = createSignal<ShellChoice>(SHELLS[0]);
/** Session.shell(라벨) → pty_spawn에 넘길 실행 파일 (B253). 라벨을 그대로 넘기면 'git-bash'는 pwsh로 물러나고
 *  mac 'login'은 /usr/bin/login이 뜬다. 모르는 라벨 · cmd 없는 셸(로그인 셸)은 undefined → Rust가 기본 셸 */
export const shellCmdOf = (label: string | undefined): string | undefined => SHELLS.find((s) => s.label === label)?.cmd;

/** 세션별로 실제로 뜬 셸 이름 (B114) — pty_spawn이 돌려준 값. 페인 머리가 '셸' 대신 'zsh'·'bash'를 보인다 */
export const [ptyShells, setPtyShells] = createSignal<Record<string, string>>({});
export const notePtyShell = (id: string, label: string | undefined): void => {
  if (label) setPtyShells((m) => (m[id] === label ? m : { ...m, [id]: label }));
};

/** Rust(list_shells)가 실제로 찾은 셸로 목록을 채운다 — macOS는 /etc/shells (B114), Windows는 설치 여부 (B291).
 *  커맨드가 없거나 실패하면 위 정적 목록으로 남는다. 고른 셸이 목록에 남아 있으면 그 선택을 지킨다 */
export async function loadShells(): Promise<void> {
  if (!isTauri()) return;
  let found: { default: string; shells: { label: string; path: string }[] };
  try {
    found = await invoke("list_shells");
  } catch {
    return;
  }
  // Windows — 설치된 셸만 남긴다 (B291). PowerShell 7은 기본 설치에 없어, 고르면 5.1이 떴다. 이름 · 순서는 정적 목록 그대로
  const next: ShellChoice[] = IS_MAC
    ? [
        { ...MAC_SHELLS[0], note: found.default || MAC_SHELLS[0].note },
        ...found.shells.map((s) => ({ label: s.label, name: s.label, cmd: s.path })),
      ]
    : WINDOWS_SHELLS.filter((s) => found.shells.some((f) => f.path === s.cmd));
  if (next.length === 0) return;
  const keep = defaultShell().label;
  SHELLS.splice(0, SHELLS.length, ...next);
  setDefaultShell(SHELLS.find((s) => s.label === keep) ?? SHELLS[0]);
}
// 모듈 로드 때 바로 묻는다 — 부트스트랩의 restoreLayout(저장된 기본 셸 찾기)은 설정 로드를 기다린 뒤라
// 그보다 먼저 끝난다. 늦어도 고른 셸이 목록에 있으면 위에서 지킨다
void loadShells();

/** 백엔드 방송(FR-C-43) 수신 틱 — 화면은 tick()을 구독해 다시 그린다 */
export const [tick, setTick] = createSignal(0);
backend.subscribe(() => setTick((t) => t + 1));

/** 대시보드 셀 클릭 = 1클릭 점프 (FR-G-50). 페인을 보는 것이므로 미확인도 해제된다 (FR-G-44).
 *  워크스페이스를 닫아도 세션은 백그라운드로 살아 있어서(닫기 = 탭만 접기) 주의 카드가
 *  닫힌 팀의 세션을 가리킬 수 있다. 그대로 화면만 바꾸면 앱 바에 대응 탭이 없어 활성 탭이
 *  없는 자리에 서게 되므로, 데려가기 전에 그 워크스페이스를 먼저 연다 (B18).
 *  사용자가 누른 점프의 일부이므로 자동 실행이 아니다 — 상한·경로 소실은 openWorkspace가 거른다. */
/** 닫힌 워크스페이스로 데려가기 전에 연다. 동시 열기 상한이면 openWorkspace는 열지 않고 돌아간다 —
 *  탭 없는 화면으로 데려가지 않고 이유를 알린 뒤 false (B238). 밖에서 워크스페이스로 데려가는 입구는
 *  모두 이 판정을 탄다 (B284 — 동시 편집 경고의 [알리기]가 따로 열다 빠졌다). 경로 소실은 지금처럼 둔다.
 *  notify는 ui.tsx(이 파일을 가져다 쓴다)에 있어 순환을 피하려고 늦게 가져온다 */
function openOrExplain(workspaceId: string): boolean {
  backend.openWorkspace(workspaceId);
  const ws = backend.listWorkspaces().find((w) => w.id === workspaceId);
  if (!ws || ws.open || ws.pathMissing) return true;
  const msg = tf("동시에 열 수 있는 워크스페이스는 {n}개입니다 — 하나를 닫고 다시 시도하세요", { n: MAX_OPEN_WORKSPACES });
  void import("./components/ui").then((m) => m.notify(msg)).catch(() => {});
  return false;
}

export function jumpToSession(workspaceId: string, sessionId: string): boolean {
  // 팝업이 미저장 편집으로 닫히기를 거부하면 데려가지 않는다 — 뒤에서만 이동하고 '본 것'만 찍히지 않게 (B72)
  if (!setOverlay(undefined)) return false;
  if (!openOrExplain(workspaceId)) return false;
  setSelectedSession(sessionId);
  backend.markSeen(sessionId);
  setView({ kind: "workspace", id: workspaceId });
  return true;
}

/** 포커스로 잡기 요청 — 줌과 키보드 포커스는 컨트롤 센터의 몫이라(줌은 그 화면의 지역 상태다)
 *  여기서는 "이 세션을 잡아라"는 요청만 남기고 화면이 이펙트로 받는다. 같은 세션을 다시
 *  잡을 수 있어야 하므로 값이 아니라 매번 새 객체다. */
/** full = Focus(전체 화면 + 줌)로 들어간다. 없으면 선택·키보드만 (B234) */
export const [focusRequest, setFocusRequest] = createSignal<{ session: string; full?: boolean } | undefined>(undefined);

/** 대화 초안 요청 (0.6 §13-1) — 밖(동시 편집 경고)에서 '이 세션에게 ask'를 채워 대화 탭을 연다.
 *  보내지는 않는다 — 사람이 고치고 Enter를 누른다. 받은 대화 탭이 비운다 */
export const [draftRequest, setDraftRequest] = createSignal<
  { session: string; type: "ask" | "handoff" | "report" | "review" | "escalate"; text: string } | undefined
>(undefined);
export function openDraft(workspaceId: string, session: string, text: string): void {
  if (!setOverlay(undefined)) return;
  if (!openOrExplain(workspaceId)) return;
  setView({ kind: "workspace", id: workspaceId });
  setDraftRequest({ session, type: "ask", text });
  openPanel("conversation");
}

/** 세션 상세 열기 요청 (U63) — 상세 팝업의 열림은 컨트롤 센터의 지역 상태라, 밖(복구 창)에서는
 *  요청만 남기고 그 탭이 이펙트로 받는다. focusRequest와 같은 꼴 — 받은 쪽이 비운다 */
export const [detailRequest, setDetailRequest] = createSignal<{ session: string } | undefined>(undefined);
export function openSessionDetail(workspaceId: string, sessionId: string): boolean {
  if (!jumpToSession(workspaceId, sessionId)) return false;
  setDetailRequest({ session: sessionId });
  return true;
}

/** Focus — 사람이 답해야 진행되는 페인(waiting)을 전체 화면으로 끌어와 키보드까지 넘긴다.
 *  대화 패널로는 답할 수 없는 상태이기 때문이다: waiting에는 본문을 주입하지 않고(TUI
 *  다이얼로그의 오답이 된다) 인박스에 쌓아 두므로, 진행은 그 페인에 직접 치는 것뿐이다. */
export function focusSession(workspaceId: string, sessionId: string) {
  if (!jumpToSession(workspaceId, sessionId)) return;
  setTerminalFull(true);
  setFocusRequest({ session: sessionId, full: true });
}
