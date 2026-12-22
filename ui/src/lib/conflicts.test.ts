import { describe, expect, it } from 'vitest';
import { conflictsIn, conflictTicks } from './conflicts';

const found = (text: string) => {
  const { markers, blocks } = conflictsIn(text.split('\n'));
  return { markers: [...markers], blocks };
};

describe('conflictsIn', () => {
  it('finds the markers of a conflict', () => {
    expect(found('a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> other\nd')).toEqual({
      markers: [2, 4, 6],
      blocks: [{ start: 2, end: 6 }],
    });
  });
  it('finds the marker of the common version', () => {
    const text = '<<<<<<< HEAD\nb\n||||||| 1a2b\na\n=======\nc\n>>>>>>> x';
    expect(found(text).markers).toEqual([1, 3, 5, 7]);
  });
  it('finds markers in a file with Windows line endings', () => {
    const text = '<<<<<<< HEAD\r\nb\r\n=======\r\nc\r\n>>>>>>> x\r';
    expect(found(text).markers).toEqual([1, 3, 5]);
  });
  it('does not take the line under a heading for a marker', () => {
    expect(found('Heading\n=======\ntext\n||||||| x').markers).toEqual([]);
  });
  it('needs exactly seven characters at the start of the line', () => {
    const text = '<<<<<<<< a\n <<<<<<< b\n<<<<<< c\n<<<<<<<d';
    expect(found(text).markers).toEqual([]);
  });
  it('finds a marker that was left behind', () => {
    expect(found('a\n>>>>>>> other').blocks).toEqual([{ start: 2, end: 2 }]);
    expect(found('<<<<<<< HEAD\na').blocks).toEqual([{ start: 1, end: 1 }]);
  });
  it('tells two conflicts apart', () => {
    const one = '<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> x\n';
    expect(found(one + one).blocks).toEqual([
      { start: 1, end: 5 },
      { start: 6, end: 10 },
    ]);
  });
});

describe('conflictTicks', () => {
  it('makes a tick as tall as its conflict', () => {
    expect(conflictTicks([{ start: 11, end: 30 }], 100, 500)).toEqual([
      { line: 11, top: 50, height: 100 },
    ]);
  });
  it('keeps a short conflict visible, also at the end of the file', () => {
    const [tick] = conflictTicks([{ start: 9999, end: 10000 }], 10000, 500);
    expect(tick).toEqual({ line: 9999, top: 494, height: 6 });
  });
  it('joins ticks that would touch', () => {
    const blocks = [
      { start: 1, end: 5 },
      { start: 8, end: 12 },
    ];
    expect(conflictTicks(blocks, 10000, 500)).toHaveLength(1);
  });
});
