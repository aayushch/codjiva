// The commands of the normal mode of the Vim keys, as `Editor` (edit-keys.ts)
// runs them. This file turns the keys typed so far into a command, and works
// out which part of the text a command is about. It changes nothing itself.
//
// A command has up to four parts, as in `2d3w`.
//   - A count. A count in front of the operator and one behind it are
//     multiplied.
//   - An operator: `d` deletes, `c` deletes and starts typing, `y` copies, and
//     `>` and `<` indent lines more and less.
//   - What the operator works on: a motion such as `w`, or a text object such
//     as `i"`. The operator typed twice, as in `dd`, stands for whole lines.
//   - A character, for `f`, `F`, `t`, `T` and `r`.

import {
  firstNonBlank,
  kindOf,
  type KindOf,
  nextWordInLine,
  type Pos,
  runEnd,
  runStart,
  widthAt,
  widthBefore,
  wordBackward,
  wordEnd,
  wordForward,
} from './edit-text';

export type Operator = 'd' | 'c' | 'y' | '>' | '<';

// One whole command.
//   - `name` is the motion, the text object or the command itself. It is "line"
//     for an operator that was typed twice.
//   - `count` is null when no count was typed.
export type VimEdit = {
  operator: Operator | null;
  name: string;
  count: number | null;
  character: string;
};

// The keys that stand for an operator with a motion.
const SHORT: Record<string, [Operator, string]> = {
  x: ['d', 'l'],
  X: ['d', 'h'],
  D: ['d', '$'],
  C: ['c', '$'],
  s: ['c', 'l'],
  S: ['c', 'line'],
  Y: ['y', 'line'],
};

// The motions an operator can have, and the text objects after `i` and `a`.
const MOTIONS = new Set('hlwbeWBE0^$;,%{}jk');
const OBJECTS = new Set('w"\'`()b{}B[]<>');
// The commands without an operator that are a single key.
const SINGLE = new Set('hlwbeWBE0^$;,%{}jkGiaIAoOJpPu~.:');
// The commands that do not move only: they change the text or start typing.
const CHANGING = new Set('iaIAoOJpP~r.');

// Reads the keys typed so far. Returns "more" while they can become a command,
// and null when they are none.
export function readCommand(typed: string): VimEdit | 'more' | null {
  const parts = /^([1-9]\d*)?([dcy<>])?([1-9]\d*)?(.*)$/su.exec(typed);
  if (!parts) return null;
  const [, before, operator, behind, rest] = parts;
  const counts = [before, behind].filter(Boolean).map(Number);
  const count = counts.length ? counts.reduce((a, b) => a * b) : null;
  const made = (name: string, character = ''): VimEdit => ({
    operator: (operator as Operator) ?? null,
    name,
    count,
    character,
  });
  if (!rest) return 'more';

  const [first, second] = [rest[0], rest.slice(1)];
  if ('fFtT'.includes(first)) return second ? made(first, second) : 'more';
  if (operator) {
    if (rest === operator) return made('line');
    if (first === 'i' || first === 'a') {
      if (!second) return 'more';
      return OBJECTS.has(second) ? made(rest) : null;
    }
    return MOTIONS.has(rest) ? made(rest) : null;
  }
  if (first === 'r') return second ? made('r', second) : 'more';
  if (rest === 'g') return 'more';
  if (rest === 'gg') return made('gg');
  const short = SHORT[rest];
  if (short)
    return { operator: short[0], name: short[1], count, character: '' };
  return SINGLE.has(rest) ? made(rest) : null;
}

// True when the command changes the text or starts typing.
export function changesText({ operator, name }: VimEdit): boolean {
  if (operator) return operator !== 'y';
  return CHANGING.has(name);
}

// The last `f`, `F`, `t` or `T`, for `;` and `,`.
export type CharacterSearch = { name: string; character: string };

// What a command is about in the text.
//   - `from` is its first place, and `to` the place after its last character.
//   - `linewise` is true when it is whole lines: those from `from.line` to
//     `to.line`.
export type Span = { from: Pos; to: Pos; linewise: boolean };

// Where a motion leads. `inclusive` is true when an operator also takes the
// character at the place it leads to.
type Target = { pos: Pos; inclusive: boolean };

const isBefore = (a: Pos, b: Pos) =>
  a.line < b.line || (a.line === b.line && a.col < b.col);

// Runs `step` up to `times` times, and stops when it leads nowhere new.
function repeat(pos: Pos, times: number, step: (at: Pos) => Pos): Pos {
  let at = pos;
  for (let i = 0; i < times; i++) {
    const next = step(at);
    if (next.line === at.line && next.col === at.col) break;
    at = next;
  }
  return at;
}

// The place `f`, `F`, `t` or `T` goes to in the line of `pos`, or null when the
// character does not stand there `count` times. `again` is true for `;` and
// `,`: `t` and `T` then pass a character that is directly beside the caret,
// where they went before.
export function characterInLine(
  text: string,
  col: number,
  { name, character }: CharacterSearch,
  count: number,
  again: boolean,
): number | null {
  const isForward = name === 'f' || name === 't';
  const stopsBefore = name === 't' || name === 'T';
  let at = col;
  if (again && stopsBefore) {
    const beside = isForward ? col + 1 : col - character.length;
    if (text.startsWith(character, beside)) at = beside;
  }
  for (let i = 0; i < count; i++) {
    if (isForward) at = text.indexOf(character, at + 1);
    else at = at > 0 ? text.lastIndexOf(character, at - 1) : -1;
    if (at < 0) return null;
  }
  if (!stopsBefore) return at;
  return isForward ? at - widthBefore(text, at) : at + character.length;
}

const OPENING = '([{<';
const CLOSING = ')]}>';

// The bracket that belongs to the one at `pos`, or null when there is none in
// `lines`. The brackets in between are counted.
export function matching(lines: readonly string[], pos: Pos): Pos | null {
  const bracket = lines[pos.line][pos.col];
  const opens = OPENING.indexOf(bracket);
  const isForward = opens >= 0;
  const other = isForward ? CLOSING[opens] : OPENING[CLOSING.indexOf(bracket)];
  const step = isForward ? 1 : -1;
  let depth = 0;
  let { line, col } = pos;
  while (line >= 0 && line < lines.length) {
    const text = lines[line];
    for (; col >= 0 && col < text.length; col += step) {
      if (text[col] === bracket) depth++;
      else if (text[col] === other) depth--;
      if (depth === 0) return { line, col };
    }
    line += step;
    col = isForward ? 0 : (lines[line]?.length ?? 0) - 1;
  }
  return null;
}

// The place `%` goes to: the bracket that belongs to the first bracket at or
// after the caret in its line.
function bracketTarget(lines: readonly string[], pos: Pos): Pos | null {
  const at = lines[pos.line].slice(pos.col).search(/[()[\]{}]/);
  if (at < 0) return null;
  return matching(lines, { line: pos.line, col: pos.col + at });
}

// The place `}` and `{` go to with the count `times`: the next empty line below
// or above a line that is not empty, or the end or the start of the text. Null
// when the text ends before the last of `times` steps.
function paragraph(
  lines: readonly string[],
  pos: Pos,
  step: 1 | -1,
  times: number,
): Pos | null {
  const isInText = (at: number) => at >= 0 && at < lines.length;
  let { line } = pos;
  for (let left = times; left > 0; left--) {
    while (lines[line] === '') line += step;
    while (lines[line]) line += step;
    if (!isInText(line) && left > 1) return null;
  }
  if (isInText(line)) return { line, col: 0 };
  if (line < 0) return { line: 0, col: 0 };
  const last = lines.length - 1;
  return { line: last, col: lines[last].length };
}

// The line `times` lines below `line`, or above it when `times` is negative.
// The first and the last line end the way. Null when there is no line in that
// direction at all.
function lineAway(
  lines: readonly string[],
  line: number,
  times: number,
): number | null {
  if (times === 0) return line;
  const to = Math.min(Math.max(0, line + times), lines.length - 1);
  return to === line ? null : to;
}

// Every character that is not white space is of one kind for `W`, `B` and `E`.
const bigKind: KindOf = (character) => (kindOf(character) === 0 ? 0 : 1);

// Where the motion `name` leads from `pos`, or null when it leads nowhere.
export function motionTarget(
  lines: readonly string[],
  pos: Pos,
  { name, count, character }: VimEdit,
  search: CharacterSearch | null,
): Target | null {
  const { line, col } = pos;
  const text = lines[line];
  const times = count ?? 1;
  const inLine = (to: number, inclusive = false): Target => ({
    pos: { line, col: to },
    inclusive,
  });
  const to = (place: Pos | null, inclusive = false): Target | null =>
    place && { pos: place, inclusive };
  const kind = 'WBE'.includes(name) ? bigKind : kindOf;
  switch (name) {
    case 'h':
      return to(
        repeat(pos, times, (at) => ({
          line,
          col: at.col - widthBefore(text, at.col),
        })),
      );
    case 'l':
      return to(
        repeat(pos, times, (at) => ({
          line,
          col: at.col + widthAt(text, at.col),
        })),
      );
    case 'w':
    case 'W':
      return to(repeat(pos, times, (at) => wordForward(lines, at, kind)));
    case 'b':
    case 'B':
      return to(repeat(pos, times, (at) => wordBackward(lines, at, kind)));
    case 'e':
    case 'E':
      return to(
        repeat(pos, times, (at) => wordEnd(lines, at, kind)),
        true,
      );
    case '0':
      return inLine(0);
    case '^':
      return inLine(firstNonBlank(text));
    case '$': {
      const last = lineAway(lines, line, times - 1);
      if (last == null) return null;
      return to({ line: last, col: lines[last].length }, true);
    }
    case 'f':
    case 'F':
    case 't':
    case 'T': {
      const found = characterInLine(
        text,
        col,
        { name, character },
        times,
        false,
      );
      return found == null ? null : inLine(found, 'ft'.includes(name));
    }
    case ';':
    case ',': {
      if (!search) return null;
      const turned: Record<string, string> = { f: 'F', F: 'f', t: 'T', T: 't' };
      const way = name === ';' ? search.name : turned[search.name];
      const again = { name: way, character: search.character };
      const found = characterInLine(text, col, again, times, true);
      return found == null ? null : inLine(found, 'ft'.includes(way));
    }
    case '%':
      // With a count, `%` goes to a share of the file in Vim. That is not done.
      return count == null ? to(bracketTarget(lines, pos), true) : null;
    case '}':
      return to(paragraph(lines, pos, 1, times));
    case '{':
      return to(paragraph(lines, pos, -1, times));
  }
  return null;
}

// The two quotes of the line around `col`, or the first two after it. A quote
// behind a backslash does not count.
function quotes(
  text: string,
  col: number,
  quote: string,
): [number, number] | null {
  let open = -1;
  for (let at = 0; at < text.length; at++) {
    if (text[at] === '\\') {
      at++;
      continue;
    }
    if (text[at] !== quote) continue;
    if (open < 0) open = at;
    else if (at >= col) return [open, at];
    else open = -1;
  }
  return null;
}

// The two brackets around `pos`, or the first two after it when there are none
// around it. A caret on one of the two is inside them.
function brackets(
  lines: readonly string[],
  pos: Pos,
  open: string,
): [Pos, Pos] | null {
  const close = CLOSING[OPENING.indexOf(open)];
  if (lines[pos.line][pos.col] === close) {
    const start = matching(lines, pos);
    return start && [start, pos];
  }
  let depth = 0;
  let { line, col } = pos;
  for (; line >= 0; line--, col = (lines[line]?.length ?? 0) - 1)
    for (; col >= 0; col--) {
      const character = lines[line][col];
      if (character === close) depth++;
      if (character !== open) continue;
      if (depth > 0) {
        depth--;
        continue;
      }
      const start = { line, col };
      const end = matching(lines, start);
      if (end) return [start, end];
    }
  for (let at = pos.line; at < lines.length; at++) {
    const next = lines[at].indexOf(open, at === pos.line ? pos.col + 1 : 0);
    if (next < 0) continue;
    const start = { line: at, col: next };
    const end = matching(lines, start);
    return end && [start, end];
  }
  return null;
}

// The white space beside the run from `from` up to `to` that `a` takes with it:
// the white space after it, or without any the white space in front of it.
function withSpace(text: string, from: number, to: number): [number, number] {
  const isSpace = (at: number) => text[at] === ' ' || text[at] === '\t';
  let [start, end] = [from, to];
  while (isSpace(end)) end++;
  if (end === to) while (start > 0 && isSpace(start - 1)) start--;
  return [start, end];
}

// The text object `name`, such as `iw` or `a(`, at `pos`, or null when there is
// none.
function objectSpan(
  lines: readonly string[],
  pos: Pos,
  name: string,
): Span | null {
  const { line, col } = pos;
  const text = lines[line];
  const isInner = name[0] === 'i';
  const what = name[1];
  const inLine = ([from, to]: [number, number]): Span => ({
    from: { line, col: from },
    to: { line, col: to },
    linewise: false,
  });
  if (what === 'w') {
    if (!text.length) return inLine([0, 0]);
    const [from, to] = [runStart(text, col), runEnd(text, col)];
    if (isInner) return inLine([from, to]);
    // On white space, `aw` takes the white space and the word after it.
    const isOnSpace = kindOf(text[col]) === 0;
    if (isOnSpace)
      return inLine([from, to < text.length ? runEnd(text, to) : to]);
    // The indentation of the line is not taken with its first word.
    const [start, end] = withSpace(text, from, to);
    return inLine([start === 0 ? from : start, end]);
  }
  if ('"\'`'.includes(what)) {
    const pair = quotes(text, col, what);
    if (!pair) return null;
    const [open, close] = pair;
    if (isInner) return inLine([open + 1, close]);
    return inLine(withSpace(text, open, close + 1));
  }
  const letters: Record<string, string> = { b: '(', B: '{' };
  const at = CLOSING.indexOf(what);
  const open = letters[what] ?? (at >= 0 ? OPENING[at] : what);
  const pair = brackets(lines, pos, open);
  if (!pair) return null;
  const [start, end] = pair;
  if (!isInner)
    return { from: start, to: { ...end, col: end.col + 1 }, linewise: false };
  const inside: Pos = { ...start, col: start.col + 1 };
  const opensLine = inside.col === lines[start.line].length;
  const closesLine = end.col === firstNonBlank(lines[end.line]);
  // The lines between a bracket at the end of its line and one at the start of
  // its line are whole lines, so that the brackets stay on lines of their own.
  if (opensLine && closesLine && end.line > start.line + 1)
    return {
      from: { line: start.line + 1, col: 0 },
      to: { line: end.line - 1, col: 0 },
      linewise: true,
    };
  // Otherwise a line break directly after the first bracket is left out, and so
  // is the one in front of the second bracket with the white space after it.
  let from = inside;
  let to: Pos = end;
  if (end.line > start.line) {
    if (closesLine)
      to = { line: end.line - 1, col: lines[end.line - 1].length };
    if (opensLine) from = { line: start.line + 1, col: 0 };
  }
  if (isBefore(to, from)) to = from;
  return { from, to, linewise: false };
}

// The part of the text the operator of `command` works on, or null when there
// is none, for example because a bracket has no other one.
export function spanOf(
  lines: readonly string[],
  pos: Pos,
  command: VimEdit,
  search: CharacterSearch | null,
): Span | null {
  const { name, operator } = command;
  const { line } = pos;
  const text = lines[line];
  const times = command.count ?? 1;
  const whole = (from: number, to: number | null): Span | null =>
    to == null
      ? null
      : {
          from: { line: Math.min(from, to), col: 0 },
          to: { line: Math.max(from, to), col: 0 },
          linewise: true,
        };
  if (name === 'line') return whole(line, lineAway(lines, line, times - 1));
  if (name === 'j') return whole(line, lineAway(lines, line, times));
  if (name === 'k') return whole(line, lineAway(lines, line, -times));
  if (name.length === 2) return objectSpan(lines, pos, name);

  if (name === 'w' || name === 'W') {
    const kind = name === 'W' ? bigKind : kindOf;
    const onWord = pos.col < text.length && kind(text[pos.col]) !== 0;
    // On a word, `cw` leaves the white space after the word, and a count goes
    // on to the ends of the words after it, as `e` does.
    if (operator === 'c' && onWord) {
      const end = { line, col: runEnd(text, pos.col, kind) - 1 };
      const last = repeat(end, times - 1, (at) => wordEnd(lines, at, kind));
      return { from: pos, to: { ...last, col: last.col + 1 }, linewise: false };
    }
    // Otherwise the end of the line of the last word it passes is the end.
    const last = repeat(pos, times - 1, (at) => wordForward(lines, at, kind));
    const to = nextWordInLine(lines[last.line], last.col, kind);
    return { from: pos, to: { ...last, col: to }, linewise: false };
  }

  const target = motionTarget(lines, pos, command, search);
  if (!target) return null;
  const isBack = isBefore(target.pos, pos);
  const [from, end] = isBack ? [target.pos, pos] : [pos, target.pos];
  let to = end;
  // `%` takes both brackets, also when it goes back.
  const takesLast = target.inclusive && (!isBack || name === '%');
  if (takesLast)
    to = { line: end.line, col: end.col + widthAt(lines[end.line], end.col) };
  // A motion over several lines that ends in front of a line does not take the
  // line break above that line. When it also begins in front of the first
  // character of its line, it takes whole lines.
  if (!takesLast && to.line > from.line && to.col === 0) {
    const last = to.line - 1;
    const isWhole = from.col <= firstNonBlank(lines[from.line]);
    if (isWhole) return whole(from.line, last);
    to = { line: last, col: lines[last].length };
  }
  if (name === 'l' || name === 'h')
    to = { line, col: Math.min(to.col, text.length) };
  return { from, to, linewise: false };
}

// `span` as `d` removes it. A span over several lines becomes whole lines when
// nothing but white space is in front of it in its first line and behind it in
// its last line, so that no empty line is left.
export function spanToDelete(lines: readonly string[], span: Span): Span {
  const { from, to, linewise } = span;
  if (linewise || from.line === to.line) return span;
  const isFirst = from.col <= firstNonBlank(lines[from.line]);
  const rest = lines[to.line].slice(to.col);
  const isLast = firstNonBlank(rest) === rest.length;
  return isFirst && isLast ? { from, to, linewise: true } : span;
}

// The text of `span`. The lines of a linewise span are divided by line breaks.
export function textOf(lines: readonly string[], span: Span): string {
  const { from, to, linewise } = span;
  const picked = lines.slice(from.line, to.line + 1);
  if (linewise) return picked.join('\n');
  const last = picked.length - 1;
  picked[last] = picked[last].slice(0, to.col);
  picked[0] = picked[0].slice(from.col);
  return picked.join('\n');
}

// The lines `first` to `last` joined as `J` joins them: the text, and the
// column at which the last of them was added.
//   - The spaces and tabs at the start of a line that is added are left out.
//   - One space is put between two lines. It is left out when one of the two is
//     empty, when the first ends with a space or a tab, and when the second
//     starts with a closing parenthesis.
export function joinedLines(lines: readonly string[]): {
  text: string;
  col: number;
} {
  const parts: string[] = [lines[0]];
  let length = lines[0].length;
  let col = 0;
  let end = lines[0].slice(-1);
  for (const line of lines.slice(1)) {
    const below = line.replace(/^[ \t]+/, '');
    const oneIsEmpty = !length || !below;
    const endsWithSpace = end === ' ' || end === '\t';
    const noSpace = oneIsEmpty || endsWithSpace || below.startsWith(')');
    const added = noSpace ? below : ' ' + below;
    col = length;
    parts.push(added);
    length += added.length;
    if (added) end = added.slice(-1);
  }
  return { text: parts.join(''), col };
}
