import { describe, expect, it } from 'vitest';
import { editedHtml } from './edit-html';

const K = (text: string) => `<span class="tk-keyword">${text}</span>`;
const S = (text: string) => `<span class="tk-string">${text}</span>`;

describe('editedHtml', () => {
  const line = `${K('const')} a = ${S('"x &lt; y"')};`;

  it('gives typed text the colour of the character in front of it', () => {
    expect(editedHtml([line], ['constant a = "x < y";'])).toEqual([
      `${K('constant')} a = ${S('"x &lt; y"')};`,
    ]);
    expect(editedHtml([line], ['const a = "x < why";'])).toEqual([
      `${K('const')} a = ${S('"x &lt; why"')};`,
    ]);
    expect(editedHtml([line], ['const a = "x < y"; // b'])).toEqual([
      `${K('const')} a = ${S('"x &lt; y"')}; // b`,
    ]);
  });

  it('gives text typed at the start the colour of the first character', () => {
    expect(editedHtml([line], ['export const a = "x < y";'])).toEqual([
      `${K('export const')} a = ${S('"x &lt; y"')};`,
    ]);
  });

  it('removes the characters that were deleted', () => {
    expect(editedHtml([line], ['const a = ;'])).toEqual([
      `${K('const')} a = ;`,
    ]);
    expect(editedHtml([line], [''])).toEqual(['']);
  });

  it('keeps a line that did not change', () => {
    expect(editedHtml([line], ['const a = "x < y";'])).toEqual([line]);
  });

  it('cuts a line in two with its colours', () => {
    expect(editedHtml([line], ['const a =', '  "x < y";'])).toEqual([
      `${K('const')} a =`,
      `  ${S('"x &lt; y"')};`,
    ]);
  });

  it('puts two lines together with their colours', () => {
    expect(
      editedHtml([K('return'), `  ${S('"a"')};`], ['return "a";']),
    ).toEqual([`${K('return')} ${S('"a"')};`]);
  });

  it('writes a line with no old line without colours', () => {
    expect(editedHtml([], ['a < b'])).toEqual(['a &lt; b']);
    expect(editedHtml([line], ['const a = "x < y";', 'b & c'])).toEqual([
      line,
      'b &amp; c',
    ]);
  });

  it('leaves out the carriage return of a Windows line', () => {
    expect(editedHtml([`${K('if')} (a)\r`], ['if (ab)'])).toEqual([
      `${K('if')} (ab)`,
    ]);
  });
});
