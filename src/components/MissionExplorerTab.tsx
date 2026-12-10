// 임무 · 파일 탐색기 패널 (ehpqx) — 워크스페이스 파일 트리 + 미리보기 + 파일 CRUD (M24).
// Tauri에서는 실제 FS를 읽고 쓴다 (깊이·개수 상한 · .git 불가침 · 삭제는 휴지통).
// 파일이 원본이라는 계약 그대로: 임무 파일은 backend의 실측 임무 데이터로, 그 외 텍스트는 원문으로.
import { createEffect, createMemo, createSignal, For, lazy, on, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { backend } from "../backend/mock";
import { fsCreate, fsDelete, fsPreview, fsRead, fsRename, fsTree, fsWrite, isStaleWrite } from "../backend/panels";
import type { FsNode, FsTree } from "../backend/panels";
import { markMissionBase, refreshMissions } from "../backend/missions";
import { sendConversation } from "../backend/conversation";
import { clipWriteText, isTauri, revealPath } from "../backend/pty";
import { t, tf } from "../i18n";
import { jobName, revealLabel } from "../labels";
import { openPanel, panelTab, scopeWorkspace, selectedSession, setOverlay, setView, tick, toggleExplorer, view } from "../state";
import { Icon } from "./icons";
import { ConfirmDialog, ContextMenu, notify } from "./ui";
import { isSubmitEnter } from "../platform"; // 한글 조합 중 Enter는 제출이 아니다 (B130)

// 브라우저 dev 폴백 트리 (기존 목)
const MOCK_TREE: FsNode[] = [
  { name: "src", rel: "src", depth: 0, dir: true },
  { name: ".eqmux", rel: ".eqmux", depth: 0, dir: true },
  { name: "team.json", rel: ".eqmux/team.json", depth: 1, dir: false },
  { name: "team.md", rel: ".eqmux/team.md", depth: 1, dir: false },
  { name: "missions", rel: ".eqmux/missions", depth: 1, dir: true },
  { name: "auth-refactor.md", rel: ".eqmux/missions/auth-refactor.md", depth: 2, dir: false },
  { name: "README.md", rel: "README.md", depth: 0, dir: false },
];

const parentOf = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");

// CodeMirror는 편집을 열 때만 필요하다 — 지연 로드로 메인 번들에서 분리한다 (~600KB)
const CodeEditor = lazy(() => import("./CodeEditor").then((m) => ({ default: m.CodeEditor })));

// 미저장 이탈 보호 — 오버레이(ESC 닫기)가 편집 중 여부를 알아야 한다
export const [editorGuard, setEditorGuard] = createSignal(false);
/** 다른 패널이 이 탭에서 파일 하나를 골라 열게 한다 (B242 — 문서 탭의 .md 아닌 상대 링크). 받으면 비운다 */
export const [explorerPick, setExplorerPick] = createSignal<string | undefined>(undefined);

/** 탐색기가 다룰 고정 루트 — 통합 관리 폴더처럼 워크스페이스가 아닌 폴더 (임무 · git 기능은 끈다) */
export interface ExplorerRoot {
  id: string;
  path: string;
  label: string;
}

export function MissionExplorerTab(props: { root?: ExplorerRoot; onUnsaved?: (unsaved: boolean) => void } = {}) {
  const [sel, setSel] = createSignal<FsNode | undefined>(undefined);
  // 트리 행 우클릭 (0.5 바로 가기) — 폴더는 그 폴더, 파일은 선택된 채로 탐색기에서 연다
  const [rowMenu, setRowMenu] = createSignal<{ x: number; y: number; rel: string } | undefined>(undefined);
  const [query, setQuery] = createSignal("");
  const [fsResult, setFsResult] = createSignal<FsTree | undefined>(undefined);
  const [preview, setPreview] = createSignal<string | undefined>(undefined);

  const session = () => {
    tick();
    const all = backend.listSessions();
    return all.find((s) => s.id === selectedSession()) ?? all[0];
  };
  // 스코프 — 현재 워크스페이스 문맥(단일 소스)이 우선이다. 전역 세션 선택이 스코프를 끌고
  // 다니면 A에서 세션을 고른 뒤 B 탭에 와도 A의 트리가 보인다. 세션 폴백은 워크스페이스
  // 문맥이 아예 없을 때(첫 실행 관제 화면)만. "첫 등록" 폴백은 폐기.
  const ws = (): { id: string; path: string; branch?: string } | undefined => {
    if (props.root) return props.root;
    tick();
    const scoped = scopeWorkspace();
    if (scoped && !scoped.pathMissing) return scoped;
    const bySession = session() && backend.listWorkspaces().find((w) => w.id === session()!.workspaceId);
    if (bySession && !bySession.pathMissing) return bySession;
    return undefined;
  };
  const persona = () => backend.listPersonas().find((p) => p.id === session()?.personaId);
  const job = () => backend.listJobs().find((j) => j.id === session()?.jobId);

  // 늦게 온 이전 응답이 지금 트리를 덮지 않게 요청 번호를 대조한다 (B215 — GitPanelTab loadReq와 같은 방식).
  // fsTree는 Tauri에서 실패를 undefined로 돌려준다 — 빈 트리와 다른 문구를 보인다
  let treeReq = 0;
  const [treeFailed, setTreeFailed] = createSignal(false);
  const loadTree = async () => {
    const target = ws();
    const req = ++treeReq;
    if (!isTauri()) return;
    if (!target) {
      setFsResult(undefined);
      setTreeFailed(false);
      return;
    }
    const r = await fsTree(target.path);
    if (req !== treeReq) return;
    setFsResult(r);
    setTreeFailed(r === undefined);
  };
  onMount(() => {
    createEffect(
      // 메모 — on()은 같은 값에도 돌아, 방송(tick)마다 폴더가 다 접히고 트리를 다시 읽었다 (B249 계열)
      on(createMemo(() => ws()?.id), () => {
        setCollapsed(new Set<string>()); // 워크스페이스가 바뀌면 접기 상태도 새로 — 다른 트리다
        void loadTree();
        // 선택·미리보기·편집도 이전 워크스페이스의 것이다 (B200) — 남겨 두면 [삭제]·[이름]이 새 워크스페이스의
        // 같은 경로에 닿았다. 미저장 편집이면 먼저 묻고, [계속 편집]이면 그 편집은 원래 워크스페이스(selWs)에 남는다
        if (selWs() && selWs()!.id === ws()?.id) return; // [계속 편집] 뒤 원래 워크스페이스로 돌아왔다
        if (editing() !== undefined && dirty()) setAskDrop(() => clearSel);
        else clearSel();
      }),
    );
    // 탭이 다시 보일 때 새로 읽는다 (S28) — 탭은 숨겨도 살아 있어, 에이전트가 만든 파일이 ⟳ 전까지 안 보였다.
    // 미리보기도 같이 — 편집 중이면 편집기를 건드리지 않는다
    createEffect(
      on(
        () => !props.root && panelTab() === "files",
        (shown) => {
          if (!shown) return;
          void loadTree();
          const s = sel();
          if (s && !s.dir && editing() === undefined) void loadPreview(s.rel, true);
        },
        { defer: true },
      ),
    );
    createEffect(
      on(explorerPick, (rel) => {
        if (!rel || props.root) return; // 문서 탭의 요청은 워크스페이스 탐색기 몫이다 — 통합 폴더 팝업이 가로채지 않는다
        setExplorerPick(undefined);
        pick({ name: rel.split("/").pop() ?? rel, rel, depth: 0, dir: false });
      }),
    );
  });

  // ── 폴더 접기 — 접힌 폴더의 rel 집합. 하위 항목은 조상 경로가 접혀 있으면 숨긴다.
  // 검색 중에는 평면 결과라서 접기를 무시한다 (이름 일치가 우선).
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set());
  const isCollapsed = (rel: string) => collapsed().has(rel);
  const toggleFold = (rel: string) => {
    const next = new Set(collapsed());
    if (!next.delete(rel)) next.add(rel);
    setCollapsed(next);
  };
  const hiddenByFold = (rel: string) => {
    const c = collapsed();
    if (c.size === 0) return false;
    let i = rel.indexOf("/");
    while (i > 0) {
      if (c.has(rel.slice(0, i))) return true;
      i = rel.indexOf("/", i + 1);
    }
    return false;
  };

  // 브라우저 dev — 정적 목 트리에 이 워크스페이스의 임무 파일을 실측(MISSIONS)으로 합친다.
  // 임무 생성이 곧 파일 생성이라는 계약(FR-E-51)이 목에서도 보이게 한다 (B6).
  const mockTree = () => {
    tick();
    const wsId = ws()?.id;
    const seen = new Set(MOCK_TREE.map((n) => n.rel));
    const missionNodes: FsNode[] = backend
      .listMissions()
      .filter((m) => m.workspaceId === wsId && !seen.has(m.file) && seen.add(m.file))
      .map((m) => ({ name: m.file.split("/").pop()!, rel: m.file, depth: 2, dir: false }));
    if (missionNodes.length === 0) return MOCK_TREE;
    const merged = [...MOCK_TREE];
    let at = merged.findIndex((n) => n.rel === ".eqmux/missions") + 1;
    while (at < merged.length && merged[at].rel.startsWith(".eqmux/missions/")) at++;
    merged.splice(at, 0, ...missionNodes);
    return merged;
  };

  const tree = () => {
    const list = isTauri() ? (fsResult()?.nodes ?? []) : mockTree();
    const q = query().trim().toLowerCase();
    if (q) return list.filter((n) => n.name.toLowerCase().includes(q)); // 검색 = 평면 — 접기 무시 · 대소문자 무시 (P84)
    return list.filter((n) => !hiddenByFold(n.rel));
  };

  /** keep — 다시 읽는 동안 지금 미리보기를 둔다 (S28 새로 읽기). 비우면 잠깐 '불러올 수 없습니다'가 깜박인다 */
  const loadPreview = async (rel: string, keep = false) => {
    if (!keep) setPreview(undefined);
    const target = opWs();
    if (!isTauri() || !target) return;
    const p = await fsPreview(target.path, rel);
    // 그새 다른 파일을 골랐으면 버린다 (B215) — 앞 파일 내용이 뒤 파일 이름 아래 남았다
    if (sel()?.rel === rel && opWs()?.id === target.id) setPreview(p);
  };

  const pick = (n: FsNode) => {
    // 미저장 이탈 보호 — 편집 중 다른 파일 클릭은 1회 경고, 같은 파일 재클릭이 곧 확인
    if (editing() !== undefined && dirty() && pendingSwitch() !== n.rel) {
      setPendingSwitch(n.rel);
      setFsErr(t("미저장 변경이 있습니다 — 한 번 더 클릭하면 버리고 이동합니다"));
      return;
    }
    setPendingSwitch(undefined);
    setSel(n);
    setSelWs(ws());
    setFsErr(undefined);
    setConfirmDel(false);
    setNameMode(undefined);
    setEditing(undefined);
    setDirty(false);
    if (n.dir) setPreview(undefined);
    else void loadPreview(n.rel);
  };

  // ── 파일 CRUD (M24) — .git 불가침·탈출 거부는 Rust 가드가, 사유 표시는 여기가 맡는다 ──
  const [nameMode, setNameMode] = createSignal<"file" | "dir" | "rename" | undefined>(undefined);
  const [nameVal, setNameVal] = createSignal("");
  const [fsErr, setFsErr] = createSignal<string | undefined>(undefined);
  const [confirmDel, setConfirmDel] = createSignal(false);
  const [editing, setEditing] = createSignal<string | undefined>(undefined);
  const [dirty, setDirty] = createSignal(false);
  const [editMtime, setEditMtime] = createSignal<number | undefined>(undefined); // 충돌 감지 기준
  const [pendingSwitch, setPendingSwitch] = createSignal<string | undefined>(undefined);
  // 오버레이 ESC 가드 — 편집 중 + 미저장일 때만 닫기를 막는다
  // 고정 루트(통합 관리 폴더)는 사이드 패널과 따로 열리므로 전역 표식 대신 제 콜백으로 알린다
  const markUnsaved = (v: boolean) => (props.root ? props.onUnsaved?.(v) : setEditorGuard(v));
  createEffect(() => markUnsaved(editing() !== undefined && dirty()));
  // 패널을 [버리고 닫기]로 내리면 표식도 끈다 — 남으면 다시 연 패널(파일 탭 미방문)의 닫기가 헛되이 물었다
  onCleanup(() => markUnsaved(false));
  // 선택이 만들어진 워크스페이스 (B200) — 파일 조작은 지금 탭(ws)이 아니라 이 워크스페이스에 한다
  const [selWs, setSelWs] = createSignal<ReturnType<typeof ws>>(undefined);
  const opWs = () => (sel() ? selWs() : ws());
  const clearSel = () => {
    setSel(undefined);
    setSelWs(undefined);
    setPreview(undefined);
    setEditing(undefined);
    setDirty(false);
    setConfirmDel(false);
    setNameMode(undefined);
    setFsErr(undefined);
    setPendingSwitch(undefined);
  };
  // 미저장 편집 버리기 확인 (P77 · B200) — 확인하면 돌릴 동작을 담는다
  const [askDrop, setAskDrop] = createSignal<(() => void) | undefined>(undefined);
  const cancelEdit = () => {
    const drop = () => (setEditing(undefined), setDirty(false));
    if (dirty()) setAskDrop(() => drop);
    else drop();
  };

  // 생성 대상 폴더 — 폴더 선택 시 그 안, 파일 선택 시 그 옆, 없으면 루트
  const createDir = () => {
    const s = sel();
    if (!s) return "";
    return s.dir ? s.rel : parentOf(s.rel);
  };

  const openName = (kind: "file" | "dir" | "rename") => {
    setFsErr(undefined);
    setNameVal(kind === "rename" ? (sel()?.name ?? "") : "");
    setNameMode(kind);
  };

  // 임무는 워크스페이스에만 있다 — 고정 루트(통합 폴더)에서 같은 경로는 그냥 파일이다
  const isMissionFile = (rel: string) => !props.root && rel.startsWith(".eqmux/missions/");

  const submitName = async () => {
    const target = opWs();
    const kind = nameMode();
    const name = nameVal().trim();
    if (!target || !kind || !name) return;
    setFsErr(undefined);
    try {
      if (kind === "rename") {
        const s = sel();
        if (!s) return;
        const next = await fsRename(target.path, s.rel, name);
        setSel({ ...s, rel: next, name });
        if (!s.dir) void loadPreview(next);
        if (isMissionFile(s.rel) || isMissionFile(next)) void refreshMissions(target.id);
      } else {
        const rel = await fsCreate(target.path, createDir(), name, kind === "dir");
        if (kind === "file") {
          setSel({ name, rel, depth: 0, dir: false });
          setSelWs(target);
          setPreview("");
        }
      }
      setNameMode(undefined);
      await loadTree();
    } catch (err) {
      setFsErr(String(err));
    }
  };

  const doDelete = async () => {
    const target = opWs();
    const s = sel();
    if (!target || !s) return;
    if (!confirmDel()) {
      setConfirmDel(true); // 2단 확인 — 실수 클릭 방지. 그래도 영구 삭제가 아니라 휴지통이다
      return;
    }
    setConfirmDel(false);
    setFsErr(undefined);
    try {
      await fsDelete(target.path, s.rel);
      setSel(undefined);
      setPreview(undefined);
      setEditing(undefined);
      if (isMissionFile(s.rel)) void refreshMissions(target.id);
      await loadTree();
    } catch (err) {
      setFsErr(String(err));
    }
  };

  const startEdit = async () => {
    const target = opWs();
    const s = sel();
    if (!target || !s || s.dir) return;
    setFsErr(undefined);
    try {
      // 편집은 전문 읽기 — 64KB 미리보기를 저장해 뒷부분을 날리지 않는다 (1MB 초과는 거부)
      const fc = await fsRead(target.path, s.rel);
      setEditing(fc.text);
      setEditMtime(fc.mtimeMs);
      setDirty(false);
      setStale(false);
    } catch (err) {
      setFsErr(String(err));
    }
  };

  // 밖에서 바뀌어 저장이 거부된 편집 (U189) — [취소]만 남으면 고친 내용을 손으로 옮겨야 했다.
  // [덮어쓰기](확인창) · [내 편집 복사]를 더한다. 새 편집을 열거나 다시 저장하면 끈다
  const [stale, setStale] = createSignal(false);
  const [askOverwrite, setAskOverwrite] = createSignal(false);
  const saveEdit = async (force = false) => {
    const target = opWs();
    const s = sel();
    const content = editing();
    if (!target || !s || content === undefined) return;
    setFsErr(undefined);
    setStale(false);
    try {
      // 충돌 감지 — 편집 시작 후 파일이 밖에서(에이전트 등) 바뀌었으면 거부된다. [덮어쓰기]만 기준 mtime 없이 쓴다
      const next = await fsWrite(target.path, s.rel, content, force ? undefined : editMtime());
      setEditMtime(next);
      setEditing(undefined);
      setDirty(false);
      void loadPreview(s.rel);
      if (isMissionFile(s.rel)) void refreshMissions(target.id); // 임무는 파일이 원본 (FR-E-74)
    } catch (err) {
      const isStale = isStaleWrite(err);
      setStale(isStale);
      setFsErr(isStale ? t("파일이 밖에서 바뀌었습니다 — [덮어쓰기]로 내 편집을 저장하거나, [내 편집 복사] 뒤 [취소]하고 다시 여세요") : String(err));
    }
  };
  const copyEdit = async () => {
    const text = editing();
    if (text === undefined) return;
    if (await clipWriteText(text)) notify(t("내 편집을 복사했습니다"), "ok");
    else notify(t("복사하지 못했습니다"));
  };

  // 임무 파일이면 실측 임무 데이터로 구조화 미리보기 (파일이 원본 — 목록도 파일 실측이다)
  const missionOf = (rel?: string) => {
    tick();
    if (!rel || props.root) return undefined;
    return backend.listMissions().find((m) => m.file === rel);
  };
  const personaName = (sid: string) => {
    const s = backend.listSessions().find((x) => x.id === sid);
    return backend.listPersonas().find((p) => p.id === s?.personaId)?.name ?? sid.split("@")[0];
  };

  // 브리프는 고른 임무 파일 하나를 넘긴다 (B220) — 워크스페이스와 임무 파일이 있어야 켠다
  const briefFile = () => {
    const s = sel();
    return ws() && s && !s.dir && isMissionFile(s.rel) ? s.rel : undefined;
  };
  const sendBrief = async () => {
    // 원장 경로(msg_send)로 보낸다 — backend.sendMessage 직접 호출은 Tauri에서 DB·PTY 전달 없이
    // workspaceId undefined인 유령 메시지가 됐다가 다음 hydrate에서 사라진다
    const wsId = ws()?.id;
    const file = briefFile();
    if (!wsId || !file) return;
    // 발신 실패(상한 등)면 보낸 것처럼 패널을 열지 않는다 (B220)
    const err = await sendConversation(wsId, "@all", "handoff", tf("브리프 전달 · {file}", { file }));
    if (err) return notify(err);
    const m = missionOf(file);
    if (m) void markMissionBase(wsId, m.id); // 임무 시작점 = 지금 HEAD (§13-2)
    // 전체 화면 팝업(M25)에서 부르므로 — 팝업을 접고 대화 패널을 연다
    setOverlay(undefined);
    openPanel("conversation");
  };

  return (
    <div class="msnp">
      {/* 머리 줄 (0.5 시안 uOK9M) — 왼쪽은 브리프를 받을 세션, 오른쪽은 저장소 경로와 탐색기 열기.
          사이드 패널 코드 그룹 [git | 파일 | 문서]의 "파일" 탭에 들어가 그 탭 이름이 제목이라 제목 줄은 두지 않는다 (0.6 결정 21) */}
      <div class="msnp-bar">
        <span class="msnp-status-dot" />
        <Show
          when={props.root}
          fallback={
            <>
              <span class="msnp-target">
                {persona()?.name ?? t("세션 없음")} · {jobName(job())}
              </span>
              <span class="badge blue mono">⎇ {ws()?.branch ?? "—"}</span>
            </>
          }
        >
          {(r) => <span class="msnp-target">{r().label}</span>}
        </Show>
        <span class="msnp-path mono muted" title={ws()?.path}>
          {ws()?.path ?? t("워크스페이스 없음")}
        </span>
        {/* 워크스페이스 경로 → Windows 탐색기 (앱 안 트리는 아래에 이미 있으므로 여기는 OS로 나간다) */}
        <button class="btn" disabled={!isTauri() || !ws()} onClick={() => void revealPath(ws()!.path)}>
          <Icon name="folder-open" size={12} />
          {revealLabel()}
        </button>
      </div>

      <div class="msnp-content">
        <div class="msnp-tree">
          <input
            class="panel-search mono"
            placeholder={t("파일 검색")}
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
          {/* 파일 CRUD (M24) — 대상: 선택 폴더 안 / 선택 파일 옆 / 루트 */}
          <div class="msnp-crud">
            <button class="btn ghost" disabled={!isTauri() || !ws()} title={`${t("새 파일")} — ${createDir() || t("루트")}`} onClick={() => openName("file")}>
              {t("+파일")}
            </button>
            <button class="btn ghost" disabled={!isTauri() || !ws()} title={`${t("새 폴더")} — ${createDir() || t("루트")}`} onClick={() => openName("dir")}>
              {t("+폴더")}
            </button>
            <button class="btn ghost" disabled={!isTauri() || !sel()} title={t("이름 변경 (같은 폴더 안)")} onClick={() => openName("rename")}>
              {t("이름")}
            </button>
            <button
              class="btn ghost"
              classList={{ danger: confirmDel() }}
              disabled={!isTauri() || !sel()}
              title={t("휴지통으로 이동 — 영구 삭제 아님")}
              onClick={() => void doDelete()}
            >
              {t(confirmDel() ? "휴지통 확정?" : "삭제")}
            </button>
          </div>
          <Show when={nameMode()}>
            <div class="msnp-name-row">
              <input
                class="mono"
                placeholder={t(nameMode() === "rename" ? "새 이름" : nameMode() === "dir" ? "폴더 이름" : "파일 이름")}
                value={nameVal()}
                onInput={(e) => setNameVal(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (isSubmitEnter(e)) void submitName();
                  if (e.key === "Escape") setNameMode(undefined);
                }}
                ref={(el) => setTimeout(() => el.focus())}
              />
              <button class="btn primary" style={{ padding: "2px 8px" }} onClick={() => void submitName()}>
                {t("확인")}
              </button>
              <button class="btn ghost" aria-label={t("취소")} style={{ padding: "2px 6px" }} onClick={() => setNameMode(undefined)}>
                <Icon name="x" size={11} />
              </button>
            </div>
          </Show>
          <Show when={fsErr()}>
            <div class="mono st-dead" style={{ "font-size": "10px", padding: "2px 4px" }}>
              {fsErr()}
            </div>
          </Show>
          <Show when={rowMenu()}>
            {(m) => (
              <ContextMenu
                x={m().x}
                y={m().y}
                header={m().rel}
                onClose={() => setRowMenu(undefined)}
                groups={[
                  [
                    {
                      label: revealLabel(),
                      action: () =>
                        void revealPath(m().rel, ws()?.path).then(
                          (ok) => ok || notify(t("폴더를 열 수 없습니다 — 경로가 없어졌습니다")),
                        ),
                    },
                  ],
                  // §17 W5 — 파일이면 git 화면의 파일 히스토리 · blame으로 연다 (팝업은 setView가 닫는다)
                  ...(props.root || tree().find((n) => n.rel === m().rel)?.dir
                    ? []
                    : [
                        [
                          {
                            label: t("파일 히스토리 · blame"),
                            action: () => setView({ kind: "git", wsId: ws()?.id, file: m().rel.replace(/\\/g, "/"), back: view() }),
                          },
                        ],
                      ]),
                ]}
              />
            )}
          </Show>
          <div class="msnp-tree-rows">
            <For each={tree()}>
              {(n) => (
                <button
                  class="msnp-tree-row mono"
                  classList={{ selected: sel()?.rel === n.rel, folder: n.dir }}
                  style={{ "padding-left": `${8 + n.depth * 16}px` }}
                  title={n.dir ? t(isCollapsed(n.rel) ? "펼치기" : "접기") : undefined}
                  onClick={() => {
                    pick(n);
                    if (n.dir) toggleFold(n.rel); // 폴더 클릭 = 선택 + 접기 토글 (탐색기 관례)
                  }}
                  onContextMenu={(e) => {
                    if (!isTauri() || !ws()) return;
                    e.preventDefault();
                    setRowMenu({ x: e.clientX, y: e.clientY, rel: n.rel });
                  }}
                >
                  <Icon
                    class="msnp-tree-icon"
                    size={12}
                    name={n.dir ? (isCollapsed(n.rel) ? "folder" : "folder-open") : n.name.endsWith(".json") ? "braces" : "file-text"}
                  />
                  {n.name}
                  {/* 상한에 가려진 폴더 (B15) — 빈 폴더처럼 보이면 "여기 그 파일 없다"로 읽힌다 */}
                  <Show when={n.truncated}>
                    <span class="msnp-tree-cut" title={t("상한에 걸려 이 폴더 안은 읽지 않았습니다")}>
                      {"…"}
                    </span>
                  </Show>
                </button>
              )}
            </For>
            <Show when={tree().length === 0}>
              <div class="muted" style={{ padding: "8px", "font-size": "11px" }}>
                {/* 읽기 실패 · 검색어 때문에 빔 · 원래 없음을 가른다 (B215 · P84) */}
                <Show
                  when={query().trim()}
                  fallback={t(
                    treeFailed()
                      ? "파일 트리를 읽지 못했습니다 — ⟳로 다시 시도하세요"
                      : isTauri()
                        ? "파일이 없거나 워크스페이스가 없습니다"
                        : "검색 결과 없음",
                  )}
                >
                  {tf("“{q}”에 맞는 항목이 없습니다", { q: query().trim() })}{" "}
                  <button class="btn ghost" style={{ padding: "1px 6px" }} onClick={() => setQuery("")}>
                    {t("검색 지우기")}
                  </button>
                </Show>
              </div>
            </Show>
            {/* 목록의 끝이 폴더의 끝이 아닐 수 있다 (B15) — 상한을 숨기지 않는다 */}
            <Show when={fsResult()?.truncated && !query().trim()}>
              <div class="msnp-tree-note mono muted">
                {tf("{n}개 상한에서 멈췄습니다 — 이 아래로 더 있습니다", { n: fsResult()?.maxEntries ?? 0 })}
              </div>
            </Show>
          </div>
        </div>

        <div class="msnp-preview card inset">
          <div class="msnp-preview-head">
            <div class="mono msnp-preview-name" title={sel()?.rel}>
              {sel()?.rel ?? t("파일을 선택하세요")}
              <Show when={editing() !== undefined}>
                <span class="st-waiting"> · {t("편집 중")}{dirty() ? " *" : ""}</span>
              </Show>
            </div>
            <div style={{ display: "flex", gap: "4px" }}>
              <Show when={isTauri() && sel() && !sel()!.dir && editing() === undefined}>
                <button class="btn ghost" title={t("원문 편집 (1MB 상한)")} style={{ padding: "2px 6px" }} onClick={() => void startEdit()}>
                  {t("편집")}
                </button>
              </Show>
              <Show when={editing() !== undefined}>
                <button class="btn primary" style={{ padding: "2px 8px" }} onClick={() => void saveEdit()}>
                  {t("저장")}
                </button>
                <Show when={stale()}>
                  <button class="btn ghost danger" style={{ padding: "2px 6px" }} onClick={() => setAskOverwrite(true)}>
                    {t("덮어쓰기")}
                  </button>
                  <button class="btn ghost" style={{ padding: "2px 6px" }} onClick={() => void copyEdit()}>
                    {t("내 편집 복사")}
                  </button>
                </Show>
                <button class="btn ghost" style={{ padding: "2px 6px" }} onClick={cancelEdit}>
                  {t("취소")}
                </button>
              </Show>
              <button class="btn ghost" title={t("트리 새로 읽기")} style={{ padding: "2px 6px" }} onClick={() => void loadTree()}>
                ⟳
              </button>
            </div>
          </div>

          <Show
            when={editing() !== undefined}
            fallback={
              <Show
                when={missionOf(sel()?.rel)}
                fallback={
                  <Show
                    when={preview() !== undefined}
                    fallback={
                      <div class="muted" style={{ padding: "14px 10px", "font-size": "11px" }}>
                        {t(
                          sel() && !sel()!.dir
                            ? "미리보기를 불러올 수 없습니다 (바이너리 또는 읽기 실패)"
                            : sel()?.dir
                              ? "폴더 선택됨 — +파일/+폴더는 이 안에 만들어집니다"
                              : "파일을 선택하면 원문이 표시됩니다. 임무 파일(.eqmux/missions/*.md)은 구조화되어 보입니다.",
                        )}
                      </div>
                    }
                  >
                    <pre
                      class="mono"
                      style={{
                        "font-size": "11px",
                        "white-space": "pre-wrap",
                        padding: "10px",
                        margin: 0,
                        "overflow-y": "auto",
                        "max-height": "100%",
                      }}
                    >
                      {preview()}
                    </pre>
                  </Show>
                }
              >
                {(m) => (
                  <div class="msnp-doc">
                    <div class="msnp-source-notice mono">✓ {t("파일이 원본입니다")}</div>
                    <div class="msnp-frontmatter mono">
                      <div class="kv">
                        <span class="k">{t("상태")}</span>
                        <span class="v st-waiting">{m().status}</span>
                      </div>
                      <div class="kv">
                        <span class="k">{t("브랜치")}</span>
                        <span class="v">{m().branch ?? "—"}</span>
                      </div>
                      <div class="kv">
                        <span class="k">{t("배정")}</span>
                        <span class="v">{m().assigned.length > 0 ? m().assigned.map(personaName).join(", ") : "—"}</span>
                      </div>
                    </div>
                    <div class="msnp-md">
                      <div class="msnp-md-h1"># {m().name}</div>
                      <div class="msnp-md-h2">{t("목표")}</div>
                      <div class="msnp-md-p">{m().goal || "—"}</div>
                      <Show when={m().outputs.length > 0}>
                        {/* 체크는 파일의 `- [x]` 줄이 원본이다 — 앱 안 토글은 없고, 파일을 고치면 감시가 다시 읽는다 */}
                        <div class="msnp-md-h2">
                          {tf("산출물 · {done}/{total} 체크", {
                            done: (m().outputsDone ?? []).filter(Boolean).length,
                            total: m().outputs.length,
                          })}
                        </div>
                        <For each={m().outputs}>
                          {(o, i) => (
                            <div class="msnp-md-p mono">
                              {m().outputsDone?.[i()] ? "☑" : "☐"} {o}
                            </div>
                          )}
                        </For>
                      </Show>
                    </div>
                  </div>
                )}
              </Show>
            }
          >
            {/* CodeMirror 6 (textarea의 후신) — 구문 강조·줄 번호·검색(Ctrl+F)·되돌리기.
                저장 배관(1MB 상한 · mtime 충돌)은 그대로 saveEdit가 소유한다 */}
            <CodeEditor
              value={editing()!}
              fileName={sel()?.name ?? ""}
              onChange={(text) => {
                setEditing(text);
                setDirty(true);
              }}
              onSave={() => void saveEdit()}
            />
          </Show>
        </div>
      </div>

      <div class="msnp-footer">
        <div>
          <div class="mono" style={{ "font-size": "10px", color: "var(--eq-green)" }}>
            {t(isTauri() ? "실측 · 탭을 볼 때와 ⟳로 새로 읽음" : "WATCHING · .eqmux/ (목)")}
          </div>
          <div class="muted" style={{ "font-size": "10px" }}>
            {t("파일 우선 · 삭제는 휴지통 · .git 불가침")}
          </div>
        </div>
        <div style={{ display: "flex", gap: "6px" }} hidden={!!props.root}>
          {/* 임무 팝업 열기 — 팝업은 이제 임무만 그린다 (0.6 결정 21).
              워크스페이스 문맥이 있을 때만 — 없으면 toggleExplorer가 파일 패널로 착지한다 */}
          <button class="btn" disabled={!scopeWorkspace()} onClick={() => toggleExplorer("missions")}>
            {t("임무 관리")}
          </button>
          <button
            class="btn primary"
            disabled={!briefFile()}
            title={briefFile() ? undefined : t("임무 파일(.eqmux/missions/*.md)을 고르면 전달할 수 있습니다")}
            onClick={() => void sendBrief()}
          >
            {t("브리프 전달")}
          </button>
        </div>
      </div>
      {/* body로 띄운다 — 다른 탭을 보는 중이면 이 탭은 display:none이라 확인창도 함께 숨는다 (워크스페이스 전환) */}
      <Show when={askDrop()}>
        {(go) => (
          <Portal>
            <ConfirmDialog
              danger
              title={t("저장하지 않은 편집이 있습니다")}
              body={t("버리면 고친 내용이 사라집니다. 남기려면 [계속 편집]을 누르고 [저장]하세요.")}
              info={[sel()?.rel ?? ""]}
              confirmLabel={t("변경 버리기")}
              cancelLabel={t("계속 편집")}
              onConfirm={() => {
                const g = go();
                setAskDrop(undefined);
                g();
              }}
              onCancel={() => setAskDrop(undefined)}
            />
          </Portal>
        )}
      </Show>
      <Show when={askOverwrite()}>
        <Portal>
          <ConfirmDialog
            danger
            title={t("밖에서 바뀐 파일 덮어쓰기")}
            body={t("디스크의 지금 내용을 내 편집으로 바꿉니다. 밖에서 고친 내용은 사라집니다.")}
            info={[sel()?.rel ?? ""]}
            confirmLabel={t("덮어쓰기")}
            onConfirm={() => {
              setAskOverwrite(false);
              void saveEdit(true);
            }}
            onCancel={() => setAskOverwrite(false)}
          />
        </Portal>
      </Show>
    </div>
  );
}
