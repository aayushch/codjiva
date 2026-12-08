import { describe, expect, it } from 'vitest';
import { colourLines } from './highlight-core';
import { lineColours, type LineAnswer } from './edit-colours';

// Colours `lines` as a file the user changes, makes `edits` one after the
// other, and returns the lines as HTML when nothing is left to colour,
// with the number of lines each answer after the last edit held.
async function coloured(
  language: string,
  lines: string[],
  edits: [at: number, removed: number, added: string[]][] = [],
) {
  const now = lines.slice();
  const html: string[] = now.map(() => '');
  let sizes: number[] = [];
  let version = 0;
  let idle: () => void = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const session = lineColours(language, now, (answer: LineAnswer) => {
    // No edit is made while an answer is on its way, so every answer
    // counts in the lines as they are now.
    expect(answer.version).toBe(version);
    answer.html.forEach((line, i) => (html[answer.at + i] = line));
    sizes.push(answer.html.length);
    clearTimeout(timer);
    timer = setTimeout(() => idle(), 60);
  });
  const settle = () => new Promise<void>((done) => (idle = done));
  await settle();
  for (const [at, removed, added] of edits) {
    now.splice(at, removed, ...added);
    html.splice(at, removed, ...added.map(() => ''));
    sizes = [];
    version++;
    session.edit(at, removed, added);
    await settle();
  }
  session.close();
  return { html, now, sizes };
}

const CODE = [
  'function total(order) {',
  '  const rates = [1, 2, (3 + 4)];',
  '  /* a note',
  '     over two lines */',
  '  return rates.map((rate) => {',
  '    return rate * order.count;',
  '  });',
  '}',
  '',
  'const text = `a ${total({ count: 2 })} b`;',
];

describe('lineColours', () => {
  it('colours a file as colouring the whole file does', async () => {
    const { html } = await coloured('typescript', CODE);
    expect(html).toEqual(await colourLines(CODE.join('\n'), 'typescript'));
  });

  it('colours a changed file as colouring the new file does', async () => {
    const { html, now } = await coloured('typescript', CODE, [
      [1, 1, ['  const rates = [1, 2];']],
      [5, 1, ['    const each = rate * order.count;', '    return each;']],
      [8, 2, []],
      [0, 0, ['// made for a test', '']],
    ]);
    expect(html).toEqual(await colourLines(now.join('\n'), 'typescript'));
  });

  it('colours one line again after a change that stays in its line', async () => {
    const { sizes } = await coloured('typescript', CODE, [
      [5, 1, ['    return rate * order.count + 1;']],
    ]);
    expect(sizes).toEqual([1]);
  });

  it('colours the lines below a comment that is opened', async () => {
    const { html, now, sizes } = await coloured('typescript', CODE, [
      [4, 1, ['  /* return rates.map((rate) => {']],
    ]);
    expect(html).toEqual(await colourLines(now.join('\n'), 'typescript'));
    // Everything from the changed line to the end of the file.
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(6);
  });

  it('colours the brackets below a bracket that is removed', async () => {
    const { html, now } = await coloured('typescript', CODE, [
      [0, 1, ['function total(order)']],
    ]);
    expect(html).toEqual(await colourLines(now.join('\n'), 'typescript'));
  });

  it('writes a file in a language without a grammar as it is', async () => {
    const session = lineColours('nothing', ['a < b'], () => {
      throw new Error('a file without a grammar has no answer');
    });
    await new Promise((done) => setTimeout(done, 30));
    session.close();
  });
});
