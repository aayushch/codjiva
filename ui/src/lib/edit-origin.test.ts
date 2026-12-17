import { describe, expect, it } from 'vitest';
import { EditBuffer } from './edit-text';
import { LineOrigins, shiftedLine } from './edit-origin';

describe('shiftedLine', () => {
  it('moves the lines below a change', () => {
    // Lines 3 and 4 (positions 2 and 3) are replaced with one line.
    const after = [1, 2, 3, 4, 5, 6].map((line) => shiftedLine(line, 2, 2, 1));
    expect(after).toEqual([1, 2, 3, null, 4, 5]);
    // Two lines are added in front of line 2.
    expect([1, 2, 3].map((line) => shiftedLine(line, 1, 0, 2))).toEqual([
      1, 4, 5,
    ]);
  });
});

// A buffer of `text` with the origins of its lines kept up to date.
function tracked(text: string) {
  const buffer = new EditBuffer(text, 10);
  const origins = new LineOrigins(buffer.lines);
  buffer.onChange = (at, removed, added) =>
    origins.change(buffer.lines, at, removed, added);
  // The saved line of every line of the changed text, 0 for none.
  const saved = () =>
    buffer.lines.map((_, at) => origins.savedLine(at + 1) ?? 0);
  return { buffer, origins, saved };
}

describe('LineOrigins', () => {
  const at = { line: 0, col: 0 };

  it('starts with every line being its own saved line', () => {
    const { origins, saved } = tracked('a\nb\nc\n');
    expect(saved()).toEqual([1, 2, 3]);
    expect(origins.shownLine(2)).toBe(2);
  });

  it('keeps a line that is typed in the same line', () => {
    const { buffer, origins, saved } = tracked('a\nb\nc\n');
    buffer.replace(1, 1, ['bb']);
    expect(saved()).toEqual([1, 2, 3]);
    expect(origins.untouched(buffer.lines, 2)).toBe(false);
    expect(origins.untouched(buffer.lines, 3)).toBe(true);
    buffer.replace(1, 1, ['b']);
    expect(origins.untouched(buffer.lines, 2)).toBe(true);
  });

  it('follows lines that are added and removed', () => {
    const { buffer, origins, saved } = tracked('a\nb\nc\nd\n');
    buffer.replace(1, 0, ['new', 'newer']);
    expect(saved()).toEqual([1, 0, 0, 2, 3, 4]);
    expect(origins.shownLine(2)).toBe(4);
    buffer.replace(4, 1, []);
    expect(saved()).toEqual([1, 0, 0, 2, 4]);
    expect(origins.shownLine(3)).toBeNull();
    expect(origins.shownLineNear(3)).toBe(5);
    expect(origins.savedLineNear(2)).toBe(2);
  });

  it('knows every line of a long file again after it was deleted', () => {
    const text = Array.from({ length: 200_000 }, (_, n) => `l${n}`).join('\n');
    const { buffer, saved } = tracked(text);
    buffer.replace(0, 200_000, ['']);
    const began = performance.now();
    buffer.undo(at);
    const took = performance.now() - began;
    expect(saved().every((line, n) => line === n + 1)).toBe(true);
    // Work that grows with the square of the lines takes many seconds here.
    expect(took).toBeLessThan(2000);
  });

  it('keeps the first of two lines that became one', () => {
    const { buffer, saved } = tracked('a\nb\nc\n');
    buffer.replace(0, 2, ['ab']);
    expect(saved()).toEqual([1, 3]);
  });

  it('keeps the saved line of two joined lines when the first is new', () => {
    const { buffer, saved } = tracked('a\nb\n');
    buffer.replace(0, 0, ['new']);
    expect(saved()).toEqual([0, 1, 2]);
    buffer.replace(0, 2, ['newa']);
    expect(saved()).toEqual([1, 2]);
  });

  it('follows the text of a line that Enter moves down', () => {
    // Enter at the start of line 2.
    const start = tracked('a\nb\nc\n');
    start.buffer.replace(1, 1, ['', 'b']);
    expect(start.saved()).toEqual([1, 0, 2, 3]);
    // Text typed in front of line 2, then Enter after it.
    const typed = tracked('a\nb\nc\n');
    typed.buffer.replace(1, 1, ['// noteb']);
    typed.buffer.replace(1, 1, ['// note', 'b']);
    expect(typed.saved()).toEqual([1, 0, 2, 3]);
    expect(typed.origins.untouched(typed.buffer.lines, 3)).toBe(true);
    // Enter in the middle of line 2: the first half stays line 2.
    const middle = tracked('a\nbb\nc\n');
    middle.buffer.replace(1, 1, ['b', 'b']);
    expect(middle.saved()).toEqual([1, 2, 0, 3]);
  });

  it('knows a removed line again when an undo brings it back', () => {
    const { buffer, origins, saved } = tracked('a\nb\nc\nd\n');
    buffer.replace(1, 2, []);
    buffer.finish(at);
    expect(saved()).toEqual([1, 4]);
    buffer.undo(at);
    expect(saved()).toEqual([1, 2, 3, 4]);
    expect(origins.untouched(buffer.lines, 3)).toBe(true);
  });

  it('knows the second half of a line again when a cut is undone', () => {
    const { buffer, saved } = tracked('ab\nc\n');
    buffer.replace(0, 1, ['a', 'b']);
    buffer.finish(at);
    expect(saved()).toEqual([1, 0, 2]);
    buffer.undo(at);
    expect(saved()).toEqual([1, 2]);
  });

  it('does not take a new line for a saved line out of its place', () => {
    const { buffer, saved } = tracked('a\nb\nc\n');
    // "c" is typed above the saved line "b": it is not saved line 3.
    buffer.replace(1, 0, ['c']);
    expect(saved()).toEqual([1, 0, 2, 3]);
  });

  it('gives the nearest line for a line that has no counterpart', () => {
    const { buffer, origins } = tracked('a\nb\n');
    buffer.replace(2, 0, ['x', 'y']);
    expect(origins.savedLineNear(4)).toBe(2);
    buffer.replace(0, 2, []);
    expect(origins.savedLineNear(1)).toBe(1);
    expect(origins.shownLineNear(1)).toBe(1);
  });

  it('takes the changed text as the saved text after a save', () => {
    const { buffer, origins, saved } = tracked('a\nb\n');
    buffer.replace(1, 0, ['x']);
    origins.rebase(buffer.lines);
    expect(saved()).toEqual([1, 2, 3]);
    expect(origins.untouched(buffer.lines, 2)).toBe(true);
  });
});
