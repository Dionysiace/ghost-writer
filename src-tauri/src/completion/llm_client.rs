use crate::protocol::CompletionRequest;
use reqwest::RequestBuilder;
use serde_json::{json, Value};

/// Normalizes any user-entered OpenAI-compatible Base URL (OpenRouter, OpenAI, DeepSeek,
/// Ollama, LM Studio, DashScope, Volcengine, Gemini OpenAI-compat, custom gateways, etc.)
/// to a full `/chat/completions` endpoint URL.
pub fn normalize_completions_endpoint(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();

    // Already a full completions endpoint
    if lower.ends_with("/chat/completions") || lower.ends_with("/completions") {
        return trimmed.to_string();
    }

    // OpenRouter root or /api shorthand
    if lower == "https://openrouter.ai" || lower == "http://openrouter.ai" {
        return format!("{}/api/v1/chat/completions", trimmed);
    }
    if lower == "https://openrouter.ai/api" || lower == "http://openrouter.ai/api" {
        return format!("{}/v1/chat/completions", trimmed);
    }

    // Parse scheme + host vs path
    let path_part = if let Some(scheme_pos) = trimmed.find("://") {
        let after_scheme = &trimmed[scheme_pos + 3..];
        match after_scheme.find('/') {
            Some(slash) => &after_scheme[slash..],
            None => "",
        }
    } else {
        ""
    };
    let lower_path = path_part.to_ascii_lowercase();

    // Bare origin (e.g. http://localhost:11434, https://api.openai.com, https://api.deepseek.com)
    if lower_path.is_empty() {
        return format!("{}/v1/chat/completions", trimmed);
    }

    // Path already ends with a versioned API base or OpenAI-compatible mount point
    let versioned_suffixes = [
        "/v1",
        "/v1beta",
        "/v2",
        "/v3",
        "/v4",
        "/openai",
        "/compatible-mode",
        "/api",
    ];
    if versioned_suffixes
        .iter()
        .any(|suffix| lower_path.ends_with(suffix))
    {
        return format!("{}/chat/completions", trimmed);
    }

    // If path ends with `/chat`, complete to `/chat/completions`
    if lower_path.ends_with("/chat") {
        return format!("{}/completions", trimmed);
    }

    // Generic custom gateway base URL (e.g. https://proxy.example.com/llm) -> append /chat/completions
    format!("{}/chat/completions", trimmed)
}

/// Applies auth and provider-specific headers (including OpenRouter attribution headers).
pub fn apply_provider_headers(
    mut builder: RequestBuilder,
    endpoint: &str,
    api_key: Option<&str>,
) -> RequestBuilder {
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        builder = builder.bearer_auth(key);
    }
    if endpoint.to_ascii_lowercase().contains("openrouter.ai") {
        builder = builder
            .header("HTTP-Referer", "https://ghost-writer.local")
            .header("X-Title", "Ghost Writer");
    }
    builder
}

/// Extracts a readable error message from OpenAI/OpenRouter JSON error responses,
/// including OpenRouter's `error.metadata.provider_name` and `error.metadata.raw`.
pub fn extract_api_error_message(body: &str, fallback: &str) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(body) {
        if let Some(msg) = val.pointer("/error/message").and_then(|v| v.as_str()) {
            let trimmed = msg.trim();
            if !trimmed.is_empty() {
                let provider = val
                    .pointer("/error/metadata/provider_name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let raw = val
                    .pointer("/error/metadata/raw")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());

                return match (provider, raw) {
                    (Some(p), Some(r)) => format!("{} [{}]: {}", trimmed, p, r),
                    (None, Some(r)) => format!("{}: {}", trimmed, r),
                    (Some(p), None) => format!("{} [{}]", trimmed, p),
                    (None, None) => trimmed.to_string(),
                };
            }
        }
        if let Some(msg) = val.get("message").and_then(|v| v.as_str()) {
            if !msg.trim().is_empty() {
                return msg.trim().to_string();
            }
        }
    }
    let snippet: String = body.trim().chars().take(240).collect();
    if snippet.is_empty() {
        fallback.to_string()
    } else {
        snippet
    }
}

/// Safely takes up to the last `max_chars` Unicode scalar values without slicing mid-UTF-8 char.
pub fn slice_tail_chars(input: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    let total = input.chars().count();
    if total <= max_chars {
        return input;
    }
    let skip = total - max_chars;
    match input.char_indices().nth(skip) {
        Some((byte_idx, _)) => &input[byte_idx..],
        None => "",
    }
}

/// Safely takes up to the first `max_chars` Unicode scalar values without slicing mid-UTF-8 char.
pub fn slice_head_chars(input: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    match input.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => &input[..byte_idx],
        None => input,
    }
}

/// Reasoning suppression mode applied to chat completion payloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReasoningMode {
    /// Disable reasoning/thinking completely (default).
    Disabled,
    /// Fallback for mandatory-reasoning models that return HTTP 400 on disable.
    MinimalExcluded,
    /// Omit reasoning fields altogether (fallback for strict OpenAI-compatible servers).
    Omit,
}

pub fn is_openrouter_endpoint(endpoint: &str) -> bool {
    endpoint.to_ascii_lowercase().contains("openrouter.ai")
}

/// Applies provider-appropriate fields to suppress reasoning/thinking tokens.
pub fn apply_reasoning_suppression(payload: &mut Value, endpoint: &str, mode: ReasoningMode) {
    let Some(obj) = payload.as_object_mut() else {
        return;
    };
    match mode {
        ReasoningMode::Omit => {}
        ReasoningMode::Disabled => {
            if is_openrouter_endpoint(endpoint) {
                obj.insert("reasoning".into(), json!({ "enabled": false }));
            } else {
                obj.insert("reasoning_effort".into(), json!("none"));
            }
        }
        ReasoningMode::MinimalExcluded => {
            if is_openrouter_endpoint(endpoint) {
                obj.insert(
                    "reasoning".into(),
                    json!({ "effort": "minimal", "exclude": true }),
                );
            }
        }
    }
}

/// Returns true if an HTTP 400 error body indicates the provider rejected the reasoning parameter.
pub fn is_reasoning_param_rejected(status: u16, error_message: &str) -> bool {
    if status != 400 && status != 422 {
        return false;
    }
    let lower = error_message.to_ascii_lowercase();
    lower.contains("reasoning") || lower.contains("thinking") || lower.contains("think")
}

pub const DEFAULT_SYSTEM_PROMPT: &str = "你是光标处句尾补全引擎。直接从用户上文的最后一个字接着写，只补全当前正在写的这一句话，到本句结束标点（。！？.!?）立即停止。\n严格规则：\n1. 严禁重复上文末尾的任何字词或句子，直接输出尚未写出的后续部分。\n2. 严禁输出“续写：”“续写内容：”“补全：”等任何标签、前缀、引号或说明。\n3. 只补全当前这一句话，不要换行，不要继续写第二句或整段。\n4. 保持与上文一致的语言和语气。";

/// Splits `prefix` into `(background, current_sentence)` so lightweight models anchor tightly
/// on the unfinished sentence at the cursor instead of drifting to earlier paragraphs.
pub fn split_prefix_context(prefix: &str) -> (&str, &str) {
    if prefix.is_empty() {
        return ("", "");
    }

    // Walk backward to find the start of the active unfinished line or sentence.
    // Ignore trailing whitespace/punctuation right at the very end when searching for the previous boundary.
    let trimmed_end = prefix.trim_end_matches([' ', '\t']);
    if trimmed_end.is_empty() {
        return ("", prefix);
    }

    // Find the last newline before the end.
    let last_nl_boundary = trimmed_end.rfind('\n').map(|idx| idx + 1).unwrap_or(0);
    let active_line = &prefix[last_nl_boundary..];

    // Inside the active line, check if there is an earlier sentence boundary (leaving at least 2 chars after it).
    let mut split_at = last_nl_boundary;
    let active_trimmed = active_line.trim_end();
    if let Some((last_char_idx, _)) = active_trimmed.char_indices().next_back() {
        for (rel_idx, ch) in active_line.char_indices() {
            if rel_idx >= last_char_idx {
                break;
            }
            if matches!(ch, '。' | '！' | '？' | '!' | '?') {
                let candidate = last_nl_boundary + rel_idx + ch.len_utf8();
                if prefix[candidate..].trim().chars().count() >= 2 {
                    split_at = candidate;
                }
            }
        }
    }

    let bg = prefix[..split_at].trim_end();
    let current = &prefix[split_at..];
    (bg, current)
}

/// Builds an OpenAI-compatible streaming chat completion payload (works with OpenAI, OpenRouter, Ollama, LM Studio).
pub fn build_openai_payload(
    req: &CompletionRequest,
    resolved_endpoint: &str,
    reasoning_mode: ReasoningMode,
) -> Value {
    let prefix = slice_tail_chars(&req.prefix, req.max_context_chars);
    let suffix = slice_head_chars(&req.suffix, 256);

    let system_prompt = req
        .system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_SYSTEM_PROMPT);

    let (bg, current_sentence) = split_prefix_context(prefix);
    let bg_short = slice_tail_chars(bg, 800);

    let user_prompt = if suffix.trim().is_empty() {
        if bg_short.is_empty() {
            format!(
                "[当前未写完的句子（请直接紧接末尾最后一个字补完本句，禁止重复已有文字或输出标签前缀）]\n{}",
                current_sentence
            )
        } else {
            format!(
                "[前文背景（仅供参考语境，禁止复述或回写）]\n{}\n\n[当前未写完的句子（请直接紧接末尾最后一个字补完本句，禁止重复已有文字或输出标签前缀）]\n{}",
                bg_short, current_sentence
            )
        }
    } else if bg_short.is_empty() {
        format!(
            "[当前位置（仅输出插入在 <CURSOR> 处的单句补全文本，不要重复前后文字）]\n{}<CURSOR>{}",
            current_sentence, suffix
        )
    } else {
        format!(
            "[前文背景（仅供参考语境，禁止复述）]\n{}\n\n[当前位置（仅输出插入在 <CURSOR> 处的单句补全文本，不要重复前后文字）]\n{}<CURSOR>{}",
            bg_short, current_sentence, suffix
        )
    };

    let mut payload = json!({
        "model": req.model,
        "stream": true,
        "max_tokens": req.max_tokens,
        "temperature": 0.35,
        "stop": ["\n\n"],
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt }
        ]
    });

    apply_reasoning_suppression(&mut payload, resolved_endpoint, reasoning_mode);
    payload
}

const META_PREFIXES: &[&str] = &[
    "续写内容：",
    "续写内容:",
    "续写部分：",
    "续写部分:",
    "续写：",
    "续写:",
    "补全内容：",
    "补全内容:",
    "补全：",
    "补全:",
    "下文：",
    "下文:",
    "继续：",
    "继续:",
    "</上文>",
    "<上文>",
    "<CURSOR>",
    "Continuation:",
    "Completion:",
];

fn strip_leading_meta_and_overlap<'a>(
    raw: &'a str,
    prefix_tail: &str,
    prefix_ends_with_newline: bool,
) -> &'a str {
    let mut s = raw;

    // 1. Strip leading newlines if the cursor isn't already on a new line, and strip meta-labels.
    loop {
        let before = s;
        if !prefix_ends_with_newline {
            s = s.trim_start_matches(['\r', '\n']);
        }
        for label in META_PREFIXES {
            if let Some(rest) = s.strip_prefix(label) {
                s = rest.trim_start_matches([' ', '\t', '\r', '\n']);
            }
        }
        // Strip accidental markdown fence prefix like ``` or ```markdown
        if let Some(rest) = s.strip_prefix("```") {
            if let Some(nl) = rest.find('\n') {
                s = &rest[nl + 1..];
            } else {
                s = rest;
            }
        }
        if s == before {
            break;
        }
    }

    // 2. Strip longest suffix of `prefix_tail` that matches a prefix of `s`.
    if !s.is_empty() && !prefix_tail.is_empty() {
        let mut stripped = false;
        for (idx, _) in prefix_tail.char_indices() {
            let suffix = &prefix_tail[idx..];
            if s.starts_with(suffix) {
                s = &s[suffix.len()..];
                stripped = true;
                break;
            }
        }

        // Also check against trimmed tail in case prefix ended with trailing spaces.
        if !stripped {
            let trimmed_tail = prefix_tail.trim_end();
            if trimmed_tail.len() != prefix_tail.len() {
                for (idx, _) in trimmed_tail.char_indices() {
                    let suffix = &trimmed_tail[idx..];
                    if suffix.chars().count() >= 2 && s.starts_with(suffix) {
                        s = &s[suffix.len()..];
                        break;
                    }
                }
            }
        }
    }

    s
}

fn could_be_partial_meta_prefix(raw: &str) -> bool {
    let trimmed = raw.trim_start_matches(['\r', '\n', ' ', '\t']);
    if trimmed.is_empty() {
        return true;
    }
    META_PREFIXES
        .iter()
        .any(|label| label.starts_with(trimmed) && *label != trimmed)
}

fn could_be_partial_overlap(clean: &str, prefix_tail: &str) -> bool {
    if clean.is_empty() || prefix_tail.is_empty() {
        return false;
    }
    // If `clean` is a strict prefix of some suffix of `prefix_tail`, wait for more tokens
    // so we can strip the full repeated phrase cleanly instead of leaking its first half.
    for (idx, _) in prefix_tail.char_indices() {
        let suffix = &prefix_tail[idx..];
        if suffix.starts_with(clean) && suffix.len() > clean.len() {
            return true;
        }
    }
    false
}

/// Cuts `text` at the end of the first complete sentence (or newline after non-empty content).
/// Returns `(sliced, reached_sentence_end)`.
fn truncate_single_sentence(text: &str, is_final: bool) -> (&str, bool) {
    let mut seen_non_ws = false;
    let mut iter = text.char_indices().peekable();

    while let Some((idx, ch)) = iter.next() {
        if !ch.is_whitespace() {
            seen_non_ws = true;
        }
        if !seen_non_ws {
            continue;
        }

        match ch {
            '\n' | '\r' => {
                return (&text[..idx], true);
            }
            '。' | '！' | '？' | '!' | '?' => {
                let end = idx + ch.len_utf8();
                return (&text[..end], true);
            }
            '.' => {
                let end = idx + 1;
                let next_char = iter.peek().map(|(_, c)| *c);
                let is_boundary = match next_char {
                    None => is_final,
                    Some(c) => c.is_whitespace() || !c.is_ascii_alphanumeric(),
                };
                if is_boundary {
                    return (&text[..end], true);
                }
            }
            _ => {}
        }
    }

    (text, false)
}

/// Stateful streaming sanitizer that strips LLM meta-prefixes, deduplicates repeated prefix text,
/// and truncates cleanly after the first complete sentence.
pub struct StreamCompletionSanitizer {
    prefix_tail: String,
    prefix_ends_with_newline: bool,
    raw_accumulated: String,
    emitted_clean: String,
    header_locked: bool,
    clean_start_byte: usize,
    finished: bool,
}

impl StreamCompletionSanitizer {
    pub fn new(prefix: &str) -> Self {
        let tail = slice_tail_chars(prefix, 160).to_string();
        let ends_nl = prefix.ends_with('\n') || prefix.ends_with('\r');
        Self {
            prefix_tail: tail,
            prefix_ends_with_newline: ends_nl,
            raw_accumulated: String::new(),
            emitted_clean: String::new(),
            header_locked: false,
            clean_start_byte: 0,
            finished: false,
        }
    }

    pub fn is_finished(&self) -> bool {
        self.finished
    }

    pub fn push(&mut self, chunk: &str) -> Option<String> {
        if self.finished || chunk.is_empty() {
            return None;
        }
        self.raw_accumulated.push_str(chunk);
        self.extract_delta(false)
    }

    pub fn finish(&mut self) -> Option<String> {
        if self.finished {
            return None;
        }
        let delta = self.extract_delta(true);
        self.finished = true;
        delta
    }

    fn extract_delta(&mut self, is_final: bool) -> Option<String> {
        if !self.header_locked {
            let cleaned = strip_leading_meta_and_overlap(
                &self.raw_accumulated,
                &self.prefix_tail,
                self.prefix_ends_with_newline,
            );
            let raw_chars = self.raw_accumulated.chars().count();

            if !is_final
                && raw_chars < 24
                && (cleaned.is_empty()
                    || could_be_partial_meta_prefix(&self.raw_accumulated)
                    || could_be_partial_overlap(cleaned, &self.prefix_tail))
            {
                return None;
            }

            // If the entire final output is just an exact repetition of earlier prefix text, suppress it.
            if is_final && cleaned.trim().is_empty() {
                self.finished = true;
                return None;
            }

            // Lock the byte offset where clean continuation begins inside `raw_accumulated`.
            let offset = self.raw_accumulated.len() - cleaned.len();
            self.clean_start_byte = offset;
            self.header_locked = true;
        }

        let clean_full = &self.raw_accumulated[self.clean_start_byte..];
        let (bounded, reached_end) = truncate_single_sentence(clean_full, is_final);

        if reached_end {
            self.finished = true;
        }

        if bounded.len() <= self.emitted_clean.len() {
            return None;
        }

        let new_delta = &bounded[self.emitted_clean.len()..];
        if new_delta.is_empty() {
            return None;
        }
        self.emitted_clean.push_str(new_delta);
        Some(new_delta.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseLineResult {
    Delta(String),
    Ignore,
    Done,
    Error(String),
}

/// Parses a single SSE line (`data: ...`), including OpenRouter in-stream `{"error": ...}` frames.
pub fn parse_sse_line(raw_line: &str) -> SseLineResult {
    let line = raw_line.trim();
    if line.is_empty() || line.starts_with(':') {
        return SseLineResult::Ignore;
    }

    let Some(data) = line.strip_prefix("data:") else {
        return SseLineResult::Ignore;
    };
    let payload = data.trim();
    if payload.is_empty() {
        return SseLineResult::Ignore;
    }
    if payload == "[DONE]" {
        return SseLineResult::Done;
    }

    let Ok(val) = serde_json::from_str::<Value>(payload) else {
        return SseLineResult::Ignore;
    };

    if val.get("error").is_some() {
        return SseLineResult::Error(extract_api_error_message(payload, "SSE stream error"));
    }

    if let Some(delta_text) = val
        .pointer("/choices/0/delta/content")
        .and_then(|v| v.as_str())
    {
        if !delta_text.is_empty() {
            return SseLineResult::Delta(delta_text.to_string());
        }
    }

    if let Some(legacy_text) = val.pointer("/choices/0/text").and_then(|v| v.as_str()) {
        if !legacy_text.is_empty() {
            return SseLineResult::Delta(legacy_text.to_string());
        }
    }

    SseLineResult::Ignore
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slices_multibyte_utf8_on_char_boundaries() {
        let s = "中文测试🚀ABC";
        assert_eq!(slice_tail_chars(s, 4), "🚀ABC");
        assert_eq!(slice_tail_chars(s, 6), "测试🚀ABC");
        assert_eq!(slice_head_chars(s, 5), "中文测试🚀");
        assert_eq!(slice_tail_chars(s, 0), "");
    }

    #[test]
    fn parses_openai_sse_delta_and_done() {
        let line = r#"data: {"choices":[{"delta":{"content":"你好，世界"}}]}"#;
        assert_eq!(parse_sse_line(line), SseLineResult::Delta("你好，世界".to_string()));
        assert_eq!(parse_sse_line("data: [DONE]"), SseLineResult::Done);
        assert_eq!(parse_sse_line(": keep-alive"), SseLineResult::Ignore);
        assert_eq!(
            parse_sse_line(r#"data: {"error":{"message":"Rate limit exceeded"}}"#),
            SseLineResult::Error("Rate limit exceeded".to_string())
        );
    }

    #[test]
    fn normalizes_openrouter_and_openai_base_urls() {
        assert_eq!(
            normalize_completions_endpoint("https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert_eq!(
            normalize_completions_endpoint("https://openrouter.ai/api/v1/"),
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert_eq!(
            normalize_completions_endpoint("https://openrouter.ai/api/v1/chat/completions"),
            "https://openrouter.ai/api/v1/chat/completions"
        );
        assert_eq!(
            normalize_completions_endpoint("http://localhost:11434"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            normalize_completions_endpoint("http://localhost:11434/v1"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            normalize_completions_endpoint("https://api.deepseek.com"),
            "https://api.deepseek.com/v1/chat/completions"
        );
        assert_eq!(
            normalize_completions_endpoint("https://ark.cn-beijing.volces.com/api/v3"),
            "https://ark.cn-beijing.volces.com/api/v3/chat/completions"
        );
        assert_eq!(
            normalize_completions_endpoint("https://generativelanguage.googleapis.com/v1beta/openai"),
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        );
    }

    #[test]
    fn splits_prefix_into_background_and_active_sentence() {
        let doc = "6、检验员可以浏览数据库并导出为excel。\n\n# 四、责任划分\n\n乙方负责软件实现。甲方负责提供乙方工作过程中所需的信息，如硬件控制逻辑";
        let (bg, current) = split_prefix_context(doc);
        assert!(bg.contains("导出为excel"));
        assert!(bg.ends_with("乙方负责软件实现。"));
        assert_eq!(current, "甲方负责提供乙方工作过程中所需的信息，如硬件控制逻辑");
    }

    #[test]
    fn extracts_openrouter_error_message() {
        let body = r#"{"error":{"message":"Provider returned error","code":404,"metadata":{"raw":"model not found","provider_name":"DeepInfra"}}}"#;
        assert_eq!(
            extract_api_error_message(body, "404 Not Found"),
            "Provider returned error [DeepInfra]: model not found"
        );
    }

    #[test]
    fn suppresses_reasoning_on_openrouter_and_generic_endpoints() {
        let mut or_payload = json!({ "model": "qwen/qwen3-8b" });
        apply_reasoning_suppression(
            &mut or_payload,
            "https://openrouter.ai/api/v1/chat/completions",
            ReasoningMode::Disabled,
        );
        assert_eq!(or_payload["reasoning"]["enabled"], false);

        let mut generic_payload = json!({ "model": "gpt-4o-mini" });
        apply_reasoning_suppression(
            &mut generic_payload,
            "http://localhost:11434/v1/chat/completions",
            ReasoningMode::Disabled,
        );
        assert_eq!(generic_payload["reasoning_effort"], "none");
    }

    #[test]
    fn sanitizer_strips_meta_prefix_deduplicates_tail_and_cuts_at_sentence_end() {
        // Case 1: Meta-prefix + repeated tail + multi-sentence output
        let mut s1 = StreamCompletionSanitizer::new("今天我们讨论了新方案，我觉得这个方案");
        let mut out1 = String::new();
        for chunk in ["续写", "内容：", "这个方案", "非常可行。", "接下来还可以继续扩展。"] {
            if let Some(d) = s1.push(chunk) {
                out1.push_str(&d);
            }
            if s1.is_finished() {
                break;
            }
        }
        if let Some(d) = s1.finish() {
            out1.push_str(&d);
        }
        assert_eq!(out1, "非常可行。");

        // Case 2: Model echoes the entire prefix before continuing
        let mut s2 = StreamCompletionSanitizer::new("系统架构设计需要考虑");
        let mut out2 = String::new();
        for chunk in ["系统架构设计", "需要考虑", "高可用与低延迟。\n第二段内容"] {
            if let Some(d) = s2.push(chunk) {
                out2.push_str(&d);
            }
            if s2.is_finished() {
                break;
            }
        }
        if let Some(d) = s2.finish() {
            out2.push_str(&d);
        }
        assert_eq!(out2, "高可用与低延迟。");
    }
}
