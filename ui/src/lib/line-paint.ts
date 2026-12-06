// The colours a line syntax gives the lines of one file, as
// LargeSourceView.svelte holds them.
//
// A line syntax is a list of rules (see `SyntaxInfo` in ipc/types.ts). The
// core says which rules match the lines of a chunk (`api.filePaint`). A
// LinePaint asks for that one chunk at a time and keeps the answers.
//
// The lines of a chunk are on screen as soon as the SourceFile has read
// them. They get the colours of the syntax when the answer for their chunk
// has arrived.
//
// A file that grows. The chunk that was the last one can have become
// longer. `grew` asks the core for the lines that were added to it since
// it was painted, and puts them after the lines it has. The lines that
// were painted before are not painted again.

import type { PaintedChunk, Paint, SyntaxInfo } from './ipc/types';
import { KEPT_CHUNKS, type SourceFile } from './source-file';

// The names a rule can give as its style. app-extra.css has a colour for
// each of them in the light and in the dark theme (`--lp-<name>`).
export const LINE_STYLES = [
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'dim',
  'red',
  'orange',
  'yellow',
  'green',
  'cyan',
  'blue',
  'purple',
  'pink',
];

// How many parts the core divides a file into for the marks of errors
// and warnings (`LogMarks.parts` in ipc/types.ts, MARK_PARTS in the
// core).
export const MARK_PARTS = 1000;

// One place inside a line: the column of its first character, the column
// after its last, and the number of its rule.
export type PaintSpan = [number, number, number];

// One painted chunk.
//   - `lines` has the number of the rule of each line, or 0.
//   - `spans` has the places of each line that has any, by the index of
//     the line in the chunk.
//   - `complete` is how many of the lines end with a line feed. A line
//     without one can still become longer.
//   - `tail` is the byte of the file from which the chunk is asked for
//     when the file has grown.
type Held = {
  lines: number[];
  spans: Map<number, PaintSpan[]>;
  complete: number;
  tail: number;
};

// Reads from the core what a syntax matches in a chunk (`api.filePaint`).
// The tests give their own.
export type PaintDeps = {
  paint: (
    path: string,
    chunk: number,
    stamp: string,
    syntax: string,
    from?: number,
    carried?: number,
  ) => Promise<PaintedChunk>;
};

// `text` as HTML.
export const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The class names and the inline style that draw what `paint` matched.
// `kind` is "row" for a whole line and "span" for a place in a line. A
// style that is a colour, such as "#ff8800", is given as the CSS variable
// `--lp`, which the class `lp-own` uses.
export function paintLook(
  paint: Paint,
  kind: 'row' | 'span',
): { classes: string; style: string } {
  const named = LINE_STYLES.includes(paint.style);
  const classes = [
    kind === 'row' ? 'lp-row' : 'lp',
    named ? `lp-${paint.style}` : 'lp-own',
    paint.bold ? 'lp-bold' : '',
    paint.italic ? 'lp-italic' : '',
    paint.underline ? 'lp-underline' : '',
    paint.fill ? 'lp-fill' : '',
  ];
  return {
    classes: classes.filter(Boolean).join(' '),
    style: named ? '' : `--lp:${paint.style}`,
  };
}

// The line `text` as HTML, with each place of `spans` in a span that has
// the look of its rule. `paints` are the rules of the syntax. A place that
// reaches past the end of `text` is cut there.
export function paintedHtml(
  text: string,
  spans: PaintSpan[],
  paints: Paint[],
): string {
  let html = '';
  let at = 0;
  for (const [start, end, rule] of spans) {
    const paint = paints[rule - 1];
    const from = Math.max(at, Math.min(start, text.length));
    const to = Math.min(end, text.length);
    if (!paint || to <= from) continue;
    const look = paintLook(paint, 'span');
    const style = look.style ? ` style="${look.style}"` : '';
    html += escapeHtml(text.slice(at, from));
    html += `<span class="${look.classes}"${style}>`;
    html += `${escapeHtml(text.slice(from, to))}</span>`;
    at = to;
  }
  return html + escapeHtml(text.slice(at));
}

// The line `text` as HTML for the filtered view of a log, with two kinds
// of places in it.
//   - `spans` are the places a line syntax paints, as in `paintedHtml`.
//   - `hits` are the places that match the filter: the column of the
//     first character of each and the column after its last. Each is
//     wrapped in a `<mark class="flt-hit">`.
// A place of one kind can overlap a place of the other kind. The text is
// therefore cut at every start and every end, and each piece gets the
// span of its syntax place inside the mark of its match.
export function layeredHtml(
  text: string,
  spans: PaintSpan[],
  paints: Paint[],
  hits: [number, number][],
): string {
  const cuts = new Set([0, text.length]);
  for (const [start, end] of [...spans, ...hits]) {
    cuts.add(Math.min(start, text.length));
    cuts.add(Math.min(end, text.length));
  }
  const edges = [...cuts].sort((a, b) => a - b);
  let html = '';
  for (let at = 0; at + 1 < edges.length; at++) {
    const [from, to] = [edges[at], edges[at + 1]];
    let piece = escapeHtml(text.slice(from, to));
    const span = spans.find(([start, end]) => start <= from && to <= end);
    const paint = span && paints[span[2] - 1];
    if (paint) {
      const look = paintLook(paint, 'span');
      const style = look.style ? ` style="${look.style}"` : '';
      piece = `<span class="${look.classes}"${style}>${piece}</span>`;
    }
    if (hits.some(([start, end]) => start <= from && to <= end))
      piece = `<mark class="flt-hit">${piece}</mark>`;
    html += piece;
  }
  return html;
}

export class LinePaint {
  // Called whenever a chunk was painted or `stale` became true. The view
  // draws its lines again.
  onChange: () => void = () => {};
  // True once an answer of the core was made with another version of the
  // syntax than this object has. The view then reads the syntaxes again
  // and makes a new LinePaint.
  stale = false;

  // The painted chunks by their number. The first entry is the chunk that
  // was asked for longest ago, as in SourceFile.
  private chunks = new Map<number, Held>();
  // The chunks that are being painted, by their number.
  private asking = new Set<number>();
  private closed = false;

  // `file` is the file on screen, `syntax` the syntax that paints it, and
  // `deps` how the core is asked.
  constructor(
    private file: SourceFile,
    readonly syntax: SyntaxInfo,
    private deps: PaintDeps,
  ) {}

  // The painted chunk that holds the line with the index `index`, counted
  // from 0, and the place of that line in it.
  private at(index: number): [Held, number] | undefined {
    const number = this.file.chunkOf(index);
    const held = this.chunks.get(number);
    const within = index - this.file.linesOfChunk(number)[0];
    return held && within < held.lines.length ? [held, within] : undefined;
  }

  // The rule that gives the line with the index `index` its style, or
  // undefined when no rule does or the line is not painted yet.
  rowOf(index: number): Paint | undefined {
    const found = this.at(index);
    return found && this.syntax.paints[found[0].lines[found[1]] - 1];
  }

  // The line with the index `index` as HTML with the places the syntax
  // paints in it. `text` is the code of the line. Undefined when the line
  // is not painted yet or has no such place, and the view then shows the
  // line as the SourceFile gives it.
  htmlOf(index: number, text: string): string | undefined {
    const found = this.at(index);
    const spans = found?.[0].spans.get(found[1]);
    return spans && paintedHtml(text, spans, this.syntax.paints);
  }

  // Paints the chunks that hold the lines with the indexes `first` to
  // `last`, without `last`, unless they are painted or being painted.
  want(first: number, last: number) {
    if (this.closed || this.stale) return;
    const from = this.file.chunkOf(Math.max(0, first));
    const to = this.file.chunkOf(Math.max(first + 1, last) - 1);
    for (let number = from; number <= to; number++) {
      const held = this.chunks.get(number);
      if (held) {
        // Asked for again: it is the chunk used last now.
        this.chunks.delete(number);
        this.chunks.set(number, held);
      } else this.ask(number);
    }
  }

  // The file has grown. The painted chunks that have fewer lines than the
  // file has in them now get the lines that were added.
  grew() {
    for (const [number, held] of this.chunks) {
      const [first, end] = this.file.linesOfChunk(number);
      if (held.complete < end - first) this.ask(number);
    }
  }

  // Asks the core what the syntax matches in chunk `number`. For a chunk
  // that is painted, only the lines after its last line with a line feed
  // are asked for.
  private ask(number: number) {
    if (this.asking.has(number) || this.closed || this.stale) return;
    const held = this.chunks.get(number);
    const partly = !!held && held.complete > 0;
    const info = this.file.info;
    this.asking.add(number);
    this.deps
      .paint(
        info.relPath,
        number,
        info.stamp,
        this.syntax.id,
        partly ? held.tail : undefined,
        partly ? held.lines[held.complete - 1] : undefined,
      )
      .then((answer) => {
        this.asking.delete(number);
        if (this.closed) return;
        if (answer.version !== this.syntax.version) {
          this.stale = true;
          return this.onChange();
        }
        // A file with another stamp is opened again by the view, and
        // that makes a new LinePaint.
        if (answer.stamp !== this.file.info.stamp) return;
        // The core paints the whole chunk when it cannot paint a part.
        const keep =
          held && partly && answer.start === held.tail ? held.complete : 0;
        const spans = new Map<number, PaintSpan[]>();
        if (held)
          for (const [line, places] of held.spans)
            if (line < keep) spans.set(line, places);
        for (const [line, start, end, rule] of answer.spans) {
          const places = spans.get(keep + line);
          if (places) places.push([start, end, rule]);
          else spans.set(keep + line, [[start, end, rule]]);
        }
        this.chunks.delete(number);
        this.chunks.set(number, {
          lines: (held?.lines.slice(0, keep) ?? []).concat(answer.lines),
          spans,
          complete: keep + answer.complete,
          tail: answer.tail,
        });
        for (const oldest of this.chunks.keys()) {
          if (this.chunks.size <= KEPT_CHUNKS) break;
          this.chunks.delete(oldest);
        }
        this.onChange();
        // The file has grown again while the chunk was painted.
        const [first, end] = this.file.linesOfChunk(number);
        if (keep + answer.complete < end - first - 1) this.ask(number);
      })
      .catch(() => {
        // The lines stay without the colours of the syntax. The next
        // call of `want` asks again.
        this.asking.delete(number);
      });
  }

  // Ends the use of this object: nothing more is asked of the core.
  close() {
    this.closed = true;
  }
}
