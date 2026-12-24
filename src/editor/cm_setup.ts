import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo as cmRedo,
  selectAll as cmSelectAll,
  undo as cmUndo,
} from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import {
  findNext as cmFindNext,
  findPrevious as cmFindPrevious,
  replaceAll as cmReplaceAll,
  replaceNext as cmReplaceNext,
  search,
  SearchQuery,
  setSearchQuery,
} from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
  scrollPastEnd,
  type ViewUpdate,
} from "@codemirror/view";
import { type IpcBridge } from "../bridge/ipc";
import {
  DEFAULT_COMPLETION_CONFIG,
  type CompletionConfig,
  type CompletionEvent,
  type DebugTraceEvent,
} from "../types/protocol";
import {
  appendGhostText,
  clearGhostText,
  getGhostState,
  ghostExtension,
} from "./ghost_extension";
import { ImeGuard } from "./ime_guard";
import { createGhostKeymap } from "./keybindings";
import { markdownHighlighting, markdownLivePreview } from "./md_live_preview";

export type CompletionUiState = "idle" | "streaming" | "timeout" | "error";

export interface DocumentStats {
  chars: number;
  lines: number;
  eol: "CRLF" | "LF";
}

export interface SearchOptions {
  search: string;
  replace: string;
  caseSensitive: boolean;
  regexp: boolean;
  wholeWord: boolean;
}

export interface SearchMatchSummary {
  total: number;
  current: number;
  valid: boolean;
}

export interface EditorCallbacks {
  onDocChange?: (docVersion: number, dirty: boolean) => void;
  onCursorChange?: (line: number, col: number) => void;
  onStatusChange?: (state: CompletionUiState, message?: string) => void;
  onDebugTrace?: (event: DebugTraceEvent) => void;
  onSaveRequested?: () => void;
  onSaveAsRequested?: () => void;
  onNewRequested?: () => void;
  onOpenRequested?: () => void;
  onFindRequested?: () => void;
  onReplaceRequested?: () => void;
  onGotoLineRequested?: () => void;
  onZoomInRequested?: () => void;
  onZoomOutRequested?: () => void;
  onZoomResetRequested?: () => void;
}

/**
 * Extracts Unicode code-point-safe local context around the cursor.
 * Never slices UTF-16 surrogate pairs in half.
 */
export function extractLocalContext(
  docText: string,
  cursorOffset: number,
  maxContextChars: number,
  maxSuffixChars = 256,
): { prefix: string; suffix: string } {
  const safeOffset = Math.max(0, Math.min(cursorOffset, docText.length));
  const rawPrefix = docText.slice(0, safeOffset);
  const rawSuffix = docText.slice(safeOffset);

  const prefixChars = Array.from(rawPrefix);
  const prefix =
    prefixChars.length > maxContextChars
      ? prefixChars.slice(prefixChars.length - maxContextChars).join("")
      : rawPrefix;

  const suffixChars = Array.from(rawSuffix);
  const suffix =
    suffixChars.length > maxSuffixChars
      ? suffixChars.slice(0, maxSuffixChars).join("")
      : rawSuffix;

  return { prefix, suffix };
}

export class GhostWriterEditor {
  public readonly view: EditorView;
  public readonly imeGuard: ImeGuard;

  private docVersion: number;
  private activeRequestId: string | null = null;
  private receivedDeltaForActive = false;
  private localRequestSeq = 0;
  private pendingStartSeq = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private config: CompletionConfig;
  private unlisten: (() => void) | null = null;
  private destroyed = false;

  private readonly lineNumbersCompartment = new Compartment();
  private readonly lineWrapCompartment = new Compartment();
  private readonly fontSizeCompartment = new Compartment();
  private readonly fontFamilyCompartment = new Compartment();
  private readonly livePreviewCompartment = new Compartment();
  private readonly baseExtensions: Extension[];
  private showLineNumbers = true;
  private wordWrap = true;
  private livePreview = true;
  private fontSizePx = 15;
  private fontFamilyCss = "var(--font-sans)";

  constructor(
    parent: HTMLElement,
    initialContent: string,
    initialVersion: number,
    private readonly ipc: IpcBridge,
    private readonly callbacks: EditorCallbacks = {},
    initialConfig: CompletionConfig = DEFAULT_COMPLETION_CONFIG,
  ) {
    this.docVersion = initialVersion;
    this.config = { ...initialConfig };

    this.imeGuard = new ImeGuard({
      onCompositionStart: () => {
        this.clearDebounce();
        clearGhostText(this.view);
        void this.cancelInFlight();
      },
      onCompositionEnd: () => {
        // After composition finishes, do not immediately fire; wait for post-commit pause.
        if (!this.destroyed && !this.imeGuard.isComposing(this.view)) {
          this.scheduleCompletion();
        }
      },
    });

    const ghostKeymap = createGhostKeymap({
      hasActiveCompletion: () =>
        this.activeRequestId !== null || this.debounceTimer !== null,
      onAcceptFull: () => {
        this.clearDebounce();
        void this.cancelInFlight();
        this.callbacks.onStatusChange?.("idle", "");
      },
      onAcceptWord: () => {
        this.clearDebounce();
        void this.cancelInFlight();
        this.callbacks.onStatusChange?.("idle", "");
      },
      onEscape: () => {
        this.clearDebounce();
        void this.cancelInFlight();
        this.callbacks.onStatusChange?.("idle", "已取消续写");
      },
      onSave: () => {
        this.callbacks.onSaveRequested?.();
      },
      onSaveAs: () => {
        this.callbacks.onSaveAsRequested?.();
      },
      onNew: () => {
        this.callbacks.onNewRequested?.();
      },
      onOpen: () => {
        this.callbacks.onOpenRequested?.();
      },
      onFind: () => {
        this.callbacks.onFindRequested?.();
      },
      onReplace: () => {
        this.callbacks.onReplaceRequested?.();
      },
      onGotoLine: () => {
        this.callbacks.onGotoLineRequested?.();
      },
      onZoomIn: () => {
        this.callbacks.onZoomInRequested?.();
      },
      onZoomOut: () => {
        this.callbacks.onZoomOutRequested?.();
      },
      onZoomReset: () => {
        this.callbacks.onZoomResetRequested?.();
      },
    });

    const updateListener = EditorView.updateListener.of((update: ViewUpdate) => {
      this.handleViewUpdate(update);
    });

    this.baseExtensions = [
      history(),
      drawSelection(),
      dropCursor(),
      highlightActiveLine(),
      scrollPastEnd(),
      this.lineNumbersCompartment.of([lineNumbers(), highlightActiveLineGutter()]),
      this.lineWrapCompartment.of(EditorView.lineWrapping),
      this.fontSizeCompartment.of(this.buildFontSizeTheme(this.fontSizePx)),
      this.fontFamilyCompartment.of(this.buildFontFamilyTheme(this.fontFamilyCss)),
      markdown(),
      markdownHighlighting,
      this.livePreviewCompartment.of(markdownLivePreview),
      search({ top: true }),
      placeholder("开始写作… 停顿后自动续写，Tab 采纳，Alt+→ 逐词采纳，Esc 取消"),
      ghostExtension,
      this.imeGuard.extension,
      ghostKeymap,
      keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
      updateListener,
    ];

    const state = EditorState.create({
      doc: initialContent,
      extensions: this.baseExtensions,
    });

    this.view = new EditorView({
      state,
      parent,
    });
  }

  private buildFontSizeTheme(px: number): Extension {
    return EditorView.theme({
      "&": { fontSize: `${px}px` },
    });
  }

  private buildFontFamilyTheme(fontCss: string): Extension {
    return EditorView.theme({
      ".cm-scroller": { fontFamily: fontCss },
      ".cm-content": { fontFamily: fontCss },
    });
  }

  setFontFamily(fontCss: string): void {
    this.fontFamilyCss = fontCss;
    this.view.dispatch({
      effects: this.fontFamilyCompartment.reconfigure(
        this.buildFontFamilyTheme(this.fontFamilyCss),
      ),
    });
  }

  resetDocument(content: string, version = 0): void {
    this.clearDebounce();
    void this.cancelInFlight();
    this.docVersion = version;
    const nextState = EditorState.create({
      doc: content,
      extensions: this.baseExtensions,
    });
    this.view.setState(nextState);
    this.callbacks.onCursorChange?.(1, 1);
    this.callbacks.onStatusChange?.("idle", "");
  }

  setLineNumbers(enabled: boolean): void {
    this.showLineNumbers = enabled;
    this.view.dispatch({
      effects: this.lineNumbersCompartment.reconfigure(
        enabled ? [lineNumbers(), highlightActiveLineGutter()] : [],
      ),
    });
  }

  isLineNumbersEnabled(): boolean {
    return this.showLineNumbers;
  }

  setWordWrap(enabled: boolean): void {
    this.wordWrap = enabled;
    this.view.dispatch({
      effects: this.lineWrapCompartment.reconfigure(
        enabled ? EditorView.lineWrapping : [],
      ),
    });
  }

  isWordWrapEnabled(): boolean {
    return this.wordWrap;
  }

  setLivePreview(enabled: boolean): void {
    this.livePreview = enabled;
    this.view.dispatch({
      effects: this.livePreviewCompartment.reconfigure(
        enabled ? markdownLivePreview : [],
      ),
    });
  }

  isLivePreviewEnabled(): boolean {
    return this.livePreview;
  }

  setFontSize(px: number): number {
    this.fontSizePx = Math.max(12, Math.min(28, px));
    this.view.dispatch({
      effects: this.fontSizeCompartment.reconfigure(
        this.buildFontSizeTheme(this.fontSizePx),
      ),
    });
    return this.fontSizePx;
  }

  getFontSize(): number {
    return this.fontSizePx;
  }

  undo(): void {
    cmUndo(this.view);
    this.view.focus();
  }

  redo(): void {
    cmRedo(this.view);
    this.view.focus();
  }

  selectAll(): void {
    cmSelectAll(this.view);
    this.view.focus();
  }

  getSelectedText(): string {
    const sel = this.view.state.selection.main;
    if (sel.empty) {
      return "";
    }
    return this.view.state.doc.sliceString(sel.from, sel.to);
  }

  setSearch(opts: SearchOptions): SearchMatchSummary {
    const query = new SearchQuery({
      search: opts.search,
      replace: opts.replace,
      caseSensitive: opts.caseSensitive,
      regexp: opts.regexp,
      wholeWord: opts.wholeWord,
    });
    this.view.dispatch({ effects: setSearchQuery.of(query) });
    return this.countSearchMatches(query);
  }

  clearSearch(): void {
    const empty = new SearchQuery({ search: "" });
    this.view.dispatch({ effects: setSearchQuery.of(empty) });
  }

  findNext(opts: SearchOptions): SearchMatchSummary {
    const query = new SearchQuery(opts);
    this.view.dispatch({ effects: setSearchQuery.of(query) });
    cmFindNext(this.view);
    return this.countSearchMatches(query);
  }

  findPrevious(opts: SearchOptions): SearchMatchSummary {
    const query = new SearchQuery(opts);
    this.view.dispatch({ effects: setSearchQuery.of(query) });
    cmFindPrevious(this.view);
    return this.countSearchMatches(query);
  }

  replaceNext(opts: SearchOptions): SearchMatchSummary {
    const query = new SearchQuery(opts);
    this.view.dispatch({ effects: setSearchQuery.of(query) });
    cmReplaceNext(this.view);
    return this.countSearchMatches(query);
  }

  replaceAll(opts: SearchOptions): SearchMatchSummary {
    const query = new SearchQuery(opts);
    this.view.dispatch({ effects: setSearchQuery.of(query) });
    cmReplaceAll(this.view);
    return this.countSearchMatches(query);
  }

  private countSearchMatches(query: SearchQuery): SearchMatchSummary {
    if (!query.search) {
      return { total: 0, current: 0, valid: true };
    }
    if (!query.valid) {
      return { total: 0, current: 0, valid: false };
    }
    const cursor = query.getCursor(this.view.state.doc);
    const sel = this.view.state.selection.main;
    let total = 0;
    let current = 0;
    for (let item = cursor.next(); !item.done; item = cursor.next()) {
      total += 1;
      if (item.value.from === sel.from && item.value.to === sel.to) {
        current = total;
      }
      if (total >= 5000) {
        break;
      }
    }
    return { total, current, valid: true };
  }

  gotoLine(lineNumber: number): void {
    const total = this.view.state.doc.lines;
    const clamped = Math.max(1, Math.min(total, Math.floor(lineNumber)));
    const line = this.view.state.doc.line(clamped);
    this.view.dispatch({
      selection: { anchor: line.from },
      scrollIntoView: true,
    });
    this.view.focus();
  }

  getStats(): DocumentStats {
    const text = this.view.state.doc.toString();
    return {
      chars: Array.from(text).length,
      lines: this.view.state.doc.lines,
      eol: text.includes("\r\n") ? "CRLF" : "LF",
    };
  }

  async attachEvents(): Promise<void> {
    if (this.unlisten) {
      return;
    }
    this.unlisten = await this.ipc.onCompletionEvent((event) => {
      this.handleCompletionEvent(event);
    });
  }

  getDocVersion(): number {
    return this.docVersion;
  }

  getActiveRequestId(): string | null {
    return this.activeRequestId;
  }

  getContent(): string {
    return this.view.state.doc.toString();
  }

  getConfig(): CompletionConfig {
    return { ...this.config };
  }

  updateConfig(next: CompletionConfig): void {
    this.config = { ...next };
  }

  /**
   * Handles incoming Rust -> Frontend completion events with strict race-condition dropping.
   */
  handleCompletionEvent(event: CompletionEvent): void {
    if (this.destroyed) {
      return;
    }
    if (event.type === "debugTrace") {
      this.callbacks.onDebugTrace?.(event);
      return;
    }
    // Invariant #2: drop any event whose requestId or docVersion does not match current state.
    if (
      event.requestId !== this.activeRequestId ||
      event.docVersion !== this.docVersion
    ) {
      return;
    }
    if (event.type === "done") {
      this.activeRequestId = null;
      const gotDelta = this.receivedDeltaForActive;
      this.receivedDeltaForActive = false;
      if (event.reason === "timeout") {
        this.callbacks.onStatusChange?.("timeout", "首字响应超时");
      } else if (event.reason === "cancelled") {
        this.callbacks.onStatusChange?.("idle", "");
      } else if (!gotDelta) {
        this.callbacks.onStatusChange?.(
          "idle",
          "模型未返回续写正文（若为推理模型可调大最大续写 Token）",
        );
      } else {
        this.callbacks.onStatusChange?.("idle", "");
      }
      return;
    }

    if (event.type === "error") {
      this.activeRequestId = null;
      this.receivedDeltaForActive = false;
      this.callbacks.onStatusChange?.("error", `${event.code}: ${event.message}`);
      return;
    }

    // Invariant #1: never render ghost text during active IME composition.
    if (this.imeGuard.isComposing(this.view)) {
      return;
    }

    const selection = this.view.state.selection.main;
    if (!selection.empty) {
      return;
    }

    if (event.type === "delta") {
      if (event.text.length === 0) {
        return;
      }
      this.receivedDeltaForActive = true;
      appendGhostText(this.view, {
        pos: selection.head,
        text: event.text,
        requestId: event.requestId,
        docVersion: event.docVersion,
      });
      this.callbacks.onStatusChange?.("streaming", "");
    }
  }

  private handleViewUpdate(update: ViewUpdate): void {
    if (update.selectionSet || update.docChanged) {
      const main = update.state.selection.main;
      const line = update.state.doc.lineAt(main.head);
      this.callbacks.onCursorChange?.(line.number, main.head - line.from + 1);
    }

    if (update.docChanged) {
      this.docVersion += 1;
      this.clearDebounce();
      if (this.activeRequestId !== null) {
        this.callbacks.onStatusChange?.("idle", "");
      }
      void this.cancelInFlight();
      this.callbacks.onDocChange?.(this.docVersion, true);

      const isUndoOrRedo = update.transactions.some(
        (tr) => tr.isUserEvent("undo") || tr.isUserEvent("redo"),
      );
      const isGhostAccept = update.transactions.some((tr) =>
        tr.isUserEvent("input.complete"),
      );

      // Invariant #1: never schedule debounce or completion during IME composition.
      if (this.imeGuard.isComposing(this.view)) {
        return;
      }

      // Do not immediately re-trigger on undo/redo or when partial ghost text still remains.
      if (isUndoOrRedo) {
        this.callbacks.onStatusChange?.("idle", "");
        return;
      }

      if (isGhostAccept && getGhostState(this.view) !== null) {
        return;
      }

      if (update.state.selection.main.empty && update.state.doc.length > 0) {
        this.scheduleCompletion();
      }
      return;
    }

    if (update.selectionSet && !update.docChanged) {
      // Moving the cursor cancels pending debounce and in-flight stream.
      this.clearDebounce();
      if (this.activeRequestId !== null) {
        void this.cancelInFlight();
        this.callbacks.onStatusChange?.("idle", "");
      }
    }
  }

  private scheduleCompletion(): void {
    this.clearDebounce();
    if (this.imeGuard.isComposing(this.view)) {
      return;
    }

    const scheduledVersion = this.docVersion;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.triggerCompletion(scheduledVersion);
    }, this.config.debounceMs);
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private async cancelInFlight(keepRequestId?: string): Promise<void> {
    if (!keepRequestId) {
      this.activeRequestId = null;
      this.receivedDeltaForActive = false;
    }
    this.pendingStartSeq += 1;
    try {
      await this.ipc.cancelCompletion(keepRequestId, this.docVersion);
    } catch {
      // Cancellation is best-effort; stale events are still dropped by version/requestId checks.
    }
  }

  private nextRequestId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `gw-${Date.now()}-${++this.localRequestSeq}`;
  }

  private async triggerCompletion(expectedVersion: number): Promise<void> {
    if (this.destroyed) {
      return;
    }
    if (expectedVersion !== this.docVersion) {
      return;
    }
    if (this.imeGuard.isComposing(this.view)) {
      return;
    }

    const selection = this.view.state.selection.main;
    if (!selection.empty) {
      return;
    }

    const docText = this.view.state.doc.toString();
    if (docText.trim().length === 0) {
      return;
    }

    const { prefix, suffix } = extractLocalContext(
      docText,
      selection.head,
      this.config.maxContextChars,
    );

    const startSeq = ++this.pendingStartSeq;
    const preAssignedId = this.nextRequestId();
    // Set activeRequestId BEFORE invoke so fast SSE events arriving before invoke resolves are never dropped.
    this.activeRequestId = preAssignedId;
    this.receivedDeltaForActive = false;
    this.callbacks.onStatusChange?.("streaming", "");

    try {
      const requestId = await this.ipc.startCompletion({
        requestId: preAssignedId,
        docVersion: expectedVersion,
        prefix,
        suffix,
        cursorOffset: selection.head,
        provider: this.config.provider,
        endpoint: this.config.endpoint,
        model: this.config.model,
        apiKey: this.config.apiKey || undefined,
        systemPrompt: this.config.systemPrompt || undefined,
        maxContextChars: this.config.maxContextChars,
        maxTokens: this.config.maxTokens,
        ttftTimeoutMs: this.config.ttftTimeoutMs,
      });

      // If the document changed, IME started, or another request superseded this while awaiting invoke:
      if (
        this.destroyed ||
        startSeq !== this.pendingStartSeq ||
        expectedVersion !== this.docVersion ||
        this.imeGuard.isComposing(this.view)
      ) {
        if (this.activeRequestId === preAssignedId || this.activeRequestId === requestId) {
          this.activeRequestId = null;
          this.receivedDeltaForActive = false;
          this.callbacks.onStatusChange?.("idle", "");
        }
        await this.ipc.cancelCompletion(undefined, this.docVersion).catch(() => {});
        return;
      }

      this.activeRequestId = requestId;
      await this.ipc.cancelCompletion(requestId, this.docVersion).catch(() => {});
    } catch (err) {
      if (startSeq === this.pendingStartSeq && expectedVersion === this.docVersion) {
        this.activeRequestId = null;
        this.receivedDeltaForActive = false;
        const message = err instanceof Error ? err.message : String(err);
        this.callbacks.onStatusChange?.("error", message);
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.clearDebounce();
    void this.cancelInFlight();
    this.unlisten?.();
    this.unlisten = null;
    this.view.destroy();
  }
}
