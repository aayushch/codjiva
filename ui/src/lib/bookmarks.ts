// The bookmarks of a file in the source view, kept apart from the components
// so they can be tested.
//
// A bookmark is a line the user marked by a double click on its number. The
// bookmarks of a file are a list ordered by line, with at most one bookmark
// on a line.
//
// A pinned line is kept in the same way, in a list of its own for each
// file. The user pins a line by a double click on its number with the Alt
// key held. The difference is where the two are listed: the bookmarks of
// the file on screen in the toolbar, and the pinned lines of every file
// together in the Trail tab of the sidebar. The two lists do not depend on
// each other, so a line can be bookmarked and pinned together. Every
// function here works on either kind of list.

import type { Bookmark } from './ipc';

// The most characters of a line that a bookmark keeps as its `text`.
const TEXT_LIMIT = 300;
const kept = (text: string) => text.slice(0, TEXT_LIMIT);

// `list` with the bookmark on `line` removed if there is one, and added if
// there is none. `text` is the code of that line.
export function toggled(
  list: Bookmark[],
  line: number,
  text: string,
): Bookmark[] {
  const without = list.filter((mark) => mark.line !== line);
  if (without.length !== list.length) return without;
  return [...without, { line, text: kept(text) }].sort(
    (a, b) => a.line - b.line,
  );
}

// The bookmark to go to from line `from`. Forward, that is the first
// bookmark below `from`, or the first of the file when there is none below.
// Backward, it is the last bookmark above `from`, or the last of the file
// when there is none above. Null when the file has no bookmark.
export function nextBookmark(
  list: Bookmark[],
  from: number,
  forward: boolean,
): Bookmark | null {
  if (!list.length) return null;
  if (forward) return list.find((mark) => mark.line > from) ?? list[0];
  const above = list.filter((mark) => mark.line < from);
  return above[above.length - 1] ?? list[list.length - 1];
}

// `list` with the text of every bookmark taken from the line the bookmark
// is on, where `lines` is the code of the file, one entry for each line.
// It is used after the user changed the file in the source view and saved
// it, because a bookmark keeps the text of its line to find the line
// again. Returns `list` itself when no text changed.
export function retexted(
  list: Bookmark[],
  lines: readonly string[],
): Bookmark[] {
  let changed = false;
  const next = list.map((mark) => {
    const text = kept(lines[mark.line - 1] ?? mark.text);
    if (text === mark.text) return mark;
    changed = true;
    return { ...mark, text };
  });
  return changed ? next : list;
}

// True when the lists `a` and `b` hold the same bookmarks in the same order.
export function sameMarks(a: Bookmark[], b: Bookmark[]): boolean {
  return (
    a.length === b.length &&
    a.every((mark, i) => mark.line === b[i].line && mark.text === b[i].text)
  );
}

// The bookmarks of a file after the file changed. `lines` is the code of the
// file now, one entry for each line.
//   - A bookmark whose line still has the bookmark's text stays there.
//   - Otherwise it moves to the nearest line that has that text.
//   - If no line has that text, or the text is empty or only spaces, it
//     stays on its line number and takes the text that line has now. A
//     number past the end of the file becomes the last line.
// Two bookmarks that come to the same line become one. Returns `list` itself
// when nothing changed.
export function reanchored(list: Bookmark[], lines: string[]): Bookmark[] {
  if (!lines.length) return list;
  const moved = list.map((mark) => {
    const here = Math.min(mark.line, lines.length);
    if (kept(lines[mark.line - 1] ?? '') === mark.text) return mark;
    let nearest: number | null = null;
    if (mark.text.trim())
      lines.forEach((text, index) => {
        if (kept(text) !== mark.text) return;
        const line = index + 1;
        if (
          nearest == null ||
          Math.abs(line - mark.line) < Math.abs(nearest - mark.line)
        )
          nearest = line;
      });
    const line = nearest ?? here;
    return { line, text: kept(lines[line - 1] ?? '') };
  });
  const seen = new Set<number>();
  const single = moved
    .filter((mark) => !seen.has(mark.line) && seen.add(mark.line))
    .sort((a, b) => a.line - b.line);
  const same =
    single.length === list.length &&
    single.every(
      (mark, i) => mark.line === list[i].line && mark.text === list[i].text,
    );
  return same ? list : single;
}

// What the list of bookmarks shows for one of them: the line number and the
// code of the line without the spaces around it, cut to 60 characters.
export function bookmarkLabel(mark: Bookmark): string {
  const code = mark.text.trim();
  return `${mark.line} · ${code.length > 60 ? code.slice(0, 59) + '…' : code}`;
}

// `list` without the bookmark on `line`. Returns `list` itself when no
// bookmark is on that line.
export function withoutLine(list: Bookmark[], line: number): Bookmark[] {
  const without = list.filter((mark) => mark.line !== line);
  return without.length === list.length ? list : without;
}

// One pinned line of the workspace: the file it is in, by its path inside
// the workspace, and the line with its code.
export type Pin = Bookmark & { path: string };

// The pinned lines of every file as one list, for the Trail tab of the
// sidebar. `pins` holds the list of each file by the file's path. The
// files are in the order of their paths, and the lines of a file in the
// order of the file.
export function listedPins(pins: Record<string, Bookmark[]>): Pin[] {
  return Object.keys(pins)
    .sort()
    .flatMap((path) => pins[path].map((mark) => ({ ...mark, path })));
}
