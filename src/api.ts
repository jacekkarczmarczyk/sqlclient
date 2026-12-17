import { invoke } from '@tauri-apps/api/core';

export interface Connection {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  database: string;
  readOnly: boolean;
  timeoutSeconds: number;
  mcpEnabled: boolean;
  color: string;
}

export interface ConnectionView extends Connection {
  hasPassword: boolean;
}

export interface ColumnInfo {
  name: string;
  table: string;
  /** Oryginalna nazwa kolumny w tabeli (alias w wyniku może być inny); pusta dla wyrażeń. */
  originalName: string;
  typeName: string;
  numeric: boolean;
}

export interface QueryOutcome {
  queryId: string;
  resultId: string | null;
  columns: ColumnInfo[];
  totalRows: number;
  storedRows: number;
  truncated: boolean;
  affectedRows: number;
  executionMs: number;
  fetchMs: number;
}

export interface QueryStatus {
  queryId: string;
  connectionName: string;
  state: 'running' | 'done' | 'error' | 'cancelled';
  elapsedMs: number;
  rowsFetched: number;
  outcome: QueryOutcome | null;
  error: string | null;
}

export type CellValue = string | number | null;

export interface Page {
  rows: CellValue[][];
  rowIndexes: number[];
  page: number;
  pages: number;
  storedRows: number;
}

export interface SortKey {
  column: number;
  descending: boolean;
}

export interface ColumnMaskState {
  /** `candidate` - bez reguły (jawna), ale wartości wyglądają na dane wrażliwe. */
  state: 'masked' | 'conditional' | 'shown' | 'candidate';
  reason: string;
}

/** Stan maskowania kolumny z panelu schematu (same reguły) i wszystkie pasujące reguły w kolejności sprawdzania. */
export interface SchemaColumnMask extends ColumnMaskState {
  rules: string[];
}

export type MaskMode = 'prefix3' | 'placeholder' | 'hash';

export interface MaskRule {
  table: string;
  column: string;
  whenColumn: string;
  whenValue: string;
  action: 'mask' | 'show';
  /** Reguła nie dotyczy kolumn liczbowych ani dat (np. `*mail*` pomija `mail_count`, `mail_sent_on`). */
  skipNumbersAndDates: boolean;
}

export interface Settings {
  maskMode: MaskMode;
  maskRules: MaskRule[];
  /** Zapisywanie Twoich zapytań w historii (domyślnie wyłączone); zapytania MCP są zapisywane zawsze. */
  saveUserHistory: boolean;
}

export interface HistoryEntry {
  timeMs: number;
  source: 'user' | 'claude';
  connectionName: string;
  sql: string;
  durationMs: number | null;
  rows: number | null;
  status: 'ok' | 'error' | 'rejected' | 'cancelled';
  message: string | null;
}

/** Strona instalatora (okno pokazuje ją zamiast programu): katalog instalacji. */
export interface InstallerInfo {
  directory: string;
}

export interface InstallChoices {
  startMenu: boolean;
  desktop: boolean;
  /** Rejestracja dla plików .sql. */
  associate: boolean;
}

/** Plik .sql przekazany programowi (dwuklik, „Otwórz za pomocą”, Ctrl+O);`text` null - nie dało się go wczytać (`error`). */
export interface OpenedFile {
  path: string;
  name: string;
  text: string | null;
  error: string | null;
  /** Połączenie zakładki (narzędzie MCP open_file); null - połączenie aktywnej zakładki. */
  connectionId: string | null;
}

export interface McpInfo {
  exePath: string;
  claudeCommand: string;
}

export type CopyFormat = 'markdown' | 'tsv' | 'csv';

/** Tabela otwarta ze stronicowaniem po stronie serwera (`open_table`); `rows` - szacunek, chyba że `exact`. */
export interface TableOpened {
  resultId: string;
  connectionName: string;
  columns: ColumnInfo[];
  rows: number | null;
  exact: boolean;
  executionMs: number;
}

export interface SchemaTables {
  /** `sizeBytes` - dane + indeksy ze statystyk tabeli (szacunek); dla widoku null. */
  tables: { name: string; estimatedRows: number | null; sizeBytes: number | null }[];
}

/** Kolumna z listy wszystkich kolumn bazy (szukanie w panelu schematu). */
export interface SchemaColumn {
  table: string;
  name: string;
  type: string;
  nullable: boolean;
  key: string;
  extra: string;
}

export interface TableDescription {
  table: string;
  columns: { name: string; type: string; nullable: boolean; key: string; extra: string }[];
  indexes: { name: string; unique: boolean; columns: string }[];
  /**
   * `onUpdate` / `onDelete` - reguły klucza obcego (CASCADE, RESTRICT, SET NULL, NO ACTION…); null, gdy serwer ich
   * nie udostępnia (puste REFERENTIAL_CONSTRAINTS przy niektórych uprawnieniach).
   */
  foreignKeys: { name: string; column: string; references: string; onUpdate: string | null; onDelete: string | null }[];
  referencedBy: { name: string; column: string; from: string; onUpdate: string | null; onDelete: string | null }[];
}

export const api = {
  listConnections: () => invoke<ConnectionView[]>('list_connections'),
  saveConnection: (connection: Connection, password: string | null) => invoke<string>('save_connection', { connection, password }),
  deleteConnection: (id: string) => invoke<void>('delete_connection', { id }),
  /** Test z wartości formularza bez zapisu; pusty `password` - zapisane hasło połączenia. */
  testConnection: (connection: Connection, password: string | null) => invoke<string>('test_connection', { connection, password }),
  importOptionFile: (path: string) => invoke<string[]>('import_option_file', { path }),
  startQuery: (connectionId: string, sql: string) => invoke<string>('start_query', { connectionId, sql }),
  queryStatus: (queryId: string) => invoke<QueryStatus>('query_status', { queryId }),
  cancelQuery: (queryId: string) => invoke<void>('cancel_query', { queryId }),
  getPage: (resultId: string, page: number, pageSize: number, sort: SortKey[]) => invoke<Page>('get_page', { resultId, page, pageSize, sort }),
  releaseResult: (resultId: string) => invoke<void>('release_result', { resultId }),
  /** `tabRules` - reguły tylko tej zakładki wyników, sprawdzane przed regułami użytkownika. */
  columnStates: (resultId: string, tabRules: MaskRule[] = []) => invoke<ColumnMaskState[]>('column_states', { resultId, tabRules }),
  copyText: (resultId: string, format: CopyFormat, rowIndexes: number[] | null, masked: boolean, tabRules: MaskRule[] = []) =>
    invoke<string>('copy_text', { request: { resultId, format, rowIndexes, masked, tabRules } }),
  getSettings: () => invoke<Settings>('get_settings'),
  defaultMaskRules: () => invoke<MaskRule[]>('default_mask_rules'),
  saveSettings: (settings: Settings) => invoke<void>('save_settings', { settings }),
  history: () => invoke<HistoryEntry[]>('history'),
  clearHistory: (user: boolean, claude: boolean) => invoke<void>('clear_history', { user, claude }),
  schemaCompletion: (connectionId: string) => invoke<Record<string, string[]>>('schema_completion', { connectionId }),
  openTable: (connectionId: string, table: string) => invoke<TableOpened>('open_table', { connectionId, table }),
  countTableRows: (resultId: string) => invoke<number>('count_table_rows', { resultId }),
  schemaTables: (connectionId: string) => invoke<SchemaTables>('describe_schema', { connectionId, table: null }),
  describeTable: (connectionId: string, table: string) => invoke<TableDescription>('describe_schema', { connectionId, table }),
  schemaColumns: (connectionId: string) => invoke<SchemaColumn[]>('schema_columns', { connectionId }),
  ruleMaskStates: (columns: { table: string; name: string; type: string }[]) => invoke<SchemaColumnMask[]>('rule_mask_states', { columns }),
  generationExpression: (connectionId: string, table: string, column: string) => invoke<string>('generation_expression', { connectionId, table, column }),
  showCreateTable: (connectionId: string, table: string) => invoke<string>('show_create_table', { connectionId, table }),
  /** Dane instalatora, gdy okno ma go pokazać zamiast programu, inaczej null. */
  installerInfo: () => invoke<InstallerInfo | null>('installer_info'),
  /** Wysokość okna instalatora dopasowana do strony (piksele CSS). */
  installerFit: (height: number) => invoke<void>('installer_fit', { height }),
  /** „Run without installing”: zwykłe okno programu, startują tray i MCP. */
  installerSkip: () => invoke<void>('installer_skip'),
  /** Instaluje, uruchamia zainstalowaną kopię i kończy instalator. */
  installApp: (choices: InstallChoices) => invoke<void>('install_app', { choices }),
  /** Pliki .sql z argumentów startu (oddawane raz); przy działającym programie przychodzą zdarzeniem `open-files`. */
  takeOpenFiles: () => invoke<OpenedFile[]>('take_open_files'),
  /** Ctrl+O: systemowe okno „Otwórz” (kilka plików naraz), `folder` - folder startowy; anulowane - pusta lista. */
  openFileDialog: (folder: string | null) => invoke<OpenedFile[]>('open_file_dialog', { folder }),
  /** Systemowy dźwięk błędu Windows. */
  errorBeep: () => invoke<void>('error_beep'),
  mcpInfo: () => invoke<McpInfo>('mcp_info'),
  /** Globalny wyłącznik MCP (ten sam co w menu traya); zmiana wysyła zdarzenie `mcp-enabled-changed`. */
  getMcpEnabled: () => invoke<boolean>('get_mcp_enabled'),
  setMcpEnabled: (enabled: boolean) => invoke<void>('set_mcp_enabled', { enabled }),
  quitApp: () => invoke<void>('quit_app'),
  /** Najnowsze wydanie na GitHubie; `manual` - zawsze z sieci i także wersja ukryta przez Hide. */
  checkUpdate: (manual: boolean) => invoke<UpdateCheck>('update_check', { manual }),
  dismissUpdate: (version: string) => invoke<void>('update_dismiss', { version }),
  appVersion: () => invoke<string>('app_version'),
  /** Automatyczne sprawdzanie aktualizacji (domyślnie włączone); ręczne działa zawsze. */
  getUpdateAutoCheck: () => invoke<boolean>('update_get_auto_check'),
  setUpdateAutoCheck: (enabled: boolean) => invoke<void>('update_set_auto_check', { enabled }),
  /** Pobiera nową wersję i kończy program - nowa wersja podmienia zainstalowaną i ją uruchamia. */
  installUpdate: () => invoke<void>('update_install'),
  /** Notatki wydania przy pierwszym uruchomieniu nowszej wersji, inaczej null. */
  updateNotes: () => invoke<ReleaseNotes | null>('update_notes'),
};

export interface UpdateCheck {
  current: string;
  latest: string | null;
  available: boolean;
  page: string | null;
}

export interface ReleaseNotes {
  version: string;
  notes: string;
  page: string | null;
}

export function errorText(error: unknown): string {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : JSON.stringify(error);
}
