// 에이전트 런타임 (PRD D) — ClaudeCodeAdapter. Claude 고유 지식은 이 모듈에만 둔다 (FR-D-60).
// 상태의 1차 소스는 세션 레지스트리 파일(§10.1)이며 출력 파싱을 하지 않는다 (FR-D-10).
// 2차 소스는 훅 — `eqmux _hook`(PRD I)이 파이프로 넣어주는 이벤트를 apply_hook이 받는다.
// 두 소스 모두 Tracked diff → emit_state 한 경로로 나가므로 화면은 출처를 구분하지 않는다.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::mpsc::channel;
use std::sync::Mutex;
use std::time::Duration;

use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
#[cfg(not(windows))]
use tauri_plugin_notification::NotificationExt;

/// 추적 중인 에이전트 — 앱 세션(페인) ↔ Claude sessionId(FR-D-01 발급 UUID) 매핑
#[derive(Clone, Default)]
pub struct Tracked {
    pub app_session: String,
    pub ws: String,
    pub cwd: String,
    pub name: String,
    pub permission_mode: String,
    pub disallowed: Vec<String>,
    /// 묻지 않고 돌릴 명령 `Bash(<명령> *)` (구현 요청 B 5번) — 프런트가 보낸 역할 값. 재개가 돌던 값을 잇는다
    pub allowed: Vec<String>,
    pub last_status: String,
    pub last_waiting: Option<String>,
    pub pty_gen: u64,
    /// 훅 2차 소스가 채우는 것 (FR-D-15·18) — 현재 도구명·동시 서브에이전트 수
    pub activity: Option<String>,
    pub subagents: i64,
    /// statusLine 채널 (FR-D-19 · §10.4) — 세션 누적 비용 USD
    pub cost_usd: Option<f64>,
    /// 관측 저하 (FR-D-62·63, M34) — 레지스트리를 못 쓰는 중. 훅+프로세스 생존으로 유지된다
    pub degraded: bool,
    /// 훅(2차 소스)이 마지막으로 상태를 바꾼 시각 ms (P-3) — 레지스트리 재스캔이 이보다
    /// 오래된 파일 상태로 신선한 훅 상태를 되돌리지 않게 하는 가드
    pub hook_ms: i64,
    /// 지금 상태로 들어간 시각 epoch ms (B19) — 화면의 '· N분째'가 이걸로 계산된다.
    /// 프런트 누산 타이머는 창이 백그라운드면 스로틀돼 덜 세고, 채택 세션은 앱이 붙기 전부터
    /// 기다리고 있었다. 오래 기다린 순서로 처리하려는 사람에게 그 차이가 곧 잘못된 우선순위다.
    pub status_ms: i64,
    /// 상태 이벤트 순번 (P-4) — 전역 단조 증가. 스냅숏과 실시간 이벤트가 겹치는 창에서
    /// 프런트가 더 오래된 페이로드를 버릴 수 있게 한다
    pub seq: u64,
    /// pid로 채택된 세션 (A) — 앱이 띄우지 않았으므로 훅도 재개 앵커도 없다.
    /// 상태는 레지스트리 재스캔에만 의존하고, 프로세스가 사라지면 shell로 되돌린다.
    pub adopted: bool,
    /// 채택 시점의 claude 프로세스 pid — 생존 확인의 근거 (adopted일 때만 의미가 있다)
    pub pid: Option<u32>,
    /// 사람의 선택을 기다리는 프롬프트가 떠 있다 (HookEffect::Ask) — 레지스트리는 이 사이에도
    /// 질의가 진행 중이라고 보아 busy를 쓰므로, 2초 재스캔이 waiting을 도로 내려버린다.
    /// 그 동안만 재스캔의 상태 갱신을 막는 표식. 답이 들어오면(PostToolUse) 바로 풀린다.
    pub asking: bool,
    /// 실행 엔진 (M37) — "codex"면 CodexAdapter 경로(훅만이 상태 소스, 레지스트리 없음).
    /// 빈 값·"claude"는 Claude Code. Default가 빈 문자열이라 옛 코드 경로는 그대로 Claude다.
    pub cli: String,
    /// Codex 롤아웃(트랜스크립트) 경로 — SessionStart 훅 payload의 transcript_path.
    /// Claude는 cwd+uuid로 경로를 계산하지만, Codex는 세션 id도 파일 위치도 스스로 정하므로
    /// 훅이 알려준 값을 들고 있어야 재개 가능 판정(resumable_of)이 성립한다.
    pub transcript: Option<String>,
    /// 이번 턴이 시작된 시각 ms — busy로 들어갈 때 찍고 Stop(idle)에서 거둔다. 턴 완료 신호의 길이 판정
    pub busy_since: Option<i64>,
    /// Stop이 30초 넘는 턴을 닫았다 — apply_hook이 방송에 실으며 지운다 (AgentStateEvt.completed)
    pub turn_done: bool,
    /// 마지막으로 시작된 도구와 원문 (§13-4 · C2) — PreToolUse(Codex는 PermissionRequest)가 채우고
    /// PostToolUse·턴 경계가 지운다. waiting일 때만 방송에 실린다 (승인함이 "무엇을 기다리나"를 보인다)
    pub pre_tool: Option<PendingTool>,
    /// 훅·statusLine이 마지막으로 온 시각 ms (A5) — 멈춤 판정의 근거
    pub signal_ms: i64,
    /// busy인데 STALL_MS 넘게 신호가 없다 (A5 · C2) — 다음 신호가 오면 풀린다
    pub stalled: bool,
    /// statusLine 컨텍스트 사용률 % (토큰 #5) — 첫 응답 전에는 없다
    pub context_pct: Option<i64>,
    /// statusLine 한도 중 가장 찬 창 (F1) — 구독 요금제에서만 온다
    pub rate_limit: Option<RateLimit>,
    /// 지금 상태로 바꾼 근거 (§4 상태 판정 근거 보기) — 전이마다 찍는다
    pub reason: Option<StateReason>,
    /// 마지막으로 받은 훅 (이벤트, ms) — 멈춤의 근거로 보인다
    pub last_hook: Option<(String, i64)>,
    /// `<엔진> --version` 첫 줄 — SessionStart에서 한 번 읽는다 (FR-D-62)
    pub cli_version: Option<String>,
    /// 엔진 버전이 검증 범위 밖 (FR-D-62) — 레지스트리 저하(degraded)와 따로 들고, 방송에서 합친다
    pub version_gap: Option<VersionGap>,
    /// 레지스트리가 처음 busy를 쓴 시각 epoch ms — 훅 감시(훅 점검 6번)의 기준. 턴이 시작됐으면 UserPromptSubmit
    /// 훅이 왔어야 한다. 0 = 아직 턴이 없었다
    pub turn_seen_ms: i64,
    /// 훅이 한 번도 오지 않는다고 이미 알렸다 (훅 점검 6번) — 세션마다 한 번
    pub hooks_warned: bool,
    /// 승인함 대기 칸의 거울 (훅 점검 1번) — AgentRt.approvals의 이 세션 몫을 sync_waits가 옮겨 둔다.
    /// 카드는 이것으로 만든다(evt_of): 훅이 실제로 기다리는 호출마다 한 장, 칸이 들고 날 때마다 방송한다
    pub waits: Vec<PendingTool>,
    /// waiting으로 들어가기 직전 상태 (훅 점검 4번) — 답이 들어오면 여기로 돌아간다.
    /// 본체가 쉬는 동안 배경 에이전트가 물은 것이면 idle이고, 답 뒤에도 쉬는 상태다
    pub before_wait: Option<String>,
    /// 레지스트리 파일이 마지막으로 쓴 status (훅 점검 11번) — 훅 순서와 무관한 파일의 사실이라 P-3 가드 앞에서 적는다.
    /// 권한 고정은 레지스트리가 waiting을 썼다가 다른 값으로 바꾼 그 순간에만 푼다
    pub rec_status: Option<String>,
    /// 마지막 Stop(턴 끝) 시각 (훅 점검 5번) — 미뤄 둔 턴 완료 알림이, 그 사이 일을 다시 시작했거나 새 Stop이 왔는지 가린다
    pub stop_ms: i64,
    /// 마지막 Stop이 끝낸 턴의 시작 시각 (훅 점검 5번) — 다른 Stop 훅이 멈춤을 막아(block) 이어진 턴의 Stop
    /// (stop_hook_active)은 이어지기 전부터 잰다. 이어진 몫만 재면 긴 턴이 30초를 못 넘겨 완료 알림이 사라진다
    pub turn_from: Option<i64>,
}

/// 상태 판정 근거 (§4) — 무엇이(event) 언제(ts, epoch ms) 이 상태로 바꿨나.
/// event: 훅 이름(Stop·Notification·PreToolUse…) · "registry"(세션 레지스트리 파일) ·
/// "pty-exit"(프로세스 종료) · "process-gone"(채택 세션이 사라짐). stalled면 마지막 훅과 note "stalled"
#[derive(Clone, Serialize, PartialEq, Debug)]
pub struct StateReason {
    pub event: String,
    pub ts: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

fn reason(event: &str, ts: i64, note: Option<String>) -> Option<StateReason> {
    Some(StateReason { event: event.into(), ts, note })
}

/// 사용 한도 한 창 (F1) — statusLine `rate_limits.<window>` 중 사용률이 가장 높은 것
#[derive(Clone, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RateLimit {
    /// "five_hour" · "seven_day" 등 — 원문 키 그대로
    pub window: String,
    pub used_pct: i64,
    /// 초기화 시각 epoch 초
    pub resets_at: Option<i64>,
}

/// 승인함 한 줄 (C2) — 도구명, 원문 요약, 응답 종류(질문·계획은 페인에서만 답한다).
/// agent는 그 도구를 부른 에이전트(서브에이전트의 agent_id, 본체는 빈 값)다 — 화면에는 싣지 않고
/// 같은 호출인지 가리는 데만 쓴다 (훅 점검 4번).
/// id · since_ms는 훅이 앱의 답을 기다리는 칸(ApprovalWait)에서 온 카드에만 있다 — id가 있어야 [허용] · [거부]가
/// 그 칸에 간다. since_ms는 그 훅이 기다리기 시작한 시각이다(카드마다 570초를 따로 잰다, 훅 점검 12번).
/// 화면은 이 객체를 통째로 받는다 — 칸을 더해도 카드가 그대로 싣는다
#[derive(Clone, Serialize, PartialEq, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PendingTool {
    pub tool: String,
    pub input: String,
    pub kind: &'static str,
    #[serde(skip)]
    pub agent: String,
    #[serde(skip_serializing_if = "is_zero_u64")]
    pub id: u64,
    #[serde(skip_serializing_if = "is_zero_i64")]
    pub since_ms: i64,
    /// 저장소 경계가 물은 호출이면 그 사유 (경계 작업 6번) — 없으면 Claude의 권한 규칙이 물은 것이다
    #[serde(skip_serializing_if = "Option::is_none")]
    pub boundary: Option<BoundaryAsk>,
    /// [이 실행 동안 허용]으로 열 규칙 글 (구현 요청 B 6번 · 사용자 결정 2026-12-24 "이 실행 동안만") — 훅이 앱의 답을
    /// 기다리는 칸에만 있다(wait_approval). Claude Code의 제안에서 launch::run_rules가 고른 것이고, 비면 그 버튼이 없다
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub run_rules: Vec<String>,
}

/// 저장소 경계가 물은 호출 (경계 작업 6번) — PermissionRequest 때 `eqmux _hook`이 같은 가드를 다시 돌려 싣는다.
/// 있으면 이 창은 경계 때문에 뜬 것이다: 카드가 사유를 보이고 [이 폴더 같이 쓰기]를 걸며, [이 실행 동안 허용]은 걸지 않는다
/// (Claude의 세션 규칙으로는 경계가 다시 묻는다 — 가드는 규칙보다 먼저 돈다)
#[derive(Clone, Serialize, Deserialize, PartialEq, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryAsk {
    /// 사람이 읽을 사유 — 가드의 ask 문구
    pub reason: String,
    /// 같이 써도 되는 폴더에 넣을 후보 — 밖 경로가 든 폴더. 보호 목록 · 홈 · 루트는 싣지 않는다
    pub folders: Vec<String>,
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

fn is_zero_i64(v: &i64) -> bool {
    *v == 0
}

// ── 실행 엔진 (M37) — 관리 기동이 되는 CLI는 둘: Claude Code(기본)와 Codex ──
//
// 메시지 버스(eqmux send → 파이프 → 원장 → PTY 주입)는 처음부터 CLI를 가리지 않았다. 갈렸던
// 것은 관리 기동 경로 — 역할 주입·훅·상태·재개 앵커 — 뿐이라, Codex 지식도 Claude 지식과
// 같은 원칙으로 이 모듈에만 둔다 (FR-D-60). 실측 기준 Codex CLI 0.146.0 (Windows):
//   · 훅은 hooks.json과 같은 스키마를 `-c hooks.<Event>=[...]` 인라인 오버라이드로 받는다.
//     stdin JSON에 session_id·transcript_path·cwd·hook_event_name이 오고, Stop에는
//     last_assistant_message가 실린다. SessionStart 출력의 hookSpecificOutput.additionalContext는
//     Claude와 똑같이 컨텍스트로 들어간다 — `eqmux _hook`이 그대로 통한다.
//   · --session-id가 없다. 스레드 id는 Codex가 정하고 SessionStart 훅이 알려준다 (adopt_session_id).
//   · --append-system-prompt의 자리는 `-c developer_instructions='…'`다.
//   · 도구 서브프로세스 환경은 shell_environment_policy가 거른다 (KEY·SECRET·TOKEN 포함 변수 제외가
//     기본) — EQMUX_TOKEN을 `shell_environment_policy.set`으로 명시 재주입해야 `eqmux send`가 선다.

pub const CLI_CLAUDE: &str = "claude";
pub const CLI_CODEX: &str = "codex";

pub fn is_codex(cli: &str) -> bool {
    cli == CLI_CODEX
}

/// 프런트가 보낸 엔진 이름 → 정본. 모르는 값·없음은 Claude — 옛 team.json(cli 필드 없음)이 그대로 산다
pub fn normalize_cli(cli: Option<&str>) -> String {
    match cli {
        Some(c) if c == CLI_CODEX => CLI_CODEX.into(),
        _ => CLI_CLAUDE.into(),
    }
}

/// 앱이 실측한 엔진 버전 범위 (§4 · FR-D-62) — (엔진, 하한, 실측한 마지막 메이저).
/// Claude 2.1.316: 승인함 PermissionRequest 훅 · statusLine context_window/rate_limits 실측(2026-11-02).
/// Codex 0.146.0: 훅 인라인 오버라이드·developer_instructions 실측(M37).
/// 위쪽은 메이저만 본다 — 마이너·패치는 매주 나오므로 막으면 늘 저하가 된다. 메이저가 바뀌면
/// 레지스트리 경로·스키마가 바뀔 수 있다(R1) — 실측하기 전까지는 낮은 신뢰로 보인다
pub const CLI_RANGE: [(&str, &str, u32); 2] = [(CLI_CLAUDE, "2.1.316", 2), (CLI_CODEX, "0.146.0", 0)];

/// `2.1.316 (Claude Code)` · `codex-cli 0.155.1` → [2,1,316] — 점으로 이은 숫자 낱말 첫 개
fn parse_version(line: &str) -> Option<Vec<u32>> {
    line.split_whitespace()
        .find_map(|w| w.trim_start_matches('v').split('.').map(|p| p.parse().ok()).collect::<Option<Vec<u32>>>())
        .filter(|v| v.len() >= 2)
}

/// 검증 범위 밖인 엔진 버전 (FR-D-62) — 세션 방송에 실려 '낮은 신뢰'의 이유가 된다.
/// kind "low": 하한(bound)보다 낮다 · "major": 실측한 메이저(bound)보다 새 메이저다
#[derive(Clone, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct VersionGap {
    pub found: String,
    pub kind: &'static str,
    pub bound: String,
}

/// 버전 줄이 검증 범위 밖이면 그 이유 (순수 함수). 못 읽은 줄·모르는 엔진은 None — 모르는 것으로 겁주지 않는다
pub fn version_gap(cli: &str, line: &str) -> Option<VersionGap> {
    let (_, min, max_major) = CLI_RANGE.iter().find(|(c, _, _)| *c == cli)?;
    let v = parse_version(line)?;
    let found = v.iter().map(|n| n.to_string()).collect::<Vec<_>>().join(".");
    if v < parse_version(min)? {
        return Some(VersionGap { found, kind: "low", bound: (*min).into() });
    }
    (v[0] > *max_major).then(|| VersionGap { found, kind: "major", bound: max_major.to_string() })
}

/// 세션 시작(SessionStart 훅)에서 부른다 — 버전 확인은 프로세스를 띄우므로 배경에서.
/// 범위 밖이면 그 세션을 낮은 신뢰로 표시해 방송하고(FR-D-62), 알림은 엔진·버전당 한 번만 낸다
fn check_cli_version(app: &AppHandle, session: &str, cli: &str) {
    static WARNED: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    let (app, session, cli) = (app.clone(), session.to_string(), cli.to_string());
    std::thread::spawn(move || {
        let Some(line) = crate::diag::cli_version(&cli) else { return };
        let gap = version_gap(&cli, &line);
        // 세션에 싣는다 — 버전 줄은 늘(세션 상세의 '기동됨' 옆), 범위 밖이면 이유도
        let rt: tauri::State<AgentRt> = app.state();
        let evt = rt.by_uuid.lock().ok().and_then(|mut m| {
            let uuid = current_uuid(&m, &session)?;
            let t = m.get_mut(&uuid)?;
            t.cli_version = Some(line.clone());
            t.version_gap = gap.clone();
            t.seq = next_seq();
            Some(evt_of(t, &uuid))
        });
        if let Some(evt) = evt {
            let _ = app.emit_to("main", "agent-state", evt); // 상태 전이가 아니다 — 알림 없이 방송만
        }
        let Some(gap) = gap else { return };
        let fresh = WARNED
            .lock()
            .map(|mut w| w.get_or_insert_with(HashSet::new).insert(format!("{cli} {line}")))
            .unwrap_or(false);
        if !fresh {
            return;
        }
        let en = crate::setting_str(&app, "language").as_deref() == Some("en");
        let (title, body) = match (gap.kind, en) {
            ("low", true) => (
                format!("{cli} is older than tested"),
                format!("Found {line}; EQMUX was tested with {} or later. Some features (approval inbox, usage badges) may not work — update {cli}.", gap.bound),
            ),
            ("low", false) => (
                format!("{cli} 버전이 확인 범위보다 낮습니다"),
                format!("지금 {line} · EQMUX는 {} 이상에서 확인했습니다. 일부 기능(승인함·사용량 표시)이 안 될 수 있습니다 — {cli}를 업데이트하세요.", gap.bound),
            ),
            (_, true) => (
                format!("{cli} {} is a new major version", gap.found),
                format!("EQMUX was tested up to {cli} {}.x. Session status may be less precise until EQMUX supports it.", gap.bound),
            ),
            (_, false) => (
                format!("{cli} {}은 확인하지 않은 메이저 버전입니다", gap.found),
                format!("EQMUX는 {cli} {}.x까지 확인했습니다. 지원 전까지 세션 상태가 덜 정확할 수 있습니다.", gap.bound),
            ),
        };
        emit_item(&app, &session, "cli-version", &title, &body, false);
        crate::diag::write(&format!("CLI-VERSION-GAP {cli} {line} {} {}", gap.kind, gap.bound));
    });
}

/// 경로가 있고 비어 있지 않은 파일인가 — 재개 가능 판정의 공통 실측 (추정하지 않는다, FR-D-20)
pub fn path_nonempty(p: Option<&str>) -> bool {
    p.filter(|p| !p.is_empty())
        .and_then(|p| fs::metadata(p).ok())
        .map(|m| m.len() > 0)
        .unwrap_or(false)
}

/// 재개 가능 — 엔진별 트랜스크립트 실측. Claude는 cwd+uuid 규칙, Codex는 훅이 알려준 롤아웃 경로.
pub fn resumable_of(t: &Tracked, uuid: &str) -> bool {
    if is_codex(&t.cli) {
        return path_nonempty(t.transcript.as_deref());
    }
    resumable(&t.cwd, uuid)
}

/// Codex에 거는 훅 이벤트 — Claude의 hook-settings.json과 같은 집합에 PermissionRequest가 더 있다
/// (승인 요청은 Claude의 Notification에 해당하고, Codex에는 그 이름의 이벤트가 없다).
pub const CODEX_HOOK_EVENTS: [&str; 8] = [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "SubagentStart",
    "SubagentStop",
    "PermissionRequest",
];

/// Codex 훅 주입 — hooks.json을 쓰지 않는다. ~/.codex는 사용자의 것이고(S6 · FR-E-70과 같은 원칙)
/// repo의 .codex/도 마찬가지라, 프로세스 한 번에만 사는 `-c` 인라인 오버라이드로 얹는다.
/// 값은 TOML 인라인 배열이고 문자열은 작은따옴표(리터럴)만 쓴다 — cmd.exe 폴백 경로에서 큰따옴표가
/// 깨지지 않게. `--dangerously-bypass-hook-trust`: Codex는 새 훅마다 사람의 /hooks 승인을 요구하는데,
/// 이 훅은 저장소가 아니라 앱이 스스로 쓴 명령(eqmux _hook)이라 심사 대상이 아니다. 없으면 첫 세션의
/// 훅이 조용히 안 돌아 상태가 영영 starting에 머문다 — "도착은 했는데 턴이 안 도는" 그 자리다.
pub fn codex_hook_args() -> Vec<String> {
    let mut v: Vec<String> = vec![
        "--enable".into(),
        "hooks".into(),
        "--dangerously-bypass-hook-trust".into(),
    ];
    for e in CODEX_HOOK_EVENTS {
        v.push("-c".into());
        v.push(format!(
            "hooks.{e}=[{{hooks=[{{type='command',command='eqmux _hook {e}',timeout=5}}]}}]"
        ));
    }
    v
}

/// 권한 → Codex 플래그 (§4.5.1의 Codex 판). 프런트는 Claude 모양(permission_mode·disallowedTools)으로
/// 보내고 여기서 번역한다 — 권한의 원천(역할 파일 frontmatter, D5)과 번역표(translatePermissions)는
/// 하나여야 하기 때문. write:false(manual) → 읽기 전용 샌드박스, 그 외 → 워크스페이스 쓰기.
/// 승인은 항상 on-request — bypass(--dangerously-bypass-approvals-and-sandbox)는 어떤 경로로도 만들지
/// 않는다 (Claude의 bypassPermissions와 같은 금지).
pub fn codex_permission_args(permission_mode: &str) -> Vec<String> {
    let sandbox = if permission_mode == "manual" { "read-only" } else { "workspace-write" };
    vec![
        "--sandbox".into(),
        sandbox.into(),
        "--ask-for-approval".into(),
        "on-request".into(),
    ]
}

/// disallowedTools의 git 금지 → 지시문. Codex에는 도구 금지 플래그가 없어 개발자 지시로만 전한다 —
/// 플래그가 아니라 규범이므로 세션 상세의 실행 플래그 표시도 이것을 "지시로만"이라고 밝힌다.
pub fn codex_git_rules(disallowed: &[String]) -> Option<&'static str> {
    let commit = disallowed.iter().any(|d| d.contains("git commit"));
    let push = disallowed.iter().any(|d| d.contains("git push"));
    match (commit, push) {
        (true, _) => Some("git commit과 git push는 금지다 — 변경은 작업 트리에 남기고 보고한다."),
        (false, true) => Some("git push는 금지다 — 커밋까지만 하고 보고한다."),
        _ => None,
    }
}

/// `-c key='…'`에 실을 한 줄 — TOML 리터럴 문자열은 작은따옴표도 줄바꿈도 담을 수 없다.
/// 파싱에 실패하면 Codex가 원문을 통째로 문자열로 쓰므로 깨져도 세션은 뜨지만, 따옴표째 들어간
/// 지시는 읽기 어렵다 — 여기서 미리 걷는다.
pub fn toml_literal_line(s: &str) -> String {
    s.replace("\r\n", " ").replace(['\r', '\n'], " ").replace('\'', "’")
}

static NEXT_EVT_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// 상태 이벤트 순번 발급 (P-4) — 세션 재스폰에도 되돌아가지 않도록 전역 카운터 하나를 쓴다
pub fn next_seq() -> u64 {
    NEXT_EVT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// 세션당 알림 합침 상태 (FR-G-32) — 마지막 발신 시각 + 그 사이 억제된 건수
struct NotifyGate {
    last_ms: i64,
    suppressed: u32,
}

#[derive(Default)]
pub struct AgentRt {
    pub by_uuid: Mutex<HashMap<String, Tracked>>,
    /// 사용자가 의도한 종료 (중지·제거) — dead 알림 대상이 아니다 (G3: dead = 의도치 않은 종료)
    pub expected_exit: Mutex<HashSet<String>>,
    notify_gate: Mutex<HashMap<String, NotifyGate>>,
    /// 세션별 IPC 토큰 (P-1) — 스폰 시 발급되어 EQMUX_TOKEN으로 주입되고, 파이프 요청의
    /// session 주장을 검증한다. 세션 id는 추측 가능한 평문이라 id만으로는 신원이 아니다.
    pub session_tokens: Mutex<HashMap<String, String>>,
    /// 세션 원점 (워크스페이스 id, cwd) — 셸·에이전트 공통 스폰 관문이 채운다.
    /// IPC 발신(send·report)이 워크스페이스를 푸는 자리다. by_uuid는 관리되는 에이전트만
    /// 담으므로, 그것만 보면 셸 우선 모델의 보통 세션은 자기 워크스페이스를 못 밝힌다.
    pub session_origin: Mutex<HashMap<String, (String, String)>>,
    /// 레지스트리 파일 파싱 캐시 (최적화 A5) — 2초마다 전부 다시 읽지 않는다. 스캔 스레드만 쓴다
    registry_cache: Mutex<RegistryCache>,
    /// 최근 편집 (§13-1) — "ws\n정규화 경로" → 세션 → 마지막 편집 ms. EDIT_WINDOW_MS 지난 것은 편집마다 걷힌다
    recent_edits: Mutex<HashMap<String, HashMap<String, i64>>>,
    /// 승인함 응답 대기 (§13-4 · Q1(b)) — 세션 → 에이전트마다 한 칸(ApprovalWait).
    /// 끝을 버리면(remove) 기다리던 훅이 "결정 없음"으로 풀려 페인의 승인 창이 그대로 쓰인다
    approvals: Mutex<HashMap<String, Vec<ApprovalWait>>>,
    /// 세션 → (맡은 임무, 조회 시각 ms) — 비용 증분을 붙일 임무 (§13-6, MISSION_CACHE_MS)
    mission_cache: Mutex<HashMap<String, (Option<String>, i64)>>,
}

/// 승인함 대기 하나 — 기다리는 도구 원문, 내 대기의 표식, 훅 연결 스레드에 답을 넘길 끝.
/// 세션 안에서 에이전트(본체 · 서브에이전트)마다 한 칸이다 — 병렬 서브에이전트의 요청이 서로를 밀어내지 않고,
/// [허용]은 사람이 본 원문과 같은 칸에만 간다 (훅 점검 4번)
struct ApprovalWait {
    pending: PendingTool,
    id: u64,
    tx: std::sync::mpsc::Sender<Decision>,
}

/// 승인함에서 누른 답 하나 (훅 점검 1번) — 훅 연결 스레드가 받는 순간 그 훅이 아직 붙어 있는지 ack로 돌려준다.
/// ack가 false면 훅은 이미 끊겼다(페인에서 Esc로 거부해 Claude Code가 훅을 죽였다) — 답은 어디에도 가지 않았다
struct Decision {
    allow: bool,
    /// [이 실행 동안 허용]을 눌렀다 — 칸의 규칙을 허용 결정에 싣는다 (구현 요청 B 6번)
    run: bool,
    ack: std::sync::mpsc::Sender<bool>,
}

/// 레지스트리 파일별 (수정 시각, 크기) → 파싱 결과. 둘이 같으면 다시 읽지 않는다.
/// 파싱 실패도 기억한다 — 손상 파일을 2초마다 다시 읽지 않게. 사라진 파일은 스캔마다 걷힌다
type RegistryCache = HashMap<PathBuf, (std::time::SystemTime, u64, Option<RegistryRecord>)>;

/// 세션 영구 제거 시 잔류 상태 정리 (P-9) — 추적 맵·알림 게이트·IPC 토큰·세션 원점.
/// expected_exit는 남긴다 — 진행 중인 kill의 EOF 처리(on_pty_exit)가 스스로 소비한다.
pub fn forget_session(app: &AppHandle, id: &str) {
    let rt: tauri::State<AgentRt> = app.state();
    if let Ok(mut map) = rt.by_uuid.lock() {
        map.retain(|_, t| t.app_session != id);
    }
    if let Ok(mut gates) = rt.notify_gate.lock() {
        gates.remove(id);
        gates.remove(&done_key(id)); // 완료 알림 게이트도 같은 세션 것이다 (CPU·RAM L4)
    }
    if let Ok(mut tokens) = rt.session_tokens.lock() {
        tokens.remove(id);
    }
    if let Ok(mut origin) = rt.session_origin.lock() {
        origin.remove(id);
    };
}

/// §7.1 상태 신호 스키마. Default는 새 칸이 생겨도 호출부(lib.rs 기동 등)를 안 건드리게 하려는 것
#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentStateEvt {
    pub session: String,
    pub agent_session: String,
    pub status: String,
    pub waiting_for: Option<String>,
    /// 훅 2차 소스 (FR-D-15) — 현재 사용 중인 도구명. 상태가 아니라 부연이다
    pub activity: Option<String>,
    /// 동시 실행 서브에이전트 수 (FR-D-18) — SubagentStart/Stop 카운트
    pub subagents: i64,
    /// statusLine 누적 비용 USD (FR-D-19) — 없으면 아직 보고 전
    pub cost_usd: Option<f64>,
    pub resumable: bool,
    pub version: Option<String>,
    pub exit_code: Option<i64>,
    /// 낮은 신뢰 표시 (FR-G-27) — 레지스트리 접근 불가로 상태의 정밀도가 떨어진 세션
    pub degraded: bool,
    /// 순번 (P-4) — 프런트의 순서 역전 가드. 스냅숏은 마지막 발급 순번을 그대로 싣는다
    pub seq: u64,
    /// 이 상태로 들어간 시각 epoch ms (B19) — 없으면 프런트가 수신 시각을 쓴다
    pub since_ms: Option<i64>,
    /// 30초 넘게 일한 턴이 방금 끝났다 (계약 C1) — 그 한 번의 방송에만 실린다
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub completed: bool,
    /// 기다리는 도구와 원문 (§13-4 · C2) — waiting일 때만. pending_tools의 첫 장이다 (옛 화면 경로가 쓴다)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_tool: Option<PendingTool>,
    /// 승인 카드 전부 (훅 점검 1번) — 훅이 기다리는 칸마다 한 장(id 있음, 앱에서 답한다)과, 질문 · 계획처럼
    /// 페인에서만 답하는 고정 프롬프트 한 장(id 없음). 훅이 없는 대기(샌드박스 · MCP · 레지스트리)는 싣지 않는다
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pending_tools: Vec<PendingTool>,
    /// 멈춘 세션 (A5 · C2)
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub stalled: bool,
    /// 컨텍스트 사용률 % (토큰 #5)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_pct: Option<i64>,
    /// 가장 찬 사용 한도 창 (F1)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit: Option<RateLimit>,
    /// 상태 판정 근거 (§4) — 상태 칩 툴팁·세션 상세
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<StateReason>,
    /// 엔진 버전이 검증 범위 밖 (FR-D-62) — 있으면 degraded도 참이다. 화면이 저하의 이유를 고른다
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version_gap: Option<VersionGap>,
}

/// 방송할 근거 (순수 함수) — 멈춤이면 마지막 훅이 근거다(그 뒤로 아무것도 안 왔다). 아니면 마지막 전이
fn reason_of(t: &Tracked) -> Option<StateReason> {
    match (&t.last_hook, t.stalled && t.last_status == "busy") {
        (Some((event, ts)), true) => reason(event, *ts, Some("stalled".into())),
        _ => t.reason.clone(),
    }
}

/// 승인 카드 (순수 함수, 훅 점검 1 · 6번) — waiting일 때만. 훅이 기다리는 칸(waits)이 정본이고, 고정된 프롬프트
/// (asking — 질문 · 계획, Codex의 권한 요청, 시한이 지난 권한 요청)는 칸이 없으면 답할 수 없는 카드 한 장으로 덧붙인다.
/// 고정 없이 올라온 대기(샌드박스 네트워크 · MCP 입력 · 레지스트리의 목표 제안 등)에는 카드가 없다 — 마지막
/// PreToolUse를 보이면 묻지도 않은 명령에 [허용]이 붙는다
fn cards_of(t: &Tracked) -> Vec<PendingTool> {
    if t.last_status != "waiting" {
        return Vec::new();
    }
    let mut cards = t.waits.clone();
    if let Some(p) = t.pre_tool.as_ref().filter(|_| t.asking) {
        if !cards.iter().any(|c| same_call(c, p)) {
            cards.push(p.clone());
        }
    }
    cards
}

/// 추적 → 방송 한 건. 호출부는 다른 칸만 `..evt_of(t, uuid)`로 덮어쓴다
pub fn evt_of(t: &Tracked, uuid: &str) -> AgentStateEvt {
    let cards = cards_of(t);
    AgentStateEvt {
        session: t.app_session.clone(),
        agent_session: uuid.to_string(),
        status: t.last_status.clone(),
        waiting_for: t.last_waiting.clone(),
        activity: t.activity.clone(),
        subagents: t.subagents,
        cost_usd: t.cost_usd,
        resumable: resumable_of(t, uuid),
        version: t.cli_version.clone(),
        exit_code: None,
        // 레지스트리 저하(t.degraded)와 버전 범위 밖 — 둘 중 하나면 낮은 신뢰다 (FR-D-62·63)
        degraded: t.degraded || t.version_gap.is_some(),
        seq: t.seq,
        since_ms: Some(t.status_ms),
        completed: false,
        pending_tool: cards.first().cloned(),
        pending_tools: cards,
        stalled: t.stalled && t.last_status == "busy",
        context_pct: t.context_pct,
        rate_limit: t.rate_limit.clone(),
        reason: reason_of(t),
        version_gap: t.version_gap.clone(),
    }
}

/// 세션 레지스트리 레코드 (§10.1) — 부분 파싱 (FR-D-64): 모르는 필드는 무시,
/// 필드 부재는 None. 공개 계약이 아니므로 전부 Option이다.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RegistryRecord {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    waiting_for: Option<String>,
    #[serde(default)]
    version: Option<String>,
    /// claude 프로세스 pid — 앱 발급 UUID가 없는 세션을 페인에 잇는 유일한 끈 (A)
    #[serde(default)]
    pid: Option<u32>,
    #[serde(default)]
    cwd: Option<String>,
    /// "interactive" = 사람이 쓰는 대화창, "bg" = 부모가 띄운 배경/서브에이전트 (B38)
    #[serde(default)]
    kind: Option<String>,
    /// 기록을 쓴 프로세스의 시작 epoch ms — pid 재사용으로 남은 옛 기록을 가른다 (record_is_current)
    #[serde(default)]
    started_at: Option<i64>,
}

fn home() -> PathBuf {
    crate::home_dir()
}

/// Claude Code가 세션에 붙인 이름 (`redocu-92`) — 피어 메시지(`@redocu-92`)의 주소다. 레지스트리 파일은
/// pid로 이름이 붙어 있어(`<pid>.json`) 페인 트리의 pid로 바로 찾는다. 사람이 쓰는 대화창만 —
/// 서브에이전트·배경 claude도 같은 트리에 있다(B38). 이름이 없거나 못 읽으면 None
pub(crate) fn peer_name(pids: &[u32]) -> Option<String> {
    let dir = sessions_dir();
    pids.iter().find_map(|pid| {
        let text = fs::read_to_string(dir.join(format!("{pid}.json"))).ok()?;
        let v: serde_json::Value = serde_json::from_str(&text).ok()?;
        if v.get("kind").and_then(|k| k.as_str()).is_some_and(|k| k != "interactive") {
            return None;
        }
        // B122 — 지금 그 pid의 프로세스보다 먼저 쓰인 기록은 옛 주인의 것이다 (pid 재사용)
        let started = v.get("startedAt").and_then(|s| s.as_i64());
        if !record_is_current(started, crate::job::process_start_ms(*pid)) {
            return None;
        }
        v.get("name")?.as_str().filter(|n| !n.is_empty()).map(str::to_string)
    })
}

/// 레지스트리 기록이 지금 그 pid의 프로세스 것인가 (B122) — startedAt(epoch ms)이 프로세스 시작
/// (epoch ms)보다 앞서면 같은 pid를 먼저 쓰던 프로세스가 남긴 것이다. 시계 오차로 2초는 봐준다.
/// startedAt이 없는 옛 버전 기록, 시작 시각을 못 읽는 프로세스는 판별할 수 없어 받아들인다
fn record_is_current(started_at_ms: Option<i64>, proc_start_ms: Option<i64>) -> bool {
    match (started_at_ms, proc_start_ms) {
        (Some(rec), Some(proc)) => rec + 2_000 >= proc,
        _ => true,
    }
}

/// Claude Code 설정 폴더 — CLAUDE_CONFIG_DIR가 있으면 그곳 (훅 점검 16번). 가드(cli.rs guard_main)와 같은 규칙이다.
/// 앱이 띄우는 claude는 앱의 환경을 물려받으므로(sanitize_pty_env는 이 변수를 지우지 않는다) 둘이 같은 곳을 본다
fn claude_dir() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".claude"))
}

fn sessions_dir() -> PathBuf {
    claude_dir().join("sessions")
}

/// 트랜스크립트 경로 (§10.3) — Claude Code의 projects 디렉터리 명명 규칙과 일치해야 한다.
/// 실측 결과 CC는 ASCII 영숫자만 남기고 나머지(`:` `\` `/` `.` `_` 공백 한글 등)를 전부 '-'로 치환한다
/// (예: `C:\Users` → `C--Users`, `D:\ClaudeProject.EQMent` → `D---ClaudeProject-EQMent`).
/// cwd가 경로에 들어가므로 재개는 같은 cwd에서만 성립한다 (FR-D-03 · R4).
///
/// B121 — Claude Code는 실제 경로(심볼릭 링크를 푼 cwd)로 폴더 이름을 짓는다. canonicalize한 경로의 폴더가
/// 있으면 그것을, 없으면 원래 경로로 한 번 더 찾는다. mac NFD 한글 폴더(자모 수만큼 '-')는 실기 확인 필요
pub fn transcript_path(cwd: &str, uuid: &str) -> PathBuf {
    let dir = |p: &str| -> PathBuf {
        let escaped: String = p
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        claude_dir().join("projects").join(escaped)
    };
    fs::canonicalize(cwd)
        .ok()
        .map(|c| dir(&strip_verbatim(&c.to_string_lossy())))
        .filter(|d| d.is_dir())
        .unwrap_or_else(|| dir(cwd))
        .join(format!("{uuid}.jsonl"))
}

/// Windows canonicalize의 `\\?\` 접두를 떼어 사람이 쓰는 경로로 (`\\?\UNC\srv` → `\\srv`).
/// messages.rs `--file` 첨부도 같은 규칙을 쓴다 (B283)
pub(crate) fn strip_verbatim(p: &str) -> String {
    if let Some(rest) = p.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else {
        p.strip_prefix(r"\\?\").unwrap_or(p).to_string()
    }
}

/// cwd의 Claude projects 디렉터리에서 가장 최근에 수정된 트랜스크립트 (셸 우선 모델) —
/// 사용자가 터미널에 직접 띄운 에이전트는 uuid 매핑이 없으므로 cwd로 추정한다.
/// 같은 cwd를 쓰는 세션들은 같은 파일을 보게 된다 — 표시(참조만, V2)라서 감수한다.
pub fn latest_transcript(cwd: &str) -> Option<PathBuf> {
    let with_dummy = transcript_path(cwd, "x");
    latest_jsonl_in(with_dummy.parent()?)
}

fn latest_jsonl_in(dir: &std::path::Path) -> Option<PathBuf> {
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for e in fs::read_dir(dir).ok()?.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        if meta.len() == 0 {
            continue;
        }
        let Ok(t) = meta.modified() else { continue };
        if best.as_ref().is_none_or(|(bt, _)| t > *bt) {
            best = Some((t, p));
        }
    }
    best.map(|(_, p)| p)
}

/// 재개 가능 판정 = 트랜스크립트 존재 + 비어 있지 않음 (FR-D-20). 추정하지 않고 실측한다.
pub fn resumable(cwd: &str, uuid: &str) -> bool {
    fs::metadata(transcript_path(cwd, uuid))
        .map(|m| m.len() > 0)
        .unwrap_or(false)
}

/// 기동 커맨드 빌더 후보 (§4.1.1) — exe 직접 실행, 실패 시 cmd 경유(npm .cmd 설치 대비).
/// exe는 엔진 이름(claude · codex)이고 인자는 호출부가 엔진별로 짠다. 환경변수는 두 엔진이
/// 같다 — `eqmux` CLI·훅이 보는 것은 세션 신원(EQMUX_SESSION·TOKEN)과 역할 파일뿐이라서.
/// bypassPermissions는 어떤 경로로도 만들지 않는다.
/// 역할 파일 frontmatter `model:` (W4가 쓴다) → Claude `--model <값>`, Codex `-m <값>`.
/// 값은 검증 없이 오지만 via_cmd가 cmd.exe /c를 거치므로 셸 메타문자가 든 값은 버린다.
/// 인자에 이미 모델이 있으면 그것이 이긴다
pub fn model_args(exe: &str, role_text: &str, args: &[String]) -> Vec<String> {
    if args.iter().any(|a| a == "--model" || a == "-m" || a.starts_with("--model=")) {
        return Vec::new();
    }
    let (fm, _) = crate::roles::split_frontmatter(role_text);
    match crate::roles::fm_value(&fm, "model") {
        Some(m) if m.chars().all(|c| c.is_ascii_alphanumeric() || "._-:/[]".contains(c)) => {
            vec![if is_codex(exe) { "-m" } else { "--model" }.into(), m]
        }
        _ => Vec::new(),
    }
}

/// 세션 cwd → 배정된 저장소 루트. 세션 워크트리(`<repo>/.eqmux/worktrees/<세션>`)면 그 위 저장소
pub fn repo_root(cwd: &str) -> String {
    let c = cwd.replace('\\', "/");
    c.split("/.eqmux/worktrees/").next().unwrap_or(&c).trim_end_matches('/').to_string()
}

pub fn agent_builders(
    exe: &str,
    args: &[String],
    cwd: &str,
    app_session: &str,
    role_file: Option<&str>,
    settings_file: Option<&str>,
    token: &str,
) -> Vec<CommandBuilder> {
    let team_md = std::path::Path::new(cwd).join(".eqmux").join("team.md");
    let team_md = team_md.exists().then(|| team_md.to_string_lossy().into_owned());
    // 직무별 모델 (§3 · C5) — 앞에 붙인다: Codex는 `-m`이 `resume` 같은 하위 명령보다 앞이어야 한다
    let role_text = role_file.and_then(|p| fs::read_to_string(p).ok()).unwrap_or_default();
    let args: Vec<String> = model_args(exe, &role_text, args).into_iter().chain(args.iter().cloned()).collect();
    let args = &args[..];
    // 역할의 git 금지 → 저장소 경계 가드 (구현 요청 B 4번) — 원천은 같은 역할 파일의 permissions
    let git_deny = crate::launch::git_deny_from_role(&role_text);
    let apply = |b: &mut CommandBuilder| {
        b.cwd(cwd);
        // FR-D-04 환경변수 — 역할·팀 파일은 존재할 때만 (파일이 원본, FR-E-41)
        b.env("EQMUX_SESSION", app_session);
        // 저장소 경계 (eqmux _guard) — 워크트리 세션도 배정 단위는 저장소 전체다
        b.env("EQMUX_REPO", repo_root(cwd));
        // 세션 토큰 (P-1) — 파이프 IPC의 신원 증명. 세션 id는 공개 관례(`이름@ws`)라
        // 추측 가능하므로, 스폰마다 새로 발급한 논스가 실제 신원이다
        b.env("EQMUX_TOKEN", token);
        b.env("EQMUX_TERMINAL", "eqmux");
        crate::claude_fullscreen_env(b);
        // 세션별 포트 범위 (§4, W6 ports.rs) — dev 서버가 다른 세션과 부딪히지 않게. PORT는 심지 않는다
        if let Some(r) = crate::ports::assign_range(app_session) {
            for (k, v) in crate::ports::range_env(&r) {
                b.env(k, v);
            }
        }
        // 어느 엔진 안에서 도는지 (M37) — 훅·CLI가 엔진별 분기를 해야 할 때의 근거
        b.env("EQMUX_AGENT", exe);
        // `eqmux` CLI(PRD I)가 PATH에서 잡히도록 앱 실행 파일 폴더를 앞에 붙인다 —
        // 훅 커맨드·에이전트의 send/report가 절대 경로 없이 성립한다
        if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf())) {
            let path = std::env::var("PATH").unwrap_or_default();
            b.env("PATH", format!("{}{}{}", dir.display(), crate::PATH_SEP, path));
        }
        if let Some(rf) = role_file {
            b.env("EQMUX_ROLE_FILE", rf);
        }
        // `EQMUX_GIT_DENY=commit,push` — 금지된 것만 쉼표로, 없으면 변수를 지운다: 앱이 다른 EQMUX 세션의
        // 셸에서 떠 그 값을 물려받았어도 이 세션에 새지 않게 (구현 요청 B 4번 · eqmux _guard가 읽는다)
        match &git_deny {
            Some(v) => b.env("EQMUX_GIT_DENY", v),
            None => b.env_remove("EQMUX_GIT_DENY"),
        }
        // 셸 페인 claude의 표식(EQMUX_SHIM)은 사람이 셸에서 띄운 claude에만 있어야 한다 — 앱이 셸 페인에서 떠
        // (`npm run tauri dev`) 그 값을 물려받았어도 에이전트에 새지 않게 지운다. 남으면 그 앱의 모든 에이전트가
        // 보호 목록을 거부 대신 묻는다 (가드 검토 덤)
        b.env_remove("EQMUX_SHIM");
        // 상태 줄 표시 모드의 원본 (FR-D-19) — 값이 아니라 파일 경로를 심는다. `eqmux
        // _statusline`이 매 호출마다 다시 읽으므로 설정 변경이 재기동 없이 반영된다
        // (역할 파일과 같은 원칙 — 파일이 원본, FR-E-41).
        if let Some(sf) = settings_file {
            b.env("EQMUX_SETTINGS_FILE", sf);
        }
        if let Some(tf) = &team_md {
            b.env("EQMUX_TEAM_FILE", tf);
        }
    };
    let mut direct = CommandBuilder::new(exe);
    for a in args {
        direct.arg(a);
    }
    apply(&mut direct);
    #[cfg(windows)]
    let mut via_cmd = {
        let mut c = CommandBuilder::new("cmd.exe");
        c.arg("/c");
        c
    };
    // macOS — 로그인 셸 경유. 셸 함수·별칭이 아니라 PATH만 다시 읽히면 되므로 exec로 넘긴다
    #[cfg(not(windows))]
    let mut via_cmd = {
        let mut c = CommandBuilder::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into()));
        c.args(["-lc", "exec \"$@\"", "eqmux-agent"]);
        c
    };
    via_cmd.arg(exe);
    for a in args {
        via_cmd.arg(a);
    }
    apply(&mut via_cmd);
    vec![direct, via_cmd]
}

/// 상태 방송 + 상태 전이 이벤트 기록 (FR-D-17) + OS 알림 (FR-G-30)
pub fn emit_state(app: &AppHandle, evt: &AgentStateEvt) {
    let _ = app.emit_to("main", "agent-state", evt.clone());
    let store: tauri::State<crate::StoreState> = app.state();
    let waiting = evt
        .waiting_for
        .as_deref()
        .map(|w| format!(" · {w}"))
        .unwrap_or_default();
    let _ = store.0.sender().send(crate::store::StoreMsg::Event {
        ws: evt.session.split('@').nth(1).unwrap_or("default").to_string(),
        id: Some(evt.session.clone()),
        kind: "agent-state".into(),
        message: format!("{}{}", evt.status, waiting),
    });
    maybe_notify(app, evt);
}

const NOTIFY_MIN_INTERVAL_MS: i64 = 60_000; // 세션당 최소 간격 — 반복 전이는 이 창 안에서 합쳐진다
/// 턴 완료 신호의 하한 — 이보다 짧은 턴은 대화 한 번이라 알리면 소음이다. 설정이 아니라 고정값이다
pub const TURN_DONE_MIN_MS: i64 = 30_000;

/// OS 알림 — `waiting`·`dead` 진입 2종에만 (G3 · FR-G-30). 상태 diff는 호출부(scan·EOF)가
/// 이미 보장하므로 여기 도달한 waiting/dead는 전부 "진입"이다.
/// OS 알림을 내든 게이트에 막히든 알림 센터 항목(notify-item, 계약 C2)은 남긴다.
fn maybe_notify(app: &AppHandle, evt: &AgentStateEvt) {
    if evt.status != "waiting" && evt.status != "dead" {
        return;
    }
    // 의도된 종료(중지·제거) 표식은 알림 설정보다 먼저 소비한다 — off/음소거로 여기서 일찍
    // return하면 표식이 남아, 나중에 설정을 켰을 때 같은 id의 정당한 dead 알림 1건을 삼킨다
    let rt: tauri::State<AgentRt> = app.state();
    if evt.status == "dead" {
        if let Ok(mut expected) = rt.expected_exit.lock() {
            if expected.remove(&evt.session) {
                return;
            }
        }
    }
    // 설정 라우팅 (PRD J · FR-G-30) — 꺼도 인앱 미확인 표시는 계속 동작한다 (FR-G-37)
    let routed = match crate::setting_str(app, "notifications").as_deref() {
        Some("off") => false,
        Some("waiting") => evt.status != "dead",
        _ => true, // 기본값 waiting-dead
    };
    let suppressed = (routed && !os_quiet(app, &evt.session))
        .then(|| pass_gate(app, &evt.session))
        .flatten();
    let name = &display_name(&evt.session);
    // 표시 언어를 따른다 (B66) — 알림은 창을 안 볼 때 쓰라고 있는 기능이라 읽히지 않으면
    // 기능 자체가 무의미하다. 사전은 프런트에 있으므로 여기서는 이 문구들만 분기한다.
    let en = crate::setting_str(app, "language").as_deref() == Some("en");
    let (title, body) = notify_text(evt, name, suppressed.unwrap_or(0), en);
    emit_item(app, &evt.session, &evt.status, &title, &body, suppressed.is_some());
    if suppressed.is_some() {
        show_os(app, &evt.session, &title, &body);
    }
}

/// 작업 완료 신호 — `turn`(앱이 감지한 30초 넘는 턴의 끝)과 `report`(에이전트의 `report --done`).
/// 게이트 키는 `세션#done` — waiting과 같은 키를 쓰면 완료 알림 직후 60초 안의 waiting 알림이
/// 합쳐져 사라진다. OS 알림은 완료 알림 설정(doneNotifications: report·all·off, 기본 report)을 따른다.
fn notify_done(app: &AppHandle, session: &str, kind: &str, detail: Option<&str>) {
    let routed = match crate::setting_str(app, "doneNotifications").as_deref() {
        Some("off") => false,
        Some("all") => true,
        _ => kind == "report", // 기본값 report (결정 11)
    };
    let suppressed = (routed && !os_quiet(app, session))
        .then(|| pass_gate(app, &done_key(session)))
        .flatten();
    let name = &display_name(session);
    let en = crate::setting_str(app, "language").as_deref() == Some("en");
    let (title, body) = done_text(kind, name, detail, suppressed.unwrap_or(0), en);
    emit_item(app, session, kind, &title, &body, suppressed.is_some());
    if suppressed.is_some() {
        show_os(app, session, &title, &body);
    }
}

/// OS 알림 한 건. Windows는 토스트를 직접 띄워 누르면 그 페인으로 간다 (P2 · 필요 기능 A2) —
/// 창을 앞으로 올리고 main 창에 `notify-activate {session}`을 보낸다. 페인 이동은 프런트 몫이다.
/// macOS는 클릭을 기다리는 알림(show_mac), 그 밖은 알림 플러그인 그대로(누르기 동작 없음).
fn show_os(app: &AppHandle, session: &str, title: &str, body: &str) {
    #[cfg(windows)]
    {
        // 알림 플러그인과 같은 규칙 — 설치본만 앱 AUMID를 쓰고, 빌드 폴더에서 돈 exe는 등록된
        // AUMID가 없어 PowerShell의 것을 빌린다 (안 그러면 토스트가 아예 안 뜬다)
        let dev = std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(|d| d.to_string_lossy().to_lowercase()))
            .is_some_and(|d| d.ends_with(r"\target\debug") || d.ends_with(r"\target\release"));
        let app_id = if dev { POWERSHELL_APP_ID.to_string() } else { app.config().identifier.clone() };
        let (app2, sess) = (app.clone(), session.to_string());
        if let Err(e) = show_toast(&app_id, session, title, body, move || activate_pane(&app2, &sess)) {
            crate::diag::write(&format!("NOTIFY-WIN failed: {e}"));
        }
    }
    #[cfg(target_os = "macos")]
    if show_mac(app, session, title, body) {
        return;
    }
    #[cfg(not(windows))]
    {
        let _ = session;
        let _ = app.notification().builder().title(title).body(body).show();
    }
}

/// 빌드 폴더에서 돈 exe가 빌리는 PowerShell의 AUMID (tauri-winrt-notification의 Toast::POWERSHELL_APP_ID)
#[cfg(windows)]
const POWERSHELL_APP_ID: &str = r"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe";

/// Windows 토스트 — 세션을 태그로 단다. 같은 태그·그룹의 새 토스트는 알림 센터에서 앞 것을 대신한다
/// (macOS show_mac과 같은 규칙: 세션마다 최신 알림 하나만 남는다). 태그는 64자 상한이라 세션 id의 해시를 쓴다.
/// 알림 XML 1.0은 제어 문자를 받지 않는다 — 터미널에서 온 글에 섞여 있으면 LoadXml이 실패하므로 뺀다
#[cfg(windows)]
fn show_toast(app_id: &str, session: &str, title: &str, body: &str, on_click: impl Fn() + Send + 'static) -> windows::core::Result<()> {
    use windows::core::HSTRING;
    use windows::Foundation::TypedEventHandler;
    use windows::UI::Notifications::ToastNotificationManager;
    let toast = toast(session, title, body)?;
    toast.Activated(&TypedEventHandler::new(move |_, _| {
        on_click();
        Ok(())
    }))?;
    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))?.Show(&toast)
}

/// 토스트 한 건을 만든다(띄우지는 않는다) — 글 · 세션 태그 · 그룹
#[cfg(windows)]
fn toast(session: &str, title: &str, body: &str) -> windows::core::Result<windows::UI::Notifications::ToastNotification> {
    use std::hash::{Hash, Hasher};
    use windows::core::HSTRING;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::ToastNotification;
    let text = |s: &str| {
        let s: String = s.chars().filter(|c| !c.is_control() || *c == '\n').collect();
        s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    };
    let xml = XmlDocument::new()?;
    xml.LoadXml(&HSTRING::from(format!(
        r#"<toast><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual></toast>"#,
        text(title),
        text(body)
    )))?;
    let toast = ToastNotification::CreateToastNotification(&xml)?;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    session.hash(&mut h);
    toast.SetTag(&HSTRING::from(format!("{:016x}", h.finish())))?;
    toast.SetGroup(&HSTRING::from("eqmux"))?;
    Ok(toast)
}

/// 클릭을 기다리는 macOS 알림 상한 — 알림 하나가 스레드 하나와, 메인 스레드에서 0.5초마다 알림 센터를 보는
/// 타이머 하나를 쥔다(mac-notification-sys는 '치워졌나'를 그렇게 안다). 대기는 세션당 하나라(show_mac)
/// 이 상한은 대기 중인 알림이 없던 세션에만 걸린다. 넘으면 클릭 없는 알림(플러그인)으로 낸다
#[cfg(target_os = "macos")]
const MAC_CLICK_WAITERS: usize = 16;

/// 세션마다 클릭을 기다리는 macOS 알림 (세대, 제목, 본문) — 같은 세션의 다음 알림이 이것을 알림 센터에서 치운다
#[cfg(target_os = "macos")]
static MAC_SHOWN: Mutex<Option<HashMap<String, (u64, String, String)>>> = Mutex::new(None);

/// macOS 알림 — 누르면 그 페인으로 (FR-G-33). NSUserNotification 대리자가 클릭을 알려 준다.
/// 기다리는 스레드는 사람이 누르거나 알림 센터에서 치울 때 풀린다 (배너가 사라져도 센터에 남아 있으면 계속 기다린다).
/// 그래서 같은 세션의 새 알림은 앞 알림을 센터에서 치우고 대신 기다린다 — 대기는 세션당 하나이고, 센터에는
/// 세션마다 최신 알림만 남는다. 치우기는 새 알림을 보내기 전에 같은 스레드에서 한다 — 제목·본문이 같은 새 알림까지
/// 치우지 않게. 앱 식별자는 플러그인과 같은 규칙 — 개발 빌드는 등록된 번들이 없어 터미널의 것을 빌린다. 둘이 같은 Once를 쓴다
#[cfg(target_os = "macos")]
fn show_mac(app: &AppHandle, session: &str, title: &str, body: &str) -> bool {
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    static WAITING: AtomicUsize = AtomicUsize::new(0);
    static GEN: AtomicU64 = AtomicU64::new(0);
    let gen = GEN.fetch_add(1, Ordering::Relaxed);
    // 이 세션이 기다리던 앞 알림 — 있으면 치우므로 대기 수가 늘지 않는다 (상한을 보지 않는다)
    let prev = MAC_SHOWN.lock().ok().and_then(|mut m| {
        m.get_or_insert_with(HashMap::new).insert(session.to_string(), (gen, title.to_string(), body.to_string()))
    });
    if WAITING.fetch_add(1, Ordering::SeqCst) >= MAC_CLICK_WAITERS && prev.is_none() {
        WAITING.fetch_sub(1, Ordering::SeqCst);
        forget_mac_shown(session, gen);
        return false;
    }
    let bundle = if tauri::is_dev() { "com.apple.Terminal".to_string() } else { app.config().identifier.clone() };
    let _ = mac_notification_sys::set_application(&bundle); // 이미 정했으면 AlreadySet — 그대로 간다
    let (app2, sess, title, body) = (app.clone(), session.to_string(), title.to_string(), body.to_string());
    let spawned = std::thread::Builder::new().name("notify-click".into()).spawn(move || {
        if let Some((_, t, b)) = prev {
            remove_mac_delivered(&t, &b); // 앞 알림을 기다리던 스레드는 '사라짐'으로 풀린다 (조회 주기 0.5초)
        }
        let r = mac_notification_sys::Notification::new()
            .title(&title)
            .message(&body)
            .wait_for_click(true)
            .send();
        WAITING.fetch_sub(1, Ordering::SeqCst);
        forget_mac_shown(&sess, gen);
        match r {
            Ok(mac_notification_sys::NotificationResponse::Click)
            | Ok(mac_notification_sys::NotificationResponse::ActionButton(_)) => activate_pane(&app2, &sess),
            Ok(_) => {}
            Err(e) => crate::diag::write(&format!("NOTIFY-MAC failed: {e}")),
        }
    });
    if spawned.is_err() {
        WAITING.fetch_sub(1, Ordering::SeqCst);
        forget_mac_shown(session, gen);
        return false;
    }
    true
}

/// 기다림이 끝난 알림을 세션 표에서 뺀다 — 그 사이 같은 세션의 새 알림이 자리를 차지했으면 그대로 둔다
#[cfg(target_os = "macos")]
fn forget_mac_shown(session: &str, gen: u64) {
    if let Ok(mut m) = MAC_SHOWN.lock() {
        if let Some(map) = m.as_mut() {
            if map.get(session).is_some_and(|(g, _, _)| *g == gen) {
                map.remove(session);
            }
        }
    }
}

/// 알림 센터에 남은 이 앱의 알림 중 제목·본문이 같은 것을 치운다. 그 알림을 기다리던 스레드는
/// mac-notification-sys의 조회 타이머가 '사라짐'으로 보고 푼다 — 클릭이 아니므로 페인으로 가지 않는다
/// (2026-12-16 실측: 치운 뒤 0.5초 안에 Ok(None)으로 풀린다). 크레이트가 알림 id를 내주지 않아 글로 찾는다 —
/// 제목에 세션 이름이 들어가므로 다른 세션의 알림과 겹치는 일은 이름까지 같을 때뿐이다
#[cfg(target_os = "macos")]
#[allow(deprecated)] // NSUserNotification — mac-notification-sys가 쓰는 바로 그 API다. UserNotifications로 옮길 때 함께 바꾼다
fn remove_mac_delivered(title: &str, body: &str) {
    use objc2_foundation::NSUserNotificationCenter;
    let center = NSUserNotificationCenter::defaultUserNotificationCenter();
    for n in center.deliveredNotifications().iter() {
        let same = n.title().is_some_and(|t| t.to_string() == title)
            && n.informativeText().is_some_and(|b| b.to_string() == body);
        if same {
            center.removeDeliveredNotification(&n);
        }
    }
}

/// 알림을 눌렀다 — 창을 앞으로 올리고 어느 페인인지 프런트에 알린다
#[cfg(any(windows, target_os = "macos"))]
fn activate_pane(app: &AppHandle, session: &str) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    let _ = app.emit_to("main", "notify-activate", serde_json::json!({ "session": session }));
}

/// 알림 제목의 이름 — 화면과 같은 세션 이름(디렉터리 C4). 프런트가 아직 안 보냈으면 id 앞부분
fn display_name(session: &str) -> String {
    crate::ipc::session_name(session).unwrap_or_else(|| session.split('@').next().unwrap_or(session).to_string())
}

fn done_key(session: &str) -> String {
    format!("{session}#done")
}

/// `eqmux report --done` (W2 ipc.rs)이 부른다 — OS 알림 "이름 · 완료" + 알림 센터 항목
pub fn notify_report(app: &AppHandle, session: &str, text: &str) {
    notify_done(app, session, "report", Some(text));
}

/// `eqmux send --type escalate --severity high` (W3 ipc.rs)이 부른다 — 메시지마다 알림 센터 한 건 + OS 알림 한 번.
/// 60초 합침 게이트는 타지 않는다(긴급을 합치면 뒤의 것이 묻힌다). 발신 상한(분당 10건)이 이미 막아 준다.
/// 알림 끔 · 음소거 · 창 포커스는 그대로 따른다 — 그때도 알림 센터 항목은 남는다
pub fn notify_escalate(app: &AppHandle, session: &str, text: &str) {
    let en = crate::setting_str(app, "language").as_deref() == Some("en");
    let name = display_name(session);
    let title = if en { format!("{name} · urgent escalation") } else { format!("{name} · 긴급 에스컬레이션") };
    let body: String = text.chars().take(200).collect();
    let os = crate::setting_str(app, "notifications").as_deref() != Some("off") && !os_quiet(app, session);
    emit_item(app, session, "escalate", &title, &body, os);
    if os {
        show_os(app, session, &title, &body);
    }
}

/// OS 알림을 삼켜야 하는 자리인가 — 음소거(FR-G-35, 세션·워크스페이스)·창 포커스(FR-G-31).
/// 어느 쪽이든 인앱 표시(미확인·알림 센터)는 그대로 동작한다
fn os_quiet(app: &AppHandle, session: &str) -> bool {
    let settings_state: tauri::State<crate::SettingsState> = app.state();
    let muted = settings_state
        .0
        .lock()
        .map(|v| {
            let ws = session.split('@').nth(1).unwrap_or("");
            v.get("muted")
                .and_then(|m| m.as_array())
                .map(|list| list.iter().filter_map(|x| x.as_str()).any(|m| m == session || m == ws))
                .unwrap_or(false)
        })
        .unwrap_or(false);
    muted
        || app
            .webview_windows()
            .values()
            .any(|w| w.is_focused().unwrap_or(false))
}

/// 같은 키의 반복 합침 (FR-G-32) — 최소 간격 안에서는 개수만 센다.
/// Some(그 사이 합친 건수) = 내도 된다 · None = 이번 것은 합쳐졌다
fn pass_gate(app: &AppHandle, key: &str) -> Option<u32> {
    let rt: tauri::State<AgentRt> = app.state();
    let mut gates = rt.notify_gate.lock().ok()?;
    let gate = gates
        .entry(key.to_string())
        .or_insert(NotifyGate { last_ms: 0, suppressed: 0 });
    gate_step(gate, crate::workspace::now_ms())
}

fn gate_step(gate: &mut NotifyGate, now: i64) -> Option<u32> {
    if now - gate.last_ms < NOTIFY_MIN_INTERVAL_MS {
        gate.suppressed += 1;
        return None;
    }
    let n = gate.suppressed;
    gate.last_ms = now;
    gate.suppressed = 0;
    Some(n)
}

/// 알림 센터 항목 (계약 C2) — main 창에만 보낸다. os = 실제로 OS 알림을 냈는가
fn emit_item(app: &AppHandle, session: &str, kind: &str, title: &str, body: &str, os: bool) {
    let workspace = crate::session_origin(app, session)
        .map(|(ws, _)| ws)
        .unwrap_or_else(|| session.split('@').nth(1).unwrap_or("default").to_string());
    let ts = crate::workspace::now_ms();
    let _ = app.emit_to(
        "main",
        "notify-item",
        serde_json::json!({
            "id": format!("{session}-{ts}-{}", next_seq()),
            "session": session,
            "workspace": workspace,
            "kind": kind,
            "title": title,
            "body": body,
            "ts": ts,
            "os": os,
        }),
    );
}

/// 완료 알림 제목·본문 — "완료"는 에이전트가 직접 밝힌 report에만 쓴다. 앱이 감지한 것은 "턴 끝남"
fn done_text(kind: &str, name: &str, detail: Option<&str>, suppressed: u32, en: bool) -> (String, String) {
    let report = kind == "report";
    let title = match (report, en) {
        (true, true) => format!("{name} · done"),
        (true, false) => format!("{name} · 완료"),
        (false, true) => format!("{name} · turn ended"),
        (false, false) => format!("{name} · 턴 끝남"),
    };
    let mut body = match detail.map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => d.to_string(),
        None if en => "The turn has ended".into(),
        None => "턴이 끝났습니다".into(),
    };
    if suppressed > 0 {
        body.push_str(&if en {
            format!(" ({suppressed} more coalesced)")
        } else {
            format!(" (그 사이 {suppressed}건 합침)")
        });
    }
    (title, body)
}

/// 토스트 제목·본문 조립 (B66) — 순수 함수라 언어 분기를 테스트로 고정할 수 있다
fn notify_text(evt: &AgentStateEvt, name: &str, suppressed: u32, en: bool) -> (String, String) {
    let title = if evt.status == "waiting" {
        format!("{name} · {}", waiting_title(evt.waiting_for.as_deref(), en))
    } else if en {
        format!("{name} · exited")
    } else {
        format!("{name} · 종료됨")
    };
    let mut body = if evt.status == "waiting" {
        match evt.waiting_for.as_deref() {
            Some(w) if en => translate_waiting(w).to_string(),
            Some(w) => w.to_string(),
            None if en => "Needs a human response".into(),
            None => "사람의 응답이 필요합니다".into(),
        }
    } else {
        match (evt.exit_code, en) {
            (Some(c), true) => format!("exit {c} · resume {}", if evt.resumable { "available" } else { "unavailable" }),
            (Some(c), false) => format!("exit {c} · 재개 {}", if evt.resumable { "가능" } else { "불가" }),
            (None, true) => "The process exited".into(),
            (None, false) => "프로세스가 종료되었습니다".into(),
        }
    };
    if suppressed > 0 {
        body.push_str(&if en {
            format!(" ({suppressed} transition(s) coalesced)")
        } else {
            format!(" (그 사이 전이 {suppressed}건 합침)")
        });
    }
    (title, body)
}

/// waiting_for 원문 → 영어. 모르는 값은 원문 유지 (FR-D-64 · 프런트 t()와 같은 폴백 규칙)
fn translate_waiting(w: &str) -> &str {
    match w {
        WAIT_QUESTION => "Waiting on a question — answer in this pane to continue",
        WAIT_PLAN => "Waiting on plan approval — answer in this pane to continue",
        "권한 승인 대기" => "Waiting for permission approval",
        "입력 필요 — 이 페인에서 답해야 진행됩니다" => "Input needed — answer in this pane to continue",
        "다이얼로그 응답 대기" => "Waiting on a dialog response",
        "목표 제안 검토 대기" => "Goal proposal awaiting review",
        "샌드박스 승인 대기" => "Sandbox request awaiting approval",
        "워커 승인 대기" => "Worker request awaiting approval",
        other => other,
    }
}

/// 훅 이벤트 → 상태 (D3 · FR-D-30 계열). 모르는 이벤트는 None — 조용히 무시한다.
/// SubagentStop은 매핑하지 않는다 — 서브에이전트 종료 시점에 본체는 아직 busy다.
pub fn hook_status(event: &str) -> Option<&'static str> {
    match event {
        "Stop" => Some("idle"),               // 턴 종료 — 인박스 flush(M3)의 즉시 신호
        "UserPromptSubmit" => Some("busy"),   // 프롬프트 제출 = 작업 시작
        "Notification" => Some("waiting"),    // 승인·응답 필요
        _ => None,
    }
}

/// 대기 문맥의 정본 — 화면 배지·OS 알림 제목·i18n 사전이 전부 이 문자열을 키로 쓴다.
/// 바꾸면 세 곳이 같이 움직여야 한다 (common.ts 사전 · waiting_title).
pub const WAIT_QUESTION: &str = "질문 선택 대기 — 이 페인에서 답해야 진행됩니다";
pub const WAIT_PLAN: &str = "계획 승인 대기 — 이 페인에서 답해야 진행됩니다";
/// Codex의 PermissionRequest (M37) — Claude의 Notification(permission prompt)과 같은 자리.
/// registry_waiting_for가 쓰는 문자열과 같아 사전·알림 제목이 그대로 통한다.
pub const WAIT_PERMISSION: &str = "권한 승인 대기";

/// 사람이 골라야 끝나는 도구 — 도구가 "실행 중"인 내내 화면에는 선택 프롬프트가 떠 있고,
/// 진행은 그 페인에 들어온 키 입력에서만 재개된다. 승인 프롬프트와 달리 Notification 훅이
/// 따라오지 않으므로 이것을 도구명 부연(Activity)으로만 받으면 페인은 그냥 "작업 중"으로 보이고,
/// 대화는 인박스에 쌓이기만 한다 (M3 — busy에는 주입하지 않는다). 사람이 붙어야 진행되는
/// 자리를 관제가 놓치는 구멍이 여기라, 이 두 도구만 상태 전이로 승격한다.
pub fn ask_waiting_for(tool: &str) -> Option<&'static str> {
    match tool {
        "AskUserQuestion" => Some(WAIT_QUESTION),
        "ExitPlanMode" => Some(WAIT_PLAN),
        _ => None,
    }
}

/// 세션 레지스트리의 waitingFor 원문 → 우리 어휘 (B16). 채택 세션(손기동)은 훅이 없어
/// 이 값이 유일한 문맥인데, 그대로 두면 한국어 화면에 영문이 섞여 나온다. Claude가 쓰는
/// 문자열 집합은 이 모듈이 아는 지식이므로(FR-D-60) 번역도 여기서 한다.
/// 모르는 값은 원문 유지 — 부분 파싱 원칙(FR-D-64)과 같은 태도다.
/// 화면은 이 결과를 t()에 통과시키므로 영어 모드에서는 사전이 다시 영어로 돌려준다.
pub fn registry_waiting_for(raw: &str) -> String {
    match raw {
        "permission prompt" => "권한 승인 대기".into(),
        "input needed" => "입력 필요 — 이 페인에서 답해야 진행됩니다".into(),
        "dialog open" => "다이얼로그 응답 대기".into(),
        "goal proposal" => "목표 제안 검토 대기".into(),
        "sandbox request" => "샌드박스 승인 대기".into(),
        "worker request" => "워커 승인 대기".into(),
        other => other.into(),
    }
}

/// OS 알림 제목의 꼬리 (B17) — 잠금 화면·알림 센터는 제목만 보여주는 일이 잦다.
/// 우리가 만든 어휘만 갈라 보고, 모르는 문맥은 종전대로 "승인 대기".
fn waiting_title(waiting_for: Option<&str>, en: bool) -> &'static str {
    match waiting_for {
        Some(w) if w == WAIT_QUESTION => if en { "question" } else { "질문 대기" },
        Some(w) if w == WAIT_PLAN => if en { "plan approval" } else { "계획 승인 대기" },
        Some(w) if w.starts_with("입력 필요") || w.starts_with("다이얼로그") => {
            if en { "response needed" } else { "응답 대기" }
        }
        _ => if en { "approval needed" } else { "승인 대기" },
    }
}

/// 훅 이벤트의 효과 — 상태 전이 3종 외에 2차 소스가 채우는 것 (FR-D-15·18):
/// activity(도구명)와 subagents(동시 실행 수). 상태를 바꾸지 않는 이벤트가 상태를
/// 건드리지 않도록 효과를 분리해 둔다 (순수 함수 — 테스트 대상).
pub enum HookEffect {
    Status(&'static str),
    /// 사람의 선택을 기다리는 프롬프트 (ask_waiting_for) — waiting + 문맥 한 줄.
    /// 레지스트리 재스캔이 되돌리지 못하게 고정된다 (Tracked::asking)
    Ask(&'static str),
    Activity(Option<String>),
    SubagentDelta(i64),
    /// 턴이 Stop 없이 끝났다(API 오류 — StopFailure). 쉬는 상태로 내리되 완료 알림은 내지 않는다 (훅 점검 3번)
    Ended,
    Ignore,
}

pub fn hook_effect(event: &str, payload: &serde_json::Value) -> HookEffect {
    match event {
        "PreToolUse" => {
            let tool = payload.get("tool_name").and_then(|v| v.as_str());
            match tool.and_then(ask_waiting_for) {
                Some(reason) => HookEffect::Ask(reason),
                None => HookEffect::Activity(tool.map(str::to_string)),
            }
        }
        // 실패한 도구는 PostToolUse 대신 PostToolUseFailure로 끝난다 — 끝난 것은 같다 (훅 점검 3번)
        "PostToolUse" | "PostToolUseFailure" => HookEffect::Activity(None),
        "SubagentStart" => HookEffect::SubagentDelta(1),
        "SubagentStop" => HookEffect::SubagentDelta(-1),
        // 권한 요청 (Claude · Codex M37) — 사람이 이 페인에서 답해야 풀린다. 답이 들어오면 그 도구의
        // PreToolUse(허용) 또는 다음 이벤트가 Activity로 와서 busy로 되돌린다 (unstick).
        // 질문 · 계획 창도 이 훅을 거친다 — 사유는 도구로 고른다. 늘 '권한 승인 대기'로 쓰면 PreToolUse가 올린
        // '질문 선택 대기'를 덮고 전이가 한 번 더 난다 (훅 점검 2번)
        "PermissionRequest" => HookEffect::Ask(
            payload
                .get("tool_name")
                .and_then(|v| v.as_str())
                .and_then(ask_waiting_for)
                .unwrap_or(WAIT_PERMISSION),
        ),
        "StopFailure" => HookEffect::Ended,
        "Notification" if !notice_waits(payload) => HookEffect::Ignore,
        e => match hook_status(e) {
            Some(s) => HookEffect::Status(s),
            None => HookEffect::Ignore,
        },
    }
}

/// Claude의 Notification 가운데 사람이 답해야 풀리는 것만 대기로 올린다 — 허용 목록이다 (훅 점검 5번).
/// 유휴 안내(idle_prompt, 턴이 끝나고 ~60초 입력이 없을 때)를 waiting으로 올리면 쉬는 에이전트가 승인 대기로
/// 뜨고, 인박스는 "턴이 끝나면 전달"로 묶이는데 다음 전이가 영영 오지 않는다 (B67). 완료 · 인증 · 한도 ·
/// 플러그인 안내와 모르는 새 종류도 같은 일을 만든다. 그래서 고른 종류만 올리고 나머지는 상태를 바꾸지 않는다 —
/// 진짜 대기는 레지스트리(1차 소스)도 잡는다. agent_needs_input은 동작을 실측하기 전이라 올리지 않는다.
/// notification_type이 없는 옛 버전은 문구로 본다
fn notice_waits(payload: &serde_json::Value) -> bool {
    match payload.get("notification_type").and_then(|v| v.as_str()) {
        Some(kind) => matches!(kind, "permission_prompt" | "elicitation_dialog" | "elicitation_url_dialog"),
        None => !payload
            .get("message")
            .and_then(|m| m.as_str())
            .is_some_and(|m| m.contains("waiting for your input")),
    }
}

/// 서브에이전트가 낸 훅인가 — 입력에 agent_id가 실린다
fn from_subagent(payload: &serde_json::Value) -> bool {
    payload.get("agent_id").and_then(|v| v.as_str()).is_some_and(|a| !a.is_empty())
}

/// Notification 원문 → 대기 문맥. 아는 원문은 우리 어휘로 바꾼다 — 원문 그대로면 한국어 화면 배지에
/// "Claude needs your permission to use Bash"가 섞인다 (U29 · 훅 점검 6번). 어휘는 레지스트리 번역
/// (registry_waiting_for)과 같은 것을 쓴다 — 두 소스가 같은 창을 다른 말로 부르지 않게. 모르는 원문은 그대로
fn notification_waiting(msg: &str) -> String {
    let m = msg.trim();
    let known = if m.starts_with("Claude needs your permission") {
        Some(WAIT_PERMISSION)
    } else if m.starts_with("Claude Code needs your approval for the plan") {
        Some(WAIT_PLAN)
    } else if m.starts_with("A sandboxed command needs network access") {
        Some("샌드박스 승인 대기")
    } else if m.starts_with("Claude proposed a session goal") {
        Some("목표 제안 검토 대기")
    } else if m.starts_with("An MCP server needs your input") || m.starts_with("Claude is waiting on the sign-in to an MCP server") {
        Some("다이얼로그 응답 대기")
    } else if m.starts_with("Claude needs your input") || m.starts_with("Claude Code needs your input") {
        Some("입력 필요 — 이 페인에서 답해야 진행됩니다")
    } else {
        None
    };
    known.map_or_else(|| msg.to_string(), str::to_string)
}

/// 이 페인이 지금 돌리고 있는 추적 (uuid). 한 페인의 추적은 하나여야 하지만, 정리 전
/// 창(스폰 직후의 starting · 채택 직후)에는 둘일 수 있다. HashMap 순서에 맡기면 훅과 비용이
/// 죽은 추적에 붙어, 방송되는 agent_session이 두 uuid 사이를 오간다 — 화면의 재개 앵커가
/// 이미 끝난 대화로 튀고(B38) 상태도 두 추적 사이에서 깜빡인다.
/// 가장 최근에 순번을 받은 것이 지금 도는 프로세스다.
fn current_uuid(map: &HashMap<String, Tracked>, session: &str) -> Option<String> {
    map.iter()
        .filter(|(_, t)| t.app_session == session && t.last_status != "dead")
        .max_by_key(|(_, t)| t.seq)
        .map(|(u, _)| u.clone())
}

/// 훅 효과를 추적 상태에 적용한다 — 전이 판정의 정본 (AppHandle 없이 도는 순수 함수).
/// 반환 `Some(quiet)`: 방송해야 한다. quiet면 이벤트 기록·알림 없이 방송만 (FR-D-17 —
/// activity·subagents는 도구 호출마다 일어나므로 피드에 남기지 않는다. 피드는 전이의 기록이다).
/// `None`: 변화 없음 — 방송하지 않는다. 이때도 asking·activity 정리는 이미 반영돼 있다.
fn apply_effect(
    t: &mut Tracked,
    effect: &HookEffect,
    payload: &serde_json::Value,
    now: i64,
) -> Option<bool> {
    match effect {
        HookEffect::Status(status) => {
            let waiting = (*status == "waiting")
                .then(|| payload.get("message").and_then(|m| m.as_str()).map(notification_waiting))
                .flatten();
            // 이미 기다리는 중에 온 대기 알림 — 같은 창을 다시 알린 것이다(권한 창 약 6초 뒤 · 질문 · 계획 창).
            // 고정된 프롬프트와 이미 정한 문구를 덮지 않는다: 덮으면 '질문 선택 대기'가 영어 원문으로 바뀌고 알림이
            // 한 번 더 난다 (훅 점검 2번). 문구가 비어 있었으면 채우기만 한다 — 상태 전이가 아니다
            if *status == "waiting" && t.last_status == "waiting" {
                if t.asking || t.last_waiting.is_some() || waiting.is_none() {
                    return None;
                }
                t.last_waiting = waiting;
                return Some(true);
            }
            // 턴 경계(Stop·UserPromptSubmit)를 넘었다 — 프롬프트는 닫혔다. 대기 알림(Notification)은 경계가
            // 아니다: 질문 · 계획 대기의 고정을 여기서 풀면 레지스트리의 busy가 '응답 대기'를 덮는다 (훅 점검 9번)
            if *status != "waiting" {
                t.asking = false;
            } else {
                t.before_wait = Some(t.last_status.clone()); // 답 뒤에 돌아갈 자리 (훅 점검 4번)
            }
            // 턴 길이 — 시작은 처음 busy가 된 때(레지스트리가 먼저 busy로 올렸어도 여기서 찍는다),
            // 끝은 Stop. 중간의 승인 대기도 턴의 일부다
            match *status {
                // 쉬다가 들어온 입력이면 새 턴이다 — 시작 시각을 새로 찍는다. Esc로 멈춘 앞 턴은 Stop이 없어
                // 시각이 남고, 그대로 이으면 짧은 턴도 30초를 넘겨 가짜 '턴 완료'가 난다 (훅 점검 3번).
                // 턴 중에 끼어든 입력(busy · waiting)은 앞 시각을 잇는다
                "busy" if !matches!(t.last_status.as_str(), "busy" | "waiting") => t.busy_since = Some(now),
                "busy" => {
                    t.busy_since.get_or_insert(now);
                }
                "idle" => {
                    // 다른 Stop 훅이 막아 이어진 턴의 Stop(stop_hook_active)은 이어지기 전 시작부터 잰다 (훅 점검 5번)
                    let continued = payload.get("stop_hook_active").and_then(|v| v.as_bool()) == Some(true);
                    let started = t.busy_since.take();
                    let from = if continued { t.turn_from.or(started) } else { started };
                    t.turn_done = from.is_some_and(|s| now - s >= TURN_DONE_MIN_MS);
                    t.turn_from = from;
                    t.stop_ms = now;
                }
                _ => {}
            }
            if t.last_status == *status && t.last_waiting == waiting && !t.turn_done {
                return None; // 변화 없음 — 방송하지 않는다 (레지스트리가 먼저 idle로 내렸어도 완료는 알린다)
            }
            t.last_status = (*status).into();
            t.status_ms = now;
            t.last_waiting = waiting;
            t.hook_ms = now; // P-3 — 훅이 더 신선하다는 표식
            if *status == "idle" {
                // 턴 종료 — 도구·서브에이전트 부연도 함께 접는다 (FR-D-15)
                t.activity = None;
                t.subagents = 0;
            }
            Some(false)
        }
        // 사람의 선택을 기다리는 프롬프트 — 도구 시작(PreToolUse)에서 곧바로 waiting으로
        // 올린다. 답이 들어오면 같은 도구의 PostToolUse가 Activity(None)로 와서 풀린다.
        HookEffect::Ask(reason) => {
            let waiting = Some((*reason).to_string());
            t.asking = true;
            t.activity = None; // 도구명 부연은 여기서 의미가 없다 — 문맥은 waiting_for가 준다
            if t.last_status == "waiting" {
                // 이미 기다리는 중 — 같은 창의 다음 훅(PreToolUse → PermissionRequest)이거나 병렬 요청이다.
                // 문구만 바뀌는 것은 전이가 아니다: 알림 · 피드를 다시 내지 않는다 (훅 점검 2번)
                if t.last_waiting == waiting {
                    return None;
                }
                t.last_waiting = waiting;
                t.hook_ms = now;
                return Some(true);
            }
            t.before_wait = Some(t.last_status.clone()); // 답 뒤에 돌아갈 자리 (훅 점검 4번)
            t.last_status = "waiting".into();
            t.status_ms = now;
            t.last_waiting = waiting;
            t.hook_ms = now; // P-3 — 훅이 더 신선하다는 표식
            Some(false)
        }
        HookEffect::Activity(tool) => {
            // 도구 실행 시작 = 승인 완료 — waiting에 고착돼 있으면 되돌린다.
            // degraded(레지스트리 없음) 모드에선 이 전이가 없으면 다음 Stop까지 "승인 대기"로 남는다
            let unstick = t.last_status == "waiting";
            let main_start = tool.is_some() && !from_subagent(payload); // 본체가 도구를 시작했다
            // 쉬는 줄 알았던 본체가 다시 도구를 시작했다 — 다른 Stop 훅이 멈춤을 막아(block) 일을 잇는다. 쉬는 상태로 두면
            // 그 일이 끝날 때까지 '쉬는 중'으로 보이고 인박스가 끼어든다 (훅 점검 5번)
            let resumed = t.last_status == "idle" && main_start;
            t.asking = false; // 답이 들어왔거나(PostToolUse) 다른 도구가 시작됐다
            // UserPromptSubmit을 놓쳤어도 도구가 돌면 턴 중이다. 서브에이전트의 도구는 턴 시작으로 보지 않는다 —
            // 턴이 끝난 뒤에도 배경 서브에이전트는 돌고, 그 시각이 남으면 다음 짧은 턴이 30초를 넘긴 것으로 잰다 (훅 점검 10번)
            if main_start {
                t.busy_since.get_or_insert(now);
            }
            if t.activity == *tool && !unstick && !resumed {
                return None;
            }
            t.activity = tool.clone();
            if !unstick && !resumed {
                return Some(true); // 부연만 바뀌었다 — 기록 없이 방송만
            }
            // 답 뒤에는 기다리기 전 자리로 돌아간다 (훅 점검 4번) — 본체가 쉬는 동안 배경 에이전트가 물은 것이면 답 뒤에도
            // 쉬는 중이다. busy로 올리면 Stop이 다시 오지 않아 그대로 굳고, 10분 뒤 '멈춤'까지 뜬다. 본체가 도구를
            // 시작했으면 일하는 중이다
            let back_to_idle = unstick && !main_start && t.before_wait.as_deref() == Some("idle");
            t.before_wait = None;
            if back_to_idle {
                t.last_status = "idle".into();
                t.activity = None; // 서브에이전트 수는 그대로 — 배경 에이전트는 아직 돈다
            } else {
                t.last_status = "busy".into();
            }
            t.status_ms = now;
            t.last_waiting = None;
            t.hook_ms = now; // P-3 — 이 전이도 훅 소스다
            Some(false) // 상태 전이이므로 피드·알림 경로로 보낸다
        }
        HookEffect::SubagentDelta(d) => {
            let next = (t.subagents + d).max(0);
            if t.subagents == next {
                return None;
            }
            t.subagents = next;
            Some(true)
        }
        HookEffect::Ended => {
            // 끝나지 못한 턴 — 시작 시각만 지우고 완료로 세지 않는다. 프롬프트도 함께 닫혔다
            t.asking = false;
            t.busy_since = None;
            t.turn_done = false;
            if t.last_status == "idle" && t.last_waiting.is_none() {
                return None;
            }
            t.last_status = "idle".into();
            t.status_ms = now;
            t.last_waiting = None;
            t.hook_ms = now; // P-3 — 훅이 더 신선하다는 표식
            t.activity = None;
            t.subagents = 0;
            Some(false)
        }
        HookEffect::Ignore => None,
    }
}

// ── 같은 파일 동시 편집 (§13-1 · 계약 C1) ─────────────────────────────────
// 편집 도구가 끝난 자리(PostToolUse — 거부된 편집은 세지 않는다)에서 경로를 받아, 다른 세션이
// 최근 10분(결정 Q3) 안에 같은 파일을 고쳤으면 `edit-conflict`를 낸다. 막거나 메시지를 보내지 않는다.
// Bash로 고친 파일(sed -i, 리다이렉트)은 잡지 못한다 — 화면 문구가 "편집 도구로 고친 것만"이라고 적는다.

/// 동시 편집 판정 창 (결정 Q3)
pub const EDIT_WINDOW_MS: i64 = 10 * 60_000;

/// 편집 도구 payload → (도구명, 경로). NotebookEdit만 키가 notebook_path다.
/// Codex는 apply_patch가 경로를 패치 본문에 싣는다 — 실측 전이라 잡지 않는다
pub fn edited_path(payload: &serde_json::Value) -> Option<(&str, &str)> {
    let tool = payload.get("tool_name")?.as_str()?;
    let key = match tool {
        "Edit" | "Write" | "MultiEdit" => "file_path",
        "NotebookEdit" => "notebook_path",
        _ => return None,
    };
    let path = payload.get("tool_input")?.get(key)?.as_str().filter(|p| !p.is_empty())?;
    Some((tool, path))
}

/// 판정 키 — 구분자를 하나로, Windows는 대소문자도 접는다 (같은 파일이 두 철자로 오지 않게)
fn edit_key(path: &str) -> String {
    let p = path.replace('\\', "/");
    if cfg!(windows) { p.to_lowercase() } else { p }
}

/// 화면 표시용 — 워크스페이스 안이면 상대 경로(`src/x.ts`), 밖이면 원문
fn display_path(cwd: &str, path: &str) -> String {
    let (k, base) = (edit_key(path), edit_key(cwd));
    let base = base.trim_end_matches('/');
    match k.strip_prefix(base).and_then(|r| r.strip_prefix('/')) {
        // 원문 철자를 살린다. 접기가 ASCII 밖에서 길이를 바꿨으면 접힌 쪽을 그대로 쓴다
        Some(rest) => match path.get(path.len().saturating_sub(rest.len())..) {
            Some(orig) if k.len() == path.len() => orig.replace('\\', "/"),
            _ => rest.to_string(),
        },
        None => path.to_string(),
    }
}

/// 한 파일의 최근 편집자 집합에 이 편집을 넣는다 (순수 함수 — 테스트 대상).
/// 낼 것: 이 세션이 창 안에 새로 들어왔고 다른 세션이 이미 있을 때만 — 같은 세션의 연속 편집이
/// 경고를 반복하지 않는다. 창이 지나 빠졌다가 다시 고치면 다시 알린다.
fn edit_overlap(seen: &mut HashMap<String, i64>, session: &str, now: i64) -> Option<Vec<String>> {
    seen.retain(|_, ts| now - *ts < EDIT_WINDOW_MS);
    let fresh = seen.insert(session.to_string(), now).is_none();
    if !fresh || seen.len() < 2 {
        return None;
    }
    let mut who: Vec<String> = seen.keys().cloned().collect();
    who.sort();
    Some(who)
}

/// PostToolUse마다 부른다 — 편집 도구가 아니면 곧바로 끝난다
fn record_edit(app: &AppHandle, session: &str, payload: &serde_json::Value) {
    let Some((tool, path)) = edited_path(payload) else { return };
    let Some((ws, cwd)) = crate::session_origin(app, session) else { return };
    let now = crate::workspace::now_ms();
    let rt: tauri::State<AgentRt> = app.state();
    let hit = {
        let Ok(mut all) = rt.recent_edits.lock() else { return };
        let key = format!("{ws}\n{}", edit_key(path));
        let hit = edit_overlap(all.entry(key).or_default(), session, now);
        all.retain(|_, s| s.values().any(|ts| now - *ts < EDIT_WINDOW_MS)); // 다른 파일의 낡은 칸도 걷는다
        hit
    };
    // 13-3 · 13-5가 쓸 기록 (C4) — 쓰기 스레드로 넘길 뿐 막지 않는다
    let store: tauri::State<crate::StoreState> = app.state();
    store.0.touch_file(&ws, session, path, tool, now);
    // 같은 페르소나 두 슬롯이 같은 기억 파일에 덧붙이는 것은 허용된 사용이다 (U113) — 기억 · 노트 폴더는 경고하지 않는다 (B268)
    if let Some(sessions) = hit.filter(|_| !crate::owns::app_file(&crate::owns::repo_rel(&cwd, path))) {
        let _ = app.emit_to(
            "main",
            "edit-conflict",
            serde_json::json!({ "workspace": ws, "path": display_path(&cwd, path), "sessions": sessions, "ts": now }),
        );
    }
    // 직함별 담당 경로 (§13-1 · W5 owns.rs) — 역할 파일 owns 밖이면 경고만. owns 없음 = 아무것도. (세션, 파일) 10분 1회
    if let Some((rel, owns)) = crate::owns::edit_warning(&cwd, session, path, now) {
        let _ = app.emit_to(
            "main",
            "edit-outside-owns",
            serde_json::json!({ "workspace": ws, "session": session, "path": rel, "owns": owns, "ts": now }),
        );
    }
}

// ── 주입 결과 (B10 · B168) ──────────────────────────────────────────────────
// '전달됨'이 실제 주입보다 20초 넘게 먼저 붙었다(B168) — 프런트가 큐에 넣는 순간 표시했기 때문이다.
// 진짜 도착은 수신 에이전트가 그 프롬프트로 턴을 시작한 때다: UserPromptSubmit의 prompt에 주입 머리
// (`[EQ·ask #12]`, 묶음은 `1) 이름·ask #12:`)가 실려 온다. 거기서 원장 id를 뽑아 알리고 로그에 남긴다.

const MSG_TYPES: [&str; 5] = ["ask", "handoff", "report", "review", "escalate"];

/// 주입 프롬프트 → 원장 id. 머리의 `·타입 #N`만 센다 — 본문 속 `#3`이나 회신 표시 `(#N에 회신)`은 아니다
pub fn injected_ids(prompt: &str) -> Vec<i64> {
    if !prompt.trim_start().starts_with("[EQ") {
        return Vec::new();
    }
    let mut ids = Vec::new();
    for ty in MSG_TYPES {
        let tag = format!("·{ty} #");
        for (i, _) in prompt.match_indices(&tag) {
            let digits: String = prompt[i + tag.len()..].chars().take_while(char::is_ascii_digit).collect();
            if let Ok(n) = digits.parse() {
                ids.push(n);
            }
        }
    }
    ids.sort_unstable();
    ids.dedup();
    ids
}

fn record_injected(app: &AppHandle, session: &str, payload: &serde_json::Value) {
    let Some(prompt) = payload.get("prompt").and_then(|p| p.as_str()) else { return };
    let ids = injected_ids(prompt);
    if ids.is_empty() {
        return;
    }
    let ws = crate::session_origin(app, session).map(|(ws, _)| ws).unwrap_or_default();
    crate::diag::write(&format!("INJECT-SUBMITTED {session} ids={ids:?}"));
    let _ = app.emit_to(
        "main",
        "message-injected",
        serde_json::json!({ "workspace": ws, "session": session, "ids": ids, "ts": crate::workspace::now_ms() }),
    );
}

// ── 승인함 원문 (§13-4) · 멈춘 세션 (A5) — 계약 C2 ───────────────────────────

/// 승인함 행의 원문 상한 — 한 줄 칸이다. 넘으면 말줄임
const PENDING_INPUT_MAX: usize = 400;
/// busy인데 훅·statusLine 신호가 이만큼 없으면 멈춤 (A5). PTY 출력은 근거로 쓰지 않는다 —
/// Claude Code는 막혀 있어도 스피너가 출력을 계속 낸다. 긴 Bash 하나도 여기에 걸린다(그것도 "진행 없음"이다)
pub const STALL_MS: i64 = 10 * 60_000;

/// tool_input → 사람이 읽는 한 줄. 아는 키(명령·경로·URL)가 있으면 그것, 없으면 JSON 그대로.
/// Codex의 command는 배열로 올 수 있다
fn tool_summary(input: &serde_json::Value) -> String {
    use serde_json::Value;
    let pick = ["command", "file_path", "notebook_path", "url", "pattern", "path"]
        .iter()
        .find_map(|k| match input.get(k)? {
            Value::String(s) => Some(s.clone()),
            Value::Array(a) => Some(a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")),
            _ => None,
        });
    let s = pick.unwrap_or_else(|| if input.is_null() { String::new() } else { input.to_string() });
    match s.char_indices().nth(PENDING_INPUT_MAX) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s,
    }
}

/// PreToolUse·PermissionRequest payload → 승인함 한 줄. 질문·계획은 [페인으로 가기]만 받는다
pub fn pending_of(payload: &serde_json::Value) -> Option<PendingTool> {
    let tool = payload.get("tool_name")?.as_str()?;
    let kind = match tool {
        "AskUserQuestion" => "question",
        "ExitPlanMode" => "plan",
        _ => "tool",
    };
    let input = tool_summary(payload.get("tool_input").unwrap_or(&serde_json::Value::Null));
    let agent = payload.get("agent_id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    // 저장소 경계가 물은 권한 요청이면 `eqmux _hook`이 사유를 실어 보낸다 (경계 작업 6번)
    let boundary = payload.get("eqmux_boundary").and_then(|b| serde_json::from_value::<BoundaryAsk>(b.clone()).ok());
    Some(PendingTool { tool: tool.into(), input, kind, agent, boundary, ..Default::default() })
}

/// 같은 도구 호출인가 (훅 점검 4번) — 이름과 부른 에이전트가 같고, 도구 승인은 원문 요약까지 같다.
/// 권한 요청 입력에는 tool_use_id가 없어 원문으로 가린다 — 이름만 보면 병렬로 도는 다른 Bash를 같은 것으로 본다.
/// 질문 · 계획은 에이전트마다 하나만 떠 있고 답이 원문에 붙을 수 있어 원문은 보지 않는다.
/// agent_id가 한쪽에만 있으면(권한 요청에 안 실리는 버전) 에이전트는 보지 않는다
fn same_call(a: &PendingTool, b: &PendingTool) -> bool {
    a.tool == b.tool
        && (a.agent.is_empty() || b.agent.is_empty() || a.agent == b.agent)
        && (a.kind != "tool" || a.input == b.input)
}

/// 승인 · 질문 · 계획을 기다리는 동안 온 다른 도구 호출의 훅인가 (순수 함수, 훅 점검 4번) — 병렬 도구나
/// 서브에이전트가 돈다. 그 훅이 승인함 원문을 덮거나 waiting을 busy로 풀면, 카드는 사람이 보지 않은 명령을 보이고
/// 페인은 승인을 기다리는데 '작업 중'으로 뜬다. 다른 에이전트의 호출은 늘 남의 것이다. 같은 에이전트의 다른
/// 호출은 병렬 도구일 수도, 거부 뒤 넘어간 것일 수도 있다 — 레지스트리가 있는 Claude만 남의 것으로 본다
/// (넘어갔으면 레지스트리가 2초 안에 busy로 푼다, apply_registry). 레지스트리가 없는 Codex · 저하 모드는 종전대로
/// 다음 도구를 답이 끝난 신호로 받는다
fn other_call_while_asking(t: &Tracked, event: &str, payload: &serde_json::Value) -> bool {
    if !t.asking || !matches!(event, "PreToolUse" | "PostToolUse" | "PostToolUseFailure") {
        return false;
    }
    let (Some(asked), Some(call)) = (t.pre_tool.as_ref(), pending_of(payload)) else { return false };
    if same_call(asked, &call) {
        return false;
    }
    // 질문 · 계획 창은 그 에이전트를 막는다 — 창이 떠 있는 동안 같은 에이전트는 다른 도구를 시작하지 못한다. 같은
    // 에이전트가 새 도구를 시작했으면 창은 이미 닫혔다(계획 거절 'No, keep planning' 뒤 이어 읽기). 남의 호출로 보면
    // 그 턴이 끝날 때까지 '응답 대기'로 굳는다 — 레지스트리의 busy도 질문 · 계획 고정은 풀지 못한다 (훅 점검 3번)
    if asked.kind != "tool" && event == "PreToolUse" && asked.agent == call.agent {
        return false;
    }
    asked.agent != call.agent || (!is_codex(&t.cli) && !t.degraded)
}

/// 훅 한 건이 남기는 부연 — 마지막 도구 원문과 생존 신호 (순수 함수). 반환: 멈춤이 방금 풀렸다.
/// 도구가 끝나면 같은 호출일 때만 지운다 — 병렬 도구 중 먼저 끝난 것이 승인 대기 중인 것을 지우지 않게
fn note_hook(t: &mut Tracked, event: &str, payload: &serde_json::Value, now: i64) -> bool {
    match event {
        "PreToolUse" | "PermissionRequest" => t.pre_tool = pending_of(payload),
        "PostToolUse" | "PostToolUseFailure" => {
            let done = pending_of(payload);
            if t.pre_tool.as_ref().zip(done.as_ref()).is_some_and(|(p, d)| same_call(p, d)) {
                t.pre_tool = None;
            }
        }
        "Stop" | "StopFailure" | "UserPromptSubmit" => t.pre_tool = None,
        // 세션이 끝났다(/clear · 종료) — 떠 있던 프롬프트도 함께 닫혔다. 상태는 바꾸지 않는다: 종료면 곧 dead가 오고,
        // 여기서 idle로 내리면 닫히는 페인에 인박스를 주입한다
        "SessionEnd" => {
            t.pre_tool = None;
            t.asking = false;
        }
        _ => {}
    }
    note_signal(t, event, now)
}

/// 상태 줄 한 번도 생존 신호다 (순수 함수, 훅 점검 12번) — 프로세스가 살아 상태 줄을 다시 그렸다. 멈춤 판정
/// (stall_step)의 기준 시각만 당기고, 마지막 훅(last_hook — 상태 판정 근거)은 건드리지 않는다. 반환: 멈춤이 방금 풀렸다
fn note_statusline(t: &mut Tracked, now: i64) -> bool {
    t.signal_ms = now;
    std::mem::take(&mut t.stalled)
}

/// 생존 신호 (A5) — 어떤 훅이든 왔다. 반환: 멈춤이 방금 풀렸다
fn note_signal(t: &mut Tracked, event: &str, now: i64) -> bool {
    t.signal_ms = now;
    t.last_hook = Some((event.to_string(), now));
    std::mem::take(&mut t.stalled)
}

// ── 승인함 응답 경로 (§13-4 · 결정 Q1(b)) ──────────────────────────────────
// Claude Code의 PermissionRequest 훅은 승인 창과 **함께** 뜬다 (2.1.316 Windows 실측, 2026-11-02):
//   · 창은 훅 시작과 같은 순간(+67ms) 그려진다 — 훅이 막고 있어도 사람은 페인에서 답할 수 있다
//   · 훅이 allow를 내면 창이 닫히고 도구가 돈다("Allowed by PermissionRequest hook")
//   · 사람이 페인에서 먼저 답하면 그 답이 이긴다. 그 뒤 훅이 늦게 allow를 내도 무시된다(No → 실행 안 됨)
// 그래서 훅은 앱의 버튼을 기다리기만 하고, 페인 쪽 흐름은 하나도 바뀌지 않는다.
// 훅 시한(600초, write_hook_settings)보다 먼저 놓아 연결 스레드가 남지 않게 한다.

/// 훅이 앱의 답을 기다리는 상한 — 훅 시한 600초보다 짧게
const APPROVAL_WAIT: Duration = Duration::from_secs(570);
/// 대기 중 훅 연결을 들여다보는 간격 (훅 점검 1번) — 페인에서 Esc로 거부하면 Claude Code가 훅을 죽이고
/// Stop · PostToolUseFailure도 오지 않는다(2.1.355 · 357 실측). 끊긴 연결은 이 간격 안에 칸과 스레드를 놓는다
const APPROVAL_TICK: Duration = Duration::from_millis(250);
/// 승인함 답이 훅에 닿았는지 기다리는 상한 — 훅 스레드는 받는 즉시 답한다. 화면 스레드를 오래 쥐지 않게 짧게
const APPROVAL_ACK: Duration = Duration::from_millis(800);

/// 훅이 내는 결정 JSON (PermissionRequest 출력 스키마). updates: 허용과 함께 걸 규칙(launch::run_updates — 행선지
/// session). 거부에는 싣지 않는다
fn approval_output(allow: bool, updates: Vec<serde_json::Value>) -> serde_json::Value {
    let decision = if allow && !updates.is_empty() {
        serde_json::json!({ "behavior": "allow", "updatedPermissions": updates })
    } else if allow {
        serde_json::json!({ "behavior": "allow" })
    } else {
        serde_json::json!({ "behavior": "deny", "message": "Denied by the user from the EQMUX dashboard" })
    };
    serde_json::json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": decision } })
}

/// 승인함에 칸을 만들 요청인가 (순수 함수, 훅 점검 2번) — 도구 승인만. 질문 · 계획은 답을 고르는 일이라 앱에서
/// 답할 수 없다 — 칸을 만들면 답이 올 리 없는 대기가 버스 연결 하나를 570초 쥔다
fn waits_for_app(pending: &PendingTool) -> bool {
    pending.kind == "tool"
}

/// 권한 요청의 제안 → [이 실행 동안 허용]에 실을 규칙 (구현 요청 B 6번 · 사용자 결정 2026-12-24 "이 실행 동안만").
/// 카드 원문이 잘린(400자 초과) 호출에는 없다 — 사람이 다 보지 못했다. 거르는 기준은 launch::run_rules
fn run_rules_of(payload: &serde_json::Value, p: &PendingTool) -> Vec<crate::launch::RunRule> {
    let home = crate::home_dir();
    let cut = p.input.chars().count() > PENDING_INPUT_MAX;
    crate::launch::run_rules(payload.get("permission_suggestions"), cut, home.to_str())
}

/// IPC 훅 연결 스레드에서 부른다 (apply_hook 다음) — 앱의 [허용]·[거부]를 기다렸다가 훅 출력을 돌려준다.
/// None = 결정 없음(페인에서 답했다, 턴이 끝났다, 시한, Codex, 질문 · 계획) → 훅은 아무것도 내지 않는다.
/// gone: 훅 프로세스 쪽 연결이 끊겼는가 — 끊기면 그 칸을 바로 놓는다(Unix 소켓만 안다, Windows는 늘 false)
pub fn wait_approval(app: &AppHandle, session: &str, payload: &serde_json::Value, gone: &dyn Fn() -> bool) -> Option<serde_json::Value> {
    let pending = pending_of(payload).filter(waits_for_app)?;
    let rt: tauri::State<AgentRt> = app.state();
    let codex = rt
        .by_uuid
        .lock()
        .ok()
        .and_then(|m| current_uuid(&m, session).and_then(|u| m.get(&u).map(|t| is_codex(&t.cli))))?;
    if codex {
        return None; // Codex의 결정 출력 형식은 실측 전이다 — 페인에서 답한다
    }
    let (tx, rx) = channel();
    let id = next_seq(); // 내 대기의 표식 — 시한 정리 때 새 대기를 걷지 않게. 카드의 [허용] · [거부]도 이 번호로 온다
    let since_ms = crate::workspace::now_ms();
    let mut held = PendingTool { id, since_ms, ..pending.clone() };
    // [이 실행 동안 허용]의 규칙 (구현 요청 B 6번) — 저장소 경계가 물은 창에는 싣지 않는다. 가드가 규칙보다 먼저 돌아
    // 세션 규칙으로는 경계가 다시 묻는다(그 창에는 제안도 오지 않는다, 2.1.357 실측). 경계 사유를 채우는 자리는 이 줄 앞이다
    let rules = if held.boundary.is_none() { run_rules_of(payload, &held) } else { Vec::new() };
    held.run_rules = rules.iter().map(crate::launch::RunRule::label).collect();
    let slot = ApprovalWait { pending: held, id, tx };
    put_approval(&mut *rt.approvals.lock().ok()?, session, slot);
    sync_waits(app, session); // 카드 한 장 — 칸이 들어왔다
    let deadline = std::time::Instant::now() + APPROVAL_WAIT;
    let mut lost = false; // 훅 쪽 연결이 끊겼다
    let got = loop {
        match rx.recv_timeout(APPROVAL_TICK) {
            Ok(d) => break Some(d),
            // 칸이 걷혔다 — 같은 호출이 끝났다 · 턴이 넘어갔다 · 같은 에이전트의 새 요청 · 레지스트리가 대기를 벗어났다
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break None,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if gone() {
                    lost = true;
                    break None;
                }
                if std::time::Instant::now() >= deadline {
                    break None;
                }
            }
        }
    };
    // 시한 · 끊김이면 내 칸이 아직 남았다 — 걷고 카드를 내린다(이미 걷혔으면 아무 일도 없다)
    if rt.approvals.lock().is_ok_and(|mut a| !take_approvals(&mut a, session, |w| w.id == id).is_empty()) {
        sync_waits(app, session);
    }
    // 받는 순간 훅이 아직 붙어 있어야 답이 닿는다 — 끊겼으면 승인함에 '전하지 못함'으로 돌려준다
    let answer = got.and_then(|d| {
        let alive = !gone();
        let _ = d.ack.send(alive);
        lost |= !alive;
        // [이 실행 동안 허용]이면 이 칸의 규칙을 함께 싣는다 — 행선지 session: 파일을 쓰지 않고 --resume이면 사라진다
        let updates = if d.allow && d.run { crate::launch::run_updates(&rules) } else { Vec::new() };
        alive.then(|| approval_output(d.allow, updates))
    });
    if lost {
        hook_lost(app, session, &pending);
    }
    answer
}

/// 고정을 다음 대기로 옮긴다 (순수 함수, 훅 점검 1번) — 고정된 호출이 끝났거나 그 훅이 사라졌을 때. 아직 기다리는
/// 다른 칸(병렬 서브에이전트의 요청)이 있으면 그 호출이 새 고정이고 true. 없으면 고정을 풀고 false
fn repin(t: &mut Tracked, done: &PendingTool) -> bool {
    t.pre_tool = t
        .waits
        .iter()
        .find(|w| !same_call(w, done))
        .map(|w| PendingTool { id: 0, since_ms: 0, run_rules: Vec::new(), ..w.clone() }); // 칸의 것은 칸에만
    t.asking = t.pre_tool.is_some();
    t.asking
}

/// 기다리던 훅이 사라졌다 (훅 점검 1번) — 페인에서 Esc로 거부해 Claude Code가 그 훅을 죽였다. 그 호출의 승인 창은
/// 닫혔으니 고정도 함께 푼다(다른 칸이 기다리면 그쪽으로 옮긴다). 상태는 레지스트리가 2초 안에 정한다 — 고정이
/// 남으면 레지스트리를 막고 카드가 '답할 수 없음'으로 남는다
fn hook_lost(app: &AppHandle, session: &str, pending: &PendingTool) {
    let rt: tauri::State<AgentRt> = app.state();
    let evt = rt.by_uuid.lock().ok().and_then(|mut map| {
        let uuid = current_uuid(&map, session)?;
        let t = map.get_mut(&uuid)?;
        if !(t.asking && t.pre_tool.as_ref().is_some_and(|p| same_call(p, pending))) {
            return None;
        }
        repin(t, pending);
        t.seq = next_seq();
        Some(evt_of(t, &uuid))
    });
    crate::diag::write(&format!("APPROVAL-HOOK-GONE {session} {}", pending.tool));
    if let Some(e) = evt {
        let _ = app.emit_to("main", "agent-state", e); // 카드만 바뀌었다 — 전이가 아니다
    }
}

/// 승인함 대기 칸 → 추적의 거울(Tracked.waits) → 방송 (훅 점검 1번). 칸이 들고 날 때마다 부른다.
/// 잠금 순서는 approvals → by_uuid 하나다 — 반대로 잡는 경로를 만들지 않는다(교착)
fn sync_waits(app: &AppHandle, session: &str) {
    let rt: tauri::State<AgentRt> = app.state();
    let evt = {
        let Ok(a) = rt.approvals.lock() else { return };
        let waits: Vec<PendingTool> = a.get(session).map(|v| v.iter().map(|w| w.pending.clone()).collect()).unwrap_or_default();
        let Ok(mut map) = rt.by_uuid.lock() else { return };
        let Some(uuid) = current_uuid(&map, session) else { return };
        let Some(t) = map.get_mut(&uuid) else { return };
        if t.waits == waits {
            return;
        }
        t.waits = waits;
        t.seq = next_seq();
        evt_of(t, &uuid)
    };
    // 상태 전이가 아니다 — 카드만 바뀌었다. 피드 · 알림 없이 방송만
    let _ = app.emit_to("main", "agent-state", evt);
}

/// 그 세션의 대기를 모두 놓는다 — 레지스트리가 waiting을 벗어났다(페인에서 답했다). 놓인 훅은 결정 없이 끝난다
fn release_all_waits(app: &AppHandle, session: &str) {
    let rt: tauri::State<AgentRt> = app.state();
    let taken = rt.approvals.lock().map(|mut a| take_approvals(&mut a, session, |_| true)).unwrap_or_default();
    if !taken.is_empty() {
        sync_waits(app, session);
    }
}

/// 대기 한 칸을 넣는다 (순수 함수) — 같은 에이전트의 이전 대기는 여기서 버려진다(끝이 drop되어 그 훅은 결정
/// 없이 풀린다). 다른 에이전트(병렬 서브에이전트)의 대기는 그대로 둔다 (훅 점검 4번)
fn put_approval(a: &mut HashMap<String, Vec<ApprovalWait>>, session: &str, w: ApprovalWait) {
    let slots = a.entry(session.to_string()).or_default();
    slots.retain(|old| old.pending.agent != w.pending.agent);
    slots.push(w);
}

/// 조건에 맞는 대기를 꺼낸다 (순수 함수) — 꺼낸 끝을 버리면 그 훅은 결정 없이 풀린다. 빈 세션 칸은 지운다
fn take_approvals(a: &mut HashMap<String, Vec<ApprovalWait>>, session: &str, hit: impl Fn(&ApprovalWait) -> bool) -> Vec<ApprovalWait> {
    let Some(slots) = a.get_mut(session) else { return Vec::new() };
    let (out, keep): (Vec<_>, Vec<_>) = std::mem::take(slots).into_iter().partition(|w| hit(w));
    if keep.is_empty() {
        a.remove(session);
    } else {
        a.insert(session.to_string(), keep);
    }
    out
}

/// 대기 중인 훅을 놓는다 — 페인에서 답했거나 턴이 넘어갔다 (note_hook 다음, apply_hook에서). 놓였으면 카드도 내린다
fn release_approval(app: &AppHandle, session: &str, event: &str, payload: &serde_json::Value) {
    let rt: tauri::State<AgentRt> = app.state();
    let released = rt.approvals.lock().map(|mut a| !released_by(&mut a, session, event, payload).is_empty()).unwrap_or(false);
    if released {
        sync_waits(app, session);
    }
}

/// 배경 서브에이전트 · 작업의 보고가 사용자 메시지로 들어왔다 (순수 함수, 훅 점검 10번) — Claude Code는 그 보고를
/// `<task-notification>`으로 감싸 넣고 UserPromptSubmit도 그때 돈다. 사람이 친 줄이 아니라 떠 있던 창이 닫힌 신호가 아니다
fn background_report(payload: &serde_json::Value) -> bool {
    payload
        .get("prompt")
        .and_then(|p| p.as_str())
        .is_some_and(|p| p.trim_start().starts_with("<task-notification>"))
}

/// 이 훅으로 놓이는 대기 (순수 함수). 반환한 끝은 버려진다
fn released_by(a: &mut HashMap<String, Vec<ApprovalWait>>, session: &str, event: &str, payload: &serde_json::Value) -> Vec<ApprovalWait> {
    match event {
        // 배경 보고 — 떠 있던 승인 창은 그대로다 (훅 점검 10번)
        "UserPromptSubmit" if background_report(payload) => Vec::new(),
        // 턴 경계 · 세션 끝 — 떠 있던 승인 창은 모두 닫혔다
        "Stop" | "StopFailure" | "UserPromptSubmit" | "SessionEnd" => take_approvals(a, session, |_| true),
        // 그 서브에이전트가 끝났다 — 그 에이전트의 대기만 놓는다
        "SubagentStop" => match payload.get("agent_id").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
            Some(agent) => take_approvals(a, session, |w| w.pending.agent == agent),
            None => Vec::new(),
        },
        // 같은 호출이 끝났다(= 페인에서 허용했다). 병렬로 도는 다른 호출의 끝은 놓지 않는다 — 이름이 같아도
        // 원문이 다르다 (훅 점검 4번). 입력을 못 읽은 끝도 놓지 않는다(예전엔 도구 이름이 없다고 아무 대기나 놓았다)
        "PostToolUse" | "PostToolUseFailure" => match pending_of(payload) {
            Some(done) => take_approvals(a, session, |w| same_call(&w.pending, &done)),
            None => Vec::new(),
        },
        _ => Vec::new(),
    }
}

/// 사람이 카드에서 본 칸을 꺼낸다 (순수 함수, 훅 점검 1 · 4번). id가 있으면 그 칸이고, 그 칸의 도구 · 원문도 본 것과
/// 같아야 한다. id가 없으면(옛 화면) 도구 · 원문이 같은 칸. 없으면 그 이유 — NO_HOOK(기다리는 훅이 없다) ·
/// OTHER_TOOL(다른 호출을 기다린다). 맞지 않는 대기는 그대로 둔다: 맞는 카드에서 다시 답하거나 페인에서 답한다.
/// rules: [이 실행 동안 허용]이면 카드에 보인 규칙 글 — 칸의 규칙과 같아야 한다 (구현 요청 B 6번)
fn take_seen(
    a: &mut HashMap<String, Vec<ApprovalWait>>,
    session: &str,
    id: u64,
    tool: &str,
    input: &str,
    rules: Option<&[String]>,
) -> Result<ApprovalWait, &'static str> {
    let slots = a.get_mut(session).filter(|s| !s.is_empty()).ok_or("NO_HOOK")?;
    let i = slots
        .iter()
        .position(|w| {
            (id == 0 || w.id == id)
                && w.pending.kind == "tool"
                && w.pending.tool == tool
                && w.pending.input == input
                && rules.is_none_or(|r| w.pending.run_rules == r)
        })
        .ok_or("OTHER_TOOL")?;
    let w = slots.remove(i);
    if slots.is_empty() {
        a.remove(session);
    }
    Ok(w)
}

/// 승인함 [허용]·[거부] (C2). 누르는 순간 다시 본다 — 그 세션이 아직 waiting이고, 사람이 카드에서 본 칸(id)을
/// 훅이 기다리고 있어야 한다. 도구 · 원문(seen_tool · seen_input)도 같아야 한다 — 이름만 같은 다른 명령을
/// 허용하지 않는다 (훅 점검 4번). 훅이 답을 받는 순간 아직 붙어 있었는지 확인하고 돌려준다 (훅 점검 1번).
/// reason 코드: NOT_WAITING(이미 답했거나 상태가 바뀜 · 훅이 끊겼다) · OTHER_TOOL(다른 도구를 기다림) ·
/// NO_HOOK(훅 대기가 없다 — Codex, 질문·계획, 훅 이전에 뜬 세션: 페인에서 답한다).
/// run_rules: [이 실행 동안 허용]을 눌렀을 때 카드에 보인 규칙 글 (구현 요청 B 6번 · 사용자 결정 2026-12-24 "이 실행
/// 동안만") — 허용에만 쓰고, 칸의 규칙과 같아야 한다(다르면 OTHER_TOOL). 그 규칙이 허용 결정의 updatedPermissions로
/// 실린다(행선지 session). 앱은 어디에도 저장하지 않는다 — 재개 · 권한 재시작하면 Claude Code가 다시 묻는다
#[tauri::command]
pub fn approval_respond(
    app: AppHandle,
    session: String,
    allow: bool,
    seen_tool: String,
    seen_input: String,
    id: Option<u64>,
    run_rules: Option<Vec<String>>,
    share: Option<String>,
) -> serde_json::Value {
    let fail = |reason: &str| serde_json::json!({ "ok": false, "reason": reason });
    let rt: tauri::State<AgentRt> = app.state();
    let cwd = rt.by_uuid.lock().ok().and_then(|m| {
        current_uuid(&m, &session).and_then(|u| m.get(&u)).filter(|t| t.last_status == "waiting").map(|t| t.cwd.clone())
    });
    let Some(cwd) = cwd else { return fail("NOT_WAITING") };
    // [이 폴더 같이 쓰기] (경계 작업 10번) — 허용일 때만, 폴더를 다시 본 뒤에. 넣는 것은 허용이 훅에 닿은 뒤
    // 화면이 한다(돌려준 shared) — 닿지 않았으면(페인에서 먼저 거부 · 시한) 아무 폴더도 열리지 않는다 (교차 검토 B-2)
    let shared = match share.filter(|_| allow) {
        Some(dir) => {
            // 사람이 본 그 카드(칸 id)가 내민 폴더여야 한다 — 다른 칸의 후보 · 화면 밖에서 지어낸 폴더는 받지 않는다
            let offered = rt.approvals.lock().ok().and_then(|a| {
                let w = a.get(&session)?.iter().find(|w| id.is_some_and(|i| i != 0 && w.id == i))?;
                Some(w.pending.boundary.as_ref().is_some_and(|b| b.folders.contains(&dir)))
            });
            match offered {
                None => return fail("OTHER_TOOL"), // 그 칸이 없다 — 그사이 풀렸거나 다른 호출이 들어왔다
                Some(false) => return fail("BAD_FOLDER"),
                Some(true) => {}
            }
            match crate::cli::share_folder_ok(&dir, &repo_root(&cwd)) {
                Some(ok) => Some(ok),
                None => return fail("BAD_FOLDER"),
            }
        }
        None => None,
    };
    // 폴더 열기와 이 실행 동안 허용은 함께 싣지 않는다 — 경계 카드에는 실행 규칙이 없다
    let run_rules = run_rules.filter(|r| allow && !r.is_empty() && shared.is_none());
    let taken = match rt.approvals.lock() {
        Ok(mut a) => take_seen(&mut a, &session, id.unwrap_or(0), &seen_tool, &seen_input, run_rules.as_deref()),
        Err(_) => Err("NO_HOOK"),
    };
    let w = match taken {
        Ok(w) => w,
        Err(reason) => return fail(reason),
    };
    sync_waits(&app, &session); // 꺼낸 칸의 카드를 내린다 — 답이 닿든 말든 그 칸은 끝났다
    let (ack, acked) = channel();
    if w.tx.send(Decision { allow, run: run_rules.is_some(), ack }).is_err() {
        return fail("NOT_WAITING"); // 훅이 방금 시한으로 풀렸다
    }
    match acked.recv_timeout(APPROVAL_ACK) {
        Ok(true) => match shared {
            Some(dir) => serde_json::json!({ "ok": true, "shared": dir }),
            None => serde_json::json!({ "ok": true }),
        },
        _ => fail("NOT_WAITING"), // 훅이 끊겼다 — 페인에서 먼저 답했다
    }
}

/// 2초 스캔마다 — 멈춤 표식을 켜거나 끈다 (순수 함수). Some: 바뀌었다 → 방송.
/// 채택 세션은 훅이 없어 신호가 영영 안 오므로 보지 않는다. 기준은 신호와 busy 진입 중 늦은 쪽
fn stall_step(t: &mut Tracked, now: i64) -> Option<()> {
    let stalled = t.last_status == "busy" && !t.adopted && now - t.signal_ms.max(t.status_ms) >= STALL_MS;
    if t.stalled == stalled {
        return None;
    }
    t.stalled = stalled;
    // busy를 떠나며 접히는 것은 전이 방송이 이미 가렸다(evt_of) — 따로 알리지 않는다
    (t.last_status == "busy").then_some(())
}

// 훅 2차 소스 — 레지스트리 스캔(1차)과 같은 diff 경로로 emit_state 한 곳에 합류한다.
// 레지스트리보다 빠르게 도착하므로 waiting 알림·인박스 전달의 지연이 줄어든다.
// ── 마지막 한 줄 요약 (M35) ────────────────────────────────────────────────
// "이 페인이 마지막에 무엇을 했는가"를 한 문장으로 남긴다. 앱을 껐다 켜도 남아야 하므로
// 화면 상태가 아니라 SQLite(session.last_recap)가 원본이다.
//
// 출처를 트랜스크립트로 고른 이유: 목적에 더 맞아 보이는 두 채널이 실제로는 비어 있다.
// `eqmux report`는 모델이 부르지 않으면 안 오고(실측 0건), command 테이블은 선언만 돼 있다.
// 트랜스크립트는 Claude Code가 스스로 쓰므로 관례도 모델의 협조도 필요 없다.

/// 한 줄 요약의 표시 상한 — 페인 헤더 한 칸에 들어가야 한다. 넘으면 프런트가 말줄임한다
const RECAP_MAX: usize = 160;

/// 에이전트 턴 본문 → 한 문장. `recap:` 줄을 쓰는 세션이 있어 그것을 먼저 본다
/// (사용자 관례이지 EQMUX 계약이 아니다 — 없으면 첫 문단 첫 줄로 내려간다).
fn recap_line(text: &str) -> Option<String> {
    let pick = text
        .lines()
        .map(str::trim)
        .find(|l| {
            let low = l.to_lowercase();
            low.contains("recap:") && l.chars().count() > "recap:".len() + 4
        })
        .or_else(|| {
            // 첫 산문 줄 — 목록·인용·제목·표는 문장이 아니고, 코드 블록은 여는 줄만이 아니라
            // 안쪽 전부를 건너뛴다 (울타리 시작만 걸러내면 `cargo test` 같은 명령이 뽑힌다)
            let mut fenced = false;
            text.lines().map(str::trim).find(|l| {
                if l.starts_with("```") {
                    fenced = !fenced;
                    return false;
                }
                // 짧은데 콜론으로 끝나면 라벨이지 문장이 아니다 ("recap:", "요약:" 같은 머리줄)
                let label = l.ends_with(':') && l.chars().count() < 20;
                !fenced && !l.is_empty() && !label && !l.starts_with(['-', '*', '>', '#', '|'])
            })
        })?;
    // 앞의 장식(※ · 등)을 걷고, 헤더 한 줄에서 의미가 없는 마크다운 강조만 지운다.
    // 링크·목록 같은 구조는 건드리지 않는다 — 문장을 고쳐 쓰는 것이 아니라 표시만 다듬는다
    let cleaned = pick
        .trim_start_matches(['※', '·', '-', '*', ' '])
        .replace("**", "")
        .replace('`', "");
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        return None;
    }
    Some(match cleaned.char_indices().nth(RECAP_MAX) {
        Some((i, _)) => format!("{}…", &cleaned[..i]),
        None => cleaned.to_string(),
    })
}

/// 트랜스크립트 꼬리에서 마지막 에이전트 턴의 한 줄. 읽기는 transcript::read가 이미
/// 하는 일이다 (2MB 꼬리 창 + 깨진 줄 건너뛰기) — 두 번째 파서를 두지 않는다.
fn recap_from_transcript(path: &std::path::Path) -> Option<String> {
    // limit은 "마지막 N턴만 남김"이다 — 0을 넘기면 턴이 통째로 drain되어 요약이 영영 안 나온다
    let data = crate::transcript::read(path, usize::MAX).ok()?;
    data.turns
        .iter()
        .rev()
        .find(|t| t.role == "agent" && !t.text.trim().is_empty())
        .and_then(|t| recap_line(&t.text))
}

/// Stop 훅에서 부른다 — 턴이 끝난 그 순간이 "마지막에 한 작업"이 확정되는 자리다.
/// 실패는 조용하다: 요약이 없다고 상태 기계가 멈출 이유가 없다.
/// Codex는 Stop payload에 마지막 응답(last_assistant_message)이 실려 온다 — 트랜스크립트를 열지
/// 않고 그것을 쓴다. Claude는 payload에 그 필드가 없으므로 종전대로 트랜스크립트 꼬리에서 뽑는다.
pub fn record_recap(app: &AppHandle, session: &str, payload: &serde_json::Value) -> Option<String> {
    let from_payload = payload
        .get("last_assistant_message")
        .and_then(|v| v.as_str())
        .and_then(recap_line);
    let text = match from_payload {
        Some(t) => t,
        None => {
            // 훅이 알려준 트랜스크립트가 정본이다 — 설정 폴더(CLAUDE_CONFIG_DIR) · 폴더 이름 규칙이 어긋나도 맞는다 (훅 점검 16번)
            let given = payload
                .get("transcript_path")
                .and_then(|v| v.as_str())
                .filter(|p| !p.is_empty())
                .map(PathBuf::from);
            let rt: tauri::State<AgentRt> = app.state();
            let (cwd, uuid, codex) = {
                let map = rt.by_uuid.lock().ok()?;
                current_uuid(&map, session).and_then(|u| map.get(&u).map(|t| (t.cwd.clone(), u, is_codex(&t.cli))))
            }?;
            if codex {
                return None; // Codex의 롤아웃은 형식이 다르다 — 요약은 last_assistant_message에서만 받는다
            }
            recap_from_transcript(&given.unwrap_or_else(|| transcript_path(&cwd, &uuid)))?
        }
    };
    let (ws, _) = crate::session_origin(app, session)?;
    let store: tauri::State<crate::StoreState> = app.state();
    let _ = store.0.sender().send(crate::store::StoreMsg::Recap {
        ws: ws.clone(),
        id: session.to_string(),
        text: text.clone(),
    });
    // 화면은 재시작을 기다리지 않는다 — 지금 보고 있는 페인도 바로 바뀐다
    let _ = app.emit_to("main", 
        "session-recap",
        serde_json::json!({ "workspace": ws, "session": session, "text": text }),
    );
    Some(text)
}

/// 엔진이 알려준 세션 id 채택 — SessionStart 훅 payload의 session_id로 추적의 닻을 옮기고 agent_session
/// 매핑(FR-D-24)을 갱신한다. 추적은 통째로 옮긴다: 엔진 · 권한 모드 · 막은 도구 · 관리 기동 표식이 남아야
/// [권한 변경 재시작] · [재개]가 같은 대화를 잇는다.
/// · Codex (M37) — --session-id가 없어 스폰 때 앱이 발급한 uuid는 자리표시일 뿐이다. session_id(스레드 id)와
///   transcript_path(롤아웃)가 진짜 앵커다. 재개(`codex resume <id>`)는 같은 id로 다시 오므로 키는 그대로고 경로만 새로 받는다.
/// · Claude (훅 점검 2번) — 평소엔 payload의 id가 발급 uuid와 같아 아무것도 하지 않는다. /clear · /resume은
///   같은 프로세스에서 id를 바꾼다 — 예전엔 2초 스캔이 이것을 채택 세션으로 바꿔 기동 설정을 잃었다
fn adopt_session_id(app: &AppHandle, session: &str, payload: &serde_json::Value) {
    let Some(sid) = payload
        .get("session_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    let transcript = payload
        .get("transcript_path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let rt: tauri::State<AgentRt> = app.state();
    let mut out = None;
    if let Ok(mut map) = rt.by_uuid.lock() {
        let Some(cur) = current_uuid(&map, session) else { return };
        let source = payload.get("source").and_then(|v| v.as_str());
        if !map.get(&cur).is_some_and(|t| reanchors(t, &cur, sid, source)) {
            return;
        }
        let Some(mut t) = map.remove(&cur) else { return };
        let codex = is_codex(&t.cli);
        if codex && transcript.is_some() {
            t.transcript = transcript.clone();
        }
        t.seq = next_seq();
        let evt = evt_of(&t, sid);
        // 재개 앵커의 기록 경로 — Codex는 롤아웃 경로, Claude는 훅이 알려준 트랜스크립트(없으면 규칙으로 지은 경로)
        let log_path = if codex {
            t.transcript.clone().unwrap_or_default()
        } else {
            transcript.clone().unwrap_or_else(|| transcript_path(&t.cwd, sid).to_string_lossy().into_owned())
        };
        out = Some((t.ws.clone(), log_path, evt));
        map.insert(sid.to_string(), t);
    }
    let Some((ws, log_path, evt)) = out else { return };
    let store: tauri::State<crate::StoreState> = app.state();
    let _ = store.0.sender().send(crate::store::StoreMsg::AgentSession {
        ws,
        id: session.to_string(),
        agent_session_id: sid.to_string(),
        log_path,
        resumable: evt.resumable,
    });
    // 앵커가 바뀌었을 뿐 상태 전이가 아니다 — 피드·알림 없이 방송만 (activity와 같은 규칙)
    let _ = app.emit_to("main", "agent-state", evt);
}

/// SessionStart의 session_id로 닻을 옮길 추적인가 (순수 함수). Codex는 늘 — 발급 uuid는 자리표시다(M37).
/// Claude는 앱이 띄운 추적의 id가 바뀌었을 때만 — /clear · /resume은 같은 프로세스에서 새 id로 SessionStart를
/// 다시 낸다 (훅 점검 2번). 같은 id(기동 · 재개 · compact)는 그대로, 채택 세션은 2초 스캔이 레지스트리로 따라간다
fn reanchors(t: &Tracked, cur: &str, sid: &str, source: Option<&str>) -> bool {
    if is_codex(&t.cli) {
        return true;
    }
    // 새 id로 닻을 옮기는 것은 /clear · /resume뿐이다 (훅 점검 8번) — 같은 env를 물려받은 다른 Claude(배경 세션 ·
    // 중첩 실행)의 기동(startup)이 이 추적을 빼앗지 않게. source가 없는 옛 버전은 종전대로 본다
    if source.is_some_and(|s| !matches!(s, "clear" | "resume")) {
        return false;
    }
    cur != sid && !t.adopted && t.last_status != "dead"
}

/// 훅 한 건을 추적에 싣는다 (순수 함수) — 부연(note_hook) → 효과(apply_effect) → 전이면 근거를 찍는다.
/// Ignore인 이벤트도 생존 신호다 (A5) — 멈춤이 풀렸으면 효과가 없어도 조용히 방송한다
fn hook_step(t: &mut Tracked, event: &str, effect: &HookEffect, payload: &serde_json::Value, now: i64) -> Option<bool> {
    // 기다리는 동안 온 다른 도구 호출 — 기다리는 원문도 상태도 그대로 두고 생존 신호로만 받는다 (훅 점검 4번)
    if other_call_while_asking(t, event, payload) {
        return note_signal(t, event, now).then_some(true);
    }
    // 배경 서브에이전트 · 작업의 보고가 사용자 메시지로 들어왔다 — 사람이 친 줄이 아니라 떠 있던 창은 그대로다.
    // 턴 경계로 받으면 대기가 busy로 풀리고, 고정이 풀린 자리에서 레지스트리의 옛 waiting은 P-3에 막힌다 (훅 점검 10번)
    if event == "UserPromptSubmit" && t.last_status == "waiting" && background_report(payload) {
        return note_signal(t, event, now).then_some(true);
    }
    // 고정된 호출이 끝났는데 다른 훅이 아직 기다린다(병렬 서브에이전트의 요청) — 그 호출로 고정을 옮기고 대기를
    // 잇는다 (훅 점검 1번). 끝난 호출의 칸은 apply_hook이 이 훅 앞에서 이미 걷었다(release_approval → sync_waits)
    if t.asking && t.last_status == "waiting" && matches!(event, "PostToolUse" | "PostToolUseFailure") {
        if let Some(done) = pending_of(payload).filter(|d| t.pre_tool.as_ref().is_some_and(|p| same_call(p, d))) {
            if repin(t, &done) {
                note_signal(t, event, now);
                return Some(true);
            }
            // 남은 대기가 없다 — 고정이 풀렸다. 아래 Activity가 종전대로 busy로 되돌린다
        }
    }
    let cards = cards_of(t);
    let unstalled = note_hook(t, event, payload, now);
    let out = apply_effect(t, effect, payload, now);
    if out == Some(false) {
        t.reason = reason(event, now, None); // 상태 전이 — 이 훅이 근거다
    }
    // 같은 문구로 다른 호출이 고정됐다(병렬 요청 · Codex) — 상태는 그대로여도 카드는 바뀌었다 (훅 점검 1번)
    let recarded = cards_of(t) != cards;
    out.or((unstalled || recarded).then_some(true))
}

/// 반환: 이 세션의 훅으로 받았다. false면 같은 env를 물려받은 다른 Claude의 훅이라 버렸다 — 승인 대기 칸도 만들지 않는다
pub fn apply_hook(app: &AppHandle, session: &str, event: &str, payload: &serde_json::Value) -> bool {
    // Codex의 진짜 세션 id는 여기서 처음 알게 된다 (M37). Claude는 /clear · /resume 뒤 새 id가 여기로 온다
    // (훅 점검 2번) — 상태 반영보다 먼저 앵커를 옮긴다
    if event == "SessionStart" {
        adopt_session_id(app, session, payload);
        // 엔진 버전 하한 (§4) — 이 세션의 엔진으로 한 번 본다. 빈 cli는 Claude다
        let rt: tauri::State<AgentRt> = app.state();
        let cli = rt
            .by_uuid
            .lock()
            .ok()
            .and_then(|m| current_uuid(&m, session).and_then(|u| m.get(&u).map(|t| t.cli.clone())));
        if let Some(cli) = cli {
            check_cli_version(app, session, if is_codex(&cli) { CLI_CODEX } else { CLI_CLAUDE });
        }
    }
    // 다른 Claude의 훅 (훅 점검 8번) — 닻을 옮긴 SessionStart 뒤에 본다. 닻이 안 옮겨졌으면 그 SessionStart도 남의 것이다
    if foreign_of(app, session, event, payload) {
        return false;
    }
    // 답할 창은 없지만 사람이 알아야 하는 안내 (훅 점검 9번) — 상태는 바꾸지 않고(아래 효과는 Ignore) 알림 항목만 낸다
    if event == "Notification" {
        if let Some(kind) = notice_kind(payload) {
            notify_notice(app, session, kind, payload.get("message").and_then(|m| m.as_str()));
        }
    }
    // 턴이 끝나는 자리 — 여기서만 "마지막에 한 작업"이 확정된다 (M35).
    // 상태 반영보다 먼저 한다: effect가 Ignore여도 요약은 남아야 한다
    let recap = if event == "Stop" { record_recap(app, session, payload) } else { None };
    if event == "PostToolUse" {
        record_edit(app, session, payload); // §13-1 — 상태와 무관한 부연이라 효과 판정과 따로 간다
    }
    release_approval(app, session, event, payload); // §13-4 — 페인에서 먼저 답했으면 기다리던 훅을 놓는다
    if event == "UserPromptSubmit" {
        record_injected(app, session, payload); // B10 · B168 — 주입한 대화가 실제로 턴에 들어갔다
    }
    let effect = hook_effect(event, payload);
    let rt: tauri::State<AgentRt> = app.state();
    let mut out = None;
    if let Ok(mut map) = rt.by_uuid.lock() {
        if let Some(uuid) = current_uuid(&map, session) {
            let Some(t) = map.get_mut(&uuid) else { return true };
            if let Some(quiet) = hook_step(t, event, &effect, payload, crate::workspace::now_ms()) {
                t.seq = next_seq();
                let completed = std::mem::take(&mut t.turn_done);
                out = Some((
                    quiet,
                    AgentStateEvt { completed, ..evt_of(t, &uuid) },
                    t.stop_ms,
                ));
            }
        }
    }
    if let Some((quiet, e, stop_ms)) = out {
        if quiet {
            let _ = app.emit_to("main", "agent-state", e);
        } else {
            emit_state(app, &e);
            if e.completed {
                defer_done(app, session, stop_ms, recap); // 본문은 마지막 한 줄 요약 (M35)
            }
        }
    }
    true
}

/// 턴 완료 알림을 잠깐 미루는 시간 (훅 점검 5번) — 다른 Stop 훅이 멈춤을 막으면(block) Claude는 곧 일을 잇는다
const STOP_SETTLE: Duration = Duration::from_secs(2);

/// 미뤄 둔 턴 완료 알림을 낼 때인가 (순수 함수) — 그 Stop 뒤로 여전히 쉬고, 새 Stop이 오지 않았다.
/// 다시 일을 시작했으면 이어진 턴의 Stop이 처음 시작부터 재어 정한다(stop_hook_active)
fn done_settled(t: &Tracked, stop_ms: i64) -> bool {
    t.last_status == "idle" && t.stop_ms == stop_ms
}

/// 턴 완료 알림 — STOP_SETTLE 뒤에 여전히 쉬는 중일 때만 낸다
fn defer_done(app: &AppHandle, session: &str, stop_ms: i64, recap: Option<String>) {
    let (app, session) = (app.clone(), session.to_string());
    std::thread::spawn(move || {
        std::thread::sleep(STOP_SETTLE);
        let rt: tauri::State<AgentRt> = app.state();
        let settled = rt.by_uuid.lock().ok().is_some_and(|m| {
            current_uuid(&m, &session).and_then(|u| m.get(&u)).is_some_and(|t| done_settled(t, stop_ms))
        });
        if settled {
            notify_done(&app, &session, "turn", recap.as_deref());
        }
    });
}

/// 이 추적이 아는 세션과 다른 Claude의 훅인가 (순수 함수, 훅 점검 8번) — 같은 env(EQMUX_SESSION · 토큰)와
/// --settings를 물려받은 다른 Claude(배경 세션 · 중첩 실행)가 이 페인 이름으로 보낸 훅이다. 그 상태를 이 페인에
/// 싣지 않는다. Codex는 발급 uuid가 자리표시라 보지 않는다(M37). 서브에이전트의 훅은 본체 세션 id를 싣지만,
/// 실측 전이라 agent_id가 있으면 거르지 않는다 — 잘못 거르면 서브에이전트의 승인이 통째로 사라진다
fn foreign_hook(t: &Tracked, uuid: &str, payload: &serde_json::Value) -> bool {
    if is_codex(&t.cli) || from_subagent(payload) {
        return false;
    }
    payload
        .get("session_id")
        .and_then(|v| v.as_str())
        .is_some_and(|sid| !sid.is_empty() && sid != uuid)
}

/// 다른 Claude의 훅이면 진단에 (세션 · id마다 한 번) 남기고 true
fn foreign_of(app: &AppHandle, session: &str, event: &str, payload: &serde_json::Value) -> bool {
    let rt: tauri::State<AgentRt> = app.state();
    let foreign = rt.by_uuid.lock().ok().is_some_and(|m| {
        current_uuid(&m, session).is_some_and(|u| m.get(&u).is_some_and(|t| foreign_hook(t, &u, payload)))
    });
    if foreign {
        static SEEN: std::sync::OnceLock<Mutex<HashSet<String>>> = std::sync::OnceLock::new();
        let sid = payload.get("session_id").and_then(|v| v.as_str()).unwrap_or_default();
        if SEEN.get_or_init(Default::default).lock().is_ok_and(|mut s| s.insert(format!("{session} {sid}"))) {
            crate::diag::write(&format!("HOOK-FOREIGN {session} {event} sid={sid}"));
        }
    }
    foreign
}

/// 답할 창은 없지만 사람이 알아야 하는 Claude 안내 (순수 함수, 훅 점검 9번) — 한도가 풀린 뒤 자동으로 잇지 못한 일 ·
/// 자동 재개가 꺼진 일 · 에이전트의 입력 요청 · 로그인 정보를 저장하지 못한 일. 창을 보지 않는 사람이 놓치면 세션이
/// 말없이 서 있다. 상태는 바꾸지 않는다(notice_waits 밖 — waiting으로 올리면 B67처럼 인박스가 묶인다)
fn notice_kind(payload: &serde_json::Value) -> Option<&'static str> {
    match payload.get("notification_type").and_then(|v| v.as_str())? {
        "quota_auto_resume_stale" => Some("quota_auto_resume_stale"),
        "quota_auto_resume_disabled" => Some("quota_auto_resume_disabled"),
        "agent_needs_input" => Some("agent_needs_input"),
        "auth_storage_failure" => Some("auth_storage_failure"),
        _ => None,
    }
}

/// 안내 알림 문구 (순수 함수) — 제목은 우리 말, 본문은 Claude가 준 원문(없으면 페인을 보라는 한 줄)
fn notice_text(kind: &str, name: &str, message: Option<&str>, en: bool) -> (String, String) {
    let label = match (kind, en) {
        ("quota_auto_resume_stale", false) => "자동 재개 안 됨",
        ("quota_auto_resume_stale", true) => "Auto-resume didn't run",
        ("quota_auto_resume_disabled", false) => "자동 재개 꺼짐",
        ("quota_auto_resume_disabled", true) => "Auto-resume is off",
        ("agent_needs_input", false) => "에이전트 입력 요청",
        ("agent_needs_input", true) => "Agent needs input",
        ("auth_storage_failure", false) => "로그인 저장 실패",
        ("auth_storage_failure", true) => "Sign-in not saved",
        (_, false) => "엔진 안내",
        (_, true) => "Engine notice",
    };
    let body = message
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| if en { "Check the pane".into() } else { "페인에서 확인하세요".into() });
    (format!("{name} · {label}"), body)
}

/// 안내 알림 한 건 — 알림 센터 항목(kind notice)과, 알림을 끄지 않았으면 OS 알림. 게이트는 `세션#notice`라 승인 대기 ·
/// 완료 알림과 따로 센다
fn notify_notice(app: &AppHandle, session: &str, kind: &str, message: Option<&str>) {
    let routed = crate::setting_str(app, "notifications").as_deref() != Some("off");
    let shown = (routed && !os_quiet(app, session))
        .then(|| pass_gate(app, &format!("{session}#notice")))
        .flatten();
    let en = crate::setting_str(app, "language").as_deref() == Some("en");
    let (title, body) = notice_text(kind, &display_name(session), message, en);
    emit_item(app, session, "notice", &title, &body, shown.is_some());
    if shown.is_some() {
        show_os(app, session, &title, &body);
    }
}

/// statusLine 한 번을 추적에 싣는다 (순수 함수) — 비용(1센트 단위), 컨텍스트 %(토큰 #5),
/// 가장 찬 한도 창(F1). 실측 payload(2.1.316): `cost.total_cost_usd`, `context_window.used_percentage`
/// (첫 응답 전 null), `rate_limits.seven_day.{used_percentage, resets_at}`(구독 요금제).
/// 반환: 방송할 만큼 바뀌었다. 없는 값은 이전 값을 지우지 않는다
fn apply_usage(t: &mut Tracked, payload: &serde_json::Value) -> bool {
    let mut changed = false;
    if let Some(cost) = payload.pointer("/cost/total_cost_usd").and_then(|v| v.as_f64()) {
        if t.cost_usd.is_none_or(|prev| (cost - prev).abs() >= 0.01) {
            t.cost_usd = Some(cost);
            changed = true;
        }
    }
    let ctx = payload.pointer("/context_window/used_percentage").and_then(|v| v.as_f64()).map(|p| p.round() as i64);
    if ctx.is_some() && ctx != t.context_pct {
        t.context_pct = ctx;
        changed = true;
    }
    let limit = payload
        .get("rate_limits")
        .and_then(|r| r.as_object())
        .into_iter()
        .flatten()
        .filter_map(|(window, w)| {
            let used_pct = w.get("used_percentage")?.as_f64()?.round() as i64;
            Some(RateLimit { window: window.clone(), used_pct, resets_at: w.get("resets_at").and_then(|v| v.as_i64()) })
        })
        .max_by_key(|l| l.used_pct);
    if limit.is_some() && limit != t.rate_limit {
        t.rate_limit = limit;
        changed = true;
    }
    changed
}

/// statusLine 채널 (FR-D-19 · §10.4) — 비용·컨텍스트·한도. 상태를 바꾸지 않는 부연이라
/// activity와 같은 규칙으로 이벤트 기록 없이 방송만 한다. 바뀐 만큼만 방송해
/// 주기 호출(수 초 간격)이 방송 폭주가 되지 않게 한다.
pub fn apply_statusline(app: &AppHandle, session: &str, payload: &serde_json::Value) {
    let rt: tauri::State<AgentRt> = app.state();
    let mut evt = None;
    let mut delta = None;
    if let Ok(mut map) = rt.by_uuid.lock() {
        if let Some(uuid) = current_uuid(&map, session) {
            let Some(t) = map.get_mut(&uuid) else { return };
            let prev = t.cost_usd;
            let unstalled = note_statusline(t, crate::workspace::now_ms());
            if !apply_usage(t, payload) && !unstalled {
                return;
            }
            delta = cost_delta(prev, t.cost_usd);
            t.seq = next_seq();
            evt = Some(evt_of(t, &uuid));
        }
    }
    if let Some(e) = evt {
        let _ = app.emit_to("main", "agent-state", e);
    }
    if let Some(usd) = delta {
        record_cost(app, session, usd);
    }
}

// ── 비용 증분 → 임무 (§13-6 · 리드 결정 2026-11-02: store에 둔다) ─────────────
// 임무 파일은 에이전트도 고치는 파일이라 센트마다 쓰면 편집 충돌·mtime 경고가 난다 — 그래서 store다.

/// 기록할 증분 (순수 함수). 처음 본 값은 기준일 뿐이다 — 재개한 세션이 옛 누적을 들고 와도 두 번 세지
/// 않는다(실측: 새 프로세스의 첫 statusLine은 0이다). 줄었으면(재시작) 새 기준, 음수·0은 버린다
fn cost_delta(prev: Option<f64>, now: Option<f64>) -> Option<f64> {
    let d = now? - prev?;
    (d > 0.0).then_some(d)
}

/// 그 순간 세션이 맡은 임무 (순수 함수) — 배정돼 있고 done이 아닌 것 중 assigned_at이 가장 늦은 것.
/// 후보: (임무 id, 상태, 이 세션이 배정됐나, 이 세션의 assigned_at)
fn pick_mission<'a>(cands: impl Iterator<Item = (&'a str, &'a str, bool, Option<i64>)>) -> Option<String> {
    cands
        .filter(|(_, status, assigned, _)| *assigned && *status != "done")
        .max_by_key(|(_, _, _, at)| at.unwrap_or(i64::MIN))
        .map(|(id, ..)| id.to_string())
}

/// 임무 조회 캐시 수명 — missions::list는 임무마다 git을 한 번 돌리므로 증분마다 부르지 않는다.
/// ponytail: 배정이 바뀐 직후 최대 1분은 앞 임무에 쌓인다. 정확해야 하면 배정 이벤트로 캐시를 지운다
const MISSION_CACHE_MS: i64 = 60_000;

fn mission_of(app: &AppHandle, session: &str, ws_path: &str, now: i64) -> Option<String> {
    let rt: tauri::State<AgentRt> = app.state();
    if let Some((m, at)) = rt.mission_cache.lock().ok()?.get(session).cloned() {
        if now - at < MISSION_CACHE_MS {
            return m;
        }
    }
    let list = crate::missions::list(ws_path);
    let m = pick_mission(list.iter().map(|m| {
        (m.id.as_str(), m.status.as_str(), m.assigned.iter().any(|s| s == session), m.assigned_at.get(session).copied())
    }));
    rt.mission_cache.lock().ok()?.insert(session.to_string(), (m.clone(), now));
    m
}

fn record_cost(app: &AppHandle, session: &str, usd: f64) {
    let Some((ws, cwd)) = crate::session_origin(app, session) else { return };
    let now = crate::workspace::now_ms();
    let mission = mission_of(app, session, &cwd, now);
    let store: tauri::State<crate::StoreState> = app.state();
    store.0.cost_delta(&ws, session, mission.as_deref(), now, usd);
}

/// 임무별 비용 합계 (§13-6) — since_ms 뒤의 증분. 하루 합계는 프런트가 오늘 0시(현지)를 넘긴다.
/// mission이 null인 줄은 "임무 밖"이다
#[tauri::command]
pub fn cost_summary(app: AppHandle, workspace: String, since_ms: i64) -> Vec<crate::store::MissionCost> {
    let store: tauri::State<crate::StoreState> = app.state();
    crate::store::cost_by_mission(&store.0.root(), &workspace, since_ms)
}

/// PTY EOF → dead 전이 (FR-D-50). 세대(gen)가 다르면 이미 재기동된 세션이므로 무시한다.
pub fn on_pty_exit(app: &AppHandle, id: &str, code: Option<u32>, gen: u64) {
    let rt: tauri::State<AgentRt> = app.state();
    let mut evt = None;
    if let Ok(mut map) = rt.by_uuid.lock() {
        for (uuid, t) in map.iter_mut() {
            if t.app_session == id && t.pty_gen == gen && t.last_status != "dead" {
                t.last_status = "dead".into();
                t.status_ms = crate::workspace::now_ms();
                t.reason = reason("pty-exit", t.status_ms, code.map(|c| format!("exit {c}")));
                t.activity = None;
                t.subagents = 0;
                t.seq = next_seq();
                // 종료 후에도 마지막 비용은 남긴다 — t는 이미 dead로 접혔다
                evt = Some(AgentStateEvt { waiting_for: None, exit_code: code.map(i64::from), ..evt_of(t, uuid) });
                break;
            }
        }
    }
    if let Some(e) = evt {
        emit_state(app, &e);
    } else {
        // dead 이벤트가 안 나간 exit(일반 셸·세대 불일치 재시작) — 이 exit을 위해 남긴
        // expected_exit 표식을 여기서 소비한다. 방치하면 같은 id의 미래 에이전트가
        // 뜻하지 않게 죽었을 때 정당한 dead 알림 1건을 삼킨다.
        if let Ok(mut expected) = rt.expected_exit.lock() {
            expected.remove(id);
        }
    }
}

/// 레지스트리 watch (FR-D-11) — notify 실패 여부와 무관하게 2초 안전 재스캔을 겸한다.
pub fn start_registry_watch(app: AppHandle) {
    std::thread::spawn(move || {
        let dir = sessions_dir();
        let (tx, rx) = channel::<()>();
        let _watcher = {
            use notify::{recommended_watcher, RecursiveMode, Watcher};
            let tx = tx.clone();
            let mut w = recommended_watcher(move |_res| {
                let _ = tx.send(());
            })
            .ok();
            if let Some(watcher) = w.as_mut() {
                let _ = watcher.watch(&dir, RecursiveMode::NonRecursive);
            }
            w
        };
        loop {
            let _ = rx.recv_timeout(Duration::from_millis(2000));
            while rx.try_recv().is_ok() {} // 버스트 병합
            scan(&app);
        }
    });
}

/// pid → 페인 (A) — 잡 프로세스 목록에서 그 pid를 담은 세션과 PTY 세대를 찾는다.
/// 잡은 페인의 자식 트리 전체(pwsh → claude → …)를 담으므로 손자 프로세스도 잡힌다.
pub fn pane_for_pid(
    job_pids: &HashMap<String, (Vec<u32>, u64)>,
    pid: u32,
) -> Option<(String, u64)> {
    job_pids
        .iter()
        .find(|(_, (pids, _))| pids.contains(&pid))
        .map(|(id, (_, gen))| (id.clone(), *gen))
}

/// 레지스트리 디렉터리 → sessionId별 레코드 (§10.1). 파일은 claude 프로세스 pid마다 하나이고,
/// 프로세스가 죽어도 지워지지 않는다. `--resume`은 같은 sessionId로 새 pid 파일을 쓰므로 한
/// sessionId에 파일이 여럿 남고, read_dir 순서에 맡기면 죽은 프로세스의 낡은 레코드가 이긴다.
/// 그러면 그 레코드의 pid는 어느 잡에도 없어 채택(A)이 실패하고, mtime이 낡아 스테일 가드(P-3)가
/// 상태 갱신까지 막는다 — 재개한 에이전트가 영영 페인에 붙지 않는 자리가 여기다.
/// 가장 최근에 쓰인 파일이 살아 있는 프로세스다.
fn read_registry(entries: fs::ReadDir, cache: &mut RegistryCache) -> HashMap<String, (RegistryRecord, i64)> {
    let mut found: HashMap<String, (RegistryRecord, i64)> = HashMap::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        // 디렉터리 열거가 이미 준 메타데이터 — 파일마다 따로 stat하지 않는다 (Windows에서 공짜)
        let Ok(meta) = entry.metadata() else { continue };
        let Ok(modified) = meta.modified() else { continue };
        seen.insert(p.clone());
        let rec = match cache.get(&p) {
            Some((m, len, rec)) if *m == modified && *len == meta.len() => rec.clone(),
            _ => {
                let rec = fs::read_to_string(&p)
                    .ok()
                    .and_then(|text| serde_json::from_str::<RegistryRecord>(&text).ok());
                cache.insert(p.clone(), (modified, meta.len(), rec.clone()));
                rec
            }
        };
        let Some(rec) = rec else { continue };
        let Some(sid) = rec.session_id.clone() else { continue };
        // 파일 mtime = 이 레지스트리 상태의 신선도 (P-3) — 훅 도착 시각과 비교한다
        let mtime_ms = modified
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if found.get(&sid).is_some_and(|(_, prev)| *prev >= mtime_ms) {
            continue; // 같은 sessionId의 더 낡은 파일 — 죽은 프로세스의 것이다
        }
        found.insert(sid, (rec, mtime_ms));
    }
    cache.retain(|p, _| seen.contains(p));
    found
}

/// 채택 직전 정리 — 한 페인의 추적은 하나다 (관리 기동 agent_spawn의 retain과 같은 규칙).
/// "레지스트리에 아직 있으면 남긴다"로는 걷히지 않는다: 파일은 프로세스가 죽어도 남으므로
/// 직전 프로세스의 추적이 그대로 살아, 한 페인의 상태가 둘로 갈린다.
/// 아직 레지스트리에 안 나타난 갓 기동(starting)만 남긴다.
fn keep_on_adopt(t: &Tracked, adopting: &str) -> bool {
    t.app_session != adopting || t.last_status == "starting"
}

/// 같은 PTY(gen)에서 앱이 띄운 그 페인의 추적 (순수 함수) — 그 claude가 같은 프로세스에서 id만 바꿨으면
/// (/clear · /resume) 새 레지스트리 id로 채택될 때 이것의 기동 설정을 잇는다 (훅 점검 2번)
fn spawned_on(map: &HashMap<String, Tracked>, app_session: &str, gen: u64) -> Option<Tracked> {
    map.values()
        .filter(|t| t.app_session == app_session && t.pty_gen == gen && !t.adopted && t.last_status != "dead")
        .max_by_key(|t| t.seq)
        .cloned()
}

/// 기동 설정(엔진 · 권한 모드 · 막은 도구 · 엔진 버전)과 관리 기동 표식을 잇는다 — 잃으면 [권한 변경 재시작]이
/// 새 대화로 뜨고 [재개]가 "엔진이 바뀌었다"로 막힌다. 앱이 띄운 프로세스 그대로라 끝나면 PTY 종료가 dead로 닫는다
fn inherit_spawn(t: &mut Tracked, from: Tracked) {
    t.cli = from.cli;
    t.permission_mode = from.permission_mode;
    t.disallowed = from.disallowed;
    t.cli_version = from.cli_version;
    t.version_gap = from.version_gap;
    // 훅 감시의 기준도 잇는다 — 새 추적이 '훅이 한 번도 안 왔다'로 보이지 않게
    t.turn_seen_ms = from.turn_seen_ms;
    t.last_hook = from.last_hook;
    t.hooks_warned = from.hooks_warned;
    t.adopted = false;
}

/// 훅 감시 여유 — 턴이 시작되고 이만큼 지나도 훅이 하나도 없으면 알린다. 훅은 보통 1초 안에 온다(훅 시한 5초)
const HOOKS_SILENT_MS: i64 = 20_000;

/// 관리 기동한 Claude에서 훅이 한 번도 오지 않았다 (순수 함수, 훅 점검 6번) — 레지스트리로는 턴이 시작됐는데
/// UserPromptSubmit을 비롯한 훅이 하나도 없다. 턴 완료 알림 · 승인함 · 역할 주입 · 저장소 경계가 통째로 빠진 것이다:
/// disableAllHooks · 관리 설정의 allowManagedHooksOnly · PATH에 eqmux 없음. 기준은 기동 시각이 아니라 턴 시작이다 —
/// SessionStart가 언제 오는지는 엔진 버전 · 폴더 신뢰 창 · MCP 연결에 달렸지만, 프롬프트를 내면 훅이 늘 먼저 돈다.
/// 채택 세션(손기동)은 훅이 없는 게 정상이고, Codex는 레지스트리가 없어 턴 시작을 모른다. 세션마다 한 번
fn hooks_silent(t: &Tracked, now: i64) -> bool {
    !t.adopted
        && !t.hooks_warned
        && !is_codex(&t.cli)
        && t.last_status != "dead"
        && t.last_hook.is_none()
        && t.turn_seen_ms > 0
        && now - t.turn_seen_ms >= HOOKS_SILENT_MS
}

/// 훅이 오지 않는 세션 알림 — 알림 센터에 그 세션 이름으로 한 건. 엔진 버전 알림처럼 읽음으로 접히지 않는다
/// (notify-item kind "hooks" — AppBar itemRead)
fn warn_hooks_silent(app: &AppHandle, session: &str) {
    let en = crate::setting_str(app, "language").as_deref() == Some("en");
    let (title, body) = if en {
        (
            "Claude Code hooks are not arriving",
            "A turn started in this session, but no Claude Code hook has arrived. Turn-done notices, the approval inbox, \
             role context and the repository boundary may be off — check disableAllHooks in Claude settings, \
             allowManagedHooksOnly in managed settings, and that eqmux is on PATH.",
        )
    } else {
        (
            "Claude Code 훅이 오지 않습니다",
            "이 세션에서 턴이 시작됐는데 Claude Code 훅이 한 번도 오지 않았습니다. 턴 완료 알림 · 승인함 · 역할 주입 · \
             저장소 경계가 꺼져 있을 수 있습니다 — Claude 설정의 disableAllHooks, 관리 설정의 allowManagedHooksOnly, \
             PATH의 eqmux를 확인하세요.",
        )
    };
    emit_item(app, session, "hooks", title, body, false);
    crate::diag::write(&format!("HOOKS-SILENT {session}"));
}

/// 레지스트리 레코드 → 추적 상태 갱신 판정 — 2초 재스캔의 정본 (AppHandle 없이 도는 순수 함수).
/// 반환 true면 상태가 바뀌었다 = 방송 대상.
fn apply_registry(
    t: &mut Tracked,
    rec_status: Option<&str>,
    rec_waiting: Option<&str>,
    mtime_ms: i64,
) -> bool {
    if t.last_status == "dead" {
        return false;
    }
    // 띄운 직후(starting) — 이 프로세스가 뜨기 전에 쓰인 파일은 앞 프로세스의 것이다. 재개하면 같은 sessionId의 옛 파일
    // (죽기 전의 busy)이 새 프로세스가 제 파일을 쓰기 전까지 이긴다. 받으면 훅 감시가 2초 뒤 '훅이 오지 않습니다'를
    // 내고(그 시각을 턴 시작으로 본다), 멈춤 판정도 옛 시각에서 잰다 (훅 점검 7번). status_ms는 띄운 시각이다
    if t.last_status == "starting" && mtime_ms < t.status_ms {
        return false;
    }
    // 파일이 쓴 값의 흐름 (훅 점검 11번) — 훅보다 오래된 파일이어도 '레지스트리가 waiting을 썼다'는 사실은 남긴다.
    // status 없는 레코드(FR-D-64)는 흐름을 끊지 않는다
    let rec_was = t.rec_status.clone();
    if let Some(s) = rec_status {
        t.rec_status = Some(s.to_string());
    }
    // 스테일 가드 (P-3) — 훅이 이 파일보다 나중에 상태를 바꿨다면 재스캔이 되돌리지
    // 않는다. 방치하면 2초 주기 재스캔이 가짜 idle을 만들어 M3 인박스를 오주입한다.
    if mtime_ms <= t.hook_ms {
        return false;
    }
    // 선택 프롬프트가 떠 있는 동안은 재스캔이 상태를 만지지 않는다 (Tracked::asking).
    // 레지스트리는 이 시간을 "질의 진행 중"으로 보아 busy를 쓰므로, 그대로 받으면
    // 사람이 답하기도 전에 waiting이 2초 만에 풀려 페인이 다시 작업 중으로 보인다.
    // 다만 idle은 턴이 끝났다는 뜻이고, 그러면 프롬프트도 이미 닫혔다 — 여기서 고정을 푼다.
    // 이 출구가 없으면 답을 받은 PostToolUse 훅을 놓친 세션이 영영 waiting에 굳고,
    // 재스캔이 통째로 막혀 idle 전이가 안 나가니 인박스(M3)도 영영 배출되지 않는다.
    // 권한 승인 창은 다르다 — 레지스트리도 그동안 waiting으로 쓰고, 페인에서 답하면 busy로 바꾼다. 그때 고정을
    // 푼다: 대기 알림이 고정을 풀지 않게 된 뒤로(훅 점검 9번), 페인에서 허용한 긴 명령이 끝날 때까지 '승인 대기'로 남지 않게.
    // 다만 waiting → 다른 값으로 바뀐 그 순간만이다 (훅 점검 11번): 창이 뜬 걸 아직 쓰지 않은 파일(서브에이전트의 요청 ·
    // 창이 뜨기 전의 busy가 훅 뒤에 다시 쓰였다)이 busy라고 고정을 풀면, 사람이 답하기도 전에 카드와 대기가 사라진다
    if t.asking {
        let permission = t.pre_tool.as_ref().is_some_and(|p| p.kind == "tool");
        let release = match rec_status {
            Some("idle") => true,
            Some("waiting") | None => false,
            Some(_) => permission && rec_was.as_deref() == Some("waiting"),
        };
        if !release {
            return false;
        }
        t.asking = false;
    }
    // status 부재 시 기존 값 유지 (FR-D-64 — 훅 폴백은 다음 단계)
    let status = rec_status.map(str::to_string).unwrap_or_else(|| t.last_status.clone());
    let waiting = rec_waiting.map(registry_waiting_for);
    if status == t.last_status && waiting == t.last_waiting {
        return false;
    }
    if status == "waiting" && t.last_status != "waiting" {
        t.before_wait = Some(t.last_status.clone()); // 답 뒤에 돌아갈 자리 (훅 점검 4번)
    }
    t.last_status = status;
    t.last_waiting = waiting;
    t.status_ms = mtime_ms; // 레지스트리가 그 상태를 쓴 시각 (B19)
    t.reason = reason("registry", mtime_ms, None);
    if t.last_status == "busy" && t.turn_seen_ms == 0 {
        t.turn_seen_ms = mtime_ms; // 처음 시작된 턴 — 훅 감시의 기준 (훅 점검 6번, hooks_silent)
    }
    if t.last_status == "idle" {
        t.activity = None; // 턴 종료 부연 정리 — 훅 경로(apply_effect)와 같은 규칙
        t.subagents = 0;
    }
    true
}

/// 채택 세션이 아직 살아 있는가 (A) — 잡 프로세스 트리에 그 pid가 남아 있는지로 본다.
/// 관리 기동(!adopted)은 PTY EOF가 dead를 닫으므로 여기서 판정하지 않는다.
/// 이미 dead인 추적도 살아 있다고 답한다 — 페인이 죽어 잡이 통째로 사라진 세션을 shell로
/// 되돌리면, 종료된 에이전트가 셸로 돌아온 것처럼 보이고 그 페인에 메시지가 주입된다 (P-2).
fn adopted_alive(t: &Tracked, job_pids: &HashMap<String, (Vec<u32>, u64)>) -> bool {
    if !t.adopted || t.last_status == "dead" {
        return true;
    }
    t.pid.is_some_and(|pid| {
        job_pids
            .get(&t.app_session)
            .is_some_and(|(pids, _)| pids.contains(&pid))
    })
}

/// 레지스트리 스캔 — sessionId 일치(FR-D-12)가 1순위, 없으면 pid로 채택한다 (A)
fn scan(app: &AppHandle) {
    let rt: tauri::State<AgentRt> = app.state();
    // 페인별 자식 프로세스 목록 — 채택(A)의 근거. by_uuid 잠금 밖에서 먼저 걷는다.
    let job_pids = crate::session_job_pids(app);
    let tracked_uuids: Vec<String> = match rt.by_uuid.lock() {
        Ok(m) => m.keys().cloned().collect(),
        Err(_) => return,
    };
    if tracked_uuids.is_empty() && job_pids.is_empty() {
        return;
    }
    let entries = fs::read_dir(sessions_dir());
    // degraded 전환 (FR-D-62·63, M34) — 레지스트리 디렉터리 접근 불가면 살아 있는 세션 전부에
    // 낮은 신뢰 표시를 달고(FR-G-27), 상태는 훅 + 프로세스 생존(EOF→dead)으로만 유지한다.
    // 접근이 돌아오면 해제한다. 앱은 계속 동작한다 — 조용히 열화되지 않는다 (FR-D-65).
    let registry_ok = entries.is_ok();
    let mut flips: Vec<AgentStateEvt> = Vec::new();
    if let Ok(mut map) = rt.by_uuid.lock() {
        for uuid in &tracked_uuids {
            let Some(t) = map.get_mut(uuid) else { continue };
            if t.last_status == "dead" || t.degraded != registry_ok {
                continue; // 죽었거나 이미 원하는 값 — 전환 없음
            }
            if is_codex(&t.cli) {
                continue; // Codex는 레지스트리가 애초에 없다 (M37) — 훅만이 상태 소스이고 저하가 아니다
            }
            t.degraded = !registry_ok;
            t.seq = next_seq();
            flips.push(evt_of(t, uuid));
        }
    }
    for evt in &flips {
        // 상태 전이가 아니므로 알림 없이 방송만 — 대신 전환 자체는 피드에 기록한다 (FR-D-65)
        let _ = app.emit_to("main", "agent-state", evt.clone());
        let store: tauri::State<crate::StoreState> = app.state();
        let _ = store.0.sender().send(crate::store::StoreMsg::Event {
            ws: evt.session.split('@').nth(1).unwrap_or("default").to_string(),
            id: Some(evt.session.clone()),
            kind: "agent".into(),
            message: if evt.degraded {
                "관측 저하 — 세션 레지스트리 접근 불가 · 훅 + 프로세스 생존으로 유지 (FR-D-63)".into()
            } else {
                "관측 정상화 — 세션 레지스트리 접근 회복".into()
            },
        });
    }
    // 멈춤 판정 (A5) — 레지스트리 접근과 무관하게 훅 신호만 본다. 그래서 아래 조기 반환보다 앞이다
    let now = crate::workspace::now_ms();
    let stalls: Vec<AgentStateEvt> = match rt.by_uuid.lock() {
        Ok(mut map) => map
            .iter_mut()
            .filter_map(|(uuid, t)| {
                stall_step(t, now)?;
                t.seq = next_seq();
                Some(evt_of(t, uuid))
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    for evt in stalls {
        let _ = app.emit_to("main", "agent-state", evt); // 상태 전이가 아니라 배지 — 피드·알림 없이 방송만
    }
    // 훅 감시 (훅 점검 6번) — 관리 기동한 Claude에서 훅이 한 번도 오지 않으면 그 세션으로 한 번 알린다
    let silent: Vec<String> = match rt.by_uuid.lock() {
        Ok(mut map) => map
            .values_mut()
            .filter(|t| hooks_silent(t, now))
            .map(|t| {
                t.hooks_warned = true;
                t.app_session.clone()
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    for session in silent {
        warn_hooks_silent(app, &session);
    }
    let Ok(entries) = entries else { return };
    let found = match rt.registry_cache.lock() {
        Ok(mut cache) => read_registry(entries, &mut cache),
        Err(_) => return,
    };
    // ── 채택 (A · FR-D-12 확장) — 앱이 띄우지 않은 claude를 pid로 페인에 잇는다 ──
    //
    // 셸 우선 모델에서는 사용자가 페인 안에서 손으로 `claude`를 띄우거나 재기동하는 일이 흔하고,
    // 그때 sessionId는 앱 발급 UUID와 다르다. 이름 매칭만 하면 그 세션은 상태 소스가 통째로
    // 없어져 페인이 영영 `shell`로 남고, 그러면 대화 전달(M3)이 화면 에코 + 인박스 적재에서
    // 멈춘다 — 도착은 하는데 상대의 턴이 돌지 않는 그 증상이 정확히 이 자리에서 생긴다.
    let mut adopted: Vec<AgentStateEvt> = Vec::new();
    if !job_pids.is_empty() {
        // 원점 폴백은 잠금을 잡기 전에 스냅숏으로 뜬다 — by_uuid를 쥔 채 crate::session_origin을
        // 부르면 그 안의 find_tracked가 같은 뮤텍스를 다시 잠근다. std Mutex는 재진입이 안 되므로
        // 그 스레드는 잠금을 쥔 채 영구 정지하고, by_uuid를 만지는 모든 경로(훅·비용·dead 전이·
        // 기동/재개·스냅숏)가 함께 멎는다 (B37).
        let origins: HashMap<String, (String, String)> =
            rt.session_origin.lock().map(|m| m.clone()).unwrap_or_default();
        if let Ok(mut map) = rt.by_uuid.lock() {
            for (uuid, (rec, mtime_ms)) in found.iter() {
                if map.contains_key(uuid) {
                    continue; // 이미 추적 중 (관리 기동이거나 앞선 스캔이 채택했다)
                }
                // 사람이 쓰는 대화창만 채택한다 — 에이전트가 띄운 서브에이전트·배경 claude도
                // 페인 잡의 자식이라 pid로는 걸리지만, 그것을 채택하면 페인의 재개 앵커가
                // 배경 세션 uuid로 덮여 '대화 열람·재개'가 남의 대화로 간다 (B38).
                // kind가 없는 옛 버전 레코드는 종전대로 후보로 둔다.
                if rec.kind.as_deref().is_some_and(|k| k != "interactive") {
                    continue;
                }
                let Some(pid) = rec.pid else { continue };
                let Some((app_session, gen)) = pane_for_pid(&job_pids, pid) else {
                    continue; // 우리 페인의 자식이 아니다 — 남의 터미널에서 도는 claude
                };
                // 죽은 claude의 기록인데 그 pid를 페인 안의 다른 프로세스(node 등)가 물려받았다 —
                // 채택하면 끝난 대화가 페인에 붙는다. 기록이 지금 프로세스보다 먼저 쓰였으면 버린다
                if !record_is_current(rec.started_at, crate::job::process_start_ms(pid)) {
                    continue;
                }
                // 같은 PTY에서 앱이 띄운 claude가 id만 바꿨다(/clear · /resume) — SessionStart 훅을 놓쳤을 때의 뒷길이다
                let spawned = spawned_on(&map, &app_session, gen);
                // 같은 페인의 직전 추적은 걷어낸다 — 한 페인의 상태가 둘로 갈리지 않게
                map.retain(|_, t| keep_on_adopt(t, &app_session));
                // session_origin과 같은 우선순위(추적 맵 → 원점 → 폴백)를 잠금 재진입 없이 편다.
                let (ws, cwd) = map
                    .values()
                    .find(|t| t.app_session == app_session)
                    .map(|t| (t.ws.clone(), t.cwd.clone()))
                    .or_else(|| origins.get(&app_session).cloned())
                    .unwrap_or_else(|| {
                        (
                            app_session.split('@').nth(1).unwrap_or("default").to_string(),
                            rec.cwd.clone().unwrap_or_default(),
                        )
                    });
                let status = rec.status.clone().unwrap_or_else(|| "idle".into());
                let seq = next_seq();
                let waiting = rec.waiting_for.as_deref().map(registry_waiting_for);
                adopted.push(AgentStateEvt {
                    session: app_session.clone(),
                    agent_session: uuid.clone(),
                    status: status.clone(),
                    waiting_for: waiting.clone(),
                    activity: None,
                    subagents: 0,
                    cost_usd: None,
                    resumable: resumable(&cwd, uuid),
                    version: rec.version.clone(),
                    exit_code: None,
                    degraded: false,
                    seq,
                    // 앱이 붙기 전부터 그 상태였다 — 레코드가 쓰인 시각이 전이 시각이다 (B19)
                    since_ms: Some(*mtime_ms),
                    reason: reason("registry", *mtime_ms, Some("adopted".into())),
                    ..Default::default()
                });
                let name = app_session.split('@').next().unwrap_or(&app_session).to_string();
                let mut t = Tracked {
                    app_session,
                    ws,
                    cwd,
                    name,
                    last_status: status,
                    last_waiting: waiting,
                    reason: reason("registry", *mtime_ms, Some("adopted".into())),
                    status_ms: *mtime_ms, // 채택 시점이 아니라 그 상태가 된 시각 (B19)
                    pty_gen: gen, // 페인이 죽으면 on_pty_exit이 dead로 닫을 수 있게
                    seq,
                    adopted: true,
                    pid: Some(pid),
                    ..Default::default()
                };
                if let Some(from) = spawned {
                    inherit_spawn(&mut t, from);
                }
                map.insert(uuid.clone(), t);
            }
        }
    }
    for evt in &adopted {
        // agent_session 매핑 (FR-D-24) — 관리 기동과 같은 자리에 남긴다. 채택 세션도
        // 트랜스크립트 조회와 재개 앵커를 갖게 되어, 앱을 다시 켜도 그 대화로 돌아갈 수 있다.
        if let Some((ws, cwd)) = crate::session_origin(app, &evt.session) {
            let store: tauri::State<crate::StoreState> = app.state();
            let _ = store.0.sender().send(crate::store::StoreMsg::AgentSession {
                ws,
                id: evt.session.clone(),
                agent_session_id: evt.agent_session.clone(),
                log_path: transcript_path(&cwd, &evt.agent_session)
                    .to_string_lossy()
                    .into_owned(),
                resumable: evt.resumable,
            });
        }
        emit_state(app, evt);
    }
    // 채택 세션의 생존 확인 — claude만 죽고 셸이 남으면 PTY EOF가 없어 dead 전이도 없다.
    // 그대로 두면 마지막 idle이 굳어 셸 프롬프트에 메시지를 주입하게 된다 (P-2 위반).
    // 잡 목록을 못 걷은 스캔(잠금 실패·잡 없음)에서는 생존 판정을 하지 않는다 —
    // 근거가 없는데 전부 shell로 되돌리면 멀쩡한 세션의 상태를 날린다.
    let mut lost: Vec<AgentStateEvt> = Vec::new();
    if let (false, Ok(mut map)) = (job_pids.is_empty(), rt.by_uuid.lock()) {
        map.retain(|uuid, t| {
            let alive = adopted_alive(t, &job_pids);
            if !alive {
                lost.push(AgentStateEvt {
                    status: "shell".into(), // 페인은 살아 있다 — dead가 아니라 셸로 되돌린다
                    waiting_for: None,
                    activity: None,
                    subagents: 0,
                    degraded: false,
                    seq: next_seq(),
                    since_ms: Some(crate::workspace::now_ms()),
                    reason: reason("process-gone", crate::workspace::now_ms(), None),
                    ..evt_of(t, uuid)
                });
            }
            alive // 추적에서 뺀다 — 사용자가 다시 띄우면 그때 새 uuid로 다시 채택된다
        });
    }
    for evt in &lost {
        emit_state(app, evt);
    }
    // (방송, 상태 전이인가) — 대기 문구만 바뀐 것은 전이가 아니다: 피드 · 알림 없이 방송만 (훅 점검 2번)
    let mut updates: Vec<(AgentStateEvt, bool)> = Vec::new();
    // 레지스트리가 waiting을 벗어났다 = 페인에 떠 있던 승인 창이 모두 닫혔다 — 그 세션의 대기 칸을 놓는다 (훅 점검 1번)
    let mut answered: Vec<String> = Vec::new();
    if let Ok(mut map) = rt.by_uuid.lock() {
        for uuid in tracked_uuids {
            let Some(t) = map.get_mut(&uuid) else { continue };
            if t.last_status == "dead" {
                continue;
            }
            if let Some((rec, mtime_ms)) = found.get(&uuid) {
                let before = t.last_status.clone();
                if !apply_registry(t, rec.status.as_deref(), rec.waiting_for.as_deref(), *mtime_ms) {
                    continue;
                }
                if before == "waiting" && t.last_status != "waiting" {
                    answered.push(t.app_session.clone());
                }
                t.seq = next_seq();
                updates.push((AgentStateEvt { version: rec.version.clone(), ..evt_of(t, &uuid) }, before != t.last_status));
            }
        }
    }
    for (evt, transition) in updates {
        if transition {
            emit_state(app, &evt);
        } else {
            let _ = app.emit_to("main", "agent-state", evt);
        }
    }
    // 칸은 방송 뒤에 걷는다 — sync_waits가 더 새 순번을 받으므로 먼저 걷으면 위 방송이 프런트의 순서 가드(P-4)에
    // 버려진다. 잠금 순서(approvals → by_uuid)도 by_uuid를 놓은 여기서라야 지켜진다
    for session in answered {
        release_all_waits(app, &session);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        adopted_alive, apply_effect, apply_registry, current_uuid, hook_effect, keep_on_adopt,
        done_key, done_text, gate_step, read_registry, recap_from_transcript, recap_line, HookEffect, NotifyGate,
        Tracked, RECAP_MAX, TURN_DONE_MIN_MS,
    };
    use std::collections::HashMap;

    /// Windows 토스트 — 같은 세션은 같은 태그(알림 센터에서 앞 것을 대신한다), 다른 세션은 다른 태그.
    /// 터미널에서 온 제어 문자 · XML 특수 문자가 섞여도 만들어진다. 띄우지는 않는다
    #[cfg(windows)]
    #[test]
    fn toast_is_tagged_per_session() {
        let a = super::toast("kai@eqmux-1e3b93", "카이 · 승인 대기", "x < y && \x1b[1m'z\"\n둘째 줄").unwrap();
        let b = super::toast("kai@eqmux-1e3b93", "카이 · 완료", "끝").unwrap();
        let c = super::toast("noa@eqmux-1e3b93", "노아 · 승인 대기", "x").unwrap();
        assert_eq!(a.Tag().unwrap(), b.Tag().unwrap());
        assert_ne!(a.Tag().unwrap(), c.Tag().unwrap());
        assert!(a.Tag().unwrap().len() <= 64);
        assert_eq!((a.Group().unwrap().to_string(), c.Group().unwrap().to_string()), ("eqmux".into(), "eqmux".into()));
        let xml = a.Content().unwrap().GetXml().unwrap().to_string();
        assert!(xml.contains("카이 · 승인 대기") && xml.contains("x &lt; y &amp;&amp; [1m'z") && xml.contains("둘째 줄"), "{xml}");
    }

    /// 추적 하나 — 상태 이름만 갈아 끼운다. 나머지는 기본값(훅 없음·채택 아님)
    fn tracked(status: &str) -> Tracked {
        Tracked {
            app_session: "노엘@ws".into(),
            last_status: status.into(),
            ..Default::default()
        }
    }

    fn stop() -> HookEffect {
        hook_effect("Stop", &nil())
    }

    fn submit() -> HookEffect {
        hook_effect("UserPromptSubmit", &nil())
    }

    /// 턴 완료는 30초 경계에서 갈린다 — 짧은 턴은 신호하지 않는다
    #[test]
    fn turn_done_needs_thirty_seconds_of_work() {
        let mut t = tracked("idle");
        apply_effect(&mut t, &submit(), &nil(), 0);
        apply_effect(&mut t, &stop(), &nil(), TURN_DONE_MIN_MS - 1);
        assert!(!t.turn_done, "30초 미만은 소음이다");
        apply_effect(&mut t, &submit(), &nil(), 100_000);
        apply_effect(&mut t, &pre("Bash"), &nil(), 110_000);
        apply_effect(&mut t, &stop(), &nil(), 100_000 + TURN_DONE_MIN_MS);
        assert!(t.turn_done);
        assert!(t.busy_since.is_none(), "Stop이 턴 시작 시각을 거둔다");
    }

    /// 레지스트리가 먼저 idle로 내렸어도 Stop은 완료를 방송한다 — 같은 상태라고 삼키지 않는다
    #[test]
    fn turn_done_survives_a_registry_that_went_idle_first() {
        let mut t = tracked("busy");
        apply_effect(&mut t, &pre("Edit"), &nil(), 0); // 도구가 돌면 턴 중이다
        t.last_status = "idle".into(); // 2초 재스캔이 먼저 내린 자리
        assert_eq!(apply_effect(&mut t, &stop(), &nil(), 60_000), Some(false));
        assert!(t.turn_done);
        // 다음 Stop은 시작 시각이 없으니 그냥 조용하다
        t.turn_done = false;
        assert_eq!(apply_effect(&mut t, &stop(), &nil(), 61_000), None);
    }

    /// 완료 알림과 waiting 알림은 게이트를 따로 센다 — 완료 직후의 waiting이 합쳐져 사라지면 안 된다
    #[test]
    fn done_gate_never_swallows_a_waiting_alert() {
        let mut gates: HashMap<String, NotifyGate> = HashMap::new();
        let mut step = |key: String, now: i64| {
            let g = gates.entry(key).or_insert(NotifyGate { last_ms: 0, suppressed: 0 });
            gate_step(g, now)
        };
        assert_eq!(step(done_key("카이@ws"), 100_000), Some(0));
        assert_eq!(step("카이@ws".into(), 105_000), Some(0), "waiting은 제 게이트로 나간다");
        assert_eq!(step(done_key("카이@ws"), 110_000), None, "완료끼리는 60초 안에서 합친다");
        assert_eq!(step(done_key("카이@ws"), 170_000), Some(1));
    }

    #[test]
    fn done_text_says_done_only_for_reports() {
        assert_eq!(
            done_text("report", "카이", Some("로그인 API 완료"), 0, false),
            ("카이 · 완료".into(), "로그인 API 완료".into())
        );
        assert_eq!(done_text("report", "kai", Some("done"), 0, true).0, "kai · done");
        assert_eq!(
            done_text("turn", "카이", None, 2, false),
            ("카이 · 턴 끝남".into(), "턴이 끝났습니다 (그 사이 2건 합침)".into())
        );
        assert_eq!(done_text("turn", "kai", Some("  "), 0, true).1, "The turn has ended");
    }

    fn pre(tool: &str) -> HookEffect {
        hook_effect("PreToolUse", &serde_json::json!({ "tool_name": tool }))
    }

    fn nil() -> serde_json::Value {
        serde_json::Value::Null
    }

    // apply_effect의 반환 규약: Some(false)=상태 전이(피드·알림까지) · Some(true)=부연만
    // (방송만) · None=변화 없음(방송 안 함). 세 값이 갈리는 자리가 곧 회귀가 나던 자리다.
    const TRANSITION: Option<bool> = Some(false);
    const QUIET: Option<bool> = Some(true);
    const SILENT: Option<bool> = None;

    /// 사람이 골라야 끝나는 프롬프트는 2초 재스캔이 내려서는 안 된다 — 레지스트리는 그
    /// 시간을 "질의 진행 중"으로 보아 busy를 쓰므로, 그대로 받으면 답하기도 전에 페인이
    /// 다시 작업 중으로 보이고 대화(M3)가 busy 세션에 주입되지 않는다.
    #[test]
    fn ask_prompt_survives_a_busy_rescan() {
        let mut t = tracked("busy");
        assert_eq!(apply_effect(&mut t, &pre("AskUserQuestion"), &nil(), 1_000), TRANSITION);
        assert_eq!(t.last_status, "waiting");
        assert!(t.asking);
        // 더 신선한 레지스트리 파일이라도 busy로 되돌리지 못한다
        assert!(!apply_registry(&mut t, Some("busy"), None, 2_000));
        assert_eq!(t.last_status, "waiting");
    }

    /// 그 고정에는 출구가 있어야 한다 — 답을 받은 PostToolUse 훅을 놓치면(파이프 유실·
    /// degraded) asking이 영영 참으로 남아 재스캔이 통째로 막히고, 페인은 waiting에 굳은 채
    /// idle 전이가 안 나가 인박스(M3)도 영영 배출되지 않는다. 레지스트리의 idle = 턴 종료 =
    /// 프롬프트도 닫혔다는 뜻이므로 그때 푼다.
    #[test]
    fn ask_prompt_unsticks_when_the_registry_ends_the_turn() {
        let mut t = tracked("busy");
        apply_effect(&mut t, &pre("ExitPlanMode"), &nil(), 1_000);
        assert!(t.asking);
        assert!(apply_registry(&mut t, Some("idle"), None, 2_000));
        assert_eq!(t.last_status, "idle");
        assert!(!t.asking); // 고정 해제 — 다음 재스캔부터 정상 추종
    }

    /// P-3 — 훅이 더 나중이면 오래된 레지스트리 파일이 신선한 상태를 되돌리지 않는다.
    /// 방치하면 2초 주기 재스캔이 가짜 idle을 만들어 인박스를 오주입한다.
    #[test]
    fn a_stale_registry_file_never_overrides_a_fresher_hook() {
        let mut t = tracked("idle");
        assert_eq!(apply_effect(&mut t, &hook_effect("UserPromptSubmit", &nil()), &nil(), 1_000), TRANSITION);
        assert_eq!(t.hook_ms, 1_000);
        assert!(!apply_registry(&mut t, Some("idle"), None, 900)); // 더 오래된 파일
        assert!(!apply_registry(&mut t, Some("idle"), None, 1_000)); // 동시각도 훅이 이긴다
        assert_eq!(t.last_status, "busy");
        assert!(apply_registry(&mut t, Some("idle"), None, 1_001)); // 더 새 파일은 따른다
        assert_eq!(t.last_status, "idle");
    }

    /// 도구 실행 시작 = 승인 완료 — waiting 고착을 busy로 푼다. 이 전이는 부연이 아니라
    /// 상태 변화이므로 피드·알림 경로로 나가야 한다 (degraded 모드의 유일한 해제 경로)
    #[test]
    fn a_tool_start_unsticks_a_waiting_pane_as_a_transition() {
        let mut t = tracked("waiting");
        t.last_waiting = Some("권한 승인 대기".into());
        assert_eq!(apply_effect(&mut t, &pre("Bash"), &nil(), 500), TRANSITION);
        assert_eq!(t.last_status, "busy");
        assert_eq!(t.last_waiting, None);
        assert_eq!(t.activity.as_deref(), Some("Bash"));
        assert_eq!(t.hook_ms, 500); // 해제도 훅 소스다 — 재스캔이 되돌리지 못하게
    }

    /// 같은 도구가 다시 와도 변화가 없으면 방송하지 않는다. 부연만 바뀌는 갱신은 조용히 —
    /// 도구 호출마다 피드에 줄이 쌓이면 전이의 기록이라는 의미가 사라진다 (FR-D-17)
    #[test]
    fn activity_updates_are_quiet_and_repeats_are_silent() {
        let mut t = tracked("busy");
        assert_eq!(apply_effect(&mut t, &pre("Read"), &nil(), 100), QUIET);
        assert_eq!(apply_effect(&mut t, &pre("Read"), &nil(), 200), SILENT);
        assert_eq!(apply_effect(&mut t, &pre("Edit"), &nil(), 300), QUIET);
        assert_eq!(t.status_ms, 0); // 부연은 상태 시각을 건드리지 않는다 (B19)
    }

    /// 턴이 끝나면 도구·서브에이전트 부연도 함께 접는다 — 훅과 레지스트리 두 경로 모두
    #[test]
    fn idle_folds_activity_and_subagents_on_both_sources() {
        let mut t = tracked("busy");
        t.activity = Some("Bash".into());
        t.subagents = 2;
        apply_effect(&mut t, &hook_effect("Stop", &nil()), &nil(), 1_000);
        assert_eq!((t.activity.clone(), t.subagents), (None, 0));

        let mut t = tracked("busy");
        t.activity = Some("Bash".into());
        t.subagents = 2;
        assert!(apply_registry(&mut t, Some("idle"), None, 1_000));
        assert_eq!((t.activity, t.subagents), (None, 0));
    }

    /// SubagentStop이 Start보다 많이 와도(훅 유실·재기동) 음수로 내려가지 않는다
    #[test]
    fn subagent_count_never_goes_negative() {
        let mut t = tracked("busy");
        assert_eq!(apply_effect(&mut t, &hook_effect("SubagentStop", &nil()), &nil(), 0), SILENT);
        assert_eq!(t.subagents, 0);
        apply_effect(&mut t, &hook_effect("SubagentStart", &nil()), &nil(), 0);
        apply_effect(&mut t, &hook_effect("SubagentStop", &nil()), &nil(), 0);
        apply_effect(&mut t, &hook_effect("SubagentStop", &nil()), &nil(), 0);
        assert_eq!(t.subagents, 0);
    }

    /// Notification 훅의 message가 대기 문맥이 된다 — 같은 문맥이 다시 오면 조용히
    #[test]
    fn notification_carries_its_message_as_the_waiting_context() {
        let mut t = tracked("busy");
        let payload = serde_json::json!({ "message": "권한 승인 대기" });
        let effect = hook_effect("Notification", &payload);
        assert_eq!(apply_effect(&mut t, &effect, &payload, 1_000), TRANSITION);
        assert_eq!(t.last_waiting.as_deref(), Some("권한 승인 대기"));
        assert_eq!(apply_effect(&mut t, &effect, &payload, 2_000), SILENT);
        assert_eq!(t.status_ms, 1_000); // 변화 없는 훅은 대기 시작 시각을 갱신하지 않는다 (B19)
    }

    /// status 부재 레코드는 기존 상태를 유지한다 (FR-D-64 부분 파싱) — 지어내지 않는다
    #[test]
    fn a_record_without_a_status_keeps_the_last_one() {
        let mut t = tracked("busy");
        assert!(!apply_registry(&mut t, None, None, 1_000));
        assert_eq!(t.last_status, "busy");
        // 문맥만 바뀌어도 방송 대상이다 — 화면 배지가 그 한 줄로 갈린다
        assert!(apply_registry(&mut t, None, Some("permission prompt"), 2_000));
        assert_eq!(t.last_waiting.as_deref(), Some("권한 승인 대기"));
        assert_eq!(t.last_status, "busy");
    }

    /// 죽은 추적은 재스캔이 되살리지 않는다
    #[test]
    fn a_dead_tracking_is_left_alone_by_the_rescan() {
        let mut t = tracked("dead");
        assert!(!apply_registry(&mut t, Some("idle"), None, 9_999));
        assert_eq!(t.last_status, "dead");
    }

    /// 채택 세션(A)의 생존 — 잡에서 pid가 사라지면 페인은 살아 있으므로 shell로 되돌린다.
    /// 관리 기동은 PTY EOF가 dead를 닫으므로 여기서 판정하지 않는다.
    /// 이미 dead인 추적을 shell로 되살리면 종료된 에이전트가 셸로 돌아온 것처럼 보이고,
    /// 그 페인에 메시지가 주입된다 (P-2) — 페인이 죽어 잡이 통째로 사라진 자리가 그 경로다.
    #[test]
    fn liveness_loses_a_vanished_agent_but_never_resurrects_a_dead_one() {
        let mut jobs: HashMap<String, (Vec<u32>, u64)> = HashMap::new();
        jobs.insert("노엘@ws".into(), (vec![100, 202], 7));
        jobs.insert("카이@ws".into(), (vec![300], 1));

        let mut adopted = tracked("idle");
        adopted.adopted = true;
        adopted.pid = Some(202);
        assert!(adopted_alive(&adopted, &jobs)); // 잡 트리에 그대로 있다

        adopted.pid = Some(999); // claude만 죽고 셸이 남았다 — EOF가 없으니 dead도 없다
        assert!(!adopted_alive(&adopted, &jobs));

        adopted.last_status = "dead".into(); // 페인이 죽어 잡이 사라진 세션
        assert!(adopted_alive(&adopted, &jobs));

        let managed = tracked("idle"); // adopted=false — EOF가 닫는다
        assert!(adopted_alive(&managed, &jobs));

        let mut orphan = tracked("idle"); // 페인 자체가 잡 목록에 없다
        orphan.adopted = true;
        orphan.pid = Some(100);
        orphan.app_session = "사라진@ws".into();
        assert!(!adopted_alive(&orphan, &jobs));
    }

    /// 트랜스크립트 경로 이스케이프 (QA) — Claude Code는 ASCII 영숫자만 남기고 나머지를 '-'로.
    /// `_`·`.`·공백·한글이 든 cwd에서 resumable이 오판되던 회귀를 막는다.
    #[test]
    fn transcript_path_escapes_like_claude_code() {
        let esc = |cwd: &str| {
            super::transcript_path(cwd, "u")
                .parent()
                .unwrap()
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned()
        };
        assert_eq!(esc("C:\\Users\\USER"), "C--Users-USER");
        assert_eq!(esc("D:\\ClaudeProject.EQMent"), "D--ClaudeProject-EQMent");
        assert_eq!(esc("D:\\my_proj v2"), "D--my-proj-v2"); // 밑줄·공백도 '-'
        assert_eq!(esc("D:\\팀"), "D---"); // 한글은 ASCII 영숫자가 아니라 '-'
    }

    /// B121 — canonicalize 결과의 verbatim 접두를 떼야 Claude Code 폴더 이름과 맞는다
    #[test]
    fn strip_verbatim_matches_plain_paths() {
        use super::strip_verbatim;
        assert_eq!(strip_verbatim(r"\\?\D:\ws\EQMUX"), r"D:\ws\EQMUX");
        assert_eq!(strip_verbatim(r"\\?\UNC\srv\share\p"), r"\\srv\share\p");
        assert_eq!(strip_verbatim("/Users/me/p"), "/Users/me/p");
    }

    /// cwd 최신 트랜스크립트 추정 (셸 우선 모델) — 빈 파일·jsonl 아닌 파일은 제외, 최신 수정본
    #[test]
    fn latest_jsonl_picks_newest_nonempty() {
        let dir = std::env::temp_dir().join(format!("eqmux-lt-{}", crate::workspace::now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("old.jsonl"), "x").unwrap();
        std::fs::write(dir.join("empty.jsonl"), "").unwrap();
        std::fs::write(dir.join("note.txt"), "x").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(30)); // mtime 해상도 확보
        std::fs::write(dir.join("new.jsonl"), "y").unwrap();
        let p = super::latest_jsonl_in(&dir).unwrap();
        assert_eq!(p.file_name().unwrap(), "new.jsonl");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// pid 채택 (A) — 앱이 띄우지 않은 claude는 sessionId가 앱 발급 UUID와 다르므로
    /// 잡 프로세스 트리의 pid만이 페인을 잇는 끈이다. 여기가 비면 그 세션은 상태가 영영
    /// `shell`로 남고, 대화 전달이 화면 에코 + 인박스 적재에서 멈춘다 (답신 0건의 원인).
    #[test]
    fn pid_finds_the_owning_pane() {
        let mut jobs = std::collections::HashMap::new();
        jobs.insert("노엘@ws".to_string(), (vec![100, 101, 102], 7));
        jobs.insert("카이@ws".to_string(), (vec![200, 201], 3));
        // 손자 프로세스(pwsh → claude)도 같은 잡에 들어 있으므로 그대로 잡힌다
        assert_eq!(super::pane_for_pid(&jobs, 102), Some(("노엘@ws".into(), 7)));
        assert_eq!(super::pane_for_pid(&jobs, 200), Some(("카이@ws".into(), 3)));
        // 남의 터미널에서 도는 claude는 어느 잡에도 없다 — 채택하지 않는다
        assert_eq!(super::pane_for_pid(&jobs, 999), None);
        assert_eq!(super::pane_for_pid(&std::collections::HashMap::new(), 100), None);
    }

    /// 레지스트리 파일은 claude pid마다 하나이고 프로세스가 죽어도 남는다. `--resume`은 같은
    /// sessionId로 새 pid 파일을 쓰므로 한 sessionId에 파일이 둘 남고, read_dir 순서에 맡기면
    /// 죽은 프로세스의 낡은 레코드가 이긴다 — 그 pid는 어느 잡에도 없어 채택이 실패하고,
    /// 낡은 mtime이 스테일 가드(P-3)에 걸려 상태 갱신까지 막힌다. 최신 파일이 이겨야 한다.
    #[test]
    fn read_registry_prefers_the_live_record_over_the_dead_one() {
        let dir = std::env::temp_dir().join(format!("eqmux-reg-{}", crate::workspace::now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let rec = |pid: u32, status: &str| {
            format!(
                r#"{{"pid":{pid},"sessionId":"same-uuid","status":"{status}","kind":"interactive","cwd":"D:\\ws"}}"#
            )
        };
        std::fs::write(dir.join("1000.json"), rec(1000, "busy")).unwrap(); // 죽은 프로세스가 남긴 것
        std::fs::write(dir.join("2.json"), "not json at all").unwrap(); // 손상 파일은 건너뛴다
        std::fs::write(dir.join("note.txt"), rec(3, "idle")).unwrap(); // json이 아니다
        std::thread::sleep(std::time::Duration::from_millis(30)); // mtime 해상도 확보
        std::fs::write(dir.join("0007.json"), rec(7, "idle")).unwrap(); // --resume 후 살아 있는 쪽

        let mut cache = HashMap::new();
        let found = read_registry(std::fs::read_dir(&dir).unwrap(), &mut cache);
        assert_eq!(found.len(), 1); // 같은 sessionId는 하나로 접힌다
        let (live, _) = found.get("same-uuid").unwrap();
        assert_eq!(live.pid, Some(7)); // 파일 이름 순서("0007" < "1000")가 아니라 최신 mtime
        assert_eq!(live.status.as_deref(), Some("idle"));

        // 캐시 (A5) — 바뀐 파일만 다시 읽고, 사라진 파일은 걷힌다
        assert_eq!(cache.len(), 3, "json 파일 셋 — 손상 파일도 실패로 기억한다");
        std::thread::sleep(std::time::Duration::from_millis(30));
        std::fs::write(dir.join("0007.json"), rec(7, "busy")).unwrap();
        std::fs::remove_file(dir.join("1000.json")).unwrap();
        let found = read_registry(std::fs::read_dir(&dir).unwrap(), &mut cache);
        assert_eq!(found["same-uuid"].0.status.as_deref(), Some("busy"), "바뀐 파일은 다시 읽는다");
        assert_eq!(cache.len(), 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 한 페인의 추적은 하나다 (관리 기동 agent_spawn의 retain과 같은 규칙). 레지스트리에
    /// 남아 있는지로 거르면 직전 프로세스의 추적이 안 걷힌다 — 파일은 죽어도 남기 때문이다.
    #[test]
    fn adoption_leaves_one_tracking_per_pane() {
        let stale = tracked("idle"); // 직전 프로세스 — 레지스트리 파일이 아직 남아 있어도 걷는다
        assert!(!keep_on_adopt(&stale, "노엘@ws"));

        let starting = tracked("starting"); // 갓 기동 — 아직 레지스트리에 안 나타났다
        assert!(keep_on_adopt(&starting, "노엘@ws"));

        let other = tracked("busy"); // 남의 페인은 건드리지 않는다
        assert!(keep_on_adopt(&other, "카이@ws"));
    }

    /// 정리 전 창에서 한 페인에 추적이 둘이면, 훅·비용이 어디에 붙을지가 HashMap 순서로
    /// 갈린다 — 방송되는 agent_session이 두 uuid를 오가고 화면의 재개 앵커가 끝난 대화로
    /// 튄다 (B38). 가장 최근에 순번을 받은 것이 지금 도는 프로세스다.
    #[test]
    fn hooks_land_on_the_panes_current_tracking() {
        let mut map: HashMap<String, Tracked> = HashMap::new();
        let mut old = tracked("busy");
        old.seq = 3;
        map.insert("uuid-old".into(), old);
        let mut new = tracked("idle");
        new.seq = 9;
        map.insert("uuid-new".into(), new);
        let mut dead = tracked("dead"); // 죽은 추적은 순번이 가장 커도 고르지 않는다
        dead.seq = 99;
        map.insert("uuid-dead".into(), dead);
        let mut elsewhere = tracked("busy");
        elsewhere.app_session = "카이@ws".into();
        elsewhere.seq = 50;
        map.insert("uuid-kai".into(), elsewhere);

        assert_eq!(current_uuid(&map, "노엘@ws").as_deref(), Some("uuid-new"));
        assert_eq!(current_uuid(&map, "카이@ws").as_deref(), Some("uuid-kai"));
        assert_eq!(current_uuid(&map, "없는@ws"), None);
    }

    #[test]
    fn hook_events_map_to_states() {
        assert_eq!(super::hook_status("Stop"), Some("idle"));
        assert_eq!(super::hook_status("UserPromptSubmit"), Some("busy"));
        assert_eq!(super::hook_status("Notification"), Some("waiting"));
        assert_eq!(super::hook_status("SubagentStop"), None); // 본체는 아직 busy
        assert_eq!(super::hook_status("PreToolUse"), None);
    }

    /// 훅 2차 소스의 효과 분리 (FR-D-15·18) — 상태를 바꾸지 않는 이벤트는 부연만 채운다
    /// 한 줄 요약 추출 (M35) — 여기가 틀리면 페인 헤더에 목록 기호나 코드 울타리가 뜬다.
    /// recap: 줄은 사용자 관례라 우선하되, 없는 세션도 반드시 한 문장이 나와야 한다.
    #[test]
    fn recap_line_prefers_recap_then_falls_back_to_prose() {
        // 관례를 쓰는 세션 — 장식(※)을 걷고 그 줄을 쓴다
        let t = "작업을 마쳤다.\n\n※ recap: PRD 7절을 갱신하고 커밋 5개로 정리했습니다.\n- 다음: 리뷰";
        assert_eq!(
            recap_line(t).as_deref(),
            Some("recap: PRD 7절을 갱신하고 커밋 5개로 정리했습니다.")
        );

        // 관례가 없으면 첫 산문 줄 — 목록·인용·제목·코드 울타리는 문장이 아니다
        let t = "```\ncargo test\n```\n- 항목\n> 인용\n# 제목\n브라우저 패널에 CLI 조종을 붙였습니다.";
        assert_eq!(recap_line(t).as_deref(), Some("브라우저 패널에 CLI 조종을 붙였습니다."));

        // 길면 자른다 — 페인 헤더 한 칸에 들어가야 한다
        let long = "가".repeat(RECAP_MAX + 40);
        let cut = recap_line(&long).unwrap();
        assert_eq!(cut.chars().count(), RECAP_MAX + 1, "상한 + 말줄임 한 글자");
        assert!(cut.ends_with('…'));

        // 마크다운 강조는 헤더에서 노이즈다 — 실제 트랜스크립트에 흔하다
        assert_eq!(
            recap_line("Q30 **권장안이 제 HQ11과 반대**라 `11.1`을 먼저 맞춥니다.").as_deref(),
            Some("Q30 권장안이 제 HQ11과 반대라 11.1을 먼저 맞춥니다.")
        );

        // 건질 게 없으면 None — 빈 문장을 헤더에 올리지 않는다
        assert!(recap_line("").is_none());
        assert!(recap_line("   \n\n  ").is_none());
        assert!(recap_line("- 목록만\n* 있다\n").is_none());
        // 빈 recap: 줄은 관례로 치지 않는다 — 폴백이 받아야 한다
        assert_eq!(recap_line("recap:\n실제 문장은 여기다.").as_deref(), Some("실제 문장은 여기다."));
    }

    /// 읽기 경로 (M35) — recap_line 검사만으로는 여기가 비는 것을 못 잡는다.
    /// transcript::read의 limit은 "마지막 N턴만 남김"이라 0을 넘기면 턴이 통째로 사라졌다.
    #[test]
    fn recap_from_transcript_picks_the_last_agent_turn() {
        let dir = std::env::temp_dir().join(format!("eqmux-recapio-{}", crate::workspace::now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("u1.jsonl");
        std::fs::write(
            &path,
            concat!(
                r#"{"type":"user","message":{"role":"user","content":"고쳐줘"}}"#,
                "
",
                r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"먼저 구조를 봅니다."}]}}"#,
                "
",
                r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"브라우저 패널에 CLI 조종을 붙였습니다."}]}}"#,
                "
",
            ),
        )
        .unwrap();
        assert_eq!(
            recap_from_transcript(&path).as_deref(),
            Some("브라우저 패널에 CLI 조종을 붙였습니다."),
            "마지막 에이전트 턴에서 한 문장이 나와야 한다"
        );
        assert!(recap_from_transcript(&dir.join("없다.jsonl")).is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// B67 — 쉬는 Claude의 유휴 안내는 상태를 바꾸지 않는다. 권한 프롬프트만 waiting
    #[test]
    fn idle_notice_does_not_become_waiting() {
        let idle = serde_json::json!({ "notification_type": "idle_prompt", "message": "Claude is waiting for your input" });
        assert!(matches!(hook_effect("Notification", &idle), HookEffect::Ignore));
        let old_idle = serde_json::json!({ "message": "Claude is waiting for your input" }); // notification_type 이전 버전
        assert!(matches!(hook_effect("Notification", &old_idle), HookEffect::Ignore));

        let perm = serde_json::json!({ "notification_type": "permission_prompt", "message": "Claude needs your permission to use Bash" });
        let effect = hook_effect("Notification", &perm);
        assert!(matches!(effect, HookEffect::Status("waiting")));
        let mut t = tracked("idle");
        assert_eq!(apply_effect(&mut t, &effect, &perm, 1_000), TRANSITION);
        assert_eq!(t.last_waiting.as_deref(), Some(super::WAIT_PERMISSION)); // 원문 영어가 배지에 섞이지 않는다 (U29)
    }

    /// 훅 점검 5번 — 사람이 답해야 풀리는 알림만 대기로 올린다. 완료 · 인증 · 한도 · 플러그인 안내와 모르는 새 종류는
    /// 상태를 바꾸지 않는다 — waiting으로 올리면 B67처럼 인박스가 '답한 뒤 전달'에 묶인다
    #[test]
    fn only_prompt_notifications_become_waiting() {
        let n = |kind: &str| serde_json::json!({ "notification_type": kind, "message": "x" });
        for kind in ["permission_prompt", "elicitation_dialog", "elicitation_url_dialog"] {
            assert!(matches!(hook_effect("Notification", &n(kind)), HookEffect::Status("waiting")), "{kind}");
        }
        for kind in [
            "idle_prompt", "auth_success", "auth_storage_failure", "elicitation_complete", "elicitation_response",
            "agent_needs_input", "agent_completed", "quota_auto_resume_fired", "quota_auto_resume_stale",
            "quota_auto_resume_disabled", "plugin_notification", "something_new",
        ] {
            assert!(matches!(hook_effect("Notification", &n(kind)), HookEffect::Ignore), "{kind}");
        }
        // notification_type이 없는 옛 버전은 문구로 — 유휴 안내만 거른다
        let old = serde_json::json!({ "message": "Claude needs your permission to use Bash" });
        assert!(matches!(hook_effect("Notification", &old), HookEffect::Status("waiting")));
    }

    /// 훅 점검 3번 — 실패한 도구는 PostToolUseFailure로, API 오류로 끝난 턴은 StopFailure로 끝난다(Stop · PostToolUse는
    /// 오지 않는다). 끝은 끝이다: 승인 대기를 풀고 턴을 쉬는 상태로 내린다. 끝나지 못한 턴은 완료 알림을 내지 않는다
    #[test]
    fn failed_tools_and_failed_turns_still_end() {
        assert!(matches!(hook_effect("PostToolUseFailure", &nil()), HookEffect::Activity(None)));
        assert!(matches!(hook_effect("SessionEnd", &nil()), HookEffect::Ignore), "세션 끝은 상태를 바꾸지 않는다 — 종료면 dead가 온다");
        let mut t = tracked("idle");
        apply_effect(&mut t, &submit(), &nil(), 0);
        let ended = hook_effect("StopFailure", &nil());
        assert_eq!(apply_effect(&mut t, &ended, &nil(), 60_000), TRANSITION);
        assert_eq!((t.last_status.as_str(), t.turn_done, t.busy_since), ("idle", false, None));
        assert_eq!(apply_effect(&mut t, &ended, &nil(), 61_000), SILENT);
        // 페인에서 허용한 도구가 실패해도 승인 대기가 풀린다 — 예전엔 다음 도구가 시작될 때까지 '권한 승인 대기'였다
        let mut t = tracked("busy");
        let bash = serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "make" } });
        super::hook_step(&mut t, "PermissionRequest", &hook_effect("PermissionRequest", &bash), &bash, 1_000);
        assert_eq!(t.last_status, "waiting");
        super::hook_step(&mut t, "PostToolUseFailure", &hook_effect("PostToolUseFailure", &bash), &bash, 2_000);
        assert_eq!((t.last_status.as_str(), t.asking, t.pre_tool.is_none()), ("busy", false, true));
        // 세션 끝(/clear)은 떠 있던 프롬프트를 닫는다
        super::hook_step(&mut t, "PreToolUse", &pre("AskUserQuestion"), &serde_json::json!({ "tool_name": "AskUserQuestion" }), 3_000);
        assert!(t.asking);
        super::hook_step(&mut t, "SessionEnd", &hook_effect("SessionEnd", &nil()), &nil(), 4_000);
        assert!(!t.asking && t.pre_tool.is_none());
    }

    /// 훅 점검 3번 — Esc로 멈춘 턴은 Stop이 없다(레지스트리만 idle을 알린다). 다음 짧은 턴이 앞 턴의 시작 시각부터
    /// 재어져 가짜 '턴 완료'가 나지 않는다. 턴 중에 끼어든 입력은 앞 시각을 잇는다
    #[test]
    fn a_short_turn_after_esc_is_not_done() {
        let mut t = tracked("idle");
        apply_effect(&mut t, &submit(), &nil(), 0);
        assert!(apply_registry(&mut t, Some("idle"), None, 40_000));
        apply_effect(&mut t, &submit(), &nil(), 50_000);
        apply_effect(&mut t, &stop(), &nil(), 55_000);
        assert!(!t.turn_done, "5초짜리 턴이다");
        apply_effect(&mut t, &submit(), &nil(), 100_000);
        apply_effect(&mut t, &submit(), &nil(), 120_000);
        apply_effect(&mut t, &stop(), &nil(), 131_000);
        assert!(t.turn_done, "끼어든 입력이 턴을 새로 세지 않는다");
    }

    /// 훅 점검 10번 — 턴이 끝난 뒤에도 도는 배경 서브에이전트의 도구는 턴 시작으로 세지 않는다
    #[test]
    fn subagent_tools_do_not_start_a_turn() {
        let mut t = tracked("idle");
        let sub = serde_json::json!({ "tool_name": "Bash", "agent_id": "a1" });
        apply_effect(&mut t, &hook_effect("PreToolUse", &sub), &sub, 1_000);
        assert_eq!(t.busy_since, None);
        let main = serde_json::json!({ "tool_name": "Bash" });
        apply_effect(&mut t, &hook_effect("PreToolUse", &main), &main, 2_000);
        assert_eq!(t.busy_since, Some(2_000));
    }

    /// 훅 점검 9번 — 대기 알림은 턴 경계가 아니다. 질문 · 계획 대기의 고정을 풀면 레지스트리의 busy가 '응답 대기'를 덮는다.
    /// 권한 승인 창은 레지스트리도 waiting으로 쓰다가 페인에서 답하면 busy로 바꾼다 — 그때 푼다
    #[test]
    fn a_waiting_notice_keeps_the_prompt_pinned() {
        let notice = serde_json::json!({ "notification_type": "elicitation_dialog", "message": "Claude needs your input" });
        let mut t = tracked("busy");
        apply_effect(&mut t, &pre("AskUserQuestion"), &nil(), 1_000);
        apply_effect(&mut t, &hook_effect("Notification", &notice), &notice, 2_000);
        assert!(t.asking);
        assert!(!apply_registry(&mut t, Some("busy"), None, 3_000));
        assert_eq!(t.last_status, "waiting");
        // 권한 승인 — 알림(약 6초 뒤)이 와도 고정은 그대로고, 레지스트리의 busy(페인에서 허용)가 푼다
        let bash = serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "npm test" } });
        let perm = serde_json::json!({ "notification_type": "permission_prompt", "message": "Claude needs your permission to use Bash" });
        let mut t = tracked("busy");
        super::hook_step(&mut t, "PermissionRequest", &hook_effect("PermissionRequest", &bash), &bash, 1_000);
        super::hook_step(&mut t, "Notification", &hook_effect("Notification", &perm), &perm, 7_000);
        assert!(t.asking);
        assert!(!apply_registry(&mut t, Some("waiting"), Some("permission prompt"), 7_500));
        assert!(apply_registry(&mut t, Some("busy"), None, 9_000));
        assert_eq!((t.last_status.as_str(), t.asking), ("busy", false));
    }

    /// 훅 점검 11번 — 권한 고정은 레지스트리가 waiting을 썼다가 바꾼 그 순간에만 풀린다. 창을 아직 쓰지 않은 파일
    /// (서브에이전트의 요청 · 창이 뜨기 전의 busy가 다시 쓰였다)의 busy는 고정을 풀지 않는다. 훅보다 오래된 waiting도
    /// 흐름에는 남는다
    #[test]
    fn a_permission_pin_waits_for_the_registry_waiting_edge() {
        let bash = serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "npm test" }, "agent_id": "s1" });
        let mut t = tracked("busy");
        apply_registry(&mut t, Some("busy"), None, 500);
        super::hook_step(&mut t, "PermissionRequest", &hook_effect("PermissionRequest", &bash), &bash, 1_000);
        assert!(!apply_registry(&mut t, Some("busy"), None, 3_000), "창을 쓰지 않은 파일의 busy");
        assert_eq!((t.last_status.as_str(), t.asking), ("waiting", true));
        // 훅보다 먼저 쓰인 waiting(P-3로 상태에는 안 쓰인다)도 흐름에는 남아, 다음 busy가 고정을 푼다
        let mut u = tracked("busy");
        super::hook_step(&mut u, "PermissionRequest", &hook_effect("PermissionRequest", &bash), &bash, 1_000);
        assert!(!apply_registry(&mut u, Some("waiting"), None, 900));
        assert!(apply_registry(&mut u, Some("busy"), None, 4_000));
        assert_eq!((u.last_status.as_str(), u.asking), ("busy", false));
        // status 없는 레코드는 흐름을 끊지 않는다
        let mut v = tracked("busy");
        super::hook_step(&mut v, "PermissionRequest", &hook_effect("PermissionRequest", &bash), &bash, 1_000);
        apply_registry(&mut v, Some("waiting"), None, 2_000);
        apply_registry(&mut v, None, None, 2_500);
        assert!(apply_registry(&mut v, Some("busy"), None, 3_000));
    }

    /// 훅 점검 4번 — A의 권한 요청 뒤 병렬 서브에이전트 B의 도구 훅이 와도 카드는 A를 보이고 waiting도 그대로다.
    /// A가 끝나야(같은 호출의 PostToolUse) 풀린다
    #[test]
    fn the_approval_card_keeps_the_asked_call() {
        let call = |cmd: &str, agent: &str| serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": cmd }, "agent_id": agent });
        let step = |t: &mut Tracked, event: &str, p: &serde_json::Value, now: i64| super::hook_step(t, event, &hook_effect(event, p), p, now);
        let (a, b) = (call("rm -rf dist", "s1"), call("npm test", "s2"));
        let mut t = tracked("busy");
        step(&mut t, "PreToolUse", &a, 1);
        step(&mut t, "PermissionRequest", &a, 2);
        for event in ["PreToolUse", "PostToolUse", "PostToolUseFailure"] {
            step(&mut t, event, &b, 3);
            assert_eq!(t.last_status, "waiting", "{event}");
            assert_eq!(super::evt_of(&t, "u").pending_tool.map(|p| p.input).as_deref(), Some("rm -rf dist"), "{event}");
        }
        // 같은 에이전트의 다른 호출도 Claude에서는 남의 것이다 — 거부 뒤 넘어갔으면 레지스트리가 푼다
        step(&mut t, "PreToolUse", &call("ls", "s1"), 4);
        assert_eq!(t.last_status, "waiting");
        assert_eq!(step(&mut t, "PostToolUse", &a, 5), TRANSITION);
        assert_eq!((t.last_status.as_str(), t.asking, t.pre_tool.is_none()), ("busy", false, true));
        // 레지스트리가 없는 Codex는 종전대로 같은 에이전트의 다음 도구를 답이 끝난 신호로 받는다
        let shell = |cmd: &str| serde_json::json!({ "tool_name": "shell", "tool_input": { "command": cmd } });
        let mut c = Tracked { cli: "codex".into(), ..tracked("busy") };
        step(&mut c, "PermissionRequest", &shell("git push"), 1);
        step(&mut c, "PreToolUse", &shell("git status"), 2);
        assert_eq!(c.last_status, "busy");
    }

    /// 훅 점검 4번 — 승인 대기는 에이전트마다 한 칸이고, [허용]은 사람이 본 원문과 같은 칸에만 간다.
    /// 이름만 같은 다른 명령의 끝은 남의 대기를 놓지 않는다
    #[test]
    fn approvals_match_the_seen_call() {
        use super::{put_approval, released_by, take_seen, ApprovalWait, Decision, PendingTool};
        let wait = |agent: &str, cmd: &str, id: u64| {
            let (tx, rx) = std::sync::mpsc::channel::<Decision>();
            let pending = PendingTool { tool: "Bash".into(), input: cmd.into(), kind: "tool", agent: agent.into(), id, ..Default::default() };
            (ApprovalWait { pending, id, tx }, rx)
        };
        let s = "노엘@ws";
        let mut a = HashMap::new();
        let (w1, rx1) = wait("", "rm -rf dist", 1);
        let (w2, _rx2) = wait("s2", "npm publish", 2);
        put_approval(&mut a, s, w1);
        put_approval(&mut a, s, w2);
        assert_eq!(a[s].len(), 2, "다른 에이전트의 요청은 서로를 밀어내지 않는다");
        // 카드에서 본 원문이 다르면 거절하고 대기는 그대로 둔다
        assert_eq!(take_seen(&mut a, s, 0, "Bash", "npm test", None).err(), Some("OTHER_TOOL"));
        assert_eq!(take_seen(&mut a, "없는@ws", 0, "Bash", "rm -rf dist", None).err(), Some("NO_HOOK"));
        // 카드의 칸 번호(id)가 있으면 그 칸이어야 한다 — 원문이 같아도 남의 칸(2번)에 1번 카드의 답이 가지 않는다
        assert_eq!(take_seen(&mut a, s, 2, "Bash", "rm -rf dist", None).err(), Some("OTHER_TOOL"));
        assert_eq!(a[s].len(), 2);
        // 같은 이름 · 다른 원문의 끝은 놓지 않는다. 입력을 못 읽은 끝도. 같은 호출의 끝은 놓는다
        let post = |cmd: &str, agent: &str| serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": cmd }, "agent_id": agent });
        assert!(released_by(&mut a, s, "PostToolUse", &post("ls", "")).is_empty());
        assert!(released_by(&mut a, s, "PostToolUse", &nil()).is_empty());
        assert_eq!(released_by(&mut a, s, "PostToolUseFailure", &post("npm publish", "s2")).len(), 1);
        // 본 원문과 같은 칸에만 답이 간다
        let w = take_seen(&mut a, s, 1, "Bash", "rm -rf dist", None).unwrap();
        let (ack, acked) = std::sync::mpsc::channel();
        w.tx.send(Decision { allow: true, run: false, ack }).unwrap();
        let d = rx1.try_recv().unwrap();
        assert!(d.allow);
        d.ack.send(true).unwrap();
        assert_eq!(acked.try_recv(), Ok(true), "훅이 받았다고 돌려준다");
        assert!(a.is_empty(), "빈 세션 칸은 지운다");
        // 같은 에이전트의 새 요청은 앞 대기를 대신하고(그 훅은 결정 없이 풀린다), 서브에이전트가 끝나면 그 칸만 놓는다
        let (w3, rx3) = wait("s3", "a", 3);
        let (w4, _rx4) = wait("s3", "b", 4);
        let (w5, _rx5) = wait("", "c", 5);
        put_approval(&mut a, s, w3);
        put_approval(&mut a, s, w4);
        put_approval(&mut a, s, w5);
        assert!(rx3.recv().is_err(), "밀려난 대기의 끝은 버려졌다");
        assert_eq!(released_by(&mut a, s, "SubagentStop", &serde_json::json!({ "agent_id": "s3" })).len(), 1);
        assert_eq!(released_by(&mut a, s, "Stop", &nil()).len(), 1);
        assert!(a.is_empty());
    }

    /// 구현 요청 B 6번 (사용자 결정 2026-12-24 "이 실행 동안만") — 권한 요청의 제안에서 고른 규칙만 칸에 싣고, [이 실행
    /// 동안 허용]은 카드에 보인 규칙이 칸의 것과 같을 때만 받는다. 결정 JSON에는 행선지 session으로만 실린다
    #[test]
    fn run_allow_carries_only_the_seen_session_rules() {
        use super::{approval_output, pending_of, put_approval, run_rules_of, take_seen, ApprovalWait, Decision};
        // 2.1.355 실측 제안 — `npm test`를 물을 때 접두 규칙 하나가 localSettings 행선지로 온다
        let ask = |cmd: &str, rule: &str| {
            serde_json::json!({
                "tool_name": "Bash",
                "tool_input": { "command": cmd },
                "permission_suggestions": [
                    { "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": rule }], "behavior": "allow", "destination": "localSettings" },
                    { "type": "setMode", "mode": "acceptEdits", "destination": "session" }
                ]
            })
        };
        let req = ask("npm test", "npm test *");
        let p = pending_of(&req).unwrap();
        let rules = run_rules_of(&req, &p);
        assert_eq!(rules.iter().map(crate::launch::RunRule::label).collect::<Vec<_>>(), vec!["Bash(npm test *)"]);
        // 실행기 규칙 · 원문이 400자에서 잘린 호출에는 싣지 않는다
        let py = ask("python3 -c \"print(1)\"", "python3 -c \"print(1)\"");
        assert!(run_rules_of(&py, &pending_of(&py).unwrap()).is_empty());
        let long = ask(&format!("npm test {}", "x".repeat(super::PENDING_INPUT_MAX)), "npm test *");
        assert!(run_rules_of(&long, &pending_of(&long).unwrap()).is_empty(), "사람이 다 보지 못한 호출");
        // 카드는 규칙 글을 싣는다 — 없으면 키도 없다
        let card = super::PendingTool { id: 1, run_rules: vec!["Bash(npm test *)".into()], ..p.clone() };
        assert_eq!(serde_json::to_value(&card).unwrap()["runRules"], serde_json::json!(["Bash(npm test *)"]));
        assert!(serde_json::to_value(super::PendingTool { id: 1, ..p.clone() }).unwrap().get("runRules").is_none());
        // 본 규칙과 다르면 칸을 꺼내지 않는다 — 규칙 없는 칸에 규칙을 보내도 마찬가지
        let s = "노엘@ws";
        let mut a = HashMap::new();
        let (tx, rx) = std::sync::mpsc::channel::<Decision>();
        put_approval(&mut a, s, ApprovalWait { pending: card.clone(), id: 1, tx });
        let wide = vec!["Bash(npm *)".to_string()];
        assert_eq!(take_seen(&mut a, s, 1, "Bash", "npm test", Some(&wide)).err(), Some("OTHER_TOOL"));
        assert_eq!(a[s].len(), 1, "맞지 않는 답에 칸은 그대로");
        let seen = vec!["Bash(npm test *)".to_string()];
        let w = take_seen(&mut a, s, 1, "Bash", "npm test", Some(&seen)).unwrap();
        let (ack, _acked) = std::sync::mpsc::channel();
        w.tx.send(Decision { allow: true, run: true, ack }).unwrap();
        assert!(rx.try_recv().unwrap().run);
        let (tx2, _rx2) = std::sync::mpsc::channel::<Decision>();
        put_approval(&mut a, s, ApprovalWait { pending: super::PendingTool { id: 2, ..p.clone() }, id: 2, tx: tx2 });
        assert_eq!(take_seen(&mut a, s, 2, "Bash", "npm test", Some(&seen)).err(), Some("OTHER_TOOL"));
        // 결정 JSON — 허용에만, 행선지 session으로 싣는다. 규칙이 없거나 거부면 종전 그대로
        let out = approval_output(true, crate::launch::run_updates(&rules));
        assert_eq!(
            out["hookSpecificOutput"]["decision"],
            serde_json::json!({ "behavior": "allow", "updatedPermissions": [
                { "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "npm test *" }], "behavior": "allow", "destination": "session" }
            ] })
        );
        assert_eq!(approval_output(true, Vec::new())["hookSpecificOutput"]["decision"], serde_json::json!({ "behavior": "allow" }));
        let deny = approval_output(false, crate::launch::run_updates(&rules));
        assert_eq!(deny["hookSpecificOutput"]["decision"]["behavior"], "deny");
        assert!(deny["hookSpecificOutput"]["decision"].get("updatedPermissions").is_none());
    }

    /// 훅 점검 2번 — /clear · /resume은 같은 프로세스에서 세션 id를 바꾼다. 앱이 띄운 추적은 SessionStart에서 새 id로
    /// 닻을 옮긴다. 훅을 놓쳐 2초 스캔이 채택해도 같은 PTY의 관리 추적에서 기동 설정을 잇는다
    #[test]
    fn a_cleared_session_keeps_its_spawn_settings() {
        use super::{inherit_spawn, reanchors, spawned_on};
        let mut spawned = tracked("idle");
        (spawned.permission_mode, spawned.disallowed, spawned.cli, spawned.pty_gen, spawned.seq) =
            ("acceptEdits".into(), vec!["WebFetch".into()], "claude".into(), 7, 3);
        assert!(reanchors(&spawned, "uuid-a", "uuid-b", Some("clear")), "id가 바뀌었다");
        assert!(reanchors(&spawned, "uuid-a", "uuid-b", Some("resume")));
        assert!(reanchors(&spawned, "uuid-a", "uuid-b", None), "source 없는 옛 버전");
        assert!(!reanchors(&spawned, "uuid-a", "uuid-a", Some("clear")), "기동 · 재개 · compact는 같은 id다");
        assert!(!reanchors(&spawned, "uuid-a", "uuid-b", Some("startup")), "남의 기동(배경 세션 · 중첩 실행)은 닻을 빼앗지 못한다 (훅 점검 8번)");
        assert!(!reanchors(&Tracked { adopted: true, ..spawned.clone() }, "uuid-a", "uuid-b", Some("clear")), "채택 세션은 스캔이 따라간다");
        assert!(reanchors(&Tracked { cli: "codex".into(), ..tracked("starting") }, "x", "x", Some("startup")), "Codex는 늘 진짜 id를 받는다");
        let mut map = HashMap::new();
        map.insert("uuid-a".to_string(), spawned);
        assert!(spawned_on(&map, "노엘@ws", 8).is_none(), "다른 PTY(다시 띄운 페인)는 잇지 않는다");
        assert!(spawned_on(&map, "카이@ws", 7).is_none());
        map.get_mut("uuid-a").unwrap().last_hook = Some(("Stop".into(), 9));
        map.get_mut("uuid-a").unwrap().turn_seen_ms = 1;
        let mut adopted = Tracked { adopted: true, pid: Some(42), ..tracked("idle") };
        inherit_spawn(&mut adopted, spawned_on(&map, "노엘@ws", 7).unwrap());
        assert_eq!(
            (adopted.permission_mode.as_str(), adopted.disallowed.clone(), adopted.cli.as_str(), adopted.adopted, adopted.pid),
            ("acceptEdits", vec!["WebFetch".to_string()], "claude", false, Some(42))
        );
        assert!(!super::hooks_silent(&adopted, 1_000_000), "이어받은 추적은 '훅이 한 번도 안 왔다'로 보이지 않는다");
    }

    /// 훅 점검 6번 — 관리 기동한 Claude에서 레지스트리로 턴이 시작되고 20초가 지나도 훅이 하나도 없으면 한 번 알린다.
    /// 쉬기만 하는 동안(기동 · 폴더 신뢰 창 — SessionStart가 늦을 수 있다)과, 훅이 하나라도 왔거나 채택 · Codex ·
    /// 끝난 세션은 알리지 않는다
    #[test]
    fn silent_hooks_are_flagged_once() {
        use super::{apply_registry, hooks_silent, HOOKS_SILENT_MS};
        let mut t = tracked("idle");
        assert!(!hooks_silent(&t, 10 * HOOKS_SILENT_MS), "턴이 없으면 얼마가 지나도 알리지 않는다");
        assert!(apply_registry(&mut t, Some("busy"), None, 1_000));
        assert_eq!(t.turn_seen_ms, 1_000);
        assert!(!hooks_silent(&t, 1_000 + HOOKS_SILENT_MS - 1));
        assert!(hooks_silent(&t, 1_000 + HOOKS_SILENT_MS));
        // 짧은 턴이 끝나고 다음 턴이 와도 기준은 처음 턴이다
        assert!(apply_registry(&mut t, Some("idle"), None, 3_000));
        assert!(apply_registry(&mut t, Some("busy"), None, 5_000));
        assert_eq!(t.turn_seen_ms, 1_000);
        assert!(hooks_silent(&t, 1_000 + HOOKS_SILENT_MS));
        for other in [
            Tracked { last_hook: Some(("SessionStart".into(), 2_000)), ..t.clone() },
            Tracked { last_status: "dead".into(), ..t.clone() },
            Tracked { adopted: true, ..t.clone() },
            Tracked { cli: "codex".into(), ..t.clone() },
            Tracked { turn_seen_ms: 0, ..t.clone() },
        ] {
            assert!(!hooks_silent(&other, 10 * HOOKS_SILENT_MS));
        }
        t.hooks_warned = true;
        assert!(!hooks_silent(&t, 10 * HOOKS_SILENT_MS), "세션마다 한 번");
    }

    #[test]
    fn hook_effects_fill_activity_and_subagents() {
        let pre = serde_json::json!({ "tool_name": "Bash" });
        assert!(matches!(
            super::hook_effect("PreToolUse", &pre),
            HookEffect::Activity(Some(ref t)) if t == "Bash"
        ));
        assert!(matches!(
            super::hook_effect("PostToolUse", &serde_json::Value::Null),
            HookEffect::Activity(None)
        ));
        assert!(matches!(
            super::hook_effect("SubagentStart", &serde_json::Value::Null),
            HookEffect::SubagentDelta(1)
        ));
        assert!(matches!(
            super::hook_effect("SubagentStop", &serde_json::Value::Null),
            HookEffect::SubagentDelta(-1)
        ));
        assert!(matches!(
            super::hook_effect("Stop", &serde_json::Value::Null),
            HookEffect::Status("idle")
        ));
        assert!(matches!(
            super::hook_effect("PreCompact", &serde_json::Value::Null),
            HookEffect::Ignore
        ));
    }

    /// 사람이 골라야 끝나는 도구는 부연이 아니라 상태다 — 여기가 Activity로 새면 선택
    /// 프롬프트가 떠 있는 내내 페인이 "작업 중"으로 보이고, 대화도 인박스에서 멈춘다
    #[test]
    fn ask_tools_become_waiting_not_activity() {
        let ask = serde_json::json!({ "tool_name": "AskUserQuestion" });
        assert!(matches!(
            super::hook_effect("PreToolUse", &ask),
            HookEffect::Ask(r) if r.contains("질문")
        ));
        let plan = serde_json::json!({ "tool_name": "ExitPlanMode" });
        assert!(matches!(
            super::hook_effect("PreToolUse", &plan),
            HookEffect::Ask(r) if r.contains("계획")
        ));
        // 나머지 도구는 그대로 부연 — 상태를 건드리지 않는다
        assert!(matches!(
            super::hook_effect("PreToolUse", &serde_json::json!({ "tool_name": "Read" })),
            HookEffect::Activity(Some(ref t)) if t == "Read"
        ));
        assert_eq!(super::ask_waiting_for("Bash"), None);
    }

    /// 레지스트리 영문 문맥은 우리 어휘로 옮기고, 모르는 값은 그대로 둔다 (B16).
    /// 알림 제목은 무엇을 기다리는지에 따라 갈린다 (B17).
    #[test]
    fn registry_context_is_translated_and_titles_split() {
        assert_eq!(super::registry_waiting_for("permission prompt"), "권한 승인 대기");
        assert_eq!(super::registry_waiting_for("input needed"), "입력 필요 — 이 페인에서 답해야 진행됩니다");
        // 모르는 값은 원문 유지 (FR-D-64) — 조용히 지어내지 않는다
        assert_eq!(super::registry_waiting_for("brand new state"), "brand new state");

        assert_eq!(super::waiting_title(Some(super::WAIT_QUESTION), false), "질문 대기");
        assert_eq!(super::waiting_title(Some(super::WAIT_PLAN), false), "계획 승인 대기");
        assert_eq!(super::waiting_title(Some("권한 승인 대기"), false), "승인 대기");
        assert_eq!(super::waiting_title(None, false), "승인 대기"); // 모르면 종전대로
        // 표시 언어가 영어면 토스트도 영어다 (B66) — 앱 밖으로 나가는 유일한 신호다
        assert_eq!(super::waiting_title(Some(super::WAIT_QUESTION), true), "question");
    }

    /// Codex 훅 인자 (M37) — 이벤트마다 `-c hooks.<E>=[…]` 한 쌍, 명령은 eqmux _hook <E>.
    /// 값에 큰따옴표가 있으면 cmd.exe 폴백 경로에서 깨진다 — 리터럴(작은따옴표)만 써야 한다.
    #[test]
    fn codex_hook_args_cover_every_event_without_double_quotes() {
        let args = super::codex_hook_args();
        assert!(args.iter().any(|a| a == "--dangerously-bypass-hook-trust")); // 앱이 쓴 훅은 심사 대상이 아니다
        assert_eq!(args.iter().filter(|a| *a == "-c").count(), super::CODEX_HOOK_EVENTS.len());
        for e in super::CODEX_HOOK_EVENTS {
            let want = format!("hooks.{e}=[{{hooks=[{{type='command',command='eqmux _hook {e}',timeout=5}}]}}]");
            assert!(args.contains(&want), "{e} 훅 인자가 빠졌다");
        }
        assert!(args.iter().all(|a| !a.contains('"')));
        // Stop이 없으면 idle 전이가 없어 인박스(M3)가 영영 배출되지 않는다 — 집합에서 빠지면 안 된다
        assert!(super::CODEX_HOOK_EVENTS.contains(&"Stop") && super::CODEX_HOOK_EVENTS.contains(&"PermissionRequest"));
    }

    /// 권한 → Codex 플래그 (M37). bypass는 어떤 입력에도 나오지 않는다.
    #[test]
    fn codex_permission_translation_never_bypasses() {
        assert_eq!(
            super::codex_permission_args("manual"),
            ["--sandbox", "read-only", "--ask-for-approval", "on-request"]
        );
        assert_eq!(
            super::codex_permission_args("acceptEdits"),
            ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"]
        );
        for mode in ["manual", "acceptEdits", "bypassPermissions", ""] {
            assert!(super::codex_permission_args(mode).iter().all(|a| !a.contains("dangerously")));
        }
        // git 금지는 지시로만 — commit 금지가 push 금지를 포함한다
        let both = vec!["Bash(git commit *)".to_string(), "Bash(git push *)".to_string()];
        assert!(super::codex_git_rules(&both).unwrap().contains("git commit"));
        let push = vec!["Bash(git push *)".to_string()];
        let r = super::codex_git_rules(&push).unwrap();
        assert!(r.contains("git push") && !r.contains("git commit"));
        assert_eq!(super::codex_git_rules(&[]), None);
        // TOML 리터럴 한 줄 — 줄바꿈과 작은따옴표는 살아남을 수 없다
        let line = super::toml_literal_line("a\r\nb 'c'");
        assert!(!line.contains('\n') && !line.contains('\''));
        assert!(line.starts_with("a b"));
    }

    /// Codex의 승인 요청은 Claude의 Notification 자리 — waiting으로 올리고 답이 오면 풀린다
    #[test]
    fn permission_request_is_a_waiting_prompt() {
        assert!(matches!(
            super::hook_effect("PermissionRequest", &serde_json::json!({ "tool_name": "Bash" })),
            HookEffect::Ask(r) if r == super::WAIT_PERMISSION
        ));
        // 모르는 엔진 이름은 Claude — 옛 team.json(cli 없음)이 그대로 산다
        assert_eq!(super::normalize_cli(None), "claude");
        assert_eq!(super::normalize_cli(Some("codex")), "codex");
        assert_eq!(super::normalize_cli(Some("gemini")), "claude");
    }

    /// 재개 가능 판정은 엔진별 실측이다 (M37) — Codex는 훅이 알려준 롤아웃 경로가 있어야 한다
    #[test]
    fn resumable_of_reads_codex_rollout_path() {
        let dir = std::env::temp_dir().join(format!("eqmux-codex-{}", crate::workspace::now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let rollout = dir.join("rollout.jsonl");
        let mut t = super::Tracked { cli: "codex".into(), cwd: dir.to_string_lossy().into_owned(), ..Default::default() };
        assert!(!super::resumable_of(&t, "any")); // 경로를 아직 모른다
        t.transcript = Some(rollout.to_string_lossy().into_owned());
        assert!(!super::resumable_of(&t, "any")); // 파일이 없다
        std::fs::write(&rollout, "{}\n").unwrap();
        assert!(super::resumable_of(&t, "any"));
        // Claude 추적은 종전 규칙(cwd+uuid) — 롤아웃 경로가 있어도 보지 않는다
        t.cli = String::new();
        assert!(!super::resumable_of(&t, "no-such-uuid"));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// §13-1 — 편집 도구 payload에서만 경로가 나온다
    #[test]
    fn edited_path_reads_edit_tools_only() {
        let p = |tool: &str, input: serde_json::Value| serde_json::json!({ "tool_name": tool, "tool_input": input });
        let fp = serde_json::json!({ "file_path": "D:/w/src/x.ts" });
        for tool in ["Edit", "Write", "MultiEdit"] {
            assert_eq!(super::edited_path(&p(tool, fp.clone())), Some((tool, "D:/w/src/x.ts")));
        }
        assert_eq!(
            super::edited_path(&p("NotebookEdit", serde_json::json!({ "notebook_path": "a.ipynb" }))),
            Some(("NotebookEdit", "a.ipynb"))
        );
        assert_eq!(super::edited_path(&p("Read", fp.clone())), None);
        assert_eq!(super::edited_path(&p("Bash", serde_json::json!({ "command": "sed -i x" }))), None);
        assert_eq!(super::edited_path(&p("Edit", serde_json::json!({ "file_path": "" }))), None);
        assert_eq!(super::edited_path(&nil()), None);
    }

    /// 10분 창 — 다른 세션이 들어온 그 한 번만 알린다. 창이 지나면 다시 알린다
    #[test]
    fn edit_overlap_warns_once_per_newcomer_within_ten_minutes() {
        use super::{edit_overlap, EDIT_WINDOW_MS};
        let mut seen = HashMap::new();
        assert_eq!(edit_overlap(&mut seen, "kai", 0), None, "혼자 고치면 조용하다");
        assert_eq!(edit_overlap(&mut seen, "kai", 1_000), None);
        assert_eq!(edit_overlap(&mut seen, "rin", 2_000), Some(vec!["kai".into(), "rin".into()]));
        assert_eq!(edit_overlap(&mut seen, "rin", 3_000), None, "같은 세션의 연속 편집은 반복하지 않는다");
        assert_eq!(edit_overlap(&mut seen, "kai", 4_000), None, "kai도 이미 창 안에 있다");
        // kai의 마지막 편집(4초)에서 10분이 지나면 빠진다 — rin 혼자 남는다
        assert_eq!(edit_overlap(&mut seen, "rin", 4_000 + EDIT_WINDOW_MS), None);
        assert_eq!(
            edit_overlap(&mut seen, "kai", 5_000 + EDIT_WINDOW_MS),
            Some(vec!["kai".into(), "rin".into()]),
            "다시 들어오면 다시 알린다"
        );
    }

    #[test]
    fn display_path_is_workspace_relative() {
        assert_eq!(super::display_path("D:/w/app", "D:/w/app/src/x.ts"), "src/x.ts");
        assert_eq!(super::display_path("D:/w/app/", "D:/w/app/src/x.ts"), "src/x.ts");
        assert_eq!(super::display_path("D:/w/app", "D:/w/apple/x.ts"), "D:/w/apple/x.ts", "접두어만 같은 형제 폴더");
        assert_eq!(super::display_path("D:/w/app", "E:/other.ts"), "E:/other.ts");
        if cfg!(windows) {
            assert_eq!(super::display_path(r"d:\W\App", r"D:\w\app\Src\X.ts"), "Src/X.ts", "철자는 원문대로");
        }
    }

    /// §13-4 — 승인함 원문은 아는 키를 먼저, 없으면 JSON. 질문·계획은 종류가 갈린다
    #[test]
    fn pending_of_summarizes_tool_input() {
        let p = |tool: &str, input: serde_json::Value| serde_json::json!({ "tool_name": tool, "tool_input": input });
        let b = super::pending_of(&p("Bash", serde_json::json!({ "command": "npm publish", "description": "x" }))).unwrap();
        assert_eq!((b.tool.as_str(), b.input.as_str(), b.kind), ("Bash", "npm publish", "tool"));
        assert_eq!(super::pending_of(&p("Edit", serde_json::json!({ "file_path": "src/x.ts", "old_string": "a" }))).unwrap().input, "src/x.ts");
        assert_eq!(super::pending_of(&p("shell", serde_json::json!({ "command": ["git", "push"] }))).unwrap().input, "git push", "Codex 배열 명령");
        assert_eq!(super::pending_of(&p("AskUserQuestion", serde_json::json!({}))).unwrap().kind, "question");
        assert_eq!(super::pending_of(&p("ExitPlanMode", serde_json::json!({ "plan": "p" }))).unwrap().kind, "plan");
        assert_eq!(super::pending_of(&p("mcp__x__y", serde_json::json!({ "q": 1 }))).unwrap().input, r#"{"q":1}"#);
        let long = super::pending_of(&p("Bash", serde_json::json!({ "command": "가".repeat(500) }))).unwrap();
        assert_eq!(long.input.chars().count(), super::PENDING_INPUT_MAX + 1, "말줄임 한 글자 포함");
        assert!(super::pending_of(&nil()).is_none());
        // 저장소 경계가 물은 권한 요청 — 사유 · 후보 폴더가 카드에 실린다. 깨진 값은 없는 것으로 본다
        let mut asked = p("Bash", serde_json::json!({ "command": "echo x > ../app-b/a" }));
        asked["eqmux_boundary"] = serde_json::json!({ "reason": "EQMUX 저장소 경계: …", "folders": ["/w/app-b"] });
        let b = super::pending_of(&asked).unwrap().boundary.unwrap();
        assert_eq!((b.reason.as_str(), b.folders), ("EQMUX 저장소 경계: …", vec!["/w/app-b".to_string()]));
        asked["eqmux_boundary"] = serde_json::json!("x");
        assert!(super::pending_of(&asked).unwrap().boundary.is_none());
        assert!(super::pending_of(&p("Bash", serde_json::json!({ "command": "ls" }))).unwrap().boundary.is_none());
    }

    /// 원문은 waiting일 때만 방송에 실리고, 같은 도구의 PostToolUse·턴 경계가 지운다.
    /// 카드는 훅이 실제로 기다리는 호출에만 붙는다 (훅 점검 6번) — 마지막 PreToolUse만으로는 싣지 않는다
    #[test]
    fn pending_tool_rides_waiting_only_and_clears_on_its_own_post() {
        let mut t = tracked("busy");
        let bash = serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "rm -rf x" } });
        super::note_hook(&mut t, "PreToolUse", &bash, 1);
        assert!(super::evt_of(&t, "u").pending_tool.is_none(), "busy에는 싣지 않는다");
        t.last_status = "waiting".into(); // Notification(샌드박스 · MCP) 또는 레지스트리가 올린 자리 — 이 명령을 묻는 게 아니다
        assert!(super::evt_of(&t, "u").pending_tool.is_none(), "고정도 대기 칸도 없으면 카드가 없다");
        t.asking = true; // 이 호출의 권한 요청(PermissionRequest)이 고정했다 — 칸이 오기 전엔 답할 수 없는 카드
        let card = super::evt_of(&t, "u").pending_tool.unwrap();
        assert_eq!((card.input.as_str(), card.id), ("rm -rf x", 0));
        t.waits = vec![super::PendingTool { id: 7, since_ms: 1, ..t.pre_tool.clone().unwrap() }];
        let e = super::evt_of(&t, "u");
        assert_eq!(e.pending_tools.len(), 1, "같은 호출의 고정과 칸은 한 장이다");
        assert_eq!(e.pending_tool.map(|c| c.id), Some(7), "칸이 오면 그 번호로 답한다");
        t.asking = false;
        t.waits.clear();
        super::note_hook(&mut t, "PostToolUse", &serde_json::json!({ "tool_name": "Read" }), 2);
        assert!(t.pre_tool.is_some(), "병렬로 먼저 끝난 다른 도구는 지우지 않는다");
        super::note_hook(&mut t, "PostToolUse", &bash, 3);
        assert!(t.pre_tool.is_none());
        super::note_hook(&mut t, "PreToolUse", &bash, 4);
        super::note_hook(&mut t, "Stop", &nil(), 5);
        assert!(t.pre_tool.is_none(), "턴 경계");
    }

    /// A5 — busy인데 훅이 STALL_MS 없으면 멈춤, 다음 훅이 풀고, busy를 떠나면 조용히 접힌다
    #[test]
    fn stall_marks_busy_without_hooks_and_any_hook_clears_it() {
        use super::{note_hook, stall_step, STALL_MS};
        let mut t = tracked("busy");
        t.status_ms = 1_000;
        note_hook(&mut t, "PreToolUse", &serde_json::json!({ "tool_name": "Bash" }), 2_000);
        assert_eq!(stall_step(&mut t, 2_000 + STALL_MS - 1), None);
        assert_eq!(stall_step(&mut t, 2_000 + STALL_MS), Some(()));
        assert!(super::evt_of(&t, "u").stalled);
        assert_eq!(stall_step(&mut t, 3_000 + STALL_MS), None, "한 번만 알린다");
        assert!(note_hook(&mut t, "PreCompact", &nil(), 4_000 + STALL_MS), "모르는 이벤트도 생존 신호");
        assert!(!t.stalled);
        // busy 진입이 신호보다 늦으면 진입 시각부터 센다
        t.status_ms = 10 * STALL_MS;
        assert_eq!(stall_step(&mut t, 10 * STALL_MS + 1), None);
        // busy가 아니면 멈춤이 아니다 — 켜져 있던 것은 방송 없이 접힌다
        t.stalled = true;
        t.last_status = "idle".into();
        assert!(!super::evt_of(&t, "u").stalled);
        assert_eq!(stall_step(&mut t, 20 * STALL_MS), None);
        assert!(!t.stalled);
        // 채택 세션은 훅이 없어 판정하지 않는다
        let mut a = super::Tracked { adopted: true, last_status: "busy".into(), ..Default::default() };
        assert_eq!(stall_step(&mut a, 100 * STALL_MS), None);
    }
    /// C5 — 역할 frontmatter model → 엔진별 플래그. 없거나 위험한 값이면 아무것도 붙이지 않는다
    #[test]
    fn model_args_reads_role_frontmatter() {
        let role = |m: &str| format!("\u{feff}---\nname: kai\nmodel: {m}\n---\nbody\n");
        assert_eq!(super::model_args("claude", &role("sonnet"), &[]), vec!["--model", "sonnet"]);
        assert_eq!(super::model_args("codex", &role("gpt-5-codex"), &[]), vec!["-m", "gpt-5-codex"]);
        assert_eq!(super::model_args("claude", &role("claude-opus-5-5[1m]"), &[]), vec!["--model", "claude-opus-5-5[1m]"]);
        assert!(super::model_args("claude", &role("x&calc"), &[]).is_empty(), "cmd.exe 메타문자");
        assert!(super::model_args("claude", "---\nname: kai\n---\n", &[]).is_empty(), "키 없음");
        assert!(super::model_args("claude", "", &[]).is_empty(), "역할 파일 없음");
        let given = vec!["--model".to_string(), "opus".to_string()];
        assert!(super::model_args("claude", &role("sonnet"), &given).is_empty(), "인자가 이긴다");
    }
    /// B168 — 주입 머리의 원장 id만 뽑는다. 사람이 친 프롬프트, 본문 속 #, 회신 표시는 아니다
    #[test]
    fn injected_ids_read_the_inject_header_only() {
        assert_eq!(super::injected_ids("[EQ·ask #12] 카이: 로그인 API #3 봐 줘 (클라이언트)"), vec![12]);
        assert_eq!(
            super::injected_ids("[EQ 2건] 1) 카이·report #14 (#12에 회신): 끝 2) 린·review #15: 봐 줘"),
            vec![14, 15]
        );
        assert_eq!(super::injected_ids("[EQ·handoff] 사람: 번호 없는 옛 메시지"), Vec::<i64>::new());
        assert_eq!(super::injected_ids("·ask #5 를 사람이 직접 쳤다"), Vec::<i64>::new(), "주입이 아니다");
    }
    /// B122 — 지금 그 pid의 프로세스보다 먼저 쓰인 레지스트리 기록은 옛 주인의 것이다
    #[test]
    fn registry_record_older_than_the_process_is_stale() {
        let start = Some(1_000_000_000i64); // 프로세스 시작 epoch ms
        assert!(super::record_is_current(Some(1_000_000_500), start), "시작 직후에 쓴 기록");
        assert!(super::record_is_current(Some(999_999_000), start), "시계 오차 2초 안");
        assert!(!super::record_is_current(Some(990_000_000), start), "10초 먼저 = 옛 주인");
        assert!(super::record_is_current(None, start), "startedAt 없는 옛 버전은 받는다");
        assert!(super::record_is_current(Some(1), None), "시작 시각을 못 읽으면 받는다");
    }

    /// 실제 OS 값 — 이 테스트 프로세스의 시작 시각은 지금보다 앞이고 하루 안이다 (FILETIME 변환 확인)
    #[test]
    #[cfg(any(windows, target_os = "macos"))]
    fn process_start_ms_is_epoch_ms() {
        let start = crate::job::process_start_ms(std::process::id()).expect("자기 자신은 읽힌다");
        let now = crate::workspace::now_ms();
        assert!(start <= now && now - start < 86_400_000, "start={start} now={now}");
    }
    /// F1 · 토큰 #5 — 실측 statusLine 모양에서 비용·컨텍스트·가장 찬 한도를 싣고, 같은 값은 조용하다
    #[test]
    fn statusline_carries_context_and_the_fullest_limit() {
        let mut t = tracked("busy");
        let early = serde_json::json!({ "cost": { "total_cost_usd": 0 }, "context_window": { "used_percentage": null } });
        assert!(super::apply_usage(&mut t, &early), "첫 비용");
        assert_eq!(t.context_pct, None, "첫 응답 전에는 null");
        let p = serde_json::json!({
            "cost": { "total_cost_usd": 0.0034 },
            "context_window": { "used_percentage": 5 },
            "rate_limits": { "seven_day": { "used_percentage": 18, "resets_at": 1793869200 },
                             "five_hour": { "used_percentage": 42.6, "resets_at": 1793700000 } }
        });
        assert!(super::apply_usage(&mut t, &p));
        assert_eq!(t.context_pct, Some(5));
        assert_eq!(
            t.rate_limit,
            Some(super::RateLimit { window: "five_hour".into(), used_pct: 43, resets_at: Some(1793700000) })
        );
        assert!(!super::apply_usage(&mut t, &p), "같은 값이면 방송하지 않는다 (비용은 1센트 단위)");
        let e = super::evt_of(&t, "u");
        assert_eq!((e.context_pct, e.rate_limit.map(|l| l.used_pct)), (Some(5), Some(43)));
        assert!(!super::apply_usage(&mut t, &serde_json::json!({})), "빈 payload는 이전 값을 지우지 않는다");
        assert_eq!(t.context_pct, Some(5));
    }
    /// §13-6 — 처음 본 값은 기준, 늘어난 만큼만, 재시작으로 줄면 버린다
    #[test]
    fn cost_delta_counts_only_growth_after_a_baseline() {
        use super::cost_delta;
        assert_eq!(cost_delta(None, Some(0.0)), None, "첫 값은 기준");
        assert_eq!(cost_delta(None, Some(3.2)), None, "재개 세션의 옛 누적도 기준일 뿐");
        assert_eq!(cost_delta(Some(0.10), Some(0.25)).map(|d| (d * 100.0).round()), Some(15.0));
        assert_eq!(cost_delta(Some(0.40), Some(0.02)), None, "재시작 — 음수 증분은 버린다");
        assert_eq!(cost_delta(Some(0.40), None), None);
    }

    /// §13-6 — 배정됐고 done이 아닌 임무 중 이 세션의 assigned_at이 가장 늦은 것. 없으면 임무 밖
    #[test]
    fn pick_mission_takes_the_latest_live_assignment() {
        let pick = |c: Vec<(&'static str, &'static str, bool, Option<i64>)>| super::pick_mission(c.into_iter());
        assert_eq!(pick(vec![]), None);
        assert_eq!(pick(vec![("a", "in-progress", false, None)]), None, "배정 안 됨");
        assert_eq!(pick(vec![("a", "done", true, Some(9))]), None, "끝난 임무");
        assert_eq!(
            pick(vec![("a", "in-progress", true, Some(100)), ("b", "todo", true, Some(200)), ("c", "done", true, Some(300))]),
            Some("b".into())
        );
        assert_eq!(pick(vec![("a", "in-progress", true, None), ("b", "todo", true, Some(1))]), Some("b".into()), "시각 없는 옛 배정은 뒤로");
    }
    /// §4 상태 판정 근거 — 전이를 만든 훅·레지스트리가 근거로 남고, 부연은 근거를 바꾸지 않으며, 멈춤은 마지막 훅이다
    #[test]
    fn state_reason_names_what_caused_the_state() {
        use super::{apply_registry, hook_effect, hook_step, reason_of, stall_step, StateReason, STALL_MS};
        let r = |event: &str, ts: i64, note: Option<&str>| Some(StateReason { event: event.into(), ts, note: note.map(Into::into) });
        let mut t = tracked("idle");
        let step = |t: &mut Tracked, ev: &str, p: serde_json::Value, now: i64| hook_step(t, ev, &hook_effect(ev, &p), &p, now);
        step(&mut t, "UserPromptSubmit", nil(), 1_000);
        assert_eq!(reason_of(&t), r("UserPromptSubmit", 1_000, None));
        step(&mut t, "PreToolUse", serde_json::json!({ "tool_name": "Bash" }), 2_000);
        assert_eq!(reason_of(&t), r("UserPromptSubmit", 1_000, None), "도구명 부연은 전이가 아니다");
        let perm = serde_json::json!({ "message": "Claude needs your permission to use Bash" });
        step(&mut t, "Notification", perm, 3_000);
        assert_eq!((t.last_status.as_str(), reason_of(&t)), ("waiting", r("Notification", 3_000, None)));
        step(&mut t, "PostToolUse", serde_json::json!({ "tool_name": "Bash" }), 4_000);
        assert_eq!((t.last_status.as_str(), reason_of(&t)), ("busy", r("PostToolUse", 4_000, None)), "답이 들어와 풀렸다");
        // 멈춤 — 근거는 마지막 훅과 "stalled"
        assert_eq!(stall_step(&mut t, 4_000 + STALL_MS), Some(()));
        assert_eq!(reason_of(&t), r("PostToolUse", 4_000, Some("stalled")));
        assert_eq!(super::evt_of(&t, "u").reason, r("PostToolUse", 4_000, Some("stalled")));
        // 레지스트리 재스캔이 바꾼 상태
        t.stalled = false;
        assert!(apply_registry(&mut t, Some("idle"), None, 900_000));
        assert_eq!(reason_of(&t), r("registry", 900_000, None));
    }
    /// §4 · FR-D-62 — 하한보다 낮거나 실측하지 않은 새 메이저면 범위 밖. 같거나 범위 안이면, 못 읽으면 조용하다
    #[test]
    fn cli_version_gap_flags_only_out_of_range() {
        use super::version_gap;
        let kind = |cli: &str, line: &str| version_gap(cli, line).map(|g| (g.kind, g.bound));
        assert_eq!(kind("claude", "2.1.316 (Claude Code)"), None);
        assert_eq!(kind("claude", "2.9.400 (Claude Code)"), None, "마이너·패치가 올라도 범위 안");
        assert_eq!(kind("claude", "2.0.999 (Claude Code)"), Some(("low", "2.1.316".into())));
        assert_eq!(kind("claude", "2.1.99 (Claude Code)"), Some(("low", "2.1.316".into())), "자리마다 수로 비교 — 문자열 비교면 99 > 316");
        assert_eq!(kind("claude", "3.0.0 (Claude Code)"), Some(("major", "2".into())));
        assert_eq!(kind("codex", "codex-cli 0.155.1"), None);
        assert_eq!(kind("codex", "codex-cli 0.120.0"), Some(("low", "0.146.0".into())));
        assert_eq!(kind("codex", "codex-cli 1.0.0"), Some(("major", "0".into())));
        assert_eq!(version_gap("claude", "2.0.1 (Claude Code)").unwrap().found, "2.0.1");
        assert_eq!(kind("claude", "garbage"), None, "못 읽으면 겁주지 않는다");
        assert_eq!(kind("gemini", "1.0.0"), None, "모르는 엔진");
    }
    /// FR-D-62 — 버전 범위 밖은 레지스트리 저하와 따로 들지만 방송에서는 낮은 신뢰로 합쳐진다
    #[test]
    fn version_gap_marks_broadcast_degraded() {
        let mut t = super::Tracked::default();
        assert!(!super::evt_of(&t, "u").degraded);
        t.version_gap = super::version_gap("claude", "2.0.1");
        t.cli_version = Some("2.0.1 (Claude Code)".into());
        let e = super::evt_of(&t, "u");
        assert!(e.degraded && e.version_gap.is_some());
        assert_eq!(e.version.as_deref(), Some("2.0.1 (Claude Code)"));
        assert!(!t.degraded, "레지스트리 저하 표식은 건드리지 않는다 — scan의 전환 판정이 그것만 본다");
    }

    // ── 훅 점검 (2026-12) 1단계: 승인함 ─────────────────────────────────────────────
    // 훅 연결 스레드 · 레지스트리 스캔 · 승인 응답이 섞이는 자리는 AppHandle이 있어야 돌아 여기서는 순수 단계만 본다.
    // 대기 칸(approvals)을 다루는 쪽은 t.waits에 그 거울을 직접 넣어 흉내 낸다(sync_waits가 하는 일)

    /// apply_hook의 상태 부분과 같은 순서 — hook_effect → hook_step
    fn hstep(t: &mut Tracked, ev: &str, p: &serde_json::Value, now: i64) -> Option<bool> {
        super::hook_step(t, ev, &hook_effect(ev, p), p, now)
    }

    /// 대기 칸 하나의 거울 — 훅 연결 스레드가 put_approval로 넣고 sync_waits가 옮겨 두는 모양
    fn slot(p: &serde_json::Value, id: u64) -> super::PendingTool {
        super::PendingTool { id, since_ms: 1_000, ..super::pending_of(p).unwrap() }
    }

    /// 훅 점검 2번 (R1) — 질문 창은 PreToolUse · PermissionRequest · Notification 세 훅이 잇달아 온다. 사유는 처음 정한
    /// '질문 선택 대기' 하나이고 전이(알림)는 한 번이다. 예전엔 '권한 승인 대기' → 영어 원문으로 두 번 더 바뀌었다
    #[test]
    fn r1_a_question_prompt_keeps_one_reason_and_one_transition() {
        let mut t = tracked("busy");
        let q = serde_json::json!({ "tool_name": "AskUserQuestion", "tool_input": { "questions": [{ "question": "어느 쪽?" }] } });
        assert_eq!(hstep(&mut t, "PreToolUse", &q, 1_000), TRANSITION);
        assert_eq!(t.last_waiting.as_deref(), Some(super::WAIT_QUESTION));
        assert_eq!(hstep(&mut t, "PermissionRequest", &q, 1_100), SILENT, "같은 창의 다음 훅");
        let n = serde_json::json!({ "notification_type": "permission_prompt", "message": "Claude needs your input" });
        assert_eq!(hstep(&mut t, "Notification", &n, 7_100), SILENT, "고정된 프롬프트의 문구를 덮지 않는다");
        assert_eq!(t.last_waiting.as_deref(), Some(super::WAIT_QUESTION));
        assert_eq!(super::evt_of(&t, "u").pending_tool.map(|p| p.kind), Some("question"), "질문은 답할 수 없는 카드로 보인다");
    }

    /// 훅 점검 2 · 6번 (R2) — 계획 창도 끝까지 우리 말이다. 영어 원문('…approval for the plan')으로 끝나지 않는다
    #[test]
    fn r2_a_plan_prompt_keeps_our_words() {
        let mut t = tracked("busy");
        let plan = serde_json::json!({ "tool_name": "ExitPlanMode", "tool_input": { "plan": "1. x" } });
        assert_eq!(hstep(&mut t, "PreToolUse", &plan, 1_000), TRANSITION);
        assert_eq!(hstep(&mut t, "PermissionRequest", &plan, 1_100), SILENT);
        let n = serde_json::json!({ "notification_type": "permission_prompt", "message": "Claude Code needs your approval for the plan" });
        assert_eq!(hstep(&mut t, "Notification", &n, 7_100), SILENT);
        assert_eq!(t.last_waiting.as_deref(), Some(super::WAIT_PLAN));
        // 고정 없이 온 같은 알림도 우리 말로 바꾼다 (훅을 놓친 세션)
        let mut u = tracked("busy");
        assert_eq!(hstep(&mut u, "Notification", &n, 1), TRANSITION);
        assert_eq!(u.last_waiting.as_deref(), Some(super::WAIT_PLAN));
    }

    /// 훅 점검 1번 (R3) — 병렬 서브에이전트의 권한 요청은 칸마다 카드 한 장이다. 페인에서 하나를 답하면 그 카드만 빠지고,
    /// 고정은 아직 기다리는 쪽으로 옮겨 간다. 예전엔 카드가 마지막 PreToolUse 하나뿐이라 둘째 요청이 화면에 뜨지 않았고,
    /// 페인에서 답한 호출의 카드가 남아 [거부]가 '보냈다'로 끝났다
    #[test]
    fn r3_parallel_prompts_get_a_card_each() {
        let call = |cmd: &str, agent: &str| serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": cmd }, "agent_id": agent });
        let (x, z) = (call("npm test", "s1"), call("rm -rf build", "s2"));
        let mut t = tracked("busy");
        hstep(&mut t, "PreToolUse", &x, 900);
        assert_eq!(hstep(&mut t, "PermissionRequest", &x, 1_000), TRANSITION);
        t.waits = vec![slot(&x, 1)];
        let e = super::evt_of(&t, "u");
        assert_eq!(e.pending_tools.iter().map(|c| c.id).collect::<Vec<_>>(), vec![1], "고정과 칸은 같은 호출 — 한 장");
        assert_eq!(hstep(&mut t, "PreToolUse", &z, 1_150), SILENT, "남의 도구 시작은 생존 신호일 뿐");
        assert_eq!(hstep(&mut t, "PermissionRequest", &z, 1_200), QUIET, "둘째 요청 — 상태는 그대로, 카드는 바뀌었다");
        t.waits.push(slot(&z, 2));
        let ids = |t: &Tracked| super::evt_of(t, "u").pending_tools.iter().map(|c| c.id).collect::<Vec<_>>();
        assert_eq!(ids(&t), vec![1, 2], "칸마다 한 장 — 둘 다 답할 수 있다");
        // 페인에서 X를 허용했다 — X의 칸은 PostToolUse(X)가 걷는다(release_approval). 상태는 Z를 기다린다
        t.waits.retain(|w| w.id != 1);
        hstep(&mut t, "PostToolUse", &x, 60_000);
        assert_eq!((t.last_status.as_str(), ids(&t)), ("waiting", vec![2]));
        // Z도 끝나면 busy로 돌아간다
        t.waits.clear();
        assert_eq!(hstep(&mut t, "PostToolUse", &z, 61_000), TRANSITION);
        assert_eq!((t.last_status.as_str(), t.asking), ("busy", false));
        assert!(super::evt_of(&t, "u").pending_tools.is_empty());
        // 반대 순서 — 고정된 쪽(X)이 먼저 끝나도 남은 Z로 고정을 옮겨 대기를 잇는다
        let mut t = tracked("busy");
        hstep(&mut t, "PermissionRequest", &z, 1);
        t.waits = vec![slot(&z, 2)];
        hstep(&mut t, "PermissionRequest", &x, 2);
        t.waits.push(slot(&x, 1));
        t.waits.retain(|w| w.id != 1); // PostToolUse(X)가 X의 칸을 걷었다
        assert_eq!(hstep(&mut t, "PostToolUse", &x, 3), QUIET);
        assert_eq!((t.last_status.as_str(), t.asking), ("waiting", true));
        assert_eq!(t.pre_tool.as_ref().map(|p| p.input.as_str()), Some("rm -rf build"));
        assert_eq!(ids(&t), vec![2]);
    }

    /// 훅 점검 6번 (R7) — 훅이 기다리지 않는 대기(샌드박스 네트워크 · MCP 입력)에는 카드가 없다. 예전엔 직전 PreToolUse
    /// (npm install)가 카드로 떠 [허용]을 누르면 NO_HOOK이었다. 문구는 우리 말이다
    #[test]
    fn r7_a_wait_without_a_hook_has_no_card() {
        let mut t = tracked("busy");
        hstep(&mut t, "PreToolUse", &serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "npm install" } }), 1_000);
        let n = serde_json::json!({ "notification_type": "permission_prompt", "message": "A sandboxed command needs network access" });
        assert_eq!(hstep(&mut t, "Notification", &n, 8_000), TRANSITION);
        let e = super::evt_of(&t, "u");
        assert_eq!(e.waiting_for.as_deref(), Some("샌드박스 승인 대기"));
        assert!(e.pending_tool.is_none() && e.pending_tools.is_empty());
    }

    /// 훅 점검 6번 — 아는 Notification 원문은 레지스트리 번역과 같은 우리 어휘로. 모르는 원문은 그대로
    #[test]
    fn notification_texts_speak_our_words() {
        use super::notification_waiting as w;
        assert_eq!(w("Claude needs your permission to use Bash"), super::WAIT_PERMISSION);
        assert_eq!(w("Claude Code needs your approval for the plan"), super::WAIT_PLAN);
        assert_eq!(w("A sandboxed command needs network access"), "샌드박스 승인 대기");
        assert_eq!(w("Claude proposed a session goal"), "목표 제안 검토 대기");
        assert_eq!(w("An MCP server needs your input"), "다이얼로그 응답 대기");
        assert_eq!(w("Claude is waiting on the sign-in to an MCP server"), "다이얼로그 응답 대기");
        assert_eq!(w("Claude needs your input"), "입력 필요 — 이 페인에서 답해야 진행됩니다");
        assert_eq!(w("Claude Code needs your input"), "입력 필요 — 이 페인에서 답해야 진행됩니다");
        assert_eq!(w("Something new"), "Something new");
        for ko in ["샌드박스 승인 대기", "목표 제안 검토 대기", "워커 승인 대기"] {
            assert_ne!(super::translate_waiting(ko), ko, "영어 화면에 한국어가 남지 않는다: {ko}");
        }
    }

    /// 훅 점검 2번 — 이미 기다리는 중의 문구 변화는 전이가 아니다(알림 · 피드 없이 방송만). 정한 문구는 다음 알림이 덮지 않고,
    /// 비어 있던 문구는 채운다. 질문 · 계획 사유는 PermissionRequest에서도 도구로 고른다
    #[test]
    fn a_waiting_text_change_is_not_a_transition() {
        let notice = |m: &str| serde_json::json!({ "notification_type": "permission_prompt", "message": m });
        // 레지스트리가 문맥 없이 waiting으로 올렸다 → 알림이 문구를 채운다(조용히)
        let mut t = tracked("waiting");
        assert_eq!(hstep(&mut t, "Notification", &notice("Claude needs your permission to use Bash"), 1), QUIET);
        assert_eq!(t.last_waiting.as_deref(), Some(super::WAIT_PERMISSION));
        // 정한 문구는 다음 알림이 덮지 않는다
        assert_eq!(hstep(&mut t, "Notification", &notice("Claude needs your input"), 2), SILENT);
        assert_eq!(t.last_waiting.as_deref(), Some(super::WAIT_PERMISSION));
        // 기다리는 중 다른 사유의 요청(질문)이 고정을 바꿨다 — 문구만 바뀐다
        let q = serde_json::json!({ "tool_name": "AskUserQuestion", "tool_input": {} });
        assert_eq!(hstep(&mut t, "PermissionRequest", &q, 3), QUIET);
        assert_eq!(t.last_waiting.as_deref(), Some(super::WAIT_QUESTION));
        let ask = |p: serde_json::Value| match hook_effect("PermissionRequest", &p) {
            HookEffect::Ask(r) => r,
            _ => "",
        };
        assert_eq!(ask(serde_json::json!({ "tool_name": "ExitPlanMode" })), super::WAIT_PLAN);
        assert_eq!(ask(serde_json::json!({ "tool_name": "Bash" })), super::WAIT_PERMISSION);
        assert_eq!(ask(nil()), super::WAIT_PERMISSION, "도구를 못 읽어도(경계 가드 뒤) 권한 대기");
    }

    /// 훅 점검 2번 — 앱의 답을 기다리는 칸은 도구 승인에만 만든다. 질문 · 계획은 앱이 답할 수 없어 연결만 570초 쥔다
    #[test]
    fn only_tool_requests_wait_for_the_app() {
        let p = |tool: &str| super::pending_of(&serde_json::json!({ "tool_name": tool, "tool_input": {} })).unwrap();
        assert!(super::waits_for_app(&p("Bash")));
        assert!(super::waits_for_app(&p("mcp__x__y")));
        assert!(!super::waits_for_app(&p("AskUserQuestion")));
        assert!(!super::waits_for_app(&p("ExitPlanMode")));
    }

    /// 훅 점검 1번 — 카드는 칸 번호와 시작 시각을 싣는다(화면이 그 칸에 답하고 카드마다 시한을 잰다). 칸이 없는 카드에는
    /// 둘 다 없다. 부른 에이전트는 화면에 싣지 않는다
    #[test]
    fn cards_carry_their_slot() {
        let card = super::PendingTool { tool: "Bash".into(), input: "ls".into(), kind: "tool", agent: "s1".into(), id: 3, since_ms: 5, ..Default::default() };
        assert_eq!(serde_json::to_value(&card).unwrap(), serde_json::json!({ "tool": "Bash", "input": "ls", "kind": "tool", "id": 3, "sinceMs": 5 }));
        let pinned = super::PendingTool { id: 0, since_ms: 0, ..card.clone() };
        assert_eq!(serde_json::to_value(&pinned).unwrap(), serde_json::json!({ "tool": "Bash", "input": "ls", "kind": "tool" }));
        let mut t = tracked("waiting");
        t.waits = vec![card];
        let v = serde_json::to_value(super::evt_of(&t, "u")).unwrap();
        assert_eq!(v["pendingTools"][0]["id"], 3);
        assert_eq!(v["pendingTool"]["id"], 3, "옛 경로는 첫 장");
        assert!(serde_json::to_value(super::evt_of(&tracked("busy"), "u")).unwrap().get("pendingTools").is_none());
    }

    /// 훅 점검 1번 — 기다리던 훅이 사라졌다(페인에서 Esc 거부). 고정은 남은 칸으로 옮기거나 푼다 — 고정이 남으면 레지스트리를
    /// 막고 답할 수 없는 카드가 남는다
    #[test]
    fn a_lost_hook_unpins_its_call() {
        let call = |cmd: &str, agent: &str| serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": cmd }, "agent_id": agent });
        let (x, z) = (call("npm test", "s1"), call("rm -rf build", "s2"));
        let mut t = tracked("busy");
        hstep(&mut t, "PermissionRequest", &x, 1);
        t.waits = vec![slot(&z, 2)]; // X의 칸은 끊김으로 걷혔다. Z는 아직 기다린다
        assert!(super::repin(&mut t, &super::pending_of(&x).unwrap()));
        assert_eq!(t.pre_tool.as_ref().map(|p| (p.input.as_str(), p.id)), Some(("rm -rf build", 0)));
        t.waits.clear();
        assert!(!super::repin(&mut t, &super::pending_of(&z).unwrap()));
        assert!(!t.asking && t.pre_tool.is_none());
        // 고정이 풀리면 레지스트리가 다시 상태를 정한다
        assert!(apply_registry(&mut t, Some("idle"), None, 10));
        assert_eq!(t.last_status, "idle");
    }

    // ── 훅 점검 (2026-12) 2단계: 상태 판정 ───────────────────────────────────────────

    /// 훅 점검 3번 (R9) — 계획을 거절하면('No, keep planning') 본체가 같은 턴에서 이어 읽는다. 그 도구 시작이 창이 닫힌
    /// 신호다. 예전엔 남의 호출로 보고, 레지스트리의 busy도 계획 고정을 못 풀어 턴 내내 '응답 대기'였다
    #[test]
    fn r9_a_rejected_plan_lets_the_turn_go_on() {
        let mut t = tracked("busy");
        let plan = serde_json::json!({ "tool_name": "ExitPlanMode", "tool_input": { "plan": "1. x" } });
        hstep(&mut t, "PreToolUse", &plan, 1_000);
        hstep(&mut t, "PermissionRequest", &plan, 1_050);
        let read = serde_json::json!({ "tool_name": "Read", "tool_input": { "file_path": "/w/a.rs" } });
        assert_eq!(hstep(&mut t, "PreToolUse", &read, 20_000), TRANSITION);
        assert_eq!((t.last_status.as_str(), t.asking, t.activity.as_deref()), ("busy", false, Some("Read")));
        // 질문도 같다. 다만 다른 에이전트(병렬 서브에이전트)의 도구는 창을 닫지 않는다
        let mut q = tracked("busy");
        let ask = serde_json::json!({ "tool_name": "AskUserQuestion", "tool_input": {} });
        hstep(&mut q, "PreToolUse", &ask, 1);
        let sub = serde_json::json!({ "tool_name": "Read", "tool_input": { "file_path": "/w/b.rs" }, "agent_id": "s1" });
        hstep(&mut q, "PreToolUse", &sub, 2);
        assert_eq!((q.last_status.as_str(), q.asking), ("waiting", true));
        // 권한 요청은 종전대로 — 본체가 한 메시지에 낸 병렬 도구가 돌 수 있다
        let mut b = tracked("busy");
        let bash = serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "npm publish" } });
        hstep(&mut b, "PermissionRequest", &bash, 1);
        hstep(&mut b, "PreToolUse", &read, 2);
        assert_eq!(b.last_status, "waiting");
    }

    /// 훅 점검 4번 (R5) — 본체가 쉬는 동안 배경 에이전트가 물었다. 답 뒤에는 쉬는 상태로 돌아간다 — busy로 올리면
    /// Stop이 다시 오지 않아 굳고, 레지스트리의 idle은 P-3에 막히고, 10분 뒤 '멈춤'까지 뜬다
    #[test]
    fn r5_an_answer_returns_to_the_state_before_the_wait() {
        let mut t = tracked("idle");
        let bg = serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "ls /" }, "agent_id": "bg1" });
        assert_eq!(hstep(&mut t, "PreToolUse", &bg, 500), QUIET, "배경 에이전트의 도구는 본체 턴이 아니다");
        assert_eq!(hstep(&mut t, "PermissionRequest", &bg, 1_000), TRANSITION);
        assert_eq!(t.before_wait.as_deref(), Some("idle"));
        assert_eq!(hstep(&mut t, "PostToolUse", &bg, 6_000), TRANSITION);
        assert_eq!((t.last_status.as_str(), t.busy_since), ("idle", None));
        assert_eq!(super::stall_step(&mut t, 6_000 + super::STALL_MS), None, "쉬는 세션은 멈춤이 아니다");
        // 일하던 중에 물었으면 일하는 중으로 돌아간다
        let mut w = tracked("busy");
        hstep(&mut w, "PermissionRequest", &bg, 1);
        assert_eq!(hstep(&mut w, "PostToolUse", &bg, 2), TRANSITION);
        assert_eq!(w.last_status, "busy");
        // 쉬다가 (레지스트리로) 기다리게 됐어도 본체가 도구를 시작했으면 일하는 중이다
        let mut m = tracked("idle");
        assert!(apply_registry(&mut m, Some("waiting"), Some("permission prompt"), 1));
        assert_eq!(m.before_wait.as_deref(), Some("idle"));
        assert_eq!(hstep(&mut m, "PreToolUse", &serde_json::json!({ "tool_name": "Read", "tool_input": {} }), 4), TRANSITION);
        assert_eq!(m.last_status, "busy");
    }

    /// 훅 점검 5번 (R4) — 다른 Stop 훅이 멈춤을 막아(block) Claude가 일을 잇는다. 쉬는 중에 본체 도구가 시작되면 일하는
    /// 중으로 올린다(예전엔 activity만 바뀌어 그 일이 끝날 때까지 '쉬는 중'이었다). 이어진 턴의 Stop은 처음부터 잰다
    #[test]
    fn r4_a_blocked_stop_goes_back_to_work() {
        let mut t = tracked("idle");
        let bash = serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "cargo test" } });
        hstep(&mut t, "UserPromptSubmit", &serde_json::json!({ "prompt": "go" }), 0);
        hstep(&mut t, "PreToolUse", &bash, 1_000);
        hstep(&mut t, "PostToolUse", &bash, 40_000);
        assert_eq!(hstep(&mut t, "Stop", &serde_json::json!({ "stop_hook_active": false }), 41_000), TRANSITION);
        assert!(std::mem::take(&mut t.turn_done));
        let stop_at = t.stop_ms;
        let edit = serde_json::json!({ "tool_name": "Edit", "tool_input": { "file_path": "/w/a.rs" } });
        assert_eq!(hstep(&mut t, "PreToolUse", &edit, 42_000), TRANSITION);
        assert_eq!((t.last_status.as_str(), t.activity.as_deref()), ("busy", Some("Edit")));
        assert!(!super::done_settled(&t, stop_at), "다시 일한다 — 미뤄 둔 완료 알림은 내지 않는다");
        // 이어진 몫은 짧아도 턴은 처음(0초)부터다 — 완료로 센다
        hstep(&mut t, "PostToolUse", &edit, 43_000);
        assert_eq!(hstep(&mut t, "Stop", &serde_json::json!({ "stop_hook_active": true }), 45_000), TRANSITION);
        assert!(t.turn_done);
        assert!(super::done_settled(&t, t.stop_ms));
        // 쉬는 중의 배경 에이전트 도구는 본체 턴이 아니다
        let mut u = tracked("idle");
        let bg = serde_json::json!({ "tool_name": "Read", "tool_input": {}, "agent_id": "bg1" });
        assert_eq!(hstep(&mut u, "PreToolUse", &bg, 1), QUIET);
        assert_eq!(u.last_status, "idle");
        // 짧은 새 턴(stop_hook_active 없음)은 앞 턴 시각을 잇지 않는다
        let mut v = tracked("idle");
        v.turn_from = Some(0);
        hstep(&mut v, "UserPromptSubmit", &serde_json::json!({ "prompt": "go" }), 100_000);
        hstep(&mut v, "Stop", &serde_json::json!({ "stop_hook_active": false }), 101_000);
        assert!(!v.turn_done);
    }

    /// 훅 점검 7번 (R6) — 재개 직후, 이 프로세스가 뜨기 전에 쓰인 옛 파일(죽기 전 busy)은 받지 않는다. 받으면 2초 뒤
    /// '훅이 오지 않습니다'가 난다(옛 시각을 턴 시작으로 본다)
    #[test]
    fn r6_a_record_older_than_the_spawn_is_ignored() {
        let mut t = tracked("starting");
        t.status_ms = 10_000_000; // 띄운 시각
        assert!(!apply_registry(&mut t, Some("busy"), None, 10_000_000 - 3_600_000));
        assert_eq!((t.last_status.as_str(), t.turn_seen_ms), ("starting", 0));
        assert!(!super::hooks_silent(&t, 10_002_000));
        // 새 프로세스가 쓴 파일은 받는다
        assert!(apply_registry(&mut t, Some("idle"), None, 10_000_500));
        assert_eq!(t.last_status, "idle");
    }

    /// 훅 점검 10번 (R8) — 배경 에이전트의 보고는 사용자 메시지로 들어와 UserPromptSubmit을 낸다. 떠 있던 창은 그대로다 —
    /// 대기도 고정도 칸도 놓지 않는다. 사람이 친 줄은 종전대로 턴 경계다
    #[test]
    fn r8_a_background_report_keeps_the_prompt() {
        let report = serde_json::json!({ "prompt": "<task-notification>\n<task-id>b1</task-id> done\n</task-notification>" });
        let mut t = tracked("busy");
        let ask = serde_json::json!({ "tool_name": "AskUserQuestion", "tool_input": {} });
        hstep(&mut t, "PreToolUse", &ask, 1_000);
        assert_eq!(hstep(&mut t, "UserPromptSubmit", &report, 5_000), SILENT);
        assert_eq!((t.last_status.as_str(), t.asking, t.pre_tool.is_some()), ("waiting", true, true));
        assert_eq!(hstep(&mut t, "UserPromptSubmit", &serde_json::json!({ "prompt": "다른 걸 하자" }), 6_000), TRANSITION);
        assert_eq!((t.last_status.as_str(), t.asking), ("busy", false));
        // 쉬는 중의 보고는 새 턴이다
        let mut idle = tracked("idle");
        assert_eq!(hstep(&mut idle, "UserPromptSubmit", &report, 1), TRANSITION);
        assert_eq!(idle.last_status, "busy");
        // 승인 대기 칸도 놓지 않는다
        use super::{put_approval, released_by, ApprovalWait, Decision};
        let (tx, _rx) = std::sync::mpsc::channel::<Decision>();
        let bash = serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "npm publish" } });
        let mut a = HashMap::new();
        put_approval(&mut a, "노엘@ws", ApprovalWait { pending: slot(&bash, 1), id: 1, tx });
        assert!(released_by(&mut a, "노엘@ws", "UserPromptSubmit", &report).is_empty());
        assert_eq!(released_by(&mut a, "노엘@ws", "UserPromptSubmit", &serde_json::json!({ "prompt": "x" })).len(), 1);
    }

    /// 훅 점검 8번 — 같은 env를 물려받은 다른 Claude(배경 세션 · 중첩 실행)의 훅은 이 페인에 싣지 않는다. 서브에이전트 ·
    /// Codex · id 없는 옛 훅은 거르지 않는다
    #[test]
    fn hooks_of_another_claude_are_not_ours() {
        use super::foreign_hook;
        let t = tracked("busy");
        let sid = |id: &str| serde_json::json!({ "session_id": id });
        assert!(!foreign_hook(&t, "uuid-a", &sid("uuid-a")));
        assert!(foreign_hook(&t, "uuid-a", &sid("uuid-bg")));
        assert!(!foreign_hook(&t, "uuid-a", &serde_json::json!({ "session_id": "uuid-x", "agent_id": "s1" })), "서브에이전트");
        assert!(!foreign_hook(&t, "uuid-a", &nil()), "id 없는 옛 훅");
        assert!(!foreign_hook(&t, "uuid-a", &sid("")));
        assert!(!foreign_hook(&Tracked { cli: "codex".into(), ..tracked("busy") }, "placeholder", &sid("thread-1")), "Codex의 발급 uuid는 자리표시");
    }

    /// 훅 점검 9번 — 답할 창은 없는 안내(자동 재개 · 입력 요청 · 로그인 저장 실패)는 알림 항목만 내고 상태는 그대로다
    #[test]
    fn engine_notices_only_notify() {
        use super::{notice_kind, notice_text};
        let n = |kind: &str| serde_json::json!({ "notification_type": kind, "message": "Auto-resume skipped" });
        for kind in ["quota_auto_resume_stale", "quota_auto_resume_disabled", "agent_needs_input", "auth_storage_failure"] {
            assert_eq!(notice_kind(&n(kind)), Some(kind));
            let mut t = tracked("idle");
            assert_eq!(hstep(&mut t, "Notification", &n(kind), 1), SILENT, "{kind}: 상태는 그대로");
            assert_eq!(t.last_status, "idle");
        }
        for kind in ["permission_prompt", "idle_prompt", "auth_success", "something_new"] {
            assert_eq!(notice_kind(&n(kind)), None, "{kind}");
        }
        assert_eq!(notice_kind(&serde_json::json!({ "message": "x" })), None);
        assert_eq!(
            notice_text("quota_auto_resume_stale", "카이", Some(" Auto-resume skipped "), false),
            ("카이 · 자동 재개 안 됨".into(), "Auto-resume skipped".into())
        );
        assert_eq!(notice_text("auth_storage_failure", "kai", None, true), ("kai · Sign-in not saved".into(), "Check the pane".into()));
    }

    /// 훅 점검 12번 — 상태 줄도 생존 신호다. 멈춤을 풀고 기준 시각을 당기지만, 판정 근거(마지막 훅)는 건드리지 않는다
    #[test]
    fn a_status_line_is_a_sign_of_life() {
        let mut t = tracked("busy");
        t.stalled = true;
        t.last_hook = Some(("PreToolUse".into(), 5));
        assert!(super::note_statusline(&mut t, 700_000));
        assert_eq!((t.stalled, t.signal_ms), (false, 700_000));
        assert_eq!(t.last_hook, Some(("PreToolUse".into(), 5)));
        assert!(!super::note_statusline(&mut t, 700_100), "이미 풀렸다 — 방송할 것 없음");
        assert_eq!(super::stall_step(&mut t, 700_000 + super::STALL_MS - 1), None);
    }
}
