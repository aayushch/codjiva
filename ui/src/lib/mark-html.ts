// Wraps parts of a line of code in a <span>, for a line that is kept as an
// HTML string. The diff view uses it to draw the parts of a changed line
// that differ, and the uses of the name the user selected.
//
// Each line of code reaches the page as an HTML string (see
// highlight-core.ts): text with `&amp;`, `&lt;` and other character
// references in it, inside <span> elements that give it its colours.
// A part of the line is named by columns, which count the characters of
// the line's text from 0, as a JavaScript string indexes them. A
// character reference counts as the one character it stands for, and a
// tag counts as nothing.

// One part of a line: the column of its first character and the column
// after its last character.
export type Columns = { start: number; end: number };

const NAMED: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&nbsp;': ' ',
};

// The text a character reference such as `&lt;` or `&#x27;` stands for.
// A reference this function does not know is returned as it is written.
function decoded(reference: string): string {
  if (reference in NAMED) return NAMED[reference];
  const hex = /^&#x([0-9a-f]+);$/i.exec(reference);
  if (hex) return String.fromCodePoint(parseInt(hex[1], 16));
  const decimal = /^&#(\d+);$/.exec(reference);
  if (decimal) return String.fromCodePoint(Number(decimal[1]));
  return reference;
}

// A character reference is at most this many characters long, from its
// `&` to its `;`. An `&` with no `;` this close is a plain ampersand.
const REFERENCE_LENGTH = 10;

// Returns `html` with each part of `parts` wrapped in
// `<span class="{name}">`. `parts` must be in the order of the line and
// must not overlap. A part that reaches past the end of the line is
// wrapped as far as the line goes. A part that covers no character adds
// nothing.
//
// A part can start inside one coloured element and end inside another. A
// <span> cannot do that, so the wrapping span is closed in front of every
// tag inside the part and opened again after it.
export function markColumns(
  html: string,
  parts: readonly Columns[],
  name: string,
): string {
  if (!parts.length) return html;
  const open = `<span class="${name}">`;
  let out = '';
  // The column of the next character of the text.
  let column = 0;
  // The position in `parts` of the part that is being wrapped, or of the
  // next part to wrap.
  let part = 0;
  // True while the wrapping span is open in `out`.
  let wrapping = false;
  let at = 0;
  while (at < html.length) {
    if (html[at] === '<') {
      const end = html.indexOf('>', at);
      const tag = end < 0 ? html.slice(at) : html.slice(at, end + 1);
      if (wrapping) out += '</span>';
      out += tag;
      if (wrapping) out += open;
      at += tag.length;
      continue;
    }
    // One character of the text, written as itself or as a reference.
    let written = html[at];
    let length = 1;
    if (written === '&') {
      const end = html.indexOf(';', at);
      const isReference = end > at && end - at < REFERENCE_LENGTH;
      if (isReference) {
        written = html.slice(at, end + 1);
        length = decoded(written).length;
      }
    }
    while (part < parts.length && parts[part].end <= column) part++;
    const inPart =
      part < parts.length &&
      parts[part].start <= column &&
      column < parts[part].end;
    if (inPart && !wrapping) {
      out += open;
      wrapping = true;
    }
    out += written;
    at += written.length;
    column += length;
    const partEnded = wrapping && column >= parts[part].end;
    if (partEnded) {
      out += '</span>';
      wrapping = false;
    }
  }
  if (wrapping) out += '</span>';
  return out;
}

// The parts of line `line` in `flat`, which holds three numbers for every
// part of a file: the line, the column of the part's first character and
// the column after its last (see `GitWords` in lib/ipc/types.ts). The
// parts of `flat` are in the order of the file, so the first part of the
// line is found by halving the list, without reading all of it.
export function partsOfLine(flat: readonly number[], line: number): Columns[] {
  let low = 0;
  let high = flat.length / 3;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (flat[middle * 3] < line) low = middle + 1;
    else high = middle;
  }
  const parts: Columns[] = [];
  for (let at = low * 3; at < flat.length && flat[at] === line; at += 3)
    parts.push({ start: flat[at + 1], end: flat[at + 2] });
  return parts;
}
