import { emitTo, listen } from '@tauri-apps/api/event';
import { api, CellValue, ColumnInfo, ColumnMaskState, OpenedFile, ConnectionView, CopyFormat, errorText, MaskRule, SchemaColumnMask, Settings, TableDescription } from './api';
import { confirmTruncate, openColumnMaskingDialog, openConnectionsDialog, openCreateTableDialog, openGenerationExpressionDialog, openHistoryDialog, openMaskedCopyDialog, openMcpDialog, openRulesDialog } from './dialogs';
import { append, askConfirm, askText, clear, ContextMenuItem, h, icons, openContextMenu, openMenuBelow, setDialogFocusTarget, toast, writeClipboard } from './dom';
import { createEditor, SqlEditor } from './editor';
import { ResultHost, ResultTab } from './results';
import { createSchemaPanel } from './schemaPanel';
import { checkForUpdates, startUpdates } from './update';
import { showInstaller } from './installer';
import { splitStatements, Statement, statementAt } from './splitter';
import { locateSyntaxError } from './sqlError';

interface EditorTab {
  title: string;
  connectionId: string;
  editor: SqlEditor;
  element: HTMLElement;
  results: ResultTab[];
  activeResult: number;
  running: boolean;
  /** Ścieżka pliku .sql otwartego w tej zakładce (tylko do odczytu - Ctrl+S go nie zapisuje). */
  file?: string;
  /** Treść pliku wczytana z dysku - zmieniona w edytorze daje gwiazdkę w tytule zakładki. */
  fileText?: string;
}

const STORAGE_KEY = 'sql-client.tabs';
const PAGE_SIZE_KEY = 'sql-client.pageSize';
const SCHEMA_PANEL_KEY = 'sql-client.schemaPanel';
/** Folder ostatnio otwartego pliku .sql - folder startowy okna „Otwórz” (Ctrl+O). */
const OPEN_FOLDER_KEY = 'sql-client.openFolder';

let connections: ConnectionView[] = [];
const tabs: EditorTab[] = [];
let activeTab = 0;
let tabCounter = 0;
let pageSize = Number(readStorage(PAGE_SIZE_KEY) ?? 50) || 50;
let refreshHistory: (() => Promise<void>) | null = null;
/** Globalny wyłącznik MCP - przycisk MCP w górnym pasku pokazuje „MCP off”. */
let mcpEnabled = true;
const schemaCache = new Map<string, Record<string, string[]>>();

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Pamięć przeglądarki bywa niedostępna - zakładki po prostu nie zostaną zapamiętane.
  }
}

const topbar = h('div', { class: 'topbar' });
const editorTabsBar = h('div', { class: 'tabs' });
const toolbar = h('div', { class: 'toolbar' });
const editorHost = h('div', { class: 'editor-host' });
const splitter = h('div', { class: 'splitter' });
const resultTabsBar = h('div', { class: 'tabs' });
const resultPanel = h('div', { class: 'results' });

const host: ResultHost = {
  pageSize: () => pageSize,
  toggleColumnRule,
  changed: (tab) => {
    const current = tabs[activeTab];
    if (current && current.results.includes(tab)) {
      renderResultTabs();
      if (current.results[current.activeResult] === tab) {
        tab.render(resultPanel);
      }
    }
  },
  resultActions: (result) => [
    h('button', { class: 'btn icon-btn', title: 'Run the same query again on the same connection, in this tab', onclick: () => void rerunResult(result) }, icons.refresh(), 'Run again'),
    ...(result.resultId ? [updateCopyScope(result)] : []),
  ],
  configureMasking: (result) => void openColumnMaskingDialog(result, refreshAllColumnStates),
  cellMenu: (result, event, position, column) => void openCellMenu(result, event, position, column),
};

/** Wartość jako literał SQL: liczba bez zmian, tekst w apostrofach (apostrof i backslash escapowane). */
function sqlLiteral(value: string | number): string {
  return typeof value === 'number' ? String(value) : `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

function quoteIdentifier(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

/**
 * Menu komórki wyniku: „Copy value” (jawnie, jak „copy” przy wyniku skalarnym) i - gdy kolumna należy do klucza
 * obcego jej oryginalnej tabeli - „Find referenced row”: SELECT * z tabeli wskazanej kluczem, w nowej zakładce
 * wyników. Klucz złożony - warunki dla wszystkich jego kolumn z tego wiersza (gdy któraś jest poza wynikiem, pomijany).
 * Menu otwiera się od razu; opis tabeli (klucze obce) bierze z panelu schematu, a gdy go tam nie ma - wczytuje go
 * (trafia też do panelu), pokazując w tym czasie „Loading references…”.
 */
async function openCellMenu(result: ResultTab, event: MouseEvent, position: number, columnIndex: number): Promise<void> {
  event.preventDefault();
  const outcome = result.status?.outcome;
  const row = result.page?.rows[position];
  if (!outcome || !row) {
    return;
  }
  const value = row[columnIndex];
  const column = outcome.columns[columnIndex];
  const items: (ContextMenuItem | null)[] = [
    { icon: icons.copy(), label: 'Copy value', action: () => void writeClipboard(value === null ? 'NULL' : String(value)).then(() => toast('Copied')) },
  ];
  if (!column.table || !column.originalName) {
    openContextMenu(event, items);
    return;
  }
  const cached = schemaPanel.cachedDescription(result.connectionId, column.table);
  if (cached) {
    openContextMenu(event, [...items, ...referenceItems(cached, outcome.columns, row, column)]);
    return;
  }
  const update = openContextMenu(event, [...items, null, { label: 'Loading references…', disabled: true, action: () => {} }]);
  try {
    const description = await schemaPanel.describe(result.connectionId, column.table);
    update([...items, ...referenceItems(description, outcome.columns, row, column)]);
  } catch {
    // Bez opisu tabeli (np. brak uprawnień do information_schema) menu ma tylko kopiowanie.
    update(items);
  }
}

/** Pozycje „Find referenced row” dla kolumny `column` wiersza `row` (każda poprzedzona separatorem). */
function referenceItems(description: TableDescription, columns: ColumnInfo[], row: CellValue[], column: ColumnInfo): (ContextMenuItem | null)[] {
  const items: (ContextMenuItem | null)[] = [];
  const sameName = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();
  const constraints = [...new Set(description.foreignKeys.filter((key) => sameName(key.column, column.originalName)).map((key) => key.name))];
  for (const constraint of constraints) {
    const parts = description.foreignKeys.filter((key) => key.name === constraint).map((key) => {
      const [referencedTable, referencedColumn] = key.references.split('.');
      const index = columns.findIndex((other) => sameName(other.table, column.table) && sameName(other.originalName, key.column));
      return { referencedTable, referencedColumn, localColumn: index >= 0 ? columns[index].name : key.column, value: index >= 0 ? row[index] : undefined };
    });
    if (parts.length === 0 || parts.some((part) => part.value === undefined)) {
      continue;
    }
    const referencedTable = parts[0].referencedTable;
    const isNull = parts.some((part) => part.value === null);
    const condition = parts.map((part) => `${quoteIdentifier(part.referencedColumn)} = ${part.value === null ? 'NULL' : sqlLiteral(part.value!)}`).join(' AND ');
    const display = (value: string | number | null | undefined): string => value === null ? 'NULL' : String(value);
    // Etykieta - kolumny pokazywanego wyniku; zakładka nowego wyniku - kolumny tabeli docelowej.
    const local = parts.map((part) => `${part.localColumn} = ${display(part.value)}`).join(', ');
    const shown = parts.map((part) => `${part.referencedColumn} = ${display(part.value)}`).join(', ');
    const sql = `SELECT * FROM ${quoteIdentifier(referencedTable)} WHERE ${condition}`;
    items.push(null, {
      icon: icons.table(),
      label: `Find referenced row (${local})`,
      detail: `SELECT * FROM ${quoteIdentifier(referencedTable)}\nWHERE ${condition}`,
      disabled: isNull,
      action: () => void runInNewResultTab(sql, `${referencedTable} (${shown})`),
    });
  }
  return items;
}

/** Przełącza regułę kolumny wyniku o danym indeksie (okna maskowania i kopiowania zamaskowanego). */
function toggleResultColumnRule(result: ResultTab, index: number): Promise<void> {
  const column = result.status!.outcome!.columns[index];
  return toggleColumnRule(column.table, column.name, result.columnStates[index]);
}

function connectionById(id: string): ConnectionView | undefined {
  return connections.find((connection) => connection.id === id);
}

function currentTab(): EditorTab {
  return tabs[activeTab];
}

function currentResult(): ResultTab | null {
  const tab = currentTab();
  return tab?.results[tab.activeResult] ?? null;
}

function saveTabs(): void {
  writeStorage(STORAGE_KEY, JSON.stringify(tabs.map((tab) => ({ title: tab.title, connectionId: tab.connectionId, text: tab.editor.text(), file: tab.file, fileText: tab.fileText }))));
}

/** Zakładka z plikiem, którego treść w edytorze różni się od wczytanej (gwiazdka w tytule zakładki). */
function isModified(tab: EditorTab): boolean {
  return tab.file !== undefined && tab.fileText !== undefined && tab.editor.text() !== tab.fileText;
}

/** `file` - plik .sql otwarty w zakładce: ścieżka i treść wczytana z dysku (do porównania przy gwiazdce). */
function addEditorTab(text = '', connectionId?: string, title?: string, file?: { path: string; text: string }): void {
  tabCounter++;
  const element = h('div', { style: 'height:100%' });
  const editor = createEditor(element, text, () => void runStatements(null), () => void runStatements('explain'), () => formatCurrent(), () => void runStatements(null, true));
  let modified = false;
  const changed = (): void => {
    saveTabs();
    // Gwiazdka przy pliku pojawia się albo znika tylko przy zmianie stanu - pasek zakładek bez ciągłego przerysowania.
    if (isModified(tab) !== modified) {
      modified = !modified;
      renderEditorTabs();
    }
  };
  editor.view.dom.addEventListener('keyup', changed);
  editor.view.dom.addEventListener('input', changed);
  const tab: EditorTab = {
    title: title ?? `query ${tabCounter}`,
    connectionId: connectionId ?? currentTab()?.connectionId ?? connections[0]?.id ?? '',
    editor,
    element,
    results: [],
    activeResult: 0,
    running: false,
    file: file?.path,
    fileText: file?.text,
  };
  modified = isModified(tab);
  tabs.push(tab);
  activateTab(tabs.length - 1);
  saveTabs();
}

/** Zamyka zakładki o podanych indeksach; po zamknięciu wszystkich zostaje nowa, pusta zakładka (program działa dalej). */
function closeEditorTabs(indexes: number[]): void {
  const closing = new Set(indexes);
  const active = tabs[activeTab];
  const remaining = tabs.filter((tab, index) => {
    if (!closing.has(index)) {
      return true;
    }
    tab.results.forEach((result) => result.release());
    tab.editor.view.destroy();
    return false;
  });
  tabs.splice(0, tabs.length, ...remaining);
  if (tabs.length === 0) {
    addEditorTab();
    return;
  }
  const activeIndex = tabs.indexOf(active);
  activateTab(activeIndex >= 0 ? activeIndex : Math.min(Math.min(...indexes), tabs.length - 1));
  saveTabs();
}

function closeEditorTab(index: number): void {
  closeEditorTabs([index]);
}

async function renameEditorTab(index: number): Promise<void> {
  const title = await askText('Rename tab', 'Tab name:', tabs[index].title);
  if (title) {
    tabs[index].title = title.slice(0, 60);
    saveTabs();
    renderEditorTabs();
  }
}

/**
 * Menu zakładki (edytora albo wyniku): zmiana nazwy i zamykanie; `canClose` mówi, które zakładki wolno zamknąć
 * (pozycja Close bez żadnej takiej zakładki jest wyszarzona), `closeShortcut` - skrót pokazany przy Close.
 */
function openTabsMenu(event: MouseEvent, index: number, count: number, rename: () => void, close: (indexes: number[]) => void, canClose: (position: number) => boolean = () => true, closeShortcut?: string): void {
  const all = Array.from({ length: count }, (_, position) => position);
  const closeItem = (label: string, positions: number[], shortcut?: string): ContextMenuItem => {
    const closable = positions.filter(canClose);
    return { label, action: () => close(closable), disabled: closable.length === 0, shortcut };
  };
  openContextMenu(event, [
    { label: 'Rename…', action: rename },
    null,
    closeItem('Close', [index], closeShortcut),
    closeItem('Close Others', all.filter((position) => position !== index)),
    closeItem('Close Tabs to the Left', all.filter((position) => position < index)),
    closeItem('Close Tabs to the Right', all.filter((position) => position > index)),
    null,
    closeItem('Close All', all),
  ]);
}

function openTabMenu(event: MouseEvent, index: number): void {
  openTabsMenu(event, index, tabs.length, () => void renameEditorTab(index), closeEditorTabs, undefined, index === activeTab ? 'Ctrl+W' : undefined);
}

/** Wynik z wykonywanej serii zapytań (czeka albo trwa) - jego zakładki nie można zamknąć. */
function isBusy(result: ResultTab): boolean {
  return result.state === 'waiting' || result.state === 'running';
}

/** Środkowy klik: `mousedown` bez domyślnego przewijania, zamknięcie na `auxclick`. */
function middleClickClose(close: () => void): Record<string, (event: MouseEvent) => void> {
  return {
    onmousedown: (event: MouseEvent) => { if (event.button === 1) event.preventDefault(); },
    onauxclick: (event: MouseEvent) => { if (event.button === 1) { event.preventDefault(); close(); } },
  };
}

/**
 * Zamyka zakładki wyników bieżącej zakładki edytora i zwalnia ich wyniki; aktywna zostaje, jeśli nie jest zamykana.
 * Wyniki z wykonywanej serii są pomijane.
 */
function closeResultTabs(indexes: number[], tab: EditorTab = currentTab()): void {
  indexes = indexes.filter((index) => tab.results[index] && !isBusy(tab.results[index]));
  if (indexes.length === 0) {
    return;
  }
  const closing = new Set(indexes);
  const active = tab.results[tab.activeResult];
  tab.results = tab.results.filter((result, index) => {
    if (closing.has(index)) {
      result.release();
      return false;
    }
    return true;
  });
  const activeIndex = tab.results.indexOf(active);
  tab.activeResult = activeIndex >= 0 ? activeIndex : Math.max(0, Math.min(Math.min(...indexes), tab.results.length - 1));
  if (tab === currentTab()) {
    renderResults();
  }
}

/**
 * ✕ na zakładce wyniku: zamyka ją, także gdy w tej zakładce edytora wykonują się inne zapytania; na wykonywanym
 * wyniku anuluje zapytanie (KILL QUERY), a zakładka zostaje z informacją o przerwaniu; czekający w serii nie mają ✕.
 */
function resultCloseButton(tab: EditorTab, result: ResultTab, index: number): HTMLElement | null {
  if (result.state === 'waiting') {
    return null;
  }
  const running = result.state === 'running';
  return h('span', {
    class: 'close',
    title: running ? 'Cancel the query (KILL QUERY)' : 'Close',
    onclick: (event: Event) => {
      event.stopPropagation();
      if (running) {
        void result.cancel();
      } else {
        closeResultTabs([index], tab);
      }
      tab.editor.view.focus();
    },
  }, '✕');
}

async function renameResultTab(index: number): Promise<void> {
  const result = currentTab().results[index];
  const label = await askText('Rename result tab', 'Tab name:', result.label);
  if (label) {
    result.label = label.slice(0, 60);
    renderResultTabs();
  }
}

function formatCurrent(): void {
  try {
    currentTab().editor.format();
    saveTabs();
  } catch (error) {
    toast(`Cannot format: ${errorText(error)}`);
  }
}

function activateTab(index: number): void {
  activeTab = index;
  clear(editorHost);
  editorHost.append(currentTab().element);
  currentTab().editor.view.focus();
  void loadSchema(currentTab().connectionId);
  renderAll();
}

async function loadSchema(connectionId: string): Promise<void> {
  if (!connectionId) {
    return;
  }
  let schema = schemaCache.get(connectionId);
  if (!schema) {
    try {
      schema = await api.schemaCompletion(connectionId);
      schemaCache.set(connectionId, schema);
    } catch {
      return;
    }
  }
  if (currentTab()?.connectionId === connectionId) {
    currentTab().editor.setSchema(schema);
  }
}

/** Menu strzałki przy History: zapisywanie Twoich zapytań (zapytania MCP są zapisywane zawsze) i czyszczenie. */
/** Menu „Configuration” w górnym pasku: połączenia, reguły maskowania, historia, MCP i aktualizacje. */
async function openConfigurationMenu(anchor: HTMLElement): Promise<void> {
  let settings: Settings;
  let autoCheck: boolean;
  let version: string;
  try {
    [settings, autoCheck, version] = await Promise.all([api.getSettings(), api.getUpdateAutoCheck(), api.appVersion()]);
  } catch (error) {
    toast(errorText(error));
    return;
  }
  openMenuBelow(anchor, [
    { icon: icons.database(), label: 'Connections…', action: () => void openConnectionsDialog(reloadConnections) },
    { icon: icons.lock(), label: 'Masking rules…', action: () => void openRulesDialog(refreshAllColumnStates) },
    null,
    { icon: icons.history(), label: 'History…', action: () => void openHistoryDialog((sql) => addEditorTab(sql)).then((refresh) => { refreshHistory = refresh; }) },
    {
      icon: icons.checkbox(settings.saveUserHistory),
      label: 'Save my queries in history',
      action: () => void api.saveSettings({ ...settings, saveUserHistory: !settings.saveUserHistory })
        .then(() => toast(settings.saveUserHistory ? 'Your queries are no longer saved in history' : 'Your queries are saved in history'))
        .catch((error: unknown) => toast(errorText(error))),
    },
    null,
    // Stan globalnego wyłącznika widać w pasku („MCP off”); przełącza się w oknie MCP albo w trayu.
    { icon: icons.agent(), label: 'MCP…', action: () => void openMcpDialog() },
    null,
    { label: `Updates · version ${version}`, disabled: true, action: () => {} },
    {
      icon: icons.checkbox(autoCheck),
      label: 'Check automatically',
      action: () => void api.setUpdateAutoCheck(!autoCheck).catch((error: unknown) => toast(errorText(error))),
    },
    { label: 'Check now', action: () => void checkForUpdates(true) },
  ]);
}

const schemaPanel = createSchemaPanel((table) => void runInNewResultTab(`SELECT * FROM \`${table.replace(/`/g, '``')}\``, table, table), openSchemaTableMenu, (event, table, column, maskState, generated) => void openSchemaColumnMenu(event, table, column, maskState, generated));

/**
 * Menu kolumny w panelu schematu: na górze stan maskowania i decydująca reguła (informacja), pod nią reguła bez
 * warunku `tabela.kolumna` i `*.kolumna` - dodanie (maskuj) albo usunięcie istniejącej. Nowa reguła trafia na początek
 * listy, bo decyduje pierwsza pasująca (inaczej wzorzec wyżej by wygrał).
 */
async function openSchemaColumnMenu(event: MouseEvent, table: string, column: string, maskState: SchemaColumnMask | null, generated: boolean): Promise<void> {
  event.preventDefault();
  let settings: Settings;
  try {
    settings = await api.getSettings();
  } catch (error) {
    toast(errorText(error));
    return;
  }
  const same = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();
  const anyTable = (name: string): boolean => name === '' || name === '*';
  const item = (ruleTable: string): ContextMenuItem => {
    const label = `${ruleTable}.${column}`;
    const name = (): HTMLElement => h('span', { class: 'mono' }, label);
    const matches = (rule: MaskRule): boolean =>
      rule.whenColumn === '' && same(rule.column, column) && (ruleTable === '*' ? anyTable(rule.table) : same(rule.table, ruleTable));
    const existing = settings.maskRules.find(matches);
    const save = (rules: MaskRule[], message: string): Promise<void> => api.saveSettings({ ...settings, maskRules: rules })
      .then(() => refreshAllColumnStates())
      .then(() => toast(message))
      .catch((error: unknown) => toast(errorText(error)));
    return existing
      ? { icon: icons.unlock(), label: h('span', {}, 'Remove rule ', name(), ` (${existing.action})`), action: () => void save(settings.maskRules.filter((rule) => !matches(rule)), `Rule ${label} removed`) }
      : { icon: icons.lock(), label: h('span', {}, 'Mask ', name()), action: () => void save([{ table: ruleTable, column, whenColumn: '', whenValue: '', action: 'mask', skipNumbersAndDates: false }, ...settings.maskRules], `Rule ${label} added`) };
  };
  const status: Record<ColumnMaskState['state'], string> = { masked: 'Masked', conditional: 'Masked conditionally', shown: 'Not masked', candidate: 'Not masked' };
  const info: ContextMenuItem | null = maskState
    ? {
      icon: maskState.state === 'masked' || maskState.state === 'conditional' ? icons.lock() : undefined,
      // Wszystkie pasujące reguły w kolejności sprawdzania - decyduje pierwsza, której warunek jest spełniony. W etykiecie,
      // nie w `detail`, żeby nie było podpowiedzi (title) z tym samym tekstem.
      label: h('span', {}, status[maskState.state], h('span', { class: 'detail' }, maskState.rules.length > 0 ? maskState.rules.join('\n') : 'no rule')),
      disabled: true,
      action: () => {},
    }
    : null;
  const connectionId = currentTab()?.connectionId ?? '';
  const generatedItems: (ContextMenuItem | null)[] = generated
    ? [{ label: 'Show generated expression', action: () => void openGenerationExpressionDialog(connectionId, table, column) }, null]
    : [];
  openContextMenu(event, [...(info ? [info, null] : []), ...generatedItems, item(table), item('*')]);
}

/**
 * Menu tabeli w panelu schematu: CREATE TABLE w okienku i polecenia serwisowe (wynik w nowej zakładce wyników, potem
 * odświeżenie panelu). Na połączeniu read-only polecenia serwisowe są wyszarzone; TRUNCATE - po potwierdzeniu nazwą.
 */
function openSchemaTableMenu(event: MouseEvent, table: { name: string; estimatedRows: number | null }): void {
  const tab = currentTab();
  const connection = connectionById(tab?.connectionId ?? '');
  if (!tab || !connection) {
    event.preventDefault();
    return;
  }
  const name = quoteIdentifier(table.name);
  const unavailable = connection.readOnly || tab.running;
  const run = (sql: string, label: string): Promise<void> => runInNewResultTab(sql, label).then(() => schemaPanel.refresh());
  const maintenance = (command: string): ContextMenuItem => ({
    label: `${command} TABLE`,
    shortcut: connection.readOnly ? 'read-only' : undefined,
    disabled: unavailable,
    action: () => void run(`${command} TABLE ${name}`, `${command} ${table.name}`),
  });
  openContextMenu(event, [
    { label: 'Show CREATE TABLE', action: () => void openCreateTableDialog(connection.id, table.name) },
    null,
    maintenance('ANALYZE'),
    maintenance('CHECK'),
    maintenance('OPTIMIZE'),
    null,
    {
      label: 'TRUNCATE TABLE…',
      detail: 'Deletes all rows - cannot be undone',
      shortcut: connection.readOnly ? 'read-only' : undefined,
      disabled: unavailable,
      action: () => void confirmTruncate(connection, table.name, table.estimatedRows).then((confirmed) => confirmed ? run(`TRUNCATE TABLE ${name}`, `TRUNCATE ${table.name}`) : undefined),
    },
  ]);
}
let schemaVisible = readStorage(SCHEMA_PANEL_KEY) !== '0';

function toggleSchemaPanel(): void {
  schemaVisible = !schemaVisible;
  writeStorage(SCHEMA_PANEL_KEY, schemaVisible ? '1' : '0');
  renderAll();
}

/**
 * Przełącznik dostępu MCP połączenia aktywnej zakładki (to samo pole co „MCP access” w Connections): zielony - włączony,
 * szary - wyłączony; przy globalnie wyłączonym MCP (tray, okno MCP) cały chip wyszarzony, nadal klikalny.
 */
function mcpSwitch(connection: ConnectionView): HTMLElement {
  const titleFor = (on: boolean): string =>
    (on ? `AI agents (MCP) can use "${connection.name}" - click to block` : `AI agents (MCP) cannot use "${connection.name}" - click to allow`)
    + (mcpEnabled ? '' : '\nMCP is off for the whole application (tray menu or the MCP window)');
  const chip: HTMLElement = h('label', { class: mcpEnabled ? 'chip switch' : 'chip switch inactive', title: titleFor(connection.mcpEnabled) },
    h('input', { type: 'checkbox', checked: connection.mcpEnabled, onchange: async (event: Event) => {
      const input = event.target as HTMLInputElement;
      const { hasPassword: _hasPassword, ...plain } = connection;
      try {
        await api.saveConnection({ ...plain, mcpEnabled: input.checked }, null);
        // Bez przerysowania paska (animacja kółka) i bez reloadConnections, które czyści pamięć schematu.
        connection.mcpEnabled = input.checked;
        chip.title = titleFor(input.checked);
        // Okno Connections z traya (jeśli otwarte); nie `connections-changed`, które przeładowuje główne okno.
        void emitTo('connections', 'connections-updated');
      } catch (error) {
        input.checked = !input.checked;
        toast(errorText(error));
      }
    } }),
    h('span', { class: 'track' }), 'MCP');
  return chip;
}

function renderTopbar(): void {
  schemaPanel.element.style.display = schemaVisible ? '' : 'none';
  if (schemaVisible) {
    schemaPanel.show(currentTab()?.connectionId ?? '');
  }
  clear(topbar);
  const tab = currentTab();
  const connection = connectionById(tab?.connectionId ?? '');
  const select: HTMLButtonElement = h('button', {
    class: 'btn icon-btn',
    title: 'Connection of this tab',
    onclick: (): void => openMenuBelow(select, connectionMenuItems((picked) => switchConnection(tab, picked.id))),
  }, connection ? connectionSwatch(connection, false) : null, connection?.name ?? 'Choose a connection', '▾');
  append(topbar,
    h('span', { class: 'app' }, 'Connection'),
    connections.length > 0 ? select : h('button', { class: 'btn primary', onclick: () => void openConnectionsDialog(reloadConnections) }, 'Add connection'),
    // Najpierw chipy widoczne zawsze (MCP, limit), potem warunkowe (read-only) - stałe nie przeskakują.
    connection ? mcpSwitch(connection) : null,
    connection ? h('span', { class: 'chip', title: 'Query time limit' }, `limit ${connection.timeoutSeconds} s`) : null,
    connection?.readOnly ? h('span', { class: 'chip', style: `background:${connection.color}`, title: 'READ ONLY session; only SELECT, SHOW, DESCRIBE and EXPLAIN' }, 'read-only') : null,
    h('span', { class: 'spacer' }),
    // Globalnie wyłączone MCP widać w pasku także po przeniesieniu MCP do menu Configuration.
    mcpEnabled ? null : h('button', { class: 'btn danger', title: 'MCP is off - AI agents cannot use the application', onclick: () => void openMcpDialog() }, 'MCP off'),
    h('button', { class: schemaVisible ? 'btn icon-btn active' : 'btn icon-btn', title: schemaVisible ? 'Hide the schema panel' : 'Show the schema panel', onclick: () => toggleSchemaPanel() }, icons.sidePanel(schemaVisible), 'Schema'),
    h('button', { class: 'btn icon-btn', title: 'Connections, masking rules, query history, MCP and updates', onclick: (event: Event) => void openConfigurationMenu(event.currentTarget as HTMLElement) }, icons.gear(), 'Configuration ▾'),
  );
}

function renderEditorTabs(): void {
  clear(editorTabsBar);
  tabs.forEach((tab, index) => {
    editorTabsBar.append(h('span', {
      class: index === activeTab ? 'tab active' : 'tab',
      title: `${tab.file ? `${tab.file} (read-only${isModified(tab) ? ', changed - the changes are not saved to the file' : ''})\n\n` : ''}Double-click to rename · middle-click to close · right-click for more`,
      onclick: () => activateTab(index),
      ondblclick: () => void renameEditorTab(index),
      oncontextmenu: (event: MouseEvent) => openTabMenu(event, index),
      ...middleClickClose(() => closeEditorTab(index)),
    },
      tab.running ? h('span', { class: 'spinner' }) : null,
      isModified(tab) ? `${tab.title} *` : tab.title,
      h('span', { class: 'close', title: 'Close (Ctrl+W)', onclick: (event: Event) => { event.stopPropagation(); closeEditorTab(index); } }, '✕')));
  });
  editorTabsBar.append(
    h('span', { class: 'tab', title: 'New tab (Ctrl+Shift+T)', onclick: () => addEditorTab() }, '+'),
    h('span', { class: 'tab', title: 'Open .sql file (Ctrl+O)', onclick: () => void openFileDialog() }, icons.folder()));
}

async function copyResult(format: CopyFormat, scope: 'selected' | 'page', masked: boolean): Promise<void> {
  const result = currentResult();
  if (!result?.resultId) {
    toast('No result to copy');
    return;
  }
  try {
    await writeClipboard(await api.copyText(result.resultId, format, result.rowsForCopy(scope), masked, result.maskOverrides));
    toast(masked ? 'Copied with masking' : 'Copied');
  } catch (error) {
    toast(errorText(error));
  }
}

function openCopyMenu(anchor: HTMLElement): void {
  // Wynik EXPLAIN/ANALYZE: dodatkowo cały plan jako sformatowany JSON (bez maskowania - to plan, nie dane).
  const planJson = currentResult()?.planJson() ?? null;
  openMenuBelow(anchor, [
    ...(planJson !== null ? [
      { label: 'Copy plan (JSON)', action: () => void writeClipboard(planJson).then(() => toast('Copied')) },
      null,
    ] : []),
    { label: 'Copy selected rows (TSV)', action: () => void copyResult('tsv', 'selected', false) },
    { label: 'Copy page (TSV)', action: () => void copyResult('tsv', 'page', false) },
    null,
    { icon: '🔒', label: 'Copy masked - Markdown', shortcut: 'Ctrl+Shift+C', action: () => void copyResult('markdown', 'selected', true) },
    { icon: '🔒', label: 'Copy masked - TSV', action: () => void copyResult('tsv', 'selected', true) },
    { icon: '🔒', label: 'Copy masked - CSV', action: () => void copyResult('csv', 'selected', true) },
    null,
    {
      icon: '⚙',
      label: 'Masking preview and settings…',
      action: () => {
        const result = currentResult();
        if (result) {
          void openMaskedCopyDialog(result, (index) => toggleResultColumnRule(result, index));
        }
      },
    },
  ]);
}

// Kopiowanie dotyczy zawsze wyniku pokazanego w panelu (aktywnego), więc wystarcza jeden przycisk przenoszony do niego.
// Klik kopiuje Markdown z maskowaniem (jak Ctrl+Shift+C), strzałka otwiera menu z pozostałymi formatami.
const copyScope = h('span', { class: 'kbd' });
const copyButton: HTMLElement = h('span', { class: 'split-btn' },
  h('button', { class: 'btn icon-btn', title: 'Copy masked - Markdown (Ctrl+Shift+C)', onclick: () => void copyResult('markdown', 'selected', true) }, icons.copy(), '🔒 Copy', copyScope),
  h('button', { class: 'btn', title: 'Copy options', onclick: (event: Event) => openCopyMenu(event.currentTarget as HTMLElement) }, '▾'));

/** Dopisek na przycisku Copy - co skopiuje (jak rowsForCopy): zaznaczone wiersze albo bieżąca strona. */
function updateCopyScope(result: ResultTab): HTMLElement {
  const selected = result.selected.size;
  copyScope.textContent = selected > 0 ? `(${selected} ${selected === 1 ? 'row' : 'rows'})` : result.page ? `(page ${result.page.page + 1})` : '';
  return copyButton;
}

/** Menu strzałki przy Run: wybór połączenia zmienia połączenie zakładki (baner i chipy razem z nim) i uruchamia zapytanie. */
/** Kolor połączenia jak w oknie Connections; z białą ramką dla bieżącego. */
function connectionSwatch(connection: ConnectionView, current: boolean): HTMLElement {
  return h('span', { class: current ? 'swatch sel' : 'swatch', style: `background:${connection.color};width:12px;height:12px;margin:0;cursor:inherit` });
}

/** Pozycje menu połączeń (górny pasek i strzałka przy Run): kolor, nazwa, „read-only” po prawej. */
function connectionMenuItems(onPick: (connection: ConnectionView) => void): ContextMenuItem[] {
  const tab = currentTab();
  return connections.map((connection) => ({
    icon: connectionSwatch(connection, connection.id === tab.connectionId),
    label: connection.name,
    shortcut: connection.readOnly ? 'read-only' : undefined,
    action: () => onPick(connection),
  }));
}

/** Zmienia połączenie zakładki (chipy i podpowiedzi schematu razem z nim). */
function switchConnection(tab: EditorTab, connectionId: string): void {
  if (tab.connectionId !== connectionId) {
    tab.connectionId = connectionId;
    saveTabs();
    void loadSchema(connectionId);
    renderAll();
  }
}

/** Menu strzałki przy Run: wybór połączenia zmienia połączenie zakładki i uruchamia zapytanie. */
function openRunOnMenu(anchor: HTMLElement): void {
  const tab = currentTab();
  openMenuBelow(anchor, connectionMenuItems((connection) => {
    switchConnection(tab, connection.id);
    void runStatements(null);
  }));
}

/** Menu strzałki przy EXPLAIN: wybór zostaje zapamiętany i uruchomiony. */
function openExplainMenu(anchor: HTMLElement): void {
  const pick = (mode: PlanMode): void => {
    explainMode = mode;
    writeStorage(EXPLAIN_MODE_KEY, mode);
    void runStatements(mode);
  };
  openMenuBelow(anchor, [
    { label: 'EXPLAIN - estimated plan', shortcut: 'Ctrl+Shift+E', action: () => pick('explain') },
    { label: 'ANALYZE - runs the query, real rows and time', action: () => pick('analyze') },
  ]);
}

function renderToolbar(): void {
  clear(toolbar);
  const tab = currentTab();
  const sizeSelect = h('select', {
    onchange: (event: Event) => {
      pageSize = Number((event.target as HTMLSelectElement).value);
      writeStorage(PAGE_SIZE_KEY, String(pageSize));
      currentTab().results.forEach((result) => { result.pageIndex = 0; void result.loadPage(); });
    },
  }, ...[50, 100, 500, 1000].map((size) => h('option', { value: size, selected: size === pageSize }, String(size))));
  toolbar.append(
    tab?.running
      ? h('button', { class: 'btn danger', style: 'min-width:108px', title: 'Stop the running query (KILL QUERY)', onclick: () => void cancelRunning() }, '■ Cancel')
      : h('span', { class: 'split-btn' },
        h('button', { class: 'btn primary', style: 'min-width:84px', disabled: !tab?.connectionId, onclick: () => void runStatements(null) }, '▶ Run'),
        h('button', { class: 'btn primary', title: 'Run on another connection', disabled: connections.length === 0, onclick: (event: Event) => openRunOnMenu(event.currentTarget as HTMLElement) }, '▾')),
    h('span', { class: 'kbd' }, 'Ctrl+Enter · selection or the query at the cursor · Ctrl+Shift+Enter · in new result tabs · Ctrl+Shift+F · format'),
    h('span', { class: 'split-btn' },
      h('button', { class: 'btn', title: explainMode === 'analyze' ? 'ANALYZE runs the query and shows real rows and time' : 'Estimated plan (Ctrl+Shift+E)', disabled: tab?.running || !tab?.connectionId, onclick: () => void runStatements(explainMode) }, explainMode.toUpperCase()),
      h('button', { class: 'btn', title: 'EXPLAIN or ANALYZE', disabled: tab?.running || !tab?.connectionId, onclick: (event: Event) => openExplainMenu(event.currentTarget as HTMLElement) }, '▾')),
    h('span', { class: 'spacer' }),
    h('span', { class: 'kbd' }, 'Rows per page'),
    sizeSelect);
}

function renderResultTabs(): void {
  clear(resultTabsBar);
  const tab = currentTab();
  if (!tab || tab.results.length === 0) {
    resultTabsBar.style.display = 'none';
    return;
  }
  resultTabsBar.style.display = '';
  tab.results.forEach((result, index) => {
    resultTabsBar.append(h('span', {
      class: index === tab.activeResult ? 'tab active' : 'tab',
      title: `${result.sql}\n\nDouble-click to rename · middle-click to close · right-click for more`,
      onclick: () => { tab.activeResult = index; renderResults(); },
      ondblclick: () => void renameResultTab(index),
      oncontextmenu: (event: MouseEvent) => openTabsMenu(event, index, tab.results.length, () => void renameResultTab(index), closeResultTabs, (position) => !isBusy(tab.results[position])),
      ...middleClickClose(() => closeResultTabs([index])),
    }, result.tabIcon(), result.table !== null ? h('span', { class: 'tab-table-icon' }, icons.table()) : null, result.label, resultCloseButton(tab, result, index)));
  });
}

function renderResults(): void {
  renderResultTabs();
  const result = currentResult();
  if (result) {
    result.render(resultPanel);
  } else {
    clear(resultPanel);
    resultPanel.append(h('div', { class: 'empty' }, 'Run a query (Ctrl+Enter). Select a fragment to run only that part; several queries in the selection run one after another, each with its own result.'));
  }
}

function renderAll(): void {
  renderTopbar();
  renderEditorTabs();
  renderToolbar();
  renderResults();
}

function statementLabel(statement: Statement, index: number): string {
  const compact = statement.sql.replace(/\s+/g, ' ').replace(/^(--[^\n]*|\/\*.*?\*\/)\s*/g, '');
  return `${index + 1}: ${compact.length > 32 ? `${compact.slice(0, 32)}…` : compact}`;
}

/** Plan zapytania: EXPLAIN (szacowany) albo ANALYZE (wykonuje zapytanie, rzeczywiste wiersze i czas). */
type PlanMode = 'explain' | 'analyze';

const EXPLAIN_MODE_KEY = 'sql-client.explainMode';
/** Ostatni wybór z menu przycisku EXPLAIN - główny przycisk go pokazuje i uruchamia. */
let explainMode: PlanMode = readStorage(EXPLAIN_MODE_KEY) === 'analyze' ? 'analyze' : 'explain';

/**
 * Bez `newTabs` wyniki zastępują aktywną zakładkę wyników (kilka zapytań - kilka zakładek w jej miejscu), pozostałe
 * zakładki zostają; z `newTabs` (Ctrl+Shift+Enter) trafiają do nowych zakładek za obecnymi. Z `explain` - plan
 * pierwszego zapytania w formacie JSON (MariaDB), pokazany jako drzewo kroków.
 */
async function runStatements(explain: PlanMode | null, newTabs = false): Promise<void> {
  const tab = currentTab();
  if (!tab || tab.running) {
    return;
  }
  if (!tab.connectionId) {
    toast('Add a connection first');
    return;
  }
  const selection = tab.editor.selection();
  let statements = selection ? splitStatements(selection.text, selection.from) : [];
  if (statements.length === 0) {
    const atCursor = statementAt(tab.editor.text(), tab.editor.cursor());
    statements = atCursor ? [atCursor] : [];
  }
  if (statements.length === 0) {
    toast('Nothing to run');
    return;
  }
  const replacing = !newTabs && tab.results.length > 0;
  const first = replacing ? tab.activeResult : tab.results.length;
  if (replacing) {
    tab.results[first].release();
  }
  if (explain) {
    const label = `${explain.toUpperCase()} ${statementLabel(statements[0], first)}`;
    statements = [{ ...statements[0], sql: `${explain.toUpperCase()} FORMAT=JSON ${statements[0].sql.replace(/;\s*$/, '')}` }];
    const result = new ResultTab(label, statements[0].sql, tab.connectionId, null, host);
    result.plan = explain;
    tab.results.splice(first, replacing ? 1 : 0, result);
  } else {
    tab.results.splice(first, replacing ? 1 : 0, ...statements.map((statement, index) =>
      new ResultTab(statementLabel(statement, first + index), statement.sql, tab.connectionId, statement.to, host)));
  }
  const added = tab.results.slice(first, first + statements.length);
  tab.activeResult = first;
  tab.running = true;
  if (!explain) {
    tab.editor.replaceInlineResults(statements, []);
  }
  tab.editor.replaceStatementErrors(statements, []);
  tab.editor.showErrorMarks([]);
  renderAll();
  for (const [index, result] of added.entries()) {
    // Po obiekcie, nie po pozycji: w trakcie można zamykać inne zakładki wyników, co przesuwa pozycje.
    tab.activeResult = tab.results.indexOf(result);
    renderResults();
    const statement = statements[index];
    tab.editor.showRunning(statement.from);
    const ok = await result.run();
    const errorRange = !ok && !explain && result.error ? locateSyntaxError(result.error, statement.sql, statement.from) : null;
    if (errorRange) {
      tab.editor.showErrorMarks([{ ...errorRange, message: result.error ?? '' }]);
    }
    if (result.state === 'error') {
      tab.editor.replaceStatementErrors([], [{ from: statement.from, to: statement.to, message: result.error ?? 'Error' }]);
    }
    const scalar = result.scalar();
    if (scalar !== null && result.position !== null) {
      tab.editor.replaceInlineResults([], [{ from: statement.from, to: statement.to, ...scalar }]);
    }
    if (!ok) {
      added.slice(index + 1).forEach((skipped) => { skipped.state = 'skipped'; });
      break;
    }
  }
  tab.editor.showRunning(null);
  tab.running = false;
  renderAll();
  void refreshHistory?.();
}

/**
 * „Run again”: to samo zapytanie na tym samym połączeniu, nowy wynik w tej samej zakładce. Wynik skalarny i ikonki
 * w edytorze się nie zmieniają (zapytanie w edytorze mogło zostać zmienione albo przesunięte).
 */
async function rerunResult(result: ResultTab): Promise<void> {
  const tab = tabs.find((candidate) => candidate.results.includes(result));
  if (!tab || tab.running) {
    return;
  }
  tab.running = true;
  renderAll();
  await result.run();
  tab.running = false;
  renderAll();
  tab.editor.view.focus();
  void refreshHistory?.();
}

/**
 * Zapytanie spoza edytora (np. dwuklik na tabeli w panelu schematu) w nowej zakładce wyników bieżącej zakładki, na jej
 * połączeniu; tekst w edytorze się nie zmienia, wyniku skalarnego w edytorze nie ma. Z `table` - tabela ze
 * stronicowaniem po stronie serwera (strony i sortowanie z bazy, szacowana liczba wierszy).
 */
async function runInNewResultTab(sql: string, label: string, table: string | null = null): Promise<void> {
  const tab = currentTab();
  if (!tab || tab.running) {
    return;
  }
  if (!tab.connectionId) {
    toast('Add a connection first');
    return;
  }
  const result = new ResultTab(label, sql, tab.connectionId, null, host);
  result.table = table;
  tab.results.push(result);
  tab.activeResult = tab.results.length - 1;
  tab.running = true;
  renderAll();
  await result.run();
  tab.running = false;
  renderAll();
  void refreshHistory?.();
}

async function cancelRunning(): Promise<void> {
  const running = currentTab().results.find((result) => result.state === 'running');
  await running?.cancel();
}

async function toggleColumnRule(table: string, column: string, state: ColumnMaskState): Promise<void> {
  const settings = await api.getSettings();
  const sameColumn = (rule: { table: string; column: string; whenColumn: string }) =>
    rule.whenColumn === '' && rule.table.toLowerCase() === table.toLowerCase() && rule.column.toLowerCase() === column.toLowerCase();
  const rules = settings.maskRules.filter((rule) => !sameColumn(rule));
  // Kolumna jawna (bez reguły, regułą albo kandydat) dostaje regułę `mask`, maskowana - `show`.
  rules.push({ table, column, whenColumn: '', whenValue: '', action: state.state === 'shown' || state.state === 'candidate' ? 'mask' : 'show', skipNumbersAndDates: false });
  await api.saveSettings({ ...settings, maskRules: rules });
  await refreshAllColumnStates();
}

async function refreshAllColumnStates(): Promise<void> {
  await Promise.all(tabs.flatMap((tab) => tab.results.map((result) => result.refreshColumnStates())));
  renderResults();
  schemaPanel.maskRulesChanged();
}

async function reloadConnections(): Promise<void> {
  connections = await api.listConnections();
  schemaCache.clear();
  schemaPanel.reset();
  for (const tab of tabs) {
    if (!connectionById(tab.connectionId)) {
      tab.connectionId = connections[0]?.id ?? '';
    }
  }
  renderAll();
}

function setupSplitter(): void {
  splitter.addEventListener('mousedown', (start: MouseEvent) => {
    const initial = editorHost.getBoundingClientRect().height;
    const move = (event: MouseEvent) => { editorHost.style.height = `${Math.max(100, initial + event.clientY - start.clientY)}px`; };
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
}

/** Każdy plik .sql w nowej zakładce, z połączeniem aktywnej zakładki; nieczytelny - komunikat. */
function openFiles(files: OpenedFile[]): void {
  for (const file of files) {
    if (file.text === null) {
      toast(`Cannot open ${file.name}: ${file.error ?? 'unknown error'}`);
      continue;
    }
    addEditorTab(file.text, file.connectionId && connectionById(file.connectionId) ? file.connectionId : undefined, file.name, { path: file.path, text: file.text });
    writeStorage(OPEN_FOLDER_KEY, file.path.slice(0, Math.max(file.path.lastIndexOf('\\'), file.path.lastIndexOf('/'))));
  }
}

/** Ctrl+O: systemowe okno „Otwórz” w folderze ostatnio otwartego pliku; wybrane pliki - jak dwuklik. */
async function openFileDialog(): Promise<void> {
  try {
    openFiles(await api.openFileDialog(readStorage(OPEN_FOLDER_KEY) || null));
  } catch (error) {
    toast(errorText(error));
  }
}

/** Pobrany program spoza katalogu instalacji: najpierw strona instalatora, program dopiero po „Run without installing”. */
async function start(): Promise<void> {
  const installer = await api.installerInfo().catch(() => null);
  if (installer) {
    showInstaller(document.getElementById('app')!, installer, () => void startApp());
    return;
  }
  await startApp();
}

async function startApp(): Promise<void> {
  document.getElementById('app')!.append(topbar, editorTabsBar, toolbar,
    h('div', { class: 'main-area' },
      h('div', { class: 'workspace' }, editorHost, splitter, h('div', { class: 'results' }, resultTabsBar, resultPanel)),
      schemaPanel.element));
  setupSplitter();
  setDialogFocusTarget(() => currentTab()?.editor.view.focus());
  try {
    connections = await api.listConnections();
    mcpEnabled = await api.getMcpEnabled();
  } catch (error) {
    toast(errorText(error));
  }
  const saved = readStorage(STORAGE_KEY);
  const savedTabs: { title: string; connectionId: string; text: string; file?: string; fileText?: string }[] = saved ? JSON.parse(saved) : [];
  if (savedTabs.length > 0) {
    savedTabs.forEach((tab) => addEditorTab(tab.text, connectionById(tab.connectionId) ? tab.connectionId : undefined, tab.title,
      tab.file !== undefined ? { path: tab.file, text: tab.fileText ?? tab.text } : undefined));
    activateTab(0);
  } else {
    addEditorTab('SELECT 1;');
  }
  document.addEventListener('keydown', (event) => {
    // Ctrl+S w zakładce z plikiem .sql: program plików nie zapisuje - komunikat i systemowy dźwięk błędu.
    if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && event.code === 'KeyS' && currentTab()?.file && !document.querySelector('.overlay')) {
      event.preventDefault();
      void api.errorBeep();
      toast(`${currentTab().title} is read-only - SQL Client does not save files`);
    }
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'c' && currentResult()?.resultId) {
      event.preventDefault();
      void copyResult('markdown', 'selected', true);
    }
    // Ctrl+Shift+F także przy fokusie poza edytorem; obsłużony już przez edytor - pomijany.
    if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.code === 'KeyF' && !event.defaultPrevented && !document.querySelector('.overlay')) {
      event.preventDefault();
      formatCurrent();
    }
    // Zakładki SQL: Ctrl+Shift+T - nowa, Ctrl+O - otwarcie pliku .sql, Ctrl+W - zamknięcie aktywnej (także przy fokusie
    // w edytorze; nie w oknie dialogowym).
    if (event.ctrlKey && !event.altKey && !event.metaKey && !document.querySelector('.overlay')) {
      if (event.shiftKey && event.code === 'KeyT') {
        event.preventDefault();
        addEditorTab();
      } else if (!event.shiftKey && event.code === 'KeyO') {
        event.preventDefault();
        void openFileDialog();
      } else if (!event.shiftKey && event.code === 'KeyW') {
        event.preventDefault();
        closeEditorTab(activeTab);
      }
    }
  });
  await listen<{ sql: string; connectionId: string | null; title: string | null }>('put-in-editor', (event) => {
    addEditorTab(event.payload.sql, event.payload.connectionId ?? undefined, event.payload.title ?? `from MCP ${tabCounter + 1}`);
    toast('An AI agent (MCP) added a query in a new tab');
  });
  // Pliki .sql: z argumentów startu i - przy działającym programie - z kolejnego uruchomienia (dwuklik na pliku).
  await listen<OpenedFile[]>('open-files', (event) => openFiles(event.payload));
  openFiles(await api.takeOpenFiles().catch(() => []));
  await listen('history-changed', () => void refreshHistory?.());
  // Okno połączeń z traya zapisało zmiany.
  await listen('connections-changed', () => void reloadConnections());
  await listen<boolean>('mcp-enabled-changed', (event) => {
    mcpEnabled = event.payload;
    renderTopbar();
  });
  // Quit z menu traya: okno jest już pokazane, pytanie tutaj.
  let askingQuit = false;
  await listen('confirm-quit', async () => {
    if (askingQuit) {
      return;
    }
    askingQuit = true;
    const quit = await askConfirm('Quit SQL Client', 'Quitting the program also stops MCP - AI agents will not be able to use SQL Client until you start it again. Are you sure you want to quit?', 'Quit');
    askingQuit = false;
    if (quit) {
      await api.quitApp();
    }
  });
  await startUpdates(document.getElementById('app')!);
}

void start();
