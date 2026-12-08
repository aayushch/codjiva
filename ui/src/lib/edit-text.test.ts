import { describe, expect, it } from 'vitest';
import {
  EditBuffer,
  firstNonBlank,
  indentBySetting,
  indentStep,
  joinText,
  nextWordInLine,
  type Pos,
  runEnd,
  runStart,
  splitText,
  widthAt,
  widthBefore,
  wordBackward,
  wordEnd,
  wordForward,
} from './edit-text';

describe('splitText and joinText', () => {
  const again = (text: string) => {
    const { lines, form } = splitText(text);
    return joinText(lines, form);
  };

  it('keeps a file as it is when nothing changes', () => {
    for (const text of [
      '',
      '\n',
      'one',
      'one\n',
      'one\ntwo',
      'one\n\ntwo\n',
      'one\r\ntwo\r\n',
      'one\r\n\r\ntwo',
      '﻿one\r\ntwo\r\n',
      '\n\n',
    ])
      expect(again(text)).toBe(text);
  });

  it('gives the lines without their line breaks', () => {
    expect(splitText('one\r\ntwo\r\n')).toEqual({
      lines: ['one', 'two'],
      form: { eol: '\r\n', ownEol: true, finalNewline: true, bom: false },
    });
    expect(splitText('one\n\ntwo')).toEqual({
      lines: ['one', '', 'two'],
      form: { eol: '\n', ownEol: true, finalNewline: false, bom: false },
    });
    // The lines of these files do not decide the line break: two kinds in
    // the first, and no line break in the second.
    expect(splitText('one\r\ntwo\r\nthree\nfour').form).toMatchObject({
      eol: '\r\n',
      ownEol: false,
    });
    expect(splitText('one').form).toMatchObject({ eol: '\n', ownEol: false });
    expect(splitText('').lines).toEqual(['']);
    expect(splitText('\n').lines).toEqual(['']);
    expect(splitText('﻿one\n').lines).toEqual(['one']);
  });

  it('writes a file of mixed line breaks with the break most lines have', () => {
    expect(again('one\r\ntwo\nthree\nfour\n')).toBe('one\ntwo\nthree\nfour\n');
    expect(again('one\r\ntwo\r\nthree\nfour\r\n')).toBe(
      'one\r\ntwo\r\nthree\r\nfour\r\n',
    );
  });
});

describe('EditBuffer', () => {
  const at = (line: number, col = 0) => ({ line, col });

  it('replaces lines and tells what changed', () => {
    const buffer = new EditBuffer('one\ntwo\nthree\n', 10);
    const told: number[][] = [];
    buffer.onChange = (...change) => told.push(change);
    buffer.replace(1, 1, ['2a', '2b']);
    buffer.replace(0, 2, []);
    expect(buffer.lines).toEqual(['2b', 'three']);
    expect(buffer.text()).toBe('2b\nthree\n');
    expect(told).toEqual([
      [1, 1, 2],
      [0, 2, 0],
    ]);
  });

  it('tells only the lines that differ', () => {
    const buffer = new EditBuffer('one\ntwo\nthree\n', 10);
    const told: number[][] = [];
    buffer.onChange = (...change) => told.push(change);
    // An empty line in front of line 2, and one after it.
    buffer.replace(1, 1, ['', 'two']);
    buffer.replace(2, 1, ['two', '']);
    // The same lines again.
    buffer.replace(0, 2, ['one', '']);
    // The middle one of three lines.
    buffer.replace(1, 3, ['', 'TWO', '']);
    expect(buffer.lines).toEqual(['one', '', 'TWO', '', 'three']);
    expect(told).toEqual([
      [1, 0, 1],
      [3, 0, 1],
      [2, 1, 1],
    ]);
    buffer.finish(at(2));
    buffer.undo(at(2));
    expect(buffer.lines).toEqual(['one', 'two', 'three']);
  });

  it('undoes and redoes a step with several changes', () => {
    const buffer = new EditBuffer('one\ntwo\nthree', 10);
    buffer.start(at(1, 2));
    buffer.replace(1, 1, ['tw', 'o']);
    buffer.replace(2, 1, ['oh']);
    buffer.replace(0, 1, []);
    buffer.finish(at(1, 1));
    expect(buffer.lines).toEqual(['tw', 'oh', 'three']);
    expect(buffer.undo(at(0))).toEqual(at(1, 2));
    expect(buffer.lines).toEqual(['one', 'two', 'three']);
    expect(buffer.undo(at(0))).toBeNull();
    expect(buffer.redo(at(0))).toEqual(at(1, 1));
    expect(buffer.lines).toEqual(['tw', 'oh', 'three']);
    expect(buffer.redo(at(0))).toBeNull();
  });

  it('keeps typing in one line as one change, also after another change', () => {
    const buffer = new EditBuffer('one\ntwo', 10);
    buffer.start(at(0, 3));
    buffer.replace(1, 0, ['']);
    for (const text of ['n', 'ne', 'new']) buffer.replace(1, 1, [text]);
    buffer.finish(at(1, 3));
    expect(buffer.lines).toEqual(['one', 'new', 'two']);
    buffer.undo(at(1, 3));
    expect(buffer.lines).toEqual(['one', 'two']);
    buffer.redo(at(0));
    expect(buffer.lines).toEqual(['one', 'new', 'two']);
  });

  it('a new change drops the steps that were undone', () => {
    const buffer = new EditBuffer('one', 10);
    buffer.replace(0, 1, ['two']);
    buffer.finish(at(0));
    buffer.undo(at(0));
    buffer.replace(0, 1, ['three']);
    buffer.finish(at(0));
    expect(buffer.redo(at(0))).toBeNull();
    expect(buffer.lines).toEqual(['three']);
  });

  it('an undo closes the open step first', () => {
    const buffer = new EditBuffer('one', 10);
    buffer.replace(0, 1, ['two']);
    expect(buffer.undo(at(0, 3))).toEqual(at(0));
    expect(buffer.lines).toEqual(['one']);
    expect(buffer.redo(at(0))).toEqual(at(0, 3));
  });

  it('does not keep a step that changed nothing', () => {
    const buffer = new EditBuffer('one', 10);
    buffer.start(at(0));
    buffer.finish(at(0));
    buffer.replace(0, 1, ['on']);
    buffer.replace(0, 1, ['one']);
    buffer.finish(at(0));
    expect(buffer.dirty).toBe(false);
    expect(buffer.undo(at(0))).toBeNull();
  });

  it('keeps no more steps than it was told to', () => {
    const buffer = new EditBuffer('0', 3);
    for (let n = 1; n <= 5; n++) {
      buffer.replace(0, 1, [String(n)]);
      buffer.finish(at(0));
    }
    let undone = 0;
    while (buffer.undo(at(0))) undone++;
    expect(undone).toBe(3);
    expect(buffer.lines).toEqual(['2']);
  });

  it('says whether the lines differ from the saved ones', () => {
    const buffer = new EditBuffer('one', 2);
    expect(buffer.dirty).toBe(false);
    buffer.replace(0, 1, ['two']);
    expect(buffer.dirty).toBe(true);
    buffer.markSaved(at(0));
    expect(buffer.dirty).toBe(false);
    buffer.replace(0, 1, ['three']);
    buffer.finish(at(0));
    expect(buffer.dirty).toBe(true);
    buffer.undo(at(0));
    expect(buffer.dirty).toBe(false);
    buffer.undo(at(0));
    expect(buffer.dirty).toBe(true);
    buffer.redo(at(0));
    expect(buffer.dirty).toBe(false);
  });

  it('stays unsaved when the saved step can no longer be reached', () => {
    const buffer = new EditBuffer('0', 2);
    // Three steps after the lines were saved: the first is dropped, so
    // undoing the other two does not lead back to the saved lines.
    for (let n = 1; n <= 3; n++) {
      buffer.replace(0, 1, [String(n)]);
      buffer.finish(at(0));
    }
    while (buffer.undo(at(0)));
    expect(buffer.lines).toEqual(['1']);
    expect(buffer.dirty).toBe(true);
  });

  it('trims the ends of all lines as one step', () => {
    const text = 'one  \n\ttwo\t \nthree\n   \n  five\n';
    const buffer = new EditBuffer(text, 10);
    const told: number[][] = [];
    buffer.onChange = (...change) => told.push(change);
    expect(buffer.trimLineEnds(at(1, 6))).toBe(true);
    expect(buffer.lines).toEqual(['one', '\ttwo', 'three', '', '  five']);
    // One change, from the first to the last line that was trimmed.
    expect(told).toEqual([[0, 4, 4]]);
    expect(buffer.dirty).toBe(true);
    // One undo brings every line back, and the caret where it was.
    expect(buffer.undo(at(1, 4))).toEqual(at(1, 6));
    expect(buffer.text()).toBe(text);
    expect(buffer.dirty).toBe(false);
    // The step can be done again, with the caret at the end of its line.
    expect(buffer.redo(at(1, 6))).toEqual(at(1, 4));
    expect(buffer.lines[1]).toBe('\ttwo');
  });

  it('keeps no step when no line ends with a space or a tab', () => {
    const buffer = new EditBuffer('one\n  two\n', 10);
    buffer.onChange = () => {
      throw new Error('no line changed');
    };
    expect(buffer.trimLineEnds(at(0))).toBe(false);
    expect(buffer.dirty).toBe(false);
    expect(buffer.undo(at(0))).toBeNull();
  });
});

describe('words', () => {
  const text = 'let total = price(order);';

  it('finds the run of characters of one kind', () => {
    expect([runStart(text, 6), runEnd(text, 6)]).toEqual([4, 9]);
    expect([runStart(text, 3), runEnd(text, 3)]).toEqual([3, 4]);
    expect([runStart(text, 23), runEnd(text, 23)]).toEqual([23, 25]);
    expect(nextWordInLine(text, 4)).toBe(10);
    expect(nextWordInLine(text, 9)).toBe(10);
    expect(nextWordInLine(text, 23)).toBe(25);
    expect(firstNonBlank('\t  x')).toBe(3);
    expect(firstNonBlank('  ')).toBe(2);
  });

  const lines = ['if (a) {', '', '   ', '  b.c()', '}'];
  // The places a motion comes to when it is made `times` times from
  // `from`, as "line:column" texts.
  const walk = (
    step: (lines: readonly string[], pos: Pos) => Pos,
    from: [number, number],
    times: number,
  ) => {
    const seen: string[] = [];
    let pos = { line: from[0], col: from[1] };
    for (let n = 0; n < times; n++) {
      pos = step(lines, pos);
      seen.push(`${pos.line}:${pos.col}`);
    }
    return seen.join(' ');
  };

  it('goes forward by words as the key w does', () => {
    expect(walk(wordForward, [0, 0], 11)).toBe(
      '0:3 0:4 0:5 0:7 1:0 3:2 3:3 3:4 3:5 4:0 4:0',
    );
  });

  it('goes back by words as the key b does', () => {
    expect(walk(wordBackward, [4, 0], 10)).toBe(
      '3:5 3:4 3:3 3:2 1:0 0:7 0:5 0:4 0:3 0:0',
    );
    expect(wordBackward(lines, { line: 0, col: 0 })).toEqual({
      line: 0,
      col: 0,
    });
  });

  it('goes to the ends of words as the key e does', () => {
    expect(walk(wordEnd, [0, 0], 9)).toBe(
      '0:1 0:3 0:4 0:5 0:7 3:2 3:3 3:4 3:6',
    );
    expect(wordEnd(lines, { line: 4, col: 0 })).toEqual({ line: 4, col: 0 });
  });

  it('counts a character of two units as one', () => {
    const smile = 'a😀b';
    expect([widthAt(smile, 0), widthAt(smile, 1), widthAt(smile, 4)]).toEqual([
      1, 2, 0,
    ]);
    expect([
      widthBefore(smile, 0),
      widthBefore(smile, 1),
      widthBefore(smile, 3),
      widthBefore(smile, 4),
    ]).toEqual([0, 1, 2, 1]);
  });
});

describe('indentStep', () => {
  it('is a tab in a file indented with tabs', () => {
    expect(indentStep(['func a() {', '\tb()', '\t\tc()', '}'])).toBe('\t');
  });
  it('is the least indentation in a file indented with spaces', () => {
    expect(indentStep(['def a():', '    b()', '        c()'])).toBe('    ');
    expect(indentStep(['a:', '  b:', '    c: 1'])).toBe('  ');
  });
  it('is null in a file without indentation', () => {
    expect(indentStep(['a', 'b'])).toBeNull();
    // One space in front of the lines of a comment is not indentation.
    expect(indentStep(['/*', ' * note', ' */'])).toBeNull();
  });
});

describe('indentBySetting', () => {
  it('is a tab character, or the number of spaces that was chosen', () => {
    expect(indentBySetting('tabs', 2)).toBe('\t');
    expect(indentBySetting('spaces', 2)).toBe('  ');
    expect(indentBySetting('spaces', 8)).toBe('        ');
  });
});
