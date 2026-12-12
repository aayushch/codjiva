// The places a search found in a large file that has changes which are
// not saved, for LargeSourceView.svelte.
//
// The text of such a file is a list of pieces (see pieces.ts): runs of
// lines of the saved file, and lines the user changed, which are held in
// memory. A search of it has two sources.
//   - The core searched the saved file (`FileFind` in file-find.ts). A
//     place the core found counts when its line is in a piece of the file,
//     and it is then on the line that line has in the changed text. A
//     place on a line that was changed or removed does not count.
//   - The lines of a piece of text are searched here (`findMatches` in
//     find.ts).
//
// A `ChangedFind` is made for the pieces the text has at one moment, and
// is right for those pieces only. LargeSourceView.svelte makes a new one
// after the text changed.
//
// It has the functions of `FileFind` the view uses. A place is known by
// its index: its position among all the places of the changed text, in
// the order of the text, counted from 0. Lines are counted from 1.

import type { FileFind } from './file-find';
import { FIND_LIMIT, findMatches } from './find';
import type { NavSpan } from './ipc/types';
import type { Piece, TextPiece } from './pieces';

// What a search knows of one piece.
//   - `places` is how many places the piece holds.
//   - `above` is, for a piece of the file, how many places the core found
//     on the lines of the saved file above the first line of the piece.
//     It is 0 for a piece of text.
//   - `firstAt` is, for a piece of text that holds a place, the position
//     in the piece of the first line with a place. It is 0 otherwise.
//   - `capped` is true for a piece of text that holds more places than
//     were counted (FIND_LIMIT).
type Counted = {
  places: number;
  above: number;
  firstAt: number;
  capped: boolean;
};

// What one search knows of the pieces it has counted, by piece. Pieces are
// never changed after they are made, so what was counted for a piece
// stays right for as long as the search is the same: the same answer of
// the core, the same text and the same "Aa" button. After a change of the
// text, only the pieces that change made are counted. A piece that is no
// longer in use anywhere is dropped from it by the JavaScript engine.
export type PieceCounts = WeakMap<Piece, Counted>;

// `ChangedFind.make` counts pieces for at most this many milliseconds at a
// time, and then lets the window draw and handle input before it goes on.
// 8 ms is half of one frame of a 60 Hz screen.
//
// Measured in Node by changed-find.test.ts, for a text of 100,000 pieces:
// the first search takes 130 ms in such turns. A search after a change of
// the text counts only the new pieces and takes 9 ms.
const TURN_MS = 8;

export class ChangedFind {
  // How many places the changed text holds.
  readonly total: number;
  // True when the text holds more places than `total`.
  readonly capped: boolean;
  // The marks for the right edge of the view: the line of a place and the
  // index of that place, in the order of the text.
  readonly ticks: { line: number; index: number }[] = [];
  // `before[i]` is how many places the pieces in front of `parts[i]` hold
  // together, which is the index of the first place of `parts[i]`.
  private before: number[] = [];
  // The places of the piece of text that was asked about last, with their
  // lines counted from 1 inside the piece.
  private lastText: { piece: TextPiece; places: NavSpan[] } | null = null;

  // `base` is the answer of the core for the saved file. `parts` are the
  // pieces of the changed text in order, each with the index of its first
  // line in the text. `counted` has what the search knows of each of them.
  private constructor(
    readonly base: FileFind,
    private parts: { piece: Piece; start: number }[],
    private counted: Counted[],
    private query: string,
    private matchCase: boolean,
  ) {
    let sum = 0;
    let capped = base.capped;
    for (const one of counted) {
      this.before.push(sum);
      sum += one.places;
      if (one.capped) capped = true;
    }
    this.total = sum;
    this.capped = capped;
    this.makeTicks();
  }

  // Makes the search of the text whose pieces are `parts` (`Pieces.over`
  // for all lines). `query` and `matchCase` are what `base` was searched
  // with. `counts` is what this search counted before, and it is added to
  // here.
  //
  // For a piece of the file, the core is asked for the places of at most
  // two chunks: the one that holds the first line of the piece and the one
  // that holds the line after its last.
  //
  // `stopped` is asked between two pieces. When it answers true, because
  // the text or the search changed meanwhile, the work ends and the answer
  // is null.
  static async make(
    base: FileFind,
    parts: { piece: Piece; start: number }[],
    query: string,
    matchCase: boolean,
    counts: PieceCounts,
    stopped: () => boolean,
  ): Promise<ChangedFind | null> {
    const counted: Counted[] = [];
    let turnStart = performance.now();
    for (const { piece } of parts) {
      let known = counts.get(piece);
      if (!known) {
        if (performance.now() - turnStart > TURN_MS) {
          await new Promise((done) => setTimeout(done));
          turnStart = performance.now();
        }
        if (stopped()) return null;
        if (piece.kind === 'text') known = countText(piece, query, matchCase);
        else known = await countFile(base, piece.first, piece.count);
        counts.set(piece, known);
      }
      counted.push(known);
    }
    if (stopped()) return null;
    return new ChangedFind(base, parts, counted, query, matchCase);
  }

  // Fills `ticks`.
  //   - A tick of the core is kept when the line of its place is in a
  //     piece of the file.
  //   - Each piece of text that holds a place gets one tick, for its first
  //     place.
  private makeTicks() {
    // The pieces of the file, as their positions in `parts`. Their lines
    // rise in the saved file, as do the lines of the ticks of the core.
    let at = 0;
    const fromCore: { line: number; index: number }[] = [];
    for (const tick of this.base.ticks) {
      const saved = tick.line - 1;
      while (at < this.parts.length && this.endsBefore(at, saved)) at++;
      if (at === this.parts.length) break;
      // The piece is a piece of the file that ends after the line of the
      // tick. A piece that also starts after that line does not hold it:
      // the line was changed or removed.
      const { piece, start } = this.parts[at];
      if (piece.kind !== 'file' || piece.first > saved) continue;
      fromCore.push({
        line: saved - piece.first + start + 1,
        index: this.before[at] + tick.index - this.counted[at].above,
      });
    }
    let next = 0;
    for (let part = 0; part < this.parts.length; part++) {
      const { piece, start } = this.parts[part];
      const known = this.counted[part];
      if (piece.kind !== 'text' || !known.places) continue;
      const line = start + known.firstAt + 1;
      while (next < fromCore.length && fromCore[next].line < line)
        this.ticks.push(fromCore[next++]);
      this.ticks.push({ line, index: this.before[part] });
    }
    while (next < fromCore.length) this.ticks.push(fromCore[next++]);
  }

  // True when the piece `parts[at]` holds no line of the saved file with
  // the index `saved` or a greater one: a piece of text, and a piece of
  // the file whose last line is in front of that line.
  private endsBefore(at: number, saved: number): boolean {
    const { piece } = this.parts[at];
    return piece.kind === 'text' || piece.first + piece.count <= saved;
  }

  // The position in `parts` of the piece that holds the line with the
  // index `index`, counted from 0. An index beyond the text gives the last
  // piece.
  private partAt(index: number): number {
    let low = 0;
    let high = this.parts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.parts[middle].start <= index) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  // The places in the piece of text `piece`, with their lines counted
  // from 1 inside the piece.
  private placesOf(piece: TextPiece): NavSpan[] {
    if (this.lastText?.piece !== piece)
      this.lastText = {
        piece,
        places: findMatches(piece.text, this.query, this.matchCase),
      };
    return this.lastText.places;
  }

  // How many places are on the lines above line `line`.
  private async countAbove(line: number): Promise<number> {
    if (!this.parts.length || line <= 1) return 0;
    const at = this.partAt(line - 1);
    const { piece, start } = this.parts[at];
    if (line > start + piece.count) return this.total;
    if (!this.counted[at].places) return this.before[at];
    if (piece.kind === 'text') {
      let within = 0;
      for (const place of this.placesOf(piece))
        if (start + place.line < line) within++;
      return this.before[at] + within;
    }
    const saved = line - start + piece.first;
    const above = await this.base.countAbove(saved);
    return this.before[at] + above - this.counted[at].above;
  }

  // The place with the index `index`, or null when there is none.
  async at(index: number): Promise<NavSpan | null> {
    if (index < 0 || index >= this.total) return null;
    // The last piece whose first place has an index of `index` or less.
    let low = 0;
    let high = this.parts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.before[middle] <= index) low = middle;
      else high = middle - 1;
    }
    const { piece, start } = this.parts[low];
    const within = index - this.before[low];
    if (piece.kind === 'text') {
      const place = this.placesOf(piece)[within];
      return place ? { ...place, line: start + place.line } : null;
    }
    const place = await this.base.at(this.counted[low].above + within);
    return place ? { ...place, line: place.line - piece.first + start } : null;
  }

  // The index of the first place on line `line` or below it. When there
  // is none below, it is 0, the first place of the text. -1 when the text
  // holds no place.
  async indexFrom(line: number): Promise<number> {
    if (!this.total) return -1;
    const above = await this.countAbove(line);
    return above < this.total ? above : 0;
  }

  // The index of the place the Vim keys `n` and `N` go to. The rules are
  // those of `FileFind.indexBeside`.
  async indexBeside(
    line: number,
    current: number,
    forward: boolean,
  ): Promise<number> {
    if (!this.total) return -1;
    if ((await this.at(current))?.line === line)
      return (current + (forward ? 1 : -1) + this.total) % this.total;
    if (forward) return this.indexFrom(line + 1);
    const above = await this.countAbove(line);
    return above > 0 ? above - 1 : this.total - 1;
  }

  // The places on the lines `first` to `last`, both included, in the
  // order of the text.
  async inLines(first: number, last: number): Promise<NavSpan[]> {
    const found: NavSpan[] = [];
    if (!this.total) return found;
    for (
      let at = this.partAt(first - 1);
      at < this.parts.length && this.parts[at].start < last;
      at++
    ) {
      const { piece, start } = this.parts[at];
      if (!this.counted[at].places) continue;
      if (piece.kind === 'text') {
        for (const place of this.placesOf(piece)) {
          const line = start + place.line;
          if (line >= first && line <= last) found.push({ ...place, line });
        }
        continue;
      }
      // The lines of the piece that are among `first` to `last`, as lines
      // of the saved file.
      const shift = piece.first - start;
      const from = Math.max(first, start + 1) + shift;
      const to = Math.min(last, start + piece.count) + shift;
      for (const place of await this.base.inLines(from, to))
        found.push({ ...place, line: place.line - shift });
    }
    return found;
  }
}

// What a search for `query` knows of the piece of text `piece`.
function countText(
  piece: TextPiece,
  query: string,
  matchCase: boolean,
): Counted {
  const places = findMatches(piece.text, query, matchCase);
  return {
    places: places.length,
    above: 0,
    firstAt: places.length ? places[0].line - 1 : 0,
    capped: places.length === FIND_LIMIT,
  };
}

// What the search `base` knows of the piece of the file that has `count`
// lines from the line with the index `first` on.
async function countFile(
  base: FileFind,
  first: number,
  count: number,
): Promise<Counted> {
  const above = await base.countAbove(first + 1);
  const through = await base.countAbove(first + count + 1);
  return { places: through - above, above, firstAt: 0, capped: false };
}
