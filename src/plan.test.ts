import { describe, expect, it } from 'vitest';
import { parsePlan } from './plan';

/** Plan w kształcie MariaDB `ANALYZE FORMAT=JSON` (zapytanie z JOIN, GROUP BY i ORDER BY po innej kolumnie). */
const ANALYZE_JSON = JSON.stringify({
  query_block: {
    select_id: 1,
    r_loops: 1,
    r_total_time_ms: 1840.2,
    filesort: {
      sort_key: 'o.created_at desc',
      r_loops: 1,
      r_total_time_ms: 212.5,
      r_output_rows: 412,
      temporary_table: {
        nested_loop: [
          { table: { table_name: 'c', access_type: 'ALL', possible_keys: ['PRIMARY'], r_loops: 1, rows: 48210, r_rows: 51377, r_table_time_ms: 1200.1, r_other_time_ms: 110, filtered: 100, r_filtered: 10, attached_condition: "c.country = 'PL'" } },
          { table: { table_name: 'o', access_type: 'ref', key: 'idx_customer', r_loops: 5120, rows: 4, r_rows: 37, r_table_time_ms: 250, r_other_time_ms: 30, filtered: 100, r_filtered: 100 } },
          { table: { table_name: 'i', access_type: 'ref', key: 'idx_order', rows: 3, r_rows: 3, r_table_time_ms: 38, filtered: 100, r_filtered: 100 } },
        ],
      },
    },
  },
});

describe('parsePlan', () => {
  it('flattens the plan tree into steps with depth', () => {
    const plan = parsePlan(ANALYZE_JSON, true)!;
    expect(plan.steps.map((step) => [step.depth, step.table ?? step.kind])).toEqual([
      [0, 'Query block'], [1, 'Filesort'], [2, 'Temporary table'], [3, 'c'], [3, 'o'], [3, 'i'],
    ]);
    expect(plan.totalMs).toBe(1840.2);
  });

  it('reads estimated and real values of a table step', () => {
    const customers = parsePlan(ANALYZE_JSON, true)!.steps.find((step) => step.table === 'c')!;
    expect(customers).toMatchObject({ accessType: 'ALL', rows: 48210, realRows: 51377, realFiltered: 10, timeMs: 1310.1, condition: "c.country = 'PL'" });
  });

  it('finds the full scan, the wrong estimate, the extra sorting and the index lookups', () => {
    const findings = parsePlan(ANALYZE_JSON, true)!.findings;
    expect(findings.map((finding) => [finding.level, finding.title])).toEqual([
      ['bad', '71% of the time: full scan of c'],
      ['warn', 'Estimate off on o'],
      ['warn', 'Filesort + Temporary table'],
      ['good', 'Index lookups'],
    ]);
  });

  it('works for EXPLAIN without real values', () => {
    const plan = parsePlan(JSON.stringify({ query_block: { select_id: 1, table: { table_name: 't', access_type: 'ALL', rows: 5000, filtered: 100 } } }), false)!;
    expect(plan.steps.map((step) => step.table ?? step.kind)).toEqual(['Query block', 't']);
    expect(plan.findings.map((finding) => finding.title)).toEqual(['full scan of t']);
  });

  it('walks unions, derived tables, window functions and subquery caches', () => {
    const json = JSON.stringify({
      query_block: {
        union_result: {
          table_name: '<union1,16>',
          access_type: 'ALL',
          query_specifications: [
            {
              query_block: {
                select_id: 1,
                nested_loop: [{
                  table: {
                    table_name: '<derived15>', access_type: 'ALL', rows: 454, filtered: 100,
                    materialized: { query_block: { select_id: 15, window_functions_computation: { sorts: [{ filesort: { sort_key: 'p.year_income desc' } }], temporary_table: { nested_loop: [{ table: { table_name: 'c', access_type: 'ref', key: 'office_id_3', rows: 227 } }] } } } },
                  },
                }],
              },
            },
            { query_block: { select_id: 16, operation: 'UNION', table: { message: 'No tables used' }, subqueries: [{ subquery_cache: { state: 'uninitialized', query_block: { select_id: 18, nested_loop: [{ table: { table_name: 'cp', access_type: 'ref', key: 'company_id', rows: 1 } }] } } }] } },
          ],
        },
      },
    });
    const steps = parsePlan(json, false)!.steps;
    expect(steps.map((step) => `${step.depth}:${step.table ?? `${step.kind}${step.detail ? ` (${step.detail})` : ''}`}`)).toEqual([
      '0:Query block',
      '1:Union result (<union1,16>)',
      '2:Query block (select #1)',
      '3:<derived15>',
      '4:Materialized subquery',
      '5:Query block (select #15)',
      '6:Window functions',
      '7:Filesort (p.year_income desc)',
      '7:Temporary table',
      '8:c',
      '2:Query block (select #16 · UNION)',
      '3:Subqueries',
      '4:Subquery cache',
      '5:Query block (select #18)',
      '6:cp',
    ]);
  });

  it('returns null for text that is not a MariaDB plan', () => {
    expect(parsePlan('not json', false)).toBeNull();
    expect(parsePlan('{"id": 1}', false)).toBeNull();
  });
});
