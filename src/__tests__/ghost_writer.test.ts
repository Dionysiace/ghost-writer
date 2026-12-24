import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { undo } from "@codemirror/commands";

beforeAll(() => {
  if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList;
  }
});
import type { IpcBridge } from "../bridge/ipc";
import {
  extractLocalContext,
  GhostWriterEditor,
  type CompletionUiState,
} from "../editor/cm_setup";
import {
  acceptFullGhost,
  acceptNextWordGhost,
  clearGhostText,
  getGhostState,
  takeNextWord,
} from "../editor/ghost_extension";
import {
  DEFAULT_COMPLETION_CONFIG,
  type CompletionEvent,
  type CompletionRequest,
} from "../types/protocol";

class FakeIpcBridge implements IpcBridge {
  public startedRequests: Array<{ id: string; req: CompletionRequest }> = [];
  public cancelCalls: Array<{ keepRequestId?: string; docVersion?: number }> = [];
  private listener: ((event: CompletionEvent) => void) | null = null;
  private seq = 0;

  async openInitialFile() {
    return { filePath: null, content: "", docVersion: 0, modifiedMs: null };
  }

  async newDocument() {
    return;
  }

  async openFilePath(path: string) {
    return { filePath: path, content: "", docVersion: 0, modifiedMs: null };
  }

  async openFileDialog() {
    return null;
  }

  async saveFileAsDialog(_content: string, docVersion: number) {
    return {
      filePath: "demo.md",
      saved: true,
      exported: false,
      format: "md",
      modifiedMs: Date.now(),
      docVersion,
    };
  }

  async saveFileAtomic() {
    return {
      saved: true,
      modifiedMs: Date.now(),
      docVersion: 0,
      conflict: false,
      conflictMessage: null,
    };
  }

  async startCompletion(req: CompletionRequest): Promise<string> {
    const id = req.requestId || `req-${++this.seq}`;
    this.startedRequests.push({ id, req });
    return id;
  }

  async cancelCompletion(keepRequestId?: string, docVersion?: number): Promise<void> {
    this.cancelCalls.push({ keepRequestId, docVersion });
  }

  async testConnection() {
    return {
      ok: true,
      resolvedEndpoint: "mock://local",
      latencyMs: 1,
      statusCode: 200,
      message: "ok",
    };
  }

  async onCompletionEvent(handler: (event: CompletionEvent) => void) {
    this.listener = handler;
    return () => {
      this.listener = null;
    };
  }

  emit(event: CompletionEvent): void {
    this.listener?.(event);
  }
}

describe("Ghost Writer engineering invariants", () => {
  let host: HTMLDivElement;
  let ipc: FakeIpcBridge;
  let editor: GhostWriterEditor;
  let statuses: Array<{ state: CompletionUiState; message?: string }>;

  beforeEach(async () => {
    vi.useFakeTimers();
    host = document.createElement("div");
    document.body.appendChild(host);
    ipc = new FakeIpcBridge();
    statuses = [];

    editor = new GhostWriterEditor(
      host,
      "",
      0,
      ipc,
      {
        onStatusChange: (state, message) => statuses.push({ state, message }),
      },
      {
        ...DEFAULT_COMPLETION_CONFIG,
        debounceMs: 200,
      },
    );
    await editor.attachEvents();
  });

  afterEach(() => {
    editor.destroy();
    host.remove();
    vi.useRealTimers();
  });

  it("blocks debounce and start_completion during IME composition and clears on Esc", async () => {
    const contentDom = editor.view.contentDOM;

    // Start Chinese IME composition
    contentDom.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    expect(editor.imeGuard.isComposing(editor.view)).toBe(true);

    // Type pinyin characters while composing
    editor.view.dispatch({
      changes: { from: 0, to: 0, insert: "nihao" },
      selection: { anchor: 5 },
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(ipc.startedRequests.length).toBe(0);

    // Finish composition
    contentDom.dispatchEvent(new Event("compositionend", { bubbles: true }));
    expect(editor.imeGuard.isComposing(editor.view)).toBe(false);

    // Wait for post-composition debounce
    await vi.advanceTimersByTimeAsync(250);
    expect(ipc.startedRequests.length).toBe(1);
    const first = ipc.startedRequests[0];

    // Stream delta
    ipc.emit({
      type: "delta",
      requestId: first.id,
      docVersion: first.req.docVersion,
      text: "，世界",
    });
    expect(getGhostState(editor.view)?.text).toBe("，世界");

    // Simulate Esc: clear ghost & cancel
    clearGhostText(editor.view);
    await ipc.cancelCompletion(undefined, editor.getDocVersion());
    expect(getGhostState(editor.view)).toBeNull();

    // Another rapid composition + stale chunk must NOT backfill
    contentDom.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    ipc.emit({
      type: "delta",
      requestId: first.id,
      docVersion: first.req.docVersion,
      text: "不应该回填",
    });
    expect(getGhostState(editor.view)).toBeNull();
  });

  it("drops stale requestId and stale docVersion events", async () => {
    editor.view.dispatch({
      changes: { from: 0, to: 0, insert: "Hello" },
      selection: { anchor: 5 },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(ipc.startedRequests.length).toBe(1);
    const req1 = ipc.startedRequests[0];

    // Wrong requestId is dropped
    ipc.emit({
      type: "delta",
      requestId: "stale-id",
      docVersion: req1.req.docVersion,
      text: " wrong",
    });
    expect(getGhostState(editor.view)).toBeNull();

    // User types again -> docVersion increments, activeRequestId cleared
    editor.view.dispatch({
      changes: { from: 5, to: 5, insert: " world" },
      selection: { anchor: 11 },
    });

    // Late delta from req1 must be dropped
    ipc.emit({
      type: "delta",
      requestId: req1.id,
      docVersion: req1.req.docVersion,
      text: " stale",
    });
    expect(getGhostState(editor.view)).toBeNull();
    expect(editor.getContent()).toBe("Hello world");
  });

  it("keeps ghost text isolated from document buffer and Undo stack", async () => {
    editor.view.dispatch({
      changes: { from: 0, to: 0, insert: "第一句" },
      selection: { anchor: 3 },
      userEvent: "input.type",
    });
    await vi.advanceTimersByTimeAsync(250);
    const req = ipc.startedRequests[0];

    ipc.emit({
      type: "delta",
      requestId: req.id,
      docVersion: req.req.docVersion,
      text: "，幽灵续写内容",
    });

    // Ghost text is rendered in StateField, NOT in document buffer
    expect(getGhostState(editor.view)?.text).toBe("，幽灵续写内容");
    expect(editor.getContent()).toBe("第一句");

    // Ctrl+Z (undo) only undoes real user input and clears ghost without residue
    undo(editor.view);
    expect(editor.getContent()).toBe("");
    expect(getGhostState(editor.view)).toBeNull();
  });

  it("supports Tab full accept and Alt+ArrowRight word-by-word accept", async () => {
    editor.view.dispatch({
      changes: { from: 0, to: 0, insert: "Hello" },
      selection: { anchor: 5 },
    });
    await vi.advanceTimersByTimeAsync(250);
    const req = ipc.startedRequests[0];

    ipc.emit({
      type: "delta",
      requestId: req.id,
      docVersion: req.req.docVersion,
      text: " brave new world",
    });

    // Accept one word via Alt+ArrowRight
    expect(acceptNextWordGhost(editor.view)).toBe(true);
    expect(editor.getContent()).toBe("Hello brave");
    expect(getGhostState(editor.view)?.text).toBe(" new world");

    // Accept remaining via Tab
    expect(acceptFullGhost(editor.view)).toBe(true);
    expect(editor.getContent()).toBe("Hello brave new world");
    expect(getGhostState(editor.view)).toBeNull();

    // Verify CJK word boundary splitting
    const cjk = takeNextWord("人工智能系统");
    expect(cjk.accepted.length).toBeGreaterThan(0);
    expect(cjk.accepted + cjk.remaining).toBe("人工智能系统");
  });

  it("recovers cleanly after timeout and network error", async () => {
    editor.view.dispatch({
      changes: { from: 0, to: 0, insert: "测试超时" },
      selection: { anchor: 4 },
    });
    await vi.advanceTimersByTimeAsync(250);
    const req1 = ipc.startedRequests[0];

    // Simulate TTFT timeout
    ipc.emit({
      type: "done",
      requestId: req1.id,
      docVersion: req1.req.docVersion,
      reason: "timeout",
    });
    expect(editor.getActiveRequestId()).toBeNull();
    expect(statuses.some((s) => s.state === "timeout")).toBe(true);

    // Next edit triggers a new request and simulates network error
    editor.view.dispatch({
      changes: { from: 4, to: 4, insert: "继续" },
      selection: { anchor: 6 },
    });
    await vi.advanceTimersByTimeAsync(250);
    const req2 = ipc.startedRequests[1];

    ipc.emit({
      type: "error",
      requestId: req2.id,
      docVersion: req2.req.docVersion,
      code: "NETWORK_ERROR",
      message: "connection refused",
    });
    expect(editor.getActiveRequestId()).toBeNull();
    expect(statuses.some((s) => s.state === "error")).toBe(true);

    // Third edit recovers cleanly and renders ghost text
    editor.view.dispatch({
      changes: { from: 6, to: 6, insert: "写作" },
      selection: { anchor: 8 },
    });
    await vi.advanceTimersByTimeAsync(250);
    const req3 = ipc.startedRequests[2];

    ipc.emit({
      type: "delta",
      requestId: req3.id,
      docVersion: req3.req.docVersion,
      text: "成功恢复。",
    });
    expect(getGhostState(editor.view)?.text).toBe("成功恢复。");
  });

  it("extracts local context safely across UTF-16 surrogate pairs", () => {
    const text = "中文🚀✨测试ABC";
    const { prefix, suffix } = extractLocalContext(text, text.length - 3, 4);
    expect(prefix).toBe("🚀✨测试");
    expect(suffix).toBe("ABC");
  });
});
