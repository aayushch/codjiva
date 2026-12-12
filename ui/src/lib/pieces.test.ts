import { describe, expect, it } from 'vitest';
import { type Piece, PIECE_LINES, Pieces, textPiece } from './pieces';

// The changed text of `pieces` as a list of lines, where a line of the
// saved file is written as its index in that file with an "s" in front.
function shown(pieces: Pieces): string[] {
  const lines: string[] = [];
  for (const { piece } of pieces.over(0, pieces.count))
    for (let i = 0; i < piece.count; i++)
      lines.push(piece.kind === 'file' ? `s${piece.first + i}` : piece.text[i]);
  return lines;
}

// A piece of text with these lines, which end with a line feed and are no
// lines of the saved file.
const typed = (...lines: string[]) =>
  textPiece(
    lines,
    lines.map(() => '\n' as const),
  );

describe('Pieces.splice', () => {
  it('starts as one piece with every line of the saved file', () => {
    const pieces = new Pieces(5, true);
    expect(pieces.count).toBe(5);
    expect(pieces.length).toBe(1);
    expect(pieces.untouched).toBe(true);
    expect(shown(pieces)).toEqual(['s0', 's1', 's2', 's3', 's4']);
  });

  it('replaces lines in the middle of a piece', () => {
    const pieces = new Pieces(5, true);
    const removed = pieces.splice(2, 1, [typed('a', 'b')]);
    expect(shown(pieces)).toEqual(['s0', 's1', 'a', 'b', 's3', 's4']);
    expect(pieces.count).toBe(6);
    expect(pieces.length).toBe(3);
    expect(pieces.untouched).toBe(false);
    expect(removed).toEqual([{ kind: 'file', first: 2, count: 1 }]);
  });

  it('puts lines in and takes lines out at both ends', () => {
    const pieces = new Pieces(3, true);
    pieces.splice(0, 0, [typed('top')]);
    pieces.splice(4, 0, [typed('end')]);
    expect(shown(pieces)).toEqual(['top', 's0', 's1', 's2', 'end']);
    pieces.splice(0, 2, []);
    pieces.splice(2, 1, []);
    expect(shown(pieces)).toEqual(['s1', 's2']);
    expect(pieces.length).toBe(1);
  });

  it('makes neighbours one piece where it can', () => {
    const pieces = new Pieces(6, true);
    pieces.splice(2, 1, [typed('a')]);
    pieces.splice(3, 1, [typed('b')]);
    // The two typed lines are one piece of text.
    expect(pieces.length).toBe(3);
    expect(shown(pieces)).toEqual(['s0', 's1', 'a', 'b', 's4', 's5']);
    // Putting the lines of the file back leaves one piece of the file.
    pieces.splice(2, 2, [{ kind: 'file', first: 2, count: 2 }]);
    expect(pieces.length).toBe(1);
    expect(pieces.untouched).toBe(true);
    // Lines of the file that do not follow each other stay two pieces.
    pieces.splice(2, 1, []);
    expect(pieces.length).toBe(2);
    expect(shown(pieces)).toEqual(['s0', 's1', 's3', 's4', 's5']);
  });

  it('takes a change back when the removed pieces are put in again', () => {
    const pieces = new Pieces(10, true);
    pieces.splice(4, 0, [typed('x')]);
    const before = shown(pieces);
    const put = [typed('a', 'b', 'c')];
    const removed = pieces.splice(2, 5, put);
    expect(shown(pieces)).toEqual([
      's0',
      's1',
      'a',
      'b',
      'c',
      's6',
      's7',
      's8',
      's9',
    ]);
    pieces.splice(2, 3, removed);
    expect(shown(pieces)).toEqual(before);
  });

  it('holds no text for lines that are removed', () => {
    const pieces = new Pieces(5_000_000, true);
    const removed = pieces.splice(10, 4_000_000, []);
    expect(pieces.count).toBe(1_000_000);
    expect(pieces.textLength).toBe(0);
    expect(removed).toEqual([{ kind: 'file', first: 10, count: 4_000_000 }]);
    expect(pieces.at(10)).toEqual({
      piece: { kind: 'file', first: 4_000_010, count: 999_990 },
      within: 0,
    });
  });

  it('keeps long text as several pieces', () => {
    const pieces = new Pieces(2, true);
    const lines = Array.from({ length: PIECE_LINES }, (_, at) => `l${at}`);
    pieces.splice(1, 0, [typed(...lines)]);
    pieces.splice(1, 0, [typed('one more')]);
    // The piece of PIECE_LINES lines is full, so the line is a piece of
    // its own.
    expect(pieces.length).toBe(4);
    expect(pieces.count).toBe(PIECE_LINES + 3);
    expect(shown(pieces).slice(0, 3)).toEqual(['s0', 'one more', 'l0']);
  });

  it('gives the pieces over a range of lines', () => {
    const pieces = new Pieces(10, true);
    pieces.splice(5, 0, [typed('a', 'b')]);
    const over = pieces.over(4, 7);
    expect(
      over.map((one) => [one.start, one.piece.kind, one.piece.count]),
    ).toEqual([
      [0, 'file', 5],
      [5, 'text', 2],
    ]);
    expect(pieces.over(7, 8)[0].start).toBe(7);
    expect(pieces.over(20, 30)).toEqual([]);
    expect(pieces.at(12)).toBeNull();
    expect(pieces.at(-1)).toBeNull();
  });
});

describe('the lines of the saved file in the changed text', () => {
  // Lines 1 to 10 of the saved file, where line 3 was changed, line 4
  // removed, and a new line put in above line 8.
  function changed(): Pieces {
    const pieces = new Pieces(10, true);
    pieces.splice(2, 2, [textPiece(['three'], ['\n'], [3])]);
    pieces.splice(6, 0, [typed('new')]);
    return pieces;
  }

  it('translates a line of the changed text', () => {
    const pieces = changed();
    expect(shown(pieces)).toEqual([
      's0',
      's1',
      'three',
      's4',
      's5',
      's6',
      'new',
      's7',
      's8',
      's9',
    ]);
    expect(pieces.savedLine(2)).toBe(2);
    expect(pieces.savedLine(3)).toBe(3);
    expect(pieces.savedLine(4)).toBe(5);
    expect(pieces.savedLine(7)).toBeNull();
    expect(pieces.savedLine(8)).toBe(8);
    expect(pieces.savedLine(11)).toBeNull();
    expect(pieces.untouchedLine(2)).toBe(true);
    expect(pieces.untouchedLine(3)).toBe(false);
    expect(pieces.untouchedLine(7)).toBe(false);
  });

  it('translates a line of the saved file', () => {
    const pieces = changed();
    expect(pieces.shownLine(1)).toBe(1);
    expect(pieces.shownLine(3)).toBe(3);
    expect(pieces.shownLine(4)).toBeNull();
    expect(pieces.shownLine(5)).toBe(4);
    expect(pieces.shownLine(8)).toBe(8);
    expect(pieces.shownLine(10)).toBe(10);
    expect(pieces.shownLine(11)).toBeNull();
    expect(pieces.shownLine(0)).toBeNull();
  });

  it('gives the nearest line for a line that has none', () => {
    const pieces = changed();
    // The new line is no line of the saved file: the next one below is.
    expect(pieces.savedLineNear(7)).toBe(8);
    expect(pieces.savedLineNear(3)).toBe(3);
    // The removed line 4: the next line of the saved file that is left.
    expect(pieces.shownLineNear(4)).toBe(4);
    expect(pieces.shownLineNear(5)).toBe(4);
    // With the end of the file removed, the nearest line above counts.
    pieces.splice(7, 3, [typed('last')]);
    expect(pieces.savedLineNear(8)).toBe(7);
    expect(pieces.shownLineNear(9)).toBe(6);
    // Nothing of the saved file is left.
    const none = new Pieces(3, true);
    none.splice(0, 3, [typed('only')]);
    expect(none.savedLineNear(1)).toBe(1);
    expect(none.shownLineNear(2)).toBe(1);
  });
});

describe('Pieces.forSave', () => {
  it('names the lines of the file and writes the text with its breaks', () => {
    const pieces = new Pieces(10, true);
    pieces.splice(2, 2, [textPiece(['a', 'b'], ['\n', '\r\n'], [3, 0])]);
    expect(pieces.forSave('\n')).toEqual([
      { kind: 'file', first: 0, lines: 2, bare: false },
      { kind: 'text', text: 'a\nb\r\n' },
      { kind: 'file', first: 4, lines: 6, bare: false },
    ]);
  });

  it('keeps a file without a last line break without one', () => {
    // The last line of the saved file, line 3, has no line break.
    const pieces = new Pieces(4, false);
    expect(pieces.forSave('\n')).toEqual([
      { kind: 'file', first: 0, lines: 4, bare: false },
    ]);
    // A line after it: the old last line gets a line break, and the new
    // last line has none.
    pieces.splice(4, 0, [typed('end')]);
    expect(pieces.forSave('\r\n')).toEqual([
      { kind: 'file', first: 0, lines: 4, bare: false },
      { kind: 'text', text: '\r\nend' },
    ]);
    // The old last line removed: the line that is last now is written
    // without its line break.
    const cut = new Pieces(4, false);
    cut.splice(3, 1, []);
    expect(cut.forSave('\n')).toEqual([
      { kind: 'file', first: 0, lines: 3, bare: true },
    ]);
    // The old last line moved up is followed by a line break.
    const moved = new Pieces(4, false);
    moved.splice(0, 3, []);
    moved.splice(1, 0, [{ kind: 'file', first: 0, count: 1 }]);
    expect(moved.forSave('\n')).toEqual([
      { kind: 'file', first: 3, lines: 1, bare: false },
      { kind: 'text', text: '\n' },
      { kind: 'file', first: 0, lines: 1, bare: true },
    ]);
  });

  it('writes text that follows text as one part', () => {
    const pieces = new Pieces(1, true);
    const lines = Array.from({ length: PIECE_LINES }, () => 'x');
    pieces.splice(1, 0, [typed(...lines), typed('y')]);
    const parts = pieces.forSave('\n');
    expect(parts.length).toBe(2);
    expect(parts[1].kind).toBe('text');
  });
});

describe('what a change costs', () => {
  it(
    'does not grow with the lines of the file, and little with the pieces',
    {
      timeout: 120_000,
    },
    () => {
      // 10,000 changed lines, each between two lines of the file, make
      // 20,000 pieces. CHANGED_LINES in the environment gives another
      // number of changed lines to measure with.
      const changedLines = Number(process.env.CHANGED_LINES ?? 10_000);
      const pieces = new Pieces(10_000_000, true);
      for (let at = 0; at < changedLines; at++)
        pieces.splice(at * 50 + 1, 1, [typed(`changed ${at}`)]);
      expect(pieces.length).toBeGreaterThan(2 * changedLines - 2);
      const one = (): Piece[] => [typed('typed text')];
      const began = performance.now();
      const rounds = 200;
      for (let round = 0; round < rounds; round++)
        pieces.splice(changedLines * 25 + round * 50, 1, one());
      const each = (performance.now() - began) / rounds;
      console.log(
        `one change with ${pieces.length} pieces: ${each.toFixed(3)} ms`,
      );
      expect(each).toBeLessThan(20);

      // A change inside a piece of text of PIECE_LINES lines.
      const text = new Pieces(10, true);
      const lines = Array.from(
        { length: PIECE_LINES },
        (_, at) => `line ${at}`,
      );
      text.splice(5, 0, [typed(...lines)]);
      const start = performance.now();
      for (let round = 0; round < rounds; round++)
        text.splice(5 + ((round * 37) % PIECE_LINES), 1, one());
      const inText = (performance.now() - start) / rounds;
      console.log(
        `one change in a piece of ${PIECE_LINES} lines: ${inText.toFixed(3)} ms`,
      );
      expect(inText).toBeLessThan(20);
    },
  );
});
