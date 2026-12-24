pub mod completion;
pub mod export;
pub mod file_io;
pub mod protocol;
pub mod state;

use crate::completion::engine::{start_completion_task, test_connection_impl};
use crate::export::{export_markdown_to_docx, export_markdown_to_pdf};
use crate::file_io::{parse_cli_file_arg, read_initial_file, save_file_atomic_impl};
use crate::protocol::{
    CompletionRequest, InitialFileResponse, SaveFileAsResponse, SaveFileResponse,
    TestConnectionRequest, TestConnectionResponse,
};
use crate::state::AppState;
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, State};

#[tauri::command]
fn open_initial_file(state: State<'_, Arc<AppState>>) -> Result<InitialFileResponse, String> {
    read_initial_file(state.initial_file_path.as_deref())
}

#[tauri::command]
fn new_document(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.cancel_except(None);
    state.reset_doc_version(0);
    Ok(())
}

#[tauri::command]
fn open_file_path(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<InitialFileResponse, String> {
    let target = Path::new(path.trim());
    if !target.exists() {
        return Err(format!("文件不存在: {}", path));
    }
    if target.is_dir() {
        return Err("仅支持打开单个文本文件，不支持打开文件夹。".into());
    }
    state.cancel_except(None);
    state.reset_doc_version(0);
    read_initial_file(Some(target))
}

#[tauri::command]
async fn open_file_dialog(
    state: State<'_, Arc<AppState>>,
) -> Result<Option<InitialFileResponse>, String> {
    let picked = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("打开文件")
            .add_filter("Markdown / 文本文件", &["md", "markdown", "txt"])
            .add_filter("所有文件", &["*"])
            .pick_file()
    })
    .await
    .map_err(|e| format!("打开文件对话框失败: {}", e))?;

    let Some(path) = picked else {
        return Ok(None);
    };

    state.cancel_except(None);
    state.reset_doc_version(0);
    read_initial_file(Some(&path)).map(Some)
}

#[tauri::command]
async fn save_file_as_dialog(
    state: State<'_, Arc<AppState>>,
    content: String,
    doc_version: u64,
    suggested_name: Option<String>,
    preferred_format: Option<String>,
) -> Result<SaveFileAsResponse, String> {
    let pref = preferred_format
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "md".to_string());

    let raw_stem = suggested_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| Path::new(s).file_stem().and_then(|st| st.to_str()))
        .unwrap_or("未命名")
        .to_string();

    let default_name = match pref.as_str() {
        "docx" => format!("{}.docx", raw_stem),
        "pdf" => format!("{}.pdf", raw_stem),
        "txt" => format!("{}.txt", raw_stem),
        _ => suggested_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("{}.md", raw_stem)),
    };

    let pref_clone = pref.clone();
    let picked = tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new()
            .set_title("另存为")
            .set_file_name(&default_name);

        dialog = match pref_clone.as_str() {
            "docx" => dialog
                .add_filter("Word 文档 (*.docx)", &["docx"])
                .add_filter("PDF 文档 (*.pdf)", &["pdf"])
                .add_filter("Markdown 文件 (*.md)", &["md", "markdown"])
                .add_filter("纯文本文件 (*.txt)", &["txt"]),
            "pdf" => dialog
                .add_filter("PDF 文档 (*.pdf)", &["pdf"])
                .add_filter("Word 文档 (*.docx)", &["docx"])
                .add_filter("Markdown 文件 (*.md)", &["md", "markdown"])
                .add_filter("纯文本文件 (*.txt)", &["txt"]),
            _ => dialog
                .add_filter("Markdown 文件 (*.md)", &["md", "markdown"])
                .add_filter("Word 文档 (*.docx)", &["docx"])
                .add_filter("PDF 文档 (*.pdf)", &["pdf"])
                .add_filter("纯文本文件 (*.txt)", &["txt"])
                .add_filter("所有文件 (*.*)", &["*"]),
        };

        dialog.save_file()
    })
    .await
    .map_err(|e| format!("保存文件对话框失败: {}", e))?;

    let Some(path) = picked else {
        return Ok(SaveFileAsResponse {
            file_path: None,
            saved: false,
            exported: false,
            format: None,
            modified_ms: None,
            doc_version,
        });
    };

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    if ext == "docx" {
        let path_clone = path.clone();
        let content_clone = content.clone();
        tokio::task::spawn_blocking(move || export_markdown_to_docx(&content_clone, &path_clone))
            .await
            .map_err(|e| format!("导出 Word 任务异常: {}", e))??;

        return Ok(SaveFileAsResponse {
            file_path: Some(path.to_string_lossy().into_owned()),
            saved: true,
            exported: true,
            format: Some("docx".into()),
            modified_ms: None,
            doc_version,
        });
    }

    if ext == "pdf" {
        let path_clone = path.clone();
        let content_clone = content.clone();
        tokio::task::spawn_blocking(move || export_markdown_to_pdf(&content_clone, &path_clone))
            .await
            .map_err(|e| format!("导出 PDF 任务异常: {}", e))??;

        return Ok(SaveFileAsResponse {
            file_path: Some(path.to_string_lossy().into_owned()),
            saved: true,
            exported: true,
            format: Some("pdf".into()),
            modified_ms: None,
            doc_version,
        });
    }

    state.advance_doc_version(doc_version);
    let res = save_file_atomic_impl(&path, &content, doc_version, None, true)?;
    Ok(SaveFileAsResponse {
        file_path: Some(path.to_string_lossy().into_owned()),
        saved: res.saved,
        exported: false,
        format: Some(if ext.is_empty() { "txt".into() } else { ext }),
        modified_ms: res.modified_ms,
        doc_version: res.doc_version,
    })
}

#[tauri::command]
fn save_file_atomic(
    state: State<'_, Arc<AppState>>,
    path: String,
    content: String,
    doc_version: u64,
    expected_modified_ms: Option<u64>,
    force: Option<bool>,
) -> Result<SaveFileResponse, String> {
    let latest = state.latest_doc_version();
    if doc_version < latest {
        return Err(format!(
            "文档版本已过期（请求版本 v{}，当前版本 v{}），已拒绝写入",
            doc_version, latest
        ));
    }
    state.advance_doc_version(doc_version);
    save_file_atomic_impl(
        Path::new(&path),
        &content,
        doc_version,
        expected_modified_ms,
        force.unwrap_or(false),
    )
}

#[tauri::command]
fn start_completion(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    req: CompletionRequest,
) -> Result<String, String> {
    Ok(start_completion_task(app, Arc::clone(&*state), req))
}

#[tauri::command]
fn cancel_completion(
    state: State<'_, Arc<AppState>>,
    keep_request_id: Option<String>,
    doc_version: Option<u64>,
) -> Result<(), String> {
    if let Some(version) = doc_version {
        state.advance_doc_version(version);
    }
    state.cancel_except(keep_request_id.as_deref());
    Ok(())
}

#[tauri::command]
async fn test_connection(
    state: State<'_, Arc<AppState>>,
    req: TestConnectionRequest,
) -> Result<TestConnectionResponse, String> {
    Ok(test_connection_impl(&state, &req).await)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_file = parse_cli_file_arg(std::env::args());
    let app_state = Arc::new(AppState::new(initial_file));

    tauri::Builder::default()
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            open_initial_file,
            new_document,
            open_file_path,
            open_file_dialog,
            save_file_as_dialog,
            save_file_atomic,
            start_completion,
            cancel_completion,
            test_connection
        ])
        .run(tauri::generate_context!())
        .expect("error while running Ghost Writer");
}
