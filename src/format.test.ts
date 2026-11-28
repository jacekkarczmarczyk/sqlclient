import { describe, expect, it } from 'vitest';
import { formatSql } from './format';

describe('formatSql', () => {
  it('formats a query with upper-case keywords and indentation', () => {
    expect(formatSql('select a, b from t where a = 1 and b in (select x from y)')).toBe(
      'SELECT\n  a,\n  b\nFROM\n  t\nWHERE\n  a = 1\n  AND b IN (\n    SELECT\n      x\n    FROM\n      y\n  )',
    );
  });

  it('keeps several queries separated by an empty line', () => {
    expect(formatSql('select 1; select 2;')).toBe('SELECT\n  1;\n\nSELECT\n  2;');
  });

  it('upper-cases function names', () => {
    expect(formatSql('select count(*), curdate() from t')).toBe('SELECT\n  COUNT(*),\n  CURDATE()\nFROM\n  t');
  });

  it('keeps string literals unchanged', () => {
    expect(formatSql("select 'select from where'")).toBe("SELECT\n  'select from where'");
  });
});
