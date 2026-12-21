// 대화 탭 (KnvN6) — 사이드 패널 탭이며 메인 화면이 아니다 (M1).
// 워크스페이스 = 팀 = 스트림 하나 (M5 평면). 원장은 message 테이블(PRD F)이고
// 발신은 msg_send, 전달은 conversation.ts의 인박스 + 상태 기반 PTY 주입 (M3).
// 사람도 같은 스트림의 참여자다 (M4) — "@카이 내용"이면 그 세션, 없으면 @all.
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import {
  deliveryOf,
  ensureConversation,
  exportConversation,
  groupBatches,
  hasOlder,
  loadOlder,
  loadingOlder,
  markConversationRead,
  nameOf as nameOfId,
  pendingInbox,
  pendingReason,
  projectLabels,
  sendConversation,
  senderLabel,
  titlePrefix,
  touchesMission,
} from "../backend/conversation";
import { backend } from "../backend/mock";
import { canRespondInline } from "../backend/agent";
import { isTauri, revealPath } from "../backend/pty";
import { t, tf } from "../i18n";
import { draftRequest, focusSession, jumpToSession, pushLayer, scopeWorkspace, setDraftRequest, setView, tick, view } from "../state";
import { ContextMenu, Eyebrow, notify } from "./ui";
import { SessionPortrait } from "./PersonaAvatar";
import { effectiveTitle, sessionName as sessionNameOf, statusText } from "../types";
import type { ConversationMessage, Session } from "../types";
import type { Delivery } from "../backend/conversation";
import { jobName, revealLabel } from "../labels";
import { isImeEnter } from "../platform";

/** 화면 지우기 (표시 전용) — 워크스페이스별로 "지운 시점에 화면에 있던 메시지 id"를 담아 둔다.
 *  원장(message 테이블)은 건드리지 않는다: 저장(⤓)은 여전히 전량을 내보내고, "다시 보기"로 되돌아온다.
 *  ts가 아니라 id 집합인 이유 — ts는 선택 필드라(목 시드·브라우저 dev 발신에는 없다) 시각 기준으로
 *  자르면 그쪽 메시지가 통째로 숨는다. id는 재하이드레이트(`wsId:rowId`)에도 안정적이다.
 *  모듈 스코프인 이유 — 패널 탭을 옮기면 이 컴포넌트가 언마운트되므로, 컴포넌트 신호에 두면
 *  탭을 한 번 왕복하는 것만으로 지워 둔 화면이 되살아난다. */
const [clearedIds, setClearedIds] = createSignal<Record<string, Set<string>>>({});
/** `모든 프로젝트` 필터 칩 — 끄면 다른 프로젝트와 오간 메시지를 숨긴다 (탭을 오가도 남게 모듈 스코프) */
const [allProjects, setAllProjects] = createSignal(true);
/** 일괄 명령 받을 세션 — 워크스페이스별로 고른 세션 id (탭을 오가도 남게 모듈 스코프) */
const [picked, setPicked] = createSignal<Record<string, string[]>>({});
/** 펼친 긴 본문 — 4줄을 넘는 본문은 접어 둔다 */
const [expanded, setExpanded] = createSignal<Set<string>>(new Set());
const FOLD_LINES = 4;
const foldable = (body: string) => body.split(/\r?\n/).length > FOLD_LINES || body.length > FOLD_LINES * 80;

const TYPES: ConversationMessage["type"][] = ["ask", "handoff", "report", "review", "escalate"];
const TYPE_COLOR: Record<ConversationMessage["type"], string> = {
  ask: "blue",
  handoff: "purple",
  report: "green",
  review: "amber",
  escalate: "red",
};

export function ConversationTab() {
  // 스코프 = 현재 워크스페이스 문맥 (state.scopeWorkspace — 단일 소스). 활성 워크스페이스
  // 화면이 없으면 마지막으로 있던 워크스페이스를 유지한다. 임의 폴백은 없다 —
  // 조용히 다른 팀의 스트림을 보여주지 않는다.
  const ws = () => scopeWorkspace();
  createEffect(() => {
    const w = ws();
    if (w) ensureConversation(w.id); // 늦게 등록된 워크스페이스도 첫 열람 때 원장을 읽는다
  });

  const personaOf = (s: Session) => backend.listPersonas().find((p) => p.id === s.personaId);
  const personaName = (personaId: string) =>
    backend.listPersonas().find((p) => p.id === personaId)?.name ?? personaId;
  // 기본 터미널(역할 없음)도 대화 참여자다 — 수신은 셸 프롬프트의 주석 라인 (conversation.ts)
  const wsSessions = () => backend.listSessions().filter((s) => s.workspaceId === ws()?.id);
  const nameOf = (s: Session) => sessionNameOf(s, personaOf(s));
  const sessionName = (id: string) => nameOfId(id);
  // 이 워크스페이스에서 본 이름 — 다른 프로젝트 세션이면 `카이@app-b` (받은 주소 그대로 답할 수 있게)
  const label = (id: string) => (id === "나" ? t("나") : id === "@all" ? "@all" : senderLabel(id, ws()?.id));
  const sessionOf = (id: string) => backend.listSessions().find((x) => x.id === id);
  // 다른 프로젝트와 오간 메시지 — 그 프로젝트 이름(배지). 같은 프로젝트면 undefined
  const otherProject = (m: ConversationMessage): string | undefined => {
    const here = ws()?.id;
    for (const id of [m.from, m.to]) {
      const s = sessionOf(id);
      if (s && s.workspaceId !== here) return projectLabels().get(s.workspaceId) ?? s.workspaceId;
    }
    return undefined;
  };
  const titleTip = (id: string) => {
    const s = sessionOf(id);
    return s ? effectiveTitle(s, personaOf(s)) : undefined;
  };

  // 메모 (CPU·RAM C5) — messages·visible·shown이 tick마다 여러 번, shown은 O(메시지×세션)으로 다시 돌았다
  const messages = createMemo(() => {
    tick();
    const id = ws()?.id;
    return backend.listMessages().filter((m) => m.workspaceId === id || m.workspaceId === undefined);
  });
  const unread = () => messages().filter((m) => m.unread).length; // 원장 기준 — 화면을 지워도 줄지 않는다
  // 화면에 남길 것 — 지운 id를 뺀 나머지. 필터(전체·미확인)보다 앞선다
  const visible = createMemo(() => {
    const c = ws() ? clearedIds()[ws()!.id] : undefined;
    return c ? messages().filter((m) => !c.has(m.id)) : messages();
  });
  const hiddenCount = () => messages().length - visible().length;
  const clearScreen = () => {
    const w = ws();
    if (!w) return;
    setClearedIds({ ...clearedIds(), [w.id]: new Set(messages().map((m) => m.id)) });
  };
  const unclearScreen = () => {
    const w = ws();
    if (!w) return;
    const next = { ...clearedIds() };
    delete next[w.id];
    setClearedIds(next);
  };
  // 사람이 답해야 진행되는 세션 (Focus 대상) — 대화로는 답이 닿지 않는 상태다: waiting에는
  // 본문을 주입하지 않고 인박스에 쌓아 두므로(M3), 여기서 페인으로 건너가는 길을 준다
  const waitingNow = () => {
    tick();
    return wsSessions().filter((s) => s.status === "waiting");
  };
  const waitingInbox = () => {
    tick();
    const ids = new Set(wsSessions().map((s) => s.id));
    return pendingInbox().filter((p) => ids.has(p.sessionId));
  };

  const [selType, setSelType] = createSignal<ConversationMessage["type"]>("ask");
  const [filter, setFilter] = createSignal<"전체" | "미확인">("전체");
  const [draft, setDraft] = createSignal("");
  let draftEl: HTMLInputElement | undefined;
  const [error, setError] = createSignal<string | null>(null);
  // 밖에서 온 초안 (0.6 §13-1 [○○에게 알리기]) — 채우고 입력칸에 커서만 둔다. 보내기는 사람의 Enter
  createEffect(() => {
    const r = draftRequest();
    if (!r) return;
    setDraftRequest(undefined);
    setDraft(`@${label(r.session)} ${r.text}`);
    setSelType(r.type);
    queueMicrotask(() => draftEl?.focus());
  });

  // 임무 필터 (§4) — 이 워크스페이스 임무만. 고른 임무가 사라지면 전체로 본다
  const [missionId, setMissionId] = createSignal("");
  const wsMissions = () => backend.listMissions().filter((x) => x.workspaceId === ws()?.id);
  const mission = () => wsMissions().find((x) => x.id === missionId());
  const shown = createMemo(() => {
    tick();
    let v = allProjects() ? visible() : visible().filter((m) => !otherProject(m));
    const mi = mission();
    if (mi) v = v.filter((m) => touchesMission(m, mi.assigned));
    return filter() === "미확인" ? v.filter((m) => m.unread) : v;
  });
  // 일괄 명령 묶음 — 묶음의 첫 줄만 카드로 그리고 나머지 받는 사람은 그 카드에 싣는다.
  // 카드 목록은 메시지 객체 그대로 걸러 둬서 tick마다 DOM을 새로 만들지 않는다
  const batchOf = createMemo(() => new Map(groupBatches(shown()).map((g) => [g[0].id, g])));
  const heads = createMemo(() => shown().filter((m) => batchOf().has(m.id)));
  const deliveryWord = (d: Delivery) =>
    t(d === "queued" ? "대기 중" : d === "dropped" ? "버려짐" : d === "sending" ? "보내는 중" : "전달됨");

  // 받을 세션 고르기 (일괄 명령) — 이 팀 세션, '다른 워크스페이스 포함'이면 다른 프로젝트 세션도 프로젝트별로
  const pickGroups = createMemo(() => {
    tick();
    const here = ws();
    if (!here) return [];
    const labels = projectLabels();
    const groups = [{ id: here.id, name: labels.get(here.id) ?? here.name, sessions: wsSessions() }];
    if (allProjects())
      for (const [id, name] of labels)
        if (id !== here.id) groups.push({ id, name, sessions: backend.listSessions().filter((s) => s.workspaceId === id) });
    return groups.filter((g) => g.sessions.length > 0);
  });
  // 지금 보이는 세션만 남긴다 — 닫힌 세션·숨긴 프로젝트 세션에 명령이 가지 않게
  const pickedIds = () => {
    const ok = new Set(pickGroups().flatMap((g) => g.sessions.map((s) => s.id)));
    return (picked()[ws()?.id ?? ""] ?? []).filter((id) => ok.has(id));
  };
  const setPickedIds = (ids: string[]) => {
    const w = ws();
    if (w) setPicked({ ...picked(), [w.id]: ids });
  };
  const togglePick = (id: string) =>
    setPickedIds(pickedIds().includes(id) ? pickedIds().filter((x) => x !== id) : [...pickedIds(), id]);

  // 메시지 메뉴 — 답장 · 다른 프로젝트로 전달 · 페인으로 점프 · 본문 복사 · 첨부 파일 열기
  const [msgMenu, setMsgMenu] = createSignal<{ x: number; y: number; m: ConversationMessage } | null>(null);
  const [forwarding, setForwarding] = createSignal<ConversationMessage | null>(null);
  const openFile = async (m: ConversationMessage) => {
    const w = ws();
    if (!w || !m.file) return;
    if (!(await revealPath(m.file.path, w.path))) notify(tf("파일을 열 수 없습니다 — {path}", { path: m.file.path }));
  };

  // @멘션 해석 (M4) — 표시 이름·페르소나 이름·페르소나 id·세션 id 무엇으로든 그 세션을 찾는다.
  // 이름에 공백이 있을 수 있으므로("H[역사강사] 힐데") 공백 없는 토큰으로 끊지 않고, 실제 후보
  // 이름들에 대한 최장 일치로 끊는다 — 토큰으로 끊으면 그런 팀원에게는 어떤 방법으로도 1:1
  // 메시지를 보낼 수 없다. 이름 없는 기본 터미널 여럿이면 첫 번째가 잡힌다 (구분은 FR-E-36).
  // 이름이 먼저, 없으면 직함 (U121 — CLI resolve_in과 같은 순서). 같은 직함이 둘이면 ambiguous로 고르게 한다
  const mentionMatch = (rest: string): { id: string; len: number } | { ambiguous: string } | undefined => {
    const byName = nameMatch(rest);
    if (byName) return byName;
    const hits = wsSessions()
      .map((s) => ({ id: s.id, len: titlePrefix(rest, effectiveTitle(s, personaOf(s))) }))
      .filter((h) => h.len > 0)
      .sort((a, b) => b.len - a.len);
    if (hits.length > 1 && hits[1].len === hits[0].len) return { ambiguous: rest.slice(0, hits[0].len) };
    return hits[0];
  };
  const nameMatch = (rest: string): { id: string; len: number } | undefined =>
    [
      ...wsSessions().flatMap((s) => [
        { key: nameOf(s), id: s.id },
        { key: s.id, id: s.id },
        ...(s.personaId ? [{ key: personaName(s.personaId), id: s.id }, { key: s.personaId, id: s.id }] : []),
      ]),
      // 다른 프로젝트 세션은 `이름@프로젝트`로만 — 이름만으로는 이 팀의 같은 이름과 겹칠 수 있다
      ...backend
        .listSessions()
        .filter((s) => s.workspaceId !== ws()?.id && projectLabels().has(s.workspaceId))
        .map((s) => ({ key: `${nameOf(s)}@${projectLabels().get(s.workspaceId)}`, id: s.id })),
    ]
      .filter((c) => c.key && rest.startsWith(c.key) && /^(\s|$)/.test(rest.slice(c.key.length)))
      .sort((a, b) => b.key.length - a.key.length)
      .map((c) => ({ id: c.id, len: c.key.length }))[0];

  // 대화 저장 — 이 워크스페이스의 대화 원장 전체를 Markdown 파일로 내보낸다.
  // 대화상자·파일 쓰기는 Rust(msg_export) 몫이고, 여기선 표시 이름 맵과 결과 표시만 맡는다.
  // 화면의 최근 200건이 아니라 원장 전부가 나간다 — "본 것만" 저장되면 기록이 아니다.
  const [saving, setSaving] = createSignal(false);
  const [note, setNote] = createSignal<{ ws: string; text: string; bad?: boolean } | null>(null);
  // 결과 문구는 그 팀의 것이다 — 다른 워크스페이스를 보면 자연히 사라진다. 지우는 이펙트를 두면
  // 스코프 신호가 다시 튈 때마다(저장 대화상자가 닫히며 포커스가 돌아올 때가 그렇다) 함께 날아간다.
  const shownNote = () => {
    const n = note();
    return n && n.ws === ws()?.id ? n : null;
  };

  const doExport = async () => {
    const w = ws();
    if (!w) return;
    setNote(null);
    setSaving(true);
    try {
      // 원장에는 세션 id만 남는다 — 사람이 읽을 이름은 지금 화면이 아는 것으로 넘긴다
      const names: Record<string, string> = { 나: t("나") };
      for (const s of wsSessions()) names[s.id] = nameOf(s);
      const r = await exportConversation(w.id, w.name, names);
      if (r) setNote({ ws: w.id, text: tf("{n}건을 저장했습니다 — {path}", { n: r.count, path: r.path }) });
    } catch (e) {
      setNote({ ws: w.id, text: `${t("저장 실패 — 로그 패널을 확인하세요")} (${String(e)})`, bad: true });
    } finally {
      setSaving(false);
    }
  };

  // @멘션 자동완성 (P2 U-6, 시안 iqhwU) — 이 팀은 이름, 다른 프로젝트는 `이름@프로젝트`, 끝에 @all.
  // 고르면 `@이름 `까지 채운다 — 해석은 위 mentionMatch가 그대로 한다(후보 글자와 같은 키)
  const [mentionIdx, setMentionIdx] = createSignal(0);
  const [mentionOff, setMentionOff] = createSignal(false); // Esc로 접은 동안 — 다시 치면 풀린다
  const mentionAll = () => {
    tick();
    const here = ws();
    if (!here) return [];
    const labels = projectLabels();
    const hint = (s: Session) =>
      [effectiveTitle(s, personaOf(s)), jobName(backend.listJobs().find((j) => j.id === s.jobId), "")].filter(Boolean).join(" · ");
    return [
      ...wsSessions().map((s) => ({ key: nameOf(s), hint: hint(s), project: labels.get(here.id) ?? here.name })),
      ...backend
        .listSessions()
        .filter((s) => s.workspaceId !== here.id && labels.has(s.workspaceId))
        .map((s) => ({ key: `${nameOf(s)}@${labels.get(s.workspaceId)}`, hint: hint(s), project: labels.get(s.workspaceId)! })),
      { key: "all", hint: t("이 프로젝트 전체"), project: labels.get(here.id) ?? here.name },
    ];
  };
  const mentions = () => {
    const d = draft();
    if (mentionOff() || !d.startsWith("@")) return [];
    const q = d.slice(1).toLowerCase();
    return mentionAll()
      .filter((c) => c.key.toLowerCase().startsWith(q) && c.key.toLowerCase() !== q)
      .slice(0, 8);
  };
  const pickMention = (key: string) => {
    setDraft(`@${key} `);
    setMentionIdx(0);
  };
  const onDraftKey = (e: KeyboardEvent) => {
    // 한글 조합 중 Enter는 조합 확정이다 — 보내기·멘션 선택이 아니다 (B98)
    if (isImeEnter(e)) return;
    const list = mentions();
    if (list.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIdx((i) => (i + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickMention(list[Math.min(mentionIdx(), list.length - 1)].key);
        return;
      }
      if (e.key === "Escape") {
        setMentionOff(true);
        return;
      }
    }
    if (e.key === "Enter") void send();
  };

  const send = async () => {
    const w = ws();
    const body = draft().trim();
    if (!w || !body) return;
    let to = "@all";
    let text = body;
    if (body.startsWith("@")) {
      const rest = body.slice(1);
      if (/^all(\s|$)/.test(rest)) {
        text = rest.slice(3).trim();
      } else {
        const hit = mentionMatch(rest);
        if (!hit) {
          // 어디까지가 이름인지 모르므로 첫 토큰만 보여준다 — 이름에 공백이 있으면 그 조각이다
          setError(tf("수신자 없음: @{name} — 이 워크스페이스의 페르소나·세션 이름으로 지정하세요", { name: rest.split(/\s/)[0] }));
          return;
        }
        if ("ambiguous" in hit) {
          setError(tf("@{title} 직함인 팀원이 여럿입니다 — 이름으로 지정하세요", { title: hit.ambiguous }));
          return;
        }
        to = hit.id;
        text = rest.slice(hit.len).trim();
      }
    } else if (pickedIds().length > 0) {
      // 일괄 명령 — 고른 세션마다 같은 본문을 한 줄씩. 하나가 실패해도 나머지는 보낸다
      const fails: string[] = [];
      for (const id of pickedIds()) {
        const e = await sendConversation(sessionOf(id)?.workspaceId ?? w.id, id, selType(), body, w.id);
        if (e) fails.push(`${label(id)}: ${e}`);
      }
      setError(fails.length ? fails.join(" · ") : null);
      if (!fails.length) setDraft("");
      return;
    }
    if (!text) {
      // 멘션만 치고 끝낸 경우 — 조용히 삼키면 "보내기가 안 먹는다"로 읽힌다
      setError(t("본문이 없습니다 — 받는 사람 뒤에 보낼 내용을 적어 주세요"));
      return;
    }
    // 다른 프로젝트 세션이면 그 프로젝트 원장으로 보낸다 — 받는 쪽 대화 탭에 프로젝트 배지와 함께 남는다
    const target = to === "@all" ? w.id : (sessionOf(to)?.workspaceId ?? w.id);
    setError(await sendConversation(target, to, selType(), text, w.id));
    if (!error()) setDraft("");
  };

  return (
    <div class="conv-tab">
      <div class="conv-head">
        <Eyebrow>
          {t("팀 대화")}{ws() ? ` · ${ws()!.name}` : ""} · {unread()} {t("미확인")}
        </Eyebrow>
        <div class="conv-filters">
          <For each={["전체", "미확인"] as const}>
            {(f) => (
              <button class="conv-chip" classList={{ on: filter() === f }} onClick={() => setFilter(f)}>
                {t(f)}
              </button>
            )}
          </For>
          {/* 라디오(전체·미확인)와 독립 토글은 모양을 달리한다 (U54) */}
          <span class="conv-sep" />
          <label class="conv-toggle" title={t("끄면 다른 워크스페이스와 오간 메시지를 숨깁니다")}>
            <input type="checkbox" checked={allProjects()} onChange={(e) => setAllProjects(e.currentTarget.checked)} />
            {t("다른 워크스페이스 포함")}
          </label>
          <Show when={wsMissions().length > 0}>
            <select
              class="conv-mission"
              title={t("그 임무 담당 세션이 보냈거나 받은 메시지만")}
              value={mission()?.id ?? ""}
              onChange={(e) => setMissionId(e.currentTarget.value)}
            >
              <option value="">{t("모든 임무")}</option>
              <For each={wsMissions()}>{(x) => <option value={x.id}>{x.name}</option>}</For>
            </select>
          </Show>
          <span class="conv-head-gap" />
          <button class="btn ghost conv-act" onClick={() => markConversationRead(ws()?.id)}>
            {t("모두 읽음")}
          </button>
          <button
            class="btn ghost conv-act"
            disabled={!ws() || saving() || !isTauri()}
            title={t(
              isTauri()
                ? "이 팀의 대화 전체를 Markdown 파일로 저장"
                : "파일 저장은 앱에서만 됩니다 — 브라우저 목업에는 원장이 없습니다",
            )}
            onClick={() => void doExport()}
          >
            ⤓ {t("저장")}
          </button>
          {/* 화면 지우기 — 표시만 비운다. 지우기 전에 저장할 수 있게 ⤓ 바로 오른쪽에 둔다 */}
          <button
            class="btn ghost conv-act"
            disabled={!ws() || shown().length === 0}
            title={t("화면만 지웁니다 — 대화 원장과 저장 파일은 그대로 남습니다")}
            onClick={clearScreen}
          >
            ⌫ {t("화면 지우기")}
          </button>
        </div>
      </div>
      <Show when={shownNote()}>
        {(n) => (
          <div
            class="mono"
            classList={{ muted: !n().bad }}
            style={{
              "font-size": "10px",
              padding: "0 2px 4px",
              "word-break": "break-all",
              color: n().bad ? "var(--eq-red)" : undefined,
            }}
          >
            {n().text}
          </div>
        )}
      </Show>
      <Show when={waitingNow().length > 0}>
        <div class="card inset conv-waiting">
          <span class="muted">{t("응답 대기 — 대화로는 답할 수 없습니다. 페인에서 직접 입력하세요")}</span>
          {/* 도구 승인은 관제 승인함이 [허용]·[거부]로 받는다 (U158) — 질문 · 계획은 페인에서만 */}
          <Show when={waitingNow().some(canRespondInline)}>
            <button class="btn ghost btn-sm" onClick={() => setView({ kind: "control" })}>
              {t("도구 승인은 관제 승인함에서도 답할 수 있습니다 →")}
            </button>
          </Show>
          <div class="conv-waiting-row">
            <For each={waitingNow()}>
              {(s) => (
                <button
                  class="badge amber conv-focus"
                  title={t("Focus — 이 페인을 전체 화면으로 잡고 키보드를 넘깁니다")}
                  onClick={() => focusSession(s.workspaceId, s.id)}
                >
                  ⛶ {nameOf(s)}
                  <Show when={s.waitingFor}> · {t(s.waitingFor!)}</Show>
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>
      <Show when={waitingInbox().length > 0}>
        {/* 사유별로 (U50) — 작업 중만 저절로 간다. 나머지는 눌러서 그 페인으로 건너간다 */}
        <div class="card inset" style={{ padding: "6px 10px", "font-size": "11px" }}>
          <span class="muted">{t("인박스 대기")}: </span>
          <For each={waitingInbox()}>
            {(p, i) => {
              const s = () => sessionOf(p.sessionId);
              return (
                <span class="mono">
                  {i() > 0 ? " · " : ""}
                  <button
                    class="btn ghost conv-inbox-it"
                    title={t("이 페인으로 이동")}
                    onClick={() => s() && jumpToSession(s()!.workspaceId, s()!.id)}
                  >
                    {sessionName(p.sessionId)} {tf("{n}건", { n: p.count })}
                  </button>{" "}
                  <span class="muted">{t(pendingReason(s()))}</span>
                </span>
              );
            }}
          </For>
        </div>
      </Show>
      {/* 지운 화면 되돌리기 — 원장이 그대로라는 사실을 그 자리에서 보인다
          (터미널 페인의 "▲ 디스크 기록 보기"와 같은 약속) */}
      <Show when={hiddenCount() > 0}>
        <button class="btn ghost conv-uncleared mono" onClick={unclearScreen}>
          ▲ {tf("지운 {n}건 다시 보기", { n: hiddenCount() })}
        </button>
      </Show>
      {/* 지운 화면에서는 숨긴다 — 불러온 옛 메시지가 지운 화면에 다시 나타났다 (B99) */}
      <Show when={ws() && hasOlder(ws()!.id) && hiddenCount() === 0}>
        <button class="btn ghost conv-uncleared mono" disabled={loadingOlder(ws()!.id)} onClick={() => void loadOlder(ws()!.id)}>
          ⤒ {t(loadingOlder(ws()!.id) ? "불러오는 중…" : "원장에서 이전 200건 불러오기")}
        </button>
      </Show>
      <div class="conv-stream">
        <Show
          when={shown().length > 0}
          fallback={
            <div class="muted" style={{ padding: "16px", "font-size": "12px", "text-align": "center" }}>
              {t(
                hiddenCount() > 0
                  ? "화면을 지웠습니다 — 새 메시지부터 여기에 표시됩니다"
                  : "아직 메시지가 없습니다 — 아래에서 타입을 골라 팀에 보내 보세요",
              )}
              <div class="mono" style={{ "font-size": "10px", "margin-top": "6px" }}>
                {t("쉬는 세션에는 바로, 작업 중이면 턴이 끝날 때 전달됩니다")}
              </div>
            </div>
          }
        >
          <For each={heads()}>
            {(m) => {
              const batch = () => batchOf().get(m.id) ?? [m];
              return (
              <div
                class="card conv-msg"
                classList={{ unread: m.unread, mine: m.from === "나" }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMsgMenu({ x: e.clientX, y: e.clientY, m });
                }}
              >
                <div class="conv-msg-top">
                  <span class="conv-author">
                    <SessionPortrait sessionId={m.from} />
                    <span title={titleTip(m.from)}>{label(m.from)}</span> → {batch().map((x) => label(x.to)).join(", ")}
                  </span>
                  <span class={`conv-type mono t-${TYPE_COLOR[m.type]}`}>{m.type.toUpperCase()}</span>
                  <Show when={m.type === "escalate" && m.severity === "high"}>
                    <span class="conv-urgent">{t("긴급")}</span>
                  </Show>
                  <Show when={otherProject(m)}>{(p) => <span class="conv-proj mono">{p()}</span>}</Show>
                  <Show when={m.done}>
                    <span class="conv-done" title={t("완료 보고 — 에이전트가 맡은 일을 끝냈다고 밝혔습니다")}>
                      ✓
                    </span>
                    {/* 보낸 세션이 맡은 임무가 있으면 검토 화면으로 (§13-3) */}
                    <Show when={backend.listSessions().find((x) => x.id === m.from)?.missionId}>
                      {(mid) => (
                        <button
                          class="btn btn-sm conv-review"
                          onClick={() => setView({ kind: "review", wsId: m.workspaceId ?? scopeWorkspace()?.id ?? "", missionId: mid(), back: view() })}
                        >
                          {t("검토 →")}
                        </button>
                      )}
                    </Show>
                  </Show>
                  <Show when={batch().length === 1 && m.from === "나" && deliveryOf(m.id)}>
                    {(d) => (
                      <span
                        class="mono conv-delivery"
                        classList={{ queued: d() === "queued" || d() === "sending", dropped: d() === "dropped" }}
                        title={
                          d() === "queued"
                            ? t("받을 사람 인박스에 남아 있습니다 — 사유는 위 인박스 대기 줄에")
                            : d() === "dropped"
                              ? t("받는 세션의 대기가 50건을 넘어 오래된 것부터 버렸습니다 — 원문은 대화 기록에 남아 있습니다")
                              : d() === "sending"
                                ? t("입력란에 넣었습니다 — 에이전트가 이 메시지로 턴을 시작하면 전달됨으로 바뀝니다")
                                : undefined
                        }
                      >
                        {deliveryWord(d())}
                      </span>
                    )}
                  </Show>
                  <span class="mono conv-time">{m.time}</span>
                </div>
                <div
                  class="conv-body"
                  classList={{ folded: foldable(m.body) && !expanded().has(m.id) }}
                >
                  {m.body}
                </div>
                {/* 일괄 명령 — 받는 세션마다 전달 상태 (원장은 세션마다 한 줄) */}
                <Show when={batch().length > 1}>
                  <div class="mono conv-batch">
                    <For each={batch()}>
                      {(x) => (
                        <span classList={{ ok: deliveryOf(x.id) === "delivered", dropped: deliveryOf(x.id) === "dropped" }}>
                          {label(x.to)}
                          <Show when={deliveryOf(x.id)}>{(d) => <> {deliveryWord(d())}</>}</Show>
                        </span>
                      )}
                    </For>
                  </div>
                </Show>
                <Show when={foldable(m.body)}>
                  <button
                    class="btn ghost conv-fold"
                    onClick={() => {
                      const n = new Set(expanded());
                      if (n.has(m.id)) n.delete(m.id);
                      else n.add(m.id);
                      setExpanded(n);
                    }}
                  >
                    {expanded().has(m.id) ? t("접기") : t("펼치기")}
                  </button>
                </Show>
                <Show when={m.file}>
                  {(f) => (
                    <button class="btn ghost mono conv-file" title={revealLabel()} onClick={() => void openFile(m)}>
                      📎 {relPath(f().path, ws()?.path)} · {fmtSize(f().size)}
                    </button>
                  )}
                </Show>
              </div>
              );
            }}
          </For>
        </Show>
      </div>
      <div class="conv-composer card">
        {/* 받을 세션 (일괄 명령) — 고르면 그 세션들에만, 안 고르면 예전처럼 @all. `@이름`으로 시작하면 그쪽이 앞선다 */}
        <Show when={pickGroups().length > 0}>
          <div class="conv-pick">
            <div class="conv-pick-head">
              <span class="muted">{t("명령 받을 세션")}</span>
              <span class="mono muted">
                {pickedIds().length > 0 ? tf("{n}개 고름", { n: pickedIds().length }) : t("안 고르면 @all")}
              </span>
              <span class="conv-head-gap" />
              <button class="btn ghost conv-act" onClick={() => setPickedIds(pickGroups().flatMap((g) => g.sessions.map((s) => s.id)))}>
                {t("전체")}
              </button>
              <button class="btn ghost conv-act" disabled={pickedIds().length === 0} onClick={() => setPickedIds([])}>
                {t("해제")}
              </button>
            </div>
            <For each={pickGroups()}>
              {(g) => (
                <div class="conv-pick-row">
                  <Show when={pickGroups().length > 1}>
                    <span class="conv-proj mono">{g.name}</span>
                  </Show>
                  <For each={g.sessions}>
                    {(s) => (
                      <button
                        class="conv-pick-it"
                        classList={{ on: pickedIds().includes(s.id) }}
                        aria-pressed={pickedIds().includes(s.id)}
                        onClick={() => togglePick(s.id)}
                      >
                        <span class={`sdot ${s.status}`} />
                        {nameOf(s)}
                        <span class="muted">{statusText(s.status)}</span>
                      </button>
                    )}
                  </For>
                </div>
              )}
            </For>
          </div>
        </Show>
        <div class="conv-types">
          <For each={TYPES}>
            {(t) => (
              <button
                class={`conv-type-chip mono t-${TYPE_COLOR[t]}`}
                classList={{ on: selType() === t }}
                onClick={() => setSelType(t)}
              >
                {t.toUpperCase()}
              </button>
            )}
          </For>
        </div>
        <div class="conv-input">
          <Show when={mentions().length > 0}>
            <div class="card conv-mention" role="listbox" aria-label={t("받는 사람")}>
              <For each={mentions()}>
                {(c, i) => (
                  <button
                    class="conv-mention-it"
                    classList={{ on: i() === Math.min(mentionIdx(), mentions().length - 1) }}
                    role="option"
                    aria-selected={i() === mentionIdx()}
                    onMouseDown={(e) => {
                      e.preventDefault(); // 입력란 포커스를 뺏지 않는다
                      pickMention(c.key);
                    }}
                  >
                    <b class="mono">@{c.key}</b>
                    <span class="muted conv-mention-hint">{c.hint}</span>
                    <span class="mono conv-mention-proj">{c.project}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
          <input
            ref={draftEl}
            placeholder={
              !ws()
                ? t("워크스페이스 탭을 먼저 여세요")
                : pickedIds().length > 0
                  ? tf("고른 {n}개 세션에 보낼 명령…", { n: pickedIds().length })
                  : t("@이름 질문… (@ 없으면 @all)")
            }
            disabled={!ws()}
            value={draft()}
            aria-autocomplete="list"
            onInput={(e) => {
              setDraft(e.currentTarget.value);
              setMentionOff(false);
              setMentionIdx(0);
            }}
            onKeyDown={onDraftKey}
          />
          <button class="btn primary" disabled={!ws()} onClick={() => void send()}>
            {t("보내기")}
          </button>
        </div>
        <div class="conv-note muted">{t("사람이 쓰는 메시지는 800자 상한에서 뺍니다")}</div>
        <Show when={error()}>
          <div style={{ color: "var(--eq-red)", "font-size": "11px", "margin-top": "4px" }}>
            {error()}
          </div>
        </Show>
      </div>
      <Show when={msgMenu()}>
        {(mm) => {
          const m = mm().m;
          const peer = m.from === "나" ? m.to : m.from;
          const peerSession = sessionOf(peer);
          return (
            <ContextMenu
              x={mm().x}
              y={mm().y}
              onClose={() => setMsgMenu(null)}
              groups={[
                [
                  {
                    label: tf("답장 (@{name})", { name: label(peer) }),
                    disabled: !peerSession,
                    action: () => {
                      // 답장은 바로 칠 수 있게 (U53) — ask에 답하면 report를 제안한다
                      setDraft(`@${label(peer)} `);
                      if (m.type === "ask" && m.from !== "나") setSelType("report");
                      queueMicrotask(() => draftEl?.focus());
                    },
                  },
                  {
                    label: t("다른 워크스페이스로 전달…"),
                    disabled: projectLabels().size < 2,
                    action: () => setForwarding(m),
                  },
                  {
                    label: t("페인으로 점프"),
                    disabled: !peerSession,
                    action: () => peerSession && jumpToSession(peerSession.workspaceId, peerSession.id),
                  },
                ],
                [
                  {
                    label: t("본문 복사"),
                    action: () =>
                      void (navigator.clipboard?.writeText(m.body) ?? Promise.reject()).then(
                        () => notify(t("복사됨"), "ok"),
                        () => notify(t("복사하지 못했습니다")),
                      ),
                  },
                  { label: t("첨부 파일 열기"), disabled: !m.file, action: () => void openFile(m) },
                ],
              ]}
            />
          );
        }}
      </Show>
      <Show when={forwarding()}>
        {(m) => <ForwardDialog m={m()} from={ws()?.id} onClose={() => setForwarding(null)} />}
      </Show>
    </div>
  );
}

const fmtSize = (n: number) => (n < 1024 ? `${n}B` : `${(n / 1024).toFixed(1)}KB`);
/** 원장은 첨부를 절대 경로로 남긴다 — 화면에는 저장소 상대 경로로 짧게 */
const relPath = (p: string, root?: string) => {
  const n = p.replace(/\\/g, "/");
  const r = root?.replace(/\\/g, "/").replace(/\/$/, "");
  return r && n.toLowerCase().startsWith(r.toLowerCase() + "/") ? n.slice(r.length + 1) : n;
};

/** 다른 프로젝트로 전달 — 사람이 프로젝트와 받는 사람을 고르면 원문을 인용해 "나" 이름으로 보낸다 */
function ForwardDialog(props: { m: ConversationMessage; from?: string; onClose: () => void }) {
  const projects = () => [...projectLabels()].filter(([id]) => id !== props.from);
  const [wsId, setWsId] = createSignal(projects()[0]?.[0] ?? "");
  const targets = () => backend.listSessions().filter((s) => s.workspaceId === wsId());
  const [to, setTo] = createSignal("@all");
  const [err, setErr] = createSignal<string | null>(null);
  const body = () => `[${t("전달")} · ${senderLabel(props.m.from, wsId())}] ${props.m.body}`;
  const send = async () => {
    const e = await sendConversation(wsId(), to(), props.m.type, body(), props.from);
    if (e) setErr(e);
    else props.onClose();
  };
  // 모달로 띄운다 (U53) — 예전에는 탭 맨 아래 composer 밑에 붙었다. 레이어 스택에 올려야 Esc가 맨 위 하나만
  // 닫고, Tab이 창 안에서 돌고, 화면을 옮기는 단축키가 막힌다 (U185 — B205와 같은 빈틈). 열면 첫 칸에 포커스
  let box!: HTMLDivElement;
  let first!: HTMLSelectElement;
  onMount(() => {
    onCleanup(pushLayer(props.onClose, () => box));
    first.focus();
  });
  return (
    <div class="overlay" onClick={props.onClose}>
      <div
        ref={box}
        class="dialog card conv-forward"
        role="dialog"
        aria-modal="true"
        aria-label={t("다른 워크스페이스로 전달")}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // 칸(select)의 Esc는 원래 칸 빠져나오기라(state.ts) 두 번 눌러야 닫혔다 — Jump 팔레트처럼 바로 닫는다
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          props.onClose();
        }}
      >
        <div class="eyebrow">{t("다른 워크스페이스로 전달")}</div>
        <div style={{ display: "flex", gap: "6px" }}>
          <select
            ref={first}
            value={wsId()}
            onChange={(e) => {
              setWsId(e.currentTarget.value);
              setTo("@all");
            }}
          >
            <For each={projects()}>{([id, name]) => <option value={id}>{name}</option>}</For>
          </select>
          <select value={to()} onChange={(e) => setTo(e.currentTarget.value)}>
            <option value="@all">@all</option>
            <For each={targets()}>{(s) => <option value={s.id}>{nameOfId(s.id)}</option>}</For>
          </select>
        </div>
        <div class="muted conv-forward-preview">{body()}</div>
        <Show when={err()}>
          <div style={{ color: "var(--eq-red)", "font-size": "11px" }}>{err()}</div>
        </Show>
        <div style={{ display: "flex", gap: "6px", "justify-content": "flex-end" }}>
          <button class="btn ghost" onClick={props.onClose}>
            {t("취소")}
          </button>
          <button class="btn primary" disabled={!wsId()} onClick={() => void send()}>
            {t("전달")}
          </button>
        </div>
      </div>
    </div>
  );
}
