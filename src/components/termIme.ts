// macOS 한글 입력기 → 터미널 (2026-11-20 실측, macOS 15 · 2벌식).
// WKWebView의 2벌식은 조합 이벤트를 내지 않는다. 음절의 첫 자모는 insertText로,
// 그 뒤 조합 단계(ㅎ → 하 → 한)는 앞 글자를 바꿔 끼우는 insertReplacementText로 온다.
// xterm은 insertText만 PTY로 보낸다. keyCode 229 keydown은 입력 뒤에 와서 '바뀐 것 없음'으로 끝난다.
// 그래서 '한글'이 'ㅎㄱ'으로 갔다. 바꿔 끼운 글자 수만큼 DEL을 보내고 새 글자를 보낸다.

const HANGUL = /[ᄀ-ᇿ㄰-㆏ꥠ-꥿가-힣ힰ-퟿]/;

/** 입력칸 값이 before → after로 바뀌었을 때 셸에 보낼 것 — 끝에서 지울 글자 수와 새 글자.
 *  한글이 낀 끝자리 변경만 다룬다. 자동 치환(-- → —)이나 가운데 변경은 undefined (xterm 기본 동작 그대로) */
export function hangulReplacement(before: string, after: string): { erase: number; text: string } | undefined {
  const a = Array.from(before);
  const b = Array.from(after);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  // 끝자리만 — 뒤에 같은 글자가 남았으면 가운데를 바꾼 것이다 (DEL로는 그 자리에 닿지 않는다)
  if (p < a.length && p < b.length && a[a.length - 1] === b[b.length - 1]) return undefined;
  const removed = a.slice(p).join("");
  const text = b.slice(p).join("");
  if (!removed && !text) return undefined;
  if (!HANGUL.test(removed + text)) return undefined;
  return { erase: a.length - p, text };
}

/** macOS '스페이스 두 번으로 마침표 추가'가 입력칸의 끝 공백을 ". "로 바꿨나.
 *  한글 모드의 공백은 입력칸에 쌓이고 숫자·기호는 keypress로 가서 쌓이지 않는다 — '가 1 0 '을 치면 입력칸에는
 *  '가␠␠'만 남아 macOS가 두 번째 공백을 마침표로 바꾸고, 그 공백은 셸에 가지 않았다 (2026-12-10 실측: '10 가' → '10가').
 *  터미널은 고쳐 쓰지 않는다 — 사용자가 친 공백 하나를 보낸다 */
export function isPeriodSubstitution(before: string, after: string): boolean {
  // WKWebView는 입력칸 끝 공백을 U+00A0으로 담는다 — 마침표 뒤 공백도 U+00A0이다 (2026-12-10 실측)
  const space = /[ \u00a0]$/;
  return space.test(before) && space.test(after) && after.slice(0, -1) === before.slice(0, -1) + ".";
}

/** xterm 입력칸에 단다 — 한글 바꿔 끼우기를 DEL + 새 글자로 보낸다. send는 term.input(…, true)
 *
 *  빠르게 치면 첫 자모도 잃는다 (2026-12-09 실측: 60ms 간격으로 키가 겹치면 '안녕'이 '녕'으로 갔다).
 *  xterm은 keydown을 본 뒤 keyup 전에 온 insertText를 버린다 — keydown(229)이 그 글자를 넘긴다고 보고.
 *  그런데 WKWebView에서는 keydown(229)이 input 뒤에 와서 넘길 것이 없다. 앞 키를 아직 누르고 있으면
 *  새 음절의 첫 자모가 그렇게 사라지고, 다음 바꿔 끼우기의 DEL이 앞 음절을 지운다.
 *  한글 모드의 공백도 같은 길로 와서 빠졌다 (2026-12-10 실측: 30ms 간격 '10 가'가 '10가').
 *  xterm과 같은 기준으로 키 상태를 따라가다 xterm이 버릴 insertText는 직접 보낸다.
 *  이 input 앞에 keydown(229)이 먼저 왔으면 (다른 엔진의 순서) xterm의 입력칸 비교가 보내고,
 *  같은 글자의 keypress가 앞서 왔으면 xterm이 keypress에서 보냈으므로 두지 않는다 */
export function attachHangulReplace(textarea: HTMLTextAreaElement, send: (data: string) => void): void {
  let before = textarea.value;
  let keyDownSeen = false; // xterm CoreBrowserTerminal._keyDownSeen과 같은 규칙
  let pending229 = false; // keydown(229)의 입력칸 비교(setTimeout 0)가 아직 돌지 않았다
  let keyPressed = ""; // xterm이 keypress에서 보낸 글자 — 같은 글자의 input이 오면 두 번째다
  textarea.addEventListener("keydown", (ev) => {
    keyDownSeen = true;
    if ((ev as KeyboardEvent).keyCode === 229) {
      pending229 = true;
      setTimeout(() => (pending229 = false), 0);
    }
  }, true);
  textarea.addEventListener("keyup", () => (keyDownSeen = false), true);
  textarea.addEventListener(
    "keypress",
    (ev) => (keyPressed = String.fromCharCode((ev as KeyboardEvent).charCode || (ev as KeyboardEvent).keyCode)),
    true,
  );
  textarea.addEventListener("beforeinput", () => (before = textarea.value), true);
  textarea.addEventListener(
    "input",
    (ev) => {
      const ie = ev as InputEvent;
      if (ie.inputType === "insertReplacementText") {
        const r = hangulReplacement(before, textarea.value);
        // DEL과 글자를 따로 보낸다 — 한 덩어리면 TUI가 붙여넣기 한 줄로 읽을 수 있다
        if (r && r.erase > 0) send("\x7f".repeat(r.erase));
        if (r && r.text) send(r.text);
        else if (!r && isPeriodSubstitution(before, textarea.value)) send(" ");
      } else if (
        ie.inputType === "insertText" && ie.data && ie.composed && keyDownSeen && !pending229 && ie.data !== keyPressed
      ) {
        send(ie.data); // xterm이 버리는 글자 — 새 음절의 첫 자모, 한글 모드의 공백
      }
      before = textarea.value;
      keyPressed = "";
    },
    true,
  );
}
