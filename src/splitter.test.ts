import { describe, expect, it } from 'vitest';
import { splitStatements, statementAt } from './splitter';

describe('splitStatements', () => {
  it('splits on semicolons outside strings and comments', () => {
    const text = "SELECT 'a;b';\n-- x; y\nSELECT `c;d` FROM t /* ; */;\n\nUPDATE t SET a = \"x;\"";
    expect(splitStatements(text).map((statement) => statement.sql)).toEqual([
      "SELECT 'a;b'",
      '-- x; y\nSELECT `c;d` FROM t /* ; */',
      'UPDATE t SET a = "x;"',
    ]);
  });

  it('skips empty and comment-only statements', () => {
    expect(splitStatements(';;\n-- only comment\n;').length).toBe(0);
  });

  it('returns positions within the original text', () => {
    const text = '  SELECT 1;  SELECT 2  ';
    const statements = splitStatements(text, 100);
    expect(statements.map((statement) => [statement.from, statement.to])).toEqual([[102, 110], [113, 121]]);
  });

  it('handles escaped quotes', () => {
    expect(splitStatements("SELECT 'it''s; ok', 'a\\';b'; SELECT 2").length).toBe(2);
  });
});

describe('statementAt', () => {
  const text = 'SELECT 1;\n\nSELECT 2;\nSELECT 3';

  it('finds the statement under the cursor', () => {
    expect(statementAt(text, 13)?.sql).toBe('SELECT 2');
  });

  it('takes the statement right before the cursor after its semicolon', () => {
    expect(statementAt(text, 9)?.sql).toBe('SELECT 1');
  });

  it('returns null for empty text', () => {
    expect(statementAt('  ', 0)).toBeNull();
  });
});
