// Marks for spaces, tabs and line endings in the source view and the diff
// view. The user turns them on and off in the toolbar's whitespace menu.
//
// Each line of code reaches the page as an HTML string (see
// highlight-core.ts). `markLine` changes that string:
//   - each run of spaces (one space, or several spaces in a row) is
//     wrapped in one `<span class="ws-run">`. The span holds the real
//     spaces, and its attribute `data-dots` holds one `·` per space;
//   - each tab is wrapped in `<span class="ws-tab">`;
//   - an empty `<span class="ws-eol lf">` (or `crlf`, or `cr`) is added at
//     the end of the line.
// The style sheet draws the visible marks (`·`, `→`, `↓`, `←↓`, `←`) as
// generated content (`::before`) of those spans. The dots of a run are the
// text of its `data-dots` attribute. Generated content is not part of the
// page's text, so when the user selects code and copies it, the copied
// text has the real spaces and tabs and none of the marks. The number of
// characters in each line also stays the same, so code that counts columns
// in the page's text needs no change.
//
// A run of spaces has one span, and not one span per space, because the
// views draw their lines again while the user scrolls, and the time that
// takes grows with the number of elements in the lines.

import { linesOf } from './highlight-core';

// How many characters apart the tab stops of a line of code can be. A tab
// moves the text after it to the next tab stop. The user picks one of
// these numbers in Settings (`tabSize`).
export const TAB_SIZES = [2, 4, 8];

// How many characters apart the tab stops are for the setting `tabSize`
// with the value `setting`. A value that is not one of TAB_SIZES, and no
// value, count as 4.
//
// Three things use this number, and they must use the same one. App.svelte
// gives it to the style sheet as `--tab-size`, which draws the code with
// it. DiffView.svelte works out how wide a line is with it. The Tab key of
// the source view puts in this many spaces (`indentBySetting` in
// lib/edit-text.ts).
export function tabSizeOf(setting: number | undefined): number {
  return setting != null && TAB_SIZES.includes(setting) ? setting : 4;
}

// The column after which the source view and the diff view draw the margin
// line, for the setting `marginColumn` with the value `setting`. 0 means
// that no line is drawn: the setting is 0, is missing, or is not a whole
// number above 0.
//
// App.svelte gives this number to the style sheet as `--margin-column`
// and, when it is not 0, gives the app the class `with-margin`. The rule
// for `.with-margin` in app-extra.css draws the line.
export function marginColumnOf(setting: number | undefined): number {
  return setting != null && Number.isInteger(setting) && setting > 0
    ? setting
    : 0;
}

// How a line ends.
//   - 'lf': with a line feed, as on macOS and Linux.
//   - 'crlf': with a carriage return and a line feed, as on Windows.
//   - 'cr': with a carriage return alone. Only the last line of a text can
//     end this way, because `linesOf` splits lines at line feeds only.
//   - 'none': the last line of a text that does not end with a line break.
export type LineEnding = 'lf' | 'crlf' | 'cr' | 'none';

// The ending of each line of `text`, in the order of `linesOf(text)`. An
// empty text has no lines.
export function endingsOf(text: string): LineEnding[] {
  if (text === '') return [];
  const lines = linesOf(text);
  const broken = text.endsWith('\n');
  return lines.map((line, at) => {
    const cr = line.endsWith('\r');
    if (at < lines.length - 1 || broken) return cr ? 'crlf' : 'lf';
    return cr ? 'cr' : 'none';
  });
}

// Returns the HTML of one line with the marks added.
//   - With `spaces` true, each run of spaces and each tab outside an HTML
//     tag is wrapped in its span. A tag between two spaces ends the run, so
//     the spaces on each side of the tag have a span of their own.
//   - With `ending` set to anything other than null or 'none', the span for
//     that ending is added at the end.
// A line that ends with CRLF can still have its carriage return at the end
// of `html`. The page draws that character as a line break, so a mark after
// it would be pushed onto the next row. The mark is therefore put in front
// of that carriage return.
//
// An empty line is returned as a single space, which is not marked. Without
// a character, the row of an empty line would be left out when the user
// copies several lines. The span of its ending comes before that space, so
// the mark is at the start of the row.
export function markLine(
  html: string,
  spaces: boolean,
  ending: LineEnding | null,
): string {
  let out = html;
  if (spaces) {
    out = '';
    let inTag = false;
    // How many spaces in a row were read and are not yet in `out`.
    let run = 0;
    const endRun = () => {
      if (run === 0) return;
      out += `<span class="ws-run" data-dots="${'·'.repeat(run)}">${' '.repeat(run)}</span>`;
      run = 0;
    };
    for (const char of html) {
      if (char === '<') inTag = true;
      else if (char === '>') inTag = false;
      if (!inTag && char === ' ') {
        run++;
        continue;
      }
      endRun();
      if (!inTag && char === '\t') out += '<span class="ws-tab">\t</span>';
      else out += char;
    }
    endRun();
  }
  const end =
    ending && ending !== 'none' ? `<span class="ws-eol ${ending}"></span>` : '';
  if (out === '') return end + ' ';
  if (out.endsWith('\r')) return out.slice(0, -1) + end + '\r';
  return out + end;
}
