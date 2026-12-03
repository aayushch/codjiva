// Pure helpers for the search for text in the files of the workspace
// (SearchPanel.svelte), kept apart from the components so they can be
// tested.

import type { TextHit } from './ipc';

// The matches of each file, in the order the files first appear in `hits`.
// The search reports the files in the order of their paths, and that order
// is kept.
export function hitsByFile(
  hits: TextHit[],
): { path: string; hits: TextHit[] }[] {
  const groups = new Map<string, TextHit[]>();
  for (const hit of hits) {
    const group = groups.get(hit.path);
    if (group) group.push(hit);
    else groups.set(hit.path, [hit]);
  }
  return Array.from(groups, ([path, hits]) => ({ path, hits }));
}

// The most characters of a line that are shown in front of a match. The
// list is narrow, and a match further into the line would be cut off at the
// edge of the list.
export const LEAD_SHOWN = 24;

// The line of code of a match cut into the part before the match, the match
// and the part after it, for showing the line in a list with the match
// emphasised.
//   - The spaces and tabs the line starts with are left out.
//   - When more than LEAD_SHOWN characters are in front of the match, only
//     the last LEAD_SHOWN of them are kept, after an ellipsis.
export function hitParts(hit: TextHit): {
  before: string;
  match: string;
  after: string;
} {
  const start = Math.min(hit.textColumn, hit.text.length);
  const end = Math.min(start + hit.endColumn - hit.column, hit.text.length);
  const lead = hit.text.slice(0, start).trimStart();
  return {
    before: lead.length > LEAD_SHOWN ? '…' + lead.slice(-LEAD_SHOWN) : lead,
    match: hit.text.slice(start, end),
    after: hit.text.slice(end),
  };
}

// The sentence above the list of matches when a search has ended. `total`
// is the number of matches and `files` the number of files they are in.
// `truncated` is true when the search stopped at its limit.
export function searchSummary(
  total: number,
  files: number,
  truncated: boolean,
): string {
  if (!total) return 'No results.';
  const results = total === 1 ? '1 result' : `${total} results`;
  const where = files === 1 ? '1 file' : `${files} files`;
  return truncated
    ? `The first ${results} in ${where}. There are more.`
    : `${results} in ${where}.`;
}

// The glob patterns of `list`, which is what the user typed in the field
// "Files to include" or "Files to exclude": patterns with commas between
// them, such as `*.go, docs`.
//   - A comma inside braces does not end a pattern, so `*.{go,rs}` is one
//     pattern.
//   - The spaces around a pattern are left out.
//   - A pattern with nothing in it is left out, so `*.go,` is one pattern.
export function globList(list: string): string[] {
  const patterns: string[] = [];
  let pattern = '';
  // How many braces are open at the character being read.
  let open = 0;
  for (const character of list) {
    if (character === '{') open++;
    if (character === '}') open = Math.max(0, open - 1);
    if (character === ',' && !open) {
      patterns.push(pattern);
      pattern = '';
    } else pattern += character;
  }
  patterns.push(pattern);
  return patterns.map((one) => one.trim()).filter(Boolean);
}

// The text a search starts with when the user opens it while `selected` is
// selected in the window. That is the selected text, when it is a part of
// one line and not longer than 200 characters. Otherwise it is an empty
// text, and the search keeps the text it had.
export function searchSeed(selected: string): string {
  const text = selected.trim();
  return text && text.length <= 200 && !/[\r\n]/.test(text) ? text : '';
}
