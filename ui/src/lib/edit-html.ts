// The HTML of the lines the user has just changed in the source view,
// worked out from the HTML those lines had.
//
// The colours of a changed line are worked out again by the highlighter,
// off the main thread (edit-colours.ts), and that answer arrives a moment
// after the change. Until then the changed line is drawn with the HTML
// from here: the pieces the user did not touch keep their colours, and
// typed text has the colour of the character in front of it.
//
// A line as HTML is what `lineToHtml` in highlight-core.ts writes: text
// with `&`, `<` and `>` escaped, and `<span class="…">` around some pieces
// of it. A span never holds another span.

// A piece of a line: its text, and the class of its span or "" for a piece
// outside any span.
type Piece = { name: string; text: string };

const escaped = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescaped = (text: string) =>
  text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const PIECE = /<span class="([^"]*)">([^<]*)<\/span>|([^<]+)/g;

// The pieces of a line of HTML. A carriage return at the end of the line,
// which a file with Windows line endings has there, is left out.
function piecesOf(html: string): Piece[] {
  const pieces: Piece[] = [];
  for (const [, name, inside, bare] of html.matchAll(PIECE))
    pieces.push({ name: name ?? '', text: unescaped(inside ?? bare) });
  const last = pieces[pieces.length - 1];
  if (last?.text.endsWith('\r')) last.text = last.text.slice(0, -1);
  return pieces;
}

// Pieces as a line of HTML. Pieces of the same class that follow each
// other share one span.
function htmlOf(pieces: Piece[]): string {
  let html = '';
  let open = '';
  for (const { name, text } of pieces) {
    if (!text) continue;
    if (name !== open) {
      if (open) html += '</span>';
      if (name) html += `<span class="${name}">`;
      open = name;
    }
    html += escaped(text);
  }
  return open ? html + '</span>' : html;
}

const textOf = (pieces: Piece[]) => pieces.map((piece) => piece.text).join('');

// The part of `pieces` from character `from` up to character `to`.
function cut(pieces: Piece[], from: number, to: number): Piece[] {
  const part: Piece[] = [];
  let at = 0;
  for (const { name, text } of pieces) {
    const [start, end] = [Math.max(from, at), Math.min(to, at + text.length)];
    if (start < end)
      part.push({ name, text: text.slice(start - at, end - at) });
    at += text.length;
  }
  return part;
}

// The class of the character at position `at` of `pieces`, or "" when
// there is no such character.
function nameAt(pieces: Piece[], at: number): string {
  let before = 0;
  for (const { name, text } of pieces) {
    if (at >= before && at < before + text.length) return name;
    before += text.length;
  }
  return '';
}

// How many characters `a` and `b` have in common at their start.
function sharedStart(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let count = 0;
  while (count < most && a[count] === b[count]) count++;
  return count;
}

// `pieces` changed so that their text is `text`. The characters the two
// texts share at their start and at their end keep their pieces. The
// characters between them in `text` get the class of the character in
// front of them, or at the start of the line the class of the character
// after them.
function retouched(pieces: Piece[], text: string): Piece[] {
  const old = textOf(pieces);
  if (old === text) return pieces;
  const start = sharedStart(old, text);
  const most = Math.min(old.length, text.length) - start;
  let end = 0;
  while (
    end < most &&
    old[old.length - 1 - end] === text[text.length - 1 - end]
  )
    end++;
  const name = nameAt(pieces, start > 0 ? start - 1 : old.length - end);
  return [
    ...cut(pieces, 0, start),
    { name, text: text.slice(start, text.length - end) },
    ...cut(pieces, old.length - end, old.length),
  ];
}

// The HTML of the lines with the texts `added`, which replaced the lines
// that had the HTML `old`.
//   - One line that became two, as after Enter, is cut where the text of
//     the first new line ends, and each part keeps its colours.
//   - Two lines that became one, as after Backspace at the start of a
//     line, are put together with their colours.
//   - Otherwise the first new line is made from the first old line, the
//     second from the second, and so on. A new line with no old line to
//     be made from has no colours.
export function editedHtml(old: string[], added: readonly string[]): string[] {
  if (old.length === 1 && added.length === 2) {
    const pieces = piecesOf(old[0]);
    const text = textOf(pieces);
    const at = sharedStart(text, added[0]);
    return [
      htmlOf(retouched(pieces, added[0])),
      htmlOf(retouched(cut(pieces, at, text.length), added[1])),
    ];
  }
  if (old.length === 2 && added.length === 1)
    return [
      htmlOf(retouched([...piecesOf(old[0]), ...piecesOf(old[1])], added[0])),
    ];
  return added.map((text, i) =>
    i < old.length ? htmlOf(retouched(piecesOf(old[i]), text)) : escaped(text),
  );
}
