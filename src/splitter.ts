/** Zapytanie wydzielone z tekstu edytora; `from` i `to` to pozycje w tekście (bez średnika). */
export interface Statement {
  sql: string;
  from: number;
  to: number;
}

/**
 * Dzieli tekst na zapytania po średnikach, z pominięciem średników w literałach, identyfikatorach w odwrotnych
 * apostrofach i komentarzach. Zapytania puste albo z samymi komentarzami są pomijane.
 */
export function splitStatements(text: string, offset = 0): Statement[] {
  const statements: Statement[] = [];
  let start = 0;
  let index = 0;
  let hasCode = false;

  const push = (end: number): void => {
    const raw = text.slice(start, end);
    if (hasCode) {
      const leading = raw.length - raw.trimStart().length;
      const trimmed = raw.trim();
      statements.push({ sql: trimmed, from: offset + start + leading, to: offset + start + leading + trimmed.length });
    }
    hasCode = false;
  };

  while (index < text.length) {
    const current = text[index];
    const next = text[index + 1];
    if ((current === '-' && next === '-') || current === '#') {
      while (index < text.length && text[index] !== '\n') {
        index++;
      }
      continue;
    }
    if (current === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
      continue;
    }
    if (current === '\'' || current === '"' || current === '`') {
      hasCode = true;
      index++;
      while (index < text.length) {
        if (text[index] === '\\' && current !== '`') {
          index += 2;
          continue;
        }
        if (text[index] === current) {
          if (text[index + 1] === current) {
            index += 2;
            continue;
          }
          break;
        }
        index++;
      }
      index++;
      continue;
    }
    if (current === ';') {
      push(index);
      start = index + 1;
      index++;
      continue;
    }
    if (!/\s/.test(current)) {
      hasCode = true;
    }
    index++;
  }
  push(text.length);

  return statements;
}

/** Zapytanie, w którym (albo tuż za którym) stoi kursor; gdy kursor jest między zapytaniami - najbliższe poprzednie. */
export function statementAt(text: string, position: number): Statement | null {
  const statements = splitStatements(text);
  if (statements.length === 0) {
    return null;
  }
  const containing = statements.find((statement) => position >= statement.from && position <= statement.to + 1);
  if (containing) {
    return containing;
  }
  const before = statements.filter((statement) => statement.to < position);
  return before.length > 0 ? before[before.length - 1] : statements[0];
}
