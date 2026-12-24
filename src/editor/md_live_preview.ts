import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";

/**
 * Obsidian Default Theme Markdown typography & syntax styling (light & dark).
 * Headings, bold, and italic inherit primary text color (no blue headings);
 * links use Obsidian's violet accent; inline code uses neutral gray pills.
 */
export const markdownSyntaxStyle = HighlightStyle.define([
  {
    tag: tags.heading1,
    color: "var(--md-heading)",
    fontSize: "1.802em",
    fontWeight: "700",
    lineHeight: "1.2",
  },
  {
    tag: tags.heading2,
    color: "var(--md-heading)",
    fontSize: "1.602em",
    fontWeight: "600",
    lineHeight: "1.25",
  },
  {
    tag: tags.heading3,
    color: "var(--md-heading)",
    fontSize: "1.424em",
    fontWeight: "600",
    lineHeight: "1.3",
  },
  {
    tag: tags.heading4,
    color: "var(--md-heading)",
    fontSize: "1.266em",
    fontWeight: "600",
    lineHeight: "1.35",
  },
  {
    tag: tags.heading5,
    color: "var(--md-heading)",
    fontSize: "1.125em",
    fontWeight: "600",
  },
  {
    tag: tags.heading6,
    color: "var(--muted)",
    fontSize: "1em",
    fontWeight: "600",
  },
  { tag: tags.strong, color: "var(--md-strong)", fontWeight: "700" },
  { tag: tags.emphasis, color: "var(--md-emphasis)", fontStyle: "italic" },
  {
    tag: tags.strikethrough,
    color: "var(--muted)",
    textDecoration: "line-through",
  },
  { tag: tags.quote, color: "var(--md-quote)" },
  { tag: tags.link, color: "var(--md-link)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--md-url)" },
  {
    tag: tags.monospace,
    color: "var(--md-code)",
    fontFamily: "var(--font-mono)",
    fontSize: "0.875em",
  },
  { tag: tags.list, color: "var(--md-list-mark)" },
  {
    tag: [tags.processingInstruction, tags.meta, tags.contentSeparator],
    color: "var(--md-mark)",
  },
]);

export const markdownHighlighting: Extension = syntaxHighlighting(markdownSyntaxStyle);

class BulletWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-bullet";
    span.textContent = "• ";
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class HrWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const hr = document.createElement("span");
    hr.className = "cm-md-hr";
    return hr;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(private readonly checked: boolean) {
    super();
  }

  eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = this.checked ? "cm-md-task checked" : "cm-md-task";
    span.textContent = this.checked ? "☑" : "☐";
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const hiddenMark = Decoration.replace({});
const inlineCodeMark = Decoration.mark({ class: "cm-md-inline-code" });
const blockquoteLine = Decoration.line({ class: "cm-md-blockquote-line" });
const codeblockLine = Decoration.line({ class: "cm-md-codeblock-line" });

function getActiveLineNumbers(view: EditorView): Set<number> {
  const active = new Set<number>();
  const { doc, selection } = view.state;
  for (const range of selection.ranges) {
    const startLine = doc.lineAt(range.from).number;
    const endLine = doc.lineAt(range.to).number;
    for (let ln = startLine; ln <= endLine; ln++) {
      active.add(ln);
    }
  }
  return active;
}

interface DecoEntry {
  from: number;
  to: number;
  deco: Decoration;
  isLine?: boolean;
}

function buildLivePreviewDecorations(view: EditorView): DecorationSet {
  const { doc } = view.state;
  const activeLines = getActiveLineNumbers(view);
  const entries: DecoEntry[] = [];
  const decoratedQuoteLines = new Set<number>();
  const decoratedCodeLines = new Set<number>();

  const tree = syntaxTree(view.state);

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        const startLine = doc.lineAt(node.from);
        const endLine = doc.lineAt(node.to);

        // Line-level decorations (apply even on active line so styling stays steady)
        if (name === "Blockquote") {
          for (let ln = startLine.number; ln <= endLine.number; ln++) {
            if (!decoratedQuoteLines.has(ln)) {
              decoratedQuoteLines.add(ln);
              const lineObj = doc.line(ln);
              entries.push({
                from: lineObj.from,
                to: lineObj.from,
                deco: blockquoteLine,
                isLine: true,
              });
            }
          }
        }

        if (name === "FencedCode") {
          for (let ln = startLine.number; ln <= endLine.number; ln++) {
            if (!decoratedCodeLines.has(ln)) {
              decoratedCodeLines.add(ln);
              const lineObj = doc.line(ln);
              entries.push({
                from: lineObj.from,
                to: lineObj.from,
                deco: codeblockLine,
                isLine: true,
              });
            }
          }
        }

        if (name === "InlineCode") {
          entries.push({
            from: node.from,
            to: node.to,
            deco: inlineCodeMark,
          });
        }

        // Only hide/replace Markdown syntax markers on INACTIVE lines.
        // Active cursor line always shows raw syntax for effortless editing & ghost completion.
        let touchesActiveLine = false;
        for (let ln = startLine.number; ln <= endLine.number; ln++) {
          if (activeLines.has(ln)) {
            touchesActiveLine = true;
            break;
          }
        }
        if (touchesActiveLine) {
          return;
        }

        if (name === "HeaderMark") {
          // Hide `#` plus the trailing space after it
          const after = node.to < startLine.to && doc.sliceString(node.to, node.to + 1) === " "
            ? node.to + 1
            : node.to;
          entries.push({ from: node.from, to: after, deco: hiddenMark });
          return;
        }

        if (
          name === "EmphasisMark" ||
          name === "StrikethroughMark" ||
          name === "CodeMark"
        ) {
          entries.push({ from: node.from, to: node.to, deco: hiddenMark });
          return;
        }

        if (name === "QuoteMark") {
          const after = node.to < startLine.to && doc.sliceString(node.to, node.to + 1) === " "
            ? node.to + 1
            : node.to;
          entries.push({ from: node.from, to: after, deco: hiddenMark });
          return;
        }

        if (name === "ListMark") {
          const text = doc.sliceString(node.from, node.to);
          if (text === "-" || text === "*" || text === "+") {
            const after = node.to < startLine.to && doc.sliceString(node.to, node.to + 1) === " "
              ? node.to + 1
              : node.to;
            entries.push({
              from: node.from,
              to: after,
              deco: Decoration.replace({ widget: new BulletWidget() }),
            });
          }
          return;
        }

        if (name === "TaskMarker") {
          const text = doc.sliceString(node.from, node.to);
          const checked = text.includes("x") || text.includes("X");
          entries.push({
            from: node.from,
            to: node.to,
            deco: Decoration.replace({ widget: new TaskCheckboxWidget(checked) }),
          });
          return;
        }

        if (name === "HorizontalRule") {
          entries.push({
            from: node.from,
            to: node.to,
            deco: Decoration.replace({ widget: new HrWidget() }),
          });
          return;
        }

        if (name === "Link") {
          // For `[label](url)` on inactive lines: hide `[`, `]`, `(`, `url`, `)` so only `label` shows cleanly.
          const raw = doc.sliceString(node.from, node.to);
          const mid = raw.indexOf("](");
          if (raw.startsWith("[") && mid > 0 && raw.endsWith(")")) {
            entries.push({
              from: node.from,
              to: node.from + 1,
              deco: hiddenMark,
            });
            entries.push({
              from: node.from + mid,
              to: node.to,
              deco: hiddenMark,
            });
          }
        }
      },
    });
  }

  // RangeSetBuilder requires entries sorted by (from, startSide, to).
  entries.sort((a, b) => {
    if (a.from !== b.from) return a.from - b.from;
    if (a.isLine && !b.isLine) return -1;
    if (!a.isLine && b.isLine) return 1;
    return a.to - b.to;
  });

  const builder = new RangeSetBuilder<Decoration>();
  let lastReplaceEnd = -1;
  for (const entry of entries) {
    if (!entry.isLine && entry.from < lastReplaceEnd && entry.to > entry.from) {
      // Skip overlapping inline replace ranges safely.
      continue;
    }
    builder.add(entry.from, entry.to, entry.deco);
    if (!entry.isLine && entry.deco.spec.widget !== undefined) {
      lastReplaceEnd = Math.max(lastReplaceEnd, entry.to);
    } else if (!entry.isLine && entry.deco === hiddenMark) {
      lastReplaceEnd = Math.max(lastReplaceEnd, entry.to);
    }
  }

  return builder.finish();
}

export const markdownLivePreview: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildLivePreviewDecorations(view);
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged
      ) {
        this.decorations = buildLivePreviewDecorations(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
  },
);
