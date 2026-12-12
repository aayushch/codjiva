import { describe, expect, it } from 'vitest';
import { markColumns, partsOfLine } from './mark-html';

describe('markColumns', () => {
  it('wraps a part of plain text', () => {
    expect(markColumns('limit = 4;', [{ start: 8, end: 9 }], 'w')).toBe(
      'limit = <span class="w">4</span>;',
    );
  });

  it('wraps several parts of one line', () => {
    const parts = [
      { start: 0, end: 1 },
      { start: 4, end: 6 },
    ];
    expect(markColumns('a = bc;', parts, 'w')).toBe(
      '<span class="w">a</span> = <span class="w">bc</span>;',
    );
  });

  it('counts a character reference as one character', () => {
    // The text of the line is `a < b && c`.
    const html = 'a &lt; b &amp;&amp; c';
    expect(markColumns(html, [{ start: 4, end: 5 }], 'w')).toBe(
      'a &lt; <span class="w">b</span> &amp;&amp; c',
    );
    expect(markColumns(html, [{ start: 2, end: 3 }], 'w')).toBe(
      'a <span class="w">&lt;</span> b &amp;&amp; c',
    );
    expect(markColumns(html, [{ start: 9, end: 10 }], 'w')).toBe(
      'a &lt; b &amp;&amp; <span class="w">c</span>',
    );
  });

  it('does not count the tags of the colours', () => {
    const html = '<span class="tk-keyword">return</span> total;';
    expect(markColumns(html, [{ start: 7, end: 12 }], 'w')).toBe(
      '<span class="tk-keyword">return</span> <span class="w">total</span>;',
    );
  });

  it('closes the span in front of a tag and opens it again after it', () => {
    // The part covers `n t`, which starts in one element and ends after it.
    const html = '<span class="a">return</span> total';
    expect(markColumns(html, [{ start: 5, end: 8 }], 'w')).toBe(
      '<span class="a">retur<span class="w">n</span></span>' +
        '<span class="w"> t</span>otal',
    );
  });

  it('wraps a part that reaches past the end as far as the line goes', () => {
    expect(markColumns('ab', [{ start: 1, end: 9 }], 'w')).toBe(
      'a<span class="w">b</span>',
    );
  });

  it('leaves a line without parts as it is', () => {
    expect(markColumns('a &lt; b', [], 'w')).toBe('a &lt; b');
    expect(markColumns('ab', [{ start: 1, end: 1 }], 'w')).toBe('ab');
  });

  it('keeps an ampersand that is not a reference as one character', () => {
    expect(markColumns('a & b', [{ start: 4, end: 5 }], 'w')).toBe(
      'a & <span class="w">b</span>',
    );
  });
});

describe('partsOfLine', () => {
  const flat = [2, 0, 3, 2, 5, 9, 7, 1, 2, 40, 4, 6];

  it('gives the parts of a line in their order', () => {
    expect(partsOfLine(flat, 2)).toEqual([
      { start: 0, end: 3 },
      { start: 5, end: 9 },
    ]);
    expect(partsOfLine(flat, 7)).toEqual([{ start: 1, end: 2 }]);
    expect(partsOfLine(flat, 40)).toEqual([{ start: 4, end: 6 }]);
  });

  it('gives nothing for a line without parts', () => {
    expect(partsOfLine(flat, 1)).toEqual([]);
    expect(partsOfLine(flat, 5)).toEqual([]);
    expect(partsOfLine(flat, 99)).toEqual([]);
    expect(partsOfLine([], 1)).toEqual([]);
  });
});
