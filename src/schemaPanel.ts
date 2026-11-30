import { api, errorText, SchemaColumn, SchemaColumnMask, SchemaTables, TableDescription } from './api';
import { clear, formatBytes, h, icons } from './dom';
import { isEmptyFilter, matchesColumn, matchesTable, matchRanges, parseSchemaFilter, SchemaFilter } from './schemaFilter';

/** Panel schematu bazy po prawej: tabele połączenia, po rozwinięciu kolumny, indeksy i klucze obce. */
export interface SchemaPanel {
  element: HTMLElement;
  /** Pokazuje schemat połączenia (dane z pamięci podręcznej, jeśli są). */
  show(connectionId: string): void;
  /** Wczytuje od nowa listę tabel i rozwinięte tabele bieżącego połączenia. */
  refresh(): void;
  /** Zapomina wszystko (np. po zmianie połączeń). */
  reset(): void;
  /** Reguły maskowania się zmieniły - znaczniki kolumn liczone od nowa. */
  maskRulesChanged(): void;
  /** Wczytany już opis tabeli połączenia (kolumny, klucze) albo null. */
  cachedDescription(connectionId: string, table: string): TableDescription | null;
  /** Opis tabeli: wczytany albo wczytywany teraz - trafia do panelu, rozwinięcie tabeli go nie pobiera ponownie. */
  describe(connectionId: string, table: string): Promise<TableDescription>;
}

const WIDTH_KEY = 'sql-client.schemaPanelWidth';
const MIN_WIDTH = 200;
const DEFAULT_WIDTH = 300;

/** Szerokość panelu: najmniej 200 px, najwyżej 70% okna. */
function clampWidth(width: number): number {
  return Math.round(Math.max(MIN_WIDTH, Math.min(width, window.innerWidth * 0.7)));
}

function readWidth(): number {
  try {
    const saved = Number(localStorage.getItem(WIDTH_KEY));
    return saved > 0 ? clampWidth(saved) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

/** Rodzaj kolumny generowanej z EXTRA („VIRTUAL GENERATED”, „STORED GENERATED”, w MariaDB też „PERSISTENT”) albo null. */
function generationKind(extra: string): string | null {
  return /\b(VIRTUAL|STORED|PERSISTENT)\s+GENERATED\b/i.exec(extra)?.[1].toUpperCase() ?? null;
}

type Loaded<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; value: T };

/**
 * @param onOpenTable Dwuklik na tabeli - pokazanie jej wierszy (np. SELECT * w nowej zakładce wyników).
 * @param onTableMenu Prawy przycisk na tabeli - menu tabeli.
 * @param onColumnMenu Prawy przycisk na kolumnie - menu kolumny (reguły maskowania).
 */
export function createSchemaPanel(
  onOpenTable: (table: string) => void,
  onTableMenu: (event: MouseEvent, table: SchemaTables['tables'][number]) => void,
  onColumnMenu: (event: MouseEvent, table: string, column: string, maskState: SchemaColumnMask | null, generated: boolean) => void,
): SchemaPanel {
  let connectionId = '';
  const tables = new Map<string, Loaded<SchemaTables>>();
  const descriptions = new Map<string, Loaded<TableDescription>>();
  /** Kolumny całej bazy pogrupowane po tabelach - wczytywane przy pierwszym szukaniu kolumn w danym połączeniu. */
  const allColumns = new Map<string, Loaded<Map<string, SchemaColumn[]>>>();
  const expanded = new Map<string, Set<string>>();
  /** Zwinięcie sekcji zmienione przez użytkownika (klucz: połączenie, tabela, sekcja); bez wpisu - domyślne. */
  const collapsedSections = new Map<string, boolean>();
  const list = h('div', { class: 'schema-list' });
  const count = h('span', { class: 'muted' });
  /** Filtr tabel i kolumn (składnia w schemaFilter.ts); zostaje przy odświeżaniu i zmianie połączenia. */
  let filter: SchemaFilter = parseSchemaFilter('');
  const filterInput: HTMLInputElement = h('input', {
    type: 'text',
    class: 'schema-filter',
    placeholder: 'Filter: table  .column  :type',
    title: 'foo - tables with foo in the name\n.foo - columns with foo in the name\ntable.foo - columns with foo in tables with table in the name\ntable. - all columns of those tables\n:json - columns with json in the type\nSpace combines conditions: table :char, .foo :int\nEsc - clear',
    'aria-label': 'Filter tables and columns',
    spellcheck: 'false',
    oninput: () => { filter = parseSchemaFilter(filterInput.value); list.scrollTop = 0; render(); },
    onkeydown: (event: KeyboardEvent) => {
      if (event.key === 'Escape' && filterInput.value) {
        event.stopPropagation();
        filterInput.value = '';
        filter = parseSchemaFilter('');
        render();
      }
    },
  });

  const descriptionKey = (table: string) => `${connectionId}\n${table}`;
  const expandedTables = (): Set<string> => {
    let set = expanded.get(connectionId);
    if (!set) {
      set = new Set();
      expanded.set(connectionId, set);
    }
    return set;
  };

  // Przy odświeżaniu stare dane zostają widoczne do przyjścia nowych - lista nie znika i nie traci przewinięcia.
  const loadTables = (): void => {
    const id = connectionId;
    if (tables.get(id)?.state !== 'ready') {
      tables.set(id, { state: 'loading' });
      render();
    }
    api.schemaTables(id)
      .then((value) => tables.set(id, { state: 'ready', value }))
      .catch((error: unknown) => tables.set(id, { state: 'error', message: errorText(error) }))
      .finally(() => { if (id === connectionId) render(); });
  };

  /** Trwające wczytywania opisów (klucz jak w `descriptions`) - drugie żądanie tej samej tabeli czeka na pierwsze. */
  const pendingDescriptions = new Map<string, Promise<TableDescription>>();

  const loadDescription = (table: string, id = connectionId): Promise<TableDescription> => {
    const key = `${id}\n${table}`;
    if (descriptions.get(key)?.state !== 'ready') {
      descriptions.set(key, { state: 'loading' });
    }
    const promise = api.describeTable(id, table);
    pendingDescriptions.set(key, promise);
    promise
      .then((value) => descriptions.set(key, { state: 'ready', value }))
      .catch((error: unknown) => descriptions.set(key, { state: 'error', message: errorText(error) }))
      .finally(() => {
        if (pendingDescriptions.get(key) === promise) {
          pendingDescriptions.delete(key);
        }
        if (id === connectionId) render();
      });
    return promise;
  };

  const loadAllColumns = (): void => {
    const id = connectionId;
    if (allColumns.get(id)?.state !== 'ready') {
      allColumns.set(id, { state: 'loading' });
    }
    api.schemaColumns(id)
      .then((columns) => {
        const byTable = new Map<string, SchemaColumn[]>();
        for (const column of columns) {
          const list = byTable.get(column.table) ?? [];
          list.push(column);
          byTable.set(column.table, list);
        }
        allColumns.set(id, { state: 'ready', value: byTable });
      })
      .catch((error: unknown) => allColumns.set(id, { state: 'error', message: errorText(error) }))
      .finally(() => { if (id === connectionId) render(); });
  };

  /** Tekst z podświetlonymi fragmentami filtra. */
  const highlighted = (text: string, fragments: string[]): (string | HTMLElement)[] => {
    const parts: (string | HTMLElement)[] = [];
    let at = 0;
    for (const [from, to] of matchRanges(text, fragments)) {
      parts.push(text.slice(at, from), h('mark', { class: 'schema-hit' }, text.slice(from, to)));
      at = to;
    }
    parts.push(text.slice(at));
    return parts;
  };

  /**
   * Stan maskowania kolumn z samych reguł (Copy masked i MCP) - wspólny dla połączeń, bo reguły są globalne; liczony
   * w backendzie przy pierwszym pokazaniu kolumny, czyszczony po zmianie reguł.
   */
  const maskStates = new Map<string, SchemaColumnMask>();
  const maskPending = new Set<string>();
  const maskKey = (table: string, column: string): string => `${table.toLowerCase()}\n${column.toLowerCase()}`;
  const ensureMaskStates = (table: string, columns: { name: string; type: string }[]): void => {
    const missing = columns.filter((column) => !maskStates.has(maskKey(table, column.name)) && !maskPending.has(maskKey(table, column.name)));
    if (missing.length === 0) {
      return;
    }
    missing.forEach((column) => maskPending.add(maskKey(table, column.name)));
    api.ruleMaskStates(missing.map((column) => ({ table, name: column.name, type: column.type })))
      .then((states) => states.forEach((state, index) => maskStates.set(maskKey(table, missing[index].name), state)))
      .catch(() => { /* bez znaczników - panel działa dalej */ })
      .finally(() => {
        missing.forEach((column) => maskPending.delete(maskKey(table, column.name)));
        render();
      });
  };

  const maskMark = (table: string, column: string): HTMLElement | null => {
    const state = maskStates.get(maskKey(table, column));
    if (state?.state === 'masked' || state?.state === 'conditional') {
      const mark = h('span', { class: `schema-mask ${state.state}` });
      mark.append(icons.lock());
      return mark;
    }
    return null;
  };

  const columnRow = (table: string, column: { name: string; type: string; nullable: boolean; key: string; extra: string }, nameHits: string[] = [], typeHits: string[] = []): HTMLElement => {
    return h('div', {
      class: 'schema-row',
      'data-table': table,
      'data-column': column.name,
      oncontextmenu: (event: MouseEvent) => onColumnMenu(event, table, column.name, maskStates.get(maskKey(table, column.name)) ?? null, generationKind(column.extra) !== null),
    },
      maskMark(table, column.name),
      h('span', { class: 'schema-name' }, ...highlighted(column.name, nameHits), keyBadge(column.key), generatedBadge(column.extra)),
      h('span', { class: 'schema-type' }, ...highlighted(column.type, typeHits), column.nullable ? h('span', { class: 'muted' }, ' null') : null));
  };

  /** Sekcja opisu tabeli (Columns, Indexes…); klik w nagłówek zwija ją i rozwija - stan per tabela, w pamięci. */
  const section = (table: string, title: string, rows: HTMLElement[]): HTMLElement | null => {
    if (rows.length === 0) {
      return null;
    }
    const key = `${descriptionKey(table)}\n${title}`;
    // Domyślnie rozwinięte tylko kolumny; indeksy i klucze obce zwinięte.
    const collapsed = collapsedSections.get(key) ?? title !== 'Columns';
    return h('div', { class: 'schema-section' },
      h('div', {
        class: 'schema-section-title',
        onclick: () => {
          collapsedSections.set(key, !collapsed);
          render();
        },
      }, h('span', { class: 'schema-caret' }, collapsed ? '▸' : '▾'), title, h('span', { class: 'schema-section-count' }, String(rows.length))),
      ...(collapsed ? [] : rows));
  };

  const keyBadge = (key: string): HTMLElement | null => {
    const label = key === 'PRI' ? 'PK' : key === 'UNI' ? 'UQ' : key === 'MUL' ? 'IDX' : null;
    return label ? h('span', { class: `schema-badge ${label.toLowerCase()}`, title: { PK: 'Primary key', UQ: 'Unique', IDX: 'Part of an index' }[label] }, label) : null;
  };

  /** ON DELETE, które coś robi z wierszami (CASCADE, SET NULL); RESTRICT / NO ACTION - bez odznaki. */
  const onDeleteBadge = (rule: string | null): HTMLElement | null => {
    const upper = (rule ?? '').toUpperCase();
    return upper === 'CASCADE' || upper === 'SET NULL'
      ? h('span', { class: `schema-badge ${upper === 'CASCADE' ? 'cascade' : 'setnull'}` }, upper)
      : null;
  };

  const generatedBadge = (extra: string): HTMLElement | null => {
    const kind = generationKind(extra);
    return kind ? h('span', { class: 'schema-badge gen', title: `Generated column (${kind})` }, 'GEN') : null;
  };

  /** Linie „ON UPDATE / ON DELETE” do podpowiedzi klucza; bez nich, gdy serwer nie udostępnił reguł. */
  const rulesText = (key: { onUpdate: string | null; onDelete: string | null }): string =>
    (key.onUpdate ? `\nON UPDATE ${key.onUpdate}` : '') + (key.onDelete ? `\nON DELETE ${key.onDelete}` : '');

  const renderDescription = (table: string): HTMLElement => {
    const loaded = descriptions.get(descriptionKey(table));
    if (!loaded || loaded.state === 'loading') {
      return h('div', { class: 'schema-details muted' }, 'Loading…');
    }
    if (loaded.state === 'error') {
      return h('div', { class: 'schema-details error' }, loaded.message);
    }
    const description = loaded.value;
    ensureMaskStates(table, description.columns);
    return h('div', { class: 'schema-details' },
      section(table, 'Columns', description.columns.map((column) => columnRow(table, column))),
      section(table, 'Indexes', description.indexes.map((index) => h('div', { class: 'schema-row' },
        h('span', { class: 'schema-name' }, index.name, index.unique ? h('span', { class: 'schema-badge uq' }, 'UQ') : null),
        h('span', { class: 'schema-type' }, index.columns)))),
      section(table, 'Foreign keys', description.foreignKeys.map((key) => h('div', { class: 'schema-row schema-link', title: `${key.name}${rulesText(key)}\n\nClick to go to ${tableOf(key.references)}`, onclick: () => reveal(tableOf(key.references), columnOf(key.references)) },
        h('span', { class: 'schema-name' }, key.column),
        h('span', { class: 'schema-type' }, `→ ${key.references}`, onDeleteBadge(key.onDelete))))),
      section(table, 'Referenced by', description.referencedBy.map((reference) => h('div', { class: 'schema-row schema-link', title: `${reference.name}${rulesText(reference)}\n\nClick to go to ${tableOf(reference.from)}`, onclick: () => reveal(tableOf(reference.from), columnOf(reference.from)) },
        h('span', { class: 'schema-name' }, reference.from),
        h('span', { class: 'schema-type' }, `→ ${reference.column}`, onDeleteBadge(reference.onDelete))))));
  };

  /** Szacowana liczba wierszy i rozmiar (dane + indeksy) w wierszu tabeli, skrótowo; dokładnie w podpowiedzi. */
  const tableStats = (table: SchemaTables['tables'][number]): HTMLElement | null => {
    const parts: string[] = [];
    const details: string[] = [];
    if (table.estimatedRows !== null) {
      parts.push(`~${table.estimatedRows.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 })}`);
      details.push(`~${table.estimatedRows.toLocaleString('en-US')} rows`);
    }
    if (table.sizeBytes !== null) {
      parts.push(formatBytes(table.sizeBytes));
      details.push(`${formatBytes(table.sizeBytes)} (data + indexes)`);
    }
    return parts.length > 0 ? h('span', { class: 'schema-rows', title: `${details.join('\n')}\n\nEstimates from table statistics` }, parts.join(' · ')) : null;
  };

  /** Nazwa tabeli i kolumny z „tabela.kolumna”. */
  const tableOf = (qualified: string): string => qualified.slice(0, qualified.indexOf('.'));
  const columnOf = (qualified: string): string => qualified.slice(qualified.indexOf('.') + 1);

  /**
   * Podświetlenie po przejściu do tabeli: tabela od kliknięcia, kolumna od chwili, gdy się pojawi (opis tabeli bywa
   * jeszcze wczytywany). To stan odtwarzany przy każdym rysowaniu (ujemne `animation-delay`), bo panel przerysowuje
   * się po wczytaniu opisu i stanów maskowania - inaczej podświetlenie gasłoby od razu.
   */
  // Muszą się zgadzać z czasem animacji `.schema-table.flash` i `.schema-row.flash` w styles.css.
  const TABLE_FLASH_MS = 4500;
  const COLUMN_FLASH_MS = 4500;
  let highlight: { table: string; column: string; since: number; columnSince: number | null } | null = null;
  const mark = (element: HTMLElement, elapsed: number): void => {
    element.classList.add('flash');
    element.style.animationDelay = `-${elapsed}ms`;
  };
  const applyHighlight = (): void => {
    if (!highlight) {
      return;
    }
    const now = Date.now();
    const { table, column } = highlight;
    const tableRow = [...list.querySelectorAll<HTMLElement>('.schema-table')].find((element) => element.dataset.table === table);
    if (tableRow && now - highlight.since < TABLE_FLASH_MS) {
      mark(tableRow, now - highlight.since);
    }
    const columnRow = [...list.querySelectorAll<HTMLElement>('.schema-row[data-column]')]
      .find((element) => element.dataset.table === table && element.dataset.column?.toLowerCase() === column.toLowerCase());
    if (columnRow) {
      if (highlight.columnSince === null) {
        highlight.columnSince = now;
        columnRow.scrollIntoView({ block: 'nearest' });
      }
      if (now - highlight.columnSince < COLUMN_FLASH_MS) {
        mark(columnRow, now - highlight.columnSince);
        return;
      }
    } else if (descriptions.get(descriptionKey(table))?.state === 'loading') {
      return; // kolumna pojawi się po wczytaniu opisu
    }
    if (now - highlight.since >= TABLE_FLASH_MS) {
      highlight = null;
    }
  };

  /**
   * Przejście do tabeli (klucz obcy, „Referenced by”): rozwija ją, przewija do niej i podświetla ją oraz wskazaną
   * kolumnę; filtr, który ją ukrywa, jest czyszczony.
   */
  function reveal(table: string, column: string): void {
    if (filter.columnMode || !matchesTable(filter, table)) {
      filterInput.value = '';
      filter = parseSchemaFilter('');
    }
    expandedTables().add(table);
    if (!descriptions.has(descriptionKey(table))) {
      loadDescription(table);
    }
    highlight = { table, column, since: Date.now(), columnSince: null };
    render();
    [...list.querySelectorAll<HTMLElement>('.schema-table')].find((element) => element.dataset.table === table)?.scrollIntoView({ block: 'start' });
    applyHighlight();
  }

  function render(): void {
    const scrollTop = list.scrollTop;
    renderList();
    list.scrollTop = scrollTop;
    applyHighlight();
  }

  function renderList(): void {
    clear(list);
    count.textContent = '';
    if (!connectionId) {
      list.append(h('div', { class: 'schema-empty muted' }, 'No connection.'));
      return;
    }
    const loaded = tables.get(connectionId);
    if (!loaded || loaded.state === 'loading') {
      list.append(h('div', { class: 'schema-empty muted' }, 'Loading tables…'));
      return;
    }
    if (loaded.state === 'error') {
      list.append(h('div', { class: 'schema-empty error' }, loaded.message));
      return;
    }
    const filtered = !isEmptyFilter(filter);
    const shown = loaded.value.tables.filter((table) => matchesTable(filter, table.name));
    if (filter.columnMode) {
      renderColumnMatches(shown, loaded.value.tables.length);
      return;
    }
    count.title = '';
    count.textContent = filtered ? `${shown.length} / ${loaded.value.tables.length}` : String(loaded.value.tables.length);
    if (shown.length === 0) {
      list.append(h('div', { class: 'schema-empty muted' }, filtered ? 'No tables match the filter.' : 'No tables.'));
      return;
    }
    const open = expandedTables();
    for (const table of shown) {
      const isOpen = open.has(table.name);
      const toggle = (): void => {
        if (isOpen) {
          open.delete(table.name);
        } else {
          open.add(table.name);
          if (!descriptions.has(descriptionKey(table.name))) {
            loadDescription(table.name);
          }
        }
        render();
      };
      // Rozwijanie tylko strzałką - reszta wiersza zostaje na inne działania (np. dwuklik).
      list.append(h('div', {
        class: isOpen ? 'schema-table open' : 'schema-table',
        'data-table': table.name,
        title: `${table.name}\n\nDouble-click to show its rows (SELECT *) · right-click for more`,
        oncontextmenu: (event: MouseEvent) => onTableMenu(event, table),
        ondblclick: (event: MouseEvent) => {
          if (!(event.target as HTMLElement).closest('.schema-toggle')) {
            onOpenTable(table.name);
          }
        },
      },
        h('button', { class: 'schema-toggle', 'aria-label': isOpen ? `Collapse ${table.name}` : `Expand ${table.name}`, 'aria-expanded': isOpen ? 'true' : 'false', onclick: toggle }, isOpen ? '▾' : '▸'),
        h('span', { class: 'schema-table-name' }, table.name),
        tableStats(table)));
      if (isOpen) {
        list.append(renderDescription(table.name));
      }
    }
  }

  /** Szukanie kolumn: pasujące tabele z samymi pasującymi kolumnami (dopasowanie podświetlone), bez indeksów i kluczy. */
  function renderColumnMatches(tablesShown: SchemaTables['tables'], total: number): void {
    const loaded = allColumns.get(connectionId);
    if (!loaded) {
      loadAllColumns();
      list.append(h('div', { class: 'schema-empty muted' }, 'Loading columns…'));
      return;
    }
    if (loaded.state === 'loading') {
      list.append(h('div', { class: 'schema-empty muted' }, 'Loading columns…'));
      return;
    }
    if (loaded.state === 'error') {
      list.append(h('div', { class: 'schema-empty error' }, loaded.message));
      return;
    }
    let tableCount = 0;
    let columnCount = 0;
    for (const table of tablesShown) {
      const columns = (loaded.value.get(table.name) ?? []).filter((column) => matchesColumn(filter, column));
      if (columns.length === 0) {
        continue;
      }
      tableCount += 1;
      columnCount += columns.length;
      ensureMaskStates(table.name, columns);
      list.append(
        h('div', {
          class: 'schema-table open',
          title: `${table.name}\n\nDouble-click to show its rows (SELECT *) · right-click for more`,
          ondblclick: () => onOpenTable(table.name),
          oncontextmenu: (event: MouseEvent) => onTableMenu(event, table),
        },
          h('span', { class: 'schema-toggle', 'aria-hidden': 'true' }),
          h('span', { class: 'schema-table-name' }, ...highlighted(table.name, filter.tables)),
          h('span', { class: 'schema-rows', title: 'Matching columns' }, String(columns.length))),
        h('div', { class: 'schema-details' }, ...columns.map((column) => columnRow(table.name, column, filter.columns, filter.types))));
    }
    count.textContent = `${tableCount} / ${total}`;
    count.title = `${columnCount} ${columnCount === 1 ? 'column' : 'columns'} in ${tableCount} ${tableCount === 1 ? 'table' : 'tables'}`;
    if (tableCount === 0) {
      list.append(h('div', { class: 'schema-empty muted' }, 'No columns match the filter.'));
    }
  }

  const refresh = (): void => {
    if (!connectionId) {
      return;
    }
    if (allColumns.has(connectionId)) {
      loadAllColumns();
    }
    // Opisy zwiniętych tabel są zapominane (wczytają się przy rozwinięciu), rozwinięte - wczytywane od nowa.
    const open = expandedTables();
    for (const key of [...descriptions.keys()].filter((key) => key.startsWith(`${connectionId}\n`) && !open.has(key.slice(connectionId.length + 1)))) {
      descriptions.delete(key);
    }
    loadTables();
    expandedTables().forEach((table) => loadDescription(table));
  };

  // Szerokość zmieniana myszką za lewą krawędź; zapamiętywana w localStorage.
  const resizer = h('div', { class: 'schema-resizer', title: 'Drag to resize' });
  const element = h('div', { class: 'schema-panel', style: `width:${readWidth()}px` },
    resizer,
    h('div', { class: 'schema-head' },
      h('span', { class: 'schema-title' }, 'Schema'), count,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn link schema-refresh', title: 'Reload tables, columns and keys from the database', 'aria-label': 'Refresh', onclick: () => refresh() }, icons.refresh())),
    h('div', { class: 'schema-filter-row' }, filterInput),
    list);
  resizer.addEventListener('mousedown', (start: MouseEvent) => {
    start.preventDefault();
    const initial = element.getBoundingClientRect().width;
    const move = (event: MouseEvent): void => {
      element.style.width = `${clampWidth(initial + start.clientX - event.clientX)}px`;
    };
    const up = (): void => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.classList.remove('resizing-columns');
      try {
        localStorage.setItem(WIDTH_KEY, String(Math.round(element.getBoundingClientRect().width)));
      } catch {
        // Bez pamięci przeglądarki szerokość po prostu nie zostanie zapamiętana.
      }
    };
    document.body.classList.add('resizing-columns');
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });

  return {
    element,
    show(id: string): void {
      if (id === connectionId && tables.has(id)) {
        return;
      }
      connectionId = id;
      list.scrollTop = 0;
      if (id && !tables.has(id)) {
        loadTables();
      } else {
        render();
      }
    },
    refresh,
    cachedDescription(id: string, table: string): TableDescription | null {
      const loaded = descriptions.get(`${id}\n${table}`);
      return loaded?.state === 'ready' ? loaded.value : null;
    },
    describe(id: string, table: string): Promise<TableDescription> {
      const key = `${id}\n${table}`;
      const loaded = descriptions.get(key);
      if (loaded?.state === 'ready') {
        return Promise.resolve(loaded.value);
      }
      return pendingDescriptions.get(key) ?? loadDescription(table, id);
    },
    reset(): void {
      tables.clear();
      descriptions.clear();
      allColumns.clear();
      const id = connectionId;
      connectionId = '';
      this.show(id);
    },
    maskRulesChanged(): void {
      maskStates.clear();
      render();
    },
  };
}
