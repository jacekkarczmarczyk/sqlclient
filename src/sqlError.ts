/** Zakres w tekście edytora. */
export interface TextRange {
  from: number;
  to: number;
}

const SYNTAX_ERROR = /near '([\s\S]*)' at line (\d+)/;

/**
 * Miejsce błędu składni MariaDB/MySQL („… near '<fragment>' at line <n>”) w tekście edytora.
 * `statementFrom` - początek zapytania w edytorze, `statement` - jego tekst (linie liczone od początku zapytania).
 * Fragment z komunikatu bywa ucięty, więc szukany jest jego początek; pusty fragment oznacza koniec zapytania.
 */
export function locateSyntaxError(message: string, statement: string, statementFrom: number): TextRange | null {
  const match = SYNTAX_ERROR.exec(message);
  if (!match) {
    return null;
  }
  const fragment = match[1];
  const lineNumber = Number(match[2]);
  const lines = statement.split('\n');
  if (lineNumber < 1 || lineNumber > lines.length) {
    return null;
  }
  const lineStart = lines.slice(0, lineNumber - 1).reduce((sum, line) => sum + line.length + 1, 0);
  if (fragment === '') {
    const end = statement.trimEnd().length;
    return { from: statementFrom + Math.max(0, end - 1), to: statementFrom + end };
  }
  const probe = fragment.split('\n')[0].slice(0, 40);
  const index = statement.indexOf(probe, lineStart);
  if (index === -1) {
    const lineEnd = lineStart + lines[lineNumber - 1].length;
    return { from: statementFrom + lineStart, to: statementFrom + lineEnd };
  }
  const firstToken = /^\S+/.exec(probe)?.[0] ?? probe;
  return { from: statementFrom + index, to: statementFrom + index + firstToken.length };
}
