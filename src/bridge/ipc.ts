import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  COMPLETION_EVENT_NAME,
  type CompletionEvent,
  type CompletionRequest,
  type InitialFileResponse,
  type SaveFileAsResponse,
  type SaveFileRequest,
  type SaveFileResponse,
  type SaveFormat,
  type TestConnectionRequest,
  type TestConnectionResponse,
} from "../types/protocol";

export interface IpcBridge {
  openInitialFile(): Promise<InitialFileResponse>;
  newDocument(): Promise<void>;
  openFilePath(path: string): Promise<InitialFileResponse>;
  openFileDialog(): Promise<InitialFileResponse | null>;
  saveFileAsDialog(
    content: string,
    docVersion: number,
    suggestedName?: string,
    preferredFormat?: SaveFormat,
  ): Promise<SaveFileAsResponse>;
  saveFileAtomic(req: SaveFileRequest): Promise<SaveFileResponse>;
  startCompletion(req: CompletionRequest): Promise<string>;
  cancelCompletion(keepRequestId?: string, docVersion?: number): Promise<void>;
  testConnection(req: TestConnectionRequest): Promise<TestConnectionResponse>;
  onCompletionEvent(handler: (event: CompletionEvent) => void): Promise<UnlistenFn>;
}

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

class TauriIpcBridge implements IpcBridge {
  async openInitialFile(): Promise<InitialFileResponse> {
    return invoke<InitialFileResponse>("open_initial_file");
  }

  async newDocument(): Promise<void> {
    await invoke<void>("new_document");
  }

  async openFilePath(path: string): Promise<InitialFileResponse> {
    return invoke<InitialFileResponse>("open_file_path", { path });
  }

  async openFileDialog(): Promise<InitialFileResponse | null> {
    return invoke<InitialFileResponse | null>("open_file_dialog");
  }

  async saveFileAsDialog(
    content: string,
    docVersion: number,
    suggestedName?: string,
    preferredFormat?: SaveFormat,
  ): Promise<SaveFileAsResponse> {
    return invoke<SaveFileAsResponse>("save_file_as_dialog", {
      content,
      docVersion,
      suggestedName: suggestedName ?? null,
      preferredFormat: preferredFormat ?? null,
    });
  }

  async saveFileAtomic(req: SaveFileRequest): Promise<SaveFileResponse> {
    return invoke<SaveFileResponse>("save_file_atomic", {
      path: req.path,
      content: req.content,
      docVersion: req.docVersion,
      expectedModifiedMs: req.expectedModifiedMs ?? null,
      force: req.force ?? false,
    });
  }

  async startCompletion(req: CompletionRequest): Promise<string> {
    return invoke<string>("start_completion", { req });
  }

  async cancelCompletion(keepRequestId?: string, docVersion?: number): Promise<void> {
    await invoke<void>("cancel_completion", {
      keepRequestId: keepRequestId ?? null,
      docVersion: docVersion ?? null,
    });
  }

  async testConnection(req: TestConnectionRequest): Promise<TestConnectionResponse> {
    return invoke<TestConnectionResponse>("test_connection", { req });
  }

  async onCompletionEvent(handler: (event: CompletionEvent) => void): Promise<UnlistenFn> {
    return listen<CompletionEvent>(COMPLETION_EVENT_NAME, (evt) => {
      handler(evt.payload);
    });
  }
}

/**
 * Browser-only fallback bridge used when previewing UI via `vite dev` outside Tauri.
 */
class BrowserFallbackBridge implements IpcBridge {
  private listeners = new Set<(event: CompletionEvent) => void>();
  private timers = new Map<string, number[]>();
  private seq = 0;

  async openInitialFile(): Promise<InitialFileResponse> {
    return {
      filePath: null,
      content: "",
      docVersion: 0,
      modifiedMs: null,
    };
  }

  async newDocument(): Promise<void> {
    await this.cancelCompletion();
  }

  async openFilePath(path: string): Promise<InitialFileResponse> {
    return {
      filePath: path,
      content: "",
      docVersion: 0,
      modifiedMs: null,
    };
  }

  async openFileDialog(): Promise<InitialFileResponse | null> {
    return null;
  }

  async saveFileAsDialog(
    _content: string,
    docVersion: number,
    suggestedName?: string,
    preferredFormat?: SaveFormat,
  ): Promise<SaveFileAsResponse> {
    const fmt = preferredFormat ?? "md";
    return {
      filePath: suggestedName || `未命名.${fmt}`,
      saved: true,
      exported: fmt === "docx" || fmt === "pdf",
      format: fmt,
      modifiedMs: Date.now(),
      docVersion,
    };
  }

  async saveFileAtomic(req: SaveFileRequest): Promise<SaveFileResponse> {
    return {
      saved: true,
      modifiedMs: Date.now(),
      docVersion: req.docVersion,
      conflict: false,
      conflictMessage: null,
    };
  }

  async startCompletion(req: CompletionRequest): Promise<string> {
    const requestId = req.requestId || `mock-${++this.seq}`;
    const chunks = ["，这里是一段", "本地模拟的", "流式幽灵续写。"];
    const activeTimers: number[] = [];

    chunks.forEach((chunk, idx) => {
      const id = window.setTimeout(() => {
        this.emit({
          type: "delta",
          requestId,
          docVersion: req.docVersion,
          text: chunk,
        });
      }, 120 * (idx + 1));
      activeTimers.push(id);
    });

    const doneId = window.setTimeout(() => {
      this.timers.delete(requestId);
      this.emit({
        type: "done",
        requestId,
        docVersion: req.docVersion,
        reason: "stop",
      });
    }, 120 * (chunks.length + 1));
    activeTimers.push(doneId);

    this.timers.set(requestId, activeTimers);
    return requestId;
  }

  async cancelCompletion(keepRequestId?: string): Promise<void> {
    for (const [id, timerIds] of this.timers.entries()) {
      if (keepRequestId && id === keepRequestId) {
        continue;
      }
      timerIds.forEach((t) => window.clearTimeout(t));
      this.timers.delete(id);
    }
  }

  async testConnection(req: TestConnectionRequest): Promise<TestConnectionResponse> {
    return {
      ok: true,
      resolvedEndpoint: req.provider === "mock" ? "mock://local" : req.endpoint,
      latencyMs: 1,
      statusCode: 200,
      message: "浏览器预览模式连接正常",
    };
  }

  async onCompletionEvent(handler: (event: CompletionEvent) => void): Promise<UnlistenFn> {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  private emit(event: CompletionEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export function createIpcBridge(): IpcBridge {
  return isTauriRuntime() ? new TauriIpcBridge() : new BrowserFallbackBridge();
}
