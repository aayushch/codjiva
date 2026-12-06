import { describe, expect, it } from 'vitest';
import { FileFind } from './file-find';
import type { NavSpan } from './ipc/types';

// A file of 100 lines in chunks of 10 lines: chunk k holds the lines
// 10k + 1 to 10k + 10. `lines` are the lines that hold a place, where a
// line listed twice holds two. `asked` records the chunks whose places
// were read.
function findIn(lines: number[]) {
  const spans: NavSpan[] = lines.map((line, at) => ({
    line,
    column: lines[at - 1] === line ? 5 : 0,
    endColumn: lines[at - 1] === line ? 7 : 2,
  }));
  const chunkOf = (index: number) =>
    Math.min(9, Math.max(0, Math.floor(index / 10)));
  const counts = new Map<number, number>();
  for (const span of spans) {
    const chunk = chunkOf(span.line - 1);
    counts.set(chunk, (counts.get(chunk) ?? 0) + 1);
  }
  const asked: number[] = [];
  const find = new FileFind(
    {
      stamp: 's',
      total: spans.length,
      capped: false,
      superseded: false,
      chunks: [...counts],
      ticks: [],
    },
    chunkOf,
    async (chunk) => {
      asked.push(chunk);
      return spans.filter((span) => chunkOf(span.line - 1) === chunk);
    },
  );
  return { find, asked, spans };
}

describe('FileFind', () => {
  it('gives a place by its index and reads only the chunk of that place', async () => {
    const { find, asked, spans } = findIn([3, 3, 8, 25, 61, 99]);
    expect(find.total).toBe(6);
    expect(await find.at(3)).toEqual(spans[3]);
    expect(asked).toEqual([2]);
    expect(await find.at(1)).toEqual(spans[1]);
    expect(await find.at(5)).toEqual(spans[5]);
    // The places of a chunk are read once.
    expect(await find.at(2)).toEqual(spans[2]);
    expect(asked).toEqual([2, 0, 9]);
    expect(await find.at(6)).toBeNull();
    expect(await find.at(-1)).toBeNull();
  });

  it('finds the first place on a line or below it', async () => {
    const { find, asked } = findIn([3, 3, 8, 25, 61, 99]);
    expect(await find.indexFrom(1)).toBe(0);
    expect(await find.indexFrom(4)).toBe(2);
    expect(await find.indexFrom(9)).toBe(3);
    // A line in a chunk without a place reads no chunk.
    asked.length = 0;
    expect(await find.indexFrom(35)).toBe(4);
    expect(asked).toEqual([]);
    expect(await find.indexFrom(99)).toBe(5);
    // Below the last place, the search starts again at the first.
    expect(await find.indexFrom(100)).toBe(0);
    expect(await findIn([]).find.indexFrom(1)).toBe(-1);
  });

  it('goes on from the line cursor as the Vim keys n and N do', async () => {
    const { find } = findIn([3, 3, 8, 25, 61, 99]);
    // On the line of the place the search is at: the one after, or before.
    expect(await find.indexBeside(3, 0, true)).toBe(1);
    expect(await find.indexBeside(3, 0, false)).toBe(5);
    expect(await find.indexBeside(99, 5, true)).toBe(0);
    // Away from that place: the first below, or the last above.
    expect(await find.indexBeside(3, 4, true)).toBe(2);
    expect(await find.indexBeside(40, 0, true)).toBe(4);
    expect(await find.indexBeside(40, 0, false)).toBe(3);
    expect(await find.indexBeside(8, -1, false)).toBe(1);
    expect(await find.indexBeside(99, -1, true)).toBe(0);
    expect(await find.indexBeside(2, -1, false)).toBe(5);
    expect(await findIn([]).find.indexBeside(1, -1, true)).toBe(-1);
  });

  it('gives the places on a range of lines', async () => {
    const { find, spans } = findIn([3, 3, 8, 25, 61, 99]);
    expect(await find.inLines(1, 10)).toEqual(spans.slice(0, 3));
    expect(await find.inLines(4, 25)).toEqual(spans.slice(2, 4));
    expect(await find.inLines(26, 60)).toEqual([]);
    expect(await find.inLines(8, 8)).toEqual([spans[2]]);
  });
});
