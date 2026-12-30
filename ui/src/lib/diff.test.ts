import { describe, expect, it } from 'vitest';
import {
  blocksOf,
  changeDetail,
  changeStarts,
  changeTicks,
  changeTitle,
  compareDetail,
  compareTitle,
  countsOf,
  linesOfRows,
  rowsOf,
  sidesOf,
  useTicks,
  type DiffRow,
} from './diff';
import type { GitChange, GitHunk } from './ipc';

// A short form of the rows: `12=12` for an unchanged line, `-12` for a line
// of the old version only, `+12` for a line of the new version only,
// `12|14` for a removed line beside an added one, and `…7` for seven folded
// lines.
const brief = (rows: DiffRow[]) =>
  rows.map((row) =>
    row.kind === 'fold'
      ? `…${row.lines}`
      : !row.change
        ? `${row.old}=${row.next}`
        : row.old != null && row.next != null
          ? `${row.old}|${row.next}`
          : row.old != null
            ? `-${row.old}`
            : `+${row.next}`,
  );

// Line 3 is replaced by two lines, and two lines are removed after line 20.
const HUNKS: GitHunk[] = [
  { oldStart: 3, oldLines: 1, newStart: 3, newLines: 2 },
  { oldStart: 21, oldLines: 2, newStart: 21, newLines: 0 },
];
const none = new Set<number>();

describe('blocksOf', () => {
  it('splits the file into unchanged and changed parts', () => {
    expect(blocksOf(HUNKS, 30, 29)).toEqual([
      { kind: 'same', old: 1, next: 1, lines: 2 },
      { kind: 'change', old: 3, next: 3, oldLines: 1, newLines: 2 },
      { kind: 'same', old: 4, next: 5, lines: 17 },
      { kind: 'change', old: 21, next: 22, oldLines: 2, newLines: 0 },
      { kind: 'same', old: 23, next: 22, lines: 8 },
    ]);
  });

  it('takes a file without an old version as one added part', () => {
    expect(
      blocksOf([{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 4 }], 0, 4),
    ).toEqual([{ kind: 'change', old: 1, next: 1, oldLines: 0, newLines: 4 }]);
  });

  it('takes lines added at the end as the last part', () => {
    expect(
      blocksOf([{ oldStart: 5, oldLines: 0, newStart: 6, newLines: 2 }], 5, 7),
    ).toEqual([
      { kind: 'same', old: 1, next: 1, lines: 5 },
      { kind: 'change', old: 6, next: 6, oldLines: 0, newLines: 2 },
    ]);
  });
});

describe('rowsOf', () => {
  const blocks = blocksOf(HUNKS, 30, 29);

  it('folds the unchanged lines that are far from a change', () => {
    const rows = rowsOf(blocks, { split: false, whole: false, opened: none });
    expect(brief(rows)).toEqual([
      '1=1',
      '2=2',
      '-3',
      '+3',
      '+4',
      '4=5',
      '5=6',
      '6=7',
      '…11',
      '18=19',
      '19=20',
      '20=21',
      '-21',
      '-22',
      '23=22',
      '24=23',
      '25=24',
      '…5',
    ]);
  });

  it('shows the lines of a fold the user opened', () => {
    const rows = rowsOf(blocks, {
      split: false,
      whole: false,
      opened: new Set([2]),
    });
    expect(rows.filter((row) => row.kind === 'fold')).toHaveLength(1);
    expect(brief(rows)).toContain('12=13');
  });

  it('shows every line of the whole file', () => {
    const rows = rowsOf(blocks, { split: false, whole: true, opened: none });
    expect(rows).toHaveLength(32);
    expect(rows.every((row) => row.kind === 'line')).toBe(true);
  });

  it('puts a removed line beside an added line in two columns', () => {
    const rows = rowsOf(blocks, { split: true, whole: false, opened: none });
    expect(brief(rows).slice(0, 5)).toEqual(['1=1', '2=2', '3|3', '+4', '4=5']);
    expect(brief(rows)).toContain('-21');
  });

  it('does not fold a short stretch of unchanged lines', () => {
    const near: GitHunk[] = [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
      { oldStart: 11, oldLines: 1, newStart: 11, newLines: 1 },
    ];
    const rows = rowsOf(blocksOf(near, 12, 12), {
      split: false,
      whole: false,
      opened: none,
    });
    expect(rows.some((row) => row.kind === 'fold')).toBe(false);
  });
});

describe('changeStarts and countsOf', () => {
  it('finds where each run of changed rows starts', () => {
    const rows = rowsOf(blocksOf(HUNKS, 30, 29), {
      split: false,
      whole: false,
      opened: none,
    });
    expect(changeStarts(rows)).toEqual([2, 12]);
  });

  it('puts a tick where each change is, as tall as the change', () => {
    const rows = rowsOf(blocksOf(HUNKS, 30, 29), {
      split: false,
      whole: true,
      opened: none,
    });
    // 32 rows in 320 pixels: each row is 10 pixels of the view.
    expect(changeTicks(rows, 320)).toEqual([
      { at: 2, top: 20, height: 30, added: true, removed: true },
      { at: 22, top: 220, height: 20, added: false, removed: true },
    ]);
  });

  it('joins ticks that would overlap into one', () => {
    const rows = rowsOf(blocksOf(HUNKS, 30, 29), {
      split: false,
      whole: true,
      opened: none,
    });
    expect(changeTicks(rows, 4)).toEqual([
      { at: 2, top: 0, height: 4, added: true, removed: true },
    ]);
  });

  it('counts the added and the removed lines', () => {
    expect(countsOf(HUNKS)).toEqual({ added: 2, removed: 3 });
  });
});

describe('useTicks', () => {
  const rowAbove = (line: number) => line - 1;

  it('puts a tick as far down the view as its line is down the list', () => {
    expect(useTicks([75, 25], rowAbove, 100, 1000, 75)).toEqual([
      { line: 25, top: 244, selected: false },
      { line: 75, top: 744, selected: true },
    ]);
  });

  it('gives lines at the same height one tick, which goes to the first', () => {
    // 1,000 rows in 100 pixels are ten rows to a pixel.
    expect(useTicks([501, 502, 503], rowAbove, 1000, 100, 503)).toEqual([
      { line: 501, top: 49, selected: true },
    ]);
  });

  it('leaves out a line that has no row', () => {
    const rowOf = (line: number) => (line === 2 ? null : line - 1);
    const ticks = useTicks([1, 2, 3], rowOf, 3, 300, 2);
    expect(ticks.map((tick) => tick.line)).toEqual([1, 3]);
  });

  it('keeps every tick inside the view', () => {
    const ticks = useTicks([1, 1000], rowAbove, 1000, 100, 1);
    expect(ticks.map((tick) => tick.top)).toEqual([0, 97]);
  });
});

describe('the words for a change', () => {
  const commit: GitChange = {
    commit: '9dbe5110c0ffee00000000000000000000000001',
    author: 'Ada Writer',
    time: 1_700_000_000,
    summary: 'Tune the limit',
    old: { commit: '9dbe5110c0ffee00000000000000000000000001^', path: 'a.go' },
    new: { commit: '9dbe5110c0ffee00000000000000000000000001', path: 'a.go' },
  };
  const pending: GitChange = {
    commit: null,
    author: '',
    time: 0,
    summary: '',
    old: { commit: 'HEAD', path: 'a.go' },
    new: { commit: null, path: 'a.go' },
  };

  it('names a commit by its message and the rest by what they are', () => {
    expect(changeTitle(commit)).toBe('Tune the limit');
    expect(changeTitle({ ...commit, summary: '' })).toBe('9dbe511');
    expect(changeTitle(pending)).toBe('Uncommitted changes');
  });

  it('gives the hash, the author and the age of a commit', () => {
    expect(changeDetail(commit, 1_700_000_000 + 2 * 86_400)).toBe(
      '9dbe511 · Ada Writer · 2 days ago',
    );
    expect(changeDetail(pending, 0)).toBe('Compared with the last commit');
    expect(changeDetail({ ...pending, old: null }, 0)).toBe(
      'A new file that is not committed',
    );
  });
});

describe('two versions that are compared', () => {
  // The changes of a file, newest first: what is not committed, and three
  // commits.
  const commit = (hash: string, last = false): GitChange => ({
    commit: hash.padEnd(40, '0'),
    author: 'Ada Writer',
    time: 1_700_000_000,
    summary: `Commit ${hash}`,
    old: last ? null : { commit: `${hash.padEnd(40, '0')}^`, path: 'a.go' },
    new: { commit: hash.padEnd(40, '0'), path: 'a.go' },
  });
  const pending: GitChange = {
    commit: null,
    author: '',
    time: 0,
    summary: '',
    old: { commit: 'HEAD', path: 'a.go' },
    new: { commit: null, path: 'a.go' },
  };
  const changes = [pending, commit('c3'), commit('c2'), commit('c1', true)];

  it('compares a change with the version before it', () => {
    expect(sidesOf(changes[1], null)).toEqual({
      old: changes[1].old,
      new: changes[1].new,
    });
    expect(sidesOf(changes[3], null).old).toBeNull();
  });

  it('compares the file after an older change with the file after a newer one', () => {
    expect(sidesOf(changes[1], changes[3])).toEqual({
      old: changes[3].new,
      new: changes[1].new,
    });
    expect(sidesOf(pending, changes[2])).toEqual({
      old: changes[2].new,
      new: pending.new,
    });
  });

  it('names the older version first', () => {
    expect(compareTitle(changes[3], changes[1])).toBe('c100000 → c300000');
    expect(compareTitle(changes[2], pending)).toBe('c200000 → Uncommitted');
  });

  it('counts the changes between the two versions', () => {
    expect(compareDetail(changes, 1, 3)).toBe('2 commits');
    expect(compareDetail(changes, 2, 3)).toBe('1 commit');
    expect(compareDetail(changes, 0, 3)).toBe(
      '2 commits and the uncommitted changes',
    );
    expect(compareDetail(changes, 0, 1)).toBe('the uncommitted changes');
  });
});

describe('linesOfRows', () => {
  // Line 2 of the old version is replaced by two lines, and line 4 is
  // removed.
  const oldLines = ['a', 'b', 'c', 'd', 'e'];
  const newLines = ['a', 'B1', 'B2', 'c', 'e'];
  const hunks: GitHunk[] = [
    { oldStart: 2, oldLines: 1, newStart: 2, newLines: 2 },
    { oldStart: 4, oldLines: 1, newStart: 4, newLines: 0 },
  ];
  const rows = (split: boolean) =>
    rowsOf(blocksOf(hunks, 5, 5), { split, whole: true, opened: new Set() });

  it('gives the lines of both versions and marks each line', () => {
    const one = rows(false);
    expect(linesOfRows(one, 0, one.length - 1, oldLines, newLines)).toEqual({
      oldStart: 1,
      oldEnd: 5,
      newStart: 1,
      newEnd: 5,
      text: ' a\n-b\n+B1\n+B2\n c\n-d\n e',
    });
  });

  it('gives the same text for two columns as for one', () => {
    const one = rows(false);
    const two = rows(true);
    expect(linesOfRows(two, 0, two.length - 1, oldLines, newLines)?.text).toBe(
      linesOfRows(one, 0, one.length - 1, oldLines, newLines)?.text,
    );
  });

  it('has no numbers for a version that has none of the rows', () => {
    const one = rows(false);
    // In one column the rows are: a, -b, +B1, +B2, c, -d, e.
    expect(linesOfRows(one, 2, 3, oldLines, newLines)).toEqual({
      oldStart: undefined,
      oldEnd: undefined,
      newStart: 2,
      newEnd: 3,
      text: '+B1\n+B2',
    });
    expect(linesOfRows(one, 5, 5, oldLines, newLines)).toMatchObject({
      oldStart: 4,
      oldEnd: 4,
      newStart: undefined,
      text: '-d',
    });
  });

  it('gives nothing for rows of folded lines', () => {
    const folded = rowsOf(blocksOf([hunks[0]], 40, 41), {
      split: false,
      whole: false,
      opened: new Set(),
    });
    const at = folded.findIndex((row) => row.kind === 'fold');
    expect(at).toBeGreaterThan(-1);
    expect(linesOfRows(folded, at, at, oldLines, newLines)).toBeNull();
  });
});
