import { describe, expect, it } from 'vitest';
import {
  changeKey,
  changeNote,
  changeRows,
  matchingCommits,
  matchingFiles,
  partsOfChangeKey,
  type ChangeRow,
} from './changes';
import type { GitChangedFile, GitStatus } from './ipc';

const file = (
  path: string,
  status: GitStatus = 'modified',
  from: string | null = null,
): GitChangedFile => ({
  path,
  from,
  status,
  old:
    status === 'added' || status === 'untracked'
      ? null
      : { commit: 'HEAD', path: from ?? path },
  new: status === 'deleted' ? null : { commit: null, path },
  file: status === 'deleted' ? null : path,
  highlighter: '',
});

// A short form of the rows: the name, indented by two spaces for each
// level, with a slash after a folder and `(closed)` after a closed one.
const brief = (rows: ChangeRow[]) =>
  rows.map(
    (row) =>
      '  '.repeat(row.depth) +
      row.name +
      (row.kind === 'dir' ? (row.open ? '/' : '/ (closed)') : ''),
  );

describe('the name of a change tab', () => {
  it('holds the hash of the commit and the path of the file', () => {
    const hash = 'c3'.padEnd(40, '0');
    const key = changeKey(hash, 'app/a:b.go');
    expect(partsOfChangeKey(key)).toEqual({ commit: hash, path: 'app/a:b.go' });
  });

  it('has no hash for a change that is not committed', () => {
    expect(partsOfChangeKey(changeKey(null, 'a.go'))).toEqual({
      commit: null,
      path: 'a.go',
    });
  });
});

describe('changeRows', () => {
  const files = [
    file('README.md'),
    file('internal/orders/store.go'),
    file('internal/orders/Handler.go', 'added'),
    file('internal/billing/deep/inside/rate.go', 'deleted'),
    file('web/app.ts'),
    file('../notes.md'),
  ];

  it('puts folders before files and orders both by name', () => {
    expect(brief(changeRows(files, new Set()))).toEqual([
      '../',
      '  notes.md',
      'internal/',
      '  billing/deep/inside/',
      '    rate.go',
      '  orders/',
      '    Handler.go',
      '    store.go',
      'web/',
      '  app.ts',
      'README.md',
    ]);
  });

  it('leaves out the rows of a closed folder', () => {
    const rows = changeRows(files, new Set(['internal', 'web']));
    expect(brief(rows)).toEqual([
      '../',
      '  notes.md',
      'internal/ (closed)',
      'web/ (closed)',
      'README.md',
    ]);
  });

  it('gives a row of several folders the path of the innermost one', () => {
    const rows = changeRows(files, new Set(['internal/billing/deep/inside']));
    const folded = rows.find((row) => row.name === 'billing/deep/inside');
    expect(folded).toMatchObject({
      path: 'internal/billing/deep/inside',
      open: false,
    });
    expect(brief(rows)).not.toContain('    rate.go');
  });

  it('gives a folder the first status of the files inside it', () => {
    const rows = changeRows(files, new Set());
    const status = (name: string) => {
      const row = rows.find((one) => one.name === name);
      return row?.kind === 'dir' ? row.status : null;
    };
    // `modified` comes before `deleted` and `added` in the order.
    expect(status('internal')).toBe('modified');
    expect(status('billing/deep/inside')).toBe('deleted');
    expect(status('orders')).toBe('modified');
  });

  it('lists many files', () => {
    const many = Array.from({ length: 20000 }, (_, i) =>
      file(`dir${i % 200}/file${i}.go`),
    );
    expect(changeRows(many, new Set())).toHaveLength(20200);
  });
});

describe('changeNote', () => {
  it('says what a change did to the file besides changing its text', () => {
    expect(changeNote(file('a.go'))).toBe('');
    expect(changeNote(file('a.go', 'deleted'))).toBe('deleted this file');
    expect(changeNote(file('b.go', 'renamed', 'a.go'))).toBe(
      'renamed from a.go',
    );
    expect(changeNote(file('a.go', 'added'))).toBe('created the file');
    expect(changeNote(file('a.go', 'untracked'))).toBe(
      'a new file that git does not track',
    );
  });
});

describe('the words of a search box', () => {
  const commit = (hash: string, summary: string, author: string) => ({
    commit: hash.padEnd(40, '0'),
    author,
    time: 0,
    summary,
    merge: false,
  });
  const commits = [
    commit('c3', 'Add two prices', 'Bo Reader'),
    commit('c2', 'Raise the third step', 'Ada Writer'),
    commit('c1', 'Add the prices', 'Ada Writer'),
  ];
  const summaries = (query: string) =>
    matchingCommits(commits, query).map((one) => one.summary);

  it('finds a commit by its message, its hash or its author', () => {
    expect(summaries('THIRD')).toEqual(['Raise the third step']);
    expect(summaries('c100')).toEqual(['Add the prices']);
    expect(summaries('bo')).toEqual(['Add two prices']);
  });

  it('wants every word, in any order', () => {
    expect(summaries('prices ada')).toEqual(['Add the prices']);
    expect(summaries('prices nobody')).toEqual([]);
  });

  it('keeps everything while the box is empty', () => {
    expect(summaries('  ')).toHaveLength(3);
    expect(matchingFiles([file('a.go'), file('b.go')], '')).toHaveLength(2);
  });

  it('finds a file by a part of its path or of its earlier path', () => {
    const files = [
      file('internal/orders/store.go', 'renamed', 'internal/orders/storage.go'),
      file('web/app.ts'),
    ];
    const paths = (query: string) =>
      matchingFiles(files, query).map((one) => one.path);
    expect(paths('ORDERS store')).toEqual(['internal/orders/store.go']);
    expect(paths('storage')).toEqual(['internal/orders/store.go']);
    expect(paths('app')).toEqual(['web/app.ts']);
    expect(paths('nothing')).toEqual([]);
  });
});
