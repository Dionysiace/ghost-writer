import "./styles.css";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { createIpcBridge } from "./bridge/ipc";
import {
  GhostWriterEditor,
  type CompletionUiState,
  type SearchOptions,
} from "./editor/cm_setup";
import { loadLocale, MESSAGES, saveLocale, type Locale } from "./i18n";
import {
  DEFAULT_COMPLETION_CONFIG,
  DEFAULT_SYSTEM_PROMPT,
  type CompletionConfig,
  type CompletionProvider,
  type DebugTraceEvent,
  type SaveFormat,
} from "./types/protocol";

const CONFIG_STORAGE_KEY = "ghost-writer:config:v1";
const FONT_STORAGE_KEY = "ghost-writer:font:v1";
const WINDOW_SIZE_STORAGE_KEY = "ghost-writer:window-size:v1";

interface SavedWindowSize {
  width: number;
  height: number;
}

function loadSavedWindowSize(): SavedWindowSize | null {
  try {
    const raw = localStorage.getItem(WINDOW_SIZE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedWindowSize>;
    if (
      typeof parsed.width === "number" &&
      typeof parsed.height === "number" &&
      parsed.width >= 640 &&
      parsed.height >= 460
    ) {
      return {
        width: Math.min(3840, Math.round(parsed.width)),
        height: Math.min(2160, Math.round(parsed.height)),
      };
    }
  } catch {
    // Ignore storage errors.
  }
  return null;
}

function saveWindowSize(width: number, height: number): void {
  if (width < 640 || height < 460) {
    return;
  }
  try {
    localStorage.setItem(
      WINDOW_SIZE_STORAGE_KEY,
      JSON.stringify({ width: Math.round(width), height: Math.round(height) }),
    );
  } catch {
    // Ignore storage errors.
  }
}

type FontKey = "system" | "yahei" | "serif" | "kaiti" | "mono";

const FONT_FAMILIES: Record<FontKey, string> = {
  system: '"Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
  yahei: '"Microsoft YaHei", "PingFang SC", sans-serif',
  serif: '"Songti SC", "SimSun", "Noto Serif SC", Georgia, serif',
  kaiti: '"LXGW WenKai", "KaiTi", "Kaiti SC", "STKaiti", serif',
  mono: '"Cascadia Mono", "JetBrains Mono", Consolas, monospace',
};

function loadFontKey(): FontKey {
  try {
    const saved = localStorage.getItem(FONT_STORAGE_KEY) as FontKey | null;
    if (saved && saved in FONT_FAMILIES) {
      return saved;
    }
  } catch {
    // Ignore storage errors.
  }
  return "system";
}

function saveFontKey(key: FontKey): void {
  try {
    localStorage.setItem(FONT_STORAGE_KEY, key);
  } catch {
    // Ignore storage errors.
  }
}

function loadConfig(): CompletionConfig {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_COMPLETION_CONFIG };
    }
    const parsed = JSON.parse(raw) as Partial<CompletionConfig>;
    return {
      ...DEFAULT_COMPLETION_CONFIG,
      ...parsed,
    };
  } catch {
    return { ...DEFAULT_COMPLETION_CONFIG };
  }
}

function saveConfig(config: CompletionConfig): void {
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
}

function fileBaseName(filePath: string | null, untitledLabel: string): string {
  if (!filePath) {
    return untitledLabel;
  }
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

async function bootstrap(): Promise<void> {
  const editorHost = document.getElementById("editor-host");
  const fileNameEl = document.getElementById("file-name");
  const filePathEl = document.getElementById("file-path");
  const dirtyEl = document.getElementById("dirty-indicator");
  const completionStatusEl = document.getElementById("completion-status");
  const docStatsEl = document.getElementById("doc-stats");
  const cursorPosEl = document.getElementById("cursor-pos");
  const eolModeEl = document.getElementById("eol-mode");
  const statusMessageEl = document.getElementById("status-message");

  const chkLineNumbers = document.getElementById("chk-line-numbers");
  const chkWordWrap = document.getElementById("chk-word-wrap");
  const chkMdPreview = document.getElementById("chk-md-preview");
  const chkDebugSidebar = document.getElementById("chk-debug-sidebar");

  const findBarEl = document.getElementById("find-replace-bar");
  const replaceRowEl = document.getElementById("replace-row");
  const findInput = document.getElementById("find-input") as HTMLInputElement | null;
  const replaceInput = document.getElementById("replace-input") as HTMLInputElement | null;
  const findCountEl = document.getElementById("find-count");
  const btnFindCase = document.getElementById("btn-find-case");
  const btnFindWord = document.getElementById("btn-find-word");
  const btnFindRegex = document.getElementById("btn-find-regex");
  const btnFindPrev = document.getElementById("btn-find-prev");
  const btnFindNext = document.getElementById("btn-find-next");
  const btnReplaceOne = document.getElementById("btn-replace-one");
  const btnReplaceAll = document.getElementById("btn-replace-all");
  const btnCloseFind = document.getElementById("btn-close-find");

  const debugSidebarEl = document.getElementById("debug-sidebar");
  const debugMetaEl = document.getElementById("debug-meta");
  const debugRequestEl = document.getElementById("debug-request");
  const debugRawEl = document.getElementById("debug-raw-response");
  const debugCleanEl = document.getElementById("debug-clean-response");
  const btnClearDebug = document.getElementById("btn-clear-debug");
  const btnCloseDebug = document.getElementById("btn-close-debug");

  const settingsDialog = document.getElementById(
    "settings-dialog",
  ) as HTMLDialogElement | null;
  const settingsForm = document.getElementById(
    "settings-form",
  ) as HTMLFormElement | null;
  const btnCloseSettings = document.getElementById("btn-close-settings");
  const btnCancelSettings = document.getElementById("btn-cancel-settings");
  const btnResetPrompt = document.getElementById("btn-reset-prompt");
  const btnTestConnection = document.getElementById(
    "btn-test-connection",
  ) as HTMLButtonElement | null;
  const testResultEl = document.getElementById("connection-test-result");

  const gotoDialog = document.getElementById("goto-dialog") as HTMLDialogElement | null;
  const gotoForm = document.getElementById("goto-form") as HTMLFormElement | null;
  const gotoLineInput = document.getElementById(
    "goto-line-input",
  ) as HTMLInputElement | null;
  const btnCloseGoto = document.getElementById("btn-close-goto");
  const btnCancelGoto = document.getElementById("btn-cancel-goto");
  const dropOverlayEl = document.getElementById("drop-overlay");

  if (!editorHost) {
    return;
  }

  const ipc = createIpcBridge();
  const initial = await ipc.openInitialFile();

  let locale: Locale = loadLocale();
  const t = () => MESSAGES[locale];

  let currentFilePath: string | null = initial.filePath;
  let lastModifiedMs: number | null = initial.modifiedMs;
  let isDirty = false;
  let saving = false;
  let debugSidebarOpen = false;
  let lastDebugRequestId: string | null = null;
  let currentFontKey: FontKey = loadFontKey();
  let lastCompletionState: CompletionUiState = "idle";
  let lastCursor = { line: 1, col: 1 };

  let findCaseSensitive = false;
  let findWholeWord = false;
  let findRegexp = false;

  const setStatusMessage = (msg: string) => {
    if (statusMessageEl) {
      statusMessageEl.textContent = msg;
    }
  };

  const updateCompletionBadge = (state: CompletionUiState, message?: string) => {
    lastCompletionState = state;
    if (completionStatusEl) {
      completionStatusEl.setAttribute("data-state", state);
      const labelMap: Record<CompletionUiState, string> = {
        idle: t().statusIdle,
        streaming: t().statusStreaming,
        timeout: t().statusTimeout,
        error: t().statusError,
      };
      completionStatusEl.textContent = labelMap[state];
    }
    if (message !== undefined) {
      setStatusMessage(message);
    }
  };

  const updateFileHeader = () => {
    const base = fileBaseName(currentFilePath, t().untitled);
    const titlePath = currentFilePath ?? t().untitled;
    const fullTitle = `${isDirty ? "* " : ""}${titlePath} - Ghost Writer`;
    if (fileNameEl) {
      fileNameEl.textContent = base;
      fileNameEl.title = currentFilePath ?? t().untitled;
    }
    if (filePathEl) {
      filePathEl.textContent = currentFilePath ?? t().unsavedPath;
      filePathEl.title = currentFilePath ?? t().unsavedPath;
    }
    if (dirtyEl) {
      dirtyEl.hidden = !isDirty;
    }
    document.title = fullTitle;
    if ("__TAURI_INTERNALS__" in window) {
      void getCurrentWindow().setTitle(fullTitle);
    }
  };

  let editor: GhostWriterEditor;

  const updateDocStats = () => {
    const stats = editor.getStats();
    if (docStatsEl) {
      docStatsEl.textContent = t().statsFmt(stats.chars, stats.lines);
    }
    if (eolModeEl) {
      eolModeEl.textContent = stats.eol;
    }
  };

  const updateCursorDisplay = () => {
    if (cursorPosEl) {
      cursorPosEl.textContent = t().cursorFmt(lastCursor.line, lastCursor.col);
    }
  };

  // Find & Replace Logic
  const currentSearchOptions = (): SearchOptions => ({
    search: findInput?.value ?? "",
    replace: replaceInput?.value ?? "",
    caseSensitive: findCaseSensitive,
    regexp: findRegexp,
    wholeWord: findWholeWord,
  });

  const renderMatchCount = (summary: { total: number; current: number; valid: boolean }) => {
    if (!findCountEl) {
      return;
    }
    if (!findInput?.value) {
      findCountEl.textContent = "";
      return;
    }
    if (!summary.valid || summary.total === 0) {
      findCountEl.textContent = t().noMatches;
      return;
    }
    findCountEl.textContent = `${summary.current || 1} / ${summary.total}`;
  };

  const syncSearchHighlight = () => {
    if (!findBarEl || findBarEl.hidden) {
      return;
    }
    renderMatchCount(editor.setSearch(currentSearchOptions()));
  };

  const openFindBar = (withReplace: boolean) => {
    if (!findBarEl) {
      return;
    }
    findBarEl.hidden = false;
    if (replaceRowEl) {
      replaceRowEl.hidden = !withReplace;
    }
    const selected = editor.getSelectedText();
    if (selected && !selected.includes("\n") && findInput) {
      findInput.value = selected;
    }
    syncSearchHighlight();
    if (withReplace && findInput?.value && replaceInput) {
      replaceInput.focus();
      replaceInput.select();
    } else if (findInput) {
      findInput.focus();
      findInput.select();
    }
  };

  const closeFindBar = () => {
    if (findBarEl) {
      findBarEl.hidden = true;
    }
    editor.clearSearch();
    editor.view.focus();
  };

  // Debug Sidebar Logic
  const clearDebugView = () => {
    lastDebugRequestId = null;
    if (debugMetaEl) debugMetaEl.textContent = t().debugWaiting;
    if (debugRequestEl) debugRequestEl.textContent = "";
    if (debugRawEl) debugRawEl.textContent = "";
    if (debugCleanEl) debugCleanEl.textContent = "";
  };

  const setDebugSidebarOpen = (open: boolean) => {
    debugSidebarOpen = open;
    if (debugSidebarEl) debugSidebarEl.hidden = !open;
    if (chkDebugSidebar) chkDebugSidebar.textContent = open ? "✓" : "";
  };

  const handleDebugTrace = (evt: DebugTraceEvent) => {
    if (evt.stage === "request") {
      lastDebugRequestId = evt.requestId;
      if (debugMetaEl) {
        debugMetaEl.textContent = `req=${evt.requestId.slice(0, 8)} · v${evt.docVersion} · streaming`;
      }
      if (debugRequestEl) debugRequestEl.textContent = evt.payload;
      if (debugRawEl) debugRawEl.textContent = "";
      if (debugCleanEl) debugCleanEl.textContent = "";
      return;
    }

    if (lastDebugRequestId && evt.requestId !== lastDebugRequestId) {
      return;
    }

    if (evt.stage === "raw_delta" && debugRawEl) {
      debugRawEl.textContent += evt.payload;
    } else if (evt.stage === "clean_delta" && debugCleanEl) {
      debugCleanEl.textContent += evt.payload;
    } else if ((evt.stage === "done" || evt.stage === "error") && debugMetaEl) {
      debugMetaEl.textContent = `req=${evt.requestId.slice(0, 8)} · v${evt.docVersion} · ${evt.payload}`;
    }
  };

  const confirmDiscardIfDirty = (): boolean => {
    if (!isDirty) {
      return true;
    }
    return window.confirm(t().confirmDiscard);
  };

  const performNewFile = async () => {
    if (!confirmDiscardIfDirty()) {
      return;
    }
    await ipc.newDocument();
    currentFilePath = null;
    lastModifiedMs = null;
    isDirty = false;
    editor.resetDocument("", 0);
    updateFileHeader();
    updateDocStats();
    setStatusMessage(t().msgNewDoc);
    editor.view.focus();
  };

  const openByPath = async (filePath: string) => {
    if (!confirmDiscardIfDirty()) {
      return;
    }
    try {
      const opened = await ipc.openFilePath(filePath);
      currentFilePath = opened.filePath;
      lastModifiedMs = opened.modifiedMs;
      isDirty = false;
      editor.resetDocument(opened.content, opened.docVersion);
      updateFileHeader();
      updateDocStats();
      setStatusMessage(t().msgOpened);
      editor.view.focus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusMessage(`${t().msgOpenFailed}: ${msg}`);
    }
  };

  const performOpenFile = async () => {
    if (!confirmDiscardIfDirty()) {
      return;
    }
    try {
      const opened = await ipc.openFileDialog();
      if (!opened) {
        return;
      }
      currentFilePath = opened.filePath;
      lastModifiedMs = opened.modifiedMs;
      isDirty = false;
      editor.resetDocument(opened.content, opened.docVersion);
      updateFileHeader();
      updateDocStats();
      setStatusMessage(t().msgOpened);
      editor.view.focus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusMessage(`${t().msgOpenFailed}: ${msg}`);
    }
  };

  const performSaveAs = async (preferredFormat: SaveFormat = "md") => {
    if (saving) {
      return;
    }
    saving = true;
    const isExportHint = preferredFormat === "docx" || preferredFormat === "pdf";
    setStatusMessage(
      isExportHint ? `${t().msgExporting} ${preferredFormat.toUpperCase()}…` : t().msgSaving,
    );
    try {
      const suggested = currentFilePath
        ? fileBaseName(currentFilePath, t().untitled)
        : "未命名.md";
      const res = await ipc.saveFileAsDialog(
        editor.getContent(),
        editor.getDocVersion(),
        suggested,
        preferredFormat,
      );
      if (res.saved && res.filePath) {
        if (res.exported) {
          const fmtLabel = (res.format || preferredFormat).toUpperCase();
          setStatusMessage(
            `${t().msgExported} ${fmtLabel}: ${fileBaseName(res.filePath, t().untitled)}`,
          );
        } else {
          currentFilePath = res.filePath;
          lastModifiedMs = res.modifiedMs;
          isDirty = false;
          updateFileHeader();
          setStatusMessage(t().msgSaved);
        }
      } else {
        setStatusMessage("");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusMessage(`${isExportHint ? t().msgExportFailed : t().msgSaveFailed}: ${msg}`);
    } finally {
      saving = false;
    }
  };

  const performSave = async (force = false) => {
    if (saving) {
      return;
    }
    if (!currentFilePath) {
      await performSaveAs("md");
      return;
    }

    saving = true;
    setStatusMessage(t().msgSaving);
    try {
      const res = await ipc.saveFileAtomic({
        path: currentFilePath,
        content: editor.getContent(),
        docVersion: editor.getDocVersion(),
        expectedModifiedMs: lastModifiedMs,
        force,
      });

      if (res.conflict && !force) {
        const confirmOverwrite = window.confirm(
          `${res.conflictMessage ?? t().defaultConflictMsg} ${t().confirmOverwriteSuffix}`,
        );
        if (confirmOverwrite) {
          saving = false;
          await performSave(true);
          return;
        }
        setStatusMessage(t().msgOverwriteCancelled);
        return;
      }

      if (res.saved) {
        lastModifiedMs = res.modifiedMs;
        isDirty = false;
        updateFileHeader();
        setStatusMessage(t().msgSaved);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusMessage(`${t().msgSaveFailed}: ${msg}`);
    } finally {
      saving = false;
    }
  };

  const openGotoDialog = () => {
    if (!gotoDialog || !gotoLineInput) {
      return;
    }
    const stats = editor.getStats();
    gotoLineInput.max = String(stats.lines);
    gotoLineInput.value = "";
    gotoDialog.showModal();
    gotoLineInput.focus();
  };

  const adjustZoom = (delta: number | "reset") => {
    const next = delta === "reset" ? 15 : editor.getFontSize() + delta;
    const applied = editor.setFontSize(next);
    setStatusMessage(`${t().msgFontSize} ${applied}px`);
  };

  const config = loadConfig();
  editor = new GhostWriterEditor(
    editorHost,
    initial.content,
    initial.docVersion,
    ipc,
    {
      onDocChange: (_version, dirty) => {
        isDirty = dirty;
        updateFileHeader();
        updateDocStats();
        syncSearchHighlight();
      },
      onCursorChange: (line, col) => {
        lastCursor = { line, col };
        updateCursorDisplay();
      },
      onStatusChange: (state, msg) => {
        updateCompletionBadge(state, msg);
      },
      onDebugTrace: (evt) => {
        handleDebugTrace(evt);
      },
      onSaveRequested: () => {
        void performSave(false);
      },
      onSaveAsRequested: () => {
        void performSaveAs("md");
      },
      onNewRequested: () => {
        void performNewFile();
      },
      onOpenRequested: () => {
        void performOpenFile();
      },
      onFindRequested: () => {
        openFindBar(false);
      },
      onReplaceRequested: () => {
        openFindBar(true);
      },
      onGotoLineRequested: () => {
        openGotoDialog();
      },
      onZoomInRequested: () => {
        adjustZoom(1);
      },
      onZoomOutRequested: () => {
        adjustZoom(-1);
      },
      onZoomResetRequested: () => {
        adjustZoom("reset");
      },
    },
    config,
  );

  const applyLocale = (nextLocale: Locale) => {
    locale = nextLocale;
    saveLocale(nextLocale);
    document.documentElement.lang = nextLocale === "zh" ? "zh-CN" : "en";

    const dict = MESSAGES[nextLocale];
    document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((el) => {
      const key = el.dataset.i18n as keyof typeof dict | undefined;
      if (key && typeof dict[key] === "string") {
        el.textContent = dict[key] as string;
      }
    });

    if (findInput) findInput.placeholder = dict.findPlaceholder;
    if (replaceInput) replaceInput.placeholder = dict.replacePlaceholder;
    if (btnFindCase) btnFindCase.title = dict.matchCase;
    if (btnFindWord) btnFindWord.title = dict.wholeWord;
    if (btnFindRegex) btnFindRegex.title = dict.useRegex;

    const apiKeyInput = document.getElementById("cfg-api-key") as HTMLInputElement | null;
    if (apiKeyInput) apiKeyInput.placeholder = dict.cfgApiKeyPlaceholder;

    document.querySelectorAll<HTMLElement>("[data-lang-check]").forEach((el) => {
      el.textContent = el.dataset.langCheck === nextLocale ? "✓" : "";
    });

    updateFileHeader();
    updateDocStats();
    updateCursorDisplay();
    updateCompletionBadge(lastCompletionState);
    if (!lastDebugRequestId && debugMetaEl) {
      debugMetaEl.textContent = dict.debugWaiting;
    }
  };

  const applyFont = (key: FontKey) => {
    currentFontKey = key;
    editor.setFontFamily(FONT_FAMILIES[key]);
    saveFontKey(key);
    document.querySelectorAll<HTMLElement>("[data-font-check]").forEach((el) => {
      el.textContent = el.dataset.fontCheck === key ? "✓" : "";
    });
  };

  await editor.attachEvents();
  applyFont(currentFontKey);
  applyLocale(locale);
  editor.view.focus();

  // Tauri native window events: restore/persist size, close confirmation when dirty, drag-and-drop open
  if ("__TAURI_INTERNALS__" in window) {
    const appWindow = getCurrentWindow();

    const savedSize = loadSavedWindowSize();
    if (savedSize) {
      void appWindow.setSize(new LogicalSize(savedSize.width, savedSize.height));
    }

    const persistCurrentWindowSize = async () => {
      try {
        const [physSize, scale] = await Promise.all([
          appWindow.innerSize(),
          appWindow.scaleFactor(),
        ]);
        if (scale > 0) {
          saveWindowSize(physSize.width / scale, physSize.height / scale);
        }
      } catch {
        // Ignore transient window size errors.
      }
    };

    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    void appWindow.onResized(() => {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        void persistCurrentWindowSize();
      }, 250);
    });

    void appWindow.onCloseRequested(async (event) => {
      await persistCurrentWindowSize();
      if (!isDirty) {
        return;
      }
      event.preventDefault();
      if (window.confirm(t().confirmDiscard)) {
        isDirty = false;
        await appWindow.destroy();
      }
    });

    void appWindow.onDragDropEvent((event) => {
      if (event.payload.type === "over") {
        if (dropOverlayEl) dropOverlayEl.hidden = false;
      } else if (event.payload.type === "leave") {
        if (dropOverlayEl) dropOverlayEl.hidden = true;
      } else if (event.payload.type === "drop") {
        if (dropOverlayEl) dropOverlayEl.hidden = true;
        const firstPath = event.payload.paths?.[0];
        if (firstPath) {
          void openByPath(firstPath);
        }
      }
    });
  }

  // Click full path in status bar to copy
  filePathEl?.addEventListener("click", () => {
    if (!currentFilePath) {
      return;
    }
    void navigator.clipboard?.writeText(currentFilePath).then(() => {
      setStatusMessage(t().pathCopied);
    });
  });

  // Find & Replace Bar Events
  findInput?.addEventListener("input", syncSearchHighlight);
  findInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) {
        renderMatchCount(editor.findPrevious(currentSearchOptions()));
      } else {
        renderMatchCount(editor.findNext(currentSearchOptions()));
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeFindBar();
    }
  });

  replaceInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      renderMatchCount(editor.replaceNext(currentSearchOptions()));
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeFindBar();
    }
  });

  btnFindCase?.addEventListener("click", () => {
    findCaseSensitive = !findCaseSensitive;
    btnFindCase.classList.toggle("active", findCaseSensitive);
    syncSearchHighlight();
  });

  btnFindWord?.addEventListener("click", () => {
    findWholeWord = !findWholeWord;
    btnFindWord.classList.toggle("active", findWholeWord);
    syncSearchHighlight();
  });

  btnFindRegex?.addEventListener("click", () => {
    findRegexp = !findRegexp;
    btnFindRegex.classList.toggle("active", findRegexp);
    syncSearchHighlight();
  });

  btnFindPrev?.addEventListener("click", () => {
    renderMatchCount(editor.findPrevious(currentSearchOptions()));
  });

  btnFindNext?.addEventListener("click", () => {
    renderMatchCount(editor.findNext(currentSearchOptions()));
  });

  btnReplaceOne?.addEventListener("click", () => {
    renderMatchCount(editor.replaceNext(currentSearchOptions()));
  });

  btnReplaceAll?.addEventListener("click", () => {
    renderMatchCount(editor.replaceAll(currentSearchOptions()));
    setStatusMessage(t().msgReplacedAll);
  });

  btnCloseFind?.addEventListener("click", closeFindBar);

  btnClearDebug?.addEventListener("click", clearDebugView);
  btnCloseDebug?.addEventListener("click", () => setDebugSidebarOpen(false));

  // Desktop Menu Bar Interaction
  const menuItems = Array.from(document.querySelectorAll<HTMLElement>(".menu-item"));
  let openMenu: HTMLElement | null = null;

  const closeAllMenus = () => {
    menuItems.forEach((item) => item.classList.remove("open"));
    openMenu = null;
  };

  menuItems.forEach((item) => {
    const trigger = item.querySelector<HTMLButtonElement>(".menu-trigger");
    trigger?.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = openMenu !== item;
      closeAllMenus();
      if (willOpen) {
        item.classList.add("open");
        openMenu = item;
      }
    });
    item.addEventListener("mouseenter", () => {
      if (openMenu && openMenu !== item) {
        closeAllMenus();
        item.classList.add("open");
        openMenu = item;
      }
    });
  });

  document.addEventListener("click", () => {
    if (openMenu) {
      closeAllMenus();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (openMenu) {
        closeAllMenus();
      } else if (findBarEl && !findBarEl.hidden) {
        closeFindBar();
      }
    }
  });

  // Settings Dialog Logic
  const fillSettingsForm = (cfg: CompletionConfig) => {
    const setVal = (id: string, value: string | number) => {
      const el = document.getElementById(id) as
        | HTMLInputElement
        | HTMLSelectElement
        | HTMLTextAreaElement
        | null;
      if (el) {
        el.value = String(value);
      }
    };
    setVal("cfg-provider", cfg.provider);
    setVal("cfg-endpoint", cfg.endpoint);
    setVal("cfg-model", cfg.model);
    setVal("cfg-api-key", cfg.apiKey);
    setVal("cfg-system-prompt", cfg.systemPrompt || DEFAULT_SYSTEM_PROMPT);
    setVal("cfg-debounce", cfg.debounceMs);
    setVal("cfg-ttft", cfg.ttftTimeoutMs);
    setVal("cfg-context", cfg.maxContextChars);
    setVal("cfg-max-tokens", cfg.maxTokens);
  };

  const readSettingsForm = (): CompletionConfig => {
    const formData = new FormData(settingsForm ?? undefined);
    const rawPrompt = String(formData.get("systemPrompt") || "").trim();
    return {
      provider: (formData.get("provider") as CompletionProvider) || "openai_compatible",
      endpoint: String(formData.get("endpoint") || DEFAULT_COMPLETION_CONFIG.endpoint).trim(),
      model: String(formData.get("model") || DEFAULT_COMPLETION_CONFIG.model).trim(),
      apiKey: String(formData.get("apiKey") || "").trim(),
      systemPrompt: rawPrompt || DEFAULT_SYSTEM_PROMPT,
      debounceMs: Math.max(100, Number(formData.get("debounceMs")) || 450),
      ttftTimeoutMs: Math.max(500, Number(formData.get("ttftTimeoutMs")) || 8000),
      maxContextChars: Math.max(200, Number(formData.get("maxContextChars")) || 2000),
      maxTokens: Math.max(16, Number(formData.get("maxTokens")) || 64),
    };
  };

  const setTestResult = (state: "hidden" | "pending" | "ok" | "error", text = "") => {
    if (!testResultEl) {
      return;
    }
    if (state === "hidden") {
      testResultEl.hidden = true;
      testResultEl.textContent = "";
      testResultEl.removeAttribute("data-state");
      return;
    }
    testResultEl.hidden = false;
    testResultEl.setAttribute("data-state", state);
    testResultEl.textContent = text;
  };

  const openSettingsDialog = () => {
    fillSettingsForm(editor.getConfig());
    setTestResult("hidden");
    settingsDialog?.showModal();
  };

  // Menu Action Dispatcher
  document.querySelectorAll<HTMLButtonElement>(".menu-action").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const action = btn.dataset.action;
      closeAllMenus();

      switch (action) {
        case "file-new":
          void performNewFile();
          break;
        case "file-open":
          void performOpenFile();
          break;
        case "file-save":
          void performSave(false);
          break;
        case "file-save-as":
          void performSaveAs("md");
          break;
        case "file-export-docx":
          void performSaveAs("docx");
          break;
        case "file-export-pdf":
          void performSaveAs("pdf");
          break;
        case "edit-undo":
          editor.undo();
          break;
        case "edit-redo":
          editor.redo();
          break;
        case "edit-find":
          openFindBar(false);
          break;
        case "edit-replace":
          openFindBar(true);
          break;
        case "edit-goto":
          openGotoDialog();
          break;
        case "edit-select-all":
          editor.selectAll();
          break;
        case "view-line-numbers": {
          const next = !editor.isLineNumbersEnabled();
          editor.setLineNumbers(next);
          if (chkLineNumbers) chkLineNumbers.textContent = next ? "✓" : "";
          break;
        }
        case "view-word-wrap": {
          const next = !editor.isWordWrapEnabled();
          editor.setWordWrap(next);
          if (chkWordWrap) chkWordWrap.textContent = next ? "✓" : "";
          break;
        }
        case "view-md-preview": {
          const next = !editor.isLivePreviewEnabled();
          editor.setLivePreview(next);
          if (chkMdPreview) chkMdPreview.textContent = next ? "✓" : "";
          break;
        }
        case "view-debug-sidebar":
          setDebugSidebarOpen(!debugSidebarOpen);
          break;
        case "font-system":
          applyFont("system");
          break;
        case "font-yahei":
          applyFont("yahei");
          break;
        case "font-serif":
          applyFont("serif");
          break;
        case "font-kaiti":
          applyFont("kaiti");
          break;
        case "font-mono":
          applyFont("mono");
          break;
        case "view-zoom-in":
          adjustZoom(1);
          break;
        case "view-zoom-out":
          adjustZoom(-1);
          break;
        case "view-zoom-reset":
          adjustZoom("reset");
          break;
        case "settings-model":
          openSettingsDialog();
          break;
        case "lang-zh":
          applyLocale("zh");
          break;
        case "lang-en":
          applyLocale("en");
          break;
      }
    });
  });

  const closeSettings = () => settingsDialog?.close();
  btnCloseSettings?.addEventListener("click", closeSettings);
  btnCancelSettings?.addEventListener("click", closeSettings);
  btnResetPrompt?.addEventListener("click", () => {
    const promptEl = document.getElementById(
      "cfg-system-prompt",
    ) as HTMLTextAreaElement | null;
    if (promptEl) {
      promptEl.value = DEFAULT_SYSTEM_PROMPT;
      promptEl.focus();
    }
  });

  btnTestConnection?.addEventListener("click", async () => {
    const cfg = readSettingsForm();
    btnTestConnection.disabled = true;
    setTestResult("pending", t().testingConnection);
    try {
      const res = await ipc.testConnection({
        provider: cfg.provider,
        endpoint: cfg.endpoint,
        model: cfg.model,
        apiKey: cfg.apiKey || undefined,
        ttftTimeoutMs: cfg.ttftTimeoutMs,
      });
      const endpointInfo = res.resolvedEndpoint
        ? `\n${t().requestUrl}: ${res.resolvedEndpoint}`
        : "";
      setTestResult(res.ok ? "ok" : "error", `${res.message}${endpointInfo}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestResult("error", `${t().testFailed}: ${msg}`);
    } finally {
      btnTestConnection.disabled = false;
    }
  });

  settingsForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    const nextConfig = readSettingsForm();
    editor.updateConfig(nextConfig);
    saveConfig(nextConfig);
    closeSettings();
    setStatusMessage(t().msgSettingsUpdated);
    editor.view.focus();
  });

  // Go to Line Dialog
  const closeGoto = () => gotoDialog?.close();
  btnCloseGoto?.addEventListener("click", closeGoto);
  btnCancelGoto?.addEventListener("click", closeGoto);

  gotoForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    const lineNum = Number(gotoLineInput?.value);
    closeGoto();
    if (Number.isFinite(lineNum) && lineNum >= 1) {
      editor.gotoLine(lineNum);
    }
  });
}

void bootstrap();
