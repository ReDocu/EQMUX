// 통합 관리 폴더 — EQMUX 전체(모든 워크스페이스)가 함께 보는 고정 폴더 하나.
// 양식지 원본(forms/)과 참고문헌(references/)을 한곳에 두고 앱 바 [통합] 팝업에서 관리한다.
// 위치는 `~/.eqmux/shared`로 고정한다 — 앱 데이터 폴더는 옛 버전(0.4.x 이하)이 비울 수 있어
// 사람이 쓴 문서를 두지 않는다. 처음 열 때만 뼈대를 만들고, 있는 파일은 절대 덮어쓰지 않는다.

use std::fs;
use std::path::{Path, PathBuf};

const README: &str = "# EQMUX 통합 관리 폴더

모든 워크스페이스가 함께 쓰는 폴더입니다. 앱 바의 [통합] 메뉴에서 열고 고칩니다.

- `forms/` — 양식지 원본 (보고서 · 회의록 · 기획서 양식 …). 문서를 만들 때 여기 양식을 따릅니다
- `references/` — 참고문헌. `references.md`에 한 줄에 한 항목씩 모으고, 원문 파일도 이 폴더에 둡니다
- `style.md` — 표기 규칙 (용어 · 번호 · 인용 형식)

EQMUX는 이 폴더를 처음 한 번 만들 뿐, 안의 파일을 스스로 고치지 않습니다.
";

const STYLE: &str = "# 표기 규칙

- 용어:
- 제목 번호:
- 인용 형식: [저자, 연도] — 목록은 references/references.md
";

const REFERENCES: &str = "# 참고문헌

<!-- 한 줄에 한 항목: - 저자 (연도). 제목. 출처. 링크 -->
";

const FORM_SAMPLE: &str = "# 보고서 양식

## 개요

## 내용

## 결론

## 참고문헌
";

/// 통합 관리 폴더의 고정 위치
pub fn dir_in(home: &Path) -> PathBuf {
    home.join(".eqmux").join("shared")
}

/// 폴더가 없으면 뼈대를 만든다. 폴더가 이미 있으면 빠진 하위 폴더만 채우고 파일은 건드리지 않는다
/// (사람이 지운 예시 파일을 되살리지 않는다)
pub fn ensure(dir: &Path) -> Result<(), String> {
    let fresh = !dir.exists();
    fs::create_dir_all(dir.join("forms")).map_err(|e| e.to_string())?;
    fs::create_dir_all(dir.join("references")).map_err(|e| e.to_string())?;
    if fresh {
        for (rel, body) in [
            ("README.md", README),
            ("style.md", STYLE),
            ("references/references.md", REFERENCES),
            ("forms/report.md", FORM_SAMPLE),
        ] {
            let p = dir.join(rel);
            if !p.exists() {
                fs::write(&p, body).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

/// 통합 관리 폴더 경로 — 처음 부를 때 뼈대를 만든다
#[tauri::command]
pub fn shared_dir() -> Result<String, String> {
    let dir = dir_in(&crate::home_dir());
    ensure(&dir)?;
    Ok(dir.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("eqmux-shared-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn seeds_skeleton_when_fresh() {
        let home = tmp("fresh");
        let dir = dir_in(&home);
        ensure(&dir).unwrap();
        assert!(dir.join("forms").is_dir());
        assert!(dir.join("references").is_dir());
        assert!(dir.join("README.md").is_file());
        assert!(dir.join("style.md").is_file());
        assert!(dir.join("references/references.md").is_file());
        assert!(dir.join("forms/report.md").is_file());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn keeps_existing_and_does_not_revive_deleted() {
        let home = tmp("keep");
        let dir = dir_in(&home);
        ensure(&dir).unwrap();
        fs::write(dir.join("README.md"), "내 메모").unwrap();
        fs::remove_file(dir.join("forms/report.md")).unwrap();
        fs::remove_dir_all(dir.join("references")).unwrap();
        ensure(&dir).unwrap();
        assert_eq!(fs::read_to_string(dir.join("README.md")).unwrap(), "내 메모");
        assert!(!dir.join("forms/report.md").exists());
        assert!(dir.join("references").is_dir()); // 하위 폴더는 다시 채운다
        let _ = fs::remove_dir_all(&home);
    }
}
