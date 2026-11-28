/**
 * Filtr panelu schematu. Tokeny oddzielone spacją, łączone przez AND, bez względu na wielkość liter, każdy to fragment:
 * `foo` - nazwa tabeli, `.foo` - nazwa kolumny, `table.foo` - kolumna w tabeli, `table.` - wszystkie kolumny tabeli,
 * `:json` - typ kolumny (można dokleić do innego tokenu: `.id:int`).
 */
export interface SchemaFilter {
  tables: string[];
  columns: string[];
  types: string[];
  /** Szukanie kolumn (w filtrze jest `.` albo `:`) - panel pokazuje pasujące kolumny, nie same tabele. */
  columnMode: boolean;
}

export function parseSchemaFilter(text: string): SchemaFilter {
  const filter: SchemaFilter = { tables: [], columns: [], types: [], columnMode: false };
  for (const token of text.toLowerCase().split(/\s+/).filter(Boolean)) {
    const [main, ...types] = token.split(':');
    if (types.length > 0) {
      filter.columnMode = true;
      filter.types.push(...types.filter(Boolean));
    }
    const dot = main.indexOf('.');
    if (dot >= 0) {
      filter.columnMode = true;
      const table = main.slice(0, dot);
      const column = main.slice(dot + 1);
      if (table) {
        filter.tables.push(table);
      }
      if (column) {
        filter.columns.push(column);
      }
    } else if (main) {
      filter.tables.push(main);
    }
  }
  return filter;
}

export function isEmptyFilter(filter: SchemaFilter): boolean {
  return !filter.columnMode && filter.tables.length === 0;
}

const includesAll = (value: string, fragments: string[]): boolean => {
  const lower = value.toLowerCase();
  return fragments.every((fragment) => lower.includes(fragment));
};

export function matchesTable(filter: SchemaFilter, table: string): boolean {
  return includesAll(table, filter.tables);
}

export function matchesColumn(filter: SchemaFilter, column: { name: string; type: string }): boolean {
  return includesAll(column.name, filter.columns) && includesAll(column.type, filter.types);
}

/** Zakresy [od, do) wszystkich wystąpień fragmentów w tekście, posortowane i scalone - do podświetlenia. */
export function matchRanges(value: string, fragments: string[]): [number, number][] {
  const lower = value.toLowerCase();
  const ranges: [number, number][] = [];
  for (const fragment of fragments) {
    for (let index = lower.indexOf(fragment); index >= 0; index = lower.indexOf(fragment, index + 1)) {
      ranges.push([index, index + fragment.length]);
    }
  }
  ranges.sort((left, right) => left[0] - right[0]);
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push([range[0], range[1]]);
    }
  }
  return merged;
}
