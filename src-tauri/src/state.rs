use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tokio_util::sync::CancellationToken;

pub struct AppState {
    pub initial_file_path: Option<PathBuf>,
    latest_doc_version: AtomicU64,
    inflight_tokens: Mutex<HashMap<String, CancellationToken>>,
    pub http_client: reqwest::Client,
}

impl AppState {
    pub fn new(initial_file_path: Option<PathBuf>) -> Self {
        let http_client = reqwest::Client::builder()
            .pool_idle_timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            initial_file_path,
            latest_doc_version: AtomicU64::new(0),
            inflight_tokens: Mutex::new(HashMap::new()),
            http_client,
        }
    }

    pub fn latest_doc_version(&self) -> u64 {
        self.latest_doc_version.load(Ordering::SeqCst)
    }

    pub fn advance_doc_version(&self, version: u64) {
        self.latest_doc_version.fetch_max(version, Ordering::SeqCst);
    }

    pub fn reset_doc_version(&self, version: u64) {
        self.latest_doc_version.store(version, Ordering::SeqCst);
    }

    pub fn register_request(&self, request_id: String) -> CancellationToken {
        let token = CancellationToken::new();
        if let Ok(mut map) = self.inflight_tokens.lock() {
            map.insert(request_id, token.clone());
        }
        token
    }

    pub fn cancel_except(&self, keep_request_id: Option<&str>) {
        if let Ok(mut map) = self.inflight_tokens.lock() {
            let mut to_remove = Vec::new();
            for (id, token) in map.iter() {
                if keep_request_id.is_some_and(|keep| keep == id) {
                    continue;
                }
                token.cancel();
                to_remove.push(id.clone());
            }
            for id in to_remove {
                map.remove(&id);
            }
        }
    }

    pub fn remove_request(&self, request_id: &str) {
        if let Ok(mut map) = self.inflight_tokens.lock() {
            map.remove(request_id);
        }
    }
}
