import { api, Connection, ConnectionView, CopyFormat, errorText, HistoryEntry, MaskMode, MaskRule, Settings } from './api';
import { askConfirm, askText, clear, formatDuration, h, openDialog, toast, writeClipboard } from './dom';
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

/** Okno połączeń: lista, formularz, test, import z pliku opcji mysql. */
export async function openConnectionsDialog(onChanged: () => void): Promise<void> {
  let connections: ConnectionView[] = await api.listConnections();
  let current: Connection = connections[0] ? { ...connections[0] } : emptyConnection();
  let password = '';
  const sidebar = h('div', { class: 'sidebar' });
  const form = h('div', { class: 'form' });
  const message = h('div', { class: 'message' });

  const setMessage = (text: string, ok = false): void => {
    message.textContent = text;
    message.className = ok ? 'message ok' : 'message';
  };

  const renderSidebar = (): void => {
    clear(sidebar);
    for (const connection of connections) {
      sidebar.append(h('div', {
        class: connection.id === current.id ? 'item active' : 'item',
        onclick: () => { current = { ...connection }; password = ''; setMessage(''); render(); },
      }, h('span', { class: 'swatch', style: `background:${connection.color};width:10px;height:10px` }), connection.name,
      h('small', {}, `${connection.readOnly ? 'read-only · ' : ''}${connection.database || '(no database)'}${connection.hasPassword ? '' : ' · no password'}`)));
    }
    sidebar.append(
      h('div', { class: 'item', style: 'color:var(--accent)', onclick: () => { current = emptyConnection(); password = ''; render(); } }, '+ Add connection'),
      h('div', { class: 'item', style: 'color:var(--accent)', onclick: importFile }, '⇪ Import from a mysql option file…'),
    );
  };

  const field = (label: string, input: HTMLElement): HTMLElement[] => [h('label', {}, label), input];
  const text = (key: 'name' | 'host' | 'user' | 'database') =>
    h('input', { type: 'text', value: current[key], oninput: (event: Event) => { current[key] = (event.target as HTMLInputElement).value; } });

  const renderForm = (): void => {
    clear(form);
    const hasPassword = connections.find((connection) => connection.id === current.id)?.hasPassword ?? false;
    form.append(
      ...field('Name', text('name')),
      ...field('Host', text('host')),
      ...field('Port', h('input', { type: 'number', value: current.port, oninput: (event: Event) => { current.port = Number((event.target as HTMLInputElement).value); } })),
      ...field('User', text('user')),
      ...field('Password', h('input', { type: 'password', placeholder: hasPassword ? 'unchanged' : '', oninput: (event: Event) => { password = (event.target as HTMLInputElement).value; } })),
      h('span', { class: 'note' }, hasPassword ? '🔐 stored in Windows Credential Manager (not in the JSON file)' : 'The password will be stored in Windows Credential Manager'),
      ...field('Database', text('database')),
      ...field('Read-only', h('label', {}, h('input', { type: 'checkbox', checked: current.readOnly, onchange: (event: Event) => { current.readOnly = (event.target as HTMLInputElement).checked; } }), ' enforce (READ ONLY + only SELECT/SHOW/DESCRIBE/EXPLAIN)')),
      ...field('Query time limit', h('span', {}, h('input', { type: 'number', value: current.timeoutSeconds, style: 'width:90px', oninput: (event: Event) => { current.timeoutSeconds = Number((event.target as HTMLInputElement).value); } }), ' s')),
      ...field('MCP access (Claude)', h('label', {}, h('input', { type: 'checkbox', checked: current.mcpEnabled, onchange: (event: Event) => { current.mcpEnabled = (event.target as HTMLInputElement).checked; } }), current.readOnly ? ' only SELECT/SHOW/DESCRIBE/EXPLAIN, masked results' : ' queries with masked results')),
      ...field('Color', h('span', {}, ...COLORS.map((color) => h('span', { class: color === current.color ? 'swatch sel' : 'swatch', style: `background:${color}`, onclick: () => { current.color = color; renderForm(); } })))),
    );
  };

  const render = (): void => {
    renderSidebar();
    renderForm();
  };

  const reload = async (selectId?: string): Promise<void> => {
    connections = await api.listConnections();
    const selected = connections.find((connection) => connection.id === (selectId ?? current.id));
    current = selected ? { ...selected } : connections[0] ? { ...connections[0] } : emptyConnection();
    password = '';
    render();
    onChanged();
  };

  async function importFile(): Promise<void> {
    const path = await askText('Import connections', 'Full path to a mysql option file (e.g. my.cnf with [client…] groups). The program reads the file - its contents are never displayed.');
    if (!path) {
      return;
    }
    try {
      const names = await api.importOptionFile(path);
      await reload();
      setMessage(`Imported: ${names.join(', ')}`, true);
    } catch (error) {
      setMessage(errorText(error));
    }
  }

  const save = async (): Promise<string | null> => {
    try {
      const id = await api.saveConnection(current, password || null);
      await reload(id);
      setMessage('Saved.', true);
      return id;
    } catch (error) {
      setMessage(errorText(error));
      return null;
    }
  };

  const footer = h('div', { class: 'foot' },
    message,
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn', onclick: async () => {
      const id = await save();
      if (id) {
        setMessage('Connecting…', true);
        try {
          setMessage(`✔ ${await api.testConnection(id)}`, true);
        } catch (error) {
          setMessage(errorText(error));
        }
      }
    } }, 'Save and test'),
    h('button', { class: 'btn danger', onclick: async () => {
      if (current.id && await askConfirm('Delete connection', `Delete connection "${current.name}" and its password from Windows Credential Manager?`, 'Delete')) {
        await api.deleteConnection(current.id);
        current = emptyConnection();
        await reload();
      }
    } }, 'Delete'),
    h('button', { class: 'btn primary', onclick: () => void save() }, 'Save'),
  );
  render();
  openDialog('Connections', h('div', { class: 'body' }, h('div', { class: 'split' }, sidebar, form)), footer, { wide: true });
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
    await tab.refreshColumnStates();
    clear(columns);
    outcome.columns.forEach((column, index) => {
      const state = tab.columnStates[index];
      columns.append(h('div', {},
        h('input', { type: 'checkbox', checked: state?.state !== 'shown', onchange: async () => { await toggleColumnRule(index); await refresh(); } }),
        h('span', {}, column.name, h('span', { class: 'kbd' }, column.table ? ` ${column.table}` : '')),
        h('span', { class: 'kbd' }, `${state?.state === 'conditional' ? 'depends on the row: ' : state?.state === 'masked' ? 'masked: ' : ''}${state?.reason ?? ''}`)));
    });
    const rows = tab.rowsForCopy(scope);
    const text = await api.copyText(tab.resultId!, format, rows ? rows.slice(0, 8) : (tab.page?.rowIndexes ?? []).slice(0, 8), true);
    preview.textContent = text;
  };

  const radio = (value: CopyFormat, label: string) =>
    h('label', {}, h('input', { type: 'radio', name: 'copy-format', checked: format === value, onchange: () => { format = value; void refresh(); } }), ` ${label}`);
  const scopeSelect = h('select', { onchange: (event: Event) => { scope = (event.target as HTMLSelectElement).value as typeof scope; void refresh(); } },
    h('option', { value: 'page', selected: scope === 'page' }, 'current page'),
    h('option', { value: 'selected', selected: scope === 'selected', disabled: tab.selected.size === 0 }, `selected rows (${tab.selected.size})`),
    h('option', { value: 'all' }, `whole result (${outcome.storedRows})`));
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
    h('span', { class: 'kbd', style: 'margin-right:auto' }, 'Detected automatically by column names (email, name, nip, pesel, phone, token, password…) and values (e-mail, IP, PESEL, NIP).'),
    h('button', { class: 'btn', onclick: () => close() }, 'Cancel'),
    h('button', { class: 'btn primary', onclick: async () => {
      await writeClipboard(await api.copyText(tab.resultId!, format, tab.rowsForCopy(scope), true));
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
        h('td', {}, input(rule, 'column', '* (all)')),
        h('td', {}, input(rule, 'whenColumn', 'e.g. setting_key')),
        h('td', {}, input(rule, 'whenValue', 'value')),
        h('td', {}, h('select', { onchange: (event: Event) => { rule.action = (event.target as HTMLSelectElement).value as MaskRule['action']; } },
          h('option', { value: 'mask', selected: rule.action === 'mask' }, 'mask'),
          h('option', { value: 'show', selected: rule.action === 'show' }, 'show'))),
        h('td', {}, h('button', { class: 'btn link', onclick: () => { rules.splice(index, 1); render(); } }, 'remove'))));
    });
  };
  render();
  const body = h('div', { class: 'body' },
    h('div', { class: 'kbd' }, 'The first matching rule wins; rules with a condition are checked before rules without one. Table is the original table name (also when the query uses aliases). When no rule matches, detection by column names and values applies. Rules can only be changed here - MCP has no access to them.'),
    h('table', { class: 'simple' }, h('thead', {}, h('tr', {}, h('th', {}, 'Table'), h('th', {}, 'Column'), h('th', {}, 'When column'), h('th', {}, '= value'), h('th', {}, 'Action'), h('th', {}, ''))), table),
    h('div', {}, h('button', { class: 'btn', onclick: () => { rules.push({ table: '', column: '', whenColumn: '', whenValue: '', action: 'mask' }); render(); } }, '+ Add rule')));
  let close = (): void => {};
  const footer = h('div', { class: 'foot' },
    h('button', { class: 'btn', onclick: () => close() }, 'Cancel'),
    h('button', { class: 'btn primary', onclick: async () => {
      settings = { ...settings, maskRules: rules.filter((rule) => rule.column.trim() !== '').map((rule) => ({ ...rule, table: rule.table.trim(), column: rule.column.trim(), whenColumn: rule.whenColumn.trim(), whenValue: rule.whenValue.trim() })) };
      await api.saveSettings(settings);
      onSaved();
      close();
    } }, 'Save'));
  close = openDialog('Masking rules', body, footer, { wide: true });
}

/** Historia zapytań użytkownika i Claude. */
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
          h('td', {}, h('span', { class: entry.source === 'claude' ? 'tag claude' : 'tag' }, entry.source === 'claude' ? 'Claude' : 'You')),
          h('td', {}, entry.connectionName),
          h('td', { class: 'sql' }, entry.sql.length > 400 ? `${entry.sql.slice(0, 400)}…` : entry.sql),
          h('td', {}, entry.durationMs === null ? '-' : formatDuration(entry.durationMs)),
          h('td', {}, entry.rows === null ? '-' : String(entry.rows)),
          h('td', { title: entry.message ?? '' }, h('span', { class: statusClass }, statusText), entry.message ? h('div', { class: 'kbd' }, entry.message.slice(0, 200)) : null),
          h('td', {}, h('button', { class: 'btn link', onclick: () => onOpen(entry.sql) }, 'to editor'))));
      });
  };
  const filterSelect = h('select', { onchange: (event: Event) => { filter = (event.target as HTMLSelectElement).value as typeof filter; void refresh(); } },
    h('option', { value: 'all' }, 'all'), h('option', { value: 'claude' }, 'Claude only'), h('option', { value: 'errors' }, 'errors and rejected'));
  const body = h('div', { class: 'body' },
    h('div', { class: 'row' }, h('span', {}, 'Filter:'), filterSelect),
    h('table', { class: 'simple' }, h('thead', {}, h('tr', {}, h('th', {}, 'time'), h('th', {}, 'who'), h('th', {}, 'connection'), h('th', {}, 'query'), h('th', {}, 'duration'), h('th', {}, 'rows'), h('th', {}, 'result'), h('th', {}, ''))), tbody));
  await refresh();
  openDialog('History', body, null, { wide: true });
  return refresh;
}

/** Czyszczenie historii z wyborem źródeł (Twoje zapytania, zapytania MCP); po wyczyszczeniu woła `onCleared`. */
export function openClearHistoryDialog(onCleared: () => Promise<void>): void {
  let user = true;
  let claude = false;
  const message = h('div', { class: 'message' });
  const checkbox = (label: string, checked: boolean, change: (value: boolean) => void) =>
    h('label', {}, h('input', { type: 'checkbox', checked, onchange: (event: Event) => change((event.target as HTMLInputElement).checked) }), ` ${label}`);
  const body = h('div', { class: 'body' },
    h('div', {}, 'Remove entries from the history file and the History list:'),
    checkbox('My queries', user, (value) => { user = value; }),
    checkbox('MCP queries (Claude)', claude, (value) => { claude = value; }));
  let close = (): void => {};
  const footer = h('div', { class: 'foot' },
    message,
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn', onclick: () => close() }, 'Cancel'),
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
  const message = h('div', { class: 'message ok' });
  const body = h('div', { class: 'body' },
    h('div', {}, 'Claude connects to the application through MCP: the same program started with ', h('code', {}, '--mcp'), '. Claude\'s queries appear in History, results are returned masked (masking rules and free text), and MCP access is switched off per connection in Connections.'),
    h('div', { class: 'kbd' }, 'Add to Claude Code (run in a terminal):'),
    h('pre', { class: 'preview' }, info.claudeCommand),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: async () => { await writeClipboard(info.claudeCommand); message.textContent = 'Command copied.'; } }, 'Copy command'), message),
    h('div', { class: 'kbd' }, 'Tools: list_connections, run_query, explain, query_status, cancel_query, describe_schema, put_in_editor. MCP cannot change masking settings.'),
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
