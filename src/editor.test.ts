import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { InlineResult, inlineResultsEffect, inlineResultsField } from './editor';

const TEXT = 'SELECT 1;\nSELECT 2;\nSELECT 3;';

function result(from: number, to: number, value: string): InlineResult {
  return { from, to, label: 'x', value };
}

function withResults(results: InlineResult[]): EditorState {
  const state = EditorState.create({ doc: TEXT, extensions: [inlineResultsField] });
  return state.update({ effects: inlineResultsEffect.of({ ranges: [], results }) }).state;
}

describe('inlineResultsField', () => {
  it('replaces only results of the queries being run', () => {
    let state = withResults([result(0, 8, '1'), result(10, 18, '2')]);
    state = state.update({ effects: inlineResultsEffect.of({ ranges: [{ from: 10, to: 18 }], results: [result(10, 18, 'new')] }) }).state;
    expect(state.field(inlineResultsField).map((item) => item.value)).toEqual(['1', 'new']);
  });

  it('moves results with edits before them', () => {
    let state = withResults([result(10, 18, '2')]);
    state = state.update({ changes: { from: 0, insert: '-- x\n' } }).state;
    expect(state.field(inlineResultsField)[0]).toMatchObject({ from: 15, to: 23 });
  });

  it('drops the result of a deleted query', () => {
    let state = withResults([result(0, 8, '1'), result(10, 18, '2')]);
    state = state.update({ changes: { from: 0, to: 9 } }).state;
    expect(state.field(inlineResultsField).map((item) => item.value)).toEqual(['2']);
  });
});
