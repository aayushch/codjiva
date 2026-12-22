// Finding text in the file of the source view, kept apart from the component
// so it can be tested.

import type { NavSpan } from './ipc';

// The most places `findMatches` returns. A search for one letter in a large
// file has more, and marking them all would make typing slow.
export const FIND_LIMIT = 5000;

// The pattern that finds `query` as plain text. Capital and small letters
// count as the same unless `matchCase` is true.
export function findPattern(query: string, matchCase: boolean): RegExp {
  // The query is text, so every character that means something in a regular
  // expression is escaped.
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(escaped, matchCase ? 'g' : 'gi');
}

// Every place `query` stands in `lines`, the lines of a file, in the order
// of the file. A place is the line, counted from 1, and the columns of its
// first character and of the character after its last. Capital and small
// letters count as the same unless `matchCase` is true. The places on one
// line do not overlap. At most FIND_LIMIT places are returned, and an empty
// `query` has none.
export function findMatches(
  lines: readonly string[],
  query: string,
  matchCase: boolean,
): NavSpan[] {
  if (!query) return [];
  const pattern = findPattern(query, matchCase);
  const found: NavSpan[] = [];
  for (let index = 0; index < lines.length; index++) {
    for (const match of lines[index].matchAll(pattern)) {
      found.push({
        line: index + 1,
        column: match.index,
        endColumn: match.index + match[0].length,
      });
      if (found.length === FIND_LIMIT) return found;
    }
  }
  return found;
}

// Which of `matches` to show first when a search starts: the first one on
// or below `line`, or the first of the file when there is none below. -1
// when there are no matches.
export function firstMatchFrom(matches: NavSpan[], line: number): number {
  if (!matches.length) return -1;
  const below = matches.findIndex((match) => match.line >= line);
  return below < 0 ? 0 : below;
}

// Which of `matches` the Vim keys `n` and `N` go to (see lib/vim.ts).
// `line` is the line of the line cursor, and `current` is the position in
// `matches` of the match the search is at, or -1.
//   - While the match the search is at is on `line`, the answer is the
//     match after it, or with `forward` false the match before it. After
//     the last match comes the first, and before the first the last.
//   - Otherwise the user has moved away from that match. Forward, the
//     answer is the first match below `line`, or the first of the file
//     when there is none below. Backward, it is the last match above
//     `line`, or the last of the file when there is none above.
// -1 when there are no matches.
export function matchFromLine(
  matches: NavSpan[],
  current: number,
  line: number,
  forward: boolean,
): number {
  const total = matches.length;
  if (!total) return -1;
  if (matches[current]?.line === line)
    return (current + (forward ? 1 : -1) + total) % total;
  if (forward) {
    const below = matches.findIndex((match) => match.line > line);
    return below < 0 ? 0 : below;
  }
  let above = total - 1;
  while (above >= 0 && matches[above].line >= line) above--;
  return above < 0 ? total - 1 : above;
}

// The words beside the search box: which match is shown and how many there
// are, such as "2 of 14". A search that stopped at FIND_LIMIT says "5000+"
// for the number.
export function findCount(current: number, total: number): string {
  if (!total) return 'No results';
  return `${current + 1} of ${total}${total >= FIND_LIMIT ? '+' : ''}`;
}
