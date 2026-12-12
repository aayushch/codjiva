// One large file as LargeSourceView.svelte holds it: some of its chunks,
// read from the core when they are needed.
//
// A large file is one of more than 2 MiB, which SourceView.svelte does not
// show (see large-files.svelte.ts). Such a file can be far larger than the
// app can hold as one text: a log of several gigabytes has tens of millions
// of lines.
//
// Chunks. The core divides the file into chunks of whole lines, each at
// most 2 MiB long, and says which line each chunk starts with
// (`LinesInfo.chunks`). A chunk of a log file holds some ten thousand
// lines, so the view scrolls through many screens before it needs another
// chunk.
//   - `want` reads the chunks that hold the lines the view is about to
//     show. When those lines are within PREFETCH_LINES of the start or the
//     end of their chunk, the chunk before or after is read as well, so
//     that it is in memory when the view scrolls into it.
//   - At most KEPT_CHUNKS chunks are kept. When one more is read, the chunk
//     that was asked for longest ago is dropped. It is read again if the
//     view comes back to it.
//
// Colours. A chunk is on screen without colours as soon as it is read, and
// with colours once the highlighter has coloured it. The highlighter can
// colour a chunk only after it has read every chunk in front of it (see
// `BlockColours` in highlight-core.ts). `colourOn` therefore reads the file
// from where the highlighter last stopped up to the chunk that needs
// colours. Those chunks go to the highlighter and are not kept here. A
// file whose language has no grammar, such as a log, is never coloured and
// nothing is read for it but the chunks on screen.
//
// A file that changed. Every answer of the core carries the stamp of the
// file (`LinesInfo.stamp`).
//   - A file that was only added to at its end, as a log file is, keeps
//     its stamp. The view gives `grow` what the core says of the file now.
//     The chunks in memory stay. Only the chunk that was the last one can
//     have become longer, and only the lines that are new in it, or
//     longer, are read from the core.
//   - A file that changed in any other way has another stamp. When an
//     answer has another stamp than this object was made with, `stale` is
//     true, nothing more is read, and the view opens the file again.

import type { BlockResult } from './highlight-core';
import { linesOf, plainLines } from './highlight-core';
import type { FileChunk, LinesInfo } from './ipc/types';
import { utf8Bytes } from './caret-place';
import { endingsOf, type LineEnding } from './whitespace';

// The number of the last search that was started, for `nextSearchTicket`.
let lastTicket = 0;
// A number for a search in a file that is greater than the number of every
// search before it, also of the searches before the page was loaded again.
// The core stops a search when one with a greater number has been started
// (`api.fileFind`).
export function nextSearchTicket(): number {
  lastTicket = Math.max(Date.now(), lastTicket + 1);
  return lastTicket;
}

// The most chunks of one file that are kept in memory. With chunks of at
// most 2 MiB, that is at most 12 MiB of the file's text.
export const KEPT_CHUNKS = 6;
// A chunk beside the one in view is read when the lines the view asks for
// are this near to it.
export const PREFETCH_LINES = 2000;

// One chunk in memory.
//   - `raw` is the text of the chunk as the core gave it. It is kept only
//     until the chunk is coloured, and not at all for a file that is not
//     coloured.
//   - `text` is the code of each line, without its line feed.
//   - `endings` says how each line ends.
//   - `plain` is each line as HTML without colours.
//   - `html` is each line as coloured HTML, or null while the chunk is not
//     coloured.
//   - `cut` has the numbers, counted from 1, of the lines of which the
//     core gave only the start, or null when there is none.
//   - `complete` is how many lines of `text` end with a line feed. A line
//     without one can still become longer.
//   - `tail` is the byte of the file from which the chunk is asked for
//     when the file has grown (`FileChunk.tail`).
//   - `start` is the byte of the file at which the chunk starts.
//   - `version` goes up whenever lines were added to the chunk. Colours
//     that were made for an older version do not have all its lines.
//   - `recolour` is true when lines were added to the chunk since it was
//     coloured. Its new lines are shown without colours until the chunk
//     is coloured again.
//   - `adding` is true while the lines that were added to the chunk are
//     read from the core.
type Chunk = {
  raw: string | null;
  text: string[];
  endings: LineEnding[];
  plain: string[];
  html: string[] | null;
  cut: Set<number> | null;
  complete: number;
  tail: number;
  start: number;
  version: number;
  recolour: boolean;
  adding: boolean;
};

// The character the core puts in the place of bytes of a file that are not
// valid UTF-8.
const NOT_TEXT = '\ufffd';

// How many lines of `text` end with a line feed.
const completeIn = (text: string) =>
  text === '' ? 0 : linesOf(text).length - (text.endsWith('\n') ? 0 : 1);

// What a SourceFile asks of the rest of the app. The tests give their own.
//   - `chunk` reads a chunk of a file from the core (`api.fileChunk`).
//     `stamp` is the stamp of the file. With `from`, the text of the
//     answer starts at that byte of the file.
//   - `open`, `colour` and `close` are `openColours`, `colourBlocks` and
//     `closeColours` of highlight-blocks.ts.
//   - `colourText` is `colourText` of highlight-blocks.ts. Without it, the
//     lines the user changed get no colours.
export type SourceDeps = {
  chunk: (
    path: string,
    chunk: number,
    stamp: string,
    from?: number,
  ) => Promise<FileChunk>;
  open: (language: string) => number;
  colour: (
    session: number,
    first: number,
    texts: string[],
    wanted: boolean[],
  ) => Promise<BlockResult | null>;
  close: (session: number) => void;
  colourText?: (
    session: number,
    block: number,
    text: string,
    from: number,
  ) => Promise<string[] | null>;
};

export class SourceFile {
  // What the core said of the file last. `grow` replaces it.
  info: LinesInfo;
  // How many lines the file has.
  count: number;
  // True once an answer of the core showed that the file changed on disk.
  stale = false;
  // Called whenever a chunk was read, a chunk got its colours, the file
  // has grown, or `stale` became true. The view draws its lines again.
  onChange: () => void = () => {};

  // `starts[k]` is the index of the first line of chunk `k`, counted from
  // 0.
  private starts: number[];
  // The chunks in memory by their number. A Map lists its entries in the
  // order they were added, and `want` adds a chunk again, so the first
  // entry is always the chunk that was asked for longest ago.
  private chunks = new Map<number, Chunk>();
  // The chunks that are being read, by their number.
  private reading = new Map<number, Promise<void>>();
  // The session of the highlighter for this file, or null when the file is
  // not coloured: its language has no grammar, or the highlighter failed.
  private session: number | null;
  // The highlighter can colour the chunks 0 to `reached`.
  private reached = 0;
  // True while `colourOn` runs.
  private colouring = false;
  // The chunk the view asked for last. It gets its colours first.
  private focus = 0;
  private closed = false;
  // The functions that wait for a change, from `settled`.
  private waiting: (() => void)[] = [];
  // How many times `grow` has made the file longer.
  private growth = 0;
  // What `startOf` counted last, or null before its first count.
  //   - `chunk` is the chunk it counted in.
  //   - `place` is the place of a line in that chunk, counted from 0.
  //   - `bytes` is how many bytes the lines of the chunk in front of that
  //     line take, with their line feeds.
  //   - `unsure` is the place of the first line that was counted and holds
  //     the character NOT_TEXT, or -1 when no counted line holds it.
  private counted: {
    chunk: Chunk;
    place: number;
    bytes: number;
    unsure: number;
  } | null = null;

  // `info` is what the core said of the file, and `deps` is how chunks are
  // read and coloured.
  constructor(
    info: LinesInfo,
    private deps: SourceDeps,
  ) {
    this.info = info;
    this.count = info.lines;
    this.starts = info.chunks.length ? info.chunks : [0];
    this.session = info.highlighter ? deps.open(info.highlighter) : null;
  }

  // The number of the chunk that holds the line with the index `index`,
  // counted from 0. An index outside the file gives the first or the last
  // chunk.
  chunkOf(index: number): number {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.starts[middle] <= index) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  // The index of the first line of chunk `chunk`, and the index after its
  // last line.
  linesOfChunk(chunk: number): [number, number] {
    return [this.starts[chunk], this.starts[chunk + 1] ?? this.count];
  }

  // The chunk in memory that holds the line with the index `index`, and
  // the place of that line in it. Undefined while the chunk is not in
  // memory.
  private at(index: number): [Chunk, number] | undefined {
    const number = this.chunkOf(index);
    const chunk = this.chunks.get(number);
    return chunk && [chunk, index - this.starts[number]];
  }

  // The code of line `line`, counted from 1, or undefined while the chunk
  // of that line is not in memory.
  textOf(line: number): string | undefined {
    const found = this.at(line - 1);
    return found?.[0].text[found[1]];
  }

  // The line with the index `index`, counted from 0, as HTML: with colours
  // when its chunk is coloured, and without otherwise. Undefined while the
  // chunk of that line is not in memory.
  //
  // A line that was added to a coloured chunk is given without colours
  // until the chunk is coloured again.
  htmlOf(index: number): string | undefined {
    const found = this.at(index);
    return found && (found[0].html?.[found[1]] ?? found[0].plain[found[1]]);
  }

  // The lines of `text` from position `from` on, counted from 0, as HTML.
  // `text` is coloured as text that starts where chunk `chunk` starts.
  // `LargeEdit.colour` (state/large-edit.svelte.ts) asks this for the
  // lines the user changed.
  //
  // Null when the text cannot be coloured now: the file has no colours,
  // or the highlighter has not read the file as far as that chunk yet.
  colourText(
    chunk: number,
    text: string,
    from: number,
  ): Promise<string[] | null> {
    const colour = this.deps.colourText;
    if (this.session == null || !colour || chunk > this.reached)
      return Promise.resolve(null);
    return colour(this.session, chunk, text, from);
  }

  // Takes over what the core says of the file now, after the file was
  // added to at its end. `info` has the stamp this object was made with.
  // Nothing happens when the file is as long as it was.
  //
  // The chunks in memory stay. The chunk that was the last one may have
  // become longer, so the lines that are new in it are read (`addTo`).
  // The chunks after it are new, and are read when the view asks for
  // their lines.
  grow(info: LinesInfo) {
    if (info.stamp !== this.info.stamp || info.bytes === this.info.bytes)
      return;
    const last = this.starts.length - 1;
    this.info = info;
    this.count = info.lines;
    this.starts = info.chunks.length ? info.chunks : [0];
    this.growth++;
    this.addTo(last);
    this.tell();
  }

  // Reads the lines that were added to chunk `number` since it was read,
  // and puts them after the lines the chunk has in memory. The last line
  // in memory is read again when it had no line feed, because it may have
  // become longer. Nothing happens for a chunk that is not in memory.
  //
  // In a file that is coloured, the chunk is coloured again afterwards.
  // Its new lines are on screen without colours until then.
  private addTo(number: number) {
    const held = this.chunks.get(number);
    if (!held || held.adding) return;
    held.adding = true;
    const growth = this.growth;
    this.deps
      .chunk(this.info.relPath, number, this.info.stamp, held.tail)
      .then((answer) => {
        held.adding = false;
        if (this.closed || this.chunks.get(number) !== held) return;
        if (answer.stamp !== this.info.stamp) return this.changed();
        // The core gives the whole chunk when it cannot give a part of it.
        const keep = answer.start === held.tail ? held.complete : 0;
        if (answer.text !== '' || keep === 0) {
          held.text = held.text.slice(0, keep).concat(linesOf(answer.text));
          held.endings = held.endings
            .slice(0, keep)
            .concat(endingsOf(answer.text));
          held.plain = held.plain
            .slice(0, keep)
            .concat(plainLines(answer.text));
          held.complete = keep + completeIn(answer.text);
          held.tail = answer.tail;
          if (answer.cut.length) held.cut = new Set(answer.cut);
          held.version++;
          if (this.session != null) {
            held.raw = null;
            held.recolour = true;
            this.reached = Math.min(this.reached, number);
          }
          this.tell();
          void this.colourOn();
        }
        // The file has grown again while the lines were read.
        if (this.growth !== growth) this.addTo(number);
      })
      .catch(() => this.changed());
  }

  // The byte of the file at which line `line` starts. The line is counted
  // from 1 and the byte from 0. The answer is null in two cases:
  //   - The chunk of the line is not in memory.
  //   - A line of that chunk in front of the line holds the character
  //     NOT_TEXT. Such a line may stand for bytes that are not valid
  //     UTF-8, and its text then does not say how many bytes it has.
  //
  // The byte is the byte the chunk starts at (`Chunk.start`) and the bytes
  // of the lines of the chunk in front of the line, each with its line
  // feed. Adding those up takes longer the further down in the chunk the
  // line is, up to the whole text of one chunk. So `counted` remembers the
  // line that was asked about last. The next answer for a line of the same
  // chunk is counted from there, over the lines between the two. It is
  // counted from the first line of the chunk when the line is nearer to
  // that line than to the remembered one.
  //
  // What was counted for a chunk stays right while the chunk is in memory.
  // Every line in front of another line ends with a line feed. A file that
  // keeps its stamp is only added to at its end (see `grow`), so a line
  // that ends with a line feed keeps its bytes.
  startOf(line: number): number | null {
    const found = this.at(line - 1);
    if (!found) return null;
    const [chunk, to] = found;
    let counted = this.counted;
    if (!counted || counted.chunk !== chunk || to < counted.place - to) {
      counted = { chunk, place: 0, bytes: 0, unsure: -1 };
      this.counted = counted;
    }
    while (counted.place < to) {
      const text = chunk.text[counted.place];
      if (counted.unsure < 0 && text.includes(NOT_TEXT))
        counted.unsure = counted.place;
      counted.bytes += utf8Bytes(text) + 1;
      counted.place++;
    }
    while (counted.place > to) {
      counted.place--;
      counted.bytes -= utf8Bytes(chunk.text[counted.place]) + 1;
    }
    if (counted.unsure >= 0 && counted.unsure < to) return null;
    return chunk.start + counted.bytes;
  }

  // How the line with the index `index` ends, or null while its chunk is
  // not in memory.
  endingOf(index: number): LineEnding | null {
    const found = this.at(index);
    return found?.[0].endings[found[1]] ?? null;
  }

  // True when the core gave only the start of line `line`, counted from 1,
  // because the line is longer than a chunk.
  isCut(line: number): boolean {
    return !!this.at(line - 1)?.[0].cut?.has(line);
  }

  // The numbers of the first and the last chunk that hold lines with the
  // indexes `first` to `last`, without `last`.
  private chunksOf(first: number, last: number): [number, number] {
    const from = this.chunkOf(Math.max(0, first));
    return [from, Math.max(from, this.chunkOf(Math.max(first + 1, last) - 1))];
  }

  // True when the lines with the indexes `first` to `last`, without
  // `last`, are in memory. With `coloured` true they must also have their
  // colours, unless the file is not coloured at all.
  has(first: number, last: number, coloured = false): boolean {
    const [from, to] = this.chunksOf(first, last);
    for (let number = from; number <= to; number++) {
      const chunk = this.chunks.get(number);
      if (!chunk) return false;
      if (coloured && this.session != null && !chunk.html) return false;
    }
    return true;
  }

  // Reads the chunks that hold the lines with the indexes `first` to
  // `last`, without `last`, unless they are in memory or being read. The
  // promise is done when all of them are in memory, or the file is stale.
  //
  // The chunk in front of those lines is read too when `first` is within
  // PREFETCH_LINES of the start of its chunk, and the chunk after them
  // when `last` is within PREFETCH_LINES of the end of its chunk. The
  // promise does not wait for these two.
  want(first: number, last: number): Promise<void> {
    const [from, to] = this.chunksOf(first, last);
    this.focus = from;
    const near: number[] = [];
    if (from > 0 && first - this.starts[from] < PREFETCH_LINES)
      near.push(from - 1);
    if (
      to + 1 < this.starts.length &&
      this.linesOfChunk(to)[1] - last < PREFETCH_LINES
    )
      near.push(to + 1);
    const reads: Promise<void>[] = [];
    // The chunks beside the view are asked for first, so that the chunks
    // in view count as used after them and are dropped last.
    for (const number of near) this.use(number);
    for (let number = from; number <= to; number++) {
      const read = this.use(number);
      if (read) reads.push(read);
    }
    if (reads.length === 0) void this.colourOn();
    return Promise.all(reads).then(() => {});
  }

  // Notes that chunk `number` is needed. Returns nothing when the chunk is
  // in memory, and otherwise the promise of its reading.
  private use(number: number): Promise<void> | undefined {
    const chunk = this.chunks.get(number);
    if (!chunk) return this.reading.get(number) ?? this.read(number);
    // Asked for again: it is the chunk used last now.
    this.chunks.delete(number);
    this.chunks.set(number, chunk);
  }

  // Reads chunk `number` from the core and keeps it.
  private read(number: number): Promise<void> {
    const growth = this.growth;
    const reading = this.deps
      .chunk(this.info.relPath, number, this.info.stamp)
      .then((answer) => {
        if (this.closed) return;
        if (answer.stamp !== this.info.stamp) return this.changed();
        this.chunks.set(number, {
          raw: this.session != null ? answer.text : null,
          text: linesOf(answer.text),
          endings: endingsOf(answer.text),
          plain: plainLines(answer.text),
          html: null,
          cut: answer.cut.length ? new Set(answer.cut) : null,
          complete: completeIn(answer.text),
          tail: answer.tail,
          start: answer.start,
          version: 0,
          recolour: false,
          adding: false,
        });
        // The file has grown while the chunk was read, so the chunk may
        // be longer than the answer.
        if (this.growth !== growth) this.addTo(number);
        for (const oldest of this.chunks.keys()) {
          if (this.chunks.size <= KEPT_CHUNKS) break;
          this.chunks.delete(oldest);
        }
        this.tell();
        void this.colourOn();
      })
      // A file that cannot be read any more has changed: it is opened
      // again, and that shows the problem.
      .catch(() => this.changed())
      .finally(() => this.reading.delete(number));
    this.reading.set(number, reading);
    return reading;
  }

  // The file changed on disk since this object was made.
  private changed() {
    if (this.stale) return;
    this.stale = true;
    this.tell();
  }

  // Tells the view and everything that waits in `settled` that something
  // changed.
  private tell() {
    this.onChange();
    const waiting = this.waiting;
    this.waiting = [];
    for (const one of waiting) one();
  }

  // The promise is done when `has(first, last, true)` is true, or when
  // that cannot come true any more because the file is stale or closed.
  async settled(first: number, last: number): Promise<void> {
    void this.want(first, last);
    while (!this.stale && !this.closed && !this.has(first, last, true))
      await new Promise<void>((done) => this.waiting.push(done));
  }

  // Gives colours to the chunks in memory that have none, one chunk at a
  // time, until all of them are coloured. The chunk the view asked for
  // last comes first, and after it the chunks from the start of the file
  // on.
  //
  // A chunk past `reached` cannot be coloured yet. The highlighter is then
  // given chunk `reached`, which moves `reached` one chunk on. That chunk
  // is taken from memory if it is there and read from the core otherwise.
  //
  // When the highlighter cannot colour a chunk it should be able to, it
  // has lost what it knew of this file (see highlight-blocks.ts). The file
  // is then read from chunk 0 again. If chunk 0 cannot be coloured either,
  // the file stays without colours.
  private async colourOn() {
    if (this.colouring || this.session == null) return;
    this.colouring = true;
    try {
      for (;;) {
        if (this.closed || this.stale || this.session == null) return;
        const bare = [...this.chunks.keys()]
          .filter((number) => {
            const chunk = this.chunks.get(number)!;
            return !chunk.html || chunk.recolour;
          })
          .sort((a, b) => a - b);
        if (bare.length === 0) return;
        const next = bare.includes(this.focus) ? this.focus : bare[0];
        const number = Math.min(next, this.reached);
        const held = this.chunks.get(number);
        const version = held?.version;
        let raw = held?.raw;
        if (raw == null) {
          const answer = await this.deps.chunk(
            this.info.relPath,
            number,
            this.info.stamp,
          );
          if (this.closed) return;
          if (answer.stamp !== this.info.stamp) return this.changed();
          raw = answer.text;
        }
        const result = await this.deps.colour(
          this.session,
          number,
          [raw],
          [!!held && (!held.html || held.recolour)],
        );
        if (this.closed) return;
        if (!result) {
          if (number === 0) {
            this.session = null;
            return this.tell();
          }
          this.reached = 0;
          continue;
        }
        this.reached = result.reached;
        const html = result.html[0];
        if (held && html && this.chunks.get(number) === held) {
          held.html = html;
          held.raw = null;
          // Lines that were added while the chunk was coloured are not in
          // these colours, so the chunk is coloured once more.
          if (held.version === version) held.recolour = false;
          this.tell();
        }
      }
    } catch {
      this.changed();
    } finally {
      this.colouring = false;
    }
  }

  // Ends the use of this file: nothing more is read or coloured, and the
  // highlighter forgets it.
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.session != null) this.deps.close(this.session);
    this.tell();
  }
}

// The large files LargeSourceView.svelte showed last, each with its chunks
// and colours, so that a file which is shown again is on screen at once.
//
// The view never trusts a kept file to be up to date. It asks the core for
// the file's stamp every time it shows the file, and uses the kept file
// only when the stamp is the same.
export class SourceFiles {
  // The files by their key. The file used last is the last entry.
  private files = new Map<string, SourceFile>();

  // `max` is the most files that are kept.
  constructor(private max: number) {}

  // The file kept under `key`, or null when there is none.
  get(key: string): SourceFile | null {
    const file = this.files.get(key);
    if (!file) return null;
    this.files.delete(key);
    this.files.set(key, file);
    return file;
  }

  // Keeps `file` under `key`. A file that was kept under that key before
  // is closed, and so is the file that was used longest ago when there
  // are more than `max` now.
  keep(key: string, file: SourceFile) {
    const before = this.files.get(key);
    if (before && before !== file) before.close();
    this.files.delete(key);
    this.files.set(key, file);
    for (const [oldest, kept] of this.files) {
      if (this.files.size <= this.max) break;
      this.files.delete(oldest);
      kept.close();
    }
  }

  // Closes the file kept under `key` and forgets it, if there is one.
  delete(key: string) {
    this.files.get(key)?.close();
    this.files.delete(key);
  }
}

// The large files LargeSourceView.svelte keeps: at most 4, each with at
// most KEPT_CHUNKS chunks.
export const sourceFiles = new SourceFiles(4);
