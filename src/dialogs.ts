import { api, Connection, ConnectionView, CopyFormat, errorText, HistoryEntry, MaskMode, MaskRule, Settings } from './api';
import { askConfirm, askText, clear, formatDuration, h, icons, openDialog, toast, writeClipboard } from './dom';
import { createSqlViewer } from './editor';
import { ResultTab } from './results';

const COLORS = ['#1f4d2b', '#6b1f1f', '#7a4a10', '#2e436e', '#4b2f6b'];
const MASK_MODES: Record<MaskMode, string> = {
  prefix3: 'first 3 characters + *** (default)',
  placeholder: '<text>',
  hash: 'hash (same value = same hash)',
};

function emptyConnection(): Connection {
  return { id: '', name: '', host: '127.0.0.1', port: 3306, user: '', database: '', readOnly: true, timeoutSeconds: 30, mcpEnabled: true, color: COLORS[0] };
}

/** Pozycja listy połączeń: zapisana wersja (null - nowe, niezapisane), szkic formularza, wpisane hasło i wynik testu. */
interface ConnectionEntry {
  key: string;
  saved: ConnectionView | null;
  draft: Connection;
  password: string;
  test: { text: string; ok: boolean } | null;
}

/** Pola połączenia bez `hasPassword` - do porównania szkicu z zapisaną wersją. */
function connectionFields(connection: Connection): string {
  const { id, name, host, port, user, database, readOnly, timeoutSeconds, mcpEnabled, color } = connection;
  return JSON.stringify({ id, name, host, port, user, database, readOnly, timeoutSeconds, mcpEnabled, color });
}

function plainConnection(connection: Connection): Connection {
  return JSON.parse(connectionFields(connection)) as Connection;
}

function isDirty(entry: ConnectionEntry): boolean {
  return !entry.saved || entry.password !== '' || connectionFields(entry.saved) !== connectionFields(entry.draft);
}

/** Handle okna połączeń: odświeżenie po zmianie z zewnątrz i zamknięcie z pytaniem o niezapisane zmiany. */
export interface ConnectionsDialog {
  refresh: () => Promise<void>;
  requestClose: () => Promise<void>;
}

/**
 * Okno połączeń: lista z kasowaniem (ikona kosza), formularz, test z wartości formularza, import z pliku opcji mysql.
 * Niezapisane zmiany każdego połączenia (także hasło) zostają przy przechodzeniu między połączeniami, na liście
 * z oznaczeniem „unsaved”; Save zapisuje wszystkie zmienione i zamyka okno; Close, Escape, ✕ i klik obok pytają
 * o niezapisane zmiany. `onClose` - po zamknięciu (okno z traya). `refresh` - po zmianie z zewnątrz (przełącznik MCP
 * w górnym pasku): szkic bez zmian bierze zapisaną wersję, ze zmianami - tylko nieruszone `mcpEnabled`.
 */
export async function openConnectionsDialog(onChanged: () => void, onClose?: () => void): Promise<ConnectionsDialog> {
  let entries: ConnectionEntry[] = [];
  let selectedKey = '';
  let newCounter = 0;
  const sidebar = h('div', { class: 'sidebar' });
  const form = h('div', { class: 'form' });
  const message = h('div', { class: 'message' });

  const setMessage = (text: string, ok = false): void => {
    message.textContent = text;
    message.className = ok ? 'message ok' : 'message';
  };

  /** Wczytuje zapisane połączenia, zachowując szkice ze zmianami i nowe pozycje (na końcu listy). */
  const syncSaved = (saved: ConnectionView[]): void => {
    const previous = new Map(entries.map((entry) => [entry.key, entry]));
    const next: ConnectionEntry[] = saved.map((connection) => {
      const entry = previous.get(connection.id);
      if (!entry) {
        return { key: connection.id, saved: connection, draft: plainConnection(connection), password: '', test: null };
      }
      if (!isDirty(entry)) {
        entry.draft = plainConnection(connection);
      } else if (entry.saved && entry.draft.mcpEnabled === entry.saved.mcpEnabled) {
        entry.draft.mcpEnabled = connection.mcpEnabled;
      }
      entry.saved = connection;
      return entry;
    });
    entries = [...next, ...entries.filter((entry) => !entry.saved)];
    if (!entries.some((entry) => entry.key === selectedKey)) {
      selectedKey = entries[0]?.key ?? '';
    }
  };

  const selected = (): ConnectionEntry | undefined => entries.find((entry) => entry.key === selectedKey);

  const addConnection = (): void => {
    const entry: ConnectionEntry = { key: `new:${++newCounter}`, saved: null, draft: emptyConnection(), password: '', test: null };
    entries.push(entry);
    selectedKey = entry.key;
    render();
    form.querySelector('input')?.focus();
  };

  const deleteEntry = async (entry: ConnectionEntry): Promise<void> => {
    if (entry.saved) {
      if (!await askConfirm('Delete connection', `Delete connection "${entry.saved.name}" and its password from Windows Credential Manager?`, 'Delete')) {
        return;
      }
      try {
        await api.deleteConnection(entry.saved.id);
      } catch (error) {
        setMessage(errorText(error));
        return;
      }
      onChanged();
    }
    const index = entries.indexOf(entry);
    entries.splice(index, 1);
    if (selectedKey === entry.key) {
      selectedKey = entries[Math.min(index, entries.length - 1)]?.key ?? '';
    }
    render();
  };

  const renderSidebar = (): void => {
    clear(sidebar);
    for (const entry of entries) {
      const { draft } = entry;
      const dirty = isDirty(entry);
      const details = `${draft.readOnly ? 'read-only · ' : ''}${draft.database || '(no database)'}${entry.saved?.hasPassword || entry.password ? '' : ' · no password'}`;
      sidebar.append(h('div', {
        class: entry.key === selectedKey ? 'item active' : 'item',
        onclick: () => { selectedKey = entry.key; setMessage(''); render(); },
      }, h('span', { class: 'swatch', style: `background:${draft.color};width:10px;height:10px` }), draft.name || 'New connection',
      h('small', {}, dirty ? h('span', { class: 'unsaved', title: 'Changes not saved yet' }, entry.saved ? '● unsaved · ' : '● new, unsaved · ') : null, details),
      h('button', { class: 'btn link item-delete', title: entry.saved ? 'Delete connection' : 'Discard new connection', onclick: (event: Event) => { event.stopPropagation(); void deleteEntry(entry); } }, icons.trash())));
    }
    sidebar.append(
      h('div', { class: 'item', style: 'color:var(--accent)', onclick: addConnection }, '+ Add connection'),
      h('div', { class: 'item', style: 'color:var(--accent)', onclick: importFile }, '⇪ Import from a mysql option file…'),
    );
  };

  const renderForm = (): void => {
    clear(form);
    const entry = selected();
    if (!entry) {
      form.append(h('span', { class: 'note' }, 'No connections - add one or import them from a mysql option file.'));
      return;
    }
    const { draft } = entry;
    // Każda zmiana pola odświeża listę (oznaczenie „unsaved”); formularz bez przerysowania - fokus zostaje.
    const changed = (): void => renderSidebar();
    const field = (label: string, input: HTMLElement): HTMLElement[] => [h('label', {}, label), input];
    const text = (key: 'name' | 'host' | 'user' | 'database') =>
      h('input', { type: 'text', value: draft[key], oninput: (event: Event) => { draft[key] = (event.target as HTMLInputElement).value; changed(); } });
    const mcpHint = (): string => draft.readOnly ? ' only SELECT/SHOW/DESCRIBE/EXPLAIN, masked results' : ' queries with masked results';
    const mcpNote = h('span', {}, mcpHint());
    const hasPassword = entry.saved?.hasPassword ?? false;
    const testResult = h('span', { class: entry.test?.ok ? 'test-result ok' : 'test-result' }, entry.test?.text ?? '');
    const runTest = async (): Promise<void> => {
      entry.test = { text: 'Connecting…', ok: true };
      testResult.textContent = entry.test.text;
      testResult.className = 'test-result ok';
      try {
        entry.test = { text: `✔ ${await api.testConnection(plainConnection(draft), entry.password || null)}`, ok: true };
      } catch (error) {
        entry.test = { text: errorText(error), ok: false };
      }
      // Wynik zostaje przy połączeniu; pole pokazuje go, jeśli to połączenie jest nadal wybrane.
      if (selected() === entry) {
        testResult.textContent = entry.test.text;
        testResult.className = entry.test.ok ? 'test-result ok' : 'test-result';
      }
    };
    form.append(
      ...field('Name', text('name')),
      ...field('Host', text('host')),
      ...field('Port', h('input', { type: 'number', value: draft.port, oninput: (event: Event) => { draft.port = Number((event.target as HTMLInputElement).value); changed(); } })),
      ...field('User', text('user')),
      ...field('Password', h('input', { type: 'password', value: entry.password, placeholder: hasPassword ? 'unchanged' : '', oninput: (event: Event) => { entry.password = (event.target as HTMLInputElement).value; changed(); } })),
      h('span', { class: 'note' }, hasPassword ? '🔐 stored in Windows Credential Manager (not in the JSON file)' : 'The password will be stored in Windows Credential Manager'),
      ...field('Database', text('database')),
      ...field('Read-only', h('label', {}, h('input', { type: 'checkbox', checked: draft.readOnly, onchange: (event: Event) => { draft.readOnly = (event.target as HTMLInputElement).checked; mcpNote.textContent = mcpHint(); changed(); } }), ' enforce (READ ONLY + only SELECT/SHOW/DESCRIBE/EXPLAIN)')),
      ...field('Query time limit', h('span', {}, h('input', { type: 'number', value: draft.timeoutSeconds, style: 'width:90px', oninput: (event: Event) => { draft.timeoutSeconds = Number((event.target as HTMLInputElement).value); changed(); } }), ' s')),
      ...field('MCP access (AI agents)', h('label', {}, h('input', { type: 'checkbox', checked: draft.mcpEnabled, onchange: (event: Event) => { draft.mcpEnabled = (event.target as HTMLInputElement).checked; changed(); } }), mcpNote)),
      ...field('Color', h('span', {}, ...COLORS.map((color) => h('span', { class: color === draft.color ? 'swatch sel' : 'swatch', style: `background:${color}`, onclick: () => { draft.color = color; render(); } })))),
      h('span', {}),
      h('div', { class: 'row test-row' }, h('button', { class: 'btn', onclick: () => void runTest() }, 'Test connection'), testResult),
    );
  };

  const render = (): void => {
    renderSidebar();
    renderForm();
  };

  async function importFile(): Promise<void> {
    const path = await askText('Import connections', 'Full path to a mysql option file (e.g. my.cnf with [client…] groups). The program reads the file - its contents are never displayed.');
    if (!path) {
      return;
    }
    try {
      const names = await api.importOptionFile(path);
      syncSaved(await api.listConnections());
      render();
      onChanged();
      setMessage(`Imported: ${names.join(', ')}`, true);
    } catch (error) {
      setMessage(errorText(error));
    }
  }

  const confirmClose = async (): Promise<boolean> => {
    const unsaved = entries.filter(isDirty);
    if (unsaved.length === 0) {
      return true;
    }
    const names = unsaved.map((entry) => `"${entry.draft.name || 'New connection'}"`).join(', ');
    return askConfirm('Unsaved changes', `Unsaved changes in ${names}. Close without saving?`, 'Close without saving');
  };

  /** Zapisuje wszystkie zmienione połączenia po kolei; przy błędzie wybiera to połączenie i zostawia okno. */
  const saveAll = async (): Promise<void> => {
    let savedAny = false;
    for (const entry of entries.filter(isDirty)) {
      try {
        const id = await api.saveConnection(plainConnection(entry.draft), entry.password || null);
        if (selectedKey === entry.key) {
          selectedKey = id;
        }
        // Nowe połączenie dostaje id z backendu - klucz jak zapisanych, żeby syncSaved go dopasował.
        entry.key = id;
        entry.draft.id = id;
        entry.password = '';
        savedAny = true;
      } catch (error) {
        if (savedAny) {
          onChanged();
        }
        syncSaved(await api.listConnections());
        selectedKey = entry.key;
        render();
        setMessage(`${entry.draft.name || 'New connection'}: ${errorText(error)}`);
        return;
      }
    }
    if (savedAny) {
      onChanged();
    }
    close();
  };

  const footer = h('div', { class: 'foot' },
    message,
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn icon-btn', onclick: () => void requestClose() }, icons.close(), 'Close'),
    h('button', { class: 'btn primary', onclick: () => void saveAll() }, 'Save'),
  );
  const requestClose = async (): Promise<void> => {
    if (await confirmClose()) {
      close();
    }
  };

  syncSaved(await api.listConnections());
  render();
  const close = openDialog('Connections', h('div', { class: 'body' }, h('div', { class: 'split' }, sidebar, form)), footer, { wide: true, onClose, confirmClose });
  return {
    refresh: async () => {
      syncSaved(await api.listConnections());
      renderSidebar();
      renderForm();
    },
    requestClose,
  };
}

/**
 * Lista kolumn wyniku z checkboxem maskowania (zaznaczony - maskowana) i opisem, skąd stan: reguła, kandydat wykryty po
 * wartościach albo brak reguły. Zmiana checkboxa zapisuje bezwarunkową regułę tej tabeli i kolumny.
 */
async function renderColumnMaskList(container: HTMLElement, tab: ResultTab, toggleColumnRule: (index: number) => Promise<void>, onChanged: () => Promise<void>): Promise<void> {
  const outcome = tab.status?.outcome;
  await tab.refreshColumnStates();
  clear(container);
  outcome?.columns.forEach((column, index) => {
    const state = tab.columnStates[index];
    const reason = state?.reason ?? '';
    const description = state?.state === 'masked' ? `masked: ${reason}`
      : state?.state === 'conditional' ? `depends on the row: ${reason}`
        : state?.state === 'candidate' ? `⚠ not masked - ${reason}`
          : reason === 'no rule' ? 'not masked (no rule)' : `shown: ${reason}`;
    // Cały wiersz to <label> - klik w dowolne miejsce przełącza checkbox.
    container.append(h('label', { class: state?.state === 'candidate' ? 'candidate' : '' },
      h('input', { type: 'checkbox', checked: state?.state === 'masked' || state?.state === 'conditional', onchange: async () => { await toggleColumnRule(index); await onChanged(); } }),
      h('span', { class: 'mono' }, column.table ? h('span', { class: 'muted' }, `${column.table}.`) : null, column.name, column.table ? null : h('span', { class: 'muted' }, ' (expression)')),
      h('span', { class: 'kbd' }, description)));
  });
}

/**
 * Maskowanie kolumn wyniku (Configure przy pasku o możliwych danych wrażliwych). Checkboxy zmieniają tylko wybór;
 * zapis dopiero przyciskiem: „Apply to this tab” - reguły tylko tej zakładki wyników (`maskOverrides`, bez MCP),
 * „Save as rules” - bezwarunkowe reguły użytkownika dla zmienionych kolumn (wtedy reguły zakładki dla nich znikają).
 */
export async function openColumnMaskingDialog(tab: ResultTab, onRulesSaved: () => Promise<void>): Promise<void> {
  const outcome = tab.status?.outcome;
  if (!outcome) {
    return;
  }
  await tab.refreshColumnStates();
  const isMasked = (index: number): boolean => tab.columnStates[index]?.state === 'masked' || tab.columnStates[index]?.state === 'conditional';
  const sameColumn = (rule: MaskRule, table: string, column: string): boolean =>
    rule.whenColumn === '' && rule.table.toLowerCase() === table.toLowerCase() && rule.column.toLowerCase() === column.toLowerCase();
  const wanted = outcome.columns.map((_, index) => isMasked(index));
  const changed = (): number[] => wanted.flatMap((masked, index) => masked !== isMasked(index) ? [index] : []);
  const message = h('div', { class: 'message' });

  const list = h('div', { class: 'cols' });
  const render = (): void => {
    clear(list);
    outcome.columns.forEach((column, index) => {
      const state = tab.columnStates[index];
      const reason = state?.reason ?? '';
      const onTab = tab.maskOverrides.some((rule) => sameColumn(rule, column.table, column.name));
      const description = wanted[index] !== isMasked(index) ? (wanted[index] ? 'will be masked' : 'will not be masked')
        : onTab ? `this tab only: ${isMasked(index) ? 'masked' : 'not masked'}`
          : state?.state === 'masked' ? `masked: ${reason}`
            : state?.state === 'conditional' ? `depends on the row: ${reason}`
              : state?.state === 'candidate' ? `⚠ not masked - ${reason}`
                : reason === 'no rule' ? 'not masked (no rule)' : `shown: ${reason}`;
      list.append(h('label', { class: state?.state === 'candidate' && wanted[index] === isMasked(index) ? 'candidate' : wanted[index] !== isMasked(index) ? 'changed' : '' },
        h('input', { type: 'checkbox', checked: wanted[index], onchange: (event: Event) => { wanted[index] = (event.target as HTMLInputElement).checked; render(); } }),
        h('span', { class: 'mono' }, column.table ? h('span', { class: 'muted' }, `${column.table}.`) : null, column.name, column.table ? null : h('span', { class: 'muted' }, ' (expression)')),
        h('span', { class: 'kbd' }, description)));
    });
  };
  render();

  const ruleFor = (index: number): MaskRule => {
    const column = outcome.columns[index];
    return { table: column.table, column: column.name, whenColumn: '', whenValue: '', action: wanted[index] ? 'mask' : 'show', skipNumbersAndDates: false };
  };
  let close = (): void => {};
  const applyToTab = async (): Promise<void> => {
    for (const index of changed()) {
      const rule = ruleFor(index);
      tab.maskOverrides = [...tab.maskOverrides.filter((other) => !sameColumn(other, rule.table, rule.column)), rule];
    }
    await tab.refreshColumnStates();
    close();
  };
  const saveAsRules = async (): Promise<void> => {
    try {
      const settings = await api.getSettings();
      let rules = settings.maskRules;
      for (const index of changed()) {
        const rule = ruleFor(index);
        rules = [...rules.filter((other) => !sameColumn(other, rule.table, rule.column)), rule];
        tab.maskOverrides = tab.maskOverrides.filter((other) => !sameColumn(other, rule.table, rule.column));
      }
      await api.saveSettings({ ...settings, maskRules: rules });
      await onRulesSaved();
      close();
    } catch (error) {
      message.textContent = errorText(error);
    }
  };
  const body = h('div', { class: 'body' },
    h('div', { class: 'kbd' }, 'A checked column is masked when copying. "Apply to this tab" changes only this result tab (not saved, not used by MCP); "Save as rules" saves masking rules for these tables and columns, used everywhere including MCP. ⚠ means the values look like sensitive data (e-mail, IP, PESEL/NIP), but no rule masks the column.'),
    list);
  const footer = h('div', { class: 'foot' },
    message,
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn icon-btn', onclick: () => close() }, icons.close(), 'Cancel'),
    h('button', { class: 'btn', onclick: () => void applyToTab() }, 'Apply to this tab'),
    h('button', { class: 'btn primary', onclick: () => void saveAsRules() }, 'Save as rules'));
  close = openDialog('Masking of result columns', body, footer);
}

/** Wybór reguł domyślnych do dodania (domyślnie wszystkie); reguły już obecne są pominięte. Reguł się tu nie edytuje. */
export async function openDefaultRulesDialog(existing: MaskRule[], onAdd: (rules: MaskRule[]) => void): Promise<void> {
  const same = (left: MaskRule, right: MaskRule): boolean =>
    left.table.toLowerCase() === right.table.toLowerCase() && left.column.toLowerCase() === right.column.toLowerCase()
    && left.whenColumn.toLowerCase() === right.whenColumn.toLowerCase() && left.whenValue.toLowerCase() === right.whenValue.toLowerCase() && left.action === right.action;
  const defaults = (await api.defaultMaskRules()).filter((rule) => !existing.some((other) => same(rule, other)));
  const picked = new Set(defaults.map((_, index) => index));
  const list = h('div', { class: 'cols' },
    ...defaults.map((rule, index) => h('label', {},
      h('input', { type: 'checkbox', checked: true, onchange: (event: Event) => { if ((event.target as HTMLInputElement).checked) picked.add(index); else picked.delete(index); } }),
      h('span', { class: 'mono' }, rule.column),
      h('span', { class: 'kbd' }, `${rule.action} in ${rule.table === '*' || rule.table === '' ? 'any table' : rule.table}${rule.skipNumbersAndDates ? ', skips numbers and dates' : ''}`))));
  const body = h('div', { class: 'body' },
    h('div', { class: 'kbd' }, defaults.length > 0 ? 'Default rules mask columns with typical names of personal data and secrets (* means any text). Checked rules are added to the list; you can change or remove them there.' : 'All default rules are already in the list.'),
    defaults.length > 0 ? list : null);
  let close = (): void => {};
  const footer = h('div', { class: 'foot' },
    h('button', { class: 'btn icon-btn', onclick: () => close() }, icons.close(), 'Cancel'),
    h('button', { class: 'btn primary', disabled: defaults.length === 0, onclick: () => { onAdd(defaults.filter((_, index) => picked.has(index))); close(); } }, 'Add'));
  close = openDialog('Add default rules', body, footer);
}

/** SQL tylko do odczytu (z kolorowaniem) w okienku z przyciskiem kopiowania; błąd wczytania - toast. */
async function openSqlTextDialog(title: string, load: () => Promise<string>): Promise<void> {
  let text: string;
  try {
    text = await load();
  } catch (error) {
    toast(errorText(error));
    return;
  }
  let close = (): void => {};
  const footer = h('div', { class: 'foot' },
    h('button', { class: 'btn icon-btn', style: 'margin-right:auto', onclick: () => void writeClipboard(text).then(() => toast('Copied')) }, icons.copy(), 'Copy'),
    h('button', { class: 'btn icon-btn', onclick: () => close() }, icons.close(), 'Close'));
  const host = h('div', { class: 'sql-text' });
  const viewer = createSqlViewer(host, text);
  close = openDialog(title, h('div', { class: 'body' }, host), footer, { wide: true, onClose: () => viewer.destroy() });
}

/** SHOW CREATE TABLE tabeli w okienku z przyciskiem kopiowania. */
export function openCreateTableDialog(connectionId: string, table: string): Promise<void> {
  return openSqlTextDialog(`CREATE TABLE ${table}`, () => api.showCreateTable(connectionId, table));
}

/** Wyrażenie kolumny generowanej w okienku z przyciskiem kopiowania. */
export function openGenerationExpressionDialog(connectionId: string, table: string, column: string): Promise<void> {
  return openSqlTextDialog(`Generated column ${table}.${column}`, () => api.generationExpression(connectionId, table, column));
}

/**
 * Potwierdzenie TRUNCATE: połączenie (nazwa i kolor), szacowana liczba wierszy; przycisk odblokowuje dopiero wpisanie
 * nazwy tabeli - jedno przypadkowe kliknięcie nie wystarczy.
 */
export function confirmTruncate(connection: ConnectionView, table: string, estimatedRows: number | null): Promise<boolean> {
  return new Promise((resolve) => {
    let confirmed = false;
    let close = (): void => {};
    const button: HTMLButtonElement = h('button', { class: 'btn danger', disabled: true, onclick: () => { confirmed = true; close(); } }, 'Truncate');
    const input: HTMLInputElement = h('input', {
      type: 'text',
      spellcheck: 'false',
      placeholder: table,
      style: 'width:100%',
      oninput: () => { button.disabled = input.value !== table; },
      onkeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' && !button.disabled) button.click(); },
    });
    const body = h('div', { class: 'body' },
      h('div', {}, 'Deletes ', h('b', {}, 'all rows'), ' of ', h('b', {}, table),
        estimatedRows !== null ? ` (~${estimatedRows.toLocaleString('en-US')} rows)` : '',
        ' on ', h('span', { class: 'chip', style: `background:${connection.color}` }, connection.name), '. This cannot be undone.'),
      h('div', { class: 'kbd' }, 'Type the table name to confirm:'),
      input);
    const footer = h('div', { class: 'foot' }, h('button', { class: 'btn icon-btn', onclick: () => close() }, icons.close(), 'Cancel'), button);
    close = openDialog('Truncate table', body, footer, { onClose: () => resolve(confirmed) });
    input.focus();
  });
}

/** Podgląd i kopiowanie wyniku zamaskowanego; zmiany kolumn zapisują reguły maskowania. */
export async function openMaskedCopyDialog(tab: ResultTab, toggleColumnRule: (index: number) => Promise<void>): Promise<void> {
  const outcome = tab.status?.outcome;
  if (!tab.resultId || !outcome) {
    return;
  }
  let settings = await api.getSettings();
  let format: CopyFormat = 'markdown';
  let scope: 'selected' | 'page' | 'all' = tab.selected.size > 0 ? 'selected' : 'page';
  const columns = h('div', { class: 'cols' });
  const preview = h('pre', { class: 'preview' });

  const refresh = async (): Promise<void> => {
    await renderColumnMaskList(columns, tab, toggleColumnRule, refresh);
    const rows = tab.rowsForCopy(scope);
    const text = await api.copyText(tab.resultId!, format, rows ? rows.slice(0, 8) : (tab.page?.rowIndexes ?? []).slice(0, 8), true, tab.maskOverrides);
    preview.textContent = text;
  };

  const radio = (value: CopyFormat, label: string) =>
    h('label', {}, h('input', { type: 'radio', name: 'copy-format', checked: format === value, onchange: () => { format = value; void refresh(); } }), ` ${label}`);
  const scopeSelect = h('select', { onchange: (event: Event) => { scope = (event.target as HTMLSelectElement).value as typeof scope; void refresh(); } },
    h('option', { value: 'page', selected: scope === 'page' }, 'current page'),
    h('option', { value: 'selected', selected: scope === 'selected', disabled: tab.selected.size === 0 }, `selected rows (${tab.selected.size})`),
    // Tabela z panelu ma w pamięci tylko bieżącą stronę - „whole result” skopiowałby to samo co „current page”.
    tab.table === null ? h('option', { value: 'all' }, `whole result (${outcome.storedRows})`) : null);
  const modeSelect = h('select', { onchange: async (event: Event) => {
    settings = { ...settings, maskMode: (event.target as HTMLSelectElement).value as MaskMode };
    await api.saveSettings(settings);
    await refresh();
  } }, ...Object.entries(MASK_MODES).map(([value, label]) => h('option', { value, selected: settings.maskMode === value }, label)));

  const body = h('div', { class: 'body' },
    h('div', { class: 'row' }, h('span', {}, 'Format:'), radio('markdown', 'Markdown'), radio('tsv', 'TSV'), radio('csv', 'CSV'), h('span', { class: 'spacer' }), h('span', {}, 'Scope:'), scopeSelect),
    h('div', { class: 'row' }, h('span', {}, 'Masking style:'), modeSelect),
    h('div', { class: 'kbd' }, 'A checked column is masked. A change creates a masking rule for this table and column (saved; rules with conditions are edited in "Masking rules").'),
    columns,
    h('div', { class: 'kbd' }, 'Preview (first rows):'),
    preview);
  let close = (): void => {};
  const footer = h('div', { class: 'foot' },
    h('span', { class: 'kbd', style: 'margin-right:auto' }, 'Only columns covered by masking rules are masked. ⚠ marks columns whose values look like e-mail, IP, PESEL or NIP but have no rule.'),
    h('button', { class: 'btn icon-btn', onclick: () => close() }, icons.close(), 'Cancel'),
    h('button', { class: 'btn primary', onclick: async () => {
      await writeClipboard(await api.copyText(tab.resultId!, format, tab.rowsForCopy(scope), true, tab.maskOverrides));
      toast('Copied with masking');
      close();
    } }, 'Copy'));
  close = openDialog('🔒 Copy masked', body, footer);
  await refresh();
}

/** Edycja reguł maskowania: tabela, kolumna, opcjonalny warunek i działanie. */
export async function openRulesDialog(onSaved: () => void): Promise<void> {
  let settings: Settings = await api.getSettings();
  const rules: MaskRule[] = settings.maskRules.map((rule) => ({ ...rule }));
  const table = h('tbody');
  const input = (rule: MaskRule, key: 'table' | 'column' | 'whenColumn' | 'whenValue', placeholder: string) =>
    h('input', { type: 'text', value: rule[key], placeholder, oninput: (event: Event) => { rule[key] = (event.target as HTMLInputElement).value; } });

  const render = (): void => {
    clear(table);
    rules.forEach((rule, index) => {
      table.append(h('tr', {},
        h('td', {}, input(rule, 'table', '* (any)')),
        h('td', {}, input(rule, 'column', '* (all), e.g. *mail*')),
        h('td', {}, input(rule, 'whenColumn', 'e.g. setting_key')),
        h('td', {}, input(rule, 'whenValue', 'value')),
        h('td', {}, h('select', { onchange: (event: Event) => { rule.action = (event.target as HTMLSelectElement).value as MaskRule['action']; } },
          h('option', { value: 'mask', selected: rule.action === 'mask' }, 'mask'),
          h('option', { value: 'show', selected: rule.action === 'show' }, 'show'))),
        h('td', {}, h('input', {
          type: 'checkbox',
          checked: rule.skipNumbersAndDates,
          title: 'The rule does not apply to number and date columns (e.g. *mail* skips mail_count and mail_sent_on)',
          onchange: (event: Event) => { rule.skipNumbersAndDates = (event.target as HTMLInputElement).checked; },
        })),
        h('td', {}, h('button', { class: 'btn link', onclick: () => { rules.splice(index, 1); render(); } }, 'remove'))));
    });
  };
  render();
  const body = h('div', { class: 'body' },
    h('div', { class: 'kbd' }, 'Only these rules mask data - nothing is masked without a rule. The first matching rule wins; rules with a condition are checked before rules without one. Table is the original table name (also when the query uses aliases); in table and column * means any text (e.g. *mail*). "Skip numbers / dates" - the rule does not apply to number and date columns (text, JSON and binary columns are still covered). Rules can only be changed here - MCP has no access to them.'),
    h('table', { class: 'simple' }, h('thead', {}, h('tr', {}, h('th', {}, 'Table'), h('th', {}, 'Column'), h('th', {}, 'When column'), h('th', {}, '= value'), h('th', {}, 'Action'), h('th', { title: 'The rule does not apply to number and date columns' }, 'Skip numbers / dates'), h('th', {}, ''))), table),
    h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => { rules.push({ table: '', column: '', whenColumn: '', whenValue: '', action: 'mask', skipNumbersAndDates: true }); render(); } }, '+ Add rule'),
      h('button', { class: 'btn', onclick: () => void openDefaultRulesDialog(rules, (added) => { rules.push(...added.map((rule) => ({ ...rule }))); render(); }) }, 'Add default rules…')));
  let close = (): void => {};
  const footer = h('div', { class: 'foot' },
    h('button', { class: 'btn icon-btn', onclick: () => close() }, icons.close(), 'Cancel'),
    h('button', { class: 'btn primary', onclick: async () => {
      settings = { ...settings, maskRules: rules.filter((rule) => rule.column.trim() !== '').map((rule) => ({ ...rule, table: rule.table.trim(), column: rule.column.trim(), whenColumn: rule.whenColumn.trim(), whenValue: rule.whenValue.trim() })) };
      await api.saveSettings(settings);
      onSaved();
      close();
    } }, 'Save'));
  close = openDialog('Masking rules', body, footer, { wide: true });
}

/** Historia zapytań użytkownika i klientów MCP. */
export async function openHistoryDialog(onOpen: (sql: string) => void): Promise<() => Promise<void>> {
  let filter: 'all' | 'claude' | 'errors' = 'all';
  const tbody = h('tbody');
  const refresh = async (): Promise<void> => {
    const entries: HistoryEntry[] = await api.history();
    clear(tbody);
    entries
      .filter((entry) => filter === 'all' || (filter === 'claude' ? entry.source === 'claude' : entry.status !== 'ok'))
      .forEach((entry) => {
        const statusClass = entry.status === 'ok' ? 'tag ok' : 'tag err';
        const statusText = { ok: 'OK', error: 'error', rejected: 'rejected', cancelled: 'cancelled' }[entry.status];
        tbody.append(h('tr', {},
          h('td', {}, new Date(entry.timeMs).toLocaleString('en-GB')),
          h('td', {}, h('span', { class: entry.source === 'claude' ? 'tag claude' : 'tag' }, entry.source === 'claude' ? 'MCP' : 'You')),
          h('td', {}, entry.connectionName),
          h('td', { class: 'sql' }, entry.sql.length > 400 ? `${entry.sql.slice(0, 400)}…` : entry.sql),
          h('td', {}, entry.durationMs === null ? '-' : formatDuration(entry.durationMs)),
          h('td', {}, entry.rows === null ? '-' : String(entry.rows)),
          h('td', { title: entry.message ?? '' }, h('span', { class: statusClass }, statusText), entry.message ? h('div', { class: 'kbd' }, entry.message.slice(0, 200)) : null),
          h('td', {}, h('button', { class: 'btn link', onclick: () => onOpen(entry.sql) }, 'to editor'))));
      });
  };
  const filterSelect = h('select', { onchange: (event: Event) => { filter = (event.target as HTMLSelectElement).value as typeof filter; void refresh(); } },
    h('option', { value: 'all' }, 'all'), h('option', { value: 'claude' }, 'MCP only'), h('option', { value: 'errors' }, 'errors and rejected'));
  const body = h('div', { class: 'body' },
    h('div', { class: 'row' }, h('span', {}, 'Filter:'), filterSelect),
    h('table', { class: 'simple' }, h('thead', {}, h('tr', {}, h('th', {}, 'time'), h('th', {}, 'who'), h('th', {}, 'connection'), h('th', {}, 'query'), h('th', {}, 'duration'), h('th', {}, 'rows'), h('th', {}, 'result'), h('th', {}, ''))), tbody));
  await refresh();
  let close = (): void => {};
  // Clear history… na dole po prawej; po wyczyszczeniu okno historii od razu się zamyka.
  const footer = h('div', { class: 'foot' },
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn danger', onclick: () => openClearHistoryDialog(async () => close()) }, 'Clear history…'));
  close = openDialog('History', body, footer, { wide: true });
  return refresh;
}

/** Czyszczenie historii z wyborem źródeł (Twoje zapytania, zapytania MCP); po wyczyszczeniu woła `onCleared`. */
function openClearHistoryDialog(onCleared: () => Promise<void>): void {
  let user = true;
  let claude = false;
  const message = h('div', { class: 'message' });
  const checkbox = (label: string, checked: boolean, change: (value: boolean) => void) =>
    h('label', {}, h('input', { type: 'checkbox', checked, onchange: (event: Event) => change((event.target as HTMLInputElement).checked) }), ` ${label}`);
  const body = h('div', { class: 'body' },
    h('div', {}, 'Remove entries from the history file and the History list:'),
    checkbox('My queries', user, (value) => { user = value; }),
    checkbox('MCP queries (AI agents)', claude, (value) => { claude = value; }));
  let close = (): void => {};
  const footer = h('div', { class: 'foot' },
    message,
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn icon-btn', onclick: () => close() }, icons.close(), 'Cancel'),
    h('button', { class: 'btn danger', onclick: async () => {
      if (!user && !claude) {
        message.textContent = 'Select what to clear.';
        return;
      }
      try {
        await api.clearHistory(user, claude);
        await onCleared();
        toast('History cleared');
        close();
      } catch (error) {
        message.textContent = errorText(error);
      }
    } }, 'Clear'));
  close = openDialog('Clear history', body, footer);
}

/** Informacje o MCP i instalacji. */
export async function openMcpDialog(): Promise<void> {
  const info = await api.mcpInfo();
  const install = await api.installStatus();
  const enabled = await api.getMcpEnabled();
  const message = h('div', { class: 'message ok' });
  const body = h('div', { class: 'body' },
    h('label', {}, h('input', { type: 'checkbox', checked: enabled, onchange: async (event: Event) => {
      const input = event.target as HTMLInputElement;
      try {
        await api.setMcpEnabled(input.checked);
      } catch (error) {
        input.checked = !input.checked;
        toast(errorText(error));
      }
    } }), ' MCP enabled - when off, AI agents cannot use the application (also in the tray menu)'),
    h('div', {}, 'AI agents connect to the application through MCP (any MCP client): the same program started with ', h('code', {}, '--mcp'), '. MCP queries appear in History, results are returned masked (masking rules and free text), and MCP access is switched off per connection in Connections.'),
    h('div', { class: 'kbd' }, 'Example - add to Claude Code (run in a terminal); other MCP clients: the same program path with the --mcp argument:'),
    h('pre', { class: 'preview' }, info.claudeCommand),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: async () => { await writeClipboard(info.claudeCommand); message.textContent = 'Command copied.'; } }, 'Copy command'), message),
    h('div', { class: 'kbd' }, 'Tools: list_connections, run_query, explain, query_status, cancel_query, describe_schema, show_create_table, put_in_editor, open_file. MCP cannot change masking settings.'),
    h('div', { class: 'kbd' }, `Program: ${install.exePath}`),
    install.runningInstalledCopy
      ? h('div', {}, h('button', { class: 'btn danger', onclick: async () => {
        if (await askConfirm('Uninstall', 'Uninstall the program? Connections and passwords are kept.', 'Uninstall')) {
          await api.uninstallApp();
        }
      } }, 'Uninstall'))
      : h('div', {}, h('button', { class: 'btn', onclick: () => void api.installApp() }, `Install to ${install.installDir}`)));
  openDialog('MCP and installation', body, null);
}

/** Pytanie przy uruchomieniu kopii spoza katalogu instalacji: uruchom albo zainstaluj. */
export async function maybeAskInstall(): Promise<void> {
  if (!import.meta.env.PROD || sessionStorage.getItem('sql-client.installAsked') === '1') {
    return;
  }
  sessionStorage.setItem('sql-client.installAsked', '1');
  const [status, settings] = await Promise.all([api.installStatus(), api.getSettings()]);
  if (status.runningInstalledCopy || settings.installPromptDismissed) {
    return;
  }
  let dontAsk = false;
  let close = (): void => {};
  const body = h('div', { class: 'body' },
    h('div', {}, status.installed ? 'The program is already installed. You started another copy - you can update the installed version with this copy.' : 'The program runs without installation. You can install it: the copy goes to your user folder and a shortcut to the Start menu (no administrator rights needed).'),
    h('div', { class: 'kbd' }, status.installDir),
    h('label', {}, h('input', { type: 'checkbox', onchange: (event: Event) => { dontAsk = (event.target as HTMLInputElement).checked; } }), ' don\'t ask again'));
  const remember = async (): Promise<void> => {
    if (dontAsk) {
      await api.saveSettings({ ...settings, installPromptDismissed: true });
    }
  };
  const footer = h('div', { class: 'foot' },
    h('button', { class: 'btn', onclick: async () => { await remember(); close(); } }, 'Run'),
    h('button', { class: 'btn primary', onclick: async () => {
      await remember();
      try {
        await api.installApp();
      } catch (error) {
        toast(errorText(error));
      }
    } }, status.installed ? 'Update installation' : 'Install'));
  close = openDialog('SQL Client', body, footer);
}
