import { describe, expect, test } from "vitest";
import { attachHangulReplace, hangulReplacement, isPeriodSubstitution } from "./termIme";

// 2026-11-20 macOS 15 WKWebView 2벌식 실측 — 키마다 오는 input 이벤트 (inputType, 바뀐 뒤 값)
type Ev = ["insertText" | "insertReplacementText", string];
const HANGUL_TRACE: Ev[] = [
  ["insertText", "ㅎ"],
  ["insertReplacementText", "하"],
  ["insertReplacementText", "한"],
  ["insertReplacementText", "한"], // 다음 음절로 넘어가며 확정
  ["insertText", "한ㄱ"],
  ["insertReplacementText", "한그"],
  ["insertReplacementText", "한글"],
  ["insertReplacementText", "한글"],
];
const HANA_TRACE: Ev[] = [
  ["insertText", "ㅎ"],
  ["insertReplacementText", "하"],
  ["insertReplacementText", "한"],
  ["insertReplacementText", "하"], // ㄴ이 다음 음절로 넘어간다
  ["insertText", "하나"],
];

/** 셸 줄 편집기 흉내 — xterm이 insertText로 보낸 것 + 바꿔 끼우기에서 보낸 DEL · 글자 */
function shellLine(trace: Ev[]): string {
  const line: string[] = [];
  let before = "";
  for (const [type, after] of trace) {
    if (type === "insertText") {
      line.push(...Array.from(after.slice(before.length))); // xterm 기본: ev.data를 그대로 보낸다
    } else {
      const r = hangulReplacement(before, after);
      if (r) {
        line.splice(line.length - r.erase, r.erase);
        line.push(...Array.from(r.text));
      }
    }
    before = after;
  }
  return line.join("");
}

describe("macOS 2벌식 바꿔 끼우기 → 터미널", () => {
  test("실측 순서대로 치면 셸에 한글 · 하나가 그대로 간다 ('ㅎㄱ' · 'ㅎ나'가 아니다)", () => {
    expect(shellLine(HANGUL_TRACE)).toBe("한글");
    expect(shellLine(HANA_TRACE)).toBe("하나");
  });
  test("조합 단계는 DEL 하나 + 새 음절", () => {
    expect(hangulReplacement("ㅎ", "하")).toEqual({ erase: 1, text: "하" });
    expect(hangulReplacement("echo 하", "echo 한")).toEqual({ erase: 1, text: "한" });
  });
  test("조합 중 백스페이스로 받침을 지우면 DEL + 앞 단계", () => {
    expect(hangulReplacement("한", "하")).toEqual({ erase: 1, text: "하" });
    expect(hangulReplacement("하", "ㅎ")).toEqual({ erase: 1, text: "ㅎ" });
  });
  test("확정만 하고 글자가 그대로면 아무것도 보내지 않는다", () => {
    expect(hangulReplacement("한", "한")).toBeUndefined();
  });
  test("한글이 아닌 자동 치환은 건드리지 않는다", () => {
    expect(hangulReplacement("a --", "a —")).toBeUndefined();
    expect(hangulReplacement('say "', "say “")).toBeUndefined();
  });
  test("끝이 아닌 자리의 변경은 건드리지 않는다 — DEL로는 그 자리에 닿지 않는다", () => {
    expect(hangulReplacement("하나둘", "한나둘")).toBeUndefined();
  });
});

// xterm 6 입력 경로 흉내 — CoreBrowserTerminal._keyDown/_keyUp/_inputEvent와 CompositionHelper 229 처리
function fakeTerm() {
  const ta = Object.assign(new EventTarget(), { value: "" });
  const sent: string[] = [];
  let keyDownSeen = false;
  ta.addEventListener("keydown", (ev) => {
    keyDownSeen = true;
    if ((ev as KeyboardEvent).keyCode === 229) {
      const old = ta.value;
      setTimeout(() => {
        if (ta.value.length > old.length) sent.push(ta.value.replace(old, ""));
      }, 0);
    }
  }, true);
  ta.addEventListener("keyup", () => (keyDownSeen = false), true);
  ta.addEventListener("keypress", (ev) => {
    sent.push(String.fromCharCode((ev as KeyboardEvent).keyCode)); // xterm _keyPress: 보내고 기본 동작을 막는다
  }, true);
  ta.addEventListener("input", (ev) => {
    const ie = ev as InputEvent;
    if (ie.data && ie.inputType === "insertText" && (!ie.composed || !keyDownSeen)) sent.push(ie.data);
  }, true);
  attachHangulReplace(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d));
  const key = (type: "keydown" | "keyup" | "keypress", keyCode = 229) =>
    ta.dispatchEvent(Object.assign(new Event(type), { keyCode }));
  const input = (inputType: string, after: string) => {
    const data = Array.from(after).slice(-1).join("");
    ta.dispatchEvent(new Event("beforeinput"));
    ta.value = after;
    ta.dispatchEvent(Object.assign(new Event("input", { composed: true }), { inputType, data }));
  };
  /** 셸이 받은 줄 — DEL은 앞 글자를 지운다 */
  const line = () => {
    const out: string[] = [];
    for (const d of sent) for (const c of Array.from(d)) c === "\x7f" ? out.pop() : out.push(c);
    return out.join("");
  };
  return { key, input, line, sent };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

// '안녕' 2벌식 (d k s s u d) — 키마다 바뀐 뒤 입력칸 값
const ANNYEONG: Ev[] = [
  ["insertText", "ㅇ"],
  ["insertReplacementText", "아"],
  ["insertReplacementText", "안"],
  ["insertText", "안ㄴ"], // ㄴㄴ은 겹받침이 아니라 새 음절
  ["insertReplacementText", "안녀"],
  ["insertReplacementText", "안녕"],
];

describe("빠르게 칠 때 첫 자모 — xterm이 버리는 insertText", () => {
  test("키가 겹치면 (앞 키를 떼기 전에 다음 키) 첫 자모를 직접 보내 '안녕'이 '녕'이 되지 않는다", async () => {
    const t = fakeTerm();
    for (const [type, after] of ANNYEONG) {
      t.input(type, after); // 앞 키는 아직 눌려 있다
      t.key("keyup"); // 앞 키를 뗀다 — 첫 키 앞에서는 아무 일 없다
      t.key("keydown"); // WKWebView: 이 키의 keydown(229)은 input 뒤에 온다
      await tick();
    }
    t.key("keyup");
    expect(t.line()).toBe("안녕");
  });
  test("겹치지 않게 치면 xterm이 보낸 것만 간다 — 두 번 가지 않는다", async () => {
    const t = fakeTerm();
    for (const [type, after] of ANNYEONG) {
      t.input(type, after);
      t.key("keydown");
      t.key("keyup");
      await tick();
    }
    expect(t.line()).toBe("안녕");
  });
  test("keydown(229)이 input보다 먼저 오는 엔진에서는 xterm의 입력칸 비교에 맡긴다 — 두 번 가지 않는다", async () => {
    const t = fakeTerm();
    t.key("keydown");
    t.input("insertText", "ㅇ");
    await tick();
    t.key("keyup");
    expect(t.sent).toEqual(["ㅇ"]);
  });
  test("한글 모드에서 키가 겹치면 공백도 직접 보낸다 — '10 가'가 '10가'가 되지 않는다", async () => {
    const t = fakeTerm();
    t.key("keydown", 48); // '0'은 keypress로 간다 (입력기가 거치지 않는 키)
    t.key("keypress", 48);
    t.input("insertText", " "); // 공백은 input으로 — '0'을 아직 누르고 있다
    t.key("keyup", 48);
    t.key("keydown"); // 공백의 keydown(229)은 input 뒤에
    t.key("keyup");
    await tick();
    expect(t.line()).toBe("0 ");
  });
  test("keypress로 이미 보낸 글자는 다시 보내지 않는다", async () => {
    const t = fakeTerm();
    t.key("keydown", 49);
    t.key("keypress", 49);
    t.input("insertText", "1"); // 엔진이 keypress를 막지 못해 input이 와도
    t.key("keyup", 49);
    await tick();
    expect(t.sent).toEqual(["1"]);
  });
});

describe("macOS 스페이스 두 번 마침표", () => {
  test("끝 공백이 '. '로 바뀌면 마침표로 본다", () => {
    expect(isPeriodSubstitution("가 ", "가. ")).toBe(true);
    expect(isPeriodSubstitution("가", "가. ")).toBe(false);
    expect(isPeriodSubstitution("가 ", "가 ")).toBe(false);
    // WKWebView 실측 — 끝 공백이 U+00A0
    expect(isPeriodSubstitution("가\u00a0", "가.\u00a0")).toBe(true);
    expect(isPeriodSubstitution("가\u00a0", "가.")).toBe(false);
  });
  test("한글 모드 '가 1 0 가' — 두 번째 공백이 마침표로 바뀌어도 셸에는 공백 하나가 간다", async () => {
    const t = fakeTerm();
    t.input("insertText", "가 "); // 한글 모드 공백은 입력칸에 쌓인다 (xterm이 keypress로 보낸 뒤라 여기서는 흉내만)
    t.sent.length = 0;
    t.input("insertReplacementText", "가. "); // 숫자는 입력칸에 없다 — macOS가 두 공백으로 본다
    t.key("keydown");
    t.key("keyup");
    await tick();
    expect(t.sent).toEqual([" "]);
  });
});
