import { api, errorText, SchemaTables, TableDescription } from './api';
import { clear, h, icons } from './dom';

/** Panel schematu bazy po prawej: tabele połączenia, po rozwinięciu kolumny, indeksy i klucze obce. */
export interface SchemaPanel {
  element: HTMLElement;
  /** Pokazuje schemat połączenia (dane z pamięci podręcznej, jeśli są). */
  show(connectionId: string): void;
  /** Wczytuje od nowa listę tabel i rozwinięte tabele bieżącego połączenia. */
  refresh(): void;
  /** Zapomina wszystko (np. po zmianie połączeń). */
  reset(): void;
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

type Loaded<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; value: T };

/** @param onOpenTable Dwuklik na tabeli - pokazanie jej wierszy (np. SELECT * w nowej zakładce wyników). */
export function createSchemaPanel(onOpenTable: (table: string) => void): SchemaPanel {
  let connectionId = '';
  const tables = new Map<string, Loaded<SchemaTables>>();
  const descriptions = new Map<string, Loaded<TableDescription>>();
  const expanded = new Map<string, Set<string>>();
  /** Zwinięcie sekcji zmienione przez użytkownika (klucz: połączenie, tabela, sekcja); bez wpisu - domyślne. */
  const collapsedSections = new Map<string, boolean>();
  const list = h('div', { class: 'schema-list' });
  const count = h('span', { class: 'muted' });
  /** Filtr nazw tabel (fragment, bez względu na wielkość liter); zostaje przy odświeżaniu i zmianie połączenia. */
  let filter = '';
  const filterInput: HTMLInputElement = h('input', {
    type: 'text',
    class: 'schema-filter',
    placeholder: 'Filter tables…',
    'aria-label': 'Filter tables by name',
    spellcheck: 'false',
    oninput: () => { filter = filterInput.value.trim().toLowerCase(); list.scrollTop = 0; render(); },
    onkeydown: (event: KeyboardEvent) => {
      if (event.key === 'Escape' && filterInput.value) {
        event.stopPropagation();
        filterInput.value = '';
        filter = '';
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

  const loadDescription = (table: string): void => {
    const id = connectionId;
    const key = descriptionKey(table);
    if (descriptions.get(key)?.state !== 'ready') {
      descriptions.set(key, { state: 'loading' });
    }
    api.describeTable(id, table)
      .then((value) => descriptions.set(key, { state: 'ready', value }))
      .catch((error: unknown) => descriptions.set(key, { state: 'error', message: errorText(error) }))
      .finally(() => { if (id === connectionId) render(); });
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

  const renderDescription = (table: string): HTMLElement => {
    const loaded = descriptions.get(descriptionKey(table));
    if (!loaded || loaded.state === 'loading') {
      return h('div', { class: 'schema-details muted' }, 'Loading…');
    }
    if (loaded.state === 'error') {
      return h('div', { class: 'schema-details error' }, loaded.message);
    }
    const description = loaded.value;
    return h('div', { class: 'schema-details' },
      section(table, 'Columns', description.columns.map((column) => h('div', { class: 'schema-row', title: [column.type, column.nullable ? 'NULL' : 'NOT NULL', column.extra].filter(Boolean).join(' · ') },
        h('span', { class: 'schema-name' }, column.name, keyBadge(column.key)),
        h('span', { class: 'schema-type' }, column.type, column.nullable ? h('span', { class: 'muted' }, ' null') : null)))),
      section(table, 'Indexes', description.indexes.map((index) => h('div', { class: 'schema-row' },
        h('span', { class: 'schema-name' }, index.name, index.unique ? h('span', { class: 'schema-badge uq' }, 'UQ') : null),
        h('span', { class: 'schema-type' }, index.columns)))),
      section(table, 'Foreign keys', description.foreignKeys.map((key) => h('div', { class: 'schema-row', title: key.name },
        h('span', { class: 'schema-name' }, key.column),
        h('span', { class: 'schema-type' }, `→ ${key.references}`)))),
      section(table, 'Referenced by', description.referencedBy.map((reference) => h('div', { class: 'schema-row', title: reference.name },
        h('span', { class: 'schema-name' }, reference.from),
        h('span', { class: 'schema-type' }, `→ ${reference.column}`)))));
  };

  function render(): void {
    const scrollTop = list.scrollTop;
    renderList();
    list.scrollTop = scrollTop;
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
    const shown = filter ? loaded.value.tables.filter((table) => table.name.toLowerCase().includes(filter)) : loaded.value.tables;
    count.textContent = filter ? `${shown.length} / ${loaded.value.tables.length}` : String(loaded.value.tables.length);
    if (shown.length === 0) {
      list.append(h('div', { class: 'schema-empty muted' }, filter ? 'No tables match the filter.' : 'No tables.'));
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
        title: `${table.name}\n\nDouble-click to show its rows (SELECT *)`,
        ondblclick: (event: MouseEvent) => {
          if (!(event.target as HTMLElement).closest('.schema-toggle')) {
            onOpenTable(table.name);
          }
        },
      },
        h('button', { class: 'schema-toggle', 'aria-label': isOpen ? `Collapse ${table.name}` : `Expand ${table.name}`, 'aria-expanded': isOpen ? 'true' : 'false', onclick: toggle }, isOpen ? '▾' : '▸'),
        h('span', { class: 'schema-table-name' }, table.name),
        table.estimatedRows !== null ? h('span', { class: 'schema-rows', title: 'Estimated rows (table statistics)' }, `~${table.estimatedRows.toLocaleString('en-US')}`) : null));
      if (isOpen) {
        list.append(renderDescription(table.name));
      }
    }
  }

  const refresh = (): void => {
    if (!connectionId) {
      return;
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
    reset(): void {
      tables.clear();
      descriptions.clear();
      const id = connectionId;
      connectionId = '';
      this.show(id);
    },
  };
}
