import { describe, expect, it } from 'vitest';
import { Editor } from './edit-keys';
import { Pieces } from './pieces';
import {
  type SavedLines,
  WINDOW_MARGIN,
  WINDOW_RADIUS,
  WindowBuffer,
} from './window-buffer';
import type { LineEnding } from './whitespace';

// A saved file whose lines are all in memory. `text` is the text of the
// file. Every line that ends with a carriage return and a line feed keeps
// the carriage return, as a chunk of the core has it.
function savedFile(text: string): SavedLines & {
  lines: string[];
  finalFeed: boolean;
  missing: Set<number>;
  cut: Set<number>;
} {
  const finalFeed = text.endsWith('\n');
  const lines = (finalFeed ? text.slice(0, -1) : text).split('\n');
  const missing = new Set<number>();
  const cut = new Set<number>();
  return {
    lines,
    finalFeed,
    missing,
    cut,
    textOf: (line) => (missing.has(line) ? undefined : lines[line - 1]),
    endingOf(index): LineEnding | null {
      if (missing.has(index + 1)) return null;
      const windows = lines[index].endsWith('\r');
      if (index === lines.length - 1 && !finalFeed) return 'none';
      return windows ? 'crlf' : 'lf';
    },
    isCut: (line) => cut.has(line),
  };
}

// A buffer over the saved file with the text `text`, and an editor with
// the caret on the line with the index `line`.
function open(text: string, line = 0, vim = true) {
  const saved = savedFile(text);
  const pieces = new Pieces(saved.lines.length, saved.finalFeed);
  const buffer = new WindowBuffer(pieces, saved, '\n', 100);
  expect(buffer.ensure(line)).toBe(true);
  const editor = new Editor(buffer, vim, { line: line - buffer.first, col: 0 });
  return { saved, pieces, buffer, editor };
}

// The whole changed text, as a save would write it.
function written(
  pieces: Pieces,
  saved: { lines: string[]; finalFeed: boolean },
) {
  let text = '';
  for (const part of pieces.forSave('\n')) {
    if (part.kind === 'text') {
      text += part.text;
      continue;
    }
    const lines = saved.lines.slice(part.first, part.first + part.lines);
    const last = part.first + part.lines === saved.lines.length;
    let piece = lines.join('\n') + (last && !saved.finalFeed ? '' : '\n');
    if (part.bare) piece = piece.replace(/\r?\n$/, '');
    text += piece;
  }
  return text;
}

// A file of `count` lines, "line 0" to the last, that ends with a line
// feed.
const numbered = (count: number) =>
  Array.from({ length: count }, (_, at) => `line ${at}`).join('\n') + '\n';

describe('WindowBuffer', () => {
  it('gives the editor the lines around the caret', () => {
    const { buffer } = open(numbered(5000), 2500);
    expect(buffer.first).toBe(2500 - WINDOW_RADIUS);
    expect(buffer.lines.length).toBe(2 * WINDOW_RADIUS + 1);
    expect(buffer.lines[WINDOW_RADIUS]).toBe('line 2500');
    // Near the start of the file the window starts with the file.
    expect(buffer.ensure(10)).toBe(true);
    expect(buffer.first).toBe(0);
    expect(buffer.lines[10]).toBe('line 10');
  });

  it('is made again when the caret comes near its edge', () => {
    const { buffer } = open(numbered(5000), 2500);
    const first = buffer.first;
    expect(buffer.ensure(2500 + WINDOW_RADIUS - WINDOW_MARGIN)).toBe(true);
    expect(buffer.first).toBe(first);
    expect(buffer.ensure(2500 + WINDOW_RADIUS - WINDOW_MARGIN + 1)).toBe(true);
    expect(buffer.first).toBe(first + WINDOW_RADIUS - WINDOW_MARGIN + 1);
  });

  it('cannot be made while a line it needs is not in memory', () => {
    const { buffer, saved } = open(numbered(5000), 100);
    saved.missing.add(3000);
    expect(buffer.ensure(2900)).toBe(false);
    // The window it had stays.
    expect(buffer.first).toBe(0);
    saved.missing.clear();
    expect(buffer.ensure(2900)).toBe(true);
    expect(buffer.lines[2900 - buffer.first]).toBe('line 2900');
  });

  it('makes the changes of the editor in the pieces', () => {
    const { buffer, editor, pieces, saved } = open(numbered(1000), 500);
    editor.key('A');
    editor.setLine('line 500!', 9);
    editor.newline();
    editor.setLine('new', 3);
    editor.escape();
    expect(pieces.count).toBe(1001);
    expect(buffer.lines[500 - buffer.first]).toBe('line 500!');
    expect(buffer.lines[501 - buffer.first]).toBe('new');
    const text = written(pieces, saved).split('\n');
    expect(text.slice(499, 503)).toEqual([
      'line 499',
      'line 500!',
      'new',
      'line 501',
    ]);
    expect(pieces.savedLine(501)).toBe(501);
    expect(pieces.savedLine(502)).toBeNull();
    expect(pieces.savedLine(503)).toBe(502);
    expect(buffer.dirty).toBe(true);
    // Only the changed lines are held as text.
    expect(pieces.textLength).toBe('line 500!new'.length);
  });

  it('tells of each change with its place in the whole text', () => {
    const { buffer, editor } = open(numbered(1000), 500);
    const told: number[][] = [];
    buffer.onChange = (at, removed, added) => told.push([at, removed, added]);
    editor.key('d');
    editor.key('d');
    editor.key('O');
    expect(told).toEqual([
      [500, 1, 0],
      [500, 0, 1],
    ]);
  });

  it('leaves a line that keeps its text a line of the file', () => {
    const { editor, pieces } = open(numbered(1000), 500);
    // Enter at the start of a line puts an empty line in above it.
    editor.key('I');
    editor.newline();
    editor.escape();
    expect(pieces.savedLine(501)).toBeNull();
    expect(pieces.savedLine(502)).toBe(501);
    expect(pieces.untouchedLine(502)).toBe(true);
  });

  it('takes steps back and makes them again', () => {
    const { buffer, editor, pieces, saved } = open(numbered(1000), 500);
    const before = written(pieces, saved);
    editor.key('d');
    editor.key('d');
    editor.key('x');
    const after = written(pieces, saved);
    expect(editor.undo()).toBe(true);
    expect(editor.undo()).toBe(true);
    expect(written(pieces, saved)).toBe(before);
    expect(pieces.untouched).toBe(true);
    expect(buffer.dirty).toBe(false);
    expect(buffer.target).toEqual({ line: 500, col: 0 });
    expect(editor.undo()).toBe(false);
    expect(editor.redo()).toBe(true);
    expect(editor.redo()).toBe(true);
    expect(written(pieces, saved)).toBe(after);
    expect(buffer.dirty).toBe(true);
  });

  it('takes a step back whose lines are not in the window', () => {
    const { buffer, editor, pieces, saved } = open(numbered(5000), 100);
    editor.key('d');
    editor.key('d');
    // The caret goes far away, and the window with it.
    expect(buffer.ensure(4000)).toBe(true);
    editor.place({ line: 4000 - buffer.first, col: 0 });
    expect(buffer.lines[4000 - buffer.first]).toBe('line 4001');
    expect(editor.undo()).toBe(true);
    expect(buffer.target).toEqual({ line: 100, col: 0 });
    expect(buffer.ready).toBe(true);
    expect(buffer.lines[100 - buffer.first]).toBe('line 100');
    expect(written(pieces, saved)).toBe(numbered(5000));
    // The lines the step brings back are not in memory: the step is
    // taken back all the same, and the window is made later.
    editor.redo();
    buffer.ensure(4000);
    saved.missing.add(100);
    expect(editor.undo()).toBe(true);
    expect(buffer.ready).toBe(false);
    expect(buffer.target).toEqual({ line: 100, col: 0 });
    expect(pieces.untouched).toBe(true);
    saved.missing.clear();
    expect(buffer.ensure(100)).toBe(true);
    expect(buffer.lines[100 - buffer.first]).toBe('line 100');
  });

  it('forgets a step that left the text as it was', () => {
    const { buffer, editor, pieces } = open(numbered(1000), 500, false);
    editor.setLine('line 500x', 9);
    editor.setLine('line 500', 8);
    editor.moveTyping(editor.pos);
    expect(pieces.untouched).toBe(true);
    expect(buffer.dirty).toBe(false);
    expect(editor.undo()).toBe(false);
  });

  it('keeps the line break of each line', () => {
    const saved = 'one\r\ntwo\r\nthree\nfour';
    const { editor, pieces, saved: file } = open(saved, 0);
    // A changed line keeps its line break, and so does the line that is
    // divided from it.
    editor.key('A');
    editor.setLine('one!', 4);
    editor.newline();
    editor.setLine('more', 4);
    editor.escape();
    expect(written(pieces, file)).toBe('one!\r\nmore\r\ntwo\r\nthree\nfour');
    // A line after the last line, which has no line break: the old last
    // line gets the line break of the buffer.
    const end = open(saved, 3);
    end.editor.key('o');
    end.editor.setLine('five', 4);
    end.editor.escape();
    expect(written(end.pieces, end.saved)).toBe(
      'one\r\ntwo\r\nthree\nfour\nfive',
    );
  });

  it('does not change a line whose text is not all in memory', () => {
    const { buffer, editor, pieces, saved } = open(numbered(100), 50);
    saved.cut.add(51);
    saved.lines[60] = 'bytes � here';
    buffer.ready = false;
    expect(buffer.ensure(50)).toBe(true);
    editor.key('x');
    expect(buffer.refused).toBe(true);
    expect(pieces.untouched).toBe(true);
    expect(buffer.isLocked(50)).toBe(true);
    expect(buffer.isLocked(60)).toBe(true);
    expect(buffer.isLocked(61)).toBe(false);
    // Joining the line below to the line above it would lose its end.
    buffer.refused = false;
    editor.place({ line: 49, col: 0 });
    editor.joinNext();
    expect(buffer.refused).toBe(true);
    expect(pieces.untouched).toBe(true);
  });

  it('replaces text over any number of lines without reading them', () => {
    const { buffer, editor, pieces, saved } = open(numbered(5000), 10, false);
    const before = written(pieces, saved);
    // The lines in the middle are not in memory.
    for (let line = 1000; line < 4000; line++) saved.missing.add(line);
    const first = saved.lines[9];
    const last = saved.lines[4499];
    const caret = buffer.replaceText(
      editor.pos,
      { line: 9, col: 2 },
      { line: 4499, col: 3 },
      'new\nend',
      false,
    );
    expect(caret && caret.line + buffer.first).toBe(10);
    expect(pieces.count).toBe(5000 - 4491 + 2);
    saved.missing.clear();
    const now = written(pieces, saved).split('\n');
    expect(now.slice(9, 11)).toEqual([
      first.slice(0, 2) + 'new',
      'end' + last.slice(3),
    ]);
    editor.place(caret!);
    editor.undo();
    expect(written(pieces, saved)).toBe(before);
    expect(buffer.dirty).toBe(false);
  });

  it('removes the whole text and brings it back', () => {
    const { buffer, editor, pieces, saved } = open(numbered(5000), 0, false);
    const before = written(pieces, saved);
    saved.missing.add(5000);
    const end = { line: 4999, col: Infinity };
    const start = { line: 0, col: 0 };
    expect(buffer.replaceText(editor.pos, start, end, '', false)).toEqual(
      start,
    );
    expect(pieces.count).toBe(1);
    expect(buffer.lines).toEqual(['']);
    saved.missing.clear();
    editor.undo();
    expect(written(pieces, saved)).toBe(before);
  });

  it('keeps what is typed over selected code as one step', () => {
    const { buffer, editor, pieces, saved } = open(numbered(100), 5, false);
    const before = written(pieces, saved);
    const from = { line: 5, col: 0 };
    const to = { line: 8, col: 1 };
    editor.place(buffer.replaceText(editor.pos, from, to, 'x', true)!);
    const { col } = editor.pos;
    const line = buffer.lines[editor.pos.line];
    editor.setLine(line.slice(0, col) + 'y' + line.slice(col), col + 1);
    expect(written(pieces, saved).split('\n')[5]).toMatch(/^xy/);
    editor.undo();
    expect(written(pieces, saved)).toBe(before);
  });

  it('does not replace a part of a line that cannot be changed', () => {
    const { buffer, editor, pieces, saved } = open(numbered(100), 5, false);
    saved.cut.add(9);
    const from = { line: 5, col: 0 };
    const to = { line: 8, col: 1 };
    expect(buffer.replaceText(editor.pos, from, to, '', false)).toBeNull();
    expect(buffer.refused).toBe(true);
    expect(pieces.untouched).toBe(true);
  });

  it('holds pasted text of many lines as pieces', () => {
    const { buffer, editor, pieces, saved } = open(numbered(1000), 500, false);
    const pasted = Array.from({ length: 20_000 }, (_, at) => `p${at}`);
    editor.insertText(pasted.join('\n'));
    expect(pieces.count).toBe(1000 + pasted.length - 1);
    expect(editor.pos.line + buffer.first).toBe(500 + pasted.length - 1);
    // The window holds the pasted lines until it is made again.
    expect(buffer.ensure(editor.pos.line + buffer.first)).toBe(true);
    expect(buffer.lines.length).toBeLessThanOrEqual(2 * WINDOW_RADIUS + 1);
    const text = written(pieces, saved).split('\n');
    expect(text[500]).toBe('p0');
    expect(text[500 + pasted.length - 1]).toBe('p19999line 500');
    expect(editor.undo()).toBe(true);
    expect(pieces.untouched).toBe(true);
  });

  it('keeps at most the steps it is told to keep', () => {
    const saved = savedFile(numbered(100));
    const pieces = new Pieces(100, true);
    const buffer = new WindowBuffer(pieces, saved, '\n', 3);
    buffer.ensure(0);
    const editor = new Editor(buffer, true, { line: 0, col: 0 });
    for (let i = 0; i < 5; i++) editor.key('x');
    let undone = 0;
    while (editor.undo()) undone++;
    expect(undone).toBe(3);
    // The text is not the saved file, because two steps were dropped.
    expect(buffer.dirty).toBe(true);
  });

  it('makes a window in a time that does not grow with the file', () => {
    const { buffer } = open(numbered(2_000_000), 1_000_000);
    const rounds = 200;
    const began = performance.now();
    for (let round = 0; round < rounds; round++) {
      buffer.ready = false;
      buffer.ensure(500_000 + round * 1000);
    }
    const each = (performance.now() - began) / rounds;
    console.log(
      `a window of ${buffer.lines.length} lines: ${each.toFixed(3)} ms`,
    );
    expect(each).toBeLessThan(20);
  });
});
