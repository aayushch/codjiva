import { describe, expect, it } from 'vitest';
import type { TextHit } from './ipc';
import {
  globList,
  hitParts,
  hitsByFile,
  LEAD_SHOWN,
  searchSeed,
  searchSummary,
} from './search';

const hit = (
  path: string,
  line: number,
  text: string,
  column: number,
  length: number,
): TextHit => ({
  path,
  line,
  column,
  endColumn: column + length,
  text,
  textColumn: column,
});

describe('hitsByFile', () => {
  it('groups the matches by file and keeps the order of the search', () => {
    const hits = [
      hit('docs/notes.md', 1, 'the total', 4, 5),
      hit('orders/total.go', 3, 'func Total() int {', 5, 5),
      hit('docs/notes.md', 2, 'total again', 0, 5),
    ];
    expect(
      hitsByFile(hits).map((file) => [
        file.path,
        file.hits.map((one) => one.line),
      ]),
    ).toEqual([
      ['docs/notes.md', [1, 2]],
      ['orders/total.go', [3]],
    ]);
  });
});

describe('hitParts', () => {
  it('cuts the line around the match and drops the leading spaces', () => {
    expect(hitParts(hit('a.go', 4, '\tsum := 0', 1, 3))).toEqual({
      before: '',
      match: 'sum',
      after: ' := 0',
    });
  });

  it('keeps only the end of a long part in front of the match', () => {
    const lead = 'x'.repeat(40);
    const parts = hitParts(hit('a.go', 1, `${lead}needle after`, 40, 6));
    expect(parts.before).toBe('…' + 'x'.repeat(LEAD_SHOWN));
    expect(parts.match).toBe('needle');
    expect(parts.after).toBe(' after');
  });

  it('reads the place of the match in a line that was cut', () => {
    // The core sent the line from character 960 on, so the match that is
    // at column 1000 of the line is at column 40 of the text.
    const cut: TextHit = {
      path: 'gen/long.txt',
      line: 1,
      column: 1000,
      endColumn: 1006,
      text: 'a'.repeat(40) + 'needle' + 'b'.repeat(20),
      textColumn: 40,
    };
    expect(hitParts(cut).match).toBe('needle');
  });
});

describe('searchSummary', () => {
  it('counts the results and the files', () => {
    expect(searchSummary(0, 0, false)).toBe('No results.');
    expect(searchSummary(1, 1, false)).toBe('1 result in 1 file.');
    expect(searchSummary(12, 3, false)).toBe('12 results in 3 files.');
  });

  it('says so when the search stopped at its limit', () => {
    expect(searchSummary(2000, 14, true)).toBe(
      'The first 2000 results in 14 files. There are more.',
    );
  });
});

describe('searchSeed', () => {
  it('takes a selection that is a part of one line', () => {
    expect(searchSeed('  maxBatch ')).toBe('maxBatch');
  });

  it('takes nothing from a selection of several lines or a long one', () => {
    expect(searchSeed('one\ntwo')).toBe('');
    expect(searchSeed('x'.repeat(201))).toBe('');
    expect(searchSeed('   ')).toBe('');
  });
});

describe('globList', () => {
  it('splits the patterns at the commas and leaves out the spaces', () => {
    expect(globList('*.go, docs ,web/src')).toEqual([
      '*.go',
      'docs',
      'web/src',
    ]);
  });

  it('keeps a comma that is inside braces', () => {
    expect(globList('*.{go,rs}, docs')).toEqual(['*.{go,rs}', 'docs']);
  });

  it('leaves out a pattern with nothing in it', () => {
    expect(globList('')).toEqual([]);
    expect(globList(' , *.go,')).toEqual(['*.go']);
  });
});
