// The code trail: a record of how the user went from one place in the code
// to another, kept apart from the components so it can be tested.
// TrailPanel.svelte draws it, and lib/state/app.svelte.ts changes it as the
// user moves.
//
// The trail is a list of stops that form trees.
//   - A stop without a parent is a file the user opened: from the file tree,
//     from a file tab, by its name, or from a list of search results. A file
//     has at most one such stop.
//   - A stop with a parent is a place the user came to by following a name:
//     to its definition, to its declaration, or to one of its references.
//     Its parent is the stop the user followed the name from.
//   - A stop with a parent can also be a place the user came to by a click
//     on a link in an answer of a discussion about code. Its parent is the
//     stop of the file the discussion is about, wherever the user was when
//     they clicked. So all the places one discussion led to are listed
//     together under that file.
// One stop is the current one: the stop the user is at.
//
// Going back to an earlier stop and following another name from there adds
// a second child to that stop. The first child and everything under it
// stay in the trail.
//
// Every function here returns a new trail and leaves the one it was given
// as it is.
//
// The app saves the trail of a folder with the folder's file tabs, and
// reads it again when the user opens the folder (see `saveSession` and
// `restoreSession` in lib/state/app.svelte.ts, and `trailFromSaved` here).

// How the user came to a stop.
//   - `opened`: the user opened the file without following a name.
//   - `definition`: the user went to the definition of a name.
//   - `declaration`: the user went to the declaration of a name, such as a
//     prototype in a C header.
//   - `reference`: the user went to a place where a name is used.
//   - `discussion`: the user clicked a link to the place in an answer of a
//     discussion about code.
export type TrailHow =
  'opened' | 'definition' | 'declaration' | 'reference' | 'discussion';

export type TrailStop = {
  // A number that names the stop. No two stops of a trail share it.
  id: number;
  // The `id` of the stop the user followed a name from, or null for a file
  // the user opened.
  parent: number | null;
  // The file of the stop, by its path inside the workspace.
  path: string;
  // The line the user arrived at, counted from 1, or null for a file the
  // user opened.
  line: number | null;
  // The code of that line. It is an empty text when `line` is null. It is
  // also empty for a stop with the `how` `discussion`, because a link in an
  // answer names a line and does not carry its code.
  text: string;
  // The name the user followed to come here, or null for a file the user
  // opened. For a stop with the `how` `discussion` it is the title of the
  // discussion.
  name: string | null;
  how: TrailHow;
  // The line of the parent's file on which the user followed the name, or
  // null when the stop has no parent. For a stop with the `how`
  // `discussion` it is the first line of the code the discussion is about,
  // or null when the discussion is about the whole file.
  fromLine: number | null;
  // When the stop last became the current one, as a number that grows with
  // every change of the current stop. A stop that was current later has a
  // larger number.
  seen: number;
};

export type Trail = {
  stops: TrailStop[];
  // The `id` of the current stop, or null when the trail is empty.
  current: number | null;
  // The `id` the next new stop gets.
  nextId: number;
  // The `seen` the next current stop gets.
  clock: number;
};

// The most stops a trail keeps. When a new stop would be one more, the
// oldest file the user opened is dropped with everything under it. The
// file that the new stop goes under is never the one that is dropped.
export const TRAIL_LIMIT = 300;

export const emptyTrail = (): Trail => ({
  stops: [],
  current: null,
  nextId: 1,
  clock: 1,
});

const HOWS: readonly unknown[] = [
  'opened',
  'definition',
  'declaration',
  'reference',
  'discussion',
];
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;
const isCountOrNull = (value: unknown): value is number | null =>
  value === null || isCount(value);

// The trail that was saved as `saved`, which is a value read from the
// settings file and can have any form. Returns an empty trail when `saved`
// is not a trail this file can work with. Every rule below must hold.
//   - `saved` has a list `stops`, and every stop has all the fields of
//     `TrailStop` with values of the right type.
//   - No two stops have the same `id`.
//   - The `parent` of a stop is the `id` of a stop earlier in the list.
//     The functions of this file only ever add a stop after its parent, and
//     the rule makes sure that no stop is above itself.
//   - `current` is null or the `id` of a stop.
// `nextId` and `clock` are not read from `saved`. They are worked out from
// the stops, so that they are greater than every `id` and every `seen`.
export function trailFromSaved(saved: unknown): Trail {
  const from = saved as { stops?: unknown; current?: unknown } | null;
  if (typeof from !== 'object' || !from || !Array.isArray(from.stops))
    return emptyTrail();
  const stops: TrailStop[] = [];
  const ids = new Set<number>();
  for (const one of from.stops as (Partial<TrailStop> | null)[]) {
    if (typeof one !== 'object' || !one) return emptyTrail();
    const { id, parent, path, line, text, name, how, fromLine, seen } = one;
    if (
      !isCount(id) ||
      ids.has(id) ||
      !(parent === null || ids.has(parent as number)) ||
      typeof path !== 'string' ||
      !isCountOrNull(line) ||
      typeof text !== 'string' ||
      !(name === null || typeof name === 'string') ||
      !HOWS.includes(how) ||
      !isCountOrNull(fromLine) ||
      !isCount(seen)
    )
      return emptyTrail();
    ids.add(id);
    stops.push({
      id,
      parent: parent as number | null,
      path,
      line,
      text,
      name,
      how: how as TrailHow,
      fromLine,
      seen,
    });
  }
  const current = from.current;
  if (!(current === null || ids.has(current as number))) return emptyTrail();
  return {
    stops,
    current: current as number | null,
    nextId: Math.max(0, ...ids) + 1,
    clock: Math.max(0, ...stops.map((stop) => stop.seen)) + 1,
  };
}

export const stopById = (trail: Trail, id: number | null): TrailStop | null =>
  (id == null ? null : trail.stops.find((stop) => stop.id === id)) ?? null;

export const currentStop = (trail: Trail): TrailStop | null =>
  stopById(trail, trail.current);

// The stop without a parent that is at the top of the tree `stop` is in.
export function rootOf(trail: Trail, stop: TrailStop): TrailStop {
  let at = stop;
  for (;;) {
    const parent = stopById(trail, at.parent);
    if (!parent) return at;
    at = parent;
  }
}

// `trail` with the stop `id` as its current stop. Returns `trail` itself
// when it has no such stop.
export function visited(trail: Trail, id: number): Trail {
  if (!stopById(trail, id)) return trail;
  return {
    ...trail,
    stops: trail.stops.map((stop) =>
      stop.id === id ? { ...stop, seen: trail.clock } : stop,
    ),
    current: id,
    clock: trail.clock + 1,
  };
}

// `trail` with one more stop, which becomes the current one. When the trail
// is at TRAIL_LIMIT, room is made first (see TRAIL_LIMIT).
function added(trail: Trail, stop: Omit<TrailStop, 'id' | 'seen'>): Trail {
  let stops = trail.stops;
  if (stops.length >= TRAIL_LIMIT) {
    const parent = stopById(trail, stop.parent);
    const kept = parent ? rootOf(trail, parent).id : null;
    const oldest = stops.find((one) => one.parent == null && one.id !== kept);
    if (oldest)
      stops = stops.filter((one) => rootOf(trail, one).id !== oldest.id);
  }
  return {
    stops: [...stops, { ...stop, id: trail.nextId, seen: trail.clock }],
    current: trail.nextId,
    nextId: trail.nextId + 1,
    clock: trail.clock + 1,
  };
}

// The trail after the user opened the file at `path` without following a
// name. The stop of that file becomes the current one. The file gets a
// stop if it has none yet.
export function opened(trail: Trail, path: string): Trail {
  const root = trail.stops.find(
    (stop) => stop.parent == null && stop.path === path,
  );
  if (root) return visited(trail, root.id);
  return added(trail, {
    parent: null,
    path,
    line: null,
    text: '',
    name: null,
    how: 'opened',
    fromLine: null,
  });
}

// Where the user came to by following a name or a link of a discussion,
// for `followed`. The fields are those of `TrailStop`.
export type Followed = {
  path: string;
  line: number;
  text: string;
  name: string;
  how: Exclude<TrailHow, 'opened'>;
  fromLine: number | null;
};

// The trail after the user followed a name, or a link of a discussion, from
// the stop `parent` to the place `to`. The place becomes a stop under
// `parent` and the current stop. If `parent` already has a stop for that line
// of that file, that  stop becomes the current one and no stop is added.
// Returns `trail` itself when it has no stop `parent`.
export function followed(trail: Trail, parent: number, to: Followed): Trail {
  if (!stopById(trail, parent)) return trail;
  const same = trail.stops.find(
    (stop) =>
      stop.parent === parent && stop.path === to.path && stop.line === to.line,
  );
  if (same) return visited(trail, same.id);
  return added(trail, { ...to, parent });
}

// `trail` without the stop `id`. The stops under it are put under its
// parent, or become files the user opened when it has none. If it was the
// current stop, its parent becomes the current one.
export function removed(trail: Trail, id: number): Trail {
  const gone = stopById(trail, id);
  if (!gone) return trail;
  return {
    ...trail,
    stops: trail.stops
      .filter((stop) => stop.id !== id)
      .map((stop) =>
        stop.parent === id ? { ...stop, parent: gone.parent } : stop,
      ),
    current: trail.current === id ? gone.parent : trail.current,
  };
}

// The stops of the tree that the stop `id` is in, in the order of
// `trail.stops`: the file the user opened that is at the top of the tree,
// and every stop under that file at any depth. Empty when the trail has no
// stop `id`.
//
// The list is read once from its start to its end. That finds every stop of
// the tree, because a stop is always later in `trail.stops` than its
// parent.
export function treeOf(trail: Trail, id: number): TrailStop[] {
  const stop = stopById(trail, id);
  if (!stop) return [];
  const inTree = new Set([rootOf(trail, stop).id]);
  const tree: TrailStop[] = [];
  for (const one of trail.stops) {
    const belongs =
      inTree.has(one.id) || (one.parent != null && inTree.has(one.parent));
    if (!belongs) continue;
    inTree.add(one.id);
    tree.push(one);
  }
  return tree;
}

// The paths of the files of the tree that the stop `id` is in (see
// `treeOf`), each path once, in the order the stops were added.
export function filesOfTree(trail: Trail, id: number): string[] {
  return [...new Set(treeOf(trail, id).map((stop) => stop.path))];
}

// `trail` without the tree that the stop `id` is in (see `treeOf`): the
// file the user opened and every stop under it. If the current stop was in
// that tree, the trail has no current stop afterwards. Returns `trail`
// itself when it has no stop `id`.
export function withoutTree(trail: Trail, id: number): Trail {
  const gone = new Set(treeOf(trail, id).map((stop) => stop.id));
  if (!gone.size) return trail;
  let current = trail.current;
  if (current != null && gone.has(current)) current = null;
  return {
    ...trail,
    stops: trail.stops.filter((stop) => !gone.has(stop.id)),
    current,
  };
}

// The stop that "back in the trail" goes to: the parent of the current
// stop. Null when the current stop is a file the user opened, and when the
// trail is empty.
export const stopBack = (trail: Trail): TrailStop | null =>
  stopById(trail, currentStop(trail)?.parent ?? null);

// The stop that "forward in the trail" goes to: of the stops under the
// current stop, the one that was current last. Null when the current stop
// has no stop under it.
export function stopForward(trail: Trail): TrailStop | null {
  let last: TrailStop | null = null;
  for (const stop of trail.stops)
    if (stop.parent === trail.current && trail.current != null)
      if (!last || stop.seen > last.seen) last = stop;
  return last;
}

// The file the user opened that is `step` places from the file that holds
// the current stop, counted in the order the list shows the files. Null
// when the trail has no current stop, and when the list has no file at
// that place.
function fileBeside(trail: Trail, step: number): TrailStop | null {
  const current = currentStop(trail);
  if (!current) return null;
  const files = trail.stops.filter((stop) => stop.parent == null);
  const at = files.indexOf(rootOf(trail, current));
  return files[at + step] ?? null;
}

// The stop that "previous file of the trail" goes to: the file the user
// opened that the list shows directly above the file that holds the
// current stop. Null when that file is the first file of the list, and
// when the trail has no current stop.
export const fileBefore = (trail: Trail): TrailStop | null =>
  fileBeside(trail, -1);

// The stop that "next file of the trail" goes to: the file the user opened
// that the list shows directly below the file that holds the current stop,
// after all the stops under it. Null when that file is the last file of
// the list, and when the trail has no current stop.
export const fileAfter = (trail: Trail): TrailStop | null =>
  fileBeside(trail, 1);

// The part of a trail that a search for the text `query` shows.
export type TrailFound = {
  // The trail with only the stops the search keeps: every stop that
  // matches, and every stop above a stop that matches, up to the file the
  // user opened. The stops above are kept so that each match is still
  // listed under the stops the user followed to reach it. `current` is
  // null when the search does not keep the current stop.
  trail: Trail;
  // The `id` of each stop that matches.
  matches: ReadonlySet<number>;
};

// Searches the stops of `trail` for the text `query`. A stop matches when
// the path of its file contains `query`, or when the name the user followed
// to reach it contains `query`. Capital and small letters count as the
// same, and spaces around `query` are ignored. Every stop matches an empty
// `query`.
export function trailFound(trail: Trail, query: string): TrailFound {
  const text = query.trim().toLowerCase();
  const matches = new Set<number>();
  const kept = new Set<number>();
  for (const stop of trail.stops) {
    if (
      !stop.path.toLowerCase().includes(text) &&
      !stop.name?.toLowerCase().includes(text)
    )
      continue;
    matches.add(stop.id);
    // Keeps the stop and every stop above it. The walk ends at a stop that
    // is kept already, because the stops above that one are kept too.
    let at: TrailStop | null = stop;
    while (at && !kept.has(at.id)) {
      kept.add(at.id);
      at = stopById(trail, at.parent);
    }
  }
  return {
    trail: {
      ...trail,
      stops: trail.stops.filter((stop) => kept.has(stop.id)),
      current:
        trail.current != null && kept.has(trail.current) ? trail.current : null,
    },
    matches,
  };
}

// One row of the list of the trail.
export type TrailRow = {
  stop: TrailStop;
  // How many steps the row is set in from the left edge. See `trailRows`.
  level: number;
  // True when the row is the first row of a branch, which the list draws
  // with a dot. False for a file the user opened, and for a stop that
  // continues from the row directly above it, which the list draws with a
  // line.
  start: boolean;
  // True when the list has a row for a stop under this one.
  more: boolean;
  // One entry for each level less than `level`. The list uses the entries
  // to draw the line that joins a stop to the branches that start from it.
  // `lines[n]` is about the nearest row above this one that has level `n`.
  // The branches of that row are the rows below it that start a branch at
  // level `n + 1`.
  //   - `lines[n]` is true when that row has another branch further down
  //     the list than this row.
  //   - `lines[n]` is false when this row is the last branch of that row,
  //     or is inside its last branch.
  // Empty for a file the user opened.
  lines: boolean[];
  // For a file the user opened, how many stops are under it, at any depth.
  // 0 for every other stop.
  under: number;
  // For a file the user opened, whether the stops under it are listed.
  // True for every other stop.
  open: boolean;
};

// The rows of the list, from top to bottom. A stop is followed by the stops
// under it, and stops with the same parent are in the order they were
// added. `closed` holds the `id` of each file the user opened whose stops
// are left out, so that the file is one row.
//
// A row is set in only where the user had a choice of ways, so that a long
// run of names followed one after the other stays in one column.
//   - A file the user opened has level 0.
//   - A stop under a file has level 1 and starts a branch.
//   - A stop that is the only stop under its parent has the level of its
//     parent. It continues the branch of its parent and is the row
//     directly below it.
//   - A stop whose parent has several stops under it has one level more
//     than its parent, and starts a branch.
// So the parent of a row that starts a branch is the nearest row above it
// that has one level less.
export function trailRows(
  trail: Trail,
  closed: ReadonlySet<number> = new Set(),
): TrailRow[] {
  const under = new Map<number | null, TrailStop[]>();
  for (const stop of trail.stops) {
    const list = under.get(stop.parent);
    if (list) list.push(stop);
    else under.set(stop.parent, [stop]);
  }
  const rows: TrailRow[] = [];
  // Adds the rows of the stops under `parent`, and returns how many stops
  // are under it at any depth. `level` and `lines` are those of the row of
  // `parent`.
  const walk = (
    parent: TrailStop,
    level: number,
    lines: boolean[],
    listed: boolean,
  ): number => {
    const stops = under.get(parent.id) ?? [];
    const start = parent.parent == null || stops.length > 1;
    let count = stops.length;
    stops.forEach((stop, index) => {
      const row: TrailRow = {
        stop,
        level: start ? level + 1 : level,
        start,
        more: under.has(stop.id),
        // A row that starts a branch has one level more than `parent`, so
        // it has one more entry: whether `parent` has another branch after
        // this one. A row that continues from `parent` has the same levels
        // to its left as `parent`, so it has the same entries.
        lines: start ? [...lines, index < stops.length - 1] : lines,
        under: 0,
        open: true,
      };
      if (listed) rows.push(row);
      count += walk(stop, row.level, row.lines, listed);
    });
    return count;
  };
  for (const file of under.get(null) ?? []) {
    const open = !closed.has(file.id);
    const row: TrailRow = {
      stop: file,
      level: 0,
      start: false,
      more: false,
      lines: [],
      under: 0,
      open,
    };
    rows.push(row);
    row.under = walk(file, 0, row.lines, open);
    row.more = open && row.under > 0;
  }
  return rows;
}

// The words shown for how the user came to a stop, after the place of the
// stop. A definition needs none, because it is the usual case.
const HOW_TAGS: Record<TrailHow, string> = {
  opened: '',
  definition: '',
  declaration: 'declared',
  reference: 'used',
  discussion: 'cited',
};
export const howTag = (how: TrailHow): string => HOW_TAGS[how] ?? '';

const nameOfFile = (path: string) => path.slice(path.lastIndexOf('/') + 1);

// What the list shows for a stop.
//   - `title` is the name the user followed, or the name of the file for a
//     file the user opened.
//   - `where` is the file and the line for a stop with a name, such as
//     `store.go:77`, and the folder of the file for a file the user
//     opened.
//   - `hint` is one sentence on how the user came there, with the whole
//     path, for the label that appears over the row.
// A stop the user came to through a link of a discussion is shown by its
// place, because every stop of one discussion has the same title.
//   - `title` is the file and the line, such as `store.go:77`.
//   - `where` is empty, so that the narrow list has room for all of
//     `title` with the line.
//   - `hint` names the discussion by its title, and the code the
//     discussion is about.
export function stopLabel(
  stop: TrailStop,
  parent: TrailStop | null,
): { title: string; where: string; hint: string } {
  const file = nameOfFile(stop.path);
  const folder = stop.path.slice(
    0,
    Math.max(0, stop.path.length - file.length - 1),
  );
  if (stop.name == null || stop.line == null)
    return { title: file, where: folder, hint: `${stop.path}, opened` };
  if (stop.how === 'discussion') {
    const about = !parent
      ? ''
      : stop.fromLine != null
        ? `, which is about ${nameOfFile(parent.path)}:${stop.fromLine}`
        : `, which is about ${nameOfFile(parent.path)}`;
    return {
      title: `${file}:${stop.line}`,
      where: '',
      hint: `${stop.path}:${stop.line}, cited in the discussion "${stop.name}"${about}`,
    };
  }
  const what =
    stop.how === 'reference'
      ? 'a use'
      : stop.how === 'declaration'
        ? 'the declaration'
        : 'the definition';
  const from =
    parent && stop.fromLine != null
      ? `, followed from ${nameOfFile(parent.path)}:${stop.fromLine}`
      : '';
  return {
    title: stop.name,
    where: `${file}:${stop.line}`,
    hint: `${stop.path}:${stop.line}, ${what} of ${stop.name}${from}`,
  };
}
