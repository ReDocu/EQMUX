// 셸 통합 (FR-C-26 · PRD A 셸 통합) — 셸 페인 시작 파일(write_shell_init)이 심은 OSC 133 표식을 PTY 출력에서 읽는다.
//   ESC ] 133 ; A BEL                       프롬프트 시작
//   ESC ] 133 ; C ; cmdline_url=<%인코딩> BEL  명령 실행 시작 (명령문을 싣는다 — kitty와 같은 꼴)
//   ESC ] 133 ; D ; <종료 코드> BEL          명령 끝
// 끝맺음은 BEL 또는 ST(ESC \). 읽기 경계에서 잘린 표식은 다음 읽기와 이어 읽는다.
// 표식은 출력에서 빼지 않는다 — xterm.js와 vt100 둘 다 모르는 OSC는 그냥 버린다.
// 표식이 없는 세션(cmd · Git Bash · bash · fish, 시작 파일 없이 뜬 셸)에서는 명령을 기록하지 않는다 (FR-C-26).

/// 셸이 알린 명령 경계 하나
#[derive(Clone, Debug, PartialEq)]
pub enum ShellMark {
    Prompt,
    /// 명령 실행 시작 — 명령문은 셸이 실어 보낸 것 (없으면 None)
    Start(Option<String>),
    /// 명령 끝 — 종료 코드 (못 읽으면 None)
    End(Option<i32>),
}

const PREFIX: &[u8] = b"\x1b]133;";
/// 이보다 긴 본문은 표식이 아니라고 보고 버린다 — 끝맺음을 잃은 시퀀스가 메모리를 쥐지 않게
const BODY_MAX: usize = 16 * 1024;

#[derive(Default)]
pub struct OscScanner {
    /// PREFIX 중 맞춘 바이트 수 (본문 밖일 때)
    matched: usize,
    /// 본문을 모으는 중 — Some이면 PREFIX를 다 읽었다
    body: Option<Vec<u8>>,
    /// 본문 안에서 ESC를 봤다 — 다음이 '\'면 ST
    esc: bool,
}

impl OscScanner {
    /// 출력 한 덩어리를 읽어 (표식이 끝난 바로 뒤 바이트 위치, 표식)을 돌려준다.
    /// 위치는 ASCII 바이트(BEL · '\') 바로 뒤라 &str을 잘라도 글자 경계다
    pub fn feed(&mut self, data: &str) -> Vec<(usize, ShellMark)> {
        let mut out = Vec::new();
        for (i, &b) in data.as_bytes().iter().enumerate() {
            if let Some(body) = self.body.as_mut() {
                let end = match (self.esc, b) {
                    (_, 0x07) => true,
                    (true, b'\\') => true,
                    _ => false,
                };
                if end {
                    if let Some(m) = parse(body) {
                        out.push((i + 1, m));
                    }
                    self.body = None;
                    self.esc = false;
                    continue;
                }
                if self.esc {
                    body.push(0x1b); // ST가 아닌 ESC — 본문의 일부로 둔다 (표식 해석에서 걸러진다)
                }
                self.esc = b == 0x1b;
                if !self.esc {
                    body.push(b);
                }
                if body.len() > BODY_MAX {
                    self.body = None;
                    self.esc = false;
                }
                continue;
            }
            if b == PREFIX[self.matched] {
                self.matched += 1;
                if self.matched == PREFIX.len() {
                    self.matched = 0;
                    self.body = Some(Vec::new());
                }
            } else {
                self.matched = usize::from(b == PREFIX[0]);
            }
        }
        out
    }
}

fn parse(body: &[u8]) -> Option<ShellMark> {
    let s = std::str::from_utf8(body).ok()?;
    let mut parts = s.split(';');
    match parts.next()? {
        "A" => Some(ShellMark::Prompt),
        "C" => Some(ShellMark::Start(
            parts.find_map(|p| p.strip_prefix("cmdline_url=")).map(percent_decode).filter(|c| !c.trim().is_empty()),
        )),
        "D" => Some(ShellMark::End(parts.next().and_then(|c| c.trim().parse().ok()))),
        _ => None, // B(입력 시작) 등 — 기록에 쓰지 않는다
    }
}

/// %XX를 바이트로 — 깨진 꼴은 글자 그대로 둔다. UTF-8이 아니면 대체 문자로
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16);
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_marks_and_their_end_offsets() {
        let mut s = OscScanner::default();
        let data = "x\x1b]133;A\x07$ ls\r\n\x1b]133;C;cmdline_url=ls%20-la%3B%20echo\x07out\r\n\x1b]133;D;2\x1b\\";
        let got = s.feed(data);
        assert_eq!(got.len(), 3);
        assert_eq!(got[0].1, ShellMark::Prompt);
        assert_eq!(&data[..got[0].0], "x\x1b]133;A\x07");
        assert_eq!(got[1].1, ShellMark::Start(Some("ls -la; echo".into())));
        assert_eq!(got[2].1, ShellMark::End(Some(2)));
        assert_eq!(got[2].0, data.len(), "ST(ESC \\) 끝맺음");
    }

    #[test]
    fn joins_a_mark_split_across_reads() {
        let mut s = OscScanner::default();
        assert!(s.feed("abc\x1b]13").is_empty());
        assert!(s.feed("3;D;").is_empty());
        let got = s.feed("127\x07tail");
        assert_eq!(got, vec![(4, ShellMark::End(Some(127)))]);
    }

    #[test]
    fn decodes_utf8_command_and_ignores_others() {
        let mut s = OscScanner::default();
        // '한' = ED 95 9C
        let got = s.feed("\x1b]133;C;cmdline_url=echo%20%ED%95%9C\x07\x1b]133;B\x07\x1b]7;file://h/x\x07\x1b]133;D\x07");
        assert_eq!(got.iter().map(|g| g.1.clone()).collect::<Vec<_>>(), vec![ShellMark::Start(Some("echo 한".into())), ShellMark::End(None)]);
        assert_eq!(percent_decode("50%"), "50%", "깨진 꼴은 그대로");
        assert_eq!(percent_decode("%zz%41"), "%zzA");
    }

    #[test]
    fn a_runaway_body_is_dropped() {
        let mut s = OscScanner::default();
        let long = format!("\x1b]133;C;cmdline_url={}", "a".repeat(BODY_MAX + 10));
        assert!(s.feed(&long).is_empty());
        assert_eq!(s.feed("\x07\x1b]133;A\x07").len(), 1, "버린 뒤에도 다음 표식은 읽는다");
    }
}
