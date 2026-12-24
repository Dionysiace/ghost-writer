import { type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

export interface ImeGuardCallbacks {
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
}

export class ImeGuard {
  private composing = false;
  public readonly extension: Extension;

  constructor(callbacks: ImeGuardCallbacks = {}) {
    this.extension = EditorView.domEventHandlers({
      compositionstart: () => {
        this.composing = true;
        callbacks.onCompositionStart?.();
        return false;
      },
      compositionend: () => {
        this.composing = false;
        callbacks.onCompositionEnd?.();
        return false;
      },
      blur: () => {
        if (this.composing) {
          this.composing = false;
          callbacks.onCompositionEnd?.();
        }
        return false;
      },
    });
  }

  isComposing(view?: EditorView): boolean {
    return this.composing || Boolean(view?.composing);
  }
}
