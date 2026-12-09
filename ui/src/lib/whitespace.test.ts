import { describe, expect, it } from 'vitest';
import { endingsOf, marginColumnOf, markLine, tabSizeOf } from './whitespace';

describe('endingsOf', () => {
  it('tells LF from CRLF line by line', () => {
    expect(endingsOf('a\nb\r\nc\n')).toEqual(['lf', 'crlf', 'lf']);
  });

  it('knows a last line without a line break', () => {
    expect(endingsOf('a\r\nb')).toEqual(['crlf', 'none']);
    expect(endingsOf('a\nb\r')).toEqual(['lf', 'cr']);
  });

  it('has no lines for an empty text', () => {
    expect(endingsOf('')).toEqual([]);
  });
});

describe('markLine', () => {
  it('wraps spaces and tabs outside tags, and leaves tags alone', () => {
    expect(
      markLine('<span class="tk-keyword">if</span> a\tb', true, null),
    ).toBe(
      '<span class="tk-keyword">if</span>' +
        '<span class="ws-run" data-dots="·"> </span>a<span class="ws-tab">\t</span>b',
    );
  });

  it('wraps a run of spaces in one span with one dot per space', () => {
    expect(markLine('   a  b ', true, null)).toBe(
      '<span class="ws-run" data-dots="···">   </span>a' +
        '<span class="ws-run" data-dots="··">  </span>b' +
        '<span class="ws-run" data-dots="·"> </span>',
    );
  });

  it('ends a run of spaces at a tag and at a tab', () => {
    expect(markLine(' <b> </b> \t ', true, null)).toBe(
      '<span class="ws-run" data-dots="·"> </span><b>' +
        '<span class="ws-run" data-dots="·"> </span></b>' +
        '<span class="ws-run" data-dots="·"> </span>' +
        '<span class="ws-tab">\t</span>' +
        '<span class="ws-run" data-dots="·"> </span>',
    );
  });

  it('adds an empty span for the line ending', () => {
    expect(markLine('a b', false, 'crlf')).toBe(
      'a b<span class="ws-eol crlf"></span>',
    );
    expect(markLine('a', false, 'none')).toBe('a');
  });

  it('keeps the text of the line the same', () => {
    const html = '<span class="tk-string">"a b"</span>\t c';
    const text = (markup: string) => markup.replace(/<[^>]*>/g, '');
    expect(text(markLine(html, true, 'lf'))).toBe(text(html));
  });

  it('puts the mark of a CRLF line in front of its carriage return', () => {
    expect(markLine('a\r', false, 'crlf')).toBe(
      'a<span class="ws-eol crlf"></span>\r',
    );
    expect(markLine('\r', false, 'crlf')).toBe(
      '<span class="ws-eol crlf"></span>\r',
    );
  });

  it('keeps a character in an empty line', () => {
    expect(markLine('', true, null)).toBe(' ');
    expect(markLine('', true, 'lf')).toBe('<span class="ws-eol lf"></span> ');
  });

  it('returns the line as it is with no marks asked for', () => {
    expect(markLine('a b', false, null)).toBe('a b');
  });
});

describe('tabSizeOf', () => {
  it('is the size that was chosen', () => {
    expect(tabSizeOf(2)).toBe(2);
    expect(tabSizeOf(8)).toBe(8);
  });
  it('is 4 for no size and for a size Settings does not offer', () => {
    expect(tabSizeOf(undefined)).toBe(4);
    expect(tabSizeOf(0)).toBe(4);
    expect(tabSizeOf(1e9)).toBe(4);
  });
});

describe('marginColumnOf', () => {
  it('is the setting when that is a whole number above 0', () => {
    expect(marginColumnOf(80)).toBe(80);
    expect(marginColumnOf(1)).toBe(1);
  });
  it('is 0, which draws no line, for every other value', () => {
    expect(marginColumnOf(0)).toBe(0);
    expect(marginColumnOf(undefined)).toBe(0);
    expect(marginColumnOf(-3)).toBe(0);
    expect(marginColumnOf(80.5)).toBe(0);
  });
});
