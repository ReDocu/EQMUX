// 컨트롤 센터 사전 (ControlCenter.tsx · TranscriptPane.tsx)
// 공용 용어(세션·워크트리·재개 등)는 common.ts가 정본 — 여기는 이 화면 고유 문구만 담는다.
export const dict: Record<string, string> = {
  // ── ControlCenter — 헬퍼·에러 ──
  셸: "Shell",

  // ── 세션 메뉴 ──
  "브라우저 dev — 실측 없음": "Browser dev — no live data",
  "세션 상세": "Session details",
  "트랜스크립트 열기": "Open transcript",
  "역할 세션 제거…": "Remove role session…",
  "터미널 제거": "Remove terminal",
  "페인으로 점프": "Jump to pane",

  // ── 페인 그리드 ──
  "클릭하면 줌 토글 · 우클릭 세션 메뉴": "Click to toggle zoom · right-click for session menu",
  "더블클릭하면 줌 토글 · 우클릭 세션 메뉴": "Double-click to toggle zoom · right-click for session menu",
  "승인 대기 중인 도구 요청 — y/n은 이 페인에 입력": "Tool request awaiting approval — type y/n in this pane",
  "클릭하면 이 페인을 Focus로 잡습니다 — 답은 여기에 직접 입력합니다":
    "Click to grab this pane with Focus — the answer is typed here",
  "Focus — 가장 오래 기다린 페인을 전체 화면으로 잡습니다. 답은 터미널에 직접 입력합니다":
    "Focus — grabs the longest-waiting pane fullscreen. The answer is typed in the terminal",
  "응답 대기": "Awaiting answer",
  "Shift+ESC 종료": "Shift+ESC to exit",
  "ESC는 터미널로 · 나가기는 Shift+ESC": "ESC goes to the terminal · leave with Shift+ESC",
  "이 자리에서 재개 — --resume · 대화 복원":
    "Resume in place — --resume · restores the conversation",
  "재개 — 대화 복원": "Resume — restore conversation",

  // ── 상태바 ──
  "세션이 쓰는 메모리": "Memory used by sessions",
  "이벤트 · 저장 상태": "Events · storage status",
  이벤트: "Events",
  "(실측)": "(live)",
  "(목)": "(mock)",
  "저장 (실측)": "Storage (live)",
  "저장 (목)": "Storage (mock)",
  "30일 · 세션당 1,000줄 보존": "Kept 30 days · 1,000 lines per session",

  // ── 저장 기록 초기화 (FR-C-52) ──
  "기록 비우기": "Clear history",
  "저장 기록 초기화": "Clear stored history",
  "이 워크스페이스에 저장된 줄과 검색 색인을 비웁니다 — 화면 스크롤백은 그대로":
    "Clears the lines and search index stored for this workspace — on-screen scrollback stays",
  "저장된 스크롤백과 검색 색인을 모두 비우고 WAL을 접습니다. 세션 목록·이벤트·대화·재개 정보와 화면에 떠 있는 스크롤백은 그대로 남습니다. 되돌릴 수 없습니다.":
    "Empties the stored scrollback and its search index, then truncates the WAL. Sessions, events, conversations, resume anchors and the scrollback on screen all stay. This cannot be undone.",
  "비우는 중…": "Clearing…",
  "초기화 실패": "Clear failed",

  // ── 상단 바 ──
  트랜스크립트: "Transcript",
  "새 터미널 셸 선택": "Choose shell for new terminals",
  "새로 추가하는 터미널부터 적용됩니다": "Applies to newly added terminals",
  "그리드로 복귀": "Back to grid",
  "페인 배치": "Pane layout",
  "터미널 전체 화면 — Shift+ESC로 종료": "Terminal fullscreen — Shift+ESC to exit",
  "임무 · 캐스팅 · 팀 편성": "Missions · casting · team composition",
  팀: "Team",
  "임무 배정…": "Assign missions…",
  "팀 캐스팅…": "Team casting…",
  "팀 편성…": "Team composition…",
  "전체 화면 종료": "Exit fullscreen",

  // ── 워크스페이스·슬롯 한도 ──
  "동시에 열 수 있는 워크스페이스는 {n}개입니다 — 하나를 닫고 다시 시도하세요":
    "You can keep {n} workspaces open at once — close one and try again",
  "빈 슬롯에 세션 추가 — Claude Code · Codex · 기본 터미널":
    "Add a session to an empty slot — Claude Code · Codex · default terminal",
  // ── 에이전트 기동 ──
  "에이전트 기동": "Start agent",
  "이 셸을 끝내고 역할·권한·훅이 붙은 에이전트로 다시 엽니다":
    "Ends this shell and reopens it as an agent wired with its role, permissions, and hooks",
  // ── 종료된 슬롯 화면 ──
  "프로세스 종료": "Process ended",
  "이 슬롯을 비우고 새 세션을 추가합니다": "Frees this slot and adds a new session",
  "트랜스크립트 없음": "no transcript",
  "남긴 출력 보기": "View what it left behind",
  "로컬 폴더": "Local folder",
  "브랜치": "Branch",
  "git 패널에서 보기": "View in git panel",
  "변경 {n}": "{n} changed",
  "워크트리": "Worktrees",
  "메인": "MAIN",
  "외부": "EXTERNAL",
  // 워크트리 정리 (FR-E-64 개정)
  정리: "Clean up",
  "정리하는 중…": "Cleaning up…",
  "워크트리 정리 — 폴더를 지우고, 머지된 브랜치도 지웁니다": "Clean up worktree — removes the folder, and the branch if merged",
  "이 워크트리에서 도는 세션이 있습니다 — 세션을 먼저 제거하면 정리할 수 있습니다":
    "A session runs in this worktree — remove that session first, then you can clean it up",
  "워크트리 {name}을(를) 정리할까요?": "Clean up worktree {name}?",
  "워크트리 폴더를 지웁니다. 커밋하지 않은 변경이나 새 파일이 있으면 git이 거절해 아무것도 지우지 않습니다. 무시 파일(node_modules · 빌드 출력)은 함께 지워집니다.":
    "Removes the worktree folder. If it has uncommitted changes or new files, git refuses and nothing is removed. Ignored files (node_modules, build output) go with it.",
  "브랜치는 머지된 경우에만 지우고, 머지되지 않은 커밋이 있으면 남깁니다.":
    "The branch is deleted only if merged — with unmerged commits it stays.",
  "커밋하지 않은 변경이나 새 파일이 있어 지우지 않았습니다 — 그 워크트리에서 커밋하거나 치운 뒤 다시 누릅니다":
    "Not removed — it has uncommitted changes or new files. Commit or clear them in that worktree, then try again",
  "잠긴 워크트리라 지우지 않았습니다 — 잠근 까닭을 확인하고 git worktree unlock 뒤 다시 누릅니다":
    "Not removed — the worktree is locked. Check why it was locked, run git worktree unlock, then try again",
  "워크트리를 지웠습니다. 브랜치 {b}은(는) 머지되지 않은 커밋이 있어 남겼습니다 — git 화면에서 머지하거나 지웁니다":
    "Worktree removed. Branch {b} has unmerged commits, so it was kept — merge or delete it in the git screen",
  "워크트리를 지웠습니다. 브랜치 {b}은(는) 남겼습니다 — {cause}": "Worktree removed. Branch {b} was kept — {cause}",
  "워크트리와 브랜치 {b}을(를) 정리했습니다": "Cleaned up the worktree and branch {b}",
  "워크트리를 정리했습니다": "Cleaned up the worktree",
  "앱 내 파일 탐색기에서 열기": "Open in the in-app file explorer",
  "레일 접기": "Collapse rail",
  "레일 펼치기": "Expand rail",
  "닫기 (ESC)": "Close (ESC)",

  // ── 세션 추가·제거 다이얼로그 ──
  "슬롯 사용 중": "slots in use",
  "역할 없이 즉시 시작 · 언제든 역할 부여 가능": "Starts instantly without a role · assign one anytime",
  "클로드코드 에이전트 열기": "Open Claude Code agent",
  "에이전트 열기": "Open agent",
  엔진: "Engine",
  "페르소나·직무를 정해 바로 기동 · 역할·권한 플래그·훅이 붙은 유일한 경로":
    "Pick a persona and job and launch right away · the only path that carries the role, permission flags and hooks",
  "페르소나·직무를 정해 바로 기동 · 역할·권한 플래그·훅이 붙은 유일한 경로 (Claude Code · Codex)":
    "Pick a persona and job and launch right away · the only path that carries the role, permission flags and hooks (Claude Code · Codex)",
  "PATH에 {cmd}이(가) 없습니다 — 설치 후 설정 > CLI 에이전트에서 다시 확인하세요":
    "{cmd} is not on PATH — install it, then re-check under Settings > CLI agents",
  "{name} 열기": "Open {name}",
  "셸에서 {cmd} 실행 · 역할·훅·재개는 붙지 않고 관제에는 실행 중으로만 보입니다":
    "Runs {cmd} in a shell · no role, hooks or resume attach; control center only shows it running",
  "PATH에 claude가 없습니다 — 설치 후 설정 > CLI 에이전트에서 다시 확인하세요":
    "claude is not on PATH — install it, then re-check under Settings > CLI agents",
  "기본 터미널 열기": "Open default terminal",
  "남은 페르소나가 없습니다": "No personas left",
  "워크트리 격리 — .eqmux/worktrees/<세션> · 전용 브랜치 eqmux/<세션>":
    "Worktree isolation — .eqmux/worktrees/<session> · dedicated branch eqmux/<session>",
  "의존성(node_modules 등)은 워크트리마다 별도입니다. 제거 시 워크트리는 남습니다 — 머지한 뒤 레일의 [정리]로 치웁니다":
    "Dependencies (node_modules etc.) are separate per worktree. The worktree remains on removal — merge, then clear it with [Clean up] in the rail",
  "역할 세션 제거": "Remove role session",
  "세션 제거": "Remove session",

  // ── 설정 > CLI 에이전트 ──
  "CLI 에이전트": "CLI agents",
  "PATH 실측 — 설치된 것만 세션 추가에서 열 수 있습니다. 감지 목록과 같은 명부라, 열 수 있는 것은 관제에도 잡힙니다.":
    "Measured against PATH — only installed CLIs can be opened from Add session. Same roster as detection, so anything you can open also shows up in the control center.",
  "확인 중…": "Checking…",
  "관리 실행": "Managed launch",
  "역할·권한 플래그·훅·재개가 붙습니다. 세션 추가의 [에이전트 열기]가 이 경로입니다.":
    "Carries the role, permission flags, hooks and resume. [Open agent] in Add session uses this path.",
  "셸 실행": "Shell launch",
  "셸에 명령을 치는 것과 같습니다 — 역할·훅·재개는 붙지 않고 관제에는 실행 중으로만 보입니다.":
    "Same as typing the command in a shell — no role, hooks or resume attach; the control center only shows it running.",
  "미설치": "Not installed",
  "PATH에 없습니다 — 세션 추가에 나오지 않습니다. 설치한 뒤 다시 확인하세요.":
    "Not on PATH — it does not appear in Add session. Install it, then re-check.",
  설치됨: "installed",
  없음: "missing",
  "다시 확인": "Re-check",
  "PATH를 다시 훑습니다": "Scans PATH again",

  // ── TranscriptPane ──
  "목 데이터": "Mock data",
  "cwd 최신 추정": "cwd-latest guess",
  실측: "live",
  "끝 2MB 창": "last-2MB window",
  "건너뜀 {n}줄": "{n} lines skipped",
  "터미널 기록에서 읽음": "Read from terminal history",
  출처: "Source",
  "출처 {path} — 클릭하면 경로를 복사합니다": "Source {path} — click to copy the path",
  "▸ 사람": "▸ Human",
  "⚙ 도구": "⚙ Tool",
  에이전트: "Agent",
  "참조만 저장 (V2)": "Reference only (V2)",
  "검색": "Search",
  "세션 저장 — 스크롤백 전체(디스크 포함)를 평문 .txt로 내보냅니다": "Save session — export the full scrollback (including disk) as plain .txt",
  "저장 중…": "Saving…",
  "세션 저장": "Save session",
  "트랜스크립트 없음 — 에이전트 로그도 스크롤백도 아직 없습니다": "No transcript — no agent log or scrollback yet",
  "트랜스크립트를 인식할 수 없어 스크롤백으로 표시합니다":
    "Transcript not recognized — showing scrollback instead",
  "트랜스크립트 없음 (목)": "No transcript (mock)",
  // 0.5 시안 Yd4E5 (W1)
  "사람 → {name}": "Human → {name}",
  "턴 검색…": "Search turns…",
  "턴 개요": "Turn outline",
  "대화 로그": "Conversation log",
  "{name}에게 입력 보내기": "Send input to {name}",
  // 터미널에 앱이 찍는 경계 줄 (U154)
  "이전 세션 스크롤백 · 마지막 {n}줄 재생": "Previous session scrollback · replaying last {n} lines",
  "웹뷰 재시작 — 실행 중인 세션에 재부착": "Webview restarted — reattached to the running session",
  "새 세션 시작": "New session started",
  "제거하면 프로세스가 끝나고 임무 배정이 풀립니다. 슬롯은 .eqmux/team.json(팀이 같이 쓰는 파일)에서 바로 빠집니다. 이 세션의 대화는 다시 재개할 수 없습니다 — 같은 사람으로 다시 만들면 새 대화로 시작합니다.":
    "Removing ends the process and unassigns its missions. The slot leaves .eqmux/team.json (a file the team shares) right away. This session's conversation can't be resumed again; recreating the same person starts a new conversation.",
  "제거 — 대화 기록 잃음": "Remove — lose the conversation",
  "재개하지 못했습니다 — {err}": "Couldn't resume — {err}",
  "에이전트를 띄우지 못했습니다 — {err}": "Couldn't start the agent — {err}",
  // Rust(lib.rs) format! 오류 — tErr가 틀로 맞춘다 (U125 · B207)
  "작업 폴더가 없습니다: {cwd} — 재개는 같은 폴더에서만 됩니다": "Working folder not found: {cwd} — resume works only in the same folder",
  "작업 폴더가 없습니다: {cwd} — 폴더를 되돌리거나 세션을 다시 만드세요": "Working folder not found: {cwd} — restore the folder or recreate the session",
  "실행 실패 — {err}": "Failed to start — {err}",
  "세션 시작 실패 — {err}": "Session failed to start — {err}",
  "승인 · 질문을 기다리는 중입니다 — 터미널에서 읽고 답하세요": "Waiting on an approval or question — read and answer it in the terminal",
  전송: "Send",

  // ── 0.5 W3 · 확인창·페인 헤더·주의 칩·세션 이름 ──
  "{name} 중지": "Stop {name}",
  "이 세션의 프로세스를 끝냅니다. 하던 턴은 멈추고, 대화는 나중에 재개로 이어 갈 수 있습니다.": "This ends the session's process. The current turn stops; you can pick the conversation up later with Resume.",
  "이 세션의 프로세스를 끝냅니다. 하던 턴은 멈추고, 이 세션은 재개할 수 없어 되돌릴 수 없습니다.": "This ends the session's process. The current turn stops, and this session can't be resumed — this can't be undone.",
  "{name} 제거": "Remove {name}",
  "셸 프로세스가 종료되고 이 페인의 화면이 닫힙니다. 되돌릴 수 없습니다.": "The shell process ends and this pane closes. This can't be undone.",
  "메시지 {n}건": "{n} messages",
  "메시지 1건": "1 message",
  "손으로 띄운 에이전트라 자동으로 넣지 않습니다": "Started by hand, so messages aren't typed in automatically",
  "넣기": "Insert",
  "✓ 턴 끝남 · 보고 전": "✓ Turn ended · no report yet",
  "맡은 handoff·ask에 아직 report --done이 없습니다": "No report --done yet for the handoff or ask it received",
  "보고 요청": "Ask for report",
  "이 세션에 결과를 report --done으로 알려 달라는 ask를 보냅니다": "Sends this session an ask to report its result with report --done",
  "맡은 일의 결과를 eqmux report --done 으로 알려 주세요": "Please report the result of your task with eqmux report --done",
  "✓ 완료 보고": "✓ Reported done",
  "✓ 턴 끝남": "✓ Turn ended",
  "나머지 신호 보기": "Show other signals",
  "작업 폴더 열기": "Open working folder",
  "폴더를 열 수 없습니다": "Couldn't open the folder",
  "{engine} 기동": "Start {engine}",
  "다음 미확인으로 (Ctrl+Shift+U) — 누를 때마다 기다리는 페인을 차례로 잡습니다. 답은 터미널에 직접 입력합니다": "Next unseen (Ctrl+Shift+U) — each press moves to the next waiting pane. Answer directly in the terminal",
  "비우면 {auto} · 역할 세션은 페르소나 이름": "Leave empty for {auto} · role sessions use the persona name",
  "{name} 쓰기": "Use {name}",
  "PATH에 {cmd}이(가) 없습니다 — 아래 명령으로 설치한 뒤 다시 감지하세요": "{cmd} isn't on PATH — install it with the command below, then detect again",
  "다시 감지": "Detect again",
  "쌓인 메시지 {n}건": "{n} queued messages",
  "승인 창이 떠 있으면 먼저 답하세요. 넣으면 본문과 Enter가 그 페인에 들어갑니다.": "If an approval prompt is open, answer it first. Inserting types the text and Enter into that pane.",
  "페인에 치던 줄이 있어 넣지 않았습니다 — 줄을 비우고 다시 누르세요": "Not inserted — there's a half-typed line in the pane. Clear it and try again",
  "재개 실패": "Resume failed",
  "24자까지 쓸 수 있습니다": "Up to 24 characters",
  "공백과 @는 쓸 수 없습니다": "Spaces and @ aren't allowed",
  "이 워크스페이스에서 이미 쓰는 이름입니다": "This name is already used in this workspace",

  // ── 0.5 W3 · 상주 상태 줄·새로 시작 ──
  "새로 시작 (요약만 넘김 · 이전 대화는 잇지 않음)": "Start fresh (carry summary only · doesn't continue the old conversation)",
  "{agent} 실행 중 — 손으로 띄워 역할·훅이 붙지 않았습니다": "{agent} running — started by hand, so no role or hooks are attached",
  "에이전트 없음 — 직무 권한을 찾을 수 없어 기동할 수 없습니다. 역할을 다시 지정하세요": "No agent — can't start because the job's permissions weren't found. Reassign the role",
  "에이전트 없음 — PATH에 {cmd}이(가) 없어 기동할 수 없습니다": "No agent — can't start because {cmd} isn't on PATH",
  "에이전트 없음": "No agent",

  // ── 0.5 W3 · 시안 적용 — 관제·확인창·세션 만들기 ──
  "{no} {name} 세션을 중지할까요?": "Stop session {no} {name}?",
  "실행 중인 {engine} 프로세스가 즉시 종료됩니다. 대화 기록과 슬롯은 남고, 이 세션은 재개할 수 있습니다.": "The running {engine} process ends immediately. The conversation and slot stay, and this session can be resumed.",
  "실행 중인 {engine} 프로세스가 즉시 종료됩니다. 대화 기록과 슬롯은 남지만, 이 세션은 재개할 수 없습니다.": "The running {engine} process ends immediately. The conversation and slot stay, but this session can't be resumed.",
  "{no} {name} 역할 세션을 제거할까요?": "Remove role session {no} {name}?",
  "{no} {name} 기본 터미널을 제거할까요?": "Remove default terminal {no} {name}?",
  "셸 프로세스를 끝내고 이 슬롯({no})을 비웁니다. 되돌릴 수 없습니다. 스크롤백은 30일 보존 규칙대로 남습니다.": "Ends the shell process and frees slot {no}. This can't be undone. Scrollback is kept under the 30-day retention rule.",
  "승인 대기 중": "waiting for approval",
  "열린 handoff": "Open handoff",
  "있음 — 중지해도 기록에 남습니다": "yes — it stays in the ledger after stopping",
  "종료됨": "Exited",
  "메시지 {n}": "{n} msgs",
  "✓ 보고 전": "✓ No report",
  "슬롯 비우기…": "Clear slot…",
  "중지…": "Stop…",
  "빈 슬롯": "Empty slot",
  "슬롯 {no}에 세션 만들기": "New session in slot {no}",
  "세션 종류": "Session type",
  "비워 두면 {name}": "Empty = {name}",
  "24자 이내 · 공백·@·줄바꿈 불가 · 만들 때 한 번 정해져 폴더 이름이 바뀌어도 그대로": "Up to 24 characters · no spaces, @ or line breaks · set once at creation, kept even if the folder is renamed",
  "{name}에 쌓인 메시지 {n}건": "{n} messages queued for {name}",
  "{name}에 쌓인 메시지 1건": "1 message queued for {name}",
  "승인 창이 떠 있으면 먼저 답하세요. 넣기는 본문과 Enter를 그대로 보냅니다.": "If an approval prompt is open, answer it first. Insert types the text and Enter as-is.",
  "{n}건 넣기": "Insert {n}",
  "{name}에게 보고 요청": "Ask {name} for a report",
  "이 메시지가 그 세션에 들어갑니다. 앱이 스스로 보내지 않습니다.": "This message goes into that session. The app never sends it on its own.",

  // ── 0.5 W3 · 시안 적용 — 대시보드 ──
  "열린 워크스페이스 {m} · 주의 정렬: waiting › dead › 확인 필요 › busy › idle": "Open workspaces {m} · attention order: waiting › dead › needs check › busy › idle",
  "{n} 세션": "{n} sessions",
  "전체 세션": "All sessions",
  "행동 필요": "Needs action",
  "확인 필요": "Needs check",
  "행동": "Action",
  "실행 중": "Running", // 대시보드 지표 — 사이드 패널의 '실행'(Run)과 원문을 가른다 (B80)
  // ── 0.5.x QA eqmux-08 ──
  "기다리는 에이전트 · 열린 워크스페이스": "Waiting agents · open workspaces",
  "열린 워크스페이스 세션의 미확인 해제": "Clear unseen marks in open workspaces",
  "슬롯 비우고 새로 만들기…": "Free slot and create new…",
  "비우고 새로 만들기": "Free and create new",
  "{no} {name} 슬롯을 비우고 새로 만들까요?": "Free slot {no} {name} and create a new session?",
  "엔진이 설치되지 않아 기동할 수 없습니다 — 설치 후 다시 감지하세요": "The engine isn't installed, so it can't start — install it, then re-detect",
  "빈 슬롯이 없습니다 — 슬롯을 비운 뒤 만드세요": "No free slot — free a slot first",
  "이 워크스페이스에서 볼 페인 — 누를 때마다 차례로 잡습니다. 답은 터미널에 직접 입력합니다. 모든 워크스페이스는 Ctrl+Shift+U":
    "Panes to check in this workspace — each click takes the next. Answer in the terminal. Ctrl+Shift+U goes across all workspaces",
  "✓ 보고함 · 완료 표시 없음": "✓ Reported · not marked done",
  "✓ 완료 표시 없음": "✓ Not marked done",
  "진척 보고는 받았지만 맡은 handoff·ask에 아직 report --done이 없습니다": "Progress was reported, but the assigned handoff/ask has no report --done yet",
  "슬롯 엔진과 다른 에이전트가 실행 중입니다 — 손으로 띄워 역할·훅이 붙지 않았을 수 있습니다":
    "A different agent than the slot engine is running — started by hand, so the role and hooks may not be attached",
  "슬롯 {slot} · 실행 중 {run}": "Slot {slot} · running {run}",
  "역할 지정은 세션 상세에서": "Assign a role in session details",
  "실행 중인 {engine} 프로세스가 즉시 종료됩니다. 스크롤백과 슬롯은 남고, 재개할 수 없습니다.":
    "The running {engine} process ends immediately. The scrollback and slot stay; it can't be resumed.",
  미확인: "Unseen",
  // ── 0.5.x QA eqmux-08 2차 (U29) — 영어 화면은 예전 모노 대문자 표기 그대로 ──
  "슬롯 목록": "SLOTS",
  "세션 1개": "1 SESSION",
  "세션 {n}개": "{n} SESSIONS",
  "엔진 1종": "1 ENGINE",
  "엔진 {n}종": "{n} ENGINES",
  "터미널 {n}개 실행 중": "{n} terminals running",
  "터미널 1개 실행 중": "1 terminal running",
  "출력 {k}K": "OUTPUT {k}K",
  "저장 {kb} KB · {n}줄": "WAL {kb} KB · {n} lines",
  "저장 기록 없음": "No saved history",
  "메모리 {mb} MB": "MEM {mb} MB",
  "세션 {n}/{max} · 터미널 집중": "{n}/{max} SESSIONS · TERMINAL FOCUS",

  // ── 0.6 W7: 같은 파일 동시 편집 (§13-1) ──
  "편집 도구로 고친 것만 잡습니다 (Bash · Codex 제외)": "Only catches edits made with edit tools (not Bash or Codex)",
  "{names}이(가) 동시에 편집 중": "{names} are editing the same file",
  "{names}이(가) {path}을(를) 동시에 편집 중": "{names} are editing {path} at the same time",
  "{name}에게 알리기": "Tell {name}",
  "같은 파일에 새 편집이 오면 다시 뜹니다": "Comes back if the same file is edited again",
  "동시 편집 · {path}": "Concurrent edit · {path}",
  "동시 편집": "Concurrent edit",
  "{path}을(를) {others}도 방금 편집했습니다. 서로 덮어쓰지 않게 {others}와(과) 나눠 맡아 주세요.":
    "{others} also just edited {path}. Split the work with {others} so you don't overwrite each other.",
  // ── 0.6 W7: 상한으로 버려진 메시지 (§2 M3) ──
  버려짐: "Dropped",
  "받는 세션의 대기가 50건을 넘어 오래된 것부터 버렸습니다 — 원문은 대화 기록에 남아 있습니다":
    "The recipient's queue passed 50, so the oldest were dropped. The original stays in the conversation history",
  // ── 0.6 W7: 승인함 (§13-4) ──
  허용: "Allow",
  거부: "Deny",
  "페인으로 가기": "Go to pane",
  "이미 페인에서 답했습니다 — 아무것도 넣지 않았습니다": "Already answered in the pane. Nothing was sent",
  "지금은 다른 것을 기다립니다 — 페인에서 답하세요": "It's waiting on something else now. Answer in the pane",
  "이 세션은 앱에서 답할 수 없습니다 — 페인에서 답하세요": "This session can't be answered from the app. Answer in the pane",
  "질문에 답 대기 — 페인에서 고릅니다": "Waiting for an answer to a question. Choose in the pane",
  "계획 승인 대기 — 페인에서 고릅니다": "Waiting for plan approval. Choose in the pane",
  // ── 0.6 W7: 멈춤 배지 · 자리 비운 사이 요약 (A5 · §13-5) ──
  "멈춤? · 10분째 훅 없음": "Stalled? · no hooks for 10 min",
  "멈춤?": "Stalled?",
  "훅이 10분째 없습니다 — 출력이 흐르는 긴 명령이면 그대로 두세요. 멈췄으면 터미널에서 Ctrl+C나 [중지]":
    "No hooks for 10 minutes. If a long command is still printing, leave it. If it's stuck, press Ctrl+C in the terminal or [Stop]",
  "자리 비운 사이 · {ago}부터 · 세션 {n}개가 바뀌었습니다": "While you were away · since {ago} · {n} sessions changed",
  "받은 메시지 {n}": "{n} received",
  "보낸 메시지 {n}": "{n} sent",
  // ── 0.6 W7: 하루 비용 예산 (§13-6) ──
  "오늘 비용": "Today's cost",
  "모든 워크스페이스의 오늘 비용 합계 · 예산은 설정 › 알림": "Today's cost across all workspaces · set a budget in Settings › Notifications",
  "오늘 비용이 예산 ${budget}을(를) 넘었습니다": "Today's cost passed the ${budget} budget",
  "지금 ${usd} · 세션은 멈추지 않습니다": "Now ${usd} · sessions keep running",
  "{name} · 메시지": "{name} · message",
  "검토 →": "Review →",
  "보내는 중": "Sending",
  "입력란에 넣었습니다 — 에이전트가 이 메시지로 턴을 시작하면 전달됨으로 바뀝니다": "Put in the input box — turns to Delivered when the agent starts a turn with it",
  "모든 임무": "All missions",
  "그 임무 담당 세션이 보냈거나 받은 메시지만": "Only messages sent or received by that mission's sessions",
  "{window} 한도 {pct}%": "{window} limit {pct}%",
  "5시간": "5-hour",
  "7일": "7-day",
  "한도 소진": "Limit reached",
  "한도 소진 · {at} 재설정": "Limit reached · resets {at}",
  "메시지는 쌓아 두었다가 한도가 풀리면 넣습니다": "Messages are held and sent once the limit resets",
  "컨텍스트 {pct}% 사용 — 높으면 /compact나 다른 세션으로 넘김을 생각하세요": "Context {pct}% used — when high, consider /compact or handing off to another session",
  "한도 재설정 {at}": "Limit resets {at}",
  "판정 근거": "Why this status",
  "{event} 뒤로 훅 없음 · {ago}": "No hooks since {event} · {ago}",
  "직접 띄운 claude를 붙임": "Adopted a hand-started claude",
  "세션 레지스트리 재확인": "Session registry rescan",
  "프로세스 종료 · {note}": "Process ended · {note}",
  "붙였던 claude가 사라짐": "Adopted claude went away",
  "엔진 CLI 버전": "Engine CLI version",
  "열린 워크스페이스": "Open workspaces",
  긴급: "Urgent",
  "{name}이(가) 담당 밖 {path}을(를) 편집": "{name} edited {path} outside its ownership",
  "담당: {owns}": "Owns: {owns}",
  // 0.6 QA eqmux-17: 승인함 · 상태 이름 (U122 · U157 · U158 · B212 · B237)
  "열린 워크스페이스 {m} · 주의 정렬: {order}": "{m} open workspaces · attention order: {order}",
  "도구 승인": "tool approval",
  "질문 — 페인에서 고릅니다": "question. Choose in the pane",
  "계획 승인 — 페인에서 고릅니다": "plan approval. Choose in the pane",
  "승인함 · 모든 워크스페이스": "Approvals · all workspaces",
  "응답을 기다리는 세션": "Sessions waiting for you",
  "열린 워크스페이스의 종료된 세션": "Ended sessions in open workspaces",
  "앱이 기다리는 시간이 지났습니다 — 페인에서 답하세요": "The app stopped waiting for this one. Answer in the pane",
  "승인을 전하지 못했습니다 — 페인에서 답하세요": "Couldn't deliver the answer. Answer in the pane",
  // 훅 점검 1번: 카드마다 한 장 · 받았음 알림
  "도구 승인 {n}건": "{n} tool approvals",
  "허용을 보냈습니다 — 페인에서 먼저 답했다면 그 답이 이깁니다": "Allow sent. If you already answered in the pane, that answer stands",
  "거부를 보냈습니다 — 페인에서 먼저 답했다면 그 답이 이깁니다": "Deny sent. If you already answered in the pane, that answer stands",
  // 구현 요청 B 6번: 승인함 [이 실행 동안 허용] (사용자 결정 2026-12-24 "이 실행 동안만")
  "이 실행 동안 허용": "Allow for this run",
  "이 실행 동안 — 재개·권한 재시작하면 다시 묻습니다": "For this run only. It asks again after a resume or a permission restart",
  "이 실행 동안 허용을 보냈습니다 — 페인에서 먼저 답했다면 그 답이 이깁니다":
    "Allow for this run sent. If you already answered in the pane, that answer stands",
  "도구 승인은 승인함에서 · 질문 · 계획은 페인에서": "Tool approvals in the approvals list · questions and plans in the pane",
  // 경계 작업 10번: 승인함 카드의 [이 폴더 같이 쓰기]
  "이 폴더 같이 쓰기": "Share this folder",
  "{dir} 를 같이 써도 되는 폴더에 넣고 이번 호출을 허용합니다 — 다음부터 이 폴더는 묻지 않습니다":
    "Adds {dir} to the allowed folders and allows this call. Agents won't ask about this folder again",
  "허용했고, 같이 써도 되는 폴더에 넣었습니다: {dir} — 설정 › 보안에서 뺄 수 있습니다":
    "Allowed, and added to the allowed folders: {dir}. You can remove it in Settings › Security",
  "이 폴더는 같이 쓸 수 없습니다 — 아무것도 허용하지 않았습니다. 페인에서 답하세요":
    "This folder can't be shared. Nothing was allowed. Answer in the pane",
  "같이 쓸 폴더: {dir}": "Folder to share: {dir}",
  "설정을 읽지 못해 폴더를 넣을 수 없습니다 — 아무것도 허용하지 않았습니다. 페인에서 답하세요":
    "Settings couldn't be read, so the folder can't be added. Nothing was allowed. Answer in the pane",
  // 0.6 QA eqmux-17: 빠진 원문 (B195) · 진단 복사 실패 (B197)
  "열린 창을 먼저 닫으세요": "Close the open window first",
  "진단 정보를 클립보드에 넣지 못했습니다 — 다시 눌러 주세요": "Couldn't put the diagnostic info on the clipboard. Try again",
  // 0.6.2 QA eqmux-ce: 종료된 기본 터미널 셸 다시 열기 (S25)
  "같은 슬롯 · 같은 이름 · 같은 셸로 다시 엽니다": "Reopens in the same slot with the same name and shell",
};
