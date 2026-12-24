import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";

export interface GhostState {
  pos: number;
  text: string;
  requestId: string;
  docVersion: number;
}

export const setGhostEffect = StateEffect.define<GhostState>();
export const appendGhostEffect = StateEffect.define<GhostState>();
export const clearGhostEffect = StateEffect.define<void>();

class GhostTextWidget extends WidgetType {
  constructor(private readonly text: string) {
    super();
  }

  eq(other: GhostTextWidget): boolean {
    return other.text === this.text;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-ghost-text";
    span.setAttribute("aria-hidden", "true");
    span.textContent = this.text;
    return span;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export const ghostStateField = StateField.define<GhostState | null>({
  create() {
    return null;
  },
  update(value, tr) {
    let next = value;
    let explicitlySet = false;

    for (const effect of tr.effects) {
      if (effect.is(clearGhostEffect)) {
        next = null;
        explicitlySet = true;
      } else if (effect.is(setGhostEffect)) {
        next = effect.value.text.length > 0 ? effect.value : null;
        explicitlySet = true;
      } else if (effect.is(appendGhostEffect)) {
        const incoming = effect.value;
        if (
          next &&
          next.requestId === incoming.requestId &&
          next.docVersion === incoming.docVersion &&
          next.pos === incoming.pos
        ) {
          next = {
            ...next,
            text: next.text + incoming.text,
          };
        } else {
          next = incoming.text.length > 0 ? incoming : null;
        }
        explicitlySet = true;
      }
    }

    if (!explicitlySet) {
      if (tr.docChanged) {
        return null;
      }
      if (next && tr.selection) {
        const main = tr.selection.main;
        if (!main.empty || main.head !== next.pos) {
          return null;
        }
      }
    }

    if (next && next.pos > tr.newDoc.length) {
      return null;
    }

    return next;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (ghost): DecorationSet => {
      if (!ghost || ghost.text.length === 0) {
        return Decoration.none;
      }
      return Decoration.set([
        Decoration.widget({
          widget: new GhostTextWidget(ghost.text),
          side: 1,
        }).range(ghost.pos),
      ]);
    }),
});

export const ghostExtension: Extension = [ghostStateField];

export function getGhostState(view: EditorView): GhostState | null {
  return view.state.field(ghostStateField, false) ?? null;
}

export function clearGhostText(view: EditorView): boolean {
  const current = getGhostState(view);
  if (!current) {
    return false;
  }
  view.dispatch({ effects: clearGhostEffect.of(undefined) });
  return true;
}

export function appendGhostText(
  view: EditorView,
  payload: GhostState,
): void {
  view.dispatch({ effects: appendGhostEffect.of(payload) });
}

/**
 * Splits off the next logical word/segment for `Alt+ArrowRight` partial acceptance.
 * Uses Intl.Segmenter when available for accurate CJK + Latin word boundaries.
 */
export function takeNextWord(text: string): { accepted: string; remaining: string } {
  if (!text) {
    return { accepted: "", remaining: "" };
  }

  // Always include leading spaces/newlines together with the first token so typing flows naturally.
  const leadingWsMatch = text.match(/^[ \t]+/);
  const leadingWs = leadingWsMatch ? leadingWsMatch[0] : "";
  const rest = text.slice(leadingWs.length);

  if (!rest) {
    return { accepted: leadingWs, remaining: "" };
  }

  if (rest.startsWith("\n")) {
    return { accepted: leadingWs + "\n", remaining: rest.slice(1) };
  }

  const IntlWithSegmenter = Intl as unknown as {
    Segmenter?: new (
      locale: string,
      options: { granularity: "word" },
    ) => { segment(input: string): Iterable<{ segment: string }> };
  };

  if (typeof IntlWithSegmenter.Segmenter === "function") {
    const segmenter = new IntlWithSegmenter.Segmenter("zh", { granularity: "word" });
    const iterator = segmenter.segment(rest)[Symbol.iterator]();
    const first = iterator.next();
    if (!first.done && first.value.segment.length > 0) {
      const accepted = leadingWs + first.value.segment;
      return { accepted, remaining: text.slice(accepted.length) };
    }
  }

  const fallback = rest.match(/^([A-Za-z0-9_]+|[\u4e00-\u9fff]|[^\sA-Za-z0-9_\u4e00-\u9fff]+)/);
  if (fallback) {
    const accepted = leadingWs + fallback[0];
    return { accepted, remaining: text.slice(accepted.length) };
  }

  const firstChar = Array.from(rest)[0] ?? "";
  const accepted = leadingWs + firstChar;
  return { accepted, remaining: text.slice(accepted.length) };
}

export function acceptFullGhost(view: EditorView): boolean {
  const ghost = getGhostState(view);
  if (!ghost || ghost.text.length === 0) {
    return false;
  }

  const endPos = ghost.pos + ghost.text.length;
  view.dispatch({
    changes: { from: ghost.pos, to: ghost.pos, insert: ghost.text },
    selection: { anchor: endPos },
    effects: clearGhostEffect.of(undefined),
    userEvent: "input.complete",
  });
  return true;
}

export function acceptNextWordGhost(view: EditorView): boolean {
  const ghost = getGhostState(view);
  if (!ghost || ghost.text.length === 0) {
    return false;
  }

  const { accepted, remaining } = takeNextWord(ghost.text);
  if (!accepted) {
    return false;
  }

  const newPos = ghost.pos + accepted.length;
  view.dispatch({
    changes: { from: ghost.pos, to: ghost.pos, insert: accepted },
    selection: { anchor: newPos },
    effects:
      remaining.length > 0
        ? setGhostEffect.of({
            pos: newPos,
            text: remaining,
            requestId: ghost.requestId,
            docVersion: ghost.docVersion + 1,
          })
        : clearGhostEffect.of(undefined),
    userEvent: "input.complete",
  });
  return true;
}
