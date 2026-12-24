use serde::{Deserialize, Serialize};

pub const COMPLETION_EVENT_NAME: &str = "completion-event";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InitialFileResponse {
    pub file_path: Option<String>,
    pub content: String,
    pub doc_version: u64,
    pub modified_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveFileResponse {
    pub saved: bool,
    pub modified_ms: Option<u64>,
    pub doc_version: u64,
    pub conflict: bool,
    pub conflict_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveFileAsResponse {
    pub file_path: Option<String>,
    pub saved: bool,
    pub exported: bool,
    pub format: Option<String>,
    pub modified_ms: Option<u64>,
    pub doc_version: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CompletionProvider {
    OpenaiCompatible,
    Mock,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionRequest {
    pub request_id: Option<String>,
    pub doc_version: u64,
    pub prefix: String,
    pub suffix: String,
    pub cursor_offset: usize,
    pub provider: CompletionProvider,
    pub endpoint: String,
    pub model: String,
    pub api_key: Option<String>,
    pub system_prompt: Option<String>,
    pub max_context_chars: usize,
    pub max_tokens: u32,
    pub ttft_timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionRequest {
    pub provider: CompletionProvider,
    pub endpoint: String,
    pub model: String,
    pub api_key: Option<String>,
    pub ttft_timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionResponse {
    pub ok: bool,
    pub resolved_endpoint: String,
    pub latency_ms: u64,
    pub status_code: Option<u16>,
    pub message: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CompletionDoneReason {
    Stop,
    Cancelled,
    Timeout,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum CompletionEvent {
    Delta {
        request_id: String,
        doc_version: u64,
        text: String,
    },
    Done {
        request_id: String,
        doc_version: u64,
        reason: CompletionDoneReason,
    },
    Error {
        request_id: String,
        doc_version: u64,
        code: String,
        message: String,
    },
    DebugTrace {
        request_id: String,
        doc_version: u64,
        stage: String,
        payload: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_events_in_strict_camel_case() {
        let delta = CompletionEvent::Delta {
            request_id: "req-1".into(),
            doc_version: 3,
            text: "hello".into(),
        };
        let json = serde_json::to_value(&delta).expect("serialize delta");
        assert_eq!(json["type"], "delta");
        assert_eq!(json["requestId"], "req-1");
        assert_eq!(json["docVersion"], 3);
        assert_eq!(json["text"], "hello");

        let done = CompletionEvent::Done {
            request_id: "req-1".into(),
            doc_version: 3,
            reason: CompletionDoneReason::Timeout,
        };
        let done_json = serde_json::to_value(&done).expect("serialize done");
        assert_eq!(done_json["type"], "done");
        assert_eq!(done_json["reason"], "timeout");
    }
}
