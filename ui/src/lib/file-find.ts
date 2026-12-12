// The places a search found in a large file, for LargeSourceView.svelte.
//
// The core searches the whole file once and answers with a summary: how
// many places each chunk of the file holds (`FindSummary` in ipc/types.ts).
// The places themselves are asked for one chunk at a time, when the view
// needs them. So going from one place to the next reads at most one chunk,
// however many places the file holds.
//
// A place is known by its index: its position among all the places of the
// file, in the order of the file, counted from 0.

import type { FindSummary, NavSpan } from './ipc/types';

// The places of this many chunks are kept in memory.
const KEPT_CHUNKS = 8;

export class FileFind {
  // How many places the file holds.
  readonly total: number;
  // True when the file holds more places than `total` (see `FindSummary`).
  readonly capped: boolean;
  // The marks for the right edge of the view.
  readonly ticks: { line: number; index: number }[];

  // The chunks that hold a place, in the order of the file: the number of
  // each and how many places it holds.
  private entries: [number, number][];
  // `before[i]` is how many places the chunks in front of `entries[i]`
  // hold together, which is the index of the first place of `entries[i]`.
  private before: number[] = [];
  // The places of the chunks that were asked for last, by the number of
  // the chunk. The chunk used last is the last entry.
  private kept = new Map<number, Promise<NavSpan[]>>();

  // `summary` is the answer of the core. `chunkOf` gives the number of the
  // chunk that holds the line with an index, counted from 0
  // (`SourceFile.chunkOf`). `read` asks the core for the places of one
  // chunk (`api.fileFindChunk`).
  constructor(
    summary: FindSummary,
    private chunkOf: (index: number) => number,
    private read: (chunk: number) => Promise<NavSpan[]>,
  ) {
    this.total = summary.total;
    this.capped = summary.capped;
    this.ticks = summary.ticks;
    this.entries = summary.chunks;
    let sum = 0;
    for (const [, count] of this.entries) {
      this.before.push(sum);
      sum += count;
    }
  }

  // The position in `entries` of the first chunk whose number is `chunk`
  // or greater. It is `entries.length` when there is none.
  private entryFrom(chunk: number): number {
    let low = 0;
    let high = this.entries.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.entries[middle][0] < chunk) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  // The places of the chunk at position `entry` of `entries`.
  private placesOf(entry: number): Promise<NavSpan[]> {
    const chunk = this.entries[entry][0];
    let places = this.kept.get(chunk);
    this.kept.delete(chunk);
    places ??= this.read(chunk).catch(() => []);
    this.kept.set(chunk, places);
    for (const oldest of this.kept.keys()) {
      if (this.kept.size <= KEPT_CHUNKS) break;
      this.kept.delete(oldest);
    }
    return places;
  }

  // The place with the index `index`, or null when there is none.
  async at(index: number): Promise<NavSpan | null> {
    if (index < 0 || index >= this.total) return null;
    // The last chunk whose first place has an index of `index` or less.
    let low = 0;
    let high = this.entries.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.before[middle] <= index) low = middle;
      else high = middle - 1;
    }
    const places = await this.placesOf(low);
    return places[index - this.before[low]] ?? null;
  }

  // The index of the first place on line `line`, counted from 1, or below
  // it. When there is none below, it is 0, the first place of the file. -1
  // when the file holds no place.
  async indexFrom(line: number): Promise<number> {
    if (!this.total) return -1;
    const chunk = this.chunkOf(line - 1);
    let entry = this.entryFrom(chunk);
    if (this.entries[entry]?.[0] === chunk) {
      const places = await this.placesOf(entry);
      const within = places.findIndex((place) => place.line >= line);
      if (within >= 0) return this.before[entry] + within;
      entry++;
    }
    return entry < this.entries.length ? this.before[entry] : 0;
  }

  // How many places are on the lines above line `line`, counted from 1.
  // A line number greater than the last line of the file gives `total`.
  // ChangedFind (changed-find.ts) uses it to count the places in a run of
  // lines.
  async countAbove(line: number): Promise<number> {
    if (!this.total) return 0;
    const chunk = this.chunkOf(line - 1);
    const entry = this.entryFrom(chunk);
    if (entry === this.entries.length) return this.total;
    if (this.entries[entry][0] !== chunk) return this.before[entry];
    const places = await this.placesOf(entry);
    const within = places.findIndex((place) => place.line >= line);
    if (within < 0) return this.before[entry] + this.entries[entry][1];
    return this.before[entry] + within;
  }

  // The index of the last place above line `line`, counted from 1. When
  // there is none above, it is the last place of the file. -1 when the
  // file holds no place.
  private async indexAbove(line: number): Promise<number> {
    if (!this.total) return -1;
    const chunk = this.chunkOf(line - 1);
    // The last chunk with a place whose number is `chunk` or less.
    let entry = this.entryFrom(chunk + 1) - 1;
    if (this.entries[entry]?.[0] === chunk) {
      const places = await this.placesOf(entry);
      let within = places.length - 1;
      while (within >= 0 && places[within].line >= line) within--;
      if (within >= 0) return this.before[entry] + within;
      entry--;
    }
    return entry >= 0
      ? this.before[entry] + this.entries[entry][1] - 1
      : this.total - 1;
  }

  // The index of the place the Vim keys `n` and `N` go to (see
  // lib/vim.ts). `line` is the line of the line cursor, and `current` is
  // the index of the place the search is at, or -1. The rules are those of
  // `matchFromLine` in lib/find.ts.
  //   - While the place the search is at is on `line`, the answer is the
  //     place after it, or with `forward` false the place before it. After
  //     the last place comes the first, and before the first the last.
  //   - Otherwise, forward, the answer is the first place below `line`, or
  //     the first of the file when there is none below.
  //   - Otherwise, backward, it is the last place above `line`, or the
  //     last of the file when there is none above.
  // -1 when the file holds no place.
  async indexBeside(
    line: number,
    current: number,
    forward: boolean,
  ): Promise<number> {
    if (!this.total) return -1;
    if ((await this.at(current))?.line === line)
      return (current + (forward ? 1 : -1) + this.total) % this.total;
    return forward ? this.indexFrom(line + 1) : this.indexAbove(line);
  }

  // The places on the lines `first` to `last`, both counted from 1 and
  // both included, in the order of the file.
  async inLines(first: number, last: number): Promise<NavSpan[]> {
    const found: NavSpan[] = [];
    const end = this.chunkOf(last - 1);
    for (
      let entry = this.entryFrom(this.chunkOf(first - 1));
      entry < this.entries.length && this.entries[entry][0] <= end;
      entry++
    )
      for (const place of await this.placesOf(entry))
        if (place.line >= first && place.line <= last) found.push(place);
    return found;
  }
}
