import { describe, expect, it } from 'vitest';
import { locateSyntaxError } from './sqlError';

const message = (near: string, line: number) =>
  `ERROR 1064 (42000): You have an error in your SQL syntax; check the manual that corresponds to your MariaDB server version for the right syntax to use near '${near}' at line ${line}`;

describe('locateSyntaxError', () => {
  it('marks the first token of the fragment on the reported line', () => {
    const statement = 'SELECT a\nFROMM orders\nWHERE a = 1';
    expect(locateSyntaxError(message('FROMM orders\nWHERE a = 1', 2), statement, 100)).toEqual({ from: 109, to: 114 });
  });

  it('searches from the reported line, not from the start of the query', () => {
    const statement = 'SELECT x\nFROM t WHERE x = 1';
    const range = locateSyntaxError(message('x = 1', 2), statement, 0);
    expect(range).toEqual({ from: 22, to: 23 });
  });

  it('marks the end of the query for an empty fragment', () => {
    expect(locateSyntaxError(message('', 1), 'SELECT * FROM ', 10)).toEqual({ from: 22, to: 23 });
  });

  it('marks the whole line when the fragment is not found', () => {
    expect(locateSyntaxError(message('zzz', 2), 'SELECT 1\nFROM t', 0)).toEqual({ from: 9, to: 15 });
  });

  it('returns null for other errors', () => {
    expect(locateSyntaxError("Table 'x.y' doesn't exist", 'SELECT 1', 0)).toBeNull();
  });
});
