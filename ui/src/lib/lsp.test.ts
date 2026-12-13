import { describe, expect, it } from 'vitest';
import type { LspChange, LspDiagnostic } from './ipc/types';
import {
  baseOf,
  changeOf,
  columnsIn,
  EVERYTHING,
  grown,
  hoverBlocks,
  itemsIn,
  movedItem,
  prefixAt,
  sorted,
  textOf,
  wholeChange,
  type Region,
} from './lsp';

// The text `text` after a server made the change `change` to it, as the
// language server protocol says a change is made.
function applied(text: string, change: LspChange): string {
  if (change.line === null) return change.text;
  const lines = text.split('\n');
  const offset = (line: number, column: number) => {
    let at = 0;
    for (let i = 0; i < line - 1; i++) at += lines[i].length + 1;
    return at + column;
  };
  // A place the text does not have means the change is wrong.
  expect(change.line).toBeLessThanOrEqual(lines.length);
  expect(change.endLine).toBeLessThanOrEqual(lines.length);
  expect(change.column).toBeLessThanOrEqual(lines[change.line - 1].length);
  expect(change.endColumn).toBeLessThanOrEqual(
    lines[change.endLine - 1].length,
  );
  return (
    text.slice(0, offset(change.line, change.column)) +
    change.text +
    text.slice(offset(change.endLine, change.endColumn))
  );
}

// Makes the changes `changes` to the lines `start` one after the other,
// each as "at, removed, added lines", and returns the lines after them
// with the region that covers all of them.
function edited(
  start: string[],
  changes: [number, number, string[]][],
): { lines: string[]; region: Region | null } {
  const lines = start.slice();
  let region: Region | null = null;
  for (const [at, removed, added] of changes) {
    lines.splice(at, removed, ...added);
    region = grown(region, at, removed, added.length);
  }
  return { lines, region };
}

const START = ['zero', 'one', 'two', 'three', 'four', 'five'];

// Every case is checked for a text with and without a line break at its
// end: the change made to the text the server has must give the text the
// lines have now.
function check(changes: [number, number, string[]][], start = START) {
  for (const tail of [false, true]) {
    const { lines, region } = edited(start, changes);
    const before = textOf(start, tail);
    const change = changeOf(region!, lines, baseOf(start, tail));
    expect(applied(before, change)).toBe(textOf(lines, tail));
  }
}

describe('the change that tells a server which lines differ', () => {
  it('replaces one line in the middle', () => {
    check([[2, 1, ['TWO']]]);
  });
  it('covers a line that was changed several times once', () => {
    const { region } = edited(START, [
      [2, 1, ['t']],
      [2, 1, ['tw']],
      [2, 1, ['two!']],
    ]);
    expect(region).toEqual({ start: 2, baseEnd: 3, nowEnd: 3 });
    check([
      [2, 1, ['t']],
      [2, 1, ['tw']],
      [2, 1, ['two!']],
    ]);
  });
  it('adds and removes lines in the middle', () => {
    check([[1, 0, ['new a', 'new b']]]);
    check([[1, 3, []]]);
    check([[1, 2, ['x', 'y', 'z']]]);
  });
  it('covers changes at two places, and the lines between them', () => {
    check([
      [4, 1, ['FOUR', 'more']],
      [1, 1, []],
    ]);
    check([
      [0, 0, ['import']],
      [5, 1, ['f', 'g']],
    ]);
    check([
      [1, 2, ['a']],
      [0, 3, ['b', 'c', 'd', 'e']],
      [4, 1, []],
    ]);
  });
  it('changes the last line', () => {
    check([[5, 1, ['FIVE']]]);
    check([[5, 1, ['five', '']]]);
    check([[5, 1, ['five', 'six', 'seven']]]);
  });
  it('removes the last lines', () => {
    check([[4, 2, []]]);
    check([[3, 3, ['end']]]);
  });
  it('changes the first line and the whole text', () => {
    check([[0, 1, ['ZERO']]]);
    check([[0, 6, ['only']]]);
    check([[0, 6, ['']]]);
    check([[0, 1, ['a', 'b']]], ['']);
    check([[0, 1, ['x']]], ['']);
  });
  it('adds lines after the last line', () => {
    check([[6, 0, ['six']]]);
    check([
      [6, 0, ['six']],
      [7, 0, ['seven']],
    ]);
  });
  it('gives the whole text when asked', () => {
    expect(wholeChange(['a', 'b'], true)).toEqual({
      line: null,
      column: 0,
      endLine: 0,
      endColumn: 0,
      text: 'a\nb\n',
    });
  });
  it('gives the same text for many random changes', () => {
    // A small generator of numbers, so that the test is the same on
    // every run.
    let seed = 7;
    const next = (below: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % below;
    };
    for (let round = 0; round < 300; round++) {
      const start = Array.from({ length: 1 + next(6) }, (_, i) => `l${i}`);
      const lines = start.slice();
      const changes: [number, number, string[]][] = [];
      for (let step = 0; step <= next(4); step++) {
        const at = next(lines.length + 1);
        const removed = next(lines.length - at + 1);
        const added = Array.from({ length: next(3) }, () => `n${next(99)}`);
        // A text always has one line.
        if (lines.length - removed + added.length === 0) added.push('');
        lines.splice(at, removed, ...added);
        changes.push([at, removed, added]);
      }
      check(changes, start);
    }
  });
});

const item = (
  line: number,
  column: number,
  endLine = line,
  endColumn = column + 1,
): LspDiagnostic => ({
  line,
  column,
  endLine,
  endColumn,
  severity: 'error',
  message: 'wrong',
  source: null,
  code: null,
});

describe('where a diagnostic of an older text is now', () => {
  const region: Region = { start: 4, baseEnd: 6, nowEnd: 9 };
  it('stays above the changed lines', () => {
    expect(movedItem(item(4, 0), region)).toEqual(item(4, 0));
  });
  it('moves with the lines below the changed lines', () => {
    expect(movedItem(item(7, 2), region)).toEqual(item(10, 2));
    expect(movedItem(item(7, 2, 9, 1), region)).toEqual(item(10, 2, 12, 1));
  });
  it('is not known when it touches a changed line', () => {
    expect(movedItem(item(5, 0), region)).toBeNull();
    expect(movedItem(item(6, 0), region)).toBeNull();
    expect(movedItem(item(3, 0, 5, 1), region)).toBeNull();
    expect(movedItem(item(1, 0, 20, 1), region)).toBeNull();
  });
  it('is where it was when nothing changed', () => {
    expect(movedItem(item(5, 0), null)).toEqual(item(5, 0));
  });
  it('is not known after the whole text was replaced', () => {
    expect(movedItem(item(1, 0), EVERYTHING)).toBeNull();
    expect(itemsIn(sorted([item(1, 0)]), EVERYTHING, 1, 100)).toEqual([]);
    expect(grown(EVERYTHING, 3, 1, 2)).toEqual(EVERYTHING);
  });
});

describe('the diagnostics of the lines in view', () => {
  const all = sorted([
    item(30, 0),
    item(2, 5),
    item(2, 1),
    item(10, 0, 14, 3),
    item(12, 0),
    item(50, 0),
  ]);
  it('lists them in the order of the text', () => {
    expect(all.items.map((one) => [one.line, one.column])).toEqual([
      [2, 1],
      [2, 5],
      [10, 0],
      [12, 0],
      [30, 0],
      [50, 0],
    ]);
    expect(all.longest).toBe(4);
  });
  it('gives the ones that cover a line in view', () => {
    const lines = (first: number, last: number, region: Region | null = null) =>
      itemsIn(all, region, first, last).map((one) => one.line);
    expect(lines(1, 5)).toEqual([2, 2]);
    expect(lines(13, 20)).toEqual([10]);
    expect(lines(12, 12)).toEqual([10, 12]);
    expect(lines(15, 29)).toEqual([]);
    expect(lines(1, 100)).toEqual([2, 2, 10, 12, 30, 50]);
    // Five lines were added at the top: everything is five lines down.
    const added: Region = { start: 0, baseEnd: 0, nowEnd: 5 };
    expect(lines(1, 8, added)).toEqual([7, 7]);
    expect(lines(33, 36, added)).toEqual([35]);
    // Lines 11 to 20 were removed: what was on them is gone, and what was
    // below is ten lines up.
    const cut: Region = { start: 10, baseEnd: 20, nowEnd: 10 };
    expect(lines(1, 100, cut)).toEqual([2, 2, 20, 40]);
    expect(lines(19, 21, cut)).toEqual([20]);
  });
});

describe('the characters a diagnostic covers on a line', () => {
  it('are its columns on a single line', () => {
    expect(columnsIn(item(3, 2, 3, 6), 3, 10)).toEqual({
      column: 2,
      endColumn: 6,
    });
    expect(columnsIn(item(3, 2, 3, 60), 3, 10)).toEqual({
      column: 2,
      endColumn: 10,
    });
  });
  it('are whole lines between its first and its last line', () => {
    const wide = item(3, 4, 5, 2);
    expect(columnsIn(wide, 3, 10)).toEqual({ column: 4, endColumn: 10 });
    expect(columnsIn(wide, 4, 7)).toEqual({ column: 0, endColumn: 7 });
    expect(columnsIn(wide, 5, 9)).toEqual({ column: 0, endColumn: 2 });
    expect(columnsIn(wide, 6, 9)).toBeNull();
    expect(columnsIn(item(3, 4, 5, 0), 5, 9)).toBeNull();
  });
  it('are one character for a diagnostic that covers none', () => {
    expect(columnsIn(item(3, 4, 3, 4), 3, 10)).toEqual({
      column: 4,
      endColumn: 5,
    });
    expect(columnsIn(item(3, 10, 3, 10), 3, 10)).toEqual({
      column: 9,
      endColumn: 10,
    });
    expect(columnsIn(item(3, 0, 3, 0), 3, 0)).toBeNull();
  });
});

describe('what a server says about a name', () => {
  // A paragraph without a link.
  const words = (text: string) => ({
    kind: 'text',
    pieces: [{ text, address: '' }],
  });

  it('is one paragraph when it is plain text', () => {
    expect(hoverBlocks(' func run() \n', false, 'go')).toEqual([
      words('func run()'),
    ]);
    expect(hoverBlocks('  ', false, 'go')).toEqual([]);
  });
  it('is blocks of code, lines and paragraphs when it is Markdown', () => {
    const text =
      '```go\nfunc run(n int) error\n```\n\n---\n\nRuns the job for `n`\\.\n\n' +
      'Second paragraph.';
    expect(hoverBlocks(text, true, 'go')).toEqual([
      { kind: 'code', text: 'func run(n int) error', language: 'go' },
      { kind: 'rule' },
      words('Runs the job for `n`.'),
      words('Second paragraph.'),
    ]);
  });
  it('keeps the lines of a block of code as they are', () => {
    expect(hoverBlocks('```\na\n\n  b\\_c\n---\n```', true, 'go')).toEqual([
      { kind: 'code', text: 'a\n\n  b\\_c\n---', language: '' },
    ]);
  });
  it('colours a block of code only in a language its first line names', () => {
    const languageOf = (first: string) => {
      const [block] = hoverBlocks(`${first}\nx\n\`\`\`\n\ntext`, true, 'go');
      expect(block.kind).toBe('code');
      if (block.kind !== 'code') return null;
      return block.language;
    };
    expect(languageOf('```rust')).toBe('rust');
    expect(languageOf('``` Rust')).toBe('rust');
    expect(languageOf('```cpp')).toBe('cpp');
    // No language, and a word that is not a language the app colours.
    expect(languageOf('```')).toBe('');
    expect(languageOf('```text')).toBe('');
    expect(languageOf('```constructor')).toBe('');
  });
  it('has a line where the server put one, but not twice or at an edge', () => {
    const text =
      '---\n```rust\nmod a\n```\n\n```rust\nfn b()\n```\n___\n\n***\n\nDocs.\n\n---\n';
    expect(hoverBlocks(text, true, 'rust')).toEqual([
      { kind: 'code', text: 'mod a', language: 'rust' },
      { kind: 'code', text: 'fn b()', language: 'rust' },
      { kind: 'rule' },
      words('Docs.'),
    ]);
  });
  it('makes a link to a web address a piece with that address', () => {
    const text =
      'See [`edit.Meter` on pkg.go.dev](https://pkg.go.dev/example.com/edit#Meter) ' +
      'and [the notes](http://example.com/notes "Notes")\\.';
    expect(hoverBlocks(text, true, 'go')).toEqual([
      {
        kind: 'text',
        pieces: [
          { text: 'See ', address: '' },
          {
            text: '`edit.Meter` on pkg.go.dev',
            address: 'https://pkg.go.dev/example.com/edit#Meter',
          },
          { text: ' and ', address: '' },
          { text: 'the notes', address: 'http://example.com/notes' },
          { text: '.', address: '' },
        ],
      },
    ]);
  });
  it('keeps the words of a link to anything else, without an address', () => {
    const text =
      'Uses [Print](file:///work/print.go#271,6), [run](javascript:alert(1)) ' +
      'and [mail](mailto:someone@example.com).';
    const [block] = hoverBlocks(text, true, 'go');
    expect(block.kind).toBe('text');
    if (block.kind !== 'text') return;
    expect(block.pieces.every((piece) => piece.address === '')).toBe(true);
    expect(block.pieces.map((piece) => piece.text).join('')).toContain(
      'Uses Print, run',
    );
  });
  it('is code in the language of the file when it is one line of Markdown', () => {
    expect(hoverBlocks('struct{Name string; Value int}\n', true, 'go')).toEqual(
      [
        {
          kind: 'code',
          text: 'struct{Name string; Value int}',
          language: 'go',
        },
      ],
    );
    expect(hoverBlocks('map\\[string]\\[]int\n', true, 'go')).toEqual([
      { kind: 'code', text: 'map[string][]int', language: 'go' },
    ]);
    // Two lines, two paragraphs, and a line with a link stay text.
    expect(hoverBlocks('One line\nand another.', true, 'go')).toEqual([
      words('One line\nand another.'),
    ]);
    expect(hoverBlocks('One.\n\nTwo.', true, 'go')).toEqual([
      words('One.'),
      words('Two.'),
    ]);
    expect(hoverBlocks('[docs](https://example.com/x)', true, 'go')).toEqual([
      {
        kind: 'text',
        pieces: [{ text: 'docs', address: 'https://example.com/x' }],
      },
    ]);
  });
});

describe('the part of a name in front of the caret', () => {
  it('is the letters that end at the caret', () => {
    expect(prefixAt('  foo.ba', 8)).toBe('ba');
    expect(prefixAt('  foo.ba', 6)).toBe('');
    expect(prefixAt('  foo.ba', 5)).toBe('foo');
    expect(prefixAt('$x_1', 4)).toBe('$x_1');
    expect(prefixAt('', 0)).toBe('');
  });
});
