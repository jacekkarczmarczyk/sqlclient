import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { MySQL, sql } from '@codemirror/lang-sql';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { Compartment, EditorState, RangeSet, StateEffect, StateField } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { Decoration, DecorationSet, drawSelection, EditorView, gutter, GutterMarker, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, WidgetType } from '@codemirror/view';
import { icons, writeClipboard } from './dom';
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
  /** Usuwa ikonki błędów zapytań nachodzących na `ranges` i dodaje `errors`; pozostałe zostają. */
  replaceStatementErrors(ranges: TextRange[], errors: StatementError[]): void;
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
    // Ikonka kopiowania przed napisem; po skopiowaniu na chwilę „copied”.
    const copyLabel = document.createElement('span');
    copyLabel.textContent = 'copy';
    const copy = inlineButton('', () => {
      void writeClipboard(full).then(() => {
        copyLabel.textContent = 'copied';
        setTimeout(() => { copyLabel.textContent = 'copy'; }, 1500);
      });
    });
    copy.classList.add('cm-inline-icon-button');
    copy.append(icons.copy(), copyLabel);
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

/** Zapytanie zakończone błędem: zakres w tekście edytora i komunikat do podpowiedzi ikonki. */
export interface StatementError {
  from: number;
  to: number;
  message: string;
}

/** Czerwone kółko z wykrzyknikiem; podpowiedź - treść błędu. */
class ErrorMarker extends GutterMarker {
  constructor(private readonly message: string) {
    super();
  }

  override eq(other: GutterMarker): boolean {
    return other instanceof ErrorMarker && other.message === this.message;
  }

  override toDOM(): Node {
    const icon = document.createElement('span');
    icon.className = 'cm-statement-error';
    icon.title = this.message;
    icon.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="#e05555"/><path d="M12 6.5v7" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/><circle cx="12" cy="17.5" r="1.6" fill="#fff"/></svg>';
    return icon;
  }
}

export const statementErrorsEffect = StateEffect.define<{ ranges: TextRange[]; errors: StatementError[] }>();

/** Błędy zapytań z zakresem przesuwanym przy edycji (jak wyniki skalarne); usunięte zapytanie traci ikonkę. */
export const statementErrorsField = StateField.define<StatementError[]>({
  create: () => [],
  update(errors, transaction) {
    let updated = transaction.docChanged
      ? errors
        .map((error) => ({ ...error, from: transaction.changes.mapPos(error.from, 1), to: transaction.changes.mapPos(error.to, -1) }))
        .filter((error) => error.from < error.to)
      : errors;
    for (const effect of transaction.effects) {
      if (effect.is(statementErrorsEffect)) {
        const length = transaction.state.doc.length;
        const overlaps = (error: StatementError) => effect.value.ranges.some((range) => error.from <= range.to && range.from <= error.to);
        updated = [
          ...updated.filter((error) => !overlaps(error)),
          ...effect.value.errors.filter((error) => error.from < error.to && error.to <= length),
        ];
      }
    }
    return updated;
  },
});

/**
 * Kolumna wskaźnika między numerami linii a tekstem: kręciołek przy wykonywanym zapytaniu, ikonka błędu przy zapytaniu
 * zakończonym błędem; ma stałą szerokość, więc tekst się nie przesuwa. Kręciołek ma pierwszeństwo w tej samej linii.
 */
const runningGutter = [
  runningField,
  statementErrorsField,
  gutter({
    class: 'cm-running-gutter',
    markers: (view) => {
      const position = view.state.field(runningField);
      const runningLine = position === null ? null : view.state.doc.lineAt(position).from;
      const markers = new Map<number, GutterMarker>();
      for (const error of view.state.field(statementErrorsField)) {
        markers.set(view.state.doc.lineAt(error.from).from, new ErrorMarker(error.message));
      }
      if (runningLine !== null) {
        markers.set(runningLine, runningMarker);
      }
      return RangeSet.of([...markers].sort(([left], [right]) => left - right).map(([line, marker]) => marker.range(line)));
    },
  }),
];

/** Podgląd SQL tylko do odczytu, z kolorowaniem składni jak w edytorze (np. CREATE TABLE); zaznaczanie i Ctrl+A działają. */
export function createSqlViewer(parent: HTMLElement, text: string): EditorView {
  return new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [lineNumbers(), drawSelection(), sql({ dialect: MySQL }), oneDark, EditorState.readOnly.of(true), keymap.of(defaultKeymap)],
    }),
  });
}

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
          '.cm-statement-error': { display: 'inline-flex', cursor: 'default' },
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
          '.cm-inline-icon-button': { display: 'inline-flex', alignItems: 'center', gap: '4px', verticalAlign: 'middle' },
          '.cm-inline-icon-button svg': { width: '11px', height: '11px' },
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
    replaceStatementErrors: (ranges, errors) => view.dispatch({ effects: statementErrorsEffect.of({ ranges, errors }) }),
    format: () => {
      const range = view.state.selection.main;
      const from = range.empty ? 0 : range.from;
      const to = range.empty ? view.state.doc.length : range.to;
      const formatted = formatSql(view.state.sliceDoc(from, to));
      view.dispatch({ changes: { from, to, insert: formatted }, selection: range.empty ? undefined : { anchor: from, head: from + formatted.length } });
    },
  };
}
