import { describe, expect, it } from 'vitest';
import { isEmptyFilter, matchesColumn, matchesTable, matchRanges, parseSchemaFilter } from './schemaFilter';

describe('parseSchemaFilter', () => {
  it('treats a plain word as a table name fragment', () => {
    expect(parseSchemaFilter('Users')).toEqual({ tables: ['users'], columns: [], types: [], columnMode: false });
  });

  it('reads .foo as a column name in any table', () => {
    expect(parseSchemaFilter('.foo')).toEqual({ tables: [], columns: ['foo'], types: [], columnMode: true });
  });

  it('reads table.foo as a column in matching tables', () => {
    expect(parseSchemaFilter('table.foo')).toEqual({ tables: ['table'], columns: ['foo'], types: [], columnMode: true });
  });

  it('reads table. as all columns of matching tables', () => {
    expect(parseSchemaFilter('table.')).toEqual({ tables: ['table'], columns: [], types: [], columnMode: true });
  });

  it('reads :json as a column type', () => {
    expect(parseSchemaFilter(':json')).toEqual({ tables: [], columns: [], types: ['json'], columnMode: true });
  });

  it('combines tokens with AND', () => {
    expect(parseSchemaFilter('table :char')).toEqual({ tables: ['table'], columns: [], types: ['char'], columnMode: true });
    expect(parseSchemaFilter('.foo  :INT')).toEqual({ tables: [], columns: ['foo'], types: ['int'], columnMode: true });
  });

  it('accepts a type glued to another token', () => {
    expect(parseSchemaFilter('orders.id:int')).toEqual({ tables: ['orders'], columns: ['id'], types: ['int'], columnMode: true });
  });

  it('is empty for blank text', () => {
    expect(isEmptyFilter(parseSchemaFilter('   '))).toBe(true);
    expect(isEmptyFilter(parseSchemaFilter('.'))).toBe(false);
  });
});

describe('matching', () => {
  it('matches table name fragments anywhere', () => {
    const filter = parseSchemaFilter('table.foo');
    expect(matchesTable(filter, 'table_x')).toBe(true);
    expect(matchesTable(filter, 'x_table')).toBe(true);
    expect(matchesTable(filter, 'orders')).toBe(false);
  });

  it('matches columns by name and type fragments', () => {
    const filter = parseSchemaFilter('.foo :int');
    expect(matchesColumn(filter, { name: 'boo_foo', type: 'bigint(20) unsigned' })).toBe(true);
    expect(matchesColumn(filter, { name: 'foobar', type: 'varchar(255)' })).toBe(false);
    expect(matchesColumn(filter, { name: 'id', type: 'int(11)' })).toBe(false);
  });

  it('matches every column for table. without a column fragment', () => {
    expect(matchesColumn(parseSchemaFilter('users.'), { name: 'anything', type: 'text' })).toBe(true);
  });
});

describe('matchRanges', () => {
  it('returns sorted, merged ranges of all occurrences', () => {
    expect(matchRanges('foo_bar_foo', ['foo'])).toEqual([[0, 3], [8, 11]]);
    expect(matchRanges('abcdef', ['bcd', 'cde'])).toEqual([[1, 5]]);
    expect(matchRanges('Email', ['mail'])).toEqual([[1, 5]]);
    expect(matchRanges('id', [])).toEqual([]);
  });
});
