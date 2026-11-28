import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { MySQL, sql } from '@codemirror/lang-sql';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { Decoration, DecorationSet, drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, WidgetType } from '@codemirror/view';
import { writeClipboard } from './dom';
import { formatSql } from './format';

/** Wynik skalarny pokazywany pod zapytaniem; `position` - koniec zapytania w tekście edytora, `value` null dla NULL. */
export interface InlineResult {
  position: number;
  label: string;
  value: string | null;
}

export interface SqlEditor {
  view: EditorView;
  setSchema(schema: Record<string, string[]>): void;
  /** Zaznaczony tekst i jego początek albo `null`, gdy nic nie jest zaznaczone. */
  selection(): { text: string; from: number } | null;
  text(): string;
  cursor(): number;
  setText(text: string): void;
  /** Zastępuje wszystkie wyniki skalarne pod zapytaniami. */
  showInlineResults(results: InlineResult[]): void;
  /** Formatuje zaznaczenie albo - bez zaznaczenia - całą treść; rzuca wyjątek przy błędzie składni. */
  format(): void;
  /** Zastępuje podkreślenia błędów; pierwsze przewija do widoku. */
  showErrorMarks(marks: ErrorMark[]): void;
}

/** Tyle znaków pierwszej linii długiej wartości widać przed rozwinięciem. */
const INLINE_PREVIEW_LENGTH = 120;

function inlineButton(label: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.className = 'cm-inline-button';
  button.textContent = label;
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', onClick);
  return button;
}

/** Wstawka tylko do odczytu pod zapytaniem z wartością wyniku skalarnego. */
class InlineResultWidget extends WidgetType {
  constructor(private readonly label: string, private readonly value: string | null) {
    super();
  }

  override eq(other: InlineResultWidget): boolean {
    return other.label === this.label && other.value === this.value;
  }

  toDOM(view: EditorView): HTMLElement {
    const element = document.createElement('div');
    element.className = 'cm-inline-result';
    element.title = this.label;
    element.append('→ ');
    const value = document.createElement('span');
    if (this.value === null) {
      value.className = 'cm-inline-null';
      value.textContent = 'NULL';
      element.append(value);
      return element;
    }
    const full = this.value;
    const firstLine = full.split('\n')[0];
    const long = full.length > INLINE_PREVIEW_LENGTH || full.includes('\n');
    const preview = long ? `${firstLine.slice(0, INLINE_PREVIEW_LENGTH)}…` : full;
    value.textContent = preview;
    element.append(value);
    if (long) {
      const toggle = inlineButton(`show all (${full.length.toLocaleString('en-US')} chars)`, () => {
        const expanded = element.classList.toggle('cm-inline-expanded');
        value.textContent = expanded ? full : preview;
        toggle.textContent = expanded ? 'collapse' : `show all (${full.length.toLocaleString('en-US')} chars)`;
        view.requestMeasure();
      });
      element.append(toggle);
    }
    const copy = inlineButton('copy', () => {
      void writeClipboard(full).then(() => {
        copy.textContent = 'copied';
        setTimeout(() => { copy.textContent = 'copy'; }, 1500);
      });
    });
    element.append(copy);
    return element;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

const setInlineResults = StateEffect.define<InlineResult[]>();

/** Podkreślenie miejsca błędu składni; pusta lista usuwa podkreślenia. */
export interface ErrorMark {
  from: number;
  to: number;
  message: string;
}

const setErrorMarks = StateEffect.define<ErrorMark[]>();

const errorMarksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    let updated = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(setErrorMarks)) {
        const length = transaction.state.doc.length;
        updated = Decoration.set(
          effect.value
            .filter((mark) => mark.from < mark.to && mark.to <= length)
            .map((mark) => Decoration.mark({ class: 'cm-sql-error', attributes: { title: mark.message } }).range(mark.from, mark.to)),
          true,
        );
      }
    }
    return updated;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const inlineResultsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    let updated = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(setInlineResults)) {
        const document = transaction.state.doc;
        updated = Decoration.set(
          effect.value
            .filter((result) => result.position <= document.length)
            .map((result) => Decoration.widget({ widget: new InlineResultWidget(result.label, result.value), block: true, side: 1 }).range(document.lineAt(result.position).to)),
          true,
        );
      }
    }
    return updated;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function createEditor(parent: HTMLElement, initialText: string, onRun: () => void, onExplain: () => void, onFormat: () => void): SqlEditor {
  const language = new Compartment();
  const languageFor = (schema: Record<string, string[]>) => sql({ dialect: MySQL, schema, upperCaseKeywords: true });
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: initialText,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        autocompletion(),
        language.of(languageFor({})),
        oneDark,
        inlineResultsField,
        errorMarksField,
        keymap.of([
          { key: 'Mod-Enter', run: () => { onRun(); return true; }, preventDefault: true },
          { key: 'Mod-Shift-e', run: () => { onExplain(); return true; }, preventDefault: true },
          { key: 'Mod-Shift-f', run: () => { onFormat(); return true; }, preventDefault: true },
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...historyKeymap,
          ...completionKeymap,
          indentWithTab,
        ]),
        EditorView.theme({
          '&': { height: '100%' },
          '.cm-scroller': { overflow: 'auto' },
          '.cm-inline-result': {
            color: '#8fd694',
            background: 'rgba(95, 184, 101, 0.08)',
            borderLeft: '2px solid #5fb865',
            padding: '1px 8px 1px 12px',
            whiteSpace: 'pre',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            userSelect: 'text',
          },
          '.cm-inline-null': { color: '#8c8f94', fontStyle: 'italic' },
          '.cm-sql-error': { textDecoration: 'underline wavy #e05555', textUnderlineOffset: '3px', background: 'rgba(224, 85, 85, 0.15)' },
          '.cm-inline-expanded': { whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxWidth: 'calc(100vw - 90px)' },
          '.cm-inline-button': {
            marginLeft: '10px',
            padding: '0 6px',
            font: '11px "Segoe UI", sans-serif',
            color: '#8c8f94',
            background: 'transparent',
            border: '1px solid #3c3f41',
            borderRadius: '3px',
            cursor: 'pointer',
          },
          '.cm-inline-button:hover': { color: '#dfe1e5', borderColor: '#5a5d63' },
        }),
      ],
    }),
  });

  return {
    view,
    setSchema: (schema) => view.dispatch({ effects: language.reconfigure(languageFor(schema)) }),
    selection: () => {
      const range = view.state.selection.main;
      if (range.empty) {
        return null;
      }
      return { text: view.state.sliceDoc(range.from, range.to), from: range.from };
    },
    text: () => view.state.doc.toString(),
    cursor: () => view.state.selection.main.head,
    setText: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }),
    showInlineResults: (results) => view.dispatch({ effects: setInlineResults.of(results) }),
    showErrorMarks: (marks) => view.dispatch({
      effects: marks.length > 0 && marks[0].to <= view.state.doc.length
        ? [setErrorMarks.of(marks), EditorView.scrollIntoView(marks[0].from, { y: 'center' })]
        : [setErrorMarks.of(marks)],
    }),
    format: () => {
      const range = view.state.selection.main;
      const from = range.empty ? 0 : range.from;
      const to = range.empty ? view.state.doc.length : range.to;
      const formatted = formatSql(view.state.sliceDoc(from, to));
      view.dispatch({ changes: { from, to, insert: formatted }, selection: range.empty ? undefined : { anchor: from, head: from + formatted.length } });
    },
  };
}
