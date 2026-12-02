import { describe, expect, it } from 'vitest';
import {
  currentStop,
  emptyTrail,
  followed,
  opened,
  removed,
  stopBack,
  stopForward,
  stopLabel,
  TRAIL_LIMIT,
  trailRows,
  visited,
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

// The list as text, one stop on a line, indented by its depth, with a star
// on the current stop.
const drawn = (trail: Trail) =>
  trailRows(trail).map(
    ({ stop, depth }) =>
      '  '.repeat(depth) +
      (stop.name ?? stop.path) +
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
      HANDLER,
      '  Allow',
      '    refill',
      '  WriteBatch *',
    ]);
  });

  it('keeps one stop for a file the user opens again', () => {
    let trail = investigation();
    trail = opened(trail, 'README.md');
    trail = opened(trail, HANDLER);
    expect(drawn(trail)).toEqual([
      HANDLER + ' *',
      '  Allow',
      '    refill',
      '  WriteBatch',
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
    expect(drawn(trail)).toEqual([HANDLER + ' *', '  refill', '  WriteBatch']);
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
