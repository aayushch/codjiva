import { describe, expect, it } from 'vitest';
import {
  absolutePath,
  labelsOf,
  sharedColour,
  sideOf,
  tabsOfSession,
  withArtifactIds,
  withColour,
  withColours,
  withMoved,
  withOpened,
  withScroll,
  withoutClosed,
  withSide,
  type OpenFile,
} from './tabs';

const tab = (path: string, view: OpenFile['view'] = 'visual'): OpenFile => ({
  path,
  view,
  line: null,
});
const paths = (files: OpenFile[]) => files.map((file) => file.path);

describe('tabsOfSession', () => {
  it('returns the remembered tabs in their order, with view and line', () => {
    expect(
      tabsOfSession([
        { path: 'internal/orders/handler.go', view: 'source', line: 42 },
        { path: 'internal/', view: 'map', line: null },
        { path: 'pipeline:orders', view: 'visual', line: null },
      ]),
    ).toEqual([
      { path: 'internal/orders/handler.go', view: 'source', line: 42 },
      { path: 'internal/', view: 'map', line: null },
      { path: 'pipeline:orders', view: 'visual', line: null },
    ]);
  });

  it('leaves out a tab whose view the interface does not have', () => {
    expect(
      paths(
        tabsOfSession([
          { path: 'a.go', view: 'film', line: null },
          { path: 'b.go', view: 'hologram', line: null },
          { path: 'c.go', view: 'lanes', line: null },
        ]),
      ),
    ).toEqual(['a.go', 'c.go']);
  });

  it('keeps the first of two tabs with the same path', () => {
    expect(
      tabsOfSession([
        { path: 'a.go', view: 'visual', line: null },
        { path: 'a.go', view: 'source', line: 7 },
      ]),
    ).toEqual([{ path: 'a.go', view: 'visual', line: null }]);
  });

  it('keeps the colour of a tab, and drops a colour it does not know', () => {
    expect(
      tabsOfSession([
        { path: 'a.go', view: 'source', line: null, colour: 'blue' },
        { path: 'b.go', view: 'source', line: null, colour: 'beige' },
        { path: 'c.go', view: 'source', line: null, colour: null },
      ]),
    ).toEqual([
      { path: 'a.go', view: 'source', line: null, colour: 'blue' },
      { path: 'b.go', view: 'source', line: null },
      { path: 'c.go', view: 'source', line: null },
    ]);
  });
});

describe('withOpened', () => {
  const files = [tab('a.go'), tab('b.go'), tab('c.go')];

  it('puts a new tab directly after the tab the user came from', () => {
    expect(paths(withOpened(files, tab('x.go'), 'a.go'))).toEqual([
      'a.go',
      'x.go',
      'b.go',
      'c.go',
    ]);
  });

  it('puts a new tab at the end when the user came from no tab', () => {
    expect(paths(withOpened(files, tab('x.go'), null))).toEqual([
      'a.go',
      'b.go',
      'c.go',
      'x.go',
    ]);
    expect(paths(withOpened(files, tab('x.go'), 'gone.go'))).toEqual([
      'a.go',
      'b.go',
      'c.go',
      'x.go',
    ]);
  });

  it('replaces a tab that is already open and keeps the order', () => {
    const next = withOpened(
      files,
      { path: 'b.go', view: 'source', line: 12 },
      'c.go',
    );
    expect(paths(next)).toEqual(['a.go', 'b.go', 'c.go']);
    expect(next[1]).toEqual({ path: 'b.go', view: 'source', line: 12 });
  });

  it('keeps the colour of a tab that is replaced', () => {
    const coloured = withColour(files, 'b.go', 'green');
    const next = withOpened(
      coloured,
      { path: 'b.go', view: 'source', line: 12 },
      null,
    );
    expect(next[1]).toEqual({
      path: 'b.go',
      view: 'source',
      line: 12,
      colour: 'green',
    });
  });
});

describe('withScroll', () => {
  const files = [tab('a.go'), tab('b.go'), tab('c.go')];

  it('sets the first line in view, which stays when the tab is replaced', () => {
    const scrolled = withScroll(files, 'b.go', 40, null);
    expect(scrolled[1].top).toBe(40);
    const entry = { path: 'b.go', view: 'source' as const, line: 12 };
    expect(withOpened(scrolled, entry, null)[1].top).toBe(40);
  });

  it('keeps the position a tab has when the new one is not known', () => {
    const scrolled = withScroll(files, 'b.go', 40, null);
    expect(withScroll(scrolled, 'b.go', null, null)).toBe(scrolled);
  });

  it('returns the same list when nothing changes', () => {
    const scrolled = withScroll(files, 'b.go', 40, null);
    expect(withScroll(scrolled, 'b.go', 40, null)).toBe(scrolled);
    expect(withScroll(files, 'gone.go', 40, null)).toBe(files);
  });
});

describe('the scroll position of a remembered tab', () => {
  const remembered = { path: 'a.go', view: 'source', line: null };

  it('is kept', () => {
    expect(tabsOfSession([{ ...remembered, top: 40 }])[0].top).toBe(40);
  });

  it('is dropped when it is not a line number', () => {
    for (const top of [0, -3, 1.5, null])
      expect(tabsOfSession([{ ...remembered, top }])[0].top).toBeUndefined();
  });
});

describe('withArtifactIds', () => {
  const ids = { 'pipeline-a-111111': 'pipeline-b-222222' };

  it('gives the tab of a pipeline the id the pipeline has now', () => {
    expect(withArtifactIds('pipeline:pipeline-a-111111', ids)).toBe(
      'pipeline:pipeline-b-222222',
    );
  });

  it('leaves every other tab as it is', () => {
    expect(withArtifactIds('pipeline:pipeline-c-333333', ids)).toBe(
      'pipeline:pipeline-c-333333',
    );
    expect(withArtifactIds('pipeline-a-111111', ids)).toBe('pipeline-a-111111');
    expect(withArtifactIds('src/a.go', ids)).toBe('src/a.go');
  });
});

describe('withColour', () => {
  const files = [tab('a.go'), tab('b.go')];

  it('gives the tab with the path the colour and leaves the others', () => {
    expect(withColour(files, 'b.go', 'red')).toEqual([
      tab('a.go'),
      { ...tab('b.go'), colour: 'red' },
    ]);
  });

  it('takes the colour of a tab away', () => {
    const coloured = withColour(files, 'a.go', 'pink');
    expect(withColour(coloured, 'a.go', null)).toEqual(files);
  });
});

describe('withColours', () => {
  const files = [tab('a.go'), tab('b.go'), tab('c.go')];

  it('gives every tab with one of the paths the colour', () => {
    expect(withColours(files, new Set(['a.go', 'c.go']), 'blue')).toEqual([
      { ...tab('a.go'), colour: 'blue' },
      tab('b.go'),
      { ...tab('c.go'), colour: 'blue' },
    ]);
  });

  it('takes the colours of those tabs away', () => {
    const coloured = withColours(files, new Set(['a.go', 'b.go']), 'red');
    expect(withColours(coloured, new Set(['a.go', 'b.go']), null)).toEqual(
      files,
    );
  });

  it('ignores a path that has no tab', () => {
    expect(withColours(files, new Set(['gone.go']), 'red')).toEqual(files);
  });
});

describe('sharedColour', () => {
  const files = [
    { ...tab('a.go'), colour: 'red' as const },
    { ...tab('b.go'), colour: 'red' as const },
    tab('c.go'),
    tab('d.go'),
  ];

  it('is the colour that every one of the tabs has', () => {
    expect(sharedColour(files, new Set(['a.go', 'b.go']))).toBe('red');
  });

  it('is null when none of the tabs has a colour', () => {
    expect(sharedColour(files, new Set(['c.go', 'd.go']))).toBeNull();
  });

  it('is undefined when the tabs differ', () => {
    expect(sharedColour(files, new Set(['a.go', 'c.go']))).toBeUndefined();
  });

  it('is undefined when no tab has one of the paths', () => {
    expect(sharedColour(files, new Set(['gone.go']))).toBeUndefined();
  });
});

describe('withMoved', () => {
  const files = [tab('a.go'), tab('b.go'), tab('c.go'), tab('d.go')];

  it('puts the tab in front of the tab at the index', () => {
    expect(paths(withMoved(files, 'd.go', 1))).toEqual([
      'a.go',
      'd.go',
      'b.go',
      'c.go',
    ]);
    expect(paths(withMoved(files, 'a.go', 2))).toEqual([
      'b.go',
      'a.go',
      'c.go',
      'd.go',
    ]);
  });

  it('puts the tab at the end for the number of tabs', () => {
    expect(paths(withMoved(files, 'a.go', 4))).toEqual([
      'b.go',
      'c.go',
      'd.go',
      'a.go',
    ]);
  });

  it('keeps the view, the line and the colour of the tab', () => {
    const marked: OpenFile = {
      path: 'x.go',
      view: 'source',
      line: 12,
      colour: 'green',
    };
    expect(withMoved([...files, marked], 'x.go', 0)[0]).toEqual(marked);
  });

  it('changes nothing when the tab would stay where it is', () => {
    expect(withMoved(files, 'b.go', 1)).toBe(files);
    expect(withMoved(files, 'b.go', 2)).toBe(files);
  });

  it('changes nothing for a path that is not open', () => {
    expect(withMoved(files, 'gone.go', 0)).toBe(files);
  });
});

describe('withSide', () => {
  const beside = (path: string): OpenFile => ({ ...tab(path), side: 1 });
  const files = [tab('a.go'), beside('x.go'), tab('b.go'), beside('y.go')];
  const rowOf = (list: OpenFile[], side: 0 | 1) =>
    paths(list.filter((file) => sideOf(file) === side));

  it('puts the tab in front of the tab at the index of the other side', () => {
    const moved = withSide(files, 'a.go', 1, 1);
    expect(rowOf(moved, 1)).toEqual(['x.go', 'a.go', 'y.go']);
    expect(rowOf(moved, 0)).toEqual(['b.go']);
    const back = withSide(files, 'y.go', 0, 0);
    expect(rowOf(back, 0)).toEqual(['y.go', 'a.go', 'b.go']);
    expect(back.find((file) => file.path === 'y.go')).toEqual(tab('y.go'));
  });

  it('puts the tab at the end of the side without an index', () => {
    expect(rowOf(withSide(files, 'a.go', 1), 1)).toEqual([
      'x.go',
      'y.go',
      'a.go',
    ]);
    expect(rowOf(withSide(files, 'a.go', 1, 2), 1)).toEqual([
      'x.go',
      'y.go',
      'a.go',
    ]);
  });
});

describe('withoutClosed', () => {
  const files = [tab('a.go'), tab('b.go'), tab('c.go')];

  it('shows the tab to the right of the closed one', () => {
    const { files: left, next } = withoutClosed(files, 'b.go');
    expect(paths(left)).toEqual(['a.go', 'c.go']);
    expect(next?.path).toBe('c.go');
  });

  it('shows the tab to the left when the last tab of the row is closed', () => {
    expect(withoutClosed(files, 'c.go').next?.path).toBe('b.go');
  });

  it('shows nothing when the only tab is closed', () => {
    expect(withoutClosed([tab('a.go')], 'a.go')).toEqual({
      files: [],
      next: null,
    });
  });

  it('changes nothing for a path that is not open', () => {
    expect(withoutClosed(files, 'x.go')).toEqual({ files, next: null });
  });
});

describe('labelsOf', () => {
  it('names a file by the last part of its path', () => {
    expect(labelsOf(['internal/orders/handler.go', 'go.mod'])).toEqual([
      { name: 'handler.go', where: '' },
      { name: 'go.mod', where: '' },
    ]);
  });

  it('adds the containing folder to tabs that share a name', () => {
    expect(
      labelsOf(['a/orders/index.ts', 'a/users/index.ts', 'index.ts', 'x.ts']),
    ).toEqual([
      { name: 'index.ts', where: 'orders' },
      { name: 'index.ts', where: 'users' },
      { name: 'index.ts', where: '/' },
      { name: 'x.ts', where: '' },
    ]);
  });

  it('names a folder with a slash and a pipeline by its title', () => {
    expect(
      labelsOf(['internal/orders/', 'pipeline:p1', 'pipeline:p2'], {
        p1: 'Orders to store',
      }),
    ).toEqual([
      { name: 'orders/', where: '' },
      { name: 'Orders to store', where: '' },
      { name: 'Pipeline', where: '' },
    ]);
  });
});

describe('a change tab', () => {
  const hash = 'c3'.padEnd(40, '0');

  it('is named by its file and the start of the hash of its commit', () => {
    expect(
      labelsOf([
        `change:${hash}:internal/orders/handler.go`,
        'change::web/app.ts',
      ]),
    ).toEqual([
      { name: 'handler.go', where: 'c300000' },
      { name: 'app.ts', where: 'uncommitted' },
    ]);
  });

  it('is named by the two branches when it compares two branches', () => {
    // The name of the tab has the branch that is compared with first. The
    // label has the branch whose changes are shown first, as a pull
    // request is written.
    expect(
      labelsOf([
        'change:refs/heads/main..refs/remotes/origin/topic:web/app.ts',
        'change:refs/heads/main...refs/heads/topic:web/app.ts',
      ]),
    ).toEqual([
      { name: 'app.ts', where: 'origin/topic → main' },
      { name: 'app.ts', where: 'topic → main' },
    ]);
  });

  it('does not make the tab of the file itself show its folder', () => {
    expect(
      labelsOf(['internal/orders/handler.go', `change:${hash}:handler.go`]),
    ).toEqual([
      { name: 'handler.go', where: '' },
      { name: 'handler.go', where: 'c300000' },
    ]);
  });

  it('is not among the tabs that are remembered', () => {
    expect(
      tabsOfSession([
        { path: `change:${hash}:a.go`, view: 'source', line: null },
        { path: 'a.go', view: 'source', line: null },
      ]).map((file) => file.path),
    ).toEqual(['a.go']);
  });
});

describe('absolutePath', () => {
  it('joins the workspace folder and the path inside it', () => {
    expect(absolutePath('/Users/me/shop', 'src/handler.go')).toBe(
      '/Users/me/shop/src/handler.go',
    );
    expect(absolutePath('/Users/me/shop/', 'src/')).toBe('/Users/me/shop/src');
  });

  it('uses backslashes throughout for a Windows workspace', () => {
    expect(absolutePath('C:\\work\\shop', 'src/lib/a.ts')).toBe(
      'C:\\work\\shop\\src\\lib\\a.ts',
    );
  });
});
