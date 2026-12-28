// 관리 세션 기동 인자의 판단 (구현 요청 B · 2026-12-24) — 저장소 밖 작업 트리(--add-dir) · 슬롯의 저장소 읽기
// 규칙 · 폴더 신뢰 창 예고 · `--name` 하나 · 역할의 git 금지(EQMUX_GIT_DENY) · 묻지 않고 돌릴 명령의 마지막 관문 ·
// 승인함 '이 실행 동안 허용'에 실을 규칙 거르기(6번).
// 판단은 전부 순수 함수다. git · 파일을 읽는 얇은 겉면(session_add_dirs · claude_trust_prompt)만 따로 두어
// 시험이 가짜 목록으로 판단을 본다. 앱은 ~/.claude와 저장소 .claude/를 고치지 않는다 (FR-E-70) — 여기도 읽기만 한다.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

/// 스폰 결과 — 프런트가 '실행 플래그' 표시와 신뢰 창 안내에 쓴다
#[derive(Serialize, Clone, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpawnOut {
    pub uuid: String,
    /// 앱이 더한 `--add-dir` — 저장소 밖에 있는 같은 저장소의 작업 트리 (1번)
    pub add_dirs: Vec<String>,
    /// 실제로 실린 `--allowedTools` 전부 — 역할의 묻지 않고 돌릴 명령(5번) + 슬롯의 저장소 읽기 규칙(1번)
    pub allowed_tools: Vec<String>,
    /// Claude가 폴더 신뢰 창을 띄운다 — 기본값이 'No, exit'라 사람이 페인에서 Yes를 골라야 한다 (2번)
    pub trust_prompt: bool,
    /// 이미 살아 있는 에이전트에 다시 붙었다 (P-8) — 새로 띄운 것이 없으니 표시를 바꾸지 않는다
    pub reattached: bool,
}

// ── 1번: 저장소 밖 작업 트리 → --add-dir ──

/// `git worktree list --porcelain` → 작업 트리 경로들(본 작업 트리 포함). bare 항목은 작업 트리가 없어 뺀다
pub fn parse_worktree_porcelain(text: &str) -> Vec<String> {
    let mut out: Vec<(String, bool)> = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(p) = line.strip_prefix("worktree ") {
            out.push((p.to_string(), false));
        } else if line == "bare" {
            if let Some(last) = out.last_mut() {
                last.1 = true;
            }
        }
    }
    out.into_iter().filter(|(_, bare)| !bare).map(|(p, _)| p).collect()
}

/// 세션 저장소 밖에 있는 같은 저장소의 작업 트리 → `--add-dir` 목록. Claude Code는 cwd 밖이면 읽기·쓰기를
/// 매번 묻는다(2.1.357 실측: acceptEdits · manual 둘 다). 경로는 전부 지금 있는 정본 경로로 받는다(겉면이 거른다).
/// - 저장소 안(같거나 아래)은 뺀다 — 본 작업 트리는 cwd이고, 슬롯끼리는 슬롯 읽기 규칙이 덮는다
/// - 부모가 '모음 폴더'면 부모를 넣는다 — 기동 때 있는 폴더 아래라면 나중에 만든 작업 트리도 덮인다(실측).
///   모음 폴더 = 하위 폴더가 전부 이 저장소의 작업 트리이고, 저장소를 품지 않고, 홈 · 루트가 아닌 폴더.
///   아니면(형제 배치 `~/code/EQMUX` 옆 `~/code/EQMUX-feat`) 그 작업 트리만 넣는다 — 부모를 넣으면 이웃
///   프로젝트까지 묻지 않고 고치는 범위가 된다
/// - 같은 것 · 다른 항목 아래에 든 것은 뺀다
pub fn worktree_add_dirs(
    repo: &Path,
    home: Option<&Path>,
    worktrees: &[PathBuf],
    child_dirs: &dyn Fn(&Path) -> Option<Vec<PathBuf>>,
) -> Vec<PathBuf> {
    let mut picked: Vec<PathBuf> = Vec::new();
    for w in worktrees.iter().filter(|w| !w.starts_with(repo)) {
        let pick = match w.parent() {
            Some(parent) if is_collection(parent, repo, home, worktrees, child_dirs) => parent.to_path_buf(),
            _ => w.clone(),
        };
        if !picked.contains(&pick) {
            picked.push(pick);
        }
    }
    let all = picked.clone();
    picked.retain(|p| !all.iter().any(|q| q != p && p.starts_with(q)));
    picked
}

fn is_collection(
    parent: &Path,
    repo: &Path,
    home: Option<&Path>,
    worktrees: &[PathBuf],
    child_dirs: &dyn Fn(&Path) -> Option<Vec<PathBuf>>,
) -> bool {
    if parent.parent().is_none() || repo.starts_with(parent) || home.is_some_and(|h| h.starts_with(parent)) {
        return false; // 루트 · 저장소를 품는 폴더 · 홈이거나 홈 위
    }
    child_dirs(parent).is_some_and(|kids| !kids.is_empty() && kids.iter().all(|k| worktrees.contains(k)))
}

/// Windows의 canonicalize는 `\\?\C:\…`를 준다 — Claude에 넘기고 사람에게 보일 경로는 보통 꼴로 돌린다
fn plain(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if rest.as_bytes().get(1) == Some(&b':') {
                return PathBuf::from(rest);
            }
        }
    }
    p
}

fn canon(p: impl AsRef<Path>) -> Option<PathBuf> {
    std::fs::canonicalize(p).ok().map(plain)
}

/// 겉면 — 세션 cwd의 저장소에서 `git worktree list`를 읽어 `--add-dir`을 고른다. 저장소가 아니거나 git이
/// 실패하면 빈 목록이다(기동을 막지 않는다). 기동마다 다시 계산한다 — 재개 · 재시작 사이에 작업 트리가 바뀐다
pub fn session_add_dirs(cwd: &str) -> Vec<String> {
    let repo = crate::agent::repo_root(cwd);
    let Some(repo_c) = canon(&repo) else { return Vec::new() };
    // .git(폴더든 파일이든)이 없으면 git을 부르지 않는다 — 저장소 아닌 폴더의 헛걸음이고, 개발자 도구가 없는
    // Mac에서는 /usr/bin/git이 설치 창을 띄운다
    if !repo_c.join(".git").exists() {
        return Vec::new();
    }
    let Ok(o) = crate::workspace::run_git(&["worktree", "list", "--porcelain"], &repo, Duration::from_secs(5), &[]) else {
        return Vec::new();
    };
    if !o.ok {
        return Vec::new();
    }
    let worktrees: Vec<PathBuf> =
        parse_worktree_porcelain(&o.stdout).into_iter().filter_map(canon).filter(|p| p.is_dir()).collect();
    let home = canon(crate::home_dir());
    // 하위 항목 — 폴더와 링크만 센다(파일 · .DS_Store는 모음 판정과 무관). 링크는 가리키는 곳으로 본다
    let child_dirs = |p: &Path| -> Option<Vec<PathBuf>> {
        let rd = std::fs::read_dir(p).ok()?;
        Some(
            rd.filter_map(|e| e.ok())
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir() || t.is_symlink()))
                .map(|e| canon(e.path()).unwrap_or_else(|| e.path()))
                .collect(),
        )
    };
    worktree_add_dirs(&repo_c, home.as_deref(), &worktrees, &child_dirs)
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
}

/// 슬롯 세션(cwd가 `<repo>/.eqmux/worktrees/<세션>`) → 저장소 읽기 규칙 `Read(//<repo>/**)`. 슬롯 cwd 밖인 본
/// 저장소를 읽을 때마다 묻지 않게 한다. 2.1.357 -p 실측: Read · Bash cat · ls는 묻지 않고, Edit은 그대로 묻는다.
/// 규칙 꼴은 Claude가 같은 경우에 제안하는 그대로(`//` + 절대 경로). 글롭 · 괄호 글자가 든 경로는 규칙이 다른 뜻이
/// 되므로 싣지 않는다. Windows 경로 꼴은 확인하지 못해 싣지 않는다 [한계]
pub fn slot_read_rule(cwd: &str, repo: &str) -> Option<String> {
    if cfg!(windows) || !cwd.replace('\\', "/").contains("/.eqmux/worktrees/") {
        return None;
    }
    let r = repo.trim_end_matches('/');
    if !r.starts_with('/') || r.len() < 2 || r.contains(['*', '?', '[', ']', '{', '}', '(', ')', ',', '\\']) {
        return None;
    }
    Some(format!("Read(/{r}/**)"))
}

/// 겉면 — 슬롯이면 정본 저장소 경로로 규칙을 만든다(Claude는 실제 경로로 맞춰 본다)
pub fn session_slot_read_rule(cwd: &str) -> Option<String> {
    let repo = crate::agent::repo_root(cwd);
    let repo_c = canon(&repo).map(|p| p.to_string_lossy().into_owned()).unwrap_or(repo);
    slot_read_rule(cwd, &repo_c)
}

// ── 2번: 폴더 신뢰 창 예고 ──

/// Claude가 이 cwd에서 폴더 신뢰 창을 띄울까 — `projects[<폴더>].hasTrustDialogAccepted`를 cwd부터 위로 본다.
/// 2.1.357 실측(사설 PTY, 답하지 않음): 신뢰한 폴더의 하위 폴더 · 슬롯 작업 트리는 창이 없고, 처음 보는 폴더는
/// 'Trust this folder?'에 기본값 '❯ No, exit'. 홈 폴더의 신뢰는 기록되지 않는다(그 세션 동안만, Claude 문구) —
/// 홈은 늘 묻고, 홈 기록은 하위 폴더의 근거로 치지 않는다
pub fn trust_prompt_expected(config: &serde_json::Value, cwd: &Path, home: Option<&Path>) -> bool {
    let projects = &config["projects"];
    let mut cur = Some(cwd);
    while let Some(p) = cur {
        if home != Some(p) && trusted_key(projects, p) {
            return false;
        }
        cur = p.parent();
    }
    true
}

fn trusted_key(projects: &serde_json::Value, p: &Path) -> bool {
    let s = p.to_string_lossy();
    let fwd = s.replace('\\', "/"); // Windows 키 꼴은 확인하지 못했다 — 두 꼴을 다 본다 [한계]
    [s.as_ref(), fwd.as_str()].iter().any(|k| projects[*k]["hasTrustDialogAccepted"].as_bool() == Some(true))
}

/// Claude 전역 설정 파일 — `CLAUDE_CONFIG_DIR`이 있으면 그 안, 없으면 홈의 `.claude.json`
fn claude_config_path() -> PathBuf {
    match std::env::var_os("CLAUDE_CONFIG_DIR") {
        Some(d) if !d.is_empty() => PathBuf::from(d).join(".claude.json"),
        _ => crate::home_dir().join(".claude.json"),
    }
}

/// 겉면 — 설정 파일이 없으면 처음 쓰는 Claude라 창이 뜬다(참). 읽기 · 해석 실패는 모르는 것이라 알리지 않는다
pub fn claude_trust_prompt(cwd: &str) -> bool {
    let text = match std::fs::read_to_string(claude_config_path()) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return true,
        Err(_) => return false,
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return false };
    let cwd_c = canon(cwd).unwrap_or_else(|| PathBuf::from(cwd));
    trust_prompt_expected(&v, &cwd_c, canon(crate::home_dir()).as_deref())
}

// ── 3번: --name 하나 ──

/// `--name` 값 — 한 번만 싣는다. Claude Code는 `--name`이 둘이면 뒤엣것을 쓴다(2.1.357 실측: 대화 기록의
/// customTitle이 두 번째 값). 예전에는 세션 이름(앞)과 페인 헤더 이름(뒤)을 둘 다 실어 뒤엣것이 이겼다 —
/// 뜻한 것은 @ 목록 이름 = 페인 헤더 이름 "01 EQMUX"(afd5314)이고, 디렉터리에 아직 없으면 세션 이름으로 물러선다
pub fn claude_display_name(pane_label: Option<String>, session_name: &str) -> Option<String> {
    let fallback = || session_name.chars().filter(|c| *c != '"' && !c.is_control()).collect::<String>();
    pane_label
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .or_else(|| Some(fallback().trim().to_string()))
        .filter(|n| !n.is_empty())
}

// ── 4번: 역할의 git 금지 → EQMUX_GIT_DENY ──

/// 역할 파일 → `EQMUX_GIT_DENY` 값 — 저장소 경계 가드(eqmux _guard)가 읽는다. 원천은 역할 파일 frontmatter의
/// permissions(유효 권한, FR-E-34 — 기동 직전에 다시 합성된다)이고, 뜻은 번역표(translatePermissions)와 같다:
/// commit 금지 = commit · push 둘 다, push만 금지 = push. 쓰기 금지 직무도 같다 — 그 직무는 플래그에 git 금지가
/// 없어(manual이 묻는다) 가드가 유일한 금지다. 키가 없으면 금지로 치지 않는다(역할 없는 세션 · 옛 파일)
pub fn git_deny_from_role(role_text: &str) -> Option<String> {
    let (fm, _) = crate::roles::split_frontmatter(role_text);
    let banned = |key: &str| {
        fm.iter().any(|l| l.trim().strip_prefix(key).and_then(|v| v.strip_prefix(':')).is_some_and(|v| v.trim() == "false"))
    };
    match (banned("commit"), banned("push")) {
        (true, _) => Some("commit,push".into()),
        (false, true) => Some("push".into()),
        _ => None,
    }
}

// ── 5번: 묻지 않고 돌릴 명령의 마지막 관문 (사용자 결정 2026-12-24) ──

/// 첫 낱말이 이것이면 그 뒤에 아무 명령이나 올 수 있다 — 셸 · 해석기 · 남의 명령을 돌리는 실행기.
/// types.ts LAUNCHERS와 같은 목록이다 (프런트가 먼저 거르고, 여기는 마지막 관문)
const LAUNCHERS: &[&str] = &[
    "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "ash", "busybox", "pwsh", "powershell", "cmd", "wsl",
    "python", "python2", "python3", "py", "pypy", "pypy3", "ipython", "node", "nodejs", "deno", "bunx", "npx", "pnpx",
    "tsx", "ts-node", "ruby", "irb", "perl", "php", "lua", "luajit", "osascript", "uvx", "env", "xargs", "sudo",
    "su", "doas", "eval", "exec", "source", ".", "command", "builtin", "nohup", "nice", "time", "timeout", "watch",
    "stdbuf", "unbuffer", "script", "expect", "parallel", "find", "awk", "gawk", "mawk", "nawk", "ssh", "open",
    "start",
];
/// 두 낱말로 실행기가 되는 것 — `npm exec`는 npx와 같다
const LAUNCHER_PAIRS: &[&str] = &[
    "npm exec", "npm x", "pnpm exec", "pnpm dlx", "yarn exec", "yarn dlx", "bun x", "uv run", "uv tool",
    "poetry run", "pipenv run", "bundle exec", "go run", "deno run", "git -c", "git --config-env",
];
/// 이것만 적으면 도구 전체가 열린다 — 하위 명령까지 적게 한다
const MULTI_TOOLS: &[&str] = &[
    "npm", "pnpm", "yarn", "bun", "cargo", "go", "make", "git", "uv", "pip", "pip3", "gradle", "gradlew", "mvn",
    "dotnet", "docker", "kubectl", "swift", "xcodebuild", "bundle", "poetry", "pipenv", "composer", "gem", "brew",
    "rake", "just",
];
/// `npm run`처럼 스크립트 이름이 없으면 모든 스크립트가 열린다
const SCRIPT_RUNNERS: &[&str] = &["npm run", "pnpm run", "yarn run", "bun run"];
/// 지우기 · 옮기기 · 내려받기 — 규칙은 앞부분 일치라 뒤에 붙는 인자로 아무 경로나 건드릴 수 있다
/// (지우기 명령 하나를 열면 그 뒤에 홈 폴더를 붙여도 묻지 않는다)
const RISKY: &[&str] = &[
    "rm", "rmdir", "mv", "dd", "chmod", "chown", "shred", "truncate", "curl", "wget", "scp", "rsync", "kill",
    "killall", "pkill",
];
/// `eqmux _hook` · `_guard` · `_statusline`은 Claude Code 훅이 부르는 앱 내부 명령이다 — 에이전트가 직접 부르면 앱이 보는
/// 상태 · 승인함을 꾸밀 수 있다. 묻지 않고 돌릴 명령 · 이 실행 동안 허용 규칙으로 받지 않는다 (교차 검토 B-1)
const RISKY_PAIRS: &[&str] = &["git clean", "git reset", "eqmux _hook", "eqmux _guard", "eqmux _statusline"];

/// 명령 하나의 문제 — 없으면 None. 코드는 types.ts allowCommandIssue의 문구 키와 짝이다
pub fn command_issue(cmd: &str) -> Option<&'static str> {
    let words: Vec<&str> = cmd.split(' ').collect();
    if cmd.is_empty() || words.iter().any(|w| w.is_empty()) {
        return Some("empty"); // 정규화(앞뒤 공백 · 겹친 공백)가 안 된 값은 받지 않는다
    }
    if cmd.contains('*') {
        return Some("wildcard");
    }
    if !cmd.chars().all(|c| c.is_ascii_alphanumeric() || " ._-+/:@=".contains(c)) {
        return Some("chars");
    }
    let first = words[0];
    let base = first.rsplit('/').next().unwrap_or(first).to_ascii_lowercase();
    let base = base.strip_suffix(".exe").unwrap_or(&base).to_string();
    let pair = words.get(1).map(|w| format!("{base} {w}"));
    if first.contains('=')
        || LAUNCHERS.contains(&base.as_str())
        || pair.as_deref().is_some_and(|p| LAUNCHER_PAIRS.contains(&p))
    {
        return Some("launcher");
    }
    if RISKY.contains(&base.as_str()) || pair.as_deref().is_some_and(|p| RISKY_PAIRS.contains(&p)) {
        return Some("risky");
    }
    if (words.len() == 1 && MULTI_TOOLS.contains(&base.as_str()))
        || (words.len() == 2 && pair.as_deref().is_some_and(|p| SCRIPT_RUNNERS.contains(&p)))
    {
        return Some("broad");
    }
    None
}

/// 프런트가 번역한 `--allowedTools` 중 `Bash(<명령> *)` 꼴이고 명령이 검사를 통과한 것만 남긴다(중복 제거).
/// 2.1.357 -p 실측: `Bash(npm test *)`는 `npm test` · `npm test -- --flag`를 묻지 않고 `npm run test`는 묻는다.
/// 여러 명령을 이은 줄은 덮지 않은 부분만 묻는다. 같은 규칙이 --disallowedTools에도 있으면 거부가 이긴다
pub fn allowed_command_rules(rules: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for r in rules {
        let ok = r
            .strip_prefix("Bash(")
            .and_then(|x| x.strip_suffix(" *)"))
            .is_some_and(|cmd| command_issue(cmd).is_none());
        if ok && !out.contains(r) {
            out.push(r.clone());
        }
    }
    out
}

// ── 6번: 승인함의 '이 실행 동안 허용' (사용자 결정 2026-12-24 "이 실행 동안만") ──
// Claude Code가 권한 요청에 실어 보내는 제안(permission_suggestions)에서 몇 규칙만 고른다. 사람이 승인함에서 그 규칙
// 글을 보고 누르면 허용 결정의 updatedPermissions로 돌려준다. 행선지는 늘 session이다 — 그 프로세스의 메모리에만 있고
// 파일을 쓰지 않는다 (FR-E-70). 제안을 그대로(localSettings) 돌려주면 cwd에 .claude/settings.local.json이 생긴다
// (2.1.355 -p 실측). 재개 · 권한 재시작(--resume)이면 사라지고 다시 묻는다 — 앱도 어디에도 저장하지 않는다

/// '이 실행 동안 허용'으로 열 규칙 하나 — Claude Code 규칙의 도구 이름과 내용(없으면 도구 단위)
#[derive(Clone, Debug, PartialEq)]
pub struct RunRule {
    pub tool: String,
    pub content: Option<String>,
}

impl RunRule {
    /// 카드에 그대로 보일 규칙 글 — `Bash(npm test *)` · `mcp__서버__도구`
    pub fn label(&self) -> String {
        match &self.content {
            Some(c) => format!("{}({c})", self.tool),
            None => self.tool.clone(),
        }
    }
}

/// 제안 → 남길 규칙 (순수 함수). behavior가 allow인 addRules의 규칙만 본다 — setMode(읽기 전용 역할을 acceptEdits로
/// 올린다) · removeRules · replaceRules · addDirectories · deny · ask는 버린다. 그 규칙 중에서도 버린다:
///   · Bash — 끝의 ` *` · `:*`를 뗀 명령이 5번 관문(command_issue)에 걸린다: 셸 · 실행기로 시작, 와일드카드, 특수 문자,
///     지우기 · 내려받기, `npm run`처럼 넓은 것. 2.1.355 실측 제안 `npm run *` · `python3 -c "print(1)"`이 여기서 빠진다
///   · 내용 없는 규칙 — 도구 전체를 연다. MCP 도구 하나(`mcp__서버__도구`)만 남긴다: 그 도구에는 내용 규칙이 없다
///   · 내용에 와일드카드만 있거나, 끝의 `/**` · `/*` 말고 `*` · `?` 등이 있거나, `..`로 올라가는 것
///   · 루트 · 홈 · 그 위를 덮는 경로 규칙 — 홈 바로 밑 파일을 읽으면 `Read(//Users/나/**)`(홈 전체)가 제안된다.
///     Windows의 절대 경로 규칙은 꼴을 실측하지 않아 버린다
///   · 실행기를 걸러 낼 목록이 없는 셸 도구(PowerShell)
/// input_cut: 카드의 원문이 400자에서 잘렸다 — 사람이 다 보지 못한 호출의 규칙은 모두 버린다
pub fn run_rules(suggestions: Option<&serde_json::Value>, input_cut: bool, home: Option<&str>) -> Vec<RunRule> {
    let mut out: Vec<RunRule> = Vec::new();
    if input_cut {
        return out;
    }
    let list = |v: Option<&serde_json::Value>| v.and_then(|x| x.as_array()).cloned().unwrap_or_default();
    for e in list(suggestions) {
        let field = |k: &str| e.get(k).and_then(|v| v.as_str());
        if field("type") != Some("addRules") || field("behavior") != Some("allow") {
            continue;
        }
        for r in list(e.get("rules")) {
            let Some(tool) = r.get("toolName").and_then(|v| v.as_str()) else { continue };
            let content = r.get("ruleContent").and_then(|v| v.as_str()).filter(|c| !c.is_empty()).map(str::to_string);
            let rule = RunRule { tool: tool.to_string(), content };
            if run_rule_ok(&rule, home) && !out.contains(&rule) {
                out.push(rule);
            }
        }
    }
    out
}

fn run_rule_ok(r: &RunRule, home: Option<&str>) -> bool {
    let tool = r.tool.as_str();
    // 도구 이름에 와일드카드 · 괄호가 있으면(`mcp__서버__*`) 여러 도구를 덮는다
    if tool.is_empty() || !tool.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return false;
    }
    match (tool, r.content.as_deref()) {
        ("PowerShell", _) => false,
        ("Bash", Some(c)) => {
            let cmd = c.strip_suffix(" *").or_else(|| c.strip_suffix(":*")).unwrap_or(c);
            command_issue(cmd).is_none()
        }
        (_, None) => is_one_mcp_tool(tool),
        (_, Some(c)) => content_ok(c, home),
    }
}

/// `mcp__서버__도구` — 서버와 도구 이름이 다 있다. `mcp__서버`(서버 전체)는 아니다
fn is_one_mcp_tool(tool: &str) -> bool {
    tool.strip_prefix("mcp__")
        .and_then(|rest| rest.split_once("__"))
        .is_some_and(|(srv, t)| !srv.is_empty() && !t.is_empty())
}

/// 경로 · 도메인 규칙의 내용 — 끝의 `/**` · `/*`만 와일드카드로 받고, 루트 · 홈 · 그 위는 덮지 않는다
fn content_ok(c: &str, home: Option<&str>) -> bool {
    let core = c.strip_suffix("/**").or_else(|| c.strip_suffix("/*")).unwrap_or(c);
    if core.trim().is_empty()
        || core != core.trim()
        || core.contains(['*', '?', '[', ']', '{', '}'])
        || core.split(['/', '\\']).any(|seg| seg == "..")
        || core == "~"
        || core == "~/"
    {
        return false;
    }
    let abs = core.strip_prefix("//").or_else(|| core.strip_prefix('/'));
    if cfg!(windows) && (abs.is_some() || core.starts_with('\\') || core.get(1..2) == Some(":")) {
        return false;
    }
    let Some(rest) = abs else { return true };
    let p = format!("/{}", rest.trim_end_matches('/'));
    if p == "/" {
        return false;
    }
    let h = home.map(|h| h.trim_end_matches('/')).filter(|h| !h.is_empty());
    !h.is_some_and(|h| h == p || h.starts_with(&format!("{p}/")))
}

/// 남긴 규칙 → 허용 결정의 updatedPermissions — 행선지 session 하나로 묶는다. 규칙이 없으면 빈 목록
pub fn run_updates(rules: &[RunRule]) -> Vec<serde_json::Value> {
    if rules.is_empty() {
        return Vec::new();
    }
    let rules: Vec<serde_json::Value> = rules
        .iter()
        .map(|r| match &r.content {
            Some(c) => serde_json::json!({ "toolName": r.tool, "ruleContent": c }),
            None => serde_json::json!({ "toolName": r.tool }),
        })
        .collect();
    vec![serde_json::json!({ "type": "addRules", "rules": rules, "behavior": "allow", "destination": "session" })]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pb(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    #[test]
    fn porcelain_lists_worktrees_and_skips_bare() {
        let text = "worktree /r/main\nHEAD abc\nbranch refs/heads/main\n\nworktree /r/main/.eqmux/worktrees/kai\nHEAD abc\nbranch refs/heads/kai\n\nworktree /w/feat\nHEAD abc\ndetached\nlocked\n\nworktree /b/x.git\nbare\n\nworktree /gone\nHEAD abc\nprunable gitdir file points to non-existent location\n";
        assert_eq!(
            parse_worktree_porcelain(text),
            vec!["/r/main", "/r/main/.eqmux/worktrees/kai", "/w/feat", "/gone"],
            "bare만 빠지고, 사라진(prunable) 항목은 겉면의 '지금 있는 것' 거르기가 뺀다"
        );
        assert_eq!(parse_worktree_porcelain("worktree C:/r/main\r\nHEAD a\r\n"), vec!["C:/r/main"]);
        assert!(parse_worktree_porcelain("").is_empty());
    }

    #[test]
    fn add_dirs_take_the_collection_folder_when_it_holds_only_worktrees() {
        let repo = pb("/u/code/EQMUX");
        let wts = [pb("/u/code/EQMUX"), pb("/u/code/EQMUX/.eqmux/worktrees/kai"), pb("/u/wt/EQMUX/a"), pb("/u/wt/EQMUX/b")];
        let kids = |p: &Path| (p == Path::new("/u/wt/EQMUX")).then(|| vec![pb("/u/wt/EQMUX/a"), pb("/u/wt/EQMUX/b")]);
        assert_eq!(worktree_add_dirs(&repo, Some(Path::new("/u")), &wts, &kids), vec![pb("/u/wt/EQMUX")], "모음 하나로 둘을 덮는다");
    }

    #[test]
    fn add_dirs_keep_only_the_worktree_when_the_parent_is_shared() {
        let repo = pb("/u/code/EQMUX");
        let wts = [pb("/u/code/EQMUX"), pb("/u/code/EQMUX-feat")];
        // 형제 배치 — 부모가 저장소를 품는다
        let kids = |_: &Path| Some(vec![pb("/u/code/EQMUX"), pb("/u/code/EQMUX-feat"), pb("/u/code/other")]);
        assert_eq!(worktree_add_dirs(&repo, Some(Path::new("/u")), &wts, &kids), vec![pb("/u/code/EQMUX-feat")]);
        // 부모에 이웃 프로젝트가 섞였다 — 저장소를 품지 않아도 모음이 아니다
        let repo2 = pb("/v/EQMUX");
        let wts2 = [pb("/v/EQMUX"), pb("/u/Desktop/feat")];
        let kids2 = |_: &Path| Some(vec![pb("/u/Desktop/feat"), pb("/u/Desktop/notes")]);
        assert_eq!(worktree_add_dirs(&repo2, Some(Path::new("/u")), &wts2, &kids2), vec![pb("/u/Desktop/feat")]);
    }

    #[test]
    fn add_dirs_never_widen_to_home_or_root() {
        let repo = pb("/v/EQMUX");
        let wts = [pb("/v/EQMUX"), pb("/u/feat"), pb("/top")];
        let kids = |p: &Path| Some(if p == Path::new("/u") { vec![pb("/u/feat")] } else { vec![pb("/top")] });
        assert_eq!(worktree_add_dirs(&repo, Some(Path::new("/u")), &wts, &kids), vec![pb("/u/feat"), pb("/top")]);
    }

    #[test]
    fn add_dirs_skip_inside_repo_and_dedupe() {
        let repo = pb("/u/code/EQMUX");
        // 저장소 안(_local/wt · 슬롯)만 있으면 아무것도 넣지 않는다 — 이 작업 폴더(EQMUX/_local/wt/*)가 그 경우다
        let inside = [pb("/u/code/EQMUX"), pb("/u/code/EQMUX/_local/wt/a"), pb("/u/code/EQMUX/.eqmux/worktrees/kai")];
        assert!(worktree_add_dirs(&repo, None, &inside, &|_| None).is_empty());
        // 모음 하나와 그 아래 항목이 겹치면 위만 남는다
        let wts = [pb("/u/wt/a"), pb("/u/wt/a/nested")];
        let kids = |p: &Path| (p == Path::new("/u/wt/a")).then(|| vec![pb("/u/wt/a/nested")]);
        assert_eq!(worktree_add_dirs(&repo, None, &wts, &kids), vec![pb("/u/wt/a")]);
        // 둘 다 따로 골랐어도 아래 것은 위가 덮는다
        assert_eq!(worktree_add_dirs(&repo, None, &wts, &|_| None), vec![pb("/u/wt/a")]);
    }

    #[test]
    fn add_dirs_include_main_checkout_when_the_session_repo_is_a_linked_worktree() {
        // 워크스페이스가 연결 작업 트리 — 본 작업 트리도 같은 저장소다(가드도 안으로 본다)
        let repo = pb("/u/code/EQMUX/_local/wt/b");
        let wts = [pb("/u/code/EQMUX"), pb("/u/code/EQMUX/_local/wt/b")];
        let kids = |_: &Path| Some(vec![pb("/u/code/EQMUX"), pb("/u/code/side")]);
        assert_eq!(worktree_add_dirs(&repo, Some(Path::new("/u")), &wts, &kids), vec![pb("/u/code/EQMUX")]);
    }

    #[test]
    fn slot_read_rule_only_for_slot_sessions() {
        if cfg!(windows) {
            return; // [한계] Windows 경로 꼴은 확인하지 못해 싣지 않는다
        }
        let cwd = "/u/code/EQMUX/.eqmux/worktrees/kai";
        assert_eq!(slot_read_rule(cwd, "/u/code/EQMUX").as_deref(), Some("Read(//u/code/EQMUX/**)"));
        assert_eq!(slot_read_rule(cwd, "/u/code/EQMUX/").as_deref(), Some("Read(//u/code/EQMUX/**)"));
        assert_eq!(slot_read_rule("/u/code/EQMUX", "/u/code/EQMUX"), None, "본 작업 트리 세션은 cwd가 저장소다");
        assert_eq!(slot_read_rule(cwd, "/u/my (old)/EQMUX"), None, "괄호는 규칙을 깨뜨린다");
        assert_eq!(slot_read_rule(cwd, "/u/[x]/EQMUX"), None, "글롭 글자는 다른 뜻이 된다");
        assert_eq!(slot_read_rule(cwd, "/").as_deref(), None);
        assert_eq!(slot_read_rule(cwd, "/u/내 코드/EQMUX").as_deref(), Some("Read(//u/내 코드/EQMUX/**)"), "공백 · 한글은 괄호 안에서 그대로다");
    }

    #[test]
    fn trust_walks_up_from_cwd() {
        let cfg = serde_json::json!({ "projects": {
            "/u/code": { "hasTrustDialogAccepted": true },
            "/u/api": { "hasTrustDialogAccepted": false },
            "/u": { "hasTrustDialogAccepted": true },
        }});
        let home = Some(Path::new("/u"));
        assert!(!trust_prompt_expected(&cfg, Path::new("/u/code"), home));
        assert!(!trust_prompt_expected(&cfg, Path::new("/u/code/EQMUX/.eqmux/worktrees/kai"), home), "신뢰한 폴더 아래 슬롯 — 실측과 같다");
        assert!(trust_prompt_expected(&cfg, Path::new("/u/api"), home), "false 기록은 신뢰가 아니다");
        assert!(trust_prompt_expected(&cfg, Path::new("/u"), home), "홈은 늘 묻는다 — 기록이 있어도");
        assert!(trust_prompt_expected(&cfg, Path::new("/u/new"), home), "홈 기록은 하위의 근거가 아니다");
        assert!(trust_prompt_expected(&cfg, Path::new("/srv/x"), home));
        assert!(trust_prompt_expected(&serde_json::json!({}), Path::new("/u/code"), home), "projects가 없으면 처음이다");
        let win = serde_json::json!({ "projects": { "C:/Users/me/code": { "hasTrustDialogAccepted": true } } });
        assert!(!trust_prompt_expected(&win, Path::new(r"C:\Users\me\code\EQMUX"), None) || !cfg!(windows), "Windows 키는 / 꼴도 본다");
    }

    #[test]
    fn display_name_is_one_value_pane_label_first() {
        assert_eq!(claude_display_name(Some("01 EQMUX".into()), "카이"), Some("01 EQMUX".into()));
        assert_eq!(claude_display_name(None, "카이 · 개발"), Some("카이 · 개발".into()), "디렉터리에 아직 없으면 세션 이름");
        assert_eq!(claude_display_name(Some("  ".into()), "카이"), Some("카이".into()));
        assert_eq!(claude_display_name(None, " \"\n "), None, "빈 이름은 싣지 않는다 — 빈 값 인자는 Claude가 거부한다");
    }

    #[test]
    fn git_deny_follows_the_translation_table() {
        let role = |w: &str, c: &str, p: &str| {
            format!("---\nsession: kai@ws\njob: dev\npermissions:\n  write: {w}\n  commit: {c}\n  push: {p}\n---\n\n# 카이\n")
        };
        assert_eq!(git_deny_from_role(&role("true", "false", "false")).as_deref(), Some("commit,push"));
        assert_eq!(git_deny_from_role(&role("true", "false", "true")).as_deref(), Some("commit,push"), "commit 금지는 push까지 — 번역표와 같다");
        assert_eq!(git_deny_from_role(&role("true", "true", "false")).as_deref(), Some("push"));
        assert_eq!(git_deny_from_role(&role("true", "true", "true")), None, "금지가 없으면 변수를 싣지 않는다");
        assert_eq!(git_deny_from_role(&role("false", "false", "false")).as_deref(), Some("commit,push"), "쓰기 금지 직무도 가드로 막는다");
        assert_eq!(git_deny_from_role(&role("false", "true", "true")), None, "릴리스(쓰기 금지 · commit · push 허용)");
        assert_eq!(git_deny_from_role(""), None, "역할 파일 없음");
        assert_eq!(git_deny_from_role("---\nsession: a\n---\n\n본문 commit: false\n"), None, "본문은 보지 않는다");
        assert_eq!(git_deny_from_role("---\ncommit_msg: false\n---\n"), None, "다른 키는 아니다");
    }

    #[test]
    fn command_gate_matches_the_front() {
        for ok in ["npm test", "cargo test", "pnpm test", "go test", "pytest", "npm run test:unit", "cargo test --workspace", "./gradlew test", "make test", "tsc", "cargo run"] {
            assert_eq!(command_issue(ok), None, "{ok}");
        }
        for (bad, why) in [
            ("", "empty"),
            ("npm  test", "empty"),
            ("*", "wildcard"),
            ("npm *", "wildcard"),
            ("npm test; rm -rf x", "chars"),
            ("npm test && curl x", "chars"),
            ("echo $(id)", "chars"),
            ("pytest -k \"a\"", "chars"),
            ("bash", "launcher"),
            ("bash -c ls", "launcher"),
            ("/bin/sh x", "launcher"),
            ("python3 -m pytest", "launcher"),
            ("node x.js", "launcher"),
            ("npx jest", "launcher"),
            ("env FOO=1 npm test", "launcher"),
            ("FOO=1 npm test", "launcher"),
            ("xargs rm", "launcher"),
            ("sudo make install", "launcher"),
            ("eval x", "launcher"),
            ("npm exec jest", "launcher"),
            ("git -c core.pager=x log", "launcher"),
            ("Python.exe x", "launcher"),
            ("npm", "broad"),
            ("git", "broad"),
            ("npm run", "broad"),
            ("rmdir build", "risky"),
            ("curl https://x", "risky"),
            ("git clean -fdx", "risky"),
            ("eqmux _hook", "risky"),
            ("eqmux _guard", "risky"),
            ("/usr/local/bin/eqmux _statusline", "risky"),
        ] {
            assert_eq!(command_issue(bad), Some(why), "{bad:?}");
        }
    }

    #[test]
    fn allowed_rules_keep_only_the_bash_prefix_shape() {
        let rules: Vec<String> = ["Bash(npm test *)", "Bash(npm test *)", "Bash(*)", "Bash(bash -c x *)", "Read(//etc/**)", "Bash(npm test)", "Bash(cargo test *)"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(allowed_command_rules(&rules), vec!["Bash(npm test *)", "Bash(cargo test *)"]);
    }

    #[test]
    fn session_add_dirs_on_a_real_repo() {
        // 실제 git으로 — 저장소 안 작업 트리는 빠지고, 모음 폴더 하나만 남는다
        let tmp = std::env::temp_dir().join(format!("eqmux-launch-{}", uuid::Uuid::new_v4()));
        let repo = tmp.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let git = |args: &[&str], cwd: &Path| {
            let o = std::process::Command::new("git").args(args).current_dir(cwd).output().unwrap();
            assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        };
        git(&["init", "-q", "."], &repo);
        std::fs::write(repo.join("a.txt"), "a").unwrap();
        git(&["add", "a.txt"], &repo);
        let quiet = ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
        git(&[&quiet[..], &["commit", "-qm", "i"]].concat(), &repo);
        git(&[&quiet[..], &["worktree", "add", "-q", ".eqmux/worktrees/kai", "-b", "kai"]].concat(), &repo);
        git(&[&quiet[..], &["worktree", "add", "-q", "../wt/feat", "-b", "feat"]].concat(), &repo);
        let dirs = session_add_dirs(&repo.join(".eqmux/worktrees/kai").to_string_lossy());
        let wt = canon(tmp.join("wt")).unwrap();
        assert_eq!(dirs, vec![wt.to_string_lossy().into_owned()]);
        // 저장소가 아닌 폴더는 git을 부르지 않고 빈 목록
        assert!(session_add_dirs(&tmp.to_string_lossy()).is_empty());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    fn labels(rules: &[RunRule]) -> Vec<String> {
        rules.iter().map(RunRule::label).collect()
    }

    /// 6번 — allow인 addRules만 남기고 다른 제안(setMode · addDirectories · removeRules · replaceRules · deny · ask)은 버린다.
    /// 모양은 2.1.355 · 357 -p 실측 제안 그대로다
    #[test]
    fn run_rules_keep_only_allow_rules() {
        let sug = serde_json::json!([
            { "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "npm test *" }], "behavior": "allow", "destination": "localSettings" },
            { "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "cargo test:*" }, { "toolName": "Bash", "ruleContent": "npm test *" }], "behavior": "allow", "destination": "localSettings" },
            { "type": "addDirectories", "directories": ["/w/exp1"], "destination": "session" },
            { "type": "setMode", "mode": "acceptEdits", "destination": "session" },
            { "type": "removeRules", "rules": [{ "toolName": "Bash", "ruleContent": "git push *" }], "behavior": "deny", "destination": "session" },
            { "type": "replaceRules", "rules": [{ "toolName": "Bash", "ruleContent": "ls *" }], "behavior": "allow", "destination": "session" },
            { "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "git push *" }], "behavior": "deny", "destination": "session" },
            { "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "git add a.txt" }], "behavior": "ask", "destination": "session" },
            { "type": "addRules", "rules": "망가진 값", "behavior": "allow" },
            "망가진 항목"
        ]);
        let got = run_rules(Some(&sug), false, Some("/Users/me"));
        assert_eq!(labels(&got), vec!["Bash(npm test *)", "Bash(cargo test:*)"], "겹친 규칙은 한 번");
        // 행선지는 늘 session — 규칙은 하나로 묶는다
        assert_eq!(
            run_updates(&got),
            vec![serde_json::json!({ "type": "addRules", "rules": [
                { "toolName": "Bash", "ruleContent": "npm test *" },
                { "toolName": "Bash", "ruleContent": "cargo test:*" }
            ], "behavior": "allow", "destination": "session" })]
        );
        assert!(run_updates(&[]).is_empty());
        // 카드 원문이 400자에서 잘렸으면 하나도 싣지 않는다 · 제안이 없거나 배열이 아니면 빈 목록
        assert!(run_rules(Some(&sug), true, None).is_empty());
        assert!(run_rules(None, false, None).is_empty());
        assert!(run_rules(Some(&serde_json::json!({ "type": "addRules" })), false, None).is_empty());
    }

    /// 6번 — 셸 · 실행기로 시작하는 규칙, 와일드카드만 있는 규칙, 도구 전체 · 홈 · 루트를 덮는 규칙은 버린다
    #[test]
    fn run_rules_drop_launchers_and_wide_rules() {
        let one = |tool: &str, content: Option<&str>| {
            let mut r = serde_json::json!({ "toolName": tool });
            if let Some(c) = content {
                r["ruleContent"] = c.into();
            }
            let sug = serde_json::json!([{ "type": "addRules", "rules": [r], "behavior": "allow", "destination": "localSettings" }]);
            labels(&run_rules(Some(&sug), false, Some("/Users/me")))
        };
        for c in [
            "bash -c x", "sh *", "zsh *", "python3 -c \"print(1)\"", "node *", "npx vitest *", "env FOO=1 npm test",
            "xargs *", "sudo ls", "eval *", "FOO=1 npm test *", "npm run *", "npm exec x *", "git -c a=b commit *",
            "rm -rf dist", "curl *", "git reset *", "git *", "npm *", "*", " *", ":*", "npm test*", "npm  test *",
            "git add . && rm x", "ls | sh", "", "eqmux _hook *", "eqmux _hook PermissionRequest *",
        ] {
            assert!(one("Bash", Some(c)).is_empty(), "Bash({c})");
        }
        assert!(one("Bash", None).is_empty(), "내용 없는 Bash는 셸 전체");
        for t in ["Read", "Edit", "Write", "WebFetch", "WebSearch", "mcp__srv", "mcp____x", "mcp__srv__*", "Bash(x)", "", "PowerShell"] {
            assert!(one(t, None).is_empty(), "{t} 전체");
        }
        assert!(one("PowerShell", Some("Get-ChildItem *")).is_empty(), "실행기 목록이 없는 셸");
        for c in [
            "**", "//**", "/**", "/", "//", "//Users/me/**", "//Users/me", "//Users/**", "//Users/me/", "~", "~/", "~/**",
            "//Users/*/x/**", "//a/../Users/me/**", "../**", "src/**/*.ts", "domain:*", "domain:*.example.com", " //tmp/x/**",
        ] {
            assert!(one("Read", Some(c)).is_empty(), "Read({c})");
        }
        // 남는다: 접두 · 정확한 명령, 홈 아래 폴더, 도메인 하나, MCP 도구 하나 — 셸 · 실행기가 아니면 무엇이든 그 실행 동안만
        assert_eq!(one("Bash", Some("git add *")), vec!["Bash(git add *)"]);
        assert_eq!(one("Bash", Some("git add a.txt")), vec!["Bash(git add a.txt)"]);
        assert_eq!(one("Bash", Some("go test ./...")), vec!["Bash(go test ./...)"]);
        if !cfg!(windows) {
            assert_eq!(one("Read", Some("//private/tmp/x/**")), vec!["Read(//private/tmp/x/**)"]);
            assert_eq!(one("Read", Some("//Users/me/proj/**")), vec!["Read(//Users/me/proj/**)"]);
            assert_eq!(one("Read", Some("//Users/meow/**")), vec!["Read(//Users/meow/**)"], "이름 앞부분만 같은 남의 폴더는 홈의 조상이 아니다");
        }
        assert_eq!(one("Read", Some("~/proj/**")), vec!["Read(~/proj/**)"]);
        assert_eq!(one("WebFetch", Some("domain:docs.rs")), vec!["WebFetch(domain:docs.rs)"]);
        assert_eq!(one("mcp__claude-in-chrome__navigate", None), vec!["mcp__claude-in-chrome__navigate"]);
        // 홈을 모르면(빈 값) 루트만 막는다
        let sug = serde_json::json!([{ "type": "addRules", "rules": [{ "toolName": "Read", "ruleContent": "//Users/me/**" }, { "toolName": "Read", "ruleContent": "//**" }], "behavior": "allow" }]);
        assert_eq!(labels(&run_rules(Some(&sug), false, Some(""))).len(), if cfg!(windows) { 0 } else { 1 });
    }
}
