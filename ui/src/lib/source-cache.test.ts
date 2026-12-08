import { describe, expect, it } from 'vitest';
import { SourceCache } from './source-cache';

// A cache whose colouring puts each line in a <b>, and the texts it was
// asked to colour.
function cacheOf(maxFiles: number, maxChars: number) {
  const coloured: string[] = [];
  const cache = new SourceCache(maxFiles, maxChars, async (text) => {
    coloured.push(text);
    return text.split('\n').map((line) => `<b>${line}</b>`);
  });
  return { cache, coloured };
}
const read = (text: string, highlighter = 'go') => ({
  text,
  highlighter,
  truncated: false,
  stamp: null,
});

describe('SourceCache', () => {
  it('colours a file once and keeps the lines', async () => {
    const { cache, coloured } = cacheOf(4, 1000);
    const file = cache.keep('a.go', read('one\ntwo'));
    expect(file.html).toBeNull();
    expect(await file.colouring).toEqual(['<b>one</b>', '<b>two</b>']);
    expect(file.html).toEqual(['<b>one</b>', '<b>two</b>']);
    expect(cache.get('a.go')).toBe(file);
    expect(cache.keep('a.go', read('one\ntwo'))).toBe(file);
    expect(coloured).toEqual(['one\ntwo']);
  });

  it('gives the running colouring to a second reader of the same text', () => {
    const { cache, coloured } = cacheOf(4, 1000);
    const first = cache.keep('a.go', read('one'));
    expect(cache.keep('a.go', read('one'))).toBe(first);
    expect(coloured).toHaveLength(1);
  });

  it('colours again when the text or the language is another', async () => {
    const { cache, coloured } = cacheOf(4, 1000);
    const first = cache.keep('a.go', read('one'));
    const changed = cache.keep('a.go', read('two'));
    expect(changed).not.toBe(first);
    expect(await changed.colouring).toEqual(['<b>two</b>']);
    expect(cache.get('a.go')).toBe(changed);
    expect(cache.keep('a.go', read('two', 'rust'))).not.toBe(changed);
    expect(coloured).toEqual(['one', 'two', 'two']);
  });

  it('drops the file that was used longest ago when there are too many', () => {
    const { cache } = cacheOf(2, 1000);
    cache.keep('a.go', read('a'));
    cache.keep('b.go', read('b'));
    // `a.go` is used again, so `b.go` is now the one used longest ago.
    cache.get('a.go');
    cache.keep('c.go', read('c'));
    expect(cache.get('a.go')).not.toBeNull();
    expect(cache.get('b.go')).toBeNull();
    expect(cache.get('c.go')).not.toBeNull();
  });

  it('drops files until the texts fit in the limit of characters', () => {
    const { cache } = cacheOf(10, 10);
    cache.keep('a.go', read('aaaa'));
    cache.keep('b.go', read('bbbb'));
    cache.keep('c.go', read('cccccc'));
    expect(cache.get('a.go')).toBeNull();
    expect(cache.get('b.go')).not.toBeNull();
    expect(cache.get('c.go')).not.toBeNull();
    // A changed text counts with its new length.
    cache.keep('b.go', read('b'));
    cache.keep('d.go', read('ddd'));
    expect(cache.get('b.go')).not.toBeNull();
    expect(cache.get('c.go')).not.toBeNull();
    expect(cache.get('d.go')).not.toBeNull();
  });

  it('colours a text over the limit of characters without keeping it', async () => {
    const { cache } = cacheOf(10, 5);
    cache.keep('a.go', read('abc'));
    const large = cache.keep('big.go', read('abcdefgh'));
    expect(await large.colouring).toEqual(['<b>abcdefgh</b>']);
    expect(cache.get('big.go')).toBeNull();
    expect(cache.get('a.go')).not.toBeNull();
  });

  it('forgets a file that is deleted from it', () => {
    const { cache } = cacheOf(4, 1000);
    cache.keep('a.go', read('one'));
    cache.delete('a.go');
    cache.delete('a.go');
    expect(cache.get('a.go')).toBeNull();
  });
});
