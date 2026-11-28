import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { MySQL, sql } from '@codemirror/lang-sql';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { Compartment, EditorState, RangeSet, StateEffect, StateField } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { Decoration, DecorationSet, drawSelection, EditorView, gutter, GutterMarker, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, WidgetType } from '@codemirror/view';
import { writeClipboard } from './dom';
import { formatSql } from './format';

/** Wynik skalarny pokazywany pod zapytaniem; `from`-`to` - zapytanie w tekście edytora, `value` null dla NULL. */
export interface InlineResult {
  from: number;
  to: number;
  label: string;
  value: string | null;
}

/** Fragment tekstu edytora (np. zapytanie). */
export interface TextRange {
  from: number;
  to: number;
}

export interface SqlEditor {
  view: EditorView;
  setSchema(schema: Record<string, string[]>): void;
  /** Zaznaczony tekst i jego początek albo `null`, gdy nic nie jest zaznaczone. */
  selection(): { text: string; from: number } | null;
  text(): string;
  cursor(): number;
  setText(text: string): void;
  /** Usuwa wyniki skalarne zapytań nachodzących na `ranges` i dodaje `results`; pozostałe wyniki zostają. */
  replaceInlineResults(ranges: TextRange[], results: InlineResult[]): void;
  /** Formatuje zaznaczenie albo - bez zaznaczenia - całą treść; rzuca wyjątek przy błędzie składni. */
  format(): void;
  /** Zastępuje podkreślenia błędów; pierwsze przewija do widoku. */
  showErrorMarks(marks: ErrorMark[]): void;
  /** Pokazuje wskaźnik wykonywania przy linii z pozycją `position` (początek zapytania); `null` go ukrywa. */
  showRunning(position: number | null): void;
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

export const inlineResultsEffect = StateEffect.define<{ ranges: TextRange[]; results: InlineResult[] }>();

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

/** Wyniki skalarne razem z zakresem ich zapytań, przesuwanym przy edycji; zapytanie usunięte w całości traci wynik. */
export const inlineResultsField = StateField.define<InlineResult[]>({
  create: () => [],
  update(results, transaction) {
    let updated = transaction.docChanged
      ? results
        .map((result) => ({ ...result, from: transaction.changes.mapPos(result.from, 1), to: transaction.changes.mapPos(result.to, -1) }))
        .filter((result) => result.from < result.to)
      : results;
    for (const effect of transaction.effects) {
      if (effect.is(inlineResultsEffect)) {
        const length = transaction.state.doc.length;
        const overlaps = (result: InlineResult) => effect.value.ranges.some((range) => result.from <= range.to && range.from <= result.to);
        updated = [
          ...updated.filter((result) => !overlaps(result)),
          ...effect.value.results.filter((result) => result.from < result.to && result.to <= length),
        ];
      }
    }
    return updated;
  },
  provide: (field) => EditorView.decorations.compute([field], (state) => Decoration.set(
    state.field(field).map((result) => Decoration.widget({ widget: new InlineResultWidget(result.label, result.value), block: true, side: 1 }).range(state.doc.lineAt(result.to).to)),
    true,
  )),
});

class RunningMarker extends GutterMarker {
  override toDOM(): Node {
    const spinner = document.createElement('span');
    spinner.className = 'spinner';
    return spinner;
  }
}

const runningMarker = new RunningMarker();
const setRunning = StateEffect.define<number | null>();

/** Początek wykonywanego zapytania (przesuwany przy edycji) albo `null`. */
const runningField = StateField.define<number | null>({
  create: () => null,
  update(position, transaction) {
    let updated = position === null ? null : transaction.changes.mapPos(position);
    for (const effect of transaction.effects) {
      if (effect.is(setRunning)) {
        updated = effect.value !== null && effect.value <= transaction.state.doc.length ? effect.value : null;
      }
    }
    return updated;
  },
});

/** Kolumna wskaźnika wykonywania między numerami linii a tekstem; ma stałą szerokość, więc tekst się nie przesuwa. */
const runningGutter = [
  runningField,
  gutter({
    class: 'cm-running-gutter',
    markers: (view) => {
      const position = view.state.field(runningField);
      return position === null ? RangeSet.empty : RangeSet.of([runningMarker.range(view.state.doc.lineAt(position).from)]);
    },
  }),
];

export function createEditor(parent: HTMLElement, initialText: string, onRun: () => void, onExplain: () => void, onFormat: () => void, onRunInNewTabs: () => void): SqlEditor {
  const language = new Compartment();
  const languageFor = (schema: Record<string, string[]>) => sql({ dialect: MySQL, schema, upperCaseKeywords: true });
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: initialText,
      extensions: [
        lineNumbers(),
        runningGutter,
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
          { key: 'Mod-Shift-Enter', run: () => { onRunInNewTabs(); return true; }, preventDefault: true },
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
          '.cm-running-gutter': { width: '18px' },
          '.cm-running-gutter .cm-gutterElement': { display: 'flex', alignItems: 'center', justifyContent: 'center' },
          '.cm-running-gutter .spinner': { width: '10px', height: '10px' },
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
    replaceInlineResults: (ranges, results) => view.dispatch({ effects: inlineResultsEffect.of({ ranges, results }) }),
    showErrorMarks: (marks) => view.dispatch({
      effects: marks.length > 0 && marks[0].to <= view.state.doc.length
        ? [setErrorMarks.of(marks), EditorView.scrollIntoView(marks[0].from, { y: 'center' })]
        : [setErrorMarks.of(marks)],
    }),
    showRunning: (position) => view.dispatch({ effects: setRunning.of(position) }),
    format: () => {
      const range = view.state.selection.main;
      const from = range.empty ? 0 : range.from;
      const to = range.empty ? view.state.doc.length : range.to;
      const formatted = formatSql(view.state.sliceDoc(from, to));
      view.dispatch({ changes: { from, to, insert: formatted }, selection: range.empty ? undefined : { anchor: from, head: from + formatted.length } });
    },
  };
}
