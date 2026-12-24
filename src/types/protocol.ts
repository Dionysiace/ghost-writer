export type CompletionProvider = "openai_compatible" | "mock";

export const DEFAULT_SYSTEM_PROMPT = `你是光标处句尾补全引擎。直接从用户上文的最后一个字接着写，只补全当前正在写的这一句话，到本句结束标点（。！？.!?）立即停止。
严格规则：
1. 严禁重复上文末尾的任何字词或句子，直接输出尚未写出的后续部分。
2. 严禁输出“续写：”“续写内容：”“补全：”等任何标签、前缀、引号或说明。
3. 只补全当前这一句话，不要换行，不要继续写第二句或整段。
4. 保持与上文一致的语言和语气。`;

export interface CompletionConfig {
  provider: CompletionProvider;
  endpoint: string;
  model: string;
  apiKey: string;
  systemPrompt: string;
  debounceMs: number;
  ttftTimeoutMs: number;
  maxContextChars: number;
  maxTokens: number;
}

export const DEFAULT_COMPLETION_CONFIG: CompletionConfig = {
  provider: "openai_compatible",
  endpoint: "http://localhost:11434/v1/chat/completions",
  model: "qwen2.5:7b",
  apiKey: "",
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  debounceMs: 450,
  ttftTimeoutMs: 8000,
  maxContextChars: 2000,
  maxTokens: 64,
};

export interface InitialFileResponse {
  filePath: string | null;
  content: string;
  docVersion: number;
  modifiedMs: number | null;
}

export interface SaveFileRequest {
  path: string;
  content: string;
  docVersion: number;
  expectedModifiedMs?: number | null;
  force?: boolean;
}

export interface SaveFileResponse {
  saved: boolean;
  modifiedMs: number | null;
  docVersion: number;
  conflict: boolean;
  conflictMessage: string | null;
}

export type SaveFormat = "md" | "txt" | "docx" | "pdf";

export interface SaveFileAsResponse {
  filePath: string | null;
  saved: boolean;
  exported: boolean;
  format: string | null;
  modifiedMs: number | null;
  docVersion: number;
}

export interface CompletionRequest {
  requestId?: string;
  docVersion: number;
  prefix: string;
  suffix: string;
  cursorOffset: number;
  provider: CompletionProvider;
  endpoint: string;
  model: string;
  apiKey?: string;
  systemPrompt?: string;
  maxContextChars: number;
  maxTokens: number;
  ttftTimeoutMs: number;
}

export interface TestConnectionRequest {
  provider: CompletionProvider;
  endpoint: string;
  model: string;
  apiKey?: string;
  ttftTimeoutMs: number;
}

export interface TestConnectionResponse {
  ok: boolean;
  resolvedEndpoint: string;
  latencyMs: number;
  statusCode: number | null;
  message: string;
}

export type CompletionDoneReason = "stop" | "cancelled" | "timeout";

export type DebugTraceEvent = {
  type: "debugTrace";
  requestId: string;
  docVersion: number;
  stage: "request" | "raw_delta" | "clean_delta" | "done" | "error";
  payload: string;
};

export type CompletionEvent =
  | {
      type: "delta";
      requestId: string;
      docVersion: number;
      text: string;
    }
  | {
      type: "done";
      requestId: string;
      docVersion: number;
      reason: CompletionDoneReason;
    }
  | {
      type: "error";
      requestId: string;
      docVersion: number;
      code: string;
      message: string;
    }
  | DebugTraceEvent;

export const COMPLETION_EVENT_NAME = "completion-event";
