import { describe, expect, it } from 'vitest';
import type { LinesInfo, Paint, PaintedChunk, SyntaxInfo } from './ipc/types';
import { layeredHtml, LinePaint, paintedHtml, paintLook } from './line-paint';
import type { SourceFile } from './source-file';

const paint = (style: string, more: Partial<Paint> = {}): Paint => ({
  name: style,
  style,
  bold: false,
  italic: false,
  underline: false,
  fill: false,
  line: false,
  ...more,
});

const SYNTAX: SyntaxInfo = {
  id: 'levels',
  name: 'Log levels',
  builtin: true,
  ships: true,
  paints: [paint('error', { line: true }), paint('cyan'), paint('#f80')],
  problems: [],
  hasRecord: false,
  version: 'v1',
};

// A file of `count` lines in chunks of 10 lines. Only what a LinePaint
// reads of a SourceFile is there.
function fileOf(count: number) {
  const info = { relPath: 'app.log', stamp: 's1', lines: count } as LinesInfo;
  const file = {
    info,
    chunkOf: (index: number) =>
      Math.min(Math.floor(index / 10), Math.ceil(info.lines / 10) - 1),
    linesOfChunk: (chunk: number) => [
      chunk * 10,
      Math.min(info.lines, chunk * 10 + 10),
    ],
  };
  return file as unknown as SourceFile & { info: LinesInfo };
}

const settle = () => new Promise((done) => setTimeout(done, 0));

describe('paintedHtml', () => {
  it('wraps each place in a span with the look of its rule', () => {
    const html = paintedHtml(
      'a<b req=00ff done',
      [
        [0, 3, 2],
        [8, 12, 3],
      ],
      SYNTAX.paints,
    );
    expect(html).toBe(
      '<span class="lp lp-cyan">a&lt;b</span> req=' +
        '<span class="lp lp-own" style="--lp:#f80">00ff</span> done',
    );
  });

  it('cuts a place that reaches past the end of the line', () => {
    expect(paintedHtml('abc', [[1, 9, 2]], SYNTAX.paints)).toBe(
      'a<span class="lp lp-cyan">bc</span>',
    );
    expect(paintedHtml('abc', [[5, 9, 2]], SYNTAX.paints)).toBe('abc');
  });

  it('names the look of a whole line', () => {
    const look = paintLook(paint('warn', { fill: true, bold: true }), 'row');
    expect(look).toEqual({
      classes: 'lp-row lp-warn lp-bold lp-fill',
      style: '',
    });
  });
});

describe('layeredHtml', () => {
  it('marks the matches of a filter over the places of a syntax', () => {
    // The syntax paints "bcd", and the filter matches "cde".
    expect(layeredHtml('abcdef', [[1, 4, 2]], SYNTAX.paints, [[2, 5]])).toBe(
      'a<span class="lp lp-cyan">b</span>' +
        '<mark class="flt-hit"><span class="lp lp-cyan">cd</span></mark>' +
        '<mark class="flt-hit">e</mark>f',
    );
    expect(layeredHtml('a<b', [], SYNTAX.paints, [])).toBe('a&lt;b');
    expect(layeredHtml('', [], SYNTAX.paints, [])).toBe('');
  });
});

describe('a LinePaint', () => {
  it('paints a chunk once and gives the rule and the places of a line', async () => {
    const asked: unknown[][] = [];
    const file = fileOf(25);
    const painter = new LinePaint(file, SYNTAX, {
      paint: async (path, chunk, stamp, syntax, from, carried) => {
        asked.push([chunk, from, carried]);
        return {
          stamp,
          version: 'v1',
          chunk,
          start: 0,
          tail: 100,
          complete: 10,
          lines: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
          spans: [[2, 0, 2, 2]],
        } satisfies PaintedChunk;
      },
    });
    let changes = 0;
    painter.onChange = () => changes++;
    expect(painter.rowOf(11)).toBeUndefined();
    painter.want(11, 14);
    painter.want(11, 14);
    await settle();
    expect(asked).toEqual([[1, undefined, undefined]]);
    expect(changes).toBe(1);
    expect(painter.rowOf(11)?.style).toBe('error');
    expect(painter.rowOf(12)).toBeUndefined();
    expect(painter.htmlOf(12, 'abc')).toBe(
      '<span class="lp lp-cyan">ab</span>c',
    );
    expect(painter.htmlOf(13, 'abc')).toBeUndefined();
    // A chunk that is not painted has no answer.
    expect(painter.rowOf(1)).toBeUndefined();
  });

  it('paints only the lines that were added to a chunk that grew', async () => {
    const asked: unknown[][] = [];
    const file = fileOf(3);
    const answers: PaintedChunk[] = [
      {
        stamp: 's1',
        version: 'v1',
        chunk: 0,
        start: 0,
        tail: 20,
        // The third line has no line feed yet.
        complete: 2,
        lines: [1, 0, 0],
        spans: [[2, 0, 1, 2]],
      },
      {
        stamp: 's1',
        version: 'v1',
        chunk: 0,
        start: 20,
        tail: 40,
        complete: 2,
        lines: [1, 0],
        spans: [[1, 1, 2, 2]],
      },
    ];
    const painter = new LinePaint(file, SYNTAX, {
      paint: async (path, chunk, stamp, syntax, from, carried) => {
        asked.push([chunk, from, carried]);
        return answers.shift()!;
      },
    });
    painter.want(0, 3);
    await settle();
    expect(painter.htmlOf(2, 'xy')).toBe('<span class="lp lp-cyan">x</span>y');
    file.info.lines = 4;
    painter.grew();
    await settle();
    // Asked from the line without a line feed on, with the rule of the
    // line in front of it.
    expect(asked).toEqual([
      [0, undefined, undefined],
      [0, 20, 0],
    ]);
    expect(painter.rowOf(0)?.style).toBe('error');
    expect(painter.rowOf(2)?.style).toBe('error');
    expect(painter.htmlOf(2, 'xy')).toBeUndefined();
    expect(painter.htmlOf(3, 'xy')).toBe('x<span class="lp lp-cyan">y</span>');
  });

  it('is stale when the core painted with another version of the syntax', async () => {
    const painter = new LinePaint(fileOf(3), SYNTAX, {
      paint: async (path, chunk, stamp) => ({
        stamp,
        version: 'v2',
        chunk,
        start: 0,
        tail: 0,
        complete: 3,
        lines: [1, 1, 1],
        spans: [],
      }),
    });
    painter.want(0, 3);
    await settle();
    expect(painter.stale).toBe(true);
    expect(painter.rowOf(0)).toBeUndefined();
  });
});
