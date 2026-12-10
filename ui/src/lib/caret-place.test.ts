import { describe, expect, it } from 'vitest';
import { columnOf, LineStarts, placeText, utf8Bytes } from './caret-place';

const bytesOf = (text: string) => new TextEncoder().encode(text).length;

describe('utf8Bytes', () => {
  it('counts the bytes a text takes in UTF-8', () => {
    for (const text of ['', 'plain', 'né', '日本語', 'a😀b', '﻿x\r'])
      expect(utf8Bytes(text)).toBe(bytesOf(text));
  });

  it('counts a part of a text', () => {
    expect(utf8Bytes('aé日😀z', 1, 3)).toBe(5);
    expect(utf8Bytes('aé日😀z', 3, 5)).toBe(4);
  });

  it('counts half of a two-unit character as three bytes', () => {
    expect(utf8Bytes('😀', 0, 1)).toBe(3);
  });
});

describe('columnOf', () => {
  it('counts from 1', () => {
    expect(columnOf('abc', 0, 4)).toBe(1);
    expect(columnOf('abc', 2, 4)).toBe(3);
  });

  it('takes a tab to the next tab stop', () => {
    expect(columnOf('\tx', 1, 4)).toBe(5);
    expect(columnOf('ab\tx', 3, 4)).toBe(5);
    expect(columnOf('abcd\tx', 5, 4)).toBe(9);
    expect(columnOf('\t\tx', 2, 8)).toBe(17);
  });

  it('counts a two-unit character as one column', () => {
    expect(columnOf('a😀b', 3, 4)).toBe(3);
  });

  it('treats a place behind the end of the line as its end', () => {
    expect(columnOf('ab', 9, 4)).toBe(3);
  });
});

describe('LineStarts', () => {
  const lines = ['one', 'zwei é', '', '日本', 'last'];
  const startOf = (index: number, breakBytes: number) =>
    lines
      .slice(0, index)
      .reduce((sum, line) => sum + bytesOf(line) + breakBytes, 0);

  it('gives the byte a line starts at, in any order of asking', () => {
    const starts = new LineStarts();
    for (const index of [0, 4, 2, 3, 1, 4, 0])
      expect(starts.of(lines, index, 1)).toBe(startOf(index, 1));
  });

  it('counts line breaks of two bytes', () => {
    const starts = new LineStarts();
    expect(starts.of(lines, 3, 2)).toBe(startOf(3, 2));
    expect(starts.of(lines, 3, 1)).toBe(startOf(3, 1));
  });

  it('counts again after a line in front of the remembered one changed', () => {
    const own = ['a', 'b', 'c', 'd'];
    const starts = new LineStarts();
    expect(starts.of(own, 3, 1)).toBe(6);
    own.splice(1, 1, 'longer', 'more');
    starts.changed(1);
    expect(starts.of(own, 4, 1)).toBe(2 + 7 + 5 + 2);
  });

  it('keeps the remembered line when that line itself changed', () => {
    const own = ['a', 'b', 'c'];
    const starts = new LineStarts();
    expect(starts.of(own, 1, 1)).toBe(2);
    own[1] = 'bbbb';
    starts.changed(1);
    expect(starts.of(own, 2, 1)).toBe(7);
  });

  it('starts again for another list', () => {
    const starts = new LineStarts();
    expect(starts.of(['aa', 'b'], 1, 1)).toBe(3);
    expect(starts.of(['a', 'b'], 1, 1)).toBe(2);
  });
});

describe('placeText', () => {
  it('gives the line, the column and the byte in numbers', () => {
    expect(placeText({ line: 3, column: 39, byte: 54 })).toBe('3:39 · 54');
  });

  it('leaves out a column or a byte that is not known', () => {
    expect(placeText({ line: 3, column: 39, byte: null })).toBe('3:39');
    expect(placeText({ line: 48213, column: null, byte: 0 })).toBe('48213 · 0');
    expect(placeText({ line: 7, column: null, byte: null })).toBe('7');
  });
});
