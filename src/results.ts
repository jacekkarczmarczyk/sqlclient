import { api, ColumnMaskState, errorText, MaskRule, Page, QueryOutcome, QueryStatus, SortKey } from './api';
import { clear, formatDuration, formatNumber, h, selectableBlock, svgIcon, toast } from './dom';
import { parsePlan, Plan } from './plan';
import { renderJson, renderPlan } from './planView';

export type TabState = 'waiting' | 'running' | 'done' | 'error' | 'cancelled' | 'skipped';

export interface ResultHost {
  pageSize(): number;
  /** Przełącza regułę maskowania kolumny (tabela, kolumna) po kliknięciu znacznika w nagłówku. */
  toggleColumnRule(table: string, column: string, state: ColumnMaskState): Promise<void>;
  changed(tab: ResultTab): void;
  /** Przyciski działań na zakończonym wyniku (ponowne wykonanie, kopiowanie) - na końcu linii statusu wyniku. */
  resultActions(tab: ResultTab): HTMLElement[];
  /** Okno maskowania kolumn wyniku (Configure przy pasku o możliwych danych wrażliwych). */
  configureMasking(tab: ResultTab): void;
  /** Menu komórki (prawy klik): kopiowanie wartości, przejście do wiersza wskazanego kluczem obcym. */
  cellMenu(tab: ResultTab, event: MouseEvent, position: number, column: number): void;
}

/** Znacznik sortowania kolumny: dwa trójkąty jeden nad drugim, jaśniejszy wskazuje kierunek; bez sortowania oba przygaszone. */
function sortIcon(key: SortKey | null): HTMLElement {
  const state = key === null ? 'none' : key.descending ? 'desc' : 'asc';
  return svgIcon(`<svg class="sort-icon ${state}" width="8" height="12" viewBox="0 0 8 12" aria-hidden="true"><path class="up" d="M4 0.5 7.5 5H0.5z"/><path class="down" d="M4 11.5 0.5 7h7z"/></svg>`);
}

/** Jedno wykonane zapytanie: stan, postęp i wynik ze stronicowaniem, sortowaniem i zaznaczaniem wierszy. */
export class ResultTab {
  state: TabState = 'waiting';
  status: QueryStatus | null = null;
  error: string | null = null;
  page: Page | null = null;
  pageIndex = 0;
  sort: SortKey[] = [];
  selected = new Set<number>();
  columnStates: ColumnMaskState[] = [];
  /**
   * Reguły maskowania tylko tej zakładki (Configure → „Apply to this tab”): przed regułami użytkownika przy stanie
   * kolumn i kopiowaniu; nie zapisywane i nie dotyczą MCP.
   */
  maskOverrides: MaskRule[] = [];
  /** Tabela otwarta z panelu schematu - stronicowanie po stronie serwera; `null` - zwykłe zapytanie. */
  table: string | null = null;
  /** Czy liczba wierszy tabeli jest dokładna (po COUNT(*)), a nie szacowana. */
  private rowsExact = true;
  private counting = false;
  /** Wynik EXPLAIN/ANALYZE FORMAT=JSON pokazywany jako plan; `null` - zwykły wynik. */
  plan: 'explain' | 'analyze' | null = null;
  /** Widok wyniku planu: drzewo kroków albo surowy JSON. */
  planView: 'plan' | 'json' = 'plan';
  private parsed: { resultId: string; plan: Plan | null; json: string } | null = null;
  private lastClicked: number | null = null;
  /**
   * Przewinięcie tabeli - tabela jest tworzona od nowa przy każdym renderze (zaznaczenie wiersza, maskowanie), więc
   * pozycja jest zapamiętywana i przywracana; nowa strona i sortowanie zerują tylko pion.
   */
  private scroll = { left: 0, top: 0 };
  private gridWrap: HTMLElement | null = null;
  private statusLine: HTMLElement | null = null;
  /** Kolumny poprzedniego wyniku pokazywanego (wyciszonego) w trakcie ponownego wykonania; `null` poza nim. */
  private stale: QueryOutcome | null = null;
  /** Pola czasu i liczby wierszy w linii statusu wykonywanego zapytania (z ostatniego renderu). */
  private runningElapsed: HTMLElement | null = null;
  private runningRows: HTMLElement | null = null;

  /**
   * @param position Koniec zapytania w tekście edytora - tam trafia wynik skalarny; `null` - bez wyniku w edytorze.
   */
  constructor(
    public label: string,
    readonly sql: string,
    readonly connectionId: string,
    readonly position: number | null,
    private readonly host: ResultHost,
  ) {}

  get resultId(): string | null {
    return this.status?.outcome?.resultId ?? null;
  }

  /** Wynik skalarny (jedna kolumna, jeden wiersz) do pokazania pod zapytaniem albo `null`, gdy wynik nie jest skalarem. */
  scalar(): { label: string; value: string | null } | null {
    const outcome = this.status?.outcome;
    const value = this.page?.rows[0]?.[0];
    if (this.state !== 'done' || !outcome || outcome.columns.length !== 1 || outcome.totalRows !== 1 || value === undefined) {
      return null;
    }
    const column = outcome.columns[0];
    return {
      label: column.name,
      value: value === null ? null : typeof value === 'number' && column.numeric ? formatNumber(value) : String(value),
    };
  }

  /**
   * Wykonuje zapytanie i czeka na koniec; zwraca, czy się udało. Przy ponownym wykonaniu poprzednia tabela zostaje
   * widoczna, wyciszona i zablokowana (`stale`), a jej wynik jest zwalniany dopiero po końcu nowego wykonania.
   */
  async run(): Promise<boolean> {
    const previousResultId = this.resultId;
    this.stale = this.page && this.status?.outcome ? this.status.outcome : null;
    if (!this.stale) {
      this.page = null;
    }
    this.status = null;
    this.error = null;
    this.pageIndex = 0;
    this.selected = new Set();
    this.lastClicked = null;
    this.state = 'running';
    this.host.changed(this);
    try {
      if (this.table !== null) {
        await this.openTable(this.table);
      } else {
        await this.runQuery();
      }
      // `status` ustawiają metody wyżej - TypeScript tego nie widzi po `this.status = null`.
      const outcome = (this.status as QueryStatus | null)?.outcome;
      if (outcome?.resultId) {
        // Sortowanie zostaje z poprzedniego wykonania, o ile nowy wynik ma te kolumny.
        if (this.sort.some((key) => key.column >= outcome.columns.length)) {
          this.sort = [];
        }
        // Najpierw strona: dla tabeli z serwera stan maskowania liczy się z wierszy bieżącej strony.
        const page = await api.getPage(outcome.resultId, 0, this.host.pageSize(), this.sort);
        this.columnStates = await api.columnStates(outcome.resultId, this.maskOverrides);
        // Nowa strona i koniec wyciszenia razem - render nie miesza kolumn starego wyniku z wierszami nowego.
        this.page = page;
        this.pageIndex = page.page;
        this.stale = null;
      }
    } catch (error) {
      this.state = 'error';
      this.error = errorText(error);
    }
    if (!this.resultId) {
      this.page = null;
    }
    this.stale = null;
    if (previousResultId) {
      void api.releaseResult(previousResultId);
    }
    this.host.changed(this);
    return (this.state as TabState) === 'done';
  }

  /** Zwykłe zapytanie: start w tle i odpytywanie o stan co 200 ms do końca. */
  private async runQuery(): Promise<void> {
    const queryId = await api.startQuery(this.connectionId, this.sql);
    let status: QueryStatus;
    while (true) {
      status = await api.queryStatus(queryId);
      this.status = status;
      if (status.state !== 'running') {
        break;
      }
      this.updateRunningStatus();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    this.state = status.state;
    this.error = status.error;
  }

  /**
   * Tabela ze stronicowaniem po stronie serwera (panel schematu): kolumny i szacowana liczba wierszy, bez pobierania
   * danych - strony przychodzą z bazy przy każdym `getPage`. Stan jak po zwykłym zapytaniu, żeby reszta widoku działała.
   */
  private async openTable(table: string): Promise<void> {
    const opened = await api.openTable(this.connectionId, table);
    this.rowsExact = opened.exact;
    this.status = {
      queryId: '',
      connectionName: opened.connectionName,
      state: 'done',
      elapsedMs: opened.executionMs,
      rowsFetched: 0,
      outcome: {
        queryId: '',
        resultId: opened.resultId,
        columns: opened.columns,
        totalRows: opened.rows ?? 0,
        storedRows: opened.rows ?? 0,
        truncated: false,
        affectedRows: 0,
        executionMs: opened.executionMs,
        fetchMs: 0,
      },
      error: null,
    };
    this.state = 'done';
  }

  /** Dokładna liczba wierszy tabeli (COUNT(*)) w miejsce szacunku; w trakcie - kręciołek. */
  private async countRows(): Promise<void> {
    const outcome = this.status?.outcome;
    if (!outcome?.resultId || this.counting) {
      return;
    }
    this.counting = true;
    this.host.changed(this);
    try {
      const count = await api.countTableRows(outcome.resultId);
      outcome.totalRows = count;
      outcome.storedRows = count;
      this.rowsExact = true;
      await this.loadPage();
    } catch (error) {
      toast(`Cannot count the rows: ${errorText(error)}`);
    } finally {
      this.counting = false;
      this.host.changed(this);
    }
  }

  /** Ostatnia strona; dla tabeli z szacowaną liczbą wierszy najpierw dokładne liczenie (szacunek bywa mocno zaniżony). */
  private async goToLastPage(): Promise<void> {
    if (this.table !== null && !this.rowsExact) {
      await this.countRows();
    }
    const pages = this.page?.pages ?? 1;
    this.pageIndex = Math.max(0, pages - 1);
    this.scroll.top = 0;
    await this.loadPageOrToast();
  }

  /** Strona z komunikatem o błędzie (np. przekroczony limit czasu przy dalekiej stronie dużej tabeli). */
  private async loadPageOrToast(): Promise<void> {
    try {
      await this.loadPage();
    } catch (error) {
      toast(`Cannot load the page: ${errorText(error)}`);
    }
  }

  /** Liczba wierszy w linii statusu; dla tabeli ze szacunkiem - przycisk liczący dokładnie. */
  private rowsLabel(total: number): HTMLElement {
    const text = `${formatNumber(total)} ${total === 1 ? 'row' : 'rows'}`;
    if (this.table === null || this.rowsExact) {
      return h('span', {}, h('b', {}, formatNumber(total)), total === 1 ? ' row' : ' rows');
    }
    if (this.counting) {
      return h('span', { class: 'rows-counting' }, h('span', { class: 'spinner' }), ` counting… (~${text})`);
    }
    return h('button', { class: 'rows-approx', title: 'Estimate from table statistics - click to count exactly (COUNT(*))', onclick: () => void this.countRows() }, `~${text}`, h('span', { class: 'muted' }, ' approx'));
  }

  /**
   * W trakcie wykonywania aktualizuje tylko czas i liczbę wierszy w pokazanej linii statusu - bez przerysowania, więc
   * animacja paska postępu nie startuje od nowa co odpytanie.
   */
  private updateRunningStatus(): void {
    if (this.runningElapsed) {
      this.runningElapsed.textContent = formatDuration(this.status?.elapsedMs ?? 0);
    }
    this.updateRunningRows();
  }

  /** „rows fetched” tylko w fazie pobierania (licznik > 0); w trakcie wykonywania na serwerze jest 0, więc ukryty. */
  private updateRunningRows(): void {
    const rows = this.status?.rowsFetched ?? 0;
    if (this.runningRows) {
      this.runningRows.textContent = rows > 0 ? `rows fetched: ${formatNumber(rows)}` : '';
      this.runningRows.style.display = rows > 0 ? '' : 'none';
    }
  }

  async cancel(): Promise<void> {
    if (this.status && this.state === 'running') {
      await api.cancelQuery(this.status.queryId);
    }
  }

  async loadPage(): Promise<void> {
    if (!this.resultId) {
      return;
    }
    this.page = await api.getPage(this.resultId, this.pageIndex, this.host.pageSize(), this.sort);
    this.pageIndex = this.page.page;
    // Zaznaczenie dotyczy pokazanej strony - po zmianie strony, sortowania czy rozmiaru Copy nie bierze niewidocznych wierszy.
    this.selected = new Set();
    this.lastClicked = null;
    this.host.changed(this);
  }

  async refreshColumnStates(): Promise<void> {
    if (this.resultId) {
      this.columnStates = await api.columnStates(this.resultId, this.maskOverrides);
      this.host.changed(this);
    }
  }

  release(): void {
    if (this.resultId) {
      void api.releaseResult(this.resultId);
    }
  }

  /** Indeksy wierszy do kopiowania: zaznaczone albo cała bieżąca strona. */
  rowsForCopy(scope: 'selected' | 'page' | 'all'): number[] | null {
    if (scope === 'all') {
      return null;
    }
    if (scope === 'selected' && this.selected.size > 0) {
      const order = this.page?.rowIndexes ?? [];
      return [...this.selected].sort((left, right) => order.indexOf(left) - order.indexOf(right));
    }
    return this.page?.rowIndexes ?? [];
  }

  /** Ikonka stanu na zakładce, w pudełku o stałym rozmiarze - zmiana stanu nie przesuwa zakładki. */
  tabIcon(): HTMLElement {
    return h('span', { class: 'tab-icon' }, this.stateIcon());
  }

  private stateIcon(): HTMLElement {
    switch (this.state) {
      case 'running':
        return h('span', { class: 'spinner' });
      case 'done':
        return h('span', { class: 'icon-ok' }, '✔');
      case 'error':
        return h('span', { class: 'icon-err' }, '✖');
      case 'cancelled':
        return h('span', { class: 'icon-err' }, '■');
      case 'skipped':
        return h('span', { class: 'muted' }, '–');
      default:
        return h('span', { class: 'muted' }, '…');
    }
  }

  /** Sformatowany JSON wyniku EXPLAIN/ANALYZE do skopiowania; `null` dla zwykłego wyniku. */
  planJson(): string | null {
    return this.planResult()?.json ?? null;
  }

  /** Plan z wyniku EXPLAIN/ANALYZE (jeden wiersz z tekstem JSON); `null`, gdy wynik nie jest planem MariaDB. */
  private planResult(): { plan: Plan | null; json: string } | null {
    const resultId = this.resultId;
    const value = this.page?.rows[0]?.[0];
    if (!this.plan || this.state !== 'done' || !resultId || typeof value !== 'string') {
      return null;
    }
    if (this.parsed?.resultId !== resultId) {
      let json = value;
      try {
        json = JSON.stringify(JSON.parse(value), null, 2);
      } catch {
        // Zostaje tekst z serwera.
      }
      this.parsed = { resultId, plan: parsePlan(value, this.plan === 'analyze'), json };
    }
    return this.parsed;
  }

  render(container: HTMLElement): void {
    clear(container);
    this.statusLine = this.renderStatus();
    container.append(this.statusLine);
    const planned = this.planResult();
    if (planned) {
      container.append(planned.plan && this.planView === 'plan' ? renderPlan(planned.plan) : renderJson(planned.json));
      return;
    }
    const outcome = this.stale ?? this.status?.outcome;
    if (this.page && outcome) {
      const candidates = this.stale ? [] : outcome.columns.filter((_, index) => this.columnStates[index]?.state === 'candidate').map((column) => column.name);
      if (candidates.length > 0) {
        // Wartości wyglądają na dane wrażliwe, a żadna reguła ich nie maskuje - decyzja należy do użytkownika.
        container.append(h('div', { class: 'mask-candidates' },
          h('span', {}, '⚠ Possible sensitive data, not masked by any rule: ', h('b', {}, candidates.join(', '))),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn', onclick: () => this.host.configureMasking(this) }, 'Configure…')));
      }
      const table = [this.renderGrid(outcome), this.renderPager()];
      container.append(...(this.stale ? [h('div', { class: 'stale', title: 'Running the query again…' }, ...table)] : table));
      // Po wstawieniu do dokumentu - dopiero wtedy przewinięcie działa.
      const { left, top } = this.scroll;
      this.gridWrap?.scrollTo(left, top);
    } else if ((this.state === 'error' || this.state === 'cancelled') && this.error) {
      container.append(selectableBlock(h('div', { class: 'result-error' }, this.error)));
    }
  }

  private renderStatus(): HTMLElement {
    const status = this.status;
    const outcome = status?.outcome;
    const line = h('div', { class: 'status' });
    if (this.state === 'waiting') {
      line.append(h('span', {}, 'Waiting for previous queries…'));
    } else if (this.state === 'skipped') {
      line.append(h('span', {}, 'Skipped - a previous query failed.'));
    } else if (this.state === 'running') {
      this.runningElapsed = h('b', {}, formatDuration(status?.elapsedMs ?? 0));
      this.runningRows = h('span', {});
      this.updateRunningRows();
      line.append(
        h('span', {}, 'running'),
        h('span', { class: 'progress indeterminate' }, h('i')),
        this.runningElapsed,
        this.runningRows,
      );
    } else if (outcome && this.planResult()) {
      const planned = this.planResult()!;
      const tables = planned.plan?.steps.filter((step) => step.table !== null).length ?? 0;
      const total = planned.plan?.totalMs ?? null;
      const view = (value: 'plan' | 'json', label: string) => h('button', {
        class: this.planView === value ? 'active' : '',
        disabled: value === 'plan' && !planned.plan,
        onclick: () => { this.planView = value; this.host.changed(this); },
      }, label);
      line.append(
        h('span', { class: 'icon-ok' }, '✔'),
        h('span', {}, this.plan === 'analyze' ? 'executed · ' : 'estimated plan · ', h('b', {}, String(tables)), tables === 1 ? ' table' : ' tables',
          total !== null ? ' · ' : '', total !== null ? h('b', {}, formatDuration(Math.round(total))) : null, total !== null ? ' total' : ''),
        h('span', { class: 'segmented' }, view('plan', 'Plan'), view('json', 'JSON')));
    } else if (outcome) {
      line.append(h('span', { class: 'icon-ok' }, '✔'), h('span', {}, h('b', {}, formatDuration(outcome.executionMs)), ' execution · ', h('b', {}, formatDuration(outcome.fetchMs)), ' fetch'));
      if (outcome.resultId) {
        line.append(this.rowsLabel(outcome.totalRows));
        if (outcome.truncated) {
          line.append(h('span', { class: 'error' }, `only the first ${formatNumber(outcome.storedRows)} kept in memory - narrow the query`));
        }
        if (this.page) {
          line.append(h('span', {}, 'page ', h('b', {}, `${this.page.page + 1} / ${this.page.pages}`)));
        }
        if (this.sort.length > 0 && this.page) {
          const names = this.sort.map((key) => `${outcome.columns[key.column]?.name ?? '?'} ${key.descending ? '↓' : '↑'}`);
          line.append(h('span', {}, 'sorted by: ', h('b', {}, names.join(', '))));
        }
        if (this.selected.size > 0) {
          line.append(h('span', {}, 'selected: ', h('b', {}, String(this.selected.size))));
        }
      } else {
        line.append(h('span', {}, 'affected rows: ', h('b', {}, formatNumber(outcome.affectedRows))));
      }
    } else {
      // Treść błędu jest pod linią statusu (render), żeby linia miała stałą wysokość.
      line.append(h('span', { class: 'icon-err' }, this.state === 'cancelled' ? '■ Cancelled' : '✖ Error'));
    }
    if (this.state === 'done' || this.state === 'error' || this.state === 'cancelled') {
      line.append(h('span', { class: 'spacer' }), ...this.host.resultActions(this));
    }
    return line;
  }

  private renderGrid(outcome: QueryOutcome): HTMLElement {
    const page = this.page!;
    const header = h('tr', {}, h('th', {}, ''));
    outcome.columns.forEach((column, index) => {
      const sortIndex = this.sort.findIndex((key) => key.column === index);
      const sortKey = sortIndex >= 0 ? this.sort[sortIndex] : null;
      const state = this.columnStates[index];
      const badgeText = state?.state === 'masked' ? '🔒 masked' : state?.state === 'conditional' ? '🔒 conditional' : state?.state === 'candidate' ? '⚠ not masked' : '🔓';
      const unmasked = state?.state === 'shown' || state?.state === 'candidate';
      const badge = h('span', {
        class: `mask ${state?.state ?? 'shown'}`,
        title: `${state?.reason ?? ''} - click to ${unmasked ? 'mask' : 'show'} this column when copying and in MCP`,
        onclick: (event: Event) => {
          event.stopPropagation();
          if (state) {
            void this.host.toggleColumnRule(column.table, column.name, state);
          }
        },
      }, badgeText);
      header.append(h('th', {
        title: column.table ? `${column.table}.${column.name}` : column.name,
        onclick: (event: MouseEvent) => void this.toggleSort(index, event.ctrlKey || event.shiftKey),
      }, column.name, h('span', { class: 'type' }, column.typeName), sortIcon(sortKey), sortKey && this.sort.length > 1 ? h('span', { class: 'sort-order' }, String(sortIndex + 1)) : null, badge));
    });
    const body = h('tbody');
    page.rows.forEach((row, position) => {
      const rowIndex = page.rowIndexes[position];
      const tr = h('tr', {
        class: this.selected.has(rowIndex) ? 'sel' : '',
        'data-row': rowIndex,
        // Shift+klik zaznacza zakres wierszy - bez rozciągania przy okazji zaznaczenia tekstu.
        onmousedown: (event: MouseEvent) => { if (event.shiftKey) event.preventDefault(); },
        onclick: (event: MouseEvent) => this.select(rowIndex, event.ctrlKey, event.shiftKey),
        ondblclick: (event: MouseEvent) => selectCellText(event.target as HTMLElement),
      }, h('td', { class: 'rn' }, String(page.page * this.host.pageSize() + position + 1)));
      row.forEach((value, column) => {
        const numeric = outcome.columns[column]?.numeric;
        const onContextMenu = (event: MouseEvent): void => this.host.cellMenu(this, event, position, column);
        if (value === null) {
          tr.append(h('td', { class: 'null', oncontextmenu: onContextMenu }, 'NULL'));
        } else {
          const text = typeof value === 'number' ? (numeric ? formatNumber(value) : String(value)) : value;
          tr.append(h('td', { class: numeric ? 'n' : '', title: String(value).length > 60 ? String(value).slice(0, 2000) : null, oncontextmenu: onContextMenu }, text));
        }
      });
      body.append(tr);
    });
    const wrap: HTMLElement = h('div', {
      class: 'grid-wrap',
      onscroll: () => { this.scroll = { left: wrap.scrollLeft, top: wrap.scrollTop }; },
    }, h('table', { class: 'grid' }, h('thead', {}, header), body));
    this.gridWrap = wrap;
    return wrap;
  }

  private renderPager(): HTMLElement {
    const page = this.page!;
    const go = (index: number) => {
      this.pageIndex = Math.max(0, Math.min(index, page.pages - 1));
      this.scroll.top = 0;
      void this.loadPageOrToast();
    };
    const input: HTMLInputElement = h('input', { type: 'number', value: page.page + 1, min: 1, max: page.pages, style: 'width:64px', onchange: (): void => go(Number(input.value) - 1) });
    return h('div', { class: 'pager' },
      h('button', { class: 'btn', onclick: () => go(0), disabled: page.page === 0 }, '⏮'),
      h('button', { class: 'btn', onclick: () => go(page.page - 1), disabled: page.page === 0 }, '◀ Previous'),
      h('span', {}, 'page ', input, ` of ${page.pages}`),
      h('button', { class: 'btn', onclick: () => go(page.page + 1), disabled: page.page + 1 >= page.pages }, 'Next ▶'),
      h('button', { class: 'btn', title: this.table !== null && !this.rowsExact ? 'Last page (counts the rows exactly first)' : 'Last page', onclick: () => void this.goToLastPage(), disabled: page.page + 1 >= page.pages && (this.table === null || this.rowsExact) }, '⏭'),
      h('span', { class: 'spacer' }),
      h('span', { class: 'kbd' }, 'Click a header to sort (Ctrl - multiple columns) · click a row to select (Ctrl, Shift)'));
  }

  private async toggleSort(column: number, multiple: boolean): Promise<void> {
    const existing = this.sort.find((key) => key.column === column);
    const next: SortKey | null = !existing ? { column, descending: false } : !existing.descending ? { column, descending: true } : null;
    if (multiple) {
      this.sort = this.sort.filter((key) => key.column !== column);
      if (next) {
        this.sort.push(next);
      }
    } else {
      this.sort = next ? [next] : [];
    }
    this.pageIndex = 0;
    this.scroll.top = 0;
    await this.loadPageOrToast();
  }

  private select(rowIndex: number, toggle: boolean, range: boolean): void {
    const order = this.page?.rowIndexes ?? [];
    if (range && this.lastClicked !== null && order.includes(this.lastClicked)) {
      const [start, end] = [order.indexOf(this.lastClicked), order.indexOf(rowIndex)].sort((left, right) => left - right);
      order.slice(start, end + 1).forEach((index) => this.selected.add(index));
    } else if (toggle) {
      if (this.selected.has(rowIndex)) {
        this.selected.delete(rowIndex);
      } else {
        this.selected.add(rowIndex);
      }
    } else {
      this.selected = new Set([rowIndex]);
    }
    this.lastClicked = rowIndex;
    // Bez przerysowania tabeli (zaznaczenie tekstu dwuklikiem i przewinięcie zostają): klasy wierszy i linia statusu.
    this.gridWrap?.querySelectorAll<HTMLElement>('tr[data-row]').forEach((row) => {
      row.classList.toggle('sel', this.selected.has(Number(row.dataset.row)));
    });
    const status = this.renderStatus();
    this.statusLine?.replaceWith(status);
    this.statusLine = status;
  }
}

/** Dwuklik w komórce zaznacza całą jej wartość (przeglądarka zaznaczyłaby tylko słowo). */
function selectCellText(target: HTMLElement): void {
  const cell = target.closest('td');
  if (!cell || cell.classList.contains('rn')) {
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(cell);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}
