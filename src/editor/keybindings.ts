import { Prec, type Extension } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import {
  acceptFullGhost,
  acceptNextWordGhost,
  clearGhostText,
  getGhostState,
} from "./ghost_extension";

export interface GhostKeybindingHandlers {
  hasActiveCompletion: () => boolean;
  onAcceptFull?: () => void;
  onAcceptWord?: () => void;
  onEscape: () => void;
  onSave: () => void;
  onSaveAs?: () => void;
  onNew?: () => void;
  onOpen?: () => void;
  onFind?: () => void;
  onReplace?: () => void;
  onGotoLine?: () => void;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onZoomReset?: () => void;
}

export function createGhostKeymap(handlers: GhostKeybindingHandlers): Extension {
  return Prec.highest(
    keymap.of([
      {
        key: "Tab",
        run(view: EditorView) {
          if (!getGhostState(view)) {
            return false;
          }
          const accepted = acceptFullGhost(view);
          if (accepted) {
            handlers.onAcceptFull?.();
          }
          return accepted;
        },
      },
      {
        key: "Alt-ArrowRight",
        run(view: EditorView) {
          if (!getGhostState(view)) {
            return false;
          }
          const accepted = acceptNextWordGhost(view);
          if (accepted) {
            handlers.onAcceptWord?.();
          }
          return accepted;
        },
      },
      {
        key: "Escape",
        run(view: EditorView) {
          const hadGhost = clearGhostText(view);
          const hadRequest = handlers.hasActiveCompletion();
          if (hadGhost || hadRequest) {
            handlers.onEscape();
            return true;
          }
          return false;
        },
      },
      {
        key: "Mod-s",
        preventDefault: true,
        run() {
          handlers.onSave();
          return true;
        },
      },
      {
        key: "Mod-Shift-s",
        preventDefault: true,
        run() {
          handlers.onSaveAs?.();
          return true;
        },
      },
      {
        key: "Mod-n",
        preventDefault: true,
        run() {
          handlers.onNew?.();
          return true;
        },
      },
      {
        key: "Mod-o",
        preventDefault: true,
        run() {
          handlers.onOpen?.();
          return true;
        },
      },
      {
        key: "Mod-f",
        preventDefault: true,
        run() {
          handlers.onFind?.();
          return true;
        },
      },
      {
        key: "Mod-h",
        preventDefault: true,
        run() {
          handlers.onReplace?.();
          return true;
        },
      },
      {
        key: "Mod-g",
        preventDefault: true,
        run() {
          handlers.onGotoLine?.();
          return true;
        },
      },
      {
        key: "Mod-=",
        preventDefault: true,
        run() {
          handlers.onZoomIn?.();
          return true;
        },
      },
      {
        key: "Mod--",
        preventDefault: true,
        run() {
          handlers.onZoomOut?.();
          return true;
        },
      },
      {
        key: "Mod-0",
        preventDefault: true,
        run() {
          handlers.onZoomReset?.();
          return true;
        },
      },
    ]),
  );
}
