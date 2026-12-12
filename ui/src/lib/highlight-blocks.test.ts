import { describe, expect, it } from 'vitest';
import {
  closeColours,
  colourBlocks,
  colourText,
  openColours,
} from './highlight-blocks';

describe('colourText', () => {
  it('colours text from where a chunk starts and keeps nothing of it', async () => {
    const session = openColours('go');
    // The first chunk ends inside a comment.
    const blocks = await colourBlocks(
      session,
      0,
      ['package big\n/* a comment that goes on\n'],
      [true],
    );
    expect(blocks?.reached).toBe(1);
    // Text at the start of the second chunk is inside that comment.
    const inside = await colourText(
      session,
      1,
      'still the comment\nits end */\nfunc f() int { return 1 }',
      1,
    );
    expect(inside).toHaveLength(2);
    expect(inside![0]).toContain('tk-comment');
    expect(inside![1]).toContain('tk-keyword');
    // Text at the start of the first chunk is not.
    const outside = await colourText(session, 0, 'func g() {}', 0);
    expect(outside![0]).toContain('tk-keyword');
    // The second chunk is still coloured as it follows the first.
    const second = await colourBlocks(
      session,
      1,
      ['still the comment\n'],
      [true],
    );
    expect(second?.html[0]?.[0]).toContain('tk-comment');
    closeColours(session);
  });

  it('gives null for a chunk the highlighter has not reached', async () => {
    const session = openColours('go');
    expect(await colourText(session, 3, 'func f() {}', 0)).toBeNull();
    closeColours(session);
    expect(await colourText(session, 0, 'func f() {}', 0)).toBeNull();
  });

  it('colours the text of one chunk of 2 MiB', async () => {
    for (const [language, line] of [
      ['go', (at: number) => `func f${at}() int { return ${at} } // one line`],
      [
        'typescript',
        (at: number) =>
          `export const value${at}: number = compute(${at}, "text"); // note`,
      ],
    ] as const) {
      const lines: string[] = [];
      let bytes = 0;
      for (let at = 0; bytes < 2 * 1024 * 1024; at++) {
        lines.push(line(at));
        bytes += lines[at].length + 1;
      }
      const session = openColours(language);
      // The grammar is loaded by the first call.
      await colourText(session, 0, lines[0], 0);
      const start = performance.now();
      const html = await colourText(
        session,
        0,
        lines.join('\n'),
        lines.length - 100,
      );
      const took = performance.now() - start;
      console.log(
        `colourText ${language}: ${lines.length} lines, ` +
          `${(bytes / 1024 / 1024).toFixed(1)} MiB in ${took.toFixed(0)} ms`,
      );
      expect(html).toHaveLength(100);
      closeColours(session);
    }
  }, 120_000);
});
