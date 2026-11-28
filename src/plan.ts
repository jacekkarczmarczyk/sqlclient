/**
 * Plan zapytania z MariaDB `EXPLAIN FORMAT=JSON` / `ANALYZE FORMAT=JSON`: spłaszczone drzewo kroków (tabele
 * i operacje) z wartościami szacowanymi i - przy ANALYZE - rzeczywistymi, oraz wnioski do panelu „Findings”.
 */

/** Krok planu: tabela (`table` ustawione) albo operacja (filesort, tabela tymczasowa, podzapytanie…). */
export interface PlanStep {
  depth: number;
  /** Nazwa operacji albo `table` dla kroku z tabelą. */
  kind: string;
  table: string | null;
  accessType: string | null;
  key: string | null;
  rows: number | null;
  realRows: number | null;
  filtered: number | null;
  realFiltered: number | null;
  timeMs: number | null;
  condition: string | null;
  /** Informacje dodatkowe operacji (np. klucz sortowania). */
  detail: string | null;
}

export type FindingLevel = 'bad' | 'warn' | 'good';

export interface Finding {
  level: FindingLevel;
  title: string;
  text: string;
}

export interface Plan {
  analyzed: boolean;
  steps: PlanStep[];
  totalMs: number | null;
  findings: Finding[];
}

/** Szacunek różny od rzeczywistości co najmniej tyle razy jest oznaczany. */
export const ESTIMATE_OFF_FACTOR = 5;
/** Pełny skan tabeli od tylu (szacowanych albo rzeczywistych) wierszy jest wnioskiem „bad”. */
const FULL_SCAN_ROWS = 1000;
/** Tyle różnych wyszukiwań po indeksie wymienia wniosek „Index lookups”. */
const INDEX_LOOKUPS_SHOWN = 8;

/** Operacje, które pokazujemy jako osobny krok (z dziećmi pod spodem). */
const OPERATIONS: Record<string, string> = {
  query_block: 'Query block',
  filesort: 'Filesort',
  temporary_table: 'Temporary table',
  'block-nl-join': 'Block nested loop join',
  duplicates_removal: 'Duplicates removal',
  read_sorted_file: 'Read sorted file',
  materialized: 'Materialized subquery',
  subqueries: 'Subqueries',
  subquery_cache: 'Subquery cache',
  union_result: 'Union result',
  recursive_union: 'Recursive union',
  window_functions_computation: 'Window functions',
  having_condition: 'HAVING',
};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function number(value: Json | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function text(value: Json | undefined): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === 'string').join(', ') || null;
  }
  return null;
}

/** Czas kroku z tabelą: nowsze MariaDB podają `r_total_time_ms`, starsze `r_table_time_ms` + `r_other_time_ms`. */
function tableTime(table: JsonObject): number | null {
  const total = number(table.r_total_time_ms);
  if (total !== null) {
    return total;
  }
  const own = number(table.r_table_time_ms);
  const other = number(table.r_other_time_ms);
  return own === null && other === null ? null : (own ?? 0) + (other ?? 0);
}

function emptyStep(depth: number, kind: string): PlanStep {
  return { depth, kind, table: null, accessType: null, key: null, rows: null, realRows: null, filtered: null, realFiltered: null, timeMs: null, condition: null, detail: null };
}

/** Węzeł planu: tablica - każdy element; obiekt z `table_name` - krok z tabelą i jej dzieci pod nią; inny obiekt - jego dzieci. */
function walk(value: Json, depth: number, steps: PlanStep[]): void {
  if (Array.isArray(value)) {
    value.forEach((item) => walk(item, depth, steps));
    return;
  }
  if (!isObject(value)) {
    return;
  }
  if (typeof value.table_name === 'string') {
    steps.push({
      ...emptyStep(depth, 'table'),
      table: value.table_name,
      accessType: text(value.access_type),
      key: text(value.key),
      rows: number(value.rows),
      realRows: number(value.r_rows),
      filtered: number(value.filtered),
      realFiltered: number(value.r_filtered),
      timeMs: tableTime(value),
      condition: text(value.attached_condition),
    });
    // Tabela pochodna / zmaterializowana i podzapytania - pod tabelą.
    walkChildren(value, depth + 1, steps);
    return;
  }
  walkChildren(value, depth, steps);
}

/** Dzieci obiektu planu (bez traktowania samego obiektu jako tabeli - np. `union_result` ma własne `table_name`). */
function walkChildren(value: JsonObject, depth: number, steps: PlanStep[]): void {
  for (const [key, child] of Object.entries(value)) {
    if (key in OPERATIONS) {
      walkOperation(key, child, depth, steps);
    } else if (isObject(child) || Array.isArray(child)) {
      walk(child, depth, steps);
    }
  }
}

/** Opis operacji: klucz sortowania, numer SELECT-a (z rodzajem, np. UNION) albo tabela wyniku unii. */
function operationDetail(value: JsonObject): string | null {
  const select = number(value.select_id) === null ? null : `select #${String(value.select_id)}${typeof value.operation === 'string' ? ` · ${value.operation}` : ''}`;
  return text(value.sort_key) ?? select ?? text(value.table_name);
}

function walkOperation(key: string, value: Json, depth: number, steps: PlanStep[]): void {
  if (key === 'having_condition') {
    steps.push({ ...emptyStep(depth, OPERATIONS[key]), condition: text(value) });
    return;
  }
  const step = emptyStep(depth, OPERATIONS[key]);
  if (isObject(value)) {
    step.timeMs = number(value.r_total_time_ms);
    step.detail = operationDetail(value);
    step.realRows = number(value.r_output_rows) ?? number(value.r_rows);
    step.condition = text(value.attached_condition);
  }
  steps.push(step);
  if (isObject(value)) {
    walkChildren(value, depth + 1, steps);
  } else {
    walk(value, depth + 1, steps);
  }
}

function formatCount(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function findings(steps: PlanStep[], totalMs: number | null): Finding[] {
  const result: Finding[] = [];
  for (const step of steps.filter((candidate) => candidate.table !== null && candidate.accessType === 'ALL')) {
    const read = step.realRows ?? step.rows ?? 0;
    if (read >= FULL_SCAN_ROWS) {
      const share = totalMs && step.timeMs !== null ? `${Math.round((step.timeMs / totalMs) * 100)}% of the time: ` : '';
      const kept = step.realFiltered ?? step.filtered;
      result.push({
        level: 'bad',
        title: `${share}full scan of ${step.table}`,
        text: `~${formatCount(read)} rows read${kept !== null && kept < 100 ? `, ~${Math.round(kept)}% kept` : ''}.${step.condition ? ` Condition: ${step.condition}` : ''}`,
      });
    }
  }
  for (const step of steps.filter((candidate) => candidate.table !== null && candidate.rows && candidate.realRows !== null)) {
    const ratio = step.realRows! / step.rows!;
    if (ratio >= ESTIMATE_OFF_FACTOR || (step.realRows! > 0 && ratio <= 1 / ESTIMATE_OFF_FACTOR)) {
      result.push({
        level: 'warn',
        title: `Estimate off on ${step.table}`,
        text: `${formatCount(step.rows!)} rows expected, ${formatCount(step.realRows!)} read. Table statistics may be stale.`,
      });
    }
  }
  const extra = steps.filter((step) => step.kind === OPERATIONS.filesort || step.kind === OPERATIONS.temporary_table);
  if (extra.length > 0) {
    result.push({ level: 'warn', title: extra.map((step) => step.kind).join(' + '), text: 'Extra work after reading the rows (sorting or grouping in a temporary table).' });
  }
  const indexed = [...new Set(steps
    .filter((step) => step.table !== null && step.key && step.accessType !== 'ALL')
    .map((step) => `${step.table} (${step.key})`))];
  if (indexed.length > 0) {
    const shown = indexed.slice(0, INDEX_LOOKUPS_SHOWN);
    result.push({ level: 'good', title: 'Index lookups', text: `${shown.join(', ')}${indexed.length > shown.length ? ` and ${indexed.length - shown.length} more` : ''}` });
  }
  return result;
}

/** Plan z tekstu JSON zwróconego przez EXPLAIN/ANALYZE FORMAT=JSON; `null`, gdy to nie jest plan MariaDB. */
export function parsePlan(json: string, analyzed: boolean): Plan | null {
  let root: Json;
  try {
    root = JSON.parse(json) as Json;
  } catch {
    return null;
  }
  if (!isObject(root) || !isObject(root.query_block)) {
    return null;
  }
  const steps: PlanStep[] = [];
  walk(root, 0, steps);
  const totalMs = number(root.query_block.r_total_time_ms);
  return { analyzed, steps, totalMs, findings: findings(steps, totalMs) };
}
