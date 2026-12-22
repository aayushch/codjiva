import { describe, expect, it } from 'vitest';
import { blocksOf } from './diff';
import { findInDiff } from './diff-find';
import { FIND_LIMIT } from './find';

// Two versions with one change: lines 2 and 3 of the old version became
// lines 2 and 3 of the new version.
const oldLines = ['price top', 'old price a', 'old price b', 'price end'];
const newLines = ['price top', 'new price a', 'new price b', 'price end'];
const hunk = { oldStart: 2, oldLines: 2, newStart: 2, newLines: 2 };
const blocks = blocksOf([hunk], 4, 4);

const search = (query: string, matchCase = false, split = false) =>
  findInDiff(blocks, oldLines, newLines, query, matchCase, split);
const places = (query: string, split: boolean) =>
  search(query, false, split).map(
    (match) => `${match.fromNew ? 'new' : 'old'} ${match.line}`,
  );

describe('findInDiff', () => {
  it('lists removed lines before added lines in one column', () => {
    expect(places('price', false)).toEqual([
      'new 1',
      'old 2',
      'old 3',
      'new 2',
      'new 3',
      'new 4',
    ]);
  });
  it('goes row by row in two columns', () => {
    expect(places('price', true)).toEqual([
      'new 1',
      'old 2',
      'new 2',
      'old 3',
      'new 3',
      'new 4',
    ]);
  });
  it('gives the columns of a place', () => {
    expect(search('old')[0]).toEqual({
      fromNew: false,
      line: 2,
      start: 0,
      end: 3,
    });
  });
  it('tells capital letters from small ones only when asked to', () => {
    expect(search('PRICE')).toHaveLength(6);
    expect(search('PRICE', true)).toHaveLength(0);
  });
  it('reads the query as plain text and finds nothing for an empty one', () => {
    expect(search('pr.ce')).toHaveLength(0);
    expect(search('')).toHaveLength(0);
  });
  it('stops at the limit', () => {
    const lines = Array.from({ length: 400 }, () => 'a'.repeat(100));
    const same = blocksOf([], 400, 400);
    const found = findInDiff(same, lines, lines, 'a', false, false);
    expect(found).toHaveLength(FIND_LIMIT);
  });
});
