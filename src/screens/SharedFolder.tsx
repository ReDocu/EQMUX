// 통합 관리 폴더 팝업 — EQMUX 전체가 함께 쓰는 고정 폴더(`~/.eqmux/shared`)를 관리한다.
// 양식지(forms/) · 참고문헌(references/) · 표기 규칙(style.md)을 워크스페이스와 상관없이 한곳에서 고친다.
// 트리 · 미리보기 · 편집 · 파일 CRUD는 파일 탐색기를 그대로 쓴다 (임무 · git 기능만 끈다).
import { createResource, createSignal, onCleanup, Show } from "solid-js";
import { sharedDir } from "../backend/panels";
import { isTauri } from "../backend/pty";
import { MissionExplorerTab } from "../components/MissionExplorerTab";
import { ConfirmDialog } from "../components/ui";
import { t } from "../i18n";
import { guardOverlay, setOverlay } from "../state";

export function SharedFolder() {
  const [dir] = createResource(async () => (isTauri() ? sharedDir() : "~/.eqmux/shared"));
  // 미저장 편집이면 팝업 닫기 전에 묻는다 (RoleLibrary와 같은 방식 · B225)
  const [unsaved, setUnsaved] = createSignal(false);
  const [leave, setLeave] = createSignal<(() => void) | undefined>(undefined);
  let leaving = false;
  onCleanup(
    guardOverlay((next) => {
      if (leaving || !unsaved()) return false;
      setLeave(() => () => {
        leaving = true;
        setOverlay(next);
      });
      return true;
    }),
  );

  return (
    <div class="shared-folder">
      <div class="muted shared-folder-note">
        {t("모든 워크스페이스가 함께 쓰는 폴더입니다 — 양식지는 forms/, 참고문헌은 references/, 표기 규칙은 style.md에 둡니다.")}
      </div>
      <Show
        when={dir()}
        fallback={<div class="muted">{t(dir.loading ? "불러오는 중…" : "통합 관리 폴더를 만들지 못했습니다")}</div>}
      >
        {(path) => (
          <MissionExplorerTab root={{ id: "eqmux-shared", path: path(), label: t("통합 관리 폴더") }} onUnsaved={setUnsaved} />
        )}
      </Show>
      <Show when={leave()}>
        {(go) => (
          <ConfirmDialog
            danger
            title={t("저장하지 않은 편집이 있습니다")}
            body={t("버리면 고친 내용이 사라집니다. 남기려면 [계속 편집]을 누르고 [저장]하세요.")}
            confirmLabel={t("변경 버리기")}
            cancelLabel={t("계속 편집")}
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
