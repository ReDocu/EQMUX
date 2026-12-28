// 역할 라이브러리 (화면 #7) — 직무 / 페르소나 목록 · 편집 (FR-E-28: 생성·편집·복제·삭제).
// 직무=책임, 페르소나=판단 성향 (P1 분리). 전역 라이브러리 + 워크스페이스 오버라이드 (P2).
// Tauri에서는 앱데이터 jobs/*.md·personas/*.md 실파일이 원본이다 (FR-E-20~23).
import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import {
  addPersonaFile,
  createCharacterFile,
  deleteCharacterFile,
  deletePersonaFile,
  libNameError,
  listMergedLibrary,
  readCharacterFile,
  revealPersonasDir,
  saveCharacterFile,
  saveJobFile,
  savePersonaFile,
  setPortrait,
} from "../backend/library";
import type { LibSource, MergedLibrary } from "../backend/library";
import { backend } from "../backend/mock";
import { isTauri, revealPath } from "../backend/pty";
import { fsDelete, fsRead } from "../backend/panels";
import { t, tf } from "../i18n";
import { fileManagerName, jobName as labelJob } from "../labels";
import { memoryRel, nudgeRoleReload, nudgeTeamReload, saveRoleFile } from "../backend/roles";
import { resaveTeams } from "../backend/team";
import { fileChangeTick } from "../backend/watch";
import { guardOverlay, setOverlay, tick } from "../state";
import { ConfirmDialog, FieldHint, KV, notify } from "../components/ui";
import { JOB_META, jobMeta, TITLE_SUGGEST } from "../jobs";
import { ALLOW_ISSUE_TEXT, allowCommandIssue, cleanTitle, parseAllowCommands, personaLevel, personaProfile, personaTagline, TITLE_MAX } from "../types";
import type { Job, Persona, PersonaLevel, Workspace } from "../types";
import { Icon } from "../components/icons";
import { PersonaAvatar } from "../components/PersonaAvatar";

// 색 팔레트 = 직무 8색 (jobs.ts JOB_META와 1:1) — 점 안 글자는 직무 이름 앞글자
const JOB_PALETTE: { color: Persona["color"]; letter: string; job: string }[] = [
  { color: "blue", letter: "리", job: "리드" },
  { color: "cyan", letter: "기", job: "기획" },
  { color: "purple", letter: "개", job: "개발" },
  { color: "pink", letter: "디", job: "디자인" },
  { color: "green", letter: "Q", job: "QA" },
  { color: "red", letter: "버", job: "디버거" }, // '디'는 디자인 — 둘이 같은 글자였다 (U170)
  { color: "slate", letter: "문", job: "문서" },
  { color: "orange", letter: "릴", job: "릴리즈" },
];
const HINT_BUDGET = 10; // P3 — 페르소나 본문 5~10줄, 초과 시 경고 (FR-E-24)
const CHAR_BUDGET = 3; // 중간 단계 — 말투·성격 각 3줄 권장, 긴 캐릭터 묘사는 토큰만 먹는다 (P3와 같은 태도)
const TONE_PRESETS = ["간결한 존댓말", "친근한 반말", "차분한 설명형", "건조한 보고체"];
const LEVEL_NAME: Record<"basic" | "mid" | "adv", string> = { basic: "기본", mid: "중급", adv: "고급" };

/** 직무 열 순서 — 로스터 순서(jobs.ts JOB_META)를 따른다. 파일 읽는 순서는 OS마다 다르다 */
const jobRank = (id: string) => {
  const i = Object.keys(JOB_META).indexOf(id);
  return i < 0 ? 99 : i;
};

type SJob = Job & { source?: LibSource };
type SPersona = Persona & { source?: LibSource };

// C5 모델 이름 — W2가 cmd.exe 때문에 이 범위 밖 글자가 든 값은 버리므로 입력에서부터 거른다 (값이 그대로면 Solid가 다시 안 그리므로 입력 칸에도 직접 쓴다)
const modelChars = (v: string) => v.replace(/[^A-Za-z0-9._\-:/[\]]/g, "");

export function RoleLibrary() {
  // ── 스코프 (FR-E-21, M30) — 전역 / 워크스페이스 병합. 병합에서 같은 id는 ws가 이긴다 (P2) ──
  // 스코프 칩 UI는 제거됨 — 항상 전역 보기. 병합 로직은 남겨둔다 (되살릴 때 UI만 붙이면 됨)
  const [scopeWs] = createSignal<Workspace | undefined>(undefined);
  const [mergedLib, setMergedLib] = createSignal<MergedLibrary | undefined>(undefined);
  let scopeReq = 0; // 스코프 빠른 전환 시 이전 워크스페이스의 늦은 병합 응답이 덮지 않게
  const loadScope = async (ws: Workspace) => {
    const req = ++scopeReq;
    const merged = await listMergedLibrary(ws.path);
    if (req === scopeReq) setMergedLib(merged);
  };
  /** 전역 CRUD 뒤 — 스코프 중이면 병합본도 따라잡는다 */
  const reloadScope = () => {
    const ws = scopeWs();
    if (ws) void loadScope(ws);
  };
  // 외부 편집 감지 (FR-E-73) — .eqmux/jobs·personas가 밖에서 바뀌면 병합 뷰를 재실측한다
  createEffect(on(fileChangeTick, reloadScope, { defer: true }));

  const jobs = (): SJob[] => {
    tick();
    const m = scopeWs() && mergedLib();
    return m ? m.jobs : backend.listJobs();
  };
  const personas = (): SPersona[] => {
    tick();
    const m = scopeWs() && mergedLib();
    return m ? m.personas : backend.listPersonas();
  };
  const [selId, setSelId] = createSignal<string | undefined>(undefined);
  const [saved, setSaved] = createSignal(false);
  const sel = () => personas().find((p) => p.id === selId());
  // 오버라이드 항목은 여기서 편집하지 않는다 — 원본이 .eqmux 파일이고 편집 커맨드는 전역에 쓴다 (FR-E-28)
  const selIsWs = () => sel()?.source === "ws";
  const [draftName, setDraftName] = createSignal("");
  const [draftColor, setDraftColor] = createSignal<Persona["color"]>("blue");
  const [draftJob, setDraftJob] = createSignal(""); // 기본 직무 — 역할 부여가 따라간다. "" = 미지정
  const [draftTitle, setDraftTitle] = createSignal(""); // 직함 (0.5) — "" = 직함 없음
  const [draftRemind, setDraftRemind] = createSignal(false); // 매 턴 캐릭터 상기 (0.6 §15-3)
  const [draftModel, setDraftModel] = createSignal(""); // 모델 (0.6 §3) — "" = 직무 → 엔진 기본
  // 캐릭터 기억 (0.6 §15-4) — 워크스페이스마다 .eqmux/memory/<id>.md. 파일이 있는 워크스페이스만 보인다
  const [memories, setMemories] = createSignal<{ ws: Workspace; lines: number }[]>([]);
  const [askClear, setAskClear] = createSignal<Workspace | undefined>(undefined);
  const loadMemories = async (id: string) => {
    if (!isTauri()) return setMemories([]);
    const wss = backend.listWorkspaces().filter((w) => !w.pathMissing);
    const found = await Promise.all(
      wss.map((ws) =>
        fsRead(ws.path, memoryRel(id)).then(
          (c) => ({ ws, lines: c.text.split("\n").filter((l) => l.trim()).length }),
          () => undefined,
        ),
      ),
    );
    if (selId() === id) setMemories(found.filter((m) => m !== undefined));
  };
  // ── 단계별 독립 프로필 3벌 — 단계 전환은 편집 대상 교체일 뿐, 다른 단계 값은 그대로 남는다 ──
  type DraftProfile = { hint: string; tone: string; personality: string; examples: string };
  const emptyProf = (): DraftProfile => ({ hint: "", tone: "", personality: "", examples: "" });
  const profileOf = (p: Persona, lvl: PersonaLevel): DraftProfile => {
    const src = personaProfile(p, lvl);
    return { hint: src.hint ?? "", tone: src.tone ?? "", personality: src.personality ?? "", examples: src.examples ?? "" };
  };
  const [draftProfiles, setDraftProfiles] = createSignal<Record<PersonaLevel, DraftProfile>>({
    basic: emptyProf(),
    mid: emptyProf(),
    adv: emptyProf(),
  });
  const [editLevel, setEditLevel] = createSignal<PersonaLevel>("basic");
  const prof = () => draftProfiles()[editLevel()];
  const setProf = (patch: Partial<DraftProfile>) =>
    setDraftProfiles({ ...draftProfiles(), [editLevel()]: { ...prof(), ...patch } });

  // 편집을 시작한 시점의 파일 상태를 여기서 붙잡는다 (P-7 · B41) — 저장 버튼이 라이브 목록에서
  // 다시 읽으면, CONFLICT 뒤 새로고침이 mtime까지 최신으로 갈아끼워 두 번째 저장이 통과한다.
  // 그러면 안내 문구대로 다시 누른 사용자가 남의 편집을 흔적 없이 덮는다. 캐릭터 시트와 같은 계약.
  const [editMtime, setEditMtime] = createSignal<number | undefined>(undefined);
  const select = (p: SPersona) => {
    setSelJobId(undefined);
    setSelId(p.id);
    setEditMtime(p.mtimeMs);
    setDraftName(p.name);
    setDraftColor(p.color);
    setDraftJob(p.job ?? "");
    setDraftTitle(p.title ?? "");
    setDraftRemind(!!p.remind);
    setDraftModel(p.model ?? "");
    void loadMemories(p.id);
    setDraftProfiles({ basic: profileOf(p, "basic"), mid: profileOf(p, "mid"), adv: profileOf(p, "adv") });
    setEditLevel(personaLevel(p));
    setPersonaBase(personaKey());
    setSaved(false);
    setSaveErr(undefined);
    closeSheet();
  };
  // 편집 여부 (B95 · U57) — 고른/저장한 시점의 draft와 다르면 dirty. '저장됨 ✓'과 이탈 확인이 이 값을 본다
  const personaKey = () => JSON.stringify([draftName(), draftColor(), draftJob(), draftTitle(), draftProfiles(), editLevel(), draftRemind(), draftModel()]);
  const [personaBase, setPersonaBase] = createSignal("");
  const personaDirty = () => !!sel() && !selIsWs() && personaKey() !== personaBase();
  const nameErr = () => (sel() ? libNameError(draftName(), sel()!.id, personas()) : undefined);

  const [saveErr, setSaveErr] = createSignal<string | undefined>(undefined);
  const save = async () => {
    const p = sel();
    if (!p || selIsWs() || nameErr()) return;
    const d = draftProfiles();
    const active = d[editLevel()];
    // mtimeMs — 편집을 시작한 시점의 파일 상태 (P-7). 그 사이 밖에서 바뀌면 저장이 거부된다
    const err = await savePersonaFile({
      id: p.id,
      name: draftName().trim(),
      level: editLevel(), // 활성 단계 — 어느 프로필이 표시·주입되는지
      basic: d.basic,
      mid: d.mid,
      adv: d.adv,
      hint: active.hint, // 활성 사본 — 브라우저 목 표시용 (Tauri는 재실측이 다시 채운다)
      tone: active.tone,
      personality: active.personality,
      color: draftColor(),
      job: draftJob(),
      title: draftTitle().trim() || undefined,
      remind: draftRemind(),
      model: draftModel().trim(),
      mtimeMs: editMtime(),
    });
    setSaveErr(err ?? undefined);
    // 상기를 켜고 껐다 — 역할 파일의 remind: 줄만 다시 만든다. 훅이 매 프롬프트마다 파일을 다시 읽으니
    // '다시 읽기' 안내도 재시작도 필요 없다 (§15-3 반영 시점)
    // 모델은 스폰 인자라 다음 기동부터 — 역할 파일만 다시 쓴다
    if (!err && (!!p.remind !== draftRemind() || (p.model ?? "") !== draftModel().trim())) resaveTeams();
    // 직함이 바뀌었다 — 역할 파일은 팀 동기화(500ms 디바운스)가 다시 만든다. 그 페르소나가 있는
    // 워크스페이스의 살아 있는 팀원 모두에게 '다시 읽기' 한 줄 (팀 관계 표도 바뀌므로). 재시작 없음
    if (!err && (p.title ?? "").trim() !== draftTitle().trim()) {
      resaveTeams();
      nudgeTeamReload(backend.listSessions().filter((x) => x.personaId === p.id).map((x) => x.workspaceId));
    }
    reloadScope();
    if (!err) {
      setEditMtime(personas().find((x) => x.id === p.id)?.mtimeMs);
      setPersonaBase(personaKey());
    }
    setSaved(!err);
  };

  const lineCount = (s: string) => s.split("\n").filter((l) => l.trim()).length;
  const hintLines = () => lineCount(prof().hint);

  // ── 고급 캐릭터 시트 (3단계) — 파일이 원본, 존재가 곧 고급. 편집은 앱 내 텍스트영역 + mtime 충돌 ──
  const [sheetOpen, setSheetOpen] = createSignal(false);
  const [sheetText, setSheetText] = createSignal("");
  const [sheetMtime, setSheetMtime] = createSignal<number | undefined>(undefined);
  const [sheetErr, setSheetErr] = createSignal<string | undefined>(undefined);
  const [sheetSaved, setSheetSaved] = createSignal(false);
  const [sheetBase, setSheetBase] = createSignal("");
  const sheetDirty = () => sheetOpen() && sheetText() !== sheetBase();
  const closeSheet = () => {
    setSheetOpen(false);
    setSheetText("");
    setSheetMtime(undefined);
    setSheetErr(undefined);
    setSheetSaved(false);
  };
  const openSheet = async (id: string) => {
    const sheet = await readCharacterFile(id);
    if (!sheet) return;
    setSheetText(sheet.content);
    setSheetBase(sheet.content);
    setSheetMtime(sheet.mtimeMs);
    setSheetSaved(false);
    setSheetErr(undefined);
    setSheetOpen(true);
  };
  /** 시트 갱신을 캐스팅된 살아있는 세션에 알린다 — 역할 파일 재합성 + 넛지 (FR-E-44 재사용) */
  const nudgeCastSessions = (personaId: string) => {
    for (const s of backend.listSessions().filter((x) => x.personaId === personaId)) {
      void saveRoleFile(s.id).then((path) => {
        if (path) nudgeRoleReload(s.id, path);
      });
    }
  };
  const promoteToSheet = async () => {
    const p = sel();
    if (!p || selIsWs()) return;
    await createCharacterFile(p.id, draftName() || p.name);
    reloadScope();
    await openSheet(p.id);
  };
  const saveSheet = async () => {
    const id = selId();
    if (!id) return;
    const err = await saveCharacterFile(id, sheetText(), sheetMtime());
    setSheetErr(err ?? undefined);
    if (!err) {
      // 다음 편집을 위한 mtime 재실측 + 살아있는 캐스팅 세션에 "다시 읽어라"
      const fresh = await readCharacterFile(id);
      setSheetMtime(fresh?.mtimeMs);
      setSheetBase(sheetText());
      nudgeCastSessions(id);
      reloadScope();
    }
    setSheetSaved(!err);
  };
  const demoteSheet = async () => {
    const id = selId();
    if (!id || selIsWs()) return;
    const err = await deleteCharacterFile(id);
    setSaveErr(err ?? undefined); // 실패를 삼키지 않는다 (B96)
    reloadScope();
    if (!err) closeSheet();
  };

  // ── 3단계 생성 플로우 — 고른 단계가 명시 상태로 저장되고, 편집창 선택기로 언제든 바꾼다 ──
  const [addOpen, setAddOpen] = createSignal(false);
  const addWithLevel = async (level: "basic" | "mid" | "adv") => {
    setAddOpen(false);
    const id = await addPersonaFile(level);
    if (level === "adv" && id) await createCharacterFile(id, "새 페르소나");
    reloadScope();
    if (!id) return; // 브라우저 목 — 목록 갱신만
    const p = backend.listPersonas().find((x) => x.id === id);
    if (!p) return;
    select(p); // 저장된 명시 level대로 폼이 열린다
    if (level === "adv") await openSheet(id);
  };
  // 캐스팅된 페르소나는 삭제를 막는다 — 역할 파일 합성이 이 항목을 참조한다
  const inUse = () => backend.listSessions().some((s) => s.personaId === selId());
  const remove = async () => {
    const id = selId();
    if (!id || inUse() || selIsWs()) return;
    const err = await deletePersonaFile(id);
    setSaveErr(err ?? undefined);
    reloadScope();
    if (!err) setSelId(undefined);
  };
  // 파일 삭제 확인 (B96 · U57) — 사람이 쓴 원고라 한 번 더 묻는다. 앱 안에 휴지통이 없다
  const [askDelete, setAskDelete] = createSignal<"persona" | "sheet" | undefined>(undefined);
  // 이탈 확인 (U57) — 저장 안 한 편집이 있으면 다른 항목으로 가기 전에 묻는다
  const [leave, setLeave] = createSignal<(() => void) | undefined>(undefined);
  const guard = (go: () => void, dirty = personaDirty() || jobDirty() || sheetDirty()) => (dirty ? setLeave(() => go) : go());
  // 팝업 닫기도 같은 이탈 확인을 거친다 (B225) — ESC·[닫기]·앱 바 도구·화면 이동이 모두 setOverlay로 온다.
  // [버리고 이동]이면 가드를 풀고 가려던 팝업으로 간다(닫기면 닫기만). 화면 이동은 팝업만 닫고, 이동은 다시 누른다
  let leaving = false;
  onCleanup(
    guardOverlay((next) => {
      if (leaving || !(personaDirty() || jobDirty() || sheetDirty())) return false;
      setLeave(() => () => {
        leaving = true;
        setOverlay(next);
      });
      return true;
    }),
  );

  // ── 직무 편집 (FR-E-28) — 권한은 곧 실행 플래그의 원천이라 편집 화면에서도 정직하게 보여준다 ──
  const [selJobId, setSelJobId] = createSignal<string | undefined>(undefined);
  const selJob = () => jobs().find((j) => j.id === selJobId());
  const selJobIsWs = () => selJob()?.source === "ws";
  const [jobSaved, setJobSaved] = createSignal(false);
  const [jDraft, setJDraft] = createSignal({
    name: "",
    write: false,
    commit: false,
    push: false,
    responsibility: "",
    forbidden: "",
    model: "",
    owns: "",
    allow: "", // 묻지 않고 돌릴 명령 (구현 요청 B 5번) — 쉼표 · 줄바꿈으로 가른 글
  });

  const [jobMtime, setJobMtime] = createSignal<number | undefined>(undefined); // B41 — 편집 시작 시점 고정
  const [jobBase, setJobBase] = createSignal("");
  const jobDirty = () => !!selJob() && !selJobIsWs() && JSON.stringify(jDraft()) !== jobBase();
  const jobNameErr = () => (selJob() ? libNameError(jDraft().name, selJob()!.id, jobs()) : undefined);
  // 묻지 않고 돌릴 명령의 문제 (구현 요청 B 5번 · 사용자 결정 2026-12-24) — 하나라도 있으면 저장하지 않는다
  // (몰래 걸러 저장하면 적은 것과 실린 것이 달라진다)
  const allowIssues = () =>
    parseAllowCommands(jDraft().allow).flatMap((c) => {
      const why = allowCommandIssue(c);
      return why ? [{ cmd: c, why }] : [];
    });
  const ALLOW_PRESETS = ["npm test", "pnpm test", "cargo test", "go test", "pytest"];
  const toggleAllowPreset = (c: string) => {
    const cur = parseAllowCommands(jDraft().allow);
    const next = cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c];
    setJDraft({ ...jDraft(), allow: next.join(", ") });
  };
  const selectJob = (j: SJob) => {
    setSelId(undefined);
    setSelJobId(j.id);
    setJobMtime(j.mtimeMs);
    setJDraft({
      name: j.name,
      write: j.permissions.write,
      commit: j.permissions.commit,
      push: j.permissions.push,
      responsibility: j.responsibility,
      forbidden: j.forbidden,
      model: j.model ?? "",
      owns: j.owns ?? "",
      allow: (j.allowCommands ?? []).join(", "),
    });
    setJobBase(JSON.stringify(jDraft()));
    setJobSaved(false);
    setJobSaveErr(undefined);
  };

  const [jobSaveErr, setJobSaveErr] = createSignal<string | undefined>(undefined);
  const saveJob = async () => {
    const j = selJob();
    if (!j || selJobIsWs() || jobNameErr() || allowIssues().length) return;
    const d = jDraft();
    const err = await saveJobFile({
      id: j.id,
      name: d.name.trim(),
      permissions: { write: d.write, commit: d.commit, push: d.push },
      responsibility: d.responsibility,
      forbidden: d.forbidden,
      model: d.model.trim(),
      owns: d.owns.trim(),
      allowCommands: parseAllowCommands(d.allow),
      mtimeMs: jobMtime(), // 편집 시작 시점의 파일 상태 (P-7 · B41)
    });
    setJobSaveErr(err ?? undefined);
    if (!err && ((j.model ?? "") !== d.model.trim() || (j.owns ?? "") !== d.owns.trim())) resaveTeams(); // 모델 · 담당 경로 — 역할 파일 frontmatter 갱신
    reloadScope();
    if (!err) {
      setJobMtime(jobs().find((x) => x.id === j.id)?.mtimeMs);
      setJobBase(JSON.stringify(jDraft()));
    }
    setJobSaved(!err);
  };

  // 직무는 8종 고정 로스터 — 추가·복제·삭제 없음. 문구·권한 편집만 가능하고,
  // 파일을 밖에서 지워도 다음 부팅 시드가 기본값으로 되살린다 (library.rs fixed_jobs).

  // 직함을 바꿔 저장하면 다시 만드는 범위 (0.5 시안 dwiBK 하단 안내) — 그 페르소나의 세션 · 같은 워크스페이스 팀원
  const titleImpact = () => {
    const p = sel();
    if (!p || (p.title ?? "").trim() === draftTitle().trim()) return undefined;
    const mine = backend.listSessions().filter((s) => s.personaId === p.id);
    const wss = new Set(mine.map((s) => s.workspaceId));
    const mates = backend.listSessions().filter((s) => wss.has(s.workspaceId) && s.personaId && s.personaId !== p.id);
    return { name: draftName() || p.name, n: mine.length, m: mates.length };
  };
  const jobName = (id: string) => labelJob(jobs().find((j) => j.id === id), id);

  return (
    <div class="screen">
      <div class="screen-head">
        <div>
          <h1>{t("역할 라이브러리")}</h1>
          <div class="sub mono">{t("직무는 8종 고정입니다. 세분화는 직함으로 하고, 직함은 권한 · 책임 · 금지를 바꾸지 않습니다")}</div>
        </div>
        <div style={{ display: "flex", gap: "8px", "align-items": "center", "flex-wrap": "wrap" }}>
          {/* 3단계 생성 — 단계는 폼 깊이 선택일 뿐, 저장 상태가 아니다 (채워진 내용이 단계를 정한다) */}
          <Show
            when={addOpen()}
            fallback={
              <button class="btn primary" title={t("전역 라이브러리에 추가 — 단계를 고릅니다")} onClick={() => setAddOpen(true)}>
                {t("새 페르소나")}
              </button>
            }
          >
            <span class="eyebrow">{t("단계")}</span>
            <button class="btn" title={t("이름 · 색 · 판단 성향")} onClick={() => guard(() => void addWithLevel("basic"))}>
              {t("기본")}
            </button>
            <button class="btn" title={t("+ 말투 · 성격 옵션")} onClick={() => guard(() => void addWithLevel("mid"))}>
              {t("중급")}
            </button>
            <button
              class="btn"
              title={t("+ 캐릭터 시트 (personas/<id>.character.md)")}
              disabled={!isTauri()}
              onClick={() => guard(() => void addWithLevel("adv"))}
            >
              {t("고급")}
            </button>
            <button class="btn ghost" aria-label={t("닫기")} onClick={() => setAddOpen(false)}>
              <Icon name="x" size={11} />
            </button>
          </Show>
        </div>
      </div>
      <div class="screen-body rl-body">
        {/* ── 직무 8종 — 고정 로스터. 선택하면 오른쪽에서 문구·권한을 편집한다 ── */}
        <div class="rl-col">
          <div class="rl-col-head">
            <span>{t("직무")}</span>
            <span class="mono muted">{jobs().length} FIXED</span>
          </div>
          <div class="rl-list">
            <For each={[...jobs()].sort((a, b) => jobRank(a.id) - jobRank(b.id))}>
              {(j) => (
                <button class="rl-row rl-job" classList={{ selected: selJobId() === j.id }} title={j.responsibility} onClick={() => guard(() => selectJob(j))}>
                  <span class="rl-job-name">{labelJob(j)}</span>
                  <Show when={j.source === "ws"}>
                    <span class="badge purple" title={t("워크스페이스 오버라이드 — .eqmux/jobs가 원본")}>
                      WS
                    </span>
                  </Show>
                  <span class="mono muted rl-job-count">{tf("추천 직함 {n}", { n: (TITLE_SUGGEST[j.id] ?? []).length })}</span>
                </button>
              )}
            </For>
          </div>
        </div>

        {/* ── 페르소나 — 이름 · 기본 직무 · 직함 ── */}
        <div class="rl-col">
          <div class="rl-col-head">
            <span>{t("페르소나")}</span>
            <span class="mono muted">personas/*.md</span>
          </div>
          <div class="rl-list">
            <For each={personas()}>
              {(p) => (
                <button class="rl-row rl-persona" classList={{ selected: selId() === p.id }} title={personaTagline(p)} onClick={() => guard(() => select(p))}>
                  <PersonaAvatar persona={p} class="rl-avatar" />
                  <span class="rl-persona-copy">
                    <span class="rl-persona-line">
                      <span class="rl-persona-name">{p.name}</span>
                      <Show when={p.job}>
                        <span class="muted rl-persona-job">{jobName(p.job!)}</span>
                      </Show>
                      <Show when={p.source === "ws"}>
                        <span class="badge purple" title={t("워크스페이스 오버라이드 — .eqmux/personas가 원본")}>
                          WS
                        </span>
                      </Show>
                      {/* 3단계 배지 — 명시 level 표시, 기본은 표기 없음 (목록 밀도 유지) */}
                      <Show when={personaLevel(p) === "mid"}>
                        <span class="badge green" title={t("중급 — 말투·성격까지 주입됩니다")}>
                          {t("중급")}
                        </span>
                      </Show>
                      <Show when={personaLevel(p) === "adv"}>
                        <span class="badge amber" title={`${t("고급 단계 — 캐릭터 시트:")} ${p.characterPath ?? ""}`}>
                          {t("고급")}
                        </span>
                      </Show>
                    </span>
                    <span class="rl-persona-title" classList={{ muted: !p.title }}>
                      {p.title || t("직함 없음")}
                    </span>
                  </span>
                </button>
              )}
            </For>
          </div>
        </div>

        <div class="rl-editor">
          <Show when={selJob()}>
            {(j) => (
              <>
                <div class="rl-scope mono">
                  JOB · {selJobIsWs() ? `.eqmux/jobs/${j().id}.md` : `jobs/${j().id}.md`} · {t("8종 고정 — 문구 · 권한만 편집")}
                </div>
                <div class="rl-name-row">
                  <span class="rl-big-name">{labelJob(j())}</span>
                  <span class={`badge ${jobMeta(j().id, j().name).color}`}>{jobMeta(j().id, j().name).badge}</span>
                </div>
                <div class="rl-field">
                  <label class="rl-label">
                    {t("이름")} · <span class="mono">id: {j().id}</span>
                  </label>
                  <input value={jDraft().name} onInput={(e) => setJDraft({ ...jDraft(), name: e.currentTarget.value })} />
                  <Show when={jobNameErr()}>
                    <span class="rl-hint st-waiting">{t(jobNameErr()!)}</span>
                  </Show>
                </div>
                <div class="rl-field">
                  <label class="rl-label">{t("모델 — 이 직무 세션의 기본 모델. 페르소나 모델이 우선, 비우면 엔진 기본. 다음 기동부터 적용")}</label>
                  <input class="mono" list="eq-model-suggest" placeholder="opus · sonnet · haiku" value={jDraft().model} onInput={(e) => setJDraft({ ...jDraft(), model: (e.currentTarget.value = modelChars(e.currentTarget.value)) })} />
                  <span class="rl-hint muted">{t("Codex 세션이면 Codex 모델 이름을 적습니다 (-m으로 넘어갑니다)")}</span>
                </div>
                <div class="rl-field">
                  <label class="rl-label">{t("담당 경로 — 이 직무가 맡는 파일. 밖을 고치면 알림이 뜹니다")}</label>
                  <input class="mono" placeholder="src/git/** docs/**" value={jDraft().owns} onInput={(e) => setJDraft({ ...jDraft(), owns: e.currentTarget.value })} />
                  <span class="rl-hint muted">{t("워크스페이스 기준 glob을 공백으로 나눠 적습니다. 비우면 검사하지 않습니다")}</span>
                </div>
                <div class="rl-field">
                  <label class="rl-label">{t("기본 권한 — 실행 플래그로 번역됩니다")}</label>
                  <div style={{ display: "flex", gap: "12px" }}>
                    <For
                      each={[
                        ["write", "write"],
                        ["commit", "commit"],
                        ["push", "push"],
                      ] as const}
                    >
                      {([key, label]) => (
                        <label class="mono" style={{ "font-size": "11px", display: "flex", gap: "4px", "align-items": "center", cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={jDraft()[key]}
                            onChange={(e) => setJDraft({ ...jDraft(), [key]: e.currentTarget.checked })}
                          />
                          {label}
                        </label>
                      )}
                    </For>
                  </div>
                </div>
                {/* 묻지 않고 돌릴 명령 (구현 요청 B 5번 · 사용자 결정 2026-12-24) — 옵트인, 기본은 빈 칸 = 지금처럼 매번 묻는다 */}
                <div class="rl-field">
                  <label class="rl-label">{t("묻지 않고 돌릴 명령 — 이 직무 세션에서 승인 없이 실행합니다. 다음 기동부터 적용")}</label>
                  <div class="title-chips">
                    <For each={ALLOW_PRESETS}>
                      {(c) => (
                        <button
                          class="eq-chip info title-chip mono"
                          classList={{ on: parseAllowCommands(jDraft().allow).includes(c) }}
                          onClick={() => toggleAllowPreset(c)}
                        >
                          {c}
                        </button>
                      )}
                    </For>
                  </div>
                  <input
                    class="mono"
                    placeholder="npm test, cargo test"
                    value={jDraft().allow}
                    onInput={(e) => setJDraft({ ...jDraft(), allow: e.currentTarget.value })}
                  />
                  <span class="rl-hint muted">
                    {t("쉼표로 나눠 적습니다. 적은 명령 뒤에 붙는 인자까지 묻지 않습니다. 비우면 지금처럼 매번 묻습니다. commit · push 금지가 늘 이깁니다")}
                  </span>
                  <For each={allowIssues()}>
                    {(x) => <span class="rl-hint st-waiting mono">{tf("{cmd} — {why}", { cmd: x.cmd, why: t(ALLOW_ISSUE_TEXT[x.why]) })}</span>}
                  </For>
                  <Show when={!jDraft().write && parseAllowCommands(jDraft().allow).length > 0 && !allowIssues().length}>
                    <span class="rl-hint st-waiting">{t("쓰기 금지 직무에서도 이 명령은 묻지 않고 돕니다 — 명령이 파일을 쓸 수 있습니다")}</span>
                  </Show>
                </div>
                <div class="rl-field">
                  <label class="rl-label">{t("책임")}</label>
                  <textarea
                    rows={2}
                    value={jDraft().responsibility}
                    onInput={(e) => setJDraft({ ...jDraft(), responsibility: e.currentTarget.value })}
                  />
                </div>
                <div class="rl-field">
                  <label class="rl-label">{t("금지")}</label>
                  <textarea
                    rows={2}
                    value={jDraft().forbidden}
                    onInput={(e) => setJDraft({ ...jDraft(), forbidden: e.currentTarget.value })}
                  />
                </div>
                <div class="rl-field">
                  <label class="rl-label">{tf("추천 직함 — 직무 '{job}'", { job: labelJob(j()) })}</label>
                  <div class="title-chips">
                    <For each={TITLE_SUGGEST[j().id] ?? []}>{(c) => <span class="eq-chip info title-chip">{t(c)}</span>}</For>
                  </div>
                </div>
                <div class="card inset" style={{ padding: "4px 10px" }}>
                  <KV k={t("원본")} v={t(selJobIsWs() ? ".eqmux/jobs/*.md (WS 오버라이드)" : "앱 데이터 jobs/*.md")} />
                  <KV k={t("구성")} v={t("8종 고정 — 문구·권한 편집만 가능, 지워도 부팅 시 부활")} />
                  <KV k={t("권한 반영")} v={t("캐스팅 세션은 재시작 때")} />
                </div>
                <Show when={selJobIsWs()}>
                  <div class="mono st-waiting" style={{ "font-size": "10px" }}>
                    {tf(
                      "오버라이드 항목 — 원본은 워크스페이스 .eqmux/jobs/{id}.md 파일입니다. 편집 커맨드는 전역에만 씁니다 — 파일을 직접 고치거나 {fm}에서 편집하세요",
                      { id: j().id, fm: fileManagerName() },
                    )}
                  </div>
                </Show>
                <Show when={jobSaveErr()}>
                  <div class="mono st-waiting" style={{ "font-size": "10px" }}>
                    {t(jobSaveErr() ?? "")}
                  </div>
                </Show>
                <div class="rl-actions">
                  <button class="btn primary" disabled={selJobIsWs() || !!jobNameErr() || allowIssues().length > 0} onClick={() => void saveJob()}>
                    {t(jobSaved() && !jobDirty() ? "저장됨 ✓" : "저장")}
                  </button>
                </div>
              </>
            )}
          </Show>
          <Show when={!selJob() && !sel()}>
            <div class="muted">{t("직무 또는 페르소나를 선택하면 편집합니다")}</div>
          </Show>
          <Show when={sel()}>
            <div class="rl-scope mono">
              PERSONA · {selIsWs() ? `.eqmux/personas/${sel()!.id}.md` : `personas/${sel()!.id}.md`} ·{" "}
              {t(selIsWs() ? "이 워크스페이스 전용" : "모든 워크스페이스 공용")}
            </div>
            <div class="rl-name-row">
              <span class="rl-big-name">{draftName() || sel()!.name}</span>
              <Show when={draftTitle().trim()}>
                <span class="muted rl-name-title">· {draftTitle().trim()}</span>
              </Show>
              <Show when={saved() && !personaDirty()}>
                <span class="rl-saved mono ok">{t("저장됨 ✓")}</span>
              </Show>
            </div>
            {/* 정체성 먼저 (U169) — 이름 · 색 → 기본 직무 · 직함 → 성향 · 단계 → 모델 · 매 턴 상기 · 기억 */}
            <div class="rl-field">
              <label class="rl-label">{t("이름 (세션 이름과 분리 가능)")}</label>
              <input value={draftName()} onInput={(e) => setDraftName(e.currentTarget.value)} />
              <Show when={nameErr()}>
                <span class="rl-hint st-waiting">{t(nameErr()!)}</span>
              </Show>
            </div>
            <div class="rl-field">
              <label class="rl-label">{t("색 — 직무 팔레트와 정렬 (점 글자 = 직무) · UI 표시 전용")}</label>
              <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap" }}>
                <For each={JOB_PALETTE}>
                  {(p) => (
                    <button
                      class={`persona-dot ${p.color}`}
                      title={`${t(p.job)} ${t("색")}`}
                      aria-label={`${t(p.job)} ${t("색")}`}
                      aria-pressed={draftColor() === p.color}
                      style={{ cursor: "pointer", outline: draftColor() === p.color ? "2px solid var(--eq-blue)" : "none" }}
                      onClick={() => setDraftColor(p.color)}
                    >
                      {p.letter}
                    </button>
                  )}
                </For>
              </div>
            </div>
            {/* 초상 (P66 · §15-4) — 파일 규약뿐이라 숨은 기능이었다. 자리와 폴더를 여기서 알린다 */}
            <div class="rl-field">
              <label class="rl-label">{t("초상")}</label>
              <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
                <PersonaAvatar persona={sel()!} class="rl-avatar" />
                <span class="rl-hint muted">
                  {tf("앱 데이터 personas 폴더에 {id}.png를 두면 이름 첫 글자 대신 그 그림을 씁니다 (4MB까지)", { id: sel()!.id })}
                </span>
                <Show when={isTauri()}>
                  {/* 고른 png를 그 자리로 복사한다 (P66) — 파일 규약을 몰라도 된다 */}
                  <button class="btn ghost" onClick={() => void setPortrait(sel()!.id).then((err) => err && notify(err))}>
                    {t("초상 고르기…")}
                  </button>
                  <Show when={sel()!.portraitMtimeMs}>
                    <button class="btn ghost" onClick={() => void setPortrait(sel()!.id, true).then((err) => err && notify(err))}>
                      {t("지우기")}
                    </button>
                  </Show>
                  <button class="btn ghost" onClick={() => void revealPersonasDir().then((err) => err && notify(err))}>
                    {t("폴더 열기")}
                  </button>
                </Show>
              </div>
            </div>
            <div class="rl-field rl-field-narrow">
              <label class="rl-label">{t("기본 직무")}</label>
              <select value={draftJob()} onChange={(e) => setDraftJob(e.currentTarget.value)}>
                <option value="">{t("미지정")}</option>
                <For each={jobs()}>{(j) => <option value={j.id}>{labelJob(j)}</option>}</For>
              </select>
              <span class="rl-hint">{t("역할 부여가 직무 선택 없이 이 값을 따릅니다 (미지정이면 부여 시 개발)")}</span>
            </div>
            {/* 직함 (0.5) — 직무의 권한·책임은 그대로, 맡는 영역만 이름으로 좁힌다. 칩은 입력 보조 */}
            <div class="rl-field">
              <label class="rl-label">{t("직함")}</label>
              <input
                value={draftTitle()}
                maxLength={TITLE_MAX}
                placeholder={t("예: 클라이언트 개발자")}
                onInput={(e) => setDraftTitle(cleanTitle(e.currentTarget.value))}
                onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
              />
              <FieldHint count={draftTitle().length} max={TITLE_MAX} />
              <span class="rl-hint">
                {tf("한 줄 · 24자까지. 직무 '{job}'의 책임 · 금지 · 권한은 그대로 두고 맡는 영역만 정합니다. 모든 워크스페이스의 이 페르소나에 쓰입니다", {
                  job: jobName(draftJob() || "dev"),
                })}
              </span>
            </div>
            <div class="rl-field">
              <label class="rl-label">
                {tf("추천 직함 — 직무 '{job}' · 누른 말이 그대로 직함이 됩니다", { job: jobName(draftJob() || "dev") })}
              </label>
              <div class="title-chips">
                <For each={TITLE_SUGGEST[draftJob() || "dev"] ?? []}>
                  {(c) => (
                    <button class="eq-chip info title-chip" classList={{ on: draftTitle() === t(c) }} onClick={() => setDraftTitle(cleanTitle(t(c)))}>
                      {t(c)}
                    </button>
                  )}
                </For>
              </div>
            </div>
            {/* ── 프로필 편집 — 단계마다 독립. 기본=성향만 · 중급=성향+말투+성격 · 고급=시트만 ── */}
            <Show when={editLevel() !== "adv"}>
              <div class="rl-field">
                <label class="rl-label">
                  {tf("판단 성향 ({lvl} 프로필) — 판단 우선순위 · 강조점 · 금기 · 예산 5~10줄", { lvl: t(LEVEL_NAME[editLevel()]) })}
                </label>
                <textarea rows={3} value={prof().hint} onInput={(e) => setProf({ hint: e.currentTarget.value })} />
                <Show when={hintLines() > HINT_BUDGET}>
                  <div class="mono st-waiting" style={{ "font-size": "11px" }}>
                    {tf("예산 초과 — {n}줄 / 권장 {max}줄. 성향 묘사는 토큰만 먹고 품질에 기여하지 않습니다", { n: hintLines(), max: HINT_BUDGET })}
                  </div>
                </Show>
              </div>
            </Show>
            <Show when={titleImpact()}>
              {(im) => (
                <div class="rl-impact">
                  <span class="launch-info">↻</span>
                  <span>
                    {tf(
                      "저장하면 {name}이(가) 들어간 세션 {n}개의 역할 파일과 팀원 {m}명의 팀 관계 표를 다시 만들고 '[EQ] 역할 갱신 — .eqmux/roles/<세션>.md 다시 읽기' 한 줄을 보냅니다. 재시작 배지는 뜨지 않습니다.",
                      { name: im().name, n: im().n, m: im().m },
                    )}
                  </span>
                </div>
              )}
            </Show>
            <div class="rl-divider" />
            {/* 단계 = 활성 프로필 선택 — 기본/중급/고급이 성향·말투·성격을 각자 한 벌씩 갖는다 */}
            <div class="rl-field">
              <label class="rl-label">
                {t("단계 — 단계마다 독립 프로필(성향·말투·성격). 전환해 각각 편집하고, 활성 단계만 주입됩니다 (저장 시 적용)")}
              </label>
              <div style={{ display: "flex", gap: "6px" }}>
                <For
                  each={
                    [
                      ["basic", "기본", "이름 · 판단 성향 · 색"],
                      ["mid", "중급", "+ 말투 · 성격"],
                      ["adv", "고급", "+ 캐릭터 시트"],
                    ] as const
                  }
                >
                  {([lvl, label, desc]) => (
                    <button class="btn" classList={{ primary: editLevel() === lvl }} title={t(desc)} onClick={() => setEditLevel(lvl)}>
                      {t(label)}
                    </button>
                  )}
                </For>
              </div>
            </div>
            {/* 말투·성격은 중급 전용 — 고급은 시트의 말투 규칙·성격 섹션이 담당한다 */}
            <Show when={editLevel() === "mid"}>
              <div class="rl-field">
                <label class="rl-label">
                  {tf("말투 ({lvl} 프로필) — 응답의 어조. 비우면 지시하지 않음", { lvl: t(LEVEL_NAME[editLevel()]) })}
                </label>
                <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap" }}>
                  <For each={TONE_PRESETS}>
                    {(tp) => (
                      <button
                        class="btn ghost"
                        classList={{ primary: prof().tone === tp }}
                        style={{ "font-size": "11px" }}
                        onClick={() => setProf({ tone: prof().tone === tp ? "" : tp })}
                      >
                        {t(tp)}
                      </button>
                    )}
                  </For>
                </div>
                <input
                  placeholder={t("예: 간결한 존댓말 · 결론부터 말한다")}
                  value={prof().tone}
                  onInput={(e) => setProf({ tone: e.currentTarget.value })}
                />
              </div>
              <div class="rl-field">
                <label class="rl-label">
                  {tf("성격 ({lvl} 프로필) — 행동 경향 1~{max}줄. 판단과 겹치면 판단 성향에", { lvl: t(LEVEL_NAME[editLevel()]), max: CHAR_BUDGET })}
                </label>
                <textarea
                  rows={2}
                  placeholder={t("예: 신중함 — 되돌릴 수 없는 결정을 늦춘다")}
                  value={prof().personality}
                  onInput={(e) => setProf({ personality: e.currentTarget.value })}
                />
                <Show when={lineCount(prof().tone) > CHAR_BUDGET || lineCount(prof().personality) > CHAR_BUDGET}>
                  <div class="mono st-waiting" style={{ "font-size": "11px" }}>
                    {tf("예산 — 말투·성격 각 {max}줄 권장. 긴 캐릭터 묘사는 토큰만 먹습니다", { max: CHAR_BUDGET })}
                  </div>
                </Show>
              </div>
              {/* 대사 예시 (0.6 §15-5) — 캐릭터 가이드가 말투 재현에 가장 효과가 크다고 한 칸. 비면 토큰 0 */}
              <div class="rl-field">
                <label class="rl-label">{t("대사 예시 (중급 프로필) — 상황 → 응답 2~3줄. 말투 재현에 가장 효과가 큽니다")}</label>
                <textarea
                  rows={3}
                  placeholder={t('예: - 빌드 실패 보고 → "어디가 막혔는지 같이 봅시다."')}
                  value={prof().examples}
                  onInput={(e) => setProf({ examples: e.currentTarget.value })}
                />
              </div>
            </Show>
            {/* ── 고급 — 캐릭터 시트가 페르소나의 전부다. Tauri 전용 (실파일이 원본) ── */}
            <Show when={editLevel() === "adv" && isTauri()}>
              <label class="rl-label">
                {t("캐릭터 시트 (고급 프로필) — 고급은 시트가 페르소나의 전부입니다. 정체성·성격·말투 규칙을 시트에 적으세요")}
              </label>
              <Show
                when={sel()!.characterPath}
                fallback={
                  <button
                    class="btn"
                    style={{ "align-self": "flex-start" }}
                    disabled={selIsWs()}
                    title={t("personas/<id>.character.md 템플릿 생성 — 이름·출처만 채워도 에이전트가 원전 지식으로 보완합니다")}
                    onClick={() => void promoteToSheet()}
                  >
                    {t("캐릭터 시트 생성")}
                  </button>
                }
              >
                <div class="card inset" style={{ padding: "8px 10px", display: "flex", "flex-direction": "column", gap: "6px" }}>
                  <div style={{ display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" }}>
                    <span class="badge amber">{t("고급")}</span>
                    <span style={{ "font-weight": 700, "font-size": "12px" }}>{sel()!.characterName ?? sel()!.name}</span>
                    <Show when={sel()!.characterSource}>
                      <span class="muted" style={{ "font-size": "11px" }}>{sel()!.characterSource}</span>
                    </Show>
                  </div>
                  <div class="mono muted" style={{ "font-size": "10px", "word-break": "break-all" }}>{sel()!.characterPath}</div>
                  <div style={{ display: "flex", gap: "6px" }}>
                    <Show
                      when={!sheetOpen()}
                      fallback={
                        <button class="btn" onClick={() => guard(closeSheet, sheetDirty())}>
                          {t("시트 닫기")}
                        </button>
                      }
                    >
                      <button
                        class="btn primary"
                        disabled={selIsWs()}
                        title={t(selIsWs() ? "오버라이드 시트는 .eqmux/personas 파일을 직접 편집하세요" : "앱 내 편집 — 저장 시 캐스팅 세션에 알립니다")}
                        onClick={() => void openSheet(sel()!.id)}
                      >
                        {t("시트 편집")}
                      </button>
                    </Show>
                    <button class="btn danger" disabled={selIsWs()} title={t("시트 파일 삭제 — 단계 설정(고급)은 유지됩니다")} onClick={() => setAskDelete("sheet")}>
                      {t("시트 삭제")}
                    </button>
                  </div>
                </div>
                <Show when={sheetOpen()}>
                  <textarea
                    rows={28}
                    class="mono"
                    style={{ "font-size": "12px", "line-height": 1.5, resize: "vertical" }}
                    value={sheetText()}
                    onInput={(e) => {
                      setSheetText(e.currentTarget.value);
                      setSheetSaved(false);
                    }}
                  />
                  <Show when={sheetErr()}>
                    <div class="mono st-waiting" style={{ "font-size": "10px" }}>
                      {t(sheetErr() ?? "")}
                    </div>
                  </Show>
                  <button class="btn primary" style={{ "align-self": "flex-start" }} onClick={() => void saveSheet()}>
                    {t(sheetSaved() ? "시트 저장됨 ✓ — 캐스팅 세션에 알림" : "시트 저장")}
                  </button>
                </Show>
              </Show>
            </Show>
            {/* 모델 (0.6 §3 · C5) — 직무 모델보다 우선. 스폰 인자라 다음 기동부터 */}
            <div class="rl-field">
              <label class="rl-label">{t("모델 — 비우면 직무 모델, 그것도 비면 엔진 기본. 다음 기동부터 적용")}</label>
              <input class="mono" list="eq-model-suggest" placeholder="opus · sonnet · haiku" value={draftModel()} onInput={(e) => setDraftModel((e.currentTarget.value = modelChars(e.currentTarget.value)))} />
            </div>
            {/* 매 턴 캐릭터 상기 (0.6 §15-3) — 단계와 무관. 꺼짐이 기본. Codex는 훅 출력을 실측하지 않아 내지 않는다 */}
            <div class="rl-field">
              <label style={{ display: "flex", gap: "6px", "align-items": "center", cursor: "pointer" }}>
                <input type="checkbox" checked={draftRemind()} onChange={(e) => setDraftRemind(e.currentTarget.checked)} />
                {t("매 턴 캐릭터 상기")}
              </label>
              <span class="rl-hint muted">
                {t("프롬프트마다 캐릭터 한 줄을 다시 싣습니다 — 턴당 수십 토큰. Claude Code만 (Codex는 나가지 않음)")}
              </span>
            </div>
            {/* 캐릭터 기억 (0.6 §15-4) — 캐릭터 본인이 덧붙이고 SessionStart가 뒤 4000자를 싣는다. 비우기는 휴지통 */}
            <Show when={isTauri()}>
              <div class="rl-field">
                <label class="rl-label">{t("캐릭터 기억 — 워크스페이스마다 따로. 세션이 스스로 덧붙이고 다음 세션 시작에 실립니다")}</label>
                <Show
                  when={memories().length > 0}
                  fallback={<span class="rl-hint muted">{tf("아직 기억이 없습니다 — {path}", { path: memoryRel(sel()!.id) })}</span>}
                >
                  <For each={memories()}>
                    {(m) => (
                      <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
                        <span>{m.ws.name}</span>
                        <span class="muted mono" style={{ "font-size": "11px" }}>
                          {tf("{n}줄", { n: m.lines })}
                        </span>
                        <span style={{ flex: 1 }} />
                        <button class="btn ghost" onClick={() => void revealPath(memoryRel(sel()!.id), m.ws.path)}>
                          {t("기억 열기")}
                        </button>
                        <button class="btn ghost danger" onClick={() => setAskClear(m.ws)}>
                          {t("비우기")}
                        </button>
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </Show>
            <div class="card inset" style={{ padding: "4px 10px" }}>
              <KV k={t("원본")} v={t(selIsWs() ? ".eqmux/personas/*.md (WS 오버라이드)" : "앱 데이터 personas/*.md")} />
              <KV k={t("주입")} v={t(".eqmux/roles/<세션>.md 합성 — 시트는 경로 포인터만")} />
            </div>
            <Show when={selIsWs()}>
              <div class="mono st-waiting" style={{ "font-size": "10px" }}>
                {tf(
                  "오버라이드 항목 — 원본은 워크스페이스 .eqmux/personas/{id}.md 파일입니다. 편집 커맨드는 전역에만 씁니다 — 파일을 직접 고치거나 {fm}에서 편집하세요",
                  { id: sel()!.id },
                )}
              </div>
            </Show>
            <Show when={saveErr()}>
              <div class="mono st-waiting" style={{ "font-size": "10px" }}>
                {t(saveErr() ?? "")}
              </div>
            </Show>
            <div class="rl-actions">
              <button class="btn primary" disabled={selIsWs() || !!nameErr()} onClick={() => void save()}>
                {t(saved() && !personaDirty() ? "저장됨 ✓" : "저장")}
              </button>
              <button
                class="btn danger"
                disabled={inUse() || selIsWs()}
                title={t(
                  selIsWs()
                    ? "오버라이드는 .eqmux 파일에서 지웁니다"
                    : inUse()
                      ? "캐스팅된 페르소나는 삭제할 수 없습니다"
                      : "personas/<id>.md 파일 삭제",
                )}
                onClick={() => setAskDelete("persona")}
              >
                {t("삭제")} {inUse() ? t("(캐스팅 중)") : ""}
              </button>
            </div>
          </Show>
        </div>
      </div>
      {/* 모델 제안 (0.6 §3) — Claude Code 별칭. 아무 값이나 적어도 된다 */}
      <datalist id="eq-model-suggest">
        <option value="opus" />
        <option value="sonnet" />
        <option value="haiku" />
      </datalist>
      <Show when={askClear()}>
        {(ws) => (
          <ConfirmDialog
            title={t("이 워크스페이스의 기억을 비울까요?")}
            body={t("기억 파일을 휴지통으로 보냅니다. 다음 세션부터 이 캐릭터는 이 프로젝트의 지난 일을 모릅니다.")}
            info={[`${ws().name} · ${memoryRel(sel()?.id ?? "")}`]}
            danger
            confirmLabel={t("비우기")}
            onConfirm={() => {
              const id = sel()?.id;
              setAskClear(undefined);
              if (id)
                void fsDelete(ws().path, memoryRel(id))
                  .catch((e) => notify(tf("기억을 비우지 못했습니다 — {err}", { err: String(e) })))
                  .finally(() => void loadMemories(id));
            }}
            onCancel={() => setAskClear(undefined)}
          />
        )}
      </Show>
      <Show when={askDelete()}>
        {(kind) => (
          <ConfirmDialog
            title={t(kind() === "sheet" ? "캐릭터 시트를 삭제할까요?" : "페르소나를 삭제할까요?")}
            body={t("파일을 지웁니다. 앱 안에서는 되돌릴 수 없습니다.")}
            info={[kind() === "sheet" ? (sel()?.characterPath ?? "") : `personas/${sel()?.id ?? ""}.md`]}
            danger
            confirmLabel={t("삭제")}
            onConfirm={() => {
              const k = kind();
              setAskDelete(undefined);
              void (k === "sheet" ? demoteSheet() : remove());
            }}
            onCancel={() => setAskDelete(undefined)}
          />
        )}
      </Show>
      <Show when={leave()}>
        {(go) => (
          <ConfirmDialog
            title={t("저장하지 않은 편집이 있습니다")}
            body={t("이동하면 고친 내용이 사라집니다. 남기려면 취소하고 [저장]을 누르세요.")}
            danger
            confirmLabel={t("버리고 이동")}
            onConfirm={() => {
              const g = go();
              setLeave(undefined);
              g();
            }}
            onCancel={() => setLeave(undefined)}
          />
        )}
      </Show>
    </div>
  );
}
