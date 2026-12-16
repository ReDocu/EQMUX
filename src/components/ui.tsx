// 상태 표현 공통 — 주의 예산: 색은 waiting·dead 에만 (PRD G §4.2).
import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { JSX } from "solid-js";
import { t, tf } from "../i18n";
import { pushLayer } from "../state";
import { segKeyIndex } from "./keynav";
import { reasonText } from "../labels";
import { Icon } from "./icons";
import type { FeedPager } from "../backend/feedPager";
import type { AgentCliId, AgentStatus, Session } from "../types";
import { AGENT_CLI_LABEL, agentAttached, fmtSince, nameBesideNo, slotBesideNo, slotNo, statusText } from "../types";

/** 낮은 신뢰의 이유 (FR-D-62·63 · FR-G-27) — 버전 범위 밖이 레지스트리 저하보다 먼저다(사람이 고칠 수 있는 쪽) */
export function degradedText(s: Session): string {
  const g = s.versionGap;
  if (g?.kind === "low") return tf("엔진 버전 {found} — 확인한 하한 {bound}보다 낮아 일부 상태가 덜 정확할 수 있습니다", { ...g });
  if (g) return tf("엔진 버전 {found} — 확인한 메이저({bound}.x)보다 새 버전이라 상태가 덜 정확할 수 있습니다", { ...g });
  return t("저하 — 레지스트리 접근 불가 · 훅 + 프로세스 생존으로 유지");
}

export function statusClass(st: AgentStatus): string {
  return `st-${st}`;
}

/** 셀/카드용 상태 문구 — waiting·dead는 경과 시간 병기 (FR-G-23) */
export function StatusLabel(props: { session: Session; hideExit?: boolean /* 본문이 exit를 따로 보일 때 (U49) */ }) {
  const s = () => props.session;
  return (
    <span class={`mono ${statusClass(s().status)}`} title={s().stateReason ? `${t("판정 근거")} · ${reasonText(s().stateReason!)}` : undefined}>
      {statusText(s().status)}
      <Show when={s().status === "busy" && s().subagents > 0}> · {t("서브")} {s().subagents}</Show>
      <Show when={s().status === "waiting" || s().status === "dead"}> · {fmtSince(s().sinceMs)}</Show>
      <Show when={!props.hideExit && s().status === "dead" && s().exitCode !== undefined}> · exit {s().exitCode}</Show>
      <Show when={s().degraded}>
        {" "}
        <span
          class="badge"
          title={
            s().versionGap
              ? degradedText(s())
              : t("관측 저하 — 세션 레지스트리 접근 불가. 상태는 훅 + 프로세스 생존으로만 유지됩니다")
          }
        >
          {t("낮은 신뢰")}
        </span>
      </Show>
    </span>
  );
}

export function Eyebrow(props: { children: JSX.Element }) {
  return <div class="eyebrow">{props.children}</div>;
}

export function KV(props: { k: string; v: JSX.Element; vClass?: string }) {
  return (
    <div class="kv">
      <span class="k">{props.k}</span>
      <span class={`v ${props.vClass ?? ""}`}>{props.v}</span>
    </div>
  );
}

export function PersonaDot(props: { name: string; color: string }) {
  return (
    <span class={`persona-dot ${props.color}`} aria-hidden>
      {props.name.slice(0, 1)}
    </span>
  );
}

/* ── 공용 컨텍스트 메뉴 (UI 리파인 §06) ─────────────────────────────
   규칙을 컴포넌트가 강제한다:
   - 그룹 순서는 호출자가 주되, danger 항목은 어디에 있든 마지막 그룹으로 모인다
   - 단축키 힌트는 우측 mono · 체크 토글은 좌측 · 서브메뉴는 1단까지
   - note = 비활성 캡션 — "메뉴에 없는 것 = 정책상 없는 것"을 명시하는 자리 */
export interface MenuEntry {
  label: string;
  kbd?: string;
  danger?: boolean;
  checked?: boolean;
  disabled?: boolean;
  note?: boolean;
  sub?: MenuEntry[];
  action?: () => void;
}
export type MenuGroup = MenuEntry[];

export function ContextMenu(props: {
  x: number;
  y: number;
  header?: string;
  groups: MenuGroup[];
  onClose: () => void;
}) {
  let el!: HTMLDivElement;
  const [pos, setPos] = createSignal({ left: props.x, top: props.y });
  createEffect(() => {
    // 뷰포트 클램프 — 커서 기준으로 열되 화면 밖으로 나가지 않는다
    const { x, y } = props;
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - el.offsetWidth - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - el.offsetHeight - 8)),
    });
  });
  onMount(() => {
    // 닫기는 컴포넌트 책임 — ESC(레이어 스택, P30) + 바깥 클릭(메뉴 자신은 mousedown 전파를 끊는다)
    onCleanup(pushLayer(() => props.onClose()));
    const onDown = () => props.onClose();
    window.addEventListener("mousedown", onDown);
    onCleanup(() => window.removeEventListener("mousedown", onDown));
  });

  const normal = () => props.groups.map((g) => g.filter((it) => !it.danger)).filter((g) => g.length > 0);
  const danger = () => props.groups.flat().filter((it) => it.danger);
  const run = (it: MenuEntry) => {
    if (it.disabled || it.note) return;
    it.action?.();
    props.onClose();
  };

  const item = (it: MenuEntry) =>
    it.sub ? (
      <div class="cmenu-it sub" role="menuitem" tabIndex={0} aria-haspopup="menu">
        <Show when={it.checked !== undefined}>
          <span class="cmenu-chk">{it.checked ? "✓" : ""}</span>
        </Show>
        {it.label}
        <div class="cmenu-sub">
          <For each={it.sub}>{(s) => item(s)}</For>
        </div>
      </div>
    ) : it.note ? (
      <div class="cmenu-it note">{it.label}</div>
    ) : (
      <button class="cmenu-it" classList={{ danger: it.danger }} disabled={it.disabled} onClick={() => run(it)}>
        <Show when={it.checked !== undefined}>
          <span class="cmenu-chk">{it.checked ? "✓" : ""}</span>
        </Show>
        {it.label}
        <Show when={it.kbd}>
          <kbd>{it.kbd}</kbd>
        </Show>
      </button>
    );

  return (
    <div
      ref={el}
      class="cmenu"
      style={{ left: `${pos().left}px`, top: `${pos().top}px` }}
      onMouseDown={(e) => e.stopPropagation()}
      role="menu"
    >
      <Show when={props.header}>
        <div class="cmenu-h mono">{props.header}</div>
      </Show>
      <For each={normal()}>
        {(g, i) => (
          <>
            <Show when={i() > 0 || props.header}>
              <hr class="cmenu-hr" />
            </Show>
            <For each={g}>{(it) => item(it)}</For>
          </>
        )}
      </For>
      <Show when={danger().length > 0}>
        <hr class="cmenu-hr" />
        <For each={danger()}>{(it) => item(it)}</For>
      </Show>
    </div>
  );
}

/* ── 0.5 공통 부품 (기획서 §UX 기반 › 공통 부품) ───────────────────── */

/** 화면 아래 한 줄 토스트, 4초 — 사람이 한 동작의 결과. 기본은 실패·거부(빨강)이고,
 *  성공은 kind "ok"로 중립 테두리에 띄운다 (B184). 벨(세션이 사람을 부름)과 섞지 않는다.
 *  호스트 컴포넌트 없이 어디서든 부를 수 있게 DOM에 직접 붙인다.
 *  action을 주면 버튼 하나를 단다 ([되돌리기] · [실행 로그 열기]) — 8초 머물고, 마우스나 포커스가
 *  토스트 위에 있는 동안은 닫지 않는다 (0.6 QA P71 · B177) */
export function notify(msg: string, kind: "error" | "ok" = "error", action?: { label: string; run: () => void }): void {
  let host = document.getElementById("eq-toasts");
  if (!host) {
    host = document.createElement("div");
    host.id = "eq-toasts";
    host.setAttribute("role", "status");
    host.setAttribute("aria-live", "polite");
    document.body.appendChild(host);
  }
  const el = document.createElement("div");
  el.className = kind === "ok" ? "eq-toast ok" : "eq-toast";
  el.textContent = msg;
  if (action) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "eq-toast-act";
    b.textContent = action.label;
    b.onclick = () => {
      el.remove();
      action.run();
    };
    el.appendChild(b);
  }
  host.appendChild(el);
  const close = () => (el.matches(":hover, :focus-within") ? setTimeout(close, 1000) : el.remove());
  setTimeout(close, action ? 8000 : 4000);
}

/** 글을 치는 칸 — textarea · 텍스트 input. 그 칸의 Enter · Esc는 칸 몫이다 (B185 · B256 · U183) */
export function typingField(t: EventTarget | null): boolean {
  return t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !/^(checkbox|radio|button|submit|reset|range|color|file)$/.test(t.type));
}

/** 되돌릴 수 없는 동작 확인창 — 제목에 대상 이름, 본문에 되돌릴 수 있는지, 위험 버튼은 동사.
 *  기본 포커스는 취소이고 Enter·Esc 모두 취소다 (위험 버튼에 탭으로 옮겨 누른 Enter만 실행).
 *  본문의 글 칸에서는 Enter가 줄바꿈이고, textarea의 Ctrl+Enter가 확인이다 (U183) */
export function ConfirmDialog(props: {
  title: string;
  body: JSX.Element;
  /** 정보 상자 — 대상의 id·상태처럼 확인에 필요한 사실 몇 줄 (시안 Confirm Info) */
  info?: string[];
  danger?: boolean;
  confirmLabel: string;
  cancelLabel?: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  let cancelBtn!: HTMLButtonElement;
  let okBtn!: HTMLButtonElement;
  let box!: HTMLDivElement;
  onMount(() => {
    cancelBtn.focus();
    onCleanup(pushLayer(() => props.onCancel(), () => box)); // ESC = 맨 위 레이어 닫기 (P30) · 모달 (B72·U37)
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter") return;
      if (typingField(e.target) && box.contains(e.target as Node)) {
        if ((e.ctrlKey || e.metaKey) && e.target instanceof HTMLTextAreaElement && !props.busy) {
          e.preventDefault();
          e.stopPropagation();
          props.onConfirm();
        }
        return;
      }
      if (document.activeElement !== okBtn) {
        e.preventDefault();
        e.stopPropagation();
        props.onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => window.removeEventListener("keydown", onKey, true));
  });
  return (
    <div class="overlay" onClick={(e) => (e.stopPropagation(), props.onCancel())}>
      <div
        ref={box}
        class="dialog eq-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-label={props.title}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="eq-confirm-t">{props.title}</div>
        <div class="eq-confirm-b">{props.body}</div>
        <Show when={props.info?.length}>
          <div class="eq-confirm-info mono">
            <For each={props.info}>{(l) => <div>{l}</div>}</For>
          </div>
        </Show>
        <div class="eq-confirm-f">
          <button ref={cancelBtn} class="btn" onClick={() => props.onCancel()}>
            {props.cancelLabel ?? t("취소")}
          </button>
          <button
            ref={okBtn}
            class={`btn ${props.danger ? "danger" : "primary"}`}
            disabled={props.busy}
            onClick={() => props.onConfirm()}
          >
            {props.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface SegItem<T extends string> {
  value: T;
  label: string;
  title?: string;
  disabled?: boolean;
}

/** 2~3개 중 하나 — 다른 화면으로 바꾸는 데만 쓴다. 목록 거르기는 필터 칩 */
export function Segmented<T extends string>(props: {
  items: SegItem<T>[];
  value: T;
  onChange: (v: T) => void;
  label?: string;
}) {
  // 라디오 그룹 관례 (U37) — 탭 정지는 고른 항목 하나, 화살표·Home·End로 옮기며 바로 고른다
  let group!: HTMLDivElement;
  const onKey = (e: KeyboardEvent) => {
    const enabled = props.items.filter((x) => !x.disabled);
    const i = segKeyIndex(e.key, enabled.length, enabled.findIndex((x) => x.value === props.value));
    if (i === undefined) return;
    e.preventDefault();
    const next = enabled[i].value;
    if (next !== props.value) props.onChange(next);
    group.querySelectorAll<HTMLButtonElement>(".eq-seg-it")[props.items.findIndex((x) => x.value === next)]?.focus();
  };
  // 고른 값이 목록에 없으면 첫 항목이 탭 정지를 맡는다 — 키보드가 그룹에 못 들어가는 일이 없게
  const tabStop = (it: SegItem<T>) =>
    props.items.some((x) => x.value === props.value) ? it.value === props.value : it === props.items[0];
  return (
    <div ref={group} class="eq-seg" role="radiogroup" aria-label={props.label} onKeyDown={onKey}>
      <For each={props.items}>
        {(it) => (
          <button
            class="eq-seg-it"
            classList={{ on: it.value === props.value }}
            role="radio"
            aria-checked={it.value === props.value}
            tabIndex={tabStop(it) ? 0 : -1}
            title={it.title}
            disabled={it.disabled}
            onClick={() => it.value !== props.value && props.onChange(it.value)}
          >
            {it.label}
          </button>
        )}
      </For>
    </div>
  );
}

/** 주의 단계 (§주의 단계) — 색은 행동(amber·red)·확인(blue)에만, 정보는 색 없음 */
export type ChipTone = "amber" | "red" | "blue" | "info";

/** 칩 — 글자 + 선택적 동작 버튼. 칩 자체는 span이고 동작은 형제 버튼이라 헤더 안에서도 탭으로 닿는다 */
export function Chip(props: {
  tone?: ChipTone;
  text: string;
  short?: string; // 좁은 페인(8슬롯)에서 대신 보일 짧은 글자 — 시안 T1sVdJ
  title?: string;
  action?: { label: string; onClick: () => void; title?: string; disabled?: boolean };
  onClick?: (e: MouseEvent & { currentTarget: HTMLButtonElement }) => void; // 칩 글자 자체가 동작일 때 (+N 펼치기 등) — 메뉴 자리는 e.currentTarget (B233)
}) {
  const tone = () => props.tone ?? "info";
  return (
    <span class={`eq-chip ${tone()}`} title={props.title}>
      <Show when={props.onClick} fallback={<span class="eq-chip-tx">{chipText(props)}</span>}>
        <button class="eq-chip-tx" onClick={(e) => (e.stopPropagation(), props.onClick!(e))}>
          {chipText(props)}
        </button>
      </Show>
      <Show when={props.action}>
        {(a) => (
          <button
            class="eq-chip-act"
            title={a().title}
            disabled={a().disabled}
            onClick={(e) => (e.stopPropagation(), a().onClick())}
          >
            {a().label}
          </button>
        )}
      </Show>
    </span>
  );
}

const chipText = (p: { text: string; short?: string }) => (
  <>
    <span class="eq-chip-full">{p.text}</span>
    <Show when={p.short}>
      <span class="eq-chip-short">{p.short}</span>
    </Show>
  </>
);

/** 번호 칸 글자 (B83) — 피어 끝 조각을 보일 때 슬롯 번호를 작게 함께. 헤더·레일·대시보드가 이것 하나를 쓴다 */
export function PaneNoText(props: { slot: number; no: string }) {
  return (
    <>
      {props.no}
      <Show when={slotBesideNo(props.slot, props.no)}>
        {(n) => (
          <small class="eq-id-slot" title={`${t("슬롯")} ${n()}`}>
            {n()}
          </small>
        )}
      </Show>
    </>
  );
}

/** 정체성 — `번호 이름 · 직함 엔진`. 좁으면(compact) 직함을 접고 툴팁에 남긴다.
 *  persona는 세션 이름과 다를 때만 괄호로 붙인다 */
export function Identity(props: {
  slot?: number;
  /** 번호 칸 글자 — 없으면 슬롯 번호. Claude Code 세션 이름 끝 조각을 줄 때 쓴다 (paneNo) */
  no?: string;
  name: string;
  persona?: string;
  title?: string;
  cli?: AgentCliId;
  job?: string; // 직무 배지 글자 (LEAD · DEV …) — 있을 때만
  compact?: boolean;
}) {
  const showPersona = () => !!props.persona && props.persona !== props.name;
  const noText = () => props.no ?? slotNo(props.slot ?? 0);
  const tip = () =>
    [
      props.slot !== undefined ? noText() : "",
      props.slot !== undefined && noText() !== slotNo(props.slot) ? `(${t("슬롯")} ${slotNo(props.slot)})` : "",
      props.name,
      showPersona() ? `(${props.persona})` : "",
      props.title ? `· ${props.title}` : "",
      props.cli ? `· ${AGENT_CLI_LABEL[props.cli]}` : "",
    ]
      .filter(Boolean)
      .join(" ");
  return (
    <span class="eq-id" classList={{ compact: props.compact }} title={tip()}>
      <Show when={props.slot !== undefined}>
        <span class="eq-id-no mono">
          <PaneNoText slot={props.slot!} no={noText()} />
        </span>
      </Show>
      <span class="eq-id-nm">
        {props.slot !== undefined ? nameBesideNo(noText(), props.name) : props.name}
        <Show when={showPersona()}> ({props.persona})</Show>
      </span>
      <Show when={props.title}>
        <span class="eq-id-ti">· {props.title}</span>
      </Show>
      {/* 엔진 — Claude ✦(SVG — 글자 ✦는 mac mono 폴백에서 '+'처럼 보였다, UC-B02) · Codex CX (U41) */}
      <Show when={props.cli}>
        <span class="eq-id-cli mono" aria-label={AGENT_CLI_LABEL[props.cli!]} title={AGENT_CLI_LABEL[props.cli!]}>
          {/* Codex는 >_ 대신 글자 — >_는 셸 선택 버튼의 기호라 '셸'로 읽혔다 (U41) */}
          {props.cli === "codex" ? "CX" : <Icon name="sparkle" size={12} style={{ fill: "currentColor", "vertical-align": "-2px" }} />}
        </span>
      </Show>
      <Show when={props.job}>
        <span class="eq-id-job mono">{props.job}</span>
      </Show>
    </span>
  );
}

/** 입력 칸 아래 — 검증 이유(있으면 빨강) 또는 도움말, 오른쪽에 글자 수. 자르지 않고 maxLength로 막는다 */
export function FieldHint(props: { error?: string; hint?: string; count?: number; max?: number }) {
  return (
    <div class="eq-fh" classList={{ err: !!props.error }}>
      <span class="eq-fh-m">{props.error || props.hint || ""}</span>
      <Show when={props.max !== undefined}>
        <span class="eq-fh-c mono">
          {props.count ?? 0}/{props.max}
        </span>
      </Show>
    </div>
  );
}

/** 세션 중지 확인 (BR-08) — 대시보드·페인 메뉴·세션 상세가 같은 문구를 쓴다 */
export function StopConfirm(props: {
  session: Session;
  name: string;
  openHandoff?: boolean; // 열린 handoff·ask가 있으면 정보 상자에 한 줄
  onConfirm: () => void;
  onCancel: () => void;
}) {
  // 시안 TzzVT — 제목은 "번호 이름 세션을 중지할까요?", 본문은 무엇이 끝나고 무엇이 남는지, 정보 상자는 사실
  const s = () => props.session;
  // 엔진 이름은 지금 붙어 있을 때만 (U46) — 맨 셸 역할 세션에서 끝나는 것은 셸이다
  const engine = () =>
    s().personaId && agentAttached(s()) ? AGENT_CLI_LABEL[s().cli ?? "claude"] : (s().agent ?? t("셸"));
  return (
    <ConfirmDialog
      title={tf("{no} {name} 세션을 중지할까요?", { no: slotNo(s().slot), name: props.name })}
      body={tf(
        // 기본 터미널에는 대화 기록이 없다 (U46) — 남는 것은 스크롤백과 슬롯
        !s().personaId
          ? "실행 중인 {engine} 프로세스가 즉시 종료됩니다. 스크롤백과 슬롯은 남고, 재개할 수 없습니다."
          : s().resumable
            ? "실행 중인 {engine} 프로세스가 즉시 종료됩니다. 대화 기록과 슬롯은 남고, 이 세션은 재개할 수 있습니다."
            : "실행 중인 {engine} 프로세스가 즉시 종료됩니다. 대화 기록과 슬롯은 남지만, 이 세션은 재개할 수 없습니다.",
        { engine: engine() },
      )}
      info={[
        `${t("세션")}  ${s().id} · ${t("슬롯")} ${slotNo(s().slot)}`,
        `${t("상태")}  ${statusText(s().status)}${s().status === "waiting" && s().waitingFor ? ` · ${t("승인 대기 중")} (${t(s().waitingFor!)})` : ""}`,
        ...(props.openHandoff ? [`${t("열린 handoff")}  ${t("있음 — 중지해도 기록에 남습니다")}`] : []),
      ]}
      danger
      confirmLabel={t("중지")}
      onConfirm={props.onConfirm}
      onCancel={props.onCancel}
    />
  );
}

/** 목록 끝의 더 읽기 표식 (FR-G-43) — 보이면 다음 쪽을 읽는다. 읽고 나서도 보이면(목록이 짧다) 또 읽는다.
 *  IntersectionObserver는 바뀔 때만 알리므로 보이는지를 들고 있다가 읽기가 끝날 때 다시 본다 */
export function FeedMore(props: { pager: FeedPager }) {
  let el!: HTMLDivElement;
  const [visible, setVisible] = createSignal(false);
  onMount(() => {
    const io = new IntersectionObserver((es) => setVisible(es.some((e) => e.isIntersecting)));
    io.observe(el);
    onCleanup(() => io.disconnect());
  });
  createEffect(() => {
    const p = props.pager;
    if (visible() && !p.loading() && !p.done() && !p.capped()) void p.more();
  });
  return (
    <div ref={el} class="muted feed-more">
      <Show when={props.pager.loading()}>{t("이전 이벤트를 읽는 중…")}</Show>
      <Show when={!props.pager.loading() && props.pager.capped()}>
        {tf("최근 {n}건까지 보입니다 — 더 이전 기록은 로그 탭에서 검색하세요", { n: props.pager.items().length })}
      </Show>
      <Show when={!props.pager.loading() && !props.pager.capped() && !props.pager.done()}>
        <button class="btn ghost" onClick={() => void props.pager.more()}>
          {t("더 보기")}
        </button>
      </Show>
    </div>
  );
}
