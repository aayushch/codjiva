import { describe, expect, it } from 'vitest';
import {
  discussionEntries,
  discussionKind,
  filesWithDiscussions,
  matchingDiscussions,
} from './discussions';
import type { Thread } from './ipc';

const thread = (id: string, more: Partial<Thread>): Thread => ({
  id,
  title: `Question ${id}`,
  path: '',
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-01T10:00:00Z',
  messages: [],
  ...more,
});

const hash = 'c3'.padEnd(40, '0');
const part = thread('part', {
  title: 'Why is the batch flushed here?',
  path: 'internal/orders/handler.go',
  scope: {
    id: 'handler_submit',
    path: 'internal/orders/handler.go',
    symbol: 'Handler.Submit',
    startLine: 20,
    endLine: 32,
    textHash: 'x',
  },
  excerpt: 'func (h *Handler) Submit(ctx context.Context, o Order) error {',
});
const lines = thread('lines', {
  title: 'What do these lines do?',
  path: 'web/src/cart.ts',
  scope: {
    id: 'l4',
    path: 'web/src/cart.ts',
    startLine: 4,
    endLine: 9,
    textHash: 'y',
  },
  scopeNow: { startLine: 6, endLine: 11, state: 'moved' },
});
const whole = thread('whole', {
  title: 'What is this file for?',
  path: 'internal/orders/store.go',
  excerpt: 'package orders\n\ntype Store interface {',
});
const visual = thread('visual', {
  title: 'Why two queues?',
  path: 'internal/orders/handler.go',
  artifactId: 'visual-1',
});
const commit = thread('commit', {
  title: 'Explain this commit',
  change: { commit: hash },
});
const commitFile = thread('commit-file', {
  title: 'Why was the limit raised?',
  change: {
    commit: hash,
    path: 'diffs/price.go',
    old: { commit: hash + '^', path: 'diffs/price.go' },
    new: { commit: hash, path: 'diffs/price.go' },
  },
});
const pending = thread('pending', {
  title: 'Is this safe?',
  change: {
    path: 'diffs/price.go',
    old: { commit: 'HEAD', path: 'diffs/price.go' },
    new: { commit: null, path: 'diffs/price.go' },
  },
});
const chosen = thread('chosen', {
  title: 'What changed between these?',
  change: {
    path: 'diffs/price.go',
    old: { commit: 'a'.repeat(40), path: 'diffs/price.go' },
    new: { commit: hash, path: 'diffs/price.go' },
  },
});
const all = [part, lines, whole, visual, commit, commitFile, pending, chosen];
const titles = (id: string) => (id === 'visual-1' ? 'Order intake' : null);

describe('the list of all discussions', () => {
  it('says what each discussion is about', () => {
    expect(all.map(discussionKind)).toEqual([
      'part',
      'part',
      'file',
      'visual',
      'change',
      'change',
      'change',
      'change',
    ]);
    const where = discussionEntries(all, titles).map((entry) => entry.where);
    expect(where).toEqual([
      'internal/orders/handler.go · Handler.Submit',
      // The lines are the ones the part is on now.
      'web/src/cart.ts · lines 6–11',
      'internal/orders/store.go',
      'internal/orders/handler.go · Order intake',
      'commit c300000',
      'diffs/price.go · commit c300000',
      'diffs/price.go · uncommitted changes',
      'diffs/price.go · two versions',
    ]);
  });

  it('gives the file, the part and the folder of a row in three pieces', () => {
    const pieces = discussionEntries(all, titles).map((entry) => [
      entry.file,
      entry.part,
      entry.folder,
    ]);
    expect(pieces).toEqual([
      ['handler.go', 'Handler.Submit', 'internal/orders'],
      ['cart.ts', 'lines 6–11', 'web/src'],
      ['store.go', 'whole file', 'internal/orders'],
      ['handler.go', 'Order intake', 'internal/orders'],
      // A discussion about a whole commit names no file.
      ['', 'commit c300000', ''],
      ['price.go', 'commit c300000', 'diffs'],
      ['price.go', 'uncommitted changes', 'diffs'],
      ['price.go', 'two versions', 'diffs'],
    ]);
    // A file at the top of the workspace has no folder.
    const top = thread('top', { path: 'Makefile' });
    const [entry] = discussionEntries([top], titles);
    expect([entry.file, entry.part, entry.folder]).toEqual([
      'Makefile',
      'whole file',
      '',
    ]);
  });

  it('names a visual that is gone without its title', () => {
    const [entry] = discussionEntries([visual], () => null);
    expect(entry.where).toBe('internal/orders/handler.go · a visual');
  });

  it('finds a discussion by its title, its file, its part and its code', () => {
    const entries = discussionEntries(all, titles);
    const found = (query: string) =>
      matchingDiscussions(entries, query).map((entry) => entry.thread.id);
    expect(found('FLUSHED')).toEqual(['part']);
    expect(found('store.go')).toEqual(['whole']);
    expect(found('handler.submit')).toEqual(['part']);
    // Words of the code the discussion was started about.
    expect(found('context.Context')).toEqual(['part']);
    expect(found('interface store')).toEqual(['whole']);
    // Every word has to be there, in any order.
    expect(found('price.go uncommitted')).toEqual(['pending']);
    expect(found('price.go nothing')).toEqual([]);
    expect(found('order intake')).toEqual(['visual']);
    expect(found('   ')).toHaveLength(all.length);
  });

  it('keeps the order of the discussions', () => {
    const entries = discussionEntries(all, titles);
    expect(
      matchingDiscussions(entries, 'price.go').map((entry) => entry.thread.id),
    ).toEqual(['commit-file', 'pending', 'chosen']);
  });
});

describe('the files that have a discussion', () => {
  it('counts the discussions about a file and about its parts', () => {
    const second = thread('second', {
      path: 'internal/orders/handler.go',
      title: 'And the whole file?',
    });
    const counts = filesWithDiscussions([...all, second]);
    expect([...counts.entries()].sort()).toEqual([
      ['internal/orders/handler.go', 2],
      ['internal/orders/store.go', 1],
      ['web/src/cart.ts', 1],
    ]);
  });
});
