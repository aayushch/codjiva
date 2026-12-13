import { describe, expect, it } from 'vitest';
import {
  currentStop,
  emptyTrail,
  fileAfter,
  fileBefore,
  filesOfTree,
  followed,
  howTag,
  opened,
  removed,
  stopBack,
  stopForward,
  stopLabel,
  TRAIL_LIMIT,
  trailFound,
  trailFromSaved,
  trailRows,
  treeOf,
  visited,
  withoutTree,
  type Followed,
  type Trail,
} from './trail';

const HANDLER = 'internal/orders/handler.go';
const LIMITER = 'internal/orders/limiter.go';
const STORE = 'internal/orders/store.go';

const definition = (
  path: string,
  line: number,
  name: string,
  fromLine: number,
): Followed => ({
  path,
  line,
  text: `func ${name}() {`,
  name,
  how: 'definition',
  fromLine,
});

// The list as text, one stop on a line, with a star on the current stop. A
// row is indented by its level. A row that starts a branch has a dot in
// front of its name, and a row that continues from the row above has a
// bar. A file that has stops under it has their number after its name.
const drawn = (trail: Trail, closed?: ReadonlySet<number>) =>
  trailRows(trail, closed).map(
    ({ stop, level, start, under }) =>
      '  '.repeat(level) +
      (stop.parent == null ? '' : start ? '• ' : '| ') +
      (stop.name ?? stop.path) +
      (under ? ` (${under})` : '') +
      (stop.id === trail.current ? ' *' : ''),
  );

// A file is opened, and two names are followed from it one after the other.
function investigation(): Trail {
  let trail = opened(emptyTrail(), HANDLER);
  const handler = trail.current!;
  trail = followed(trail, handler, definition(LIMITER, 12, 'Allow', 24));
  trail = followed(
    trail,
    trail.current!,
    definition(LIMITER, 30, 'refill', 14),
  );
  trail = visited(trail, handler);
  return followed(trail, handler, definition(STORE, 6, 'WriteBatch', 37));
}

describe('the code trail', () => {
  it('puts a followed name under the stop it was followed from', () => {
    expect(drawn(investigation())).toEqual([
      `${HANDLER} (3)`,
      '  • Allow',
      '  | refill',
      '  • WriteBatch *',
    ]);
  });

  it('sets a row in only where a stop has several stops under it', () => {
    // Four names are followed one after the other.
    let trail = opened(emptyTrail(), HANDLER);
    for (const name of ['Allow', 'refill', 'clock', 'now'])
      trail = followed(
        trail,
        trail.current!,
        definition(LIMITER, name.length * 7, name, 3),
      );
    expect(drawn(trail)).toEqual([
      `${HANDLER} (4)`,
      '  • Allow',
      '  | refill',
      '  | clock',
      '  | now *',
    ]);
    expect(trailRows(trail).map((row) => row.more)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    // A second name is followed from `refill`, so the two stops under it
    // each start a branch.
    const refill = trail.stops.find((stop) => stop.name === 'refill')!;
    trail = followed(trail, refill.id, definition(STORE, 6, 'WriteBatch', 9));
    expect(drawn(trail)).toEqual([
      `${HANDLER} (5)`,
      '  • Allow',
      '  | refill',
      '    • clock',
      '    | now',
      '    • WriteBatch *',
    ]);
  });

  it('says for each row which stops above it have another branch further down', () => {
    // `Allow` and `WriteBatch` are the two branches of the file. `refill`
    // continues from `Allow`, so it is inside the first branch.
    expect(trailRows(investigation()).map((row) => row.lines)).toEqual([
      [],
      [true],
      [true],
      [false],
    ]);
    // `refill` gets two branches, `clock` and `WriteBatch`, and `now`
    // continues from `clock`. The file has one branch, which starts at
    // `Allow`.
    let trail = opened(emptyTrail(), HANDLER);
    for (const name of ['Allow', 'refill', 'clock', 'now'])
      trail = followed(
        trail,
        trail.current!,
        definition(LIMITER, name.length * 7, name, 3),
      );
    const refill = trail.stops.find((stop) => stop.name === 'refill')!;
    trail = followed(trail, refill.id, definition(STORE, 6, 'WriteBatch', 9));
    expect(trailRows(trail).map((row) => [row.stop.name, row.lines])).toEqual([
      [null, []],
      ['Allow', [false]],
      ['refill', [false]],
      ['clock', [false, true]],
      ['now', [false, true]],
      ['WriteBatch', [false, false]],
    ]);
  });

  it('leaves out the stops under a file that is closed', () => {
    let trail = investigation();
    trail = opened(trail, 'README.md');
    const handler = trail.stops.find((stop) => stop.path === HANDLER)!;
    const rows = trailRows(trail, new Set([handler.id]));
    expect(drawn(trail, new Set([handler.id]))).toEqual([
      `${HANDLER} (3)`,
      'README.md *',
    ]);
    expect(rows.map((row) => [row.open, row.more])).toEqual([
      [false, false],
      [true, false],
    ]);
  });

  it('keeps one stop for a file the user opens again', () => {
    let trail = investigation();
    trail = opened(trail, 'README.md');
    trail = opened(trail, HANDLER);
    expect(drawn(trail)).toEqual([
      `${HANDLER} (3) *`,
      '  • Allow',
      '  | refill',
      '  • WriteBatch',
      'README.md',
    ]);
  });

  it('adds no second stop for the same line under the same stop', () => {
    let trail = investigation();
    const handler = stopBack(trail)!.id;
    trail = followed(trail, handler, definition(LIMITER, 12, 'Allow', 24));
    expect(trail.stops.length).toBe(4);
    expect(currentStop(trail)?.name).toBe('Allow');
    // The same name followed from another stop is a stop of its own.
    trail = followed(
      trail,
      trail.current!,
      definition(LIMITER, 12, 'Allow', 13),
    );
    expect(trail.stops.length).toBe(5);
  });

  it('goes back to the parent and forward to the stop that was current last', () => {
    let trail = investigation();
    expect(stopForward(trail)).toBe(null);
    const back = stopBack(trail)!;
    expect(back.path).toBe(HANDLER);
    trail = visited(trail, back.id);
    expect(stopBack(trail)).toBe(null);
    // WriteBatch was current after Allow.
    expect(stopForward(trail)?.name).toBe('WriteBatch');
    const allow = trail.stops.find((stop) => stop.name === 'Allow')!;
    trail = visited(visited(trail, allow.id), back.id);
    expect(stopForward(trail)?.name).toBe('Allow');
  });

  it('puts the stops under a removed stop under its parent', () => {
    let trail = investigation();
    const allow = trail.stops.find((stop) => stop.name === 'Allow')!;
    trail = removed(visited(trail, allow.id), allow.id);
    expect(drawn(trail)).toEqual([
      `${HANDLER} (2) *`,
      '  • refill',
      '  • WriteBatch',
    ]);
    // Without the file, the stops under it are files the user opened.
    trail = removed(trail, trail.current!);
    expect(drawn(trail)).toEqual(['refill', 'WriteBatch']);
    expect(trail.current).toBe(null);
  });

  it('drops the oldest opened file when the trail is full', () => {
    let trail = investigation();
    for (let n = 0; trail.stops.length < TRAIL_LIMIT; n++)
      trail = opened(trail, `docs/page${n}.md`);
    trail = opened(trail, 'docs/last.md');
    // The four stops of the first file made room for one.
    expect(trail.stops.length).toBe(TRAIL_LIMIT - 3);
    expect(trail.stops.some((stop) => stop.path === HANDLER)).toBe(false);
    expect(currentStop(trail)?.path).toBe('docs/last.md');
  });

  it('never drops the file a new stop goes under', () => {
    let trail = opened(emptyTrail(), HANDLER);
    const handler = trail.current!;
    for (let n = 0; trail.stops.length < TRAIL_LIMIT; n++)
      trail = opened(trail, `docs/page${n}.md`);
    trail = followed(trail, handler, definition(STORE, 6, 'WriteBatch', 37));
    expect(trail.stops.some((stop) => stop.id === handler)).toBe(true);
    expect(trail.stops.some((stop) => stop.path === 'docs/page0.md')).toBe(
      false,
    );
    expect(currentStop(trail)?.name).toBe('WriteBatch');
  });
});

describe('stopLabel', () => {
  it('names an opened file by its name and its folder', () => {
    const trail = opened(emptyTrail(), HANDLER);
    expect(stopLabel(currentStop(trail)!, null)).toEqual({
      title: 'handler.go',
      where: 'internal/orders',
      hint: `${HANDLER}, opened`,
    });
    const top = opened(emptyTrail(), 'README.md');
    expect(stopLabel(currentStop(top)!, null).where).toBe('');
  });

  it('names a followed stop by the name and says where it was followed from', () => {
    const trail = investigation();
    const stop = currentStop(trail)!;
    expect(stopLabel(stop, stopBack(trail))).toEqual({
      title: 'WriteBatch',
      where: 'store.go:6',
      hint: `${STORE}:6, the definition of WriteBatch, followed from handler.go:37`,
    });
  });
});

describe('a stop from a link of a discussion', () => {
  // The place a link in an answer names, for a discussion about lines of
  // the handler that start at line 21.
  const link = (path: string, line: number): Followed => ({
    path,
    line,
    text: '',
    name: 'Why is the order checked first?',
    how: 'discussion',
    fromLine: 21,
  });

  it('is listed by its place and names the discussion in its hint', () => {
    const file = opened(emptyTrail(), HANDLER);
    const trail = followed(file, file.current!, link(STORE, 6));
    const stop = currentStop(trail)!;
    expect(howTag(stop.how)).toBe('cited');
    expect(stopLabel(stop, stopBack(trail))).toEqual({
      title: 'store.go:6',
      where: '',
      hint: `${STORE}:6, cited in the discussion "Why is the order checked first?", which is about handler.go:21`,
    });
  });

  it('names only the file when the discussion is about a whole file', () => {
    const file = opened(emptyTrail(), HANDLER);
    const trail = followed(file, file.current!, {
      ...link(STORE, 6),
      fromLine: null,
    });
    expect(stopLabel(currentStop(trail)!, stopBack(trail)).hint).toBe(
      `${STORE}:6, cited in the discussion "Why is the order checked first?", which is about handler.go`,
    );
  });

  it('is one stop for one place, however often the link is clicked', () => {
    const file = opened(emptyTrail(), HANDLER);
    const once = followed(file, file.current!, link(STORE, 6));
    const other = followed(once, file.current!, link(LIMITER, 5));
    const again = followed(other, file.current!, link(STORE, 6));
    expect(again.stops).toHaveLength(3);
    expect(currentStop(again)!.path).toBe(STORE);
  });

  it('is found by the title of its discussion and is read again when saved', () => {
    const file = opened(emptyTrail(), HANDLER);
    const trail = followed(file, file.current!, link(STORE, 6));
    expect(trailFound(trail, 'checked first').matches.size).toBe(1);
    expect(trailFromSaved(JSON.parse(JSON.stringify(trail)))).toEqual(trail);
  });
});

describe('fileBefore and fileAfter', () => {
  // Three files are opened one after the other, and a name is followed
  // from the second one into the first one.
  function threeFiles(): Trail {
    let trail = opened(emptyTrail(), HANDLER);
    trail = opened(trail, LIMITER);
    trail = followed(
      trail,
      trail.current!,
      definition(HANDLER, 24, 'Create', 12),
    );
    return opened(trail, STORE);
  }

  it('give the file listed above and below the file of the current stop', () => {
    const trail = threeFiles();
    expect(currentStop(trail)?.path).toBe(STORE);
    expect(fileBefore(trail)?.path).toBe(LIMITER);
    expect(fileAfter(trail)).toBeNull();
    const first = visited(trail, fileBefore(trail)!.id);
    expect(fileBefore(first)?.path).toBe(HANDLER);
    expect(fileAfter(first)?.path).toBe(STORE);
  });

  it('count from the file that holds the current stop, not from the file the stop is in', () => {
    // `Create` is in handler.go, and it is under limiter.go in the list.
    const trail = threeFiles();
    const create = trail.stops.find((stop) => stop.name === 'Create')!;
    const at = visited(trail, create.id);
    expect(fileBefore(at)?.path).toBe(HANDLER);
    expect(fileBefore(at)?.parent).toBeNull();
    expect(fileAfter(at)?.path).toBe(STORE);
  });

  it('give nothing for an empty trail', () => {
    expect(fileBefore(emptyTrail())).toBeNull();
    expect(fileAfter(emptyTrail())).toBeNull();
  });
});

describe('trailFound', () => {
  // The names of the stops a search keeps, in the order of the list, with
  // a star on each stop that matches.
  const kept = (trail: Trail, query: string) => {
    const found = trailFound(trail, query);
    return trailRows(found.trail).map(
      ({ stop }) =>
        (stop.name ?? stop.path) + (found.matches.has(stop.id) ? ' *' : ''),
    );
  };

  it('keeps the stops in a file whose path has the text, with the stops above them', () => {
    // `Allow` and `refill` are in limiter.go, under handler.go.
    expect(kept(investigation(), 'limiter')).toEqual([
      HANDLER,
      'Allow *',
      'refill *',
    ]);
    expect(kept(investigation(), 'store.go')).toEqual([
      HANDLER,
      'WriteBatch *',
    ]);
  });

  it('keeps the stops whose name has the text, whatever the case of the letters', () => {
    expect(kept(investigation(), ' REFILL ')).toEqual([
      HANDLER,
      'Allow',
      'refill *',
    ]);
  });

  it('draws a stop in the column of its parent when the search keeps no other stop under that parent', () => {
    // `refill` has two stops under it, `clock` and `WriteBatch`, so each
    // of them starts a branch and is set in by one step.
    let trail = opened(emptyTrail(), HANDLER);
    for (const name of ['Allow', 'refill', 'clock'])
      trail = followed(
        trail,
        trail.current!,
        definition(LIMITER, name.length * 7, name, 3),
      );
    const refill = trail.stops.find((stop) => stop.name === 'refill')!;
    trail = followed(trail, refill.id, definition(STORE, 6, 'WriteBatch', 9));
    expect(drawn(trail)).toEqual([
      `${HANDLER} (4)`,
      '  • Allow',
      '  | refill',
      '    • clock',
      '    • WriteBatch *',
    ]);
    // The search keeps `WriteBatch` and not `clock`, so `WriteBatch` is the
    // only stop under `refill` and continues in its column.
    expect(drawn(trailFound(trail, 'writebatch').trail)).toEqual([
      `${HANDLER} (3)`,
      '  • Allow',
      '  | refill',
      '  | WriteBatch *',
    ]);
  });

  it('has no current stop when the search does not keep it', () => {
    // The current stop of the investigation is `WriteBatch`.
    expect(trailFound(investigation(), 'refill').trail.current).toBeNull();
    expect(currentStop(trailFound(investigation(), 'store').trail)?.name).toBe(
      'WriteBatch',
    );
  });

  it('keeps every stop for an empty text, and none for a text that is nowhere', () => {
    expect(trailFound(investigation(), '  ').trail.stops).toHaveLength(4);
    expect(trailFound(investigation(), 'zzz').trail.stops).toHaveLength(0);
    expect(trailFound(investigation(), 'zzz').matches.size).toBe(0);
  });
});

describe('trailFromSaved', () => {
  // What the settings file holds for a trail: the trail as JSON text, read
  // again.
  const saved = (trail: Trail): any => JSON.parse(JSON.stringify(trail));

  it('gives back a trail that was saved', () => {
    const trail = investigation();
    expect(trailFromSaved(saved(trail))).toEqual(trail);
    expect(trailFromSaved(saved(emptyTrail()))).toEqual(emptyTrail());
  });

  it('gives an empty trail for a workspace that has none saved', () => {
    expect(trailFromSaved(null)).toEqual(emptyTrail());
    expect(trailFromSaved(undefined)).toEqual(emptyTrail());
    expect(trailFromSaved('trail')).toEqual(emptyTrail());
    expect(trailFromSaved({})).toEqual(emptyTrail());
  });

  it('works out the next id and the clock from the stops', () => {
    const trail = investigation();
    const from = { ...saved(trail), nextId: 1, clock: 'late' };
    const read = trailFromSaved(from);
    expect(read).toEqual(trail);
    // A name followed in the trail that was read gets an id no stop has.
    const next = followed(
      read,
      read.current!,
      definition(STORE, 20, 'Ping', 8),
    );
    expect(new Set(next.stops.map((stop) => stop.id)).size).toBe(5);
  });

  it('leaves out fields a stop does not have', () => {
    const from = saved(investigation());
    from.stops[0].extra = 'x';
    expect(trailFromSaved(from)).toEqual(investigation());
  });

  it('gives an empty trail when a stop is not a stop', () => {
    const broken = (change: (from: any) => void) => {
      const from = saved(investigation());
      change(from);
      return trailFromSaved(from);
    };
    expect(broken((from) => delete from.stops[1].path)).toEqual(emptyTrail());
    expect(broken((from) => (from.stops[1].line = '12'))).toEqual(emptyTrail());
    expect(broken((from) => (from.stops[1].how = 'guessed'))).toEqual(
      emptyTrail(),
    );
    expect(broken((from) => (from.stops[2] = null))).toEqual(emptyTrail());
    // Two stops with one id.
    expect(broken((from) => (from.stops[2].id = from.stops[1].id))).toEqual(
      emptyTrail(),
    );
    // A current stop the trail does not have.
    expect(broken((from) => (from.current = 99))).toEqual(emptyTrail());
  });

  it('gives an empty trail when the parent of a stop is not a stop before it', () => {
    const from = saved(investigation());
    // The first stop under the file gets the stop under it as its parent,
    // so each of the two would be above the other.
    from.stops[1].parent = from.stops[2].id;
    expect(trailFromSaved(from)).toEqual(emptyTrail());
    const lost = saved(investigation());
    lost.stops[3].parent = 99;
    expect(trailFromSaved(lost)).toEqual(emptyTrail());
  });
});

describe('the tree a stop is in', () => {
  // The trail of `investigation`, and a second file the user opened with
  // one name followed from it.
  function twoTrees(): { trail: Trail; other: number } {
    let trail = opened(investigation(), 'cmd/main.go');
    const other = trail.current!;
    trail = followed(trail, other, definition(STORE, 40, 'Open', 9));
    return { trail, other };
  }
  const names = (trail: Trail, id: number) =>
    treeOf(trail, id).map((stop) => stop.name ?? stop.path);

  it('is the file the user opened and every stop under it', () => {
    const { trail } = twoTrees();
    const handler = trail.stops[0].id;
    expect(names(trail, handler)).toEqual([
      HANDLER,
      'Allow',
      'refill',
      'WriteBatch',
    ]);
  });

  it('is the same tree for every stop in it', () => {
    const { trail } = twoTrees();
    const refill = trail.stops.find((stop) => stop.name === 'refill')!;
    expect(names(trail, refill.id)).toEqual(names(trail, trail.stops[0].id));
  });

  it('leaves out the stops of other files the user opened', () => {
    const { trail, other } = twoTrees();
    expect(names(trail, other)).toEqual(['cmd/main.go', 'Open']);
  });

  it('is empty for a stop the trail does not have', () => {
    expect(treeOf(investigation(), 999)).toEqual([]);
  });

  it('names each file of the tree once', () => {
    const { trail, other } = twoTrees();
    expect(filesOfTree(trail, trail.stops[0].id)).toEqual([
      HANDLER,
      LIMITER,
      STORE,
    ]);
    expect(filesOfTree(trail, other)).toEqual(['cmd/main.go', STORE]);
  });
});

describe('withoutTree', () => {
  it('takes the file and every stop under it out of the trail', () => {
    let trail = opened(investigation(), 'cmd/main.go');
    const other = trail.current!;
    trail = withoutTree(trail, trail.stops[0].id);
    expect(trail.stops.map((stop) => stop.path)).toEqual(['cmd/main.go']);
    expect(trail.current).toBe(other);
  });

  it('takes the tree out when it is given a stop under the file', () => {
    const trail = investigation();
    const refill = trail.stops.find((stop) => stop.name === 'refill')!;
    expect(withoutTree(trail, refill.id).stops).toEqual([]);
  });

  it('leaves no current stop when the current stop was in the tree', () => {
    const trail = investigation();
    expect(withoutTree(trail, trail.stops[0].id).current).toBeNull();
  });

  it('returns the trail itself for a stop the trail does not have', () => {
    const trail = investigation();
    expect(withoutTree(trail, 999)).toBe(trail);
  });
});
