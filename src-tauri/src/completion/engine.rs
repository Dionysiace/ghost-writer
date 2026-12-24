use crate::completion::llm_client::{
    apply_provider_headers, apply_reasoning_suppression, build_openai_payload,
    extract_api_error_message, is_openrouter_endpoint, is_reasoning_param_rejected,
    normalize_completions_endpoint, parse_sse_line, ReasoningMode, SseLineResult,
    StreamCompletionSanitizer,
};
use crate::protocol::{
    CompletionDoneReason, CompletionEvent, CompletionProvider, CompletionRequest,
    TestConnectionRequest, TestConnectionResponse, COMPLETION_EVENT_NAME,
};
use crate::state::AppState;
use futures_util::StreamExt;
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::time::{sleep, timeout};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub fn start_completion_task(
    app: AppHandle,
    state: Arc<AppState>,
    req: CompletionRequest,
) -> String {
    let request_id = req
        .request_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    state.advance_doc_version(req.doc_version);
    state.cancel_except(Some(&request_id));
    let token = state.register_request(request_id.clone());

    let spawned_id = request_id.clone();
    tauri::async_runtime::spawn(async move {
        let emit = |event: CompletionEvent| {
            let _ = app.emit(COMPLETION_EVENT_NAME, event);
        };

        run_completion_stream(&state, &spawned_id, &req, &token, emit).await;
        state.remove_request(&spawned_id);
    });

    request_id
}

fn should_abort(state: &AppState, token: &CancellationToken, doc_version: u64) -> bool {
    token.is_cancelled() || state.latest_doc_version() != doc_version
}

pub async fn run_completion_stream<F>(
    state: &AppState,
    request_id: &str,
    req: &CompletionRequest,
    token: &CancellationToken,
    mut emit: F,
) where
    F: FnMut(CompletionEvent),
{
    if should_abort(state, token, req.doc_version) {
        emit(CompletionEvent::Done {
            request_id: request_id.to_string(),
            doc_version: req.doc_version,
            reason: CompletionDoneReason::Cancelled,
        });
        return;
    }

    match req.provider {
        CompletionProvider::Mock => {
            run_mock_stream(state, request_id, req, token, emit).await;
        }
        CompletionProvider::OpenaiCompatible => {
            run_openai_sse_stream(state, request_id, req, token, emit).await;
        }
    }
}

async fn run_mock_stream<F>(
    state: &AppState,
    request_id: &str,
    req: &CompletionRequest,
    token: &CancellationToken,
    mut emit: F,
) where
    F: FnMut(CompletionEvent),
{
    let chunks = ["，随后系统在后台", "按流式分片推送", "实时幽灵续写内容。"];
    let ttft_budget = Duration::from_millis(req.ttft_timeout_ms.max(1));

    let first_delay = Duration::from_millis(120);
    if first_delay > ttft_budget {
        tokio::select! {
            _ = token.cancelled() => {
                emit(CompletionEvent::Done {
                    request_id: request_id.to_string(),
                    doc_version: req.doc_version,
                    reason: CompletionDoneReason::Cancelled,
                });
            }
            _ = sleep(ttft_budget) => {
                emit(CompletionEvent::Done {
                    request_id: request_id.to_string(),
                    doc_version: req.doc_version,
                    reason: CompletionDoneReason::Timeout,
                });
            }
        }
        return;
    }

    for chunk in chunks {
        tokio::select! {
            _ = token.cancelled() => {
                emit(CompletionEvent::Done {
                    request_id: request_id.to_string(),
                    doc_version: req.doc_version,
                    reason: CompletionDoneReason::Cancelled,
                });
                return;
            }
            _ = sleep(Duration::from_millis(120)) => {}
        }

        // Invariant #2: verify cancellation and docVersion right before emitting every chunk.
        if should_abort(state, token, req.doc_version) {
            emit(CompletionEvent::Done {
                request_id: request_id.to_string(),
                doc_version: req.doc_version,
                reason: CompletionDoneReason::Cancelled,
            });
            return;
        }

        emit(CompletionEvent::Delta {
            request_id: request_id.to_string(),
            doc_version: req.doc_version,
            text: chunk.to_string(),
        });
    }

    emit(CompletionEvent::Done {
        request_id: request_id.to_string(),
        doc_version: req.doc_version,
        reason: CompletionDoneReason::Stop,
    });
}

async fn run_openai_sse_stream<F>(
    state: &AppState,
    request_id: &str,
    req: &CompletionRequest,
    token: &CancellationToken,
    mut emit: F,
) where
    F: FnMut(CompletionEvent),
{
    let resolved_endpoint = normalize_completions_endpoint(&req.endpoint);
    if resolved_endpoint.is_empty() {
        emit(CompletionEvent::Error {
            request_id: request_id.to_string(),
            doc_version: req.doc_version,
            code: "INVALID_CONFIG".into(),
            message: "未配置模型接口地址".into(),
        });
        return;
    }

    let ttft_deadline = tokio::time::Instant::now()
        + Duration::from_millis(req.ttft_timeout_ms.max(100));

    let mut reasoning_mode = ReasoningMode::Disabled;
    let response = loop {
        let payload = build_openai_payload(req, &resolved_endpoint, reasoning_mode);
        let payload_pretty =
            serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
        emit(CompletionEvent::DebugTrace {
            request_id: request_id.to_string(),
            doc_version: req.doc_version,
            stage: "request".into(),
            payload: format!("POST {}\n\n{}", resolved_endpoint, payload_pretty),
        });
        let builder = apply_provider_headers(
            state
                .http_client
                .post(&resolved_endpoint)
                .header("Accept", "text/event-stream")
                .json(&payload),
            &resolved_endpoint,
            req.api_key.as_deref(),
        );

        let resp = tokio::select! {
            _ = token.cancelled() => {
                emit(CompletionEvent::Done {
                    request_id: request_id.to_string(),
                    doc_version: req.doc_version,
                    reason: CompletionDoneReason::Cancelled,
                });
                return;
            }
            res = timeout(ttft_deadline.saturating_duration_since(tokio::time::Instant::now()), builder.send()) => {
                match res {
                    Err(_) => {
                        emit(CompletionEvent::Done {
                            request_id: request_id.to_string(),
                            doc_version: req.doc_version,
                            reason: CompletionDoneReason::Timeout,
                        });
                        return;
                    }
                    Ok(Err(err)) => {
                        emit(CompletionEvent::Error {
                            request_id: request_id.to_string(),
                            doc_version: req.doc_version,
                            code: "NETWORK_ERROR".into(),
                            message: err.to_string(),
                        });
                        return;
                    }
                    Ok(Ok(resp)) => resp,
                }
            }
        };

        if resp.status().is_success() {
            break resp;
        }

        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let msg = extract_api_error_message(&body, &status.to_string());

        // If the provider rejected `reasoning: { enabled: false }` or `reasoning_effort: "none"`,
        // fall back once gracefully instead of failing the completion.
        if reasoning_mode == ReasoningMode::Disabled
            && is_reasoning_param_rejected(status.as_u16(), &msg)
        {
            reasoning_mode = if is_openrouter_endpoint(&resolved_endpoint) {
                ReasoningMode::MinimalExcluded
            } else {
                ReasoningMode::Omit
            };
            continue;
        }

        emit(CompletionEvent::Error {
            request_id: request_id.to_string(),
            doc_version: req.doc_version,
            code: format!("HTTP_{}", status.as_u16()),
            message: msg,
        });
        return;
    };

    let mut byte_stream = response.bytes_stream();
    let mut line_buf = String::new();
    let mut received_first_token = false;
    let mut sanitizer = StreamCompletionSanitizer::new(&req.prefix);

    loop {
        let next_chunk = if !received_first_token {
            let remaining = ttft_deadline.saturating_duration_since(tokio::time::Instant::now());
            tokio::select! {
                _ = token.cancelled() => {
                    emit(CompletionEvent::Done {
                        request_id: request_id.to_string(),
                        doc_version: req.doc_version,
                        reason: CompletionDoneReason::Cancelled,
                    });
                    return;
                }
                res = timeout(remaining, byte_stream.next()) => {
                    match res {
                        Err(_) => {
                            emit(CompletionEvent::Done {
                                request_id: request_id.to_string(),
                                doc_version: req.doc_version,
                                reason: CompletionDoneReason::Timeout,
                            });
                            return;
                        }
                        Ok(chunk) => chunk,
                    }
                }
            }
        } else {
            tokio::select! {
                _ = token.cancelled() => {
                    emit(CompletionEvent::Done {
                        request_id: request_id.to_string(),
                        doc_version: req.doc_version,
                        reason: CompletionDoneReason::Cancelled,
                    });
                    return;
                }
                res = timeout(Duration::from_secs(20), byte_stream.next()) => {
                    match res {
                        Err(_) => {
                            emit(CompletionEvent::Done {
                                request_id: request_id.to_string(),
                                doc_version: req.doc_version,
                                reason: CompletionDoneReason::Timeout,
                            });
                            return;
                        }
                        Ok(chunk) => chunk,
                    }
                }
            }
        };

        let Some(chunk_result) = next_chunk else {
            break;
        };

        let bytes = match chunk_result {
            Ok(b) => b,
            Err(err) => {
                emit(CompletionEvent::Error {
                    request_id: request_id.to_string(),
                    doc_version: req.doc_version,
                    code: "STREAM_ERROR".into(),
                    message: err.to_string(),
                });
                return;
            }
        };

        line_buf.push_str(&String::from_utf8_lossy(&bytes));

        while let Some(newline_pos) = line_buf.find('\n') {
            let raw_line = line_buf[..newline_pos].to_string();
            line_buf.drain(..=newline_pos);

            match parse_sse_line(&raw_line) {
                SseLineResult::Delta(text) => {
                    // Invariant #2: check cancellation & docVersion before every chunk emit.
                    if should_abort(state, token, req.doc_version) {
                        emit(CompletionEvent::Done {
                            request_id: request_id.to_string(),
                            doc_version: req.doc_version,
                            reason: CompletionDoneReason::Cancelled,
                        });
                        return;
                    }
                    received_first_token = true;
                    emit(CompletionEvent::DebugTrace {
                        request_id: request_id.to_string(),
                        doc_version: req.doc_version,
                        stage: "raw_delta".into(),
                        payload: text.clone(),
                    });
                    if let Some(clean_delta) = sanitizer.push(&text) {
                        emit(CompletionEvent::DebugTrace {
                            request_id: request_id.to_string(),
                            doc_version: req.doc_version,
                            stage: "clean_delta".into(),
                            payload: clean_delta.clone(),
                        });
                        emit(CompletionEvent::Delta {
                            request_id: request_id.to_string(),
                            doc_version: req.doc_version,
                            text: clean_delta,
                        });
                    }
                    if sanitizer.is_finished() {
                        emit(CompletionEvent::DebugTrace {
                            request_id: request_id.to_string(),
                            doc_version: req.doc_version,
                            stage: "done".into(),
                            payload: "stop (sentence cutoff)".into(),
                        });
                        emit(CompletionEvent::Done {
                            request_id: request_id.to_string(),
                            doc_version: req.doc_version,
                            reason: CompletionDoneReason::Stop,
                        });
                        return;
                    }
                }
                SseLineResult::Ignore => {}
                SseLineResult::Error(msg) => {
                    emit(CompletionEvent::Error {
                        request_id: request_id.to_string(),
                        doc_version: req.doc_version,
                        code: "STREAM_PROVIDER_ERROR".into(),
                        message: msg,
                    });
                    return;
                }
                SseLineResult::Done => {
                    if let Some(clean_delta) = sanitizer.finish() {
                        if !should_abort(state, token, req.doc_version) {
                            emit(CompletionEvent::DebugTrace {
                                request_id: request_id.to_string(),
                                doc_version: req.doc_version,
                                stage: "clean_delta".into(),
                                payload: clean_delta.clone(),
                            });
                            emit(CompletionEvent::Delta {
                                request_id: request_id.to_string(),
                                doc_version: req.doc_version,
                                text: clean_delta,
                            });
                        }
                    }
                    emit(CompletionEvent::DebugTrace {
                        request_id: request_id.to_string(),
                        doc_version: req.doc_version,
                        stage: "done".into(),
                        payload: "stop (SSE [DONE])".into(),
                    });
                    emit(CompletionEvent::Done {
                        request_id: request_id.to_string(),
                        doc_version: req.doc_version,
                        reason: CompletionDoneReason::Stop,
                    });
                    return;
                }
            }
        }
    }

    // Flush any remaining line without trailing newline at EOF.
    if !line_buf.trim().is_empty() && !should_abort(state, token, req.doc_version) {
        match parse_sse_line(&line_buf) {
            SseLineResult::Delta(text) => {
                emit(CompletionEvent::DebugTrace {
                    request_id: request_id.to_string(),
                    doc_version: req.doc_version,
                    stage: "raw_delta".into(),
                    payload: text.clone(),
                });
                if let Some(clean_delta) = sanitizer.push(&text) {
                    emit(CompletionEvent::DebugTrace {
                        request_id: request_id.to_string(),
                        doc_version: req.doc_version,
                        stage: "clean_delta".into(),
                        payload: clean_delta.clone(),
                    });
                    emit(CompletionEvent::Delta {
                        request_id: request_id.to_string(),
                        doc_version: req.doc_version,
                        text: clean_delta,
                    });
                }
            }
            SseLineResult::Error(msg) => {
                emit(CompletionEvent::Error {
                    request_id: request_id.to_string(),
                    doc_version: req.doc_version,
                    code: "STREAM_PROVIDER_ERROR".into(),
                    message: msg,
                });
                return;
            }
            _ => {}
        }
    }

    if !should_abort(state, token, req.doc_version) {
        if let Some(clean_delta) = sanitizer.finish() {
            emit(CompletionEvent::Delta {
                request_id: request_id.to_string(),
                doc_version: req.doc_version,
                text: clean_delta,
            });
        }
        emit(CompletionEvent::Done {
            request_id: request_id.to_string(),
            doc_version: req.doc_version,
            reason: CompletionDoneReason::Stop,
        });
    }
}

pub async fn test_connection_impl(
    state: &AppState,
    req: &TestConnectionRequest,
) -> TestConnectionResponse {
    if req.provider == CompletionProvider::Mock {
        return TestConnectionResponse {
            ok: true,
            resolved_endpoint: "mock://local".into(),
            latency_ms: 0,
            status_code: Some(200),
            message: "本地模拟流可用".into(),
        };
    }

    let resolved_endpoint = normalize_completions_endpoint(&req.endpoint);
    if resolved_endpoint.is_empty() {
        return TestConnectionResponse {
            ok: false,
            resolved_endpoint,
            latency_ms: 0,
            status_code: None,
            message: "请先填写接口地址".into(),
        };
    }

    let model = req.model.trim();
    if model.is_empty() {
        return TestConnectionResponse {
            ok: false,
            resolved_endpoint,
            latency_ms: 0,
            status_code: None,
            message: "请先填写模型名称".into(),
        };
    }

    let budget = Duration::from_millis(req.ttft_timeout_ms.clamp(2000, 20000));
    let started = Instant::now();
    let mut reasoning_mode = ReasoningMode::Disabled;

    loop {
        let mut payload = json!({
            "model": model,
            "stream": false,
            "max_tokens": 16,
            "messages": [
                { "role": "user", "content": "hi" }
            ]
        });
        apply_reasoning_suppression(&mut payload, &resolved_endpoint, reasoning_mode);

        let builder = apply_provider_headers(
            state.http_client.post(&resolved_endpoint).json(&payload),
            &resolved_endpoint,
            req.api_key.as_deref(),
        );

        let remaining = budget.saturating_sub(started.elapsed());
        match timeout(remaining, builder.send()).await {
            Err(_) => {
                return TestConnectionResponse {
                    ok: false,
                    resolved_endpoint,
                    latency_ms: started.elapsed().as_millis() as u64,
                    status_code: None,
                    message: format!("连接超时（>{} ms）", budget.as_millis()),
                };
            }
            Ok(Err(err)) => {
                return TestConnectionResponse {
                    ok: false,
                    resolved_endpoint,
                    latency_ms: started.elapsed().as_millis() as u64,
                    status_code: None,
                    message: format!("网络请求失败: {}", err),
                };
            }
            Ok(Ok(resp)) => {
                let status = resp.status();
                let latency_ms = started.elapsed().as_millis() as u64;
                if status.is_success() {
                    return TestConnectionResponse {
                        ok: true,
                        resolved_endpoint,
                        latency_ms,
                        status_code: Some(status.as_u16()),
                        message: format!("连接成功（{} ms）", latency_ms),
                    };
                }

                let body = resp.text().await.unwrap_or_default();
                let detail = extract_api_error_message(&body, &status.to_string());
                if reasoning_mode == ReasoningMode::Disabled
                    && is_reasoning_param_rejected(status.as_u16(), &detail)
                {
                    reasoning_mode = if is_openrouter_endpoint(&resolved_endpoint) {
                        ReasoningMode::MinimalExcluded
                    } else {
                        ReasoningMode::Omit
                    };
                    continue;
                }

                return TestConnectionResponse {
                    ok: false,
                    resolved_endpoint,
                    latency_ms,
                    status_code: Some(status.as_u16()),
                    message: format!("HTTP {}: {}", status.as_u16(), detail),
                };
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_req(doc_version: u64, ttft_timeout_ms: u64) -> CompletionRequest {
        CompletionRequest {
            request_id: None,
            doc_version,
            prefix: "你好世界".into(),
            suffix: String::new(),
            cursor_offset: 4,
            provider: CompletionProvider::Mock,
            endpoint: String::new(),
            model: "mock".into(),
            api_key: None,
            system_prompt: None,
            max_context_chars: 1000,
            max_tokens: 64,
            ttft_timeout_ms,
        }
    }

    #[tokio::test]
    async fn drops_stream_when_doc_version_advances() {
        let state = AppState::new(None);
        state.advance_doc_version(5);
        let token = state.register_request("req-old".into());
        let req = sample_req(4, 2000);
        let mut events = Vec::new();

        run_completion_stream(&state, "req-old", &req, &token, |e| events.push(e)).await;

        assert_eq!(events.len(), 1);
        assert!(matches!(
            events[0],
            CompletionEvent::Done {
                reason: CompletionDoneReason::Cancelled,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn emits_timeout_when_ttft_exceeded() {
        let state = AppState::new(None);
        state.advance_doc_version(1);
        let token = state.register_request("req-timeout".into());
        let req = sample_req(1, 10);
        let mut events = Vec::new();

        run_completion_stream(&state, "req-timeout", &req, &token, |e| events.push(e)).await;

        assert_eq!(events.len(), 1);
        assert!(matches!(
            events[0],
            CompletionEvent::Done {
                reason: CompletionDoneReason::Timeout,
                ..
            }
        ));
    }
}
