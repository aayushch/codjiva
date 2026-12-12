import { describe, expect, it } from 'vitest';
import { ChangedFind, type PieceCounts } from './changed-find';
import { FileFind } from './file-find';
import { findMatches } from './find';
import type { NavSpan } from './ipc/types';
import { Pieces, textPiece, type Piece } from './pieces';

// The lines of a made-up saved file. Every seventh line holds "needle",
// and every twenty-first holds it twice.
function savedLines(count: number): string[] {
  const lines: string[] = [];
  for (let at = 0; at < count; at++) {
    let text = `line ${at + 1}`;
    if (at % 7 === 0) text += ' needle';
    if (at % 21 === 0) text += ' and a needle';
    lines.push(text);
  }
  return lines;
}

// The answer of the core for a search of `lines` for "needle", for a file
// that is read in chunks of `perChunk` lines. Every tenth place has a
// tick. `asked` records the chunks whose places were read.
function coreFind(lines: string[], perChunk: number) {
  const spans = findMatches(lines, 'needle', false);
  const last = Math.floor((lines.length - 1) / perChunk);
  const chunkOf = (index: number) =>
    Math.min(last, Math.max(0, Math.floor(index / perChunk)));
  const counts = new Map<number, number>();
  for (const span of spans) {
    const chunk = chunkOf(span.line - 1);
    counts.set(chunk, (counts.get(chunk) ?? 0) + 1);
  }
  const ticks: { line: number; index: number }[] = [];
  for (let index = 0; index < spans.length; index += 10)
    ticks.push({ line: spans[index].line, index });
  const asked: number[] = [];
  const find = new FileFind(
    {
      stamp: 's',
      total: spans.length,
      capped: false,
      superseded: false,
      chunks: [...counts],
      ticks,
    },
    chunkOf,
    async (chunk) => {
      asked.push(chunk);
      return spans.filter((span) => chunkOf(span.line - 1) === chunk);
    },
  );
  return { find, asked };
}

// The lines of the text whose pieces are `pieces`, where `saved` are the
// lines of the saved file.
function textOf(pieces: Pieces, saved: string[]): string[] {
  const lines: string[] = [];
  for (const { piece } of pieces.over(0, pieces.count)) {
    if (piece.kind === 'text') lines.push(...piece.text);
    else lines.push(...saved.slice(piece.first, piece.first + piece.count));
  }
  return lines;
}

const typed = (...text: string[]): Piece =>
  textPiece(
    text,
    text.map(() => '\n' as const),
  );

const made = (
  base: FileFind,
  pieces: Pieces,
  counts: PieceCounts = new WeakMap(),
) =>
  ChangedFind.make(
    base,
    pieces.over(0, pieces.count),
    'needle',
    false,
    counts,
    () => false,
  );

// Every place of `find`, read one by one.
async function allOf(find: ChangedFind): Promise<NavSpan[]> {
  const places: NavSpan[] = [];
  for (let index = 0; index < find.total; index++) {
    const place = await find.at(index);
    if (place) places.push(place);
  }
  return places;
}

describe('ChangedFind', () => {
  it('gives the places of the core for a text without changes', async () => {
    const saved = savedLines(300);
    const { find: base } = coreFind(saved, 40);
    const find = await made(base, new Pieces(300, true));
    expect(find?.total).toBe(base.total);
    expect(await allOf(find!)).toEqual(findMatches(saved, 'needle', false));
    expect(find!.ticks).toEqual(base.ticks);
  });

  it('moves the places below added and removed lines, and searches the changed lines', async () => {
    const saved = savedLines(300);
    const { find: base } = coreFind(saved, 40);
    const pieces = new Pieces(300, true);
    // Line 1 holds two places and is changed to a line without one.
    pieces.splice(0, 1, [typed('changed')]);
    // Three lines are put in after line 50, two of them with a place.
    pieces.splice(50, 0, [typed('a needle', 'nothing', 'Needle needle')]);
    // The lines 100 to 119 of the text are removed.
    pieces.splice(99, 20, []);
    // A line is changed to one with a place.
    pieces.splice(200, 1, [typed('the last needle')]);
    const find = await made(base, pieces);
    const expected = findMatches(textOf(pieces, saved), 'needle', false);
    expect(find!.total).toBe(expected.length);
    expect(await allOf(find!)).toEqual(expected);
  });

  it('finds the places from a line, beside a line and in a run of lines', async () => {
    const saved = savedLines(300);
    const { find: base } = coreFind(saved, 40);
    const pieces = new Pieces(300, true);
    pieces.splice(10, 2, [typed('x needle', 'y', 'z needle needle')]);
    pieces.splice(150, 30, []);
    const find = (await made(base, pieces))!;
    const expected = findMatches(textOf(pieces, saved), 'needle', false);
    for (const line of [1, 2, 11, 12, 13, 14, 150, 151, 200, 271, 272, 400]) {
      const from = expected.findIndex((place) => place.line >= line);
      expect(await find.indexFrom(line)).toBe(Math.max(0, from));
      const below = expected.findIndex((place) => place.line > line);
      expect(await find.indexBeside(line, -1, true)).toBe(Math.max(0, below));
      let above = expected.length - 1;
      while (above >= 0 && expected[above].line >= line) above--;
      if (above < 0) above = expected.length - 1;
      expect(await find.indexBeside(line, -1, false)).toBe(above);
    }
    for (const [first, last] of [
      [1, 20],
      [9, 13],
      [13, 13],
      [140, 160],
      [260, 271],
    ])
      expect(await find.inLines(first, last)).toEqual(
        expected.filter((place) => place.line >= first && place.line <= last),
      );
    // From the place the search is at, the keys go to its neighbours, and
    // from the last place to the first.
    const at = expected.findIndex((place) => place.line === 13);
    expect(await find.indexBeside(13, at, true)).toBe(at + 1);
    expect(await find.indexBeside(13, at, false)).toBe(at - 1);
    const last = expected.length - 1;
    expect(await find.indexBeside(expected[last].line, last, true)).toBe(0);
  });

  it('keeps a tick of the core whose line is left, and gives each changed run with a place one tick', async () => {
    const saved = savedLines(300);
    const { find: base } = coreFind(saved, 40);
    const pieces = new Pieces(300, true);
    // The first tick of the core is on line 1, which is removed.
    pieces.splice(0, 1, []);
    pieces.splice(100, 0, [typed('no place', 'a needle')]);
    const find = (await made(base, pieces))!;
    const expected = findMatches(textOf(pieces, saved), 'needle', false);
    expect(find.ticks.length).toBe(base.ticks.length);
    for (const tick of find.ticks)
      expect(expected[tick.index].line).toBe(tick.line);
    expect(find.ticks.some((tick) => tick.line === 102)).toBe(true);
    const lines = find.ticks.map((tick) => tick.line);
    expect(lines).toEqual([...lines].sort((a, b) => a - b));
  });

  it('counts only the new pieces after a change of the text', async () => {
    const saved = savedLines(4000);
    const { find: base, asked } = coreFind(saved, 40);
    const pieces = new Pieces(4000, true);
    for (let at = 100; at < 4000; at += 100)
      pieces.splice(at, 1, [typed(`changed ${at}`)]);
    const counts: PieceCounts = new WeakMap();
    await made(base, pieces, counts);
    const before = asked.length;
    expect(before).toBeGreaterThan(30);
    // One more change cuts one piece of the file in two. Each of the two
    // new pieces asks for at most two chunks.
    pieces.splice(2050, 1, [typed('one more needle')]);
    const find = (await made(base, pieces, counts))!;
    expect(asked.length - before).toBeLessThanOrEqual(4);
    expect(await allOf(find)).toEqual(
      findMatches(textOf(pieces, saved), 'needle', false),
    );
  });

  it('stops when it is asked to', async () => {
    const saved = savedLines(300);
    const { find: base } = coreFind(saved, 40);
    const pieces = new Pieces(300, true);
    pieces.splice(10, 1, [typed('x')]);
    const find = await ChangedFind.make(
      base,
      pieces.over(0, pieces.count),
      'needle',
      false,
      new WeakMap(),
      () => true,
    );
    expect(find).toBeNull();
  });

  it('is made for 100,000 pieces without a long turn', async () => {
    const lines = 2_000_000;
    // A core that found one place on every 50th line, in chunks of 40,000
    // lines.
    const perChunk = 40_000;
    const chunkOf = (index: number) =>
      Math.min(lines / perChunk - 1, Math.max(0, Math.floor(index / perChunk)));
    const chunks: [number, number][] = [];
    for (let chunk = 0; chunk < lines / perChunk; chunk++)
      chunks.push([chunk, perChunk / 50]);
    const base = new FileFind(
      {
        stamp: 's',
        total: lines / 50,
        capped: false,
        superseded: false,
        chunks,
        ticks: [],
      },
      chunkOf,
      async (chunk) => {
        const spans: NavSpan[] = [];
        for (
          let line = chunk * perChunk + 1;
          spans.length < perChunk / 50;
          line += 50
        )
          spans.push({ line, column: 0, endColumn: 6 });
        return spans;
      },
    );
    const pieces = new Pieces(lines, true);
    for (let at = 20; at < lines; at += 40)
      pieces.splice(at, 1, [typed('changed needle')]);
    const parts = pieces.over(0, pieces.count);
    expect(parts.length).toBeGreaterThan(99_000);
    const counts: PieceCounts = new WeakMap();
    let start = performance.now();
    const first = await ChangedFind.make(
      base,
      parts,
      'needle',
      false,
      counts,
      () => false,
    );
    const firstMs = performance.now() - start;
    start = performance.now();
    const again = await ChangedFind.make(
      base,
      parts,
      'needle',
      false,
      counts,
      () => false,
    );
    const againMs = performance.now() - start;
    console.log(
      `ChangedFind for ${parts.length} pieces: first ${firstMs.toFixed(0)} ms, ` +
        `again ${againMs.toFixed(1)} ms`,
    );
    // The core found 40,000 places. Every 200th line holds one of them
    // and is changed, which leaves 30,000. The 50,000 changed lines hold
    // one place each.
    expect(first!.total).toBe(lines / 50 - lines / 200 + lines / 40);
    expect(again!.total).toBe(first!.total);
  }, 120_000);
});
