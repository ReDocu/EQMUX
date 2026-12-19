// PTY 브리지 — Rust pty_* 커맨드의 프런트 소비 표면.
// Tauri 밖(순수 vite dev)에서는 모든 함수가 no-op이며, 화면은 목 폴백을 그린다.
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

interface PtyOutput {
  id: string;
  data: string;
}
interface PtyExit {
  id: string;
  code: number | null;
}

// 세션별 출력 버퍼는 없앴다 — 재부착은 REGISTRY의 Terminal 인스턴스가 그대로 살아서 하고
// (TerminalPane: 리마운트 = DOM 재부착만), 재시작 복원은 스토어의 scrollbackTail이 한다.
// 남아 있던 200KB 링버퍼는 쓰는 곳이 없었는데도 출력 이벤트마다 전체를 이어 붙이고 다시
// 잘라 냈다 — 바쁜 세션 하나가 초당 수 MB의 문자열 쓰레기를 만들던 자리다.
const outputSubs = new Map<string, Set<(data: string) => void>>();
const exitSubs = new Map<string, Set<(code: number | null) => void>>();
const spawned = new Set<string>();
let listenerReady: Promise<void> | undefined;

function ensureListeners(): Promise<void> {
  if (!listenerReady) {
    listenerReady = (async () => {
      const dispatch = ({ id, data }: PtyOutput) => outputSubs.get(id)?.forEach((cb) => cb(data));
      // 출력은 Channel로 받는다 (CPU·RAM — cpu-optimization 후보 5). emit은 덩어리마다 스크립트를
      // eval해 웹뷰에 쓰레기를 남겼다. 등록이 실패하면 Rust가 emit으로 보내므로 listen도 남겨 둔다
      await invoke("pty_output_channel", { channel: new Channel<PtyOutput>(dispatch) }).catch(() => {});
      await listen<PtyOutput>("pty-output", (e) => dispatch(e.payload));
      await listen<PtyExit>("pty-exit", (e) => {
        spawned.delete(e.payload.id);
        exitHook?.(e.payload.id, e.payload.code);
        exitSubs.get(e.payload.id)?.forEach((cb) => cb(e.payload.code));
      });
    })();
  }
  return listenerReady;
}

/** 부트스트랩에서 반드시 1회 호출 — 전역 pty-output/exit 수신 등록.
 *  spawnPty 경로에서만 등록하면 에이전트 전용 실행(캐스팅만으로 시작)이나
 *  웹뷰 재시작 재부착(revive) 세션은 출력 이벤트를 아무도 구독하지 않아 빈 화면이 된다 */
export function ensurePtyListeners(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return ensureListeners();
}

let exitHook: ((id: string, code: number | null) => void) | undefined;

/** 전역 exit 훅 — 셸 세션의 dead 전이를 앱 상태에 반영한다 (에이전트는 agent-state가 관장) */
export function setPtyExitHook(cb: (id: string, code: number | null) => void): void {
  exitHook = cb;
}

export async function spawnPty(
  id: string,
  cwd: string,
  cols: number,
  rows: number,
  workspace?: string,
  shell?: string,
): Promise<string | undefined> {
  if (!isTauri()) return undefined;
  await ensureListeners();
  // 돌려받는 값은 실제로 뜬 셸의 이름이다 — 요청 셸이 없어 물러났으면 그 셸 (B114)
  const label = await invoke<string | null>("pty_spawn", {
    id,
    cwd,
    shell: shell ?? null,
    cols,
    rows,
    workspace: workspace ?? null,
  });
  spawned.add(id);
  return label ?? undefined;
}

/** 재생 줄 (FR-C-31) — text는 평문(필터·중복 판정), styled는 SGR 색 보존본 (FR-C-15, 있을 때만) */
export interface TailLine {
  text: string;
  styled: string | null;
}

/** 재시작 복구 (FR-C-31) — 스토어에서 세션의 마지막 N줄 */
export async function scrollbackTail(workspace: string, session: string, count: number): Promise<TailLine[]> {
  if (!isTauri()) return [];
  return invoke<TailLine[]>("scrollback_tail", { workspace, session, count }).catch(() => []);
}

/** 살아 있는 PTY 세션 id 목록 (FR-C-06) — 웹뷰만 재시작했을 때 Rust 쪽 세션은 계속 돌고 있다 */
export async function listAlivePty(): Promise<string[]> {
  if (!isTauri()) return [];
  return invoke<string[]>("pty_list").catch(() => []);
}

export interface StoreUsageReal {
  db_file: string;
  db_size_bytes: number;
  total_lines: number;
  sessions: { id: string; lines: number; bytes: number }[];
}

/** 저장 사용량 실측 (FR-C-52) */
export async function storeUsageReal(workspace: string): Promise<StoreUsageReal | undefined> {
  if (!isTauri()) return undefined;
  return invoke<StoreUsageReal>("store_usage_real", { workspace }).catch(() => undefined);
}

export interface StorePurgeResult {
  lines: number;
  freedBytes: number;
}

/** 저장 기록 초기화 (FR-C-52 — 사용자 조작). 디스크의 스크롤백·검색 색인만 비운다 —
 *  화면에 떠 있는 링버퍼와 세션 메타·이벤트·대화는 그대로다. 실패는 그대로 던져 호출부가 보여 준다 */
export async function storePurgeScrollback(workspace: string): Promise<StorePurgeResult | undefined> {
  if (!isTauri()) return undefined;
  return invoke<StorePurgeResult>("store_purge_scrollback", { workspace });
}

// ── 사람의 미제출 입력 (B20) — 주입이 그 줄과 합쳐지지 않게 하는 근거 ──
// 터미널 onData(사람의 키 입력)만 여기로 온다. 주입은 writePty를 직접 부르므로 섞이지 않는다.
const typingSince = new Map<string, number>();
// ponytail: 미제출 여부를 프롬프트 버퍼가 아니라 키 입력으로 추정한다. 60초가 지나면 사람이
// 자리를 떴다고 보고 푼다 — 정확히 재려면 셸/TUI의 줄 편집 상태를 알아야 한다.
const TYPING_TTL_MS = 60_000;

let inputHook: ((id: string, data: string) => void) | undefined;
/** 사람 키 입력 훅 — 서버 탭이 마지막 명령을 기억하는 데 쓴다 (ports.ts, 0.5 서버 탭 상태 저장) */
export function setUserInputHook(cb: (id: string, data: string) => void): void {
  inputHook = cb;
}

/** 사람이 이 페인에 뭔가 쳤다 — Enter·Ctrl+C는 그 줄을 끝내므로 표식을 지운다 */
export function noteUserInput(id: string, data: string): void {
  inputHook?.(id, data);
  if (data === "\r" || data === "\n" || data === "\x03" || data === "\x1b") typingSince.delete(id);
  else if (typedText(data)) typingSince.set(id, Date.now());
}

/** 사람이 친 글자인가 — xterm onData에는 터미널이 스스로 내는 응답도 섞인다. TUI가 포커스 보고(?1004)를
 *  켜 두면 페인을 누를 때마다 `ESC[I`·`ESC[O`가, 커서 위치 질의에는 `ESC[12;3R`가 온다. 이것을 입력으로
 *  치면 60초 동안 주입이 막히고, 유휴 세션은 다음 전이가 없어 메시지가 영영 대기에 남았다(실기 QA).
 *  ESC로 시작하는 시퀀스는 글자가 아니다 — 단 괄호 붙여넣기(ESC[200~)는 사람이 붙여 넣은 글이다 */
export function typedText(data: string): boolean {
  if (!data) return false;
  if (data.startsWith("\x1b[200~")) return true;
  return !data.startsWith("\x1b");
}

/** 그 페인에 사람이 치다 만 입력이 남아 있는가 (B20) */
export function humanTyping(id: string): boolean {
  const t = typingSince.get(id);
  if (t === undefined) return false;
  if (Date.now() - t > TYPING_TTL_MS) {
    typingSince.delete(id);
    return false;
  }
  return true;
}

export function writePty(id: string, data: string): void {
  if (!isTauri()) return;
  void invoke("pty_write", { id, data }).catch((e) => reportDroppedInput(id, e));
}

/** 셸에 닿지 못한 입력 — 조용히 버리면 "키보드가 안 먹는다"만 남고 원인이 안 보였다.
 *  진단 로그에 남기고 화면에 알린다. 막힌 동안은 키마다 실패하므로 세션당 10초에 한 번, 그사이 개수를 묶는다.
 *  ui·i18n은 늦게 가져온다 — 둘 다 이 파일을 거쳐 올라오는 순환을 피한다 (state.ts openOrExplain과 같은 방식) */
const dropped = new Map<string, { at: number; n: number }>();
function reportDroppedInput(id: string, e: unknown): void {
  const d = dropped.get(id) ?? { at: 0, n: 0 };
  dropped.set(id, d);
  d.n++;
  const now = Date.now();
  if (now - d.at < 10_000) return;
  void invoke("diag_note", { text: `PTY-INPUT-DROPPED session=${id} keys=${d.n} ${String(e)}` }).catch(() => {});
  d.at = now;
  d.n = 0;
  void Promise.all([import("../components/ui"), import("../i18n")])
    .then(([ui, i18n]) => ui.notify(i18n.tf("입력이 셸에 전달되지 않았습니다 — {err}", { err: i18n.tErr(e) })))
    .catch(() => {});
}

/** 터미널 인스턴스 폐기 훅 — TerminalPane이 등록한다 (pty ← TerminalPane 순환 import 회피).
 *  화면 레이어를 모르는 mock이 제거 경로에서 이걸 부를 수 있게 하는 유일한 목적이다 (B44) */
let disposeTerm: ((id: string) => void) | undefined;
export function setTerminalDisposer(fn: (id: string) => void): void {
  disposeTerm = fn;
}

/** 세션 영구 제거 시 백엔드 잔류 상태 정리 (P-9) — 추적 맵·알림 게이트·IPC 토큰.
 *  killPty(중지)와 별개다 — 제거 경로에서만 부른다.
 *  터미널 인스턴스도 여기서 함께 폐기한다 (B44) — 남겨 두면 같은 세션 id로 슬롯이 다시 생겨도
 *  REGISTRY 항목의 initialized가 참이라 spawnPty가 영영 안 돌고, 죽은 세션의 마지막 화면이
 *  '실행 중'인 척 그대로 재부착된다. 세션 id는 `페르소나@워크스페이스` 결정적 관례라 반드시 충돌한다. */
const forgetHooks: ((id: string) => void)[] = [];
/** 세션 영구 제거 때 함께 정리할 것 (CPU·RAM M6 — 대화 인박스) */
export function onForgetSession(cb: (id: string) => void): void {
  forgetHooks.push(cb);
}

export function forgetAgent(id: string): void {
  disposeTerm?.(id); // 브라우저 목에서도 화면 인스턴스는 폐기해야 한다 — isTauri 가드 앞에 둔다
  forgetHooks.forEach((cb) => cb(id));
  if (!isTauri()) return;
  void invoke("agent_forget", { id }).catch(() => {});
}

export function resizePty(id: string, cols: number, rows: number): void {
  if (!isTauri()) return;
  void invoke("pty_resize", { id, cols, rows }).catch(() => {});
}

export function killPty(id: string): void {
  if (!isTauri()) return;
  spawned.delete(id);
  void invoke("pty_kill", { id }).catch(() => {});
}

// ── 네이티브 클립보드 — WebView2 웹 Clipboard API 권한 문제를 우회한다 ──

export async function clipReadText(): Promise<string> {
  if (!isTauri()) return navigator.clipboard.readText().catch(() => "");
  return invoke<string>("clip_read_text").catch(() => "");
}

/** concealed — 클립보드 기록 · 클라우드 동기화에 남기지 않는다 (B148, 시크릿 복사). 없으면 예전 그대로.
 *  성공 여부를 돌려준다 — 실패를 삼키고 '복사했습니다'를 띄우지 않게 (B197) */
export function clipWriteText(text: string, concealed?: boolean): Promise<boolean> {
  const w = isTauri() ? invoke("clip_write_text", { text, concealed }) : (navigator.clipboard?.writeText(text) ?? Promise.reject());
  return w.then(
    () => true,
    () => false,
  );
}

/** 클립보드에 이미지가 있으면 %TEMP%\eqmux-pastes\*.png로 저장하고 경로를 준다. 없으면 null. */
export async function clipSaveImage(): Promise<string | null> {
  if (!isTauri()) return null;
  return invoke<string | null>("clip_save_image").catch(() => null);
}


export function openLogDir(): void {
  if (!isTauri()) return;
  void invoke("open_log_dir").catch(() => {});
}

/** 앱 밖 브라우저로 열기 — chrome이면 Chrome, 없거나 false면 기본 브라우저. http/https만 Rust가 허용한다.
 *  화면의 링크는 이것을 직접 부르지 말고 openLink(browser.ts)를 거친다 — 설정 webOpen을 따른다 */
export function openExternal(url: string, chrome = false): void {
  if (!isTauri()) {
    window.open(url, "_blank", "noopener");
    return;
  }
  void invoke("open_external", { url, chrome }).catch(() => {});
}

/** 폴더가 실재하는지 (B207) — 에이전트 기동은 셸을 먼저 끝내므로, 작업 폴더가 없으면 그 전에 멈춘다.
 *  확인 자체가 실패하면 true — 판단은 agent_spawn의 같은 검사에 맡긴다 */
export async function pathIsDir(path: string): Promise<boolean> {
  if (!isTauri()) return true;
  return invoke<boolean>("path_is_dir", { path }).catch(() => true);
}

/** 터미널 경로 더블클릭 → 탐색기에서 열기. 파일이면 그 파일이 선택된 채로, 폴더면 그 폴더가 열린다.
 *  상대 경로는 세션 cwd 기준으로 푼다. 실재하지 않으면 false — 더블클릭은 선택 제스처이기도 해서
 *  화면에 따라 조용히 넘길 자리가 있다. */
export async function revealPath(path: string, cwd?: string): Promise<boolean> {
  if (!isTauri()) return false;
  return invoke("reveal_path", { path, cwd: cwd ?? null }).then(
    () => true,
    () => false,
  );
}

export function onPtyOutput(id: string, cb: (data: string) => void): () => void {
  if (!outputSubs.has(id)) outputSubs.set(id, new Set());
  outputSubs.get(id)!.add(cb);
  return () => outputSubs.get(id)?.delete(cb);
}

export function onPtyExit(id: string, cb: (code: number | null) => void): () => void {
  if (!exitSubs.has(id)) exitSubs.set(id, new Set());
  exitSubs.get(id)!.add(cb);
  return () => exitSubs.get(id)?.delete(cb);
}
