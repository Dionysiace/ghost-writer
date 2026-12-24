use crate::protocol::{InitialFileResponse, SaveFileResponse};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tempfile::Builder;

/// Extracts the first positional file path from CLI arguments (skipping argv[0] and flags).
pub fn parse_cli_file_arg<I, S>(args: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for arg in args.into_iter().skip(1) {
        let s = arg.as_ref().trim();
        if s.is_empty() || s.starts_with('-') {
            continue;
        }
        return Some(PathBuf::from(s));
    }
    None
}

pub fn file_modified_ms(path: &Path) -> Option<u64> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let duration = modified.duration_since(UNIX_EPOCH).ok()?;
    Some(duration.as_millis() as u64)
}

pub fn read_initial_file(path: Option<&Path>) -> Result<InitialFileResponse, String> {
    let Some(target) = path else {
        return Ok(InitialFileResponse {
            file_path: None,
            content: String::new(),
            doc_version: 0,
            modified_ms: None,
        });
    };

    let display_path = target.to_string_lossy().into_owned();
    if !target.exists() {
        return Ok(InitialFileResponse {
            file_path: Some(display_path),
            content: String::new(),
            doc_version: 0,
            modified_ms: None,
        });
    }

    let content = fs::read_to_string(target)
        .map_err(|e| format!("无法读取 UTF-8 文件 {}: {}", display_path, e))?;
    let modified_ms = file_modified_ms(target);

    Ok(InitialFileResponse {
        file_path: Some(display_path),
        content,
        doc_version: 0,
        modified_ms,
    })
}

/// Atomically writes `content` to `target` via a same-directory temp file + sync_all + persist.
/// Never truncates the target file on failure and leaves no `.tmp` residue behind.
pub fn save_file_atomic_impl(
    target: &Path,
    content: &str,
    doc_version: u64,
    expected_modified_ms: Option<u64>,
    force: bool,
) -> Result<SaveFileResponse, String> {
    if !force {
        if let (Some(expected), Some(actual)) = (expected_modified_ms, file_modified_ms(target)) {
            if actual != expected {
                return Ok(SaveFileResponse {
                    saved: false,
                    modified_ms: Some(actual),
                    doc_version,
                    conflict: true,
                    conflict_message: Some(
                        "检测到目标文件在打开后被外部修改，保存已中止以防覆盖。".into(),
                    ),
                });
            }
        }
    }

    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    if !parent.exists() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建目录失败 {}: {}", parent.display(), e))?;
    }

    let mut temp_file = Builder::new()
        .prefix(".ghost-writer-")
        .suffix(".tmp")
        .tempfile_in(parent)
        .map_err(|e| format!("创建临时文件失败: {}", e))?;

    temp_file
        .write_all(content.as_bytes())
        .map_err(|e| format!("写入临时文件失败: {}", e))?;

    temp_file
        .as_file()
        .sync_all()
        .map_err(|e| format!("刷盘失败: {}", e))?;

    temp_file
        .persist(target)
        .map_err(|e| format!("原子替换目标文件失败: {}", e.error))?;

    let modified_ms = file_modified_ms(target);

    Ok(SaveFileResponse {
        saved: true,
        modified_ms,
        doc_version,
        conflict: false,
        conflict_message: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn parses_cli_file_arg_ignoring_flags() {
        let arg = parse_cli_file_arg(["ghost-writer", "--debug", "notes/demo.md"]);
        assert_eq!(arg, Some(PathBuf::from("notes/demo.md")));

        let none = parse_cli_file_arg(["ghost-writer"]);
        assert_eq!(none, None);
    }

    #[test]
    fn atomic_save_leaves_no_tmp_files_and_detects_external_modification() {
        let dir = tempdir().expect("tempdir");
        let file = dir.path().join("sample.md");

        let res1 = save_file_atomic_impl(&file, "第一版内容", 1, None, false).expect("save 1");
        assert!(res1.saved);
        assert!(!res1.conflict);
        assert_eq!(fs::read_to_string(&file).unwrap(), "第一版内容");

        // Verify no .tmp files remain
        let tmp_count = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(tmp_count, 0);

        // Simulate external conflict by passing a mismatched expected_modified_ms
        let stale_ts = res1.modified_ms.unwrap_or(1000).saturating_sub(5000);
        let conflict_res =
            save_file_atomic_impl(&file, "会被拦截的内容", 2, Some(stale_ts), false)
                .expect("conflict check");
        assert!(!conflict_res.saved);
        assert!(conflict_res.conflict);
        assert_eq!(fs::read_to_string(&file).unwrap(), "第一版内容");

        // Force overwrite succeeds
        let forced =
            save_file_atomic_impl(&file, "强制覆盖后的内容", 3, Some(stale_ts), true)
                .expect("force save");
        assert!(forced.saved);
        assert_eq!(fs::read_to_string(&file).unwrap(), "强制覆盖后的内容");
    }
}
