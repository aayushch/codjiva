import { describe, expect, it } from 'vitest';
import {
  FIND_LIMIT,
  findCount,
  findMatches,
  firstMatchFrom,
  matchFromLine,
} from './find';

const lines = ['func Add(a int) int {', '\treturn add(a) + ADD', '}', 'a.b(c)'];

describe('findMatches', () => {
  it('finds every place in the order of the file, whatever the case', () => {
    expect(findMatches(lines, 'add', false)).toEqual([
      { line: 1, column: 5, endColumn: 8 },
      { line: 2, column: 8, endColumn: 11 },
      { line: 2, column: 17, endColumn: 20 },
    ]);
  });

  it('tells capital letters from small ones when asked', () => {
    expect(findMatches(lines, 'add', true)).toEqual([
      { line: 2, column: 8, endColumn: 11 },
    ]);
  });

  it('reads the query as text and not as a pattern', () => {
    expect(findMatches(lines, 'a.b(c)', false)).toEqual([
      { line: 4, column: 0, endColumn: 6 },
    ]);
    expect(findMatches(lines, '.', false)).toHaveLength(1);
  });

  it('finds nothing for an empty query', () => {
    expect(findMatches(lines, '', false)).toEqual([]);
  });

  it('stops at the limit', () => {
    const many = Array.from({ length: FIND_LIMIT }, () => 'aa');
    expect(findMatches(many, 'a', false)).toHaveLength(FIND_LIMIT);
  });
});

describe('firstMatchFrom', () => {
  const matches = findMatches(lines, 'add', false);

  it('starts at the first match on or below the line', () => {
    expect(firstMatchFrom(matches, 1)).toBe(0);
    expect(firstMatchFrom(matches, 2)).toBe(1);
  });

  it('starts again at the top when nothing is below', () => {
    expect(firstMatchFrom(matches, 3)).toBe(0);
    expect(firstMatchFrom([], 1)).toBe(-1);
  });
});

describe('findCount', () => {
  it('says which match is shown and how many there are', () => {
    expect(findCount(1, 14)).toBe('2 of 14');
    expect(findCount(-1, 0)).toBe('No results');
    expect(findCount(0, FIND_LIMIT)).toBe(`1 of ${FIND_LIMIT}+`);
  });
});

describe('matchFromLine', () => {
  const at = (line: number) => ({ line, column: 0, endColumn: 3 });
  const matches = [at(4), at(9), at(9), at(20)];

  it('steps from the match the search is at while the cursor is on its line', () => {
    expect(matchFromLine(matches, 1, 9, true)).toBe(2);
    expect(matchFromLine(matches, 1, 9, false)).toBe(0);
    expect(matchFromLine(matches, 3, 20, true)).toBe(0);
    expect(matchFromLine(matches, 0, 4, false)).toBe(3);
  });

  it('starts from the line of the cursor when the cursor has left the match', () => {
    expect(matchFromLine(matches, 0, 12, true)).toBe(3);
    expect(matchFromLine(matches, 3, 12, false)).toBe(2);
    expect(matchFromLine(matches, -1, 9, true)).toBe(3);
    expect(matchFromLine(matches, -1, 9, false)).toBe(0);
  });

  it('starts again at the other end of the file', () => {
    expect(matchFromLine(matches, 0, 30, true)).toBe(0);
    expect(matchFromLine(matches, 3, 2, false)).toBe(3);
  });

  it('finds nothing without matches', () => {
    expect(matchFromLine([], -1, 5, true)).toBe(-1);
  });
});
