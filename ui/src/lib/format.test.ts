import { describe, expect, it } from 'vitest';
import { EditBuffer } from './edit-text';
import { applyHunks, caretAfter, EXACT_HUNKS, formatInput } from './format';
import type { FormatHunk } from './ipc/types';

describe('the text a formatter is sent', () => {
  it('has a line break after every line', () => {
    expect(formatInput(['a', 'b'])).toBe('a\nb\n');
    expect(formatInput([''])).toBe('\n');
  });
});

describe('the changes of a formatter', () => {
  const OLD = ['func a(){', '  x:=1', '}', '', 'func b(){', 'y:=2', '}'];
  // The first change replaces two lines with three, and the second
  // replaces two lines with one.
  const HUNKS: FormatHunk[] = [
    { at: 0, removed: 2, added: ['func a() {', '\tx := 1', '\t// more'] },
    { at: 4, removed: 2, added: ['func b() { y := 2'] },
  ];
  const NEW = [
    'func a() {',
    '\tx := 1',
    '\t// more',
    '}',
    '',
    'func b() { y := 2',
    '}',
  ];

  it('are made to the lines, and one undo takes all of them back', () => {
    const buffer = new EditBuffer(OLD.join('\n'), 100);
    const after = applyHunks(buffer, { line: 3, col: 0 }, HUNKS);
    expect(buffer.lines).toEqual(NEW);
    expect(after).toEqual({ line: 4, col: 0 });
    expect(buffer.dirty).toBe(true);
    const back = buffer.undo(after);
    expect(buffer.lines).toEqual(OLD);
    expect(back).toEqual({ line: 3, col: 0 });
    expect(buffer.dirty).toBe(false);
    expect(buffer.undo(back!)).toBeNull();
  });

  it('keep what was typed before them as a step of its own', () => {
    const buffer = new EditBuffer(OLD.join('\n'), 100);
    buffer.start({ line: 3, col: 0 });
    buffer.replace(3, 1, ['// typed']);
    const typed = [...buffer.lines];
    const after = applyHunks(buffer, { line: 3, col: 8 }, HUNKS);
    expect(buffer.lines[4]).toBe('// typed');
    buffer.undo(after);
    expect(buffer.lines).toEqual(typed);
  });

  it('change nothing and keep no step when there are none', () => {
    const buffer = new EditBuffer(OLD.join('\n'), 100);
    const after = applyHunks(buffer, { line: 1, col: 2 }, []);
    expect(after).toEqual({ line: 1, col: 2 });
    expect(buffer.dirty).toBe(false);
    expect(buffer.undo(after)).toBeNull();
  });

  it('are made in parts when one of them has very many lines', () => {
    // More lines than the buffer takes in one call, on both sides, with
    // more removed than added and then more added than removed.
    const many = (count: number, word: string) =>
      Array.from({ length: count }, (_, i) => `${word} ${i}`);
    for (const [removed, added] of [
      [10_000, 9_000],
      [9_000, 10_000],
      [3, 10_000],
      [10_000, 0],
    ]) {
      const old = ['head', ...many(removed, 'old'), 'tail'];
      const buffer = new EditBuffer(old.join('\n'), 100);
      const hunk = { at: 1, removed, added: many(added, 'new') };
      const after = applyHunks(buffer, { line: 0, col: 0 }, [hunk]);
      expect(buffer.lines).toEqual(['head', ...hunk.added, 'tail']);
      buffer.undo(after);
      expect(buffer.lines).toEqual(old);
    }
  });

  it('are joined by blocks of lines when there are very many', () => {
    // Every other line changes, so every changed line is a change of its
    // own: 6,000 changes in 12,001 lines, which are three blocks.
    const old = ['head'];
    const wanted = ['head'];
    const hunks: FormatHunk[] = [];
    for (let i = 0; i < 6_000; i++) {
      old.push(`x${i}=1`, `keep ${i}`);
      wanted.push(`x${i} = 1`, `keep ${i}`);
      hunks.push({ at: 1 + 2 * i, removed: 1, added: [`x${i} = 1`] });
    }
    expect(hunks.length).toBeGreaterThan(EXACT_HUNKS);
    const buffer = new EditBuffer(old.join('\n'), 100);
    let reports = 0;
    buffer.onChange = () => reports++;
    const after = applyHunks(buffer, { line: 2, col: 3 }, hunks);
    expect(buffer.lines).toEqual(wanted);
    expect(reports).toBe(3);
    expect(after).toEqual({ line: 2, col: 3 });
    buffer.undo(after);
    expect(buffer.lines).toEqual(old);
  });

  it('are made one by one when there are not that many', () => {
    const old = ['head'];
    const hunks: FormatHunk[] = [];
    for (let i = 0; i < EXACT_HUNKS; i++) {
      old.push(`x${i}=1`, `keep ${i}`);
      hunks.push({ at: 1 + 2 * i, removed: 1, added: [`x${i} = 1`] });
    }
    const buffer = new EditBuffer(old.join('\n'), 100);
    let reports = 0;
    buffer.onChange = () => reports++;
    applyHunks(buffer, { line: 0, col: 0 }, hunks);
    expect(reports).toBe(EXACT_HUNKS);
  });

  it('leave a caret above them where it is', () => {
    const hunks = [{ at: 2, removed: 1, added: ['a', 'b'] }];
    const lines = ['zero', 'one', 'a', 'b', 'three'];
    expect(caretAfter({ line: 1, col: 3 }, hunks, lines)).toEqual({
      line: 1,
      col: 3,
    });
  });

  it('move a caret below them with its line', () => {
    expect(caretAfter({ line: 6, col: 1 }, HUNKS, NEW)).toEqual({
      line: 6,
      col: 1,
    });
    expect(caretAfter({ line: 2, col: 1 }, HUNKS, NEW)).toEqual({
      line: 3,
      col: 1,
    });
  });

  it('keep a caret in the changed lines near where it was', () => {
    // In the first change, one line below its start.
    expect(caretAfter({ line: 1, col: 6 }, HUNKS, NEW)).toEqual({
      line: 1,
      col: 6,
    });
    // In the second change, on its second line, which is gone. The caret
    // goes to the one line the change added, after the line the first
    // change added.
    expect(caretAfter({ line: 5, col: 2 }, HUNKS, NEW)).toEqual({
      line: 5,
      col: 2,
    });
    // A column behind the end of the new line is the end of that line.
    expect(caretAfter({ line: 0, col: 99 }, HUNKS, NEW)).toEqual({
      line: 0,
      col: NEW[0].length,
    });
  });

  it('put a caret in removed lines on the line that follows them', () => {
    const hunks = [{ at: 1, removed: 2, added: [] }];
    expect(caretAfter({ line: 2, col: 4 }, hunks, ['zero', 'three'])).toEqual({
      line: 1,
      col: 4,
    });
  });
});
