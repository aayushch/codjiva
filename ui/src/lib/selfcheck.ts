// The interface's side of the app's self-check mode (see
// ui/src-tauri/src/selfcheck.rs).
//
// It tours the real window: opens a folder, selects a file, shows its source
// and follows a name in that source to its definition. When the run is given
// a job to do, it also shows what the job made inside the sandboxed frame.
// Each step is recorded as a named check, with a screenshot, and the report
// is handed back to the app, which then quits.

import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { tick } from 'svelte';
import { api, type NavLookup } from './ipc';
import { nextSearchTicket } from './source-file';
import { app } from './state/app.svelte';
import { diffs } from './state/diffs.svelte';
import { edits } from './state/edits.svelte';
import { lsp } from './state/lsp.svelte';
import { terminals } from './state/terminals.svelte';

// A skipped check could not be carried out in this environment. It does not
// fail the tour.
type Check = { name: string; ok: boolean; skipped?: boolean; detail?: string };

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// Waits until `test` returns a value that is not false, null or undefined, and
// returns it. Returns null when that does not happen within `timeout`
// milliseconds.
async function until<T>(
  test: () => T | false | null | undefined,
  timeout = 15000,
): Promise<T | null> {
  const began = performance.now();
  for (;;) {
    const value = test();
    if (value !== false && value != null) return value;
    if (performance.now() - began > timeout) return null;
    await sleep(100);
  }
}

const text = (selector: string) =>
  document.querySelector(selector)?.textContent?.trim() ?? '';

// Checks how the source view on screen scrolls. `prefix` starts the names of
// the checks, to tell apart the places the tour runs them from.
//
// The source view must scroll by itself. The window as a whole must not
// scroll, and the source view must end inside the window. When the view is
// scrolled to its end, the last line of the file must be at its bottom.
async function sourceScrollChecks(
  prefix: string,
  record: (name: string, ok: boolean, detail?: string) => void,
) {
  const source = document.querySelector('.source') as HTMLElement;
  source.scrollTop = source.scrollHeight;
  await sleep(300);
  const numbers = source.querySelectorAll('.source-num');
  const lastLine = source.querySelector('.source-line:last-child');
  const page = document.scrollingElement!;
  const measured = {
    lines: app.fileInfo?.lines ?? 0,
    lastNumber: Number(numbers[numbers.length - 1]?.textContent),
    gapAfterLastLine: Math.round(
      source.getBoundingClientRect().bottom -
        (lastLine?.getBoundingClientRect().bottom ?? 0),
    ),
    sourceHeight: source.clientHeight,
    contentHeight: source.scrollHeight,
    pageHeight: page.scrollHeight,
    pageScrolled: Math.round(page.scrollTop),
    windowHeight: window.innerHeight,
    sourceBottom: Math.round(source.getBoundingClientRect().bottom),
  };
  record(
    prefix +
      'the source scrolls inside its own view and the window does not scroll',
    measured.pageHeight <= measured.windowHeight &&
      measured.pageScrolled === 0 &&
      measured.sourceBottom <= measured.windowHeight &&
      measured.sourceHeight < measured.windowHeight,
    JSON.stringify(measured),
  );
  // A file shorter than the view ends above its bottom, so the last line is
  // only checked for a file that fills the view.
  if (measured.contentHeight > measured.sourceHeight)
    record(
      prefix +
        'scrolled to its end, the source view ends with the last line of the file',
      measured.lastNumber === measured.lines &&
        measured.gapAfterLastLine >= 0 &&
        measured.gapAfterLastLine < 20,
      JSON.stringify(measured),
    );
}

// Shows a picture, a page and a Markdown document of the workspace, if it
// has any.
//   - An image file must be shown as its picture, with its size in pixels.
//   - An HTML file that is opened with the Preview command must be shown in
//     a frame that may do nothing. The frame's page cannot be read from
//     here, so the screenshot is what shows that the page was laid out.
//   - A Markdown file that is opened with the Preview command must be shown
//     in the same kind of frame, as a page that was built from it.
// A workspace without such a file skips the check for it.
// Opens `path`, a file of the workspace of more than 2 MiB, and checks the
// reader for large files (LargeSourceView.svelte) with it: the file is
// shown in chunks, its last line can be scrolled to, and the search finds
// the text of that line. The details of the checks say how long the core
// and the window took. With `copy` true, the whole file is also copied to
// the system clipboard, which replaces what the clipboard holds. With
// `grow` true, lines are added to the end of the file while it is open
// (see `growTour`). With `edit` true, the file is changed in the view and
// saved (see `largeEditTour`).
async function largeFileTour(
  path: string,
  copy: boolean,
  grow: boolean,
  edit: boolean,
  record: (name: string, ok: boolean, detail?: string) => void,
  shot: (name: string) => Promise<void>,
) {
  const ms = (since: number) => `${Math.round(performance.now() - since)} ms`;
  const source = () =>
    document.querySelector<HTMLElement>('.source[data-reader="chunks"]');
  const codeOf = (line: number) =>
    source()
      ?.querySelector(`.source-line[data-line="${line}"] .source-text`)
      ?.textContent?.trim() ?? '';
  let began = performance.now();
  await app.selectFile(path);
  await app.setTab('source');
  const shown = await until(() => codeOf(1) || null);
  const opened = ms(began);
  const info = await api.fileOpen(path).catch(() => null);
  record(
    'a file of more than 2 MiB is shown by the reader for large files',
    !!shown && !!info && info.chunks.length > 1,
    `${info?.bytes} bytes, ${info?.lines} lines, ${info?.chunks.length} chunks, on screen in ${opened}`,
  );
  if (!info) return;

  // One chunk from the middle of the file: how long the core takes to read
  // it and send it, and how long the window takes to split it into lines.
  began = performance.now();
  const chunk = await api.fileChunk(path, info.chunks.length >> 1, info.stamp);
  const read = ms(began);
  began = performance.now();
  const lines = chunk.text.split('\n').length;
  record(
    'a chunk of the large file is read',
    chunk.stamp === info.stamp && lines > 1,
    `${chunk.text.length} characters, ${lines} lines, read in ${read}, split in ${ms(began)}`,
  );

  // The web engine tells a page that it scrolled only while it draws the
  // window, which it stops doing while another window covers this one. So
  // the tour tells the view itself.
  const scrollTo = (top: number) => {
    const view = source();
    if (!view) return;
    view.scrollTop = top;
    view.dispatchEvent(new Event('scroll'));
  };
  began = performance.now();
  scrollTo(source()?.scrollHeight ?? 0);
  const last = await until(() => codeOf(info.lines) || null);
  record(
    'scrolled to its end, the large file ends with its last line',
    !!last,
    `line ${info.lines} after ${ms(began)}: ${last?.slice(0, 60)}`,
  );
  await shot('03c-large-file-end');
  if (!last) return;

  // The search for the text of the last line. The key and the text reach
  // the view as they do from the keyboard.
  scrollTo(0);
  await until(() => codeOf(1) || null);
  window.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }),
  );
  const box = await until(() =>
    document.querySelector<HTMLInputElement>('.source-find .input'),
  );
  began = performance.now();
  if (box) {
    box.value = last.slice(0, 80);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const count = await until(() =>
    / of \d/.test(text('.source-find .find-count'))
      ? text('.source-find .find-count')
      : null,
  );
  const searched = ms(began);
  // The first search went to the first place below the view. From there
  // the place before is the last of the file, which is on the last line.
  box?.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Enter',
      shiftKey: true,
      bubbles: true,
    }),
  );
  const marked = await until(() =>
    codeOf(info.lines) && CSS.highlights?.get('find-current')?.size === 1
      ? true
      : null,
  );
  record(
    'the search of the large file finds the text of its last line',
    !!count && !!marked,
    `"${count}" after ${searched}`,
  );
  await shot('03d-large-file-find');

  if (copy) {
    began = performance.now();
    const outcome = await api.fileCopy(path).then(
      (bytes) => ({ bytes, problem: '' }),
      (error) => ({ bytes: -1, problem: String(error?.message ?? error) }),
    );
    record(
      'the whole large file is copied to the clipboard',
      outcome.bytes === info.bytes,
      `${outcome.bytes} bytes in ${ms(began)} ${outcome.problem}`,
    );
  }
  if (grow && count)
    await growTour(path, last, count, searched, scrollTo, codeOf, record);
  window.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
  );
  if (edit) await largeEditTour(path, record, shot);
}

// The source view of a large file, as the tours below look at it.
const largeView = {
  source: () =>
    document.querySelector<HTMLElement>('.source[data-reader="chunks"]'),
  row: (line: number) =>
    largeView
      .source()
      ?.querySelector<HTMLElement>(`.source-line[data-line="${line}"]`) ?? null,
  // The code of line `line`, or an empty text while the line is not in
  // the page.
  codeOf: (line: number) =>
    largeView.row(line)?.querySelector('.source-text')?.textContent ?? '',
  // The web engine tells a page that it scrolled only while it draws the
  // window, so the view is told here.
  scrollTo: (top: number) => {
    const view = largeView.source();
    if (!view) return;
    view.scrollTop = top;
    view.dispatchEvent(new Event('scroll'));
  },
};

// Clicks behind the end of the code of line `line` of the large file on
// screen, as the pointer does, and returns the text field the view then
// puts over that line. Null when the line is not in the page, and when no
// text field appears.
async function clickLargeLine(
  line: number,
): Promise<HTMLTextAreaElement | null> {
  const code = largeView.row(line)?.querySelector('.source-text');
  if (!code) return null;
  const box = code.getBoundingClientRect();
  const at = {
    bubbles: true,
    cancelable: true,
    button: 0,
    detail: 1,
    clientX: box.right + 6,
    clientY: box.top + box.height / 2,
  };
  window.getSelection()?.removeAllRanges();
  for (const kind of ['mousedown', 'mouseup', 'click'])
    largeView.row(line)?.dispatchEvent(new MouseEvent(kind, at));
  return until(
    () => document.querySelector<HTMLTextAreaElement>('.source-field'),
    5000,
  );
}

// Types `text` at the end of the line the text field `field` is over, as
// the web engine does for a key: the field has the new text, and the view
// is told with an `input` event. Returns how many milliseconds the view
// took to handle that event.
function typeIntoField(field: HTMLTextAreaElement, text: string): number {
  field.value += text;
  field.setSelectionRange(field.value.length, field.value.length);
  const began = performance.now();
  field.dispatchEvent(new Event('input', { bubbles: true }));
  return performance.now() - began;
}

// What `largeEditTour` and `stormTour` type into the second line of the
// large file.
const TYPED_BY_TOUR = ' typed by the self-check';

// Changes the large file at `path` in the source view, as a user does, and
// saves it (`config.edit`). The file is on screen when this is called.
//   - It types TYPED_BY_TOUR at the end of line 2, one character at a
//     time.
//   - It pastes PASTED_LINES lines, about 1 MB, takes the paste back and
//     makes it again.
//   - It scrolls to the end of the file, which is in a chunk that the
//     changes did not touch.
//   - It saves, and reads the saved file from the core.
// The details of the checks say how long each step took, and the longest
// time the page did not run meanwhile. The limit for that is the one of
// `stormTour`.
const PASTED_LINES = 16_000;
async function largeEditTour(
  path: string,
  record: (name: string, ok: boolean, detail?: string) => void,
  shot: (name: string) => Promise<void>,
) {
  const ms = (since: number) => `${Math.round(performance.now() - since)} ms`;
  const { codeOf, scrollTo } = largeView;
  const before = await api.fileOpen(path).catch(() => null);
  if (!before) return record('the large file can be changed', false);
  scrollTo(0);
  const second = await until(() => codeOf(2) || null);
  const field = second ? await clickLargeLine(2) : null;
  if (!second || !field)
    return record(
      'a click in the large file puts a text field over the line',
      false,
    );

  const probe = answerProbe();
  let slowestKey = 0;
  for (const character of TYPED_BY_TOUR) {
    slowestKey = Math.max(slowestKey, typeIntoField(field, character));
    await new Promise(requestAnimationFrame);
  }
  const typed = probe.read();
  const unsavedMark = () => !!document.querySelector('.file-tab.on .unsaved');
  record(
    'what is typed goes into the line of the large file, and the tab shows that it is not saved',
    codeOf(2) === second + TYPED_BY_TOUR &&
      unsavedMark() &&
      typed.pause < STORM_ANSWER_LIMIT,
    `${TYPED_BY_TOUR.length} characters, the slowest took ` +
      `${slowestKey.toFixed(1)} ms, longest pause of the page ${typed.pause} ms`,
  );

  // The paste, as the web engine reports one to the text field.
  const pastedLine = 'a line of text that the self-check pasted into it';
  const pasted = `${pastedLine}\n`.repeat(PASTED_LINES);
  const data = new DataTransfer();
  data.setData('text/plain', pasted);
  const countNow = () => edits.large(path)?.count ?? 0;
  const linesTyped = countNow();
  let began = performance.now();
  field.dispatchEvent(
    new ClipboardEvent('paste', {
      clipboardData: data,
      bubbles: true,
      cancelable: true,
    }),
  );
  const pasteTook = performance.now() - began;
  await until(() => codeOf(3) === pastedLine || null, 5000);
  const linesPasted = countNow();
  const key = (name: string, shift: boolean) =>
    field.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: name,
        metaKey: true,
        shiftKey: shift,
        bubbles: true,
        cancelable: true,
      }),
    );
  began = performance.now();
  key('z', false);
  const undoTook = performance.now() - began;
  const linesUndone = countNow();
  key('z', true);
  const linesRedone = countNow();
  await sleep(300);
  const pastePause = probe.read();
  record(
    'text of 1 MB is pasted into the large file, taken back and put in again',
    linesPasted === linesTyped + PASTED_LINES &&
      linesUndone === linesTyped &&
      linesRedone === linesPasted &&
      pastePause.pause < STORM_ANSWER_LIMIT,
    `${pasted.length} characters in ${PASTED_LINES} lines: the paste took ` +
      `${pasteTook.toFixed(1)} ms and taking it back ${undoTook.toFixed(1)} ms, ` +
      `longest pause of the page ${pastePause.pause} ms; ` +
      `lines ${linesTyped}, ${linesPasted}, ${linesUndone}, ${linesRedone}`,
  );
  await shot('03e-large-file-changed');

  // The last line of the file has its number in the changed text.
  began = performance.now();
  scrollTo(largeView.source()?.scrollHeight ?? 0);
  const lastNumber = before.lines + PASTED_LINES;
  const last = await until(() => codeOf(lastNumber) || null);
  record(
    'the end of the changed large file is shown with the line numbers of the changed text',
    !!last && !codeOf(lastNumber + 1),
    `line ${lastNumber} after ${ms(began)}: ${last?.slice(0, 60)}`,
  );

  began = performance.now();
  const saved = await app.saveFile(path);
  const saveTook = ms(began);
  await until(() => !edits.large(path) || null, 20000);
  const after = await api.fileOpen(path).catch(() => null);
  const start = after ? await api.fileChunk(path, 0, after.stamp) : null;
  const startLines = start?.text.split('\n') ?? [];
  const savePause = await probe.stop();
  record(
    'the changed large file is saved, and the view shows the saved file',
    saved &&
      !edits.large(path) &&
      !unsavedMark() &&
      after?.lines === lastNumber &&
      startLines[1] === second + TYPED_BY_TOUR &&
      startLines[2] === pastedLine &&
      savePause.pause < STORM_ANSWER_LIMIT,
    `${before.bytes} bytes became ${after?.bytes} bytes, ${before.lines} ` +
      `lines became ${after?.lines}; the save took ${saveTook}, longest ` +
      `pause of the page ${savePause.pause} ms`,
  );
}

// Adds lines to the end of the large file at `path` while the view shows
// it and its search is open, as a program that writes a log does, and
// checks that the app goes on from what it has.
//   - `last` is the text of the last line of the file. Each added line has
//     the same text, so the search, which looks for that text, finds every
//     added line.
//   - `count` is what the search says before the lines are added, such as
//     "3 of 3", and `searched` is how long that search took.
//   - `scrollTo` scrolls the view, and `codeOf` gives the code of a line
//     that is in the page.
async function growTour(
  path: string,
  last: string,
  count: string,
  searched: string,
  scrollTo: (top: number) => void,
  codeOf: (line: number) => string,
  record: (name: string, ok: boolean, detail?: string) => void,
) {
  const ADDED = 20;
  const source = () =>
    document.querySelector<HTMLElement>('.source[data-reader="chunks"]');
  const counted = () =>
    document.querySelector('.source-find .find-count')?.textContent?.trim() ??
    '';
  const before = await api.fileOpen(path);
  // A file whose last line has no line feed gets one first, so that every
  // added line is a line of its own.
  const end = await api.fileChunk(path, before.chunks.length - 1, before.stamp);
  let text = end.tail === end.end ? `${last}\n` : `\n${last}\n`;
  // The core is asked about the file after each addition, as the view
  // asks it. `slowest` is the longest it took to answer.
  let slowest = 0;
  for (let at = 0; at < ADDED; at++) {
    await invoke('selfcheck_append', { relPath: path, text });
    text = `${last}\n`;
    const began = performance.now();
    await api.fileOpen(path);
    slowest = Math.max(slowest, performance.now() - began);
  }
  const after = await api.fileOpen(path);
  record(
    'a large file that is added to keeps its stamp and gets its new lines',
    after.stamp === before.stamp && after.lines === before.lines + ADDED,
    `${before.lines} lines became ${after.lines}; the core answered within ${slowest.toFixed(1)} ms after each of ${ADDED} additions`,
  );

  // The view learns of the additions from the watcher of the folder.
  const shown = await until(() => {
    scrollTo(source()?.scrollHeight ?? 0);
    return codeOf(after.lines) || null;
  });
  record(
    'the view shows the lines that were added to the large file',
    shown === last,
    `line ${after.lines}: ${shown?.slice(0, 60)}`,
  );

  const total = Number(/ of (\d+)/.exec(count)?.[1] ?? NaN);
  const grown = await until(() =>
    counted().includes(` of ${total + ADDED}`) ? counted() : null,
  );
  // One more line, to time the search of a file that has grown: the core
  // maps the added bytes and searches only them.
  await invoke('selfcheck_append', { relPath: path, text: `${last}\n` });
  const began = performance.now();
  const longer = await api.fileOpen(path);
  const again = await api.fileFind(
    path,
    last.slice(0, 80),
    false,
    nextSearchTicket(),
    longer.stamp,
  );
  const took = (performance.now() - began).toFixed(1);
  record(
    'the search of the large file counts the places in the added lines',
    !!grown && again.total === total + ADDED + 1,
    `"${count}" became "${grown}"; the first search took ${searched}, and the search after one more line took ${took} ms with the mapping of that line`,
  );

  // The log view of the same file. The core looks at the file by itself
  // and tells the view, which then shows the added lines.
  const bar = (selector: string) =>
    document.querySelector(selector)?.textContent?.trim() ?? '';
  const linesText = (lines: number) => `${lines.toLocaleString('en-US')} lines`;
  app.toggleLog(path);
  const inLog = await until(() =>
    bar('.log-bar-lines') === linesText(longer.lines) ? true : null,
  );
  let added = performance.now();
  await invoke('selfcheck_append', { relPath: path, text: `${last}\n` });
  const seen = await until(() =>
    bar('.log-bar-lines') === linesText(longer.lines + 1) ? true : null,
  );
  const sawIn = Math.round(performance.now() - added);
  record(
    'the log view shows a line that is added to the file',
    !!inLog && !!seen,
    `the bar counted the line ${sawIn} ms after it was added`,
  );

  // With Follow on, the view keeps to the end of the file.
  document.querySelector<HTMLButtonElement>('.log-follow')?.click();
  await until(() => codeOf(longer.lines + 1) || null);
  added = performance.now();
  await invoke('selfcheck_append', {
    relPath: path,
    text: `${last}\n`.repeat(5),
  });
  const kept = await until(() => codeOf(longer.lines + 6) || null);
  record(
    'the log view keeps to the end of a file it follows',
    kept === last,
    `line ${longer.lines + 6} was in view ${Math.round(performance.now() - added)} ms after five lines were added`,
  );

  // A file that is written over in place is not read again. The bar asks
  // what to do, and the lines stay on screen.
  const stamp = (await api.fileOpen(path)).stamp;
  await invoke('selfcheck_overwrite', { relPath: path });
  const asked = await until(() =>
    document.querySelector('.log-changed') ? true : null,
  );
  const began2 = performance.now();
  const answers = [];
  for (let at = 0; at < 20; at++)
    answers.push((await api.fileFollow(path, stamp)).state);
  const each = ((performance.now() - began2) / 20).toFixed(2);
  record(
    'a log that was written over in place is not read again',
    !!asked &&
      answers.every((state) => state === 'rewritten') &&
      bar('.log-bar-lines') === linesText(longer.lines + 6) &&
      codeOf(longer.lines + 6) === last,
    `the core said "${answers[0]}" in ${each} ms each of 20 times`,
  );
  [...document.querySelectorAll<HTMLButtonElement>('.log-changed-button')]
    .find((button) => button.textContent?.trim() === 'Read again')
    ?.click();
  // The view is at the end of the file and stays there.
  const read = await until(() =>
    !document.querySelector('.log-changed') &&
    app.isLog(path) &&
    codeOf(longer.lines + 6) === last
      ? true
      : null,
  );
  const now = await api.fileOpen(path);
  record(
    'reading the log again maps the file from its start',
    !!read && now.stamp !== stamp && now.lines === longer.lines + 6,
    `${now.lines} lines, with another stamp than before`,
  );

  // The syntax of the log, the marks of its errors and its filter. The
  // file gets the syntax "levels" for this check, and the list that says
  // which file gets which syntax is put back afterwards.
  const listed = await api.syntaxAssociations();
  const mine = (await api.syntaxOf(path, false)).path;
  await api.syntaxAssociationsSet([
    ...listed.filter((one) => one.pattern !== mine),
    { pattern: mine, syntax: 'levels', force: false },
  ]);
  const coloured = await until(() =>
    document.querySelector(`.source-line.lp-error[data-line="${now.lines}"]`)
      ? true
      : null,
  );
  record(
    'the lines of the log have the colours of its syntax',
    !!coloured,
    `line ${now.lines} is drawn as an error`,
  );

  const timed = async <T>(work: () => Promise<T>): Promise<[T, number]> => {
    const from = performance.now();
    const answer = await work();
    return [answer, Math.round(performance.now() - from)];
  };
  const addLine = async () => {
    await invoke('selfcheck_append', { relPath: path, text: `${last}\n` });
    return api.fileOpen(path);
  };
  const [marks, marksFirst] = await timed(() =>
    api.fileMarks(path, now.stamp, 'levels', nextSearchTicket()),
  );
  await addLine();
  const [marksNext, marksAgain] = await timed(() =>
    api.fileMarks(path, now.stamp, 'levels', nextSearchTicket()),
  );
  record(
    'the errors of the log are counted, and only added lines are read for more',
    marks.done && marksNext.errors === marks.errors + 1,
    `${marks.errors} errors in ${marksFirst} ms, and with one more line in ${marksAgain} ms`,
  );

  const spec = {
    query: 'shutting down',
    regex: false,
    matchCase: false,
    invert: false,
    levels: [],
  };
  const [filter, filterFirst] = await timed(() =>
    api.fileFilter(path, now.stamp, spec, nextSearchTicket()),
  );
  const [rows, rowsTook] = await timed(() =>
    api.fileFilterRows(path, now.stamp, spec, filter.total - 1, 1, 'levels'),
  );
  const grownBy = await addLine();
  const [filterNext, filterAgain] = await timed(() =>
    api.fileFilter(path, now.stamp, spec, nextSearchTicket()),
  );
  record(
    'the filter of the log finds its lines, and only added lines are read for more',
    filter.done &&
      rows[0]?.text === last &&
      filterNext.total === filter.total + 1 &&
      filterNext.lines === grownBy.lines,
    `${filter.total} of ${filter.lines} lines in ${filterFirst} ms, its last row in ${rowsTook} ms, and with one more line in ${filterAgain} ms`,
  );

  // The same filter typed into the box of the log bar.
  const box = document.querySelector<HTMLInputElement>('.log-filter-input');
  if (box) {
    box.value = spec.query;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const filteredRows = await until(() =>
    bar('.log-filter-count').startsWith(
      filterNext.total.toLocaleString('en-US'),
    ) && document.querySelector('.log-filter .flt-num')
      ? true
      : null,
  );
  record(
    'the filtered view shows the matching lines of the log',
    !!filteredRows,
    `"${bar('.log-filter-count')}", first row is line ${bar('.log-filter .flt-num')}`,
  );
  if (box) {
    box.value = '';
    box.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // The table of the log: its entries as rows, sorted by a column, and
  // the values of that column counted.
  const [table, tableTook] = await timed(() =>
    api.tableOpen(path, now.stamp, 'levels'),
  );
  const level = Math.max(
    0,
    table.columns.findIndex((column) => column.name === 'level'),
  );
  const view = {
    sort: { column: level, descending: true },
    filters: [],
    search: '',
  };
  const [page, sortTook] = await timed(() =>
    api.tableRows(path, view, 0, 50, nextSearchTicket()),
  );
  const [stats, statsTook] = await timed(() =>
    api.tableStats(path, view, level, nextSearchTicket()),
  );
  record(
    'the table of the log has its entries as rows, sorts them and counts their values',
    table.rows > 0 &&
      page.done &&
      page.total === table.rows &&
      page.rows.length === Math.min(50, table.rows) &&
      stats.done &&
      stats.count + stats.missing === table.rows,
    `${table.rows} rows of ${table.lines} lines in ${tableTook} ms, sorted by "${table.columns[level]?.name}" in ${sortTook} ms, its values counted in ${statsTook} ms`,
  );

  // The files the app writes for the log view. Each command below prints
  // one line, so the files are a few bytes long.
  //   - The output of a command is written to a file that the core reads
  //     like any other log.
  //   - Two such files are merged in the order of their times.
  //   - A gzip file is unpacked. The gzip file is made by a command in
  //     the folder of the app itself, so nothing is written among the
  //     files of the workspace.
  const ran = async (command: string, dir = '') => {
    const made = await api.logCommandStart(command, dir);
    for (let tries = 0; tries < 100; tries++) {
      const status = await api.logCommandStatus(made);
      if (status && !status.running) return { path: made, code: status.code };
      await sleep(100);
    }
    return { path: made, code: null };
  };
  const firstLine = async (relPath: string) => {
    const info = await api.fileOpen(relPath);
    const chunk = await api.fileChunk(relPath, 0, info.stamp);
    return { lines: info.lines, text: chunk.text.split('\n')[0] };
  };
  const later = await ran('echo 2026-12-05 10:00:02 INFO later');
  const earlier = await ran('echo 2026-12-05 10:00:01 INFO earlier');
  const printed = await firstLine(later.path);
  record(
    'the output of a command is written to a file that the log view reads',
    later.code === 0 &&
      printed.lines === 1 &&
      printed.text === '2026-12-05 10:00:02 INFO later',
    `${later.path}: "${printed.text}", exit code ${later.code}`,
  );
  const spools = [later.path, earlier.path];
  const fullPaths = await Promise.all(
    spools.map(async (one) => (await api.syntaxOf(one, false)).path),
  );
  await api.syntaxAssociationsSet([
    ...(await api.syntaxAssociations()),
    ...fullPaths.map((pattern) => ({
      pattern,
      syntax: 'levels',
      force: false,
    })),
  ]);
  const merged = await firstLine(await api.logMerge(spools));
  record(
    'two logs are merged in the order of their times',
    merged.lines === 2 && merged.text.endsWith('10:00:01 INFO earlier'),
    `${merged.lines} lines, the first is "${merged.text}"`,
  );
  const packed = await ran(
    'echo packed | gzip -c > selfcheck.log.gz',
    spools[0].slice(0, spools[0].lastIndexOf('/') + 1),
  );
  if (packed.code === 0) {
    const folder = spools[0].slice(0, spools[0].lastIndexOf('/') + 1);
    const unpacked = await firstLine(
      await api.logUnpack(`${folder}selfcheck.log.gz`),
    );
    record(
      'a gzip file is unpacked into a file that the log view reads',
      unpacked.lines === 1 && unpacked.text === 'packed',
      `${unpacked.lines} line, "${unpacked.text}"`,
    );
  }

  await api.syntaxAssociationsSet(listed);
  app.toggleLog(path);
}

async function renderedTour(
  record: (name: string, ok: boolean, detail?: string) => void,
  skip: (name: string, detail: string) => void,
  shot: (name: string) => Promise<void>,
) {
  const first = async (ending: string) =>
    (await api.filesSearch(ending, 40).catch(() => [])).find((hit) =>
      hit.relPath.toLowerCase().endsWith(ending),
    )?.relPath;
  const picture = await first('.png');
  if (!picture) skip('an image file is shown as its picture', 'no .png file');
  else {
    await app.selectFile(picture);
    await app.setTab('source');
    const about = await until(
      () => (/\d+ × \d+ px/.test(text('.preview-about')) ? true : null),
      8000,
    );
    record(
      'an image file is shown as its picture',
      !!about,
      `${picture}: ${text('.preview-about') || text('.source-note')}`,
    );
    await shot('05-picture');
  }
  const page = await first('.html');
  if (!page) skip('an HTML file is shown as a page', 'no .html file');
  else {
    await app.openPreview(page);
    const frame = await until(
      () => document.querySelector<HTMLIFrameElement>('.preview-frame'),
      8000,
    );
    await sleep(800);
    record(
      'an HTML file is shown as a page, in a frame that runs no scripts',
      frame?.getAttribute('sandbox') === '',
      page,
    );
    await shot('06-page');
    app.togglePreview();
  }
  const markdown = await first('.md');
  if (!markdown) skip('a Markdown file is shown as a document', 'no .md file');
  else {
    await app.openPreview(markdown);
    const frame = await until(
      () => document.querySelector<HTMLIFrameElement>('.preview-frame.themed'),
      8000,
    );
    await sleep(800);
    const built = frame?.getAttribute('srcdoc') ?? '';
    record(
      'a Markdown file is shown as a document, in a frame that runs no scripts',
      frame?.getAttribute('sandbox') === '' && built.includes('<body>'),
      `${markdown}: ${built.length} characters${text('.source-note') && ' · ' + text('.source-note')}`,
    );
    await shot('07-markdown');
    app.togglePreview();
  }
}

// Checks that the file tree shows what git says about the workspace. Git is
// asked for the changed files. The row at the root of the tree that is, or
// that contains, the first changed file must then have the `data-git`
// attribute, which gives the row its colour. A workspace that is not inside
// a git repository, or that has no changes, skips the check.
async function gitTour(
  record: (name: string, ok: boolean, detail?: string) => void,
  skip: (name: string, detail: string) => void,
  shot: (name: string) => Promise<void>,
) {
  const name = 'the file tree shows what git says about a changed file';
  const entries = await api.gitStatus().catch(() => null);
  if (!entries) return skip(name, 'the folder is not inside a git repository');
  if (!entries.length) return skip(name, 'git reports no changes');
  await app.refreshGit();
  const top = entries[0].path.replace(/\/$/, '').split('/')[0];
  const row = await until(
    () =>
      Array.from(
        document.querySelectorAll<HTMLElement>('.tree .row[data-git]'),
      ).find((row) => row.querySelector('.name')?.textContent === top) ?? null,
    5000,
  );
  record(
    name,
    !!row,
    `${entries.length} changes; ${top}: ${row?.dataset.git ?? 'no mark'}`,
  );
  await shot('08-git');
}

// Shows the changes of a file of the workspace that git reports as modified.
//   - The diff view must show lines that were added or removed, for what is
//     not committed.
//   - In two columns it must have a column for each version.
//   - The parts of the changed lines that differ must be marked, and a
//     name of the committed version must be looked up (`diffLinesTour`).
//   - "Older" must then show the newest commit of the file, named by the
//     start of its hash.
// A workspace that is not inside a git repository, or that has no modified
// file, skips the check.
async function diffTour(
  record: (name: string, ok: boolean, detail?: string) => void,
  skip: (name: string, detail: string) => void,
  shot: (name: string) => Promise<void>,
) {
  const name = 'the changes of a modified file are shown';
  const entries = await api.gitStatus().catch(() => null);
  const modified = entries?.find((entry) => entry.status === 'modified');
  if (!modified) return skip(name, 'git reports no modified file');
  const split = app.diffSplit;
  app.diffSplit = false;
  await app.openDiff(modified.path);
  const changed = await until(
    () => document.querySelector('.diff-line.added, .diff-line.removed'),
    8000,
  );
  record(
    name,
    !!changed && text('.commit-button').includes('Uncommitted changes'),
    `${modified.path}: ${text('.diff-counts') || text('.source-note')}`,
  );
  await shot('09-diff');
  app.diffSplit = true;
  const columns = await until(
    () => (document.querySelectorAll('.diff-pane').length === 2 ? true : null),
    4000,
  );
  record('the changes are shown in two columns', !!columns);
  await sleep(300);
  await shot('09b-diff-split');
  await diffLinesTour(record, skip, shot);
  app.diffSplit = split;
  if (!diffs.hasOlder)
    skip('Older shows the commit before', 'the file has no commit');
  else {
    const commit = diffs.changes[diffs.index + 1].commit ?? '';
    diffs.older();
    const shown = await until(
      () => (text('.diff-what').includes(commit.slice(0, 7)) ? true : null),
      8000,
    );
    await until(() =>
      document.querySelector('.diff-panes:not(.reading) .diff-line')
        ? true
        : null,
    );
    record('Older shows the commit before', !!shown, text('.diff-what'));
    await shot('09c-diff-commit');
  }
  app.toggleDiff();
}

// Checks what the diff view shows inside its lines, while it has the
// changes that are not committed on screen in two columns.
//   - The parts of the changed lines that differ must be marked in the
//     page, when the core finds any. The report says how long the core
//     took to compare the two versions with those parts.
//   - A name of the old version, which is the file as the last commit has
//     it, must become the selected name, and its uses must be marked in
//     the left column. The tour takes the first name it finds on the old
//     lines of the first change and on the three lines around them. The
//     report says how long the lookup and the search for references took.
// A file that has no committed version skips both checks.
async function diffLinesTour(
  record: (name: string, ok: boolean, detail?: string) => void,
  skip: (name: string, detail: string) => void,
  shot: (name: string) => Promise<void>,
) {
  const wordsName = 'the parts of changed lines that differ are marked';
  const nameName = 'a name of the committed version is looked up';
  const sides = diffs.sides;
  const old = sides?.old ?? null;
  if (!sides || !old) {
    skip(wordsName, 'the file has no committed version');
    skip(nameName, 'the file has no committed version');
    return;
  }
  const wordsWere = app.diffWords;
  app.diffWords = true;
  const started = performance.now();
  const diff = await api.gitFileDiff(old, sides.new, false, true);
  const compared = Math.round(performance.now() - started);
  const oldParts = (diff.words?.old.length ?? 0) / 3;
  const newParts = (diff.words?.new.length ?? 0) / 3;
  const summary =
    `${diff.hunks.length} runs of changed lines, ${oldParts} old parts, ` +
    `${newParts} new parts, compared in ${compared} ms`;
  if (oldParts + newParts === 0) skip(wordsName, summary);
  else {
    const marked = await until(
      () => document.querySelector('.diff-line .diff-word'),
      4000,
    );
    record(wordsName, !!marked, summary);
  }
  await shot('09d-diff-words');
  app.diffWords = wordsWere;

  // The first name on the old lines around the first change.
  const first = diff.hunks[0];
  const oldLines = diff.oldText.split('\n');
  let found: { line: number; column: number; lookup: NavLookup } | null = null;
  let lookedUp = 0;
  if (first) {
    const from = Math.max(1, first.oldStart - 3);
    const to = Math.min(oldLines.length, first.oldStart + first.oldLines + 3);
    for (let line = from; line <= to && !found; line++) {
      for (const match of oldLines[line - 1].matchAll(/[A-Za-z_]\w{2,}/g)) {
        const asked = performance.now();
        const lookup = await api.navLookupVersion(old, line, match.index);
        lookedUp = Math.round(performance.now() - asked);
        if (!lookup) continue;
        found = { line, column: match.index, lookup };
        break;
      }
    }
  }
  if (!found) return skip(nameName, 'no name on the lines of the first change');
  await app.findReferencesIn(old, found.line, found.column);
  const searching = performance.now();
  const symbol = await until(() => {
    const now = app.symbol;
    return now?.search === 'done' ? now : null;
  }, 20000);
  const searched = Math.round(performance.now() - searching);
  const use = await until(
    () => document.querySelector('.diff-pane[data-column="old"] .diff-use'),
    4000,
  );
  const listed = !!document.querySelector('.inspector .symbol-panel');
  record(
    nameName,
    !!symbol && !!use && listed,
    `${found.lookup.name} on line ${found.line} of ${old.path}: ` +
      `basis ${found.lookup.basis}, ` +
      `${found.lookup.definitions.length} definitions in ${lookedUp} ms, ` +
      `${symbol?.references.length ?? 0} references in ${searched} ms`,
  );
  await shot('09e-diff-name');
  app.clearSymbol();
}

// Tries code navigation in the source view that is on screen.
//
// The tour looks through the names in the first lines of the file for one
// whose definition the core is certain of and that is defined somewhere
// else. It then does what a user does, with real pointer events at the place
// of that name: a click, which must select the name, open the panel with its
// references and mark its uses in the code, and a click with the key for
// "go to definition" held, which must show the line that defines the name.
// Back must then return to the file the tour started in.
//
// A file that has no such name, such as a text file, skips the checks.
async function navigationTour(
  record: (name: string, ok: boolean, detail?: string) => void,
  skip: (name: string, detail: string) => void,
  shot: (name: string) => Promise<void>,
) {
  type Found = { path: string; x: number; y: number; lookup: NavLookup };
  let asked = 0;
  // The first name in view of the file on screen that leads somewhere
  // else, with the point of the window it is at. Null when the first names
  // of the file lead nowhere.
  const nameOnScreen = async (): Promise<Found | null> => {
    const path = app.selected;
    const source = document.querySelector('.source') as HTMLElement | null;
    if (!path || !source) return null;
    source.scrollTop = 0;
    await sleep(300);
    const view = source.getBoundingClientRect();
    let tried = 0;
    for (const row of source.querySelectorAll('.source-line')) {
      const holder = row.querySelector('.source-text');
      const line = Number((row as HTMLElement).dataset.line);
      if (!holder) continue;
      const words = (holder.textContent ?? '').matchAll(/[A-Za-z_]\w{2,}/g);
      for (const word of words) {
        if (++tried > 150) return null;
        asked++;
        const lookup = await api.navLookup(path, line, word.index);
        const target = lookup?.definitions[0];
        if (!lookup?.certain || !target) continue;
        if (target.path === path && target.line === line) continue;
        // The point near the start of the word, if the word is in view.
        const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
        let before = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const length = (node as Text).data.length;
          if (word.index < before + length) {
            const range = new Range();
            range.setStart(node, word.index - before);
            range.setEnd(node, word.index - before + 1);
            const box = range.getBoundingClientRect();
            if (box.bottom < view.bottom && box.top > view.top)
              return {
                path,
                x: box.left + 2,
                y: box.top + box.height / 2,
                lookup,
              };
            break;
          }
          before += length;
        }
      }
    }
    return null;
  };

  // The file on screen is tried first. It may be a text file, so a few
  // files that define something are tried after it. They are found by
  // asking for definitions with an "e" in their name, which nearly every
  // workspace has.
  let found = await nameOnScreen();
  if (!found) {
    const defined = await api.navSymbols('e', 60).catch(() => []);
    const others = [...new Set(defined.map((hit) => hit.path))].slice(0, 6);
    for (const other of others) {
      await app.selectFile(other);
      await app.setTab('source');
      await until(() => document.querySelector('.source-line'));
      found = await nameOnScreen();
      if (found) break;
    }
  }
  if (!found) {
    skip(
      'navigation: a name that leads to a definition',
      `none among the ${asked} names that were tried`,
    );
    return;
  }
  const source = document.querySelector('.source') as HTMLElement;
  const { path, x, y, lookup } = found;
  const target = lookup.definitions[0];
  const mac = app.info?.platform === 'macos';
  // A click at the place of the name, with the key for "go to definition"
  // held when `follow` is true.
  const click = (follow: boolean) => {
    const at = document.elementFromPoint(x, y) ?? source;
    for (const type of ['mousedown', 'mouseup', 'click'])
      at.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          clientX: x,
          clientY: y,
          button: 0,
          detail: 1,
          metaKey: follow && mac,
          ctrlKey: follow && !mac,
        }),
      );
  };

  click(false);
  const selected = await until(() =>
    app.symbol?.lookup.name === lookup.name
      ? document.querySelector('.symbol-panel')
      : null,
  );
  record(
    'navigation: a click on a name selects it and opens its panel',
    !!selected,
    `${lookup.name} at ${path}:${lookup.line}`,
  );
  await until(() => app.symbol?.search === 'done');
  record(
    'navigation: the references of the selected name are listed',
    (app.symbol?.references.length ?? 0) > 0 &&
      !!document.querySelector('.symbol-panel .ref-row'),
    `${app.symbol?.references.length ?? 0} references`,
  );
  await sleep(200);
  const marked =
    typeof Highlight !== 'undefined' && 'highlights' in CSS
      ? (CSS.highlights.get('nav-use')?.size ?? 0)
      : null;
  if (marked === null)
    skip(
      'navigation: the uses of the selected name are marked',
      'this webview cannot highlight ranges of text',
    );
  else
    record(
      'navigation: the uses of the selected name are marked',
      marked > 0,
      `${marked} marks`,
    );
  // The click also asks git for the last change of the clicked line. A file
  // that git does not track has none, and the check is skipped for it.
  const lastChange = await api.gitBlame(path, lookup.line).catch(() => null);
  if (!lastChange)
    skip(
      'navigation: the last change of the clicked line is shown',
      'git knows nothing about this line',
    );
  else {
    const shown = await until(() => text('.source-blame') || null, 5000);
    record(
      'navigation: the last change of the clicked line is shown',
      !!shown,
      shown ?? 'no text after the line',
    );
  }
  await shot('04-source-name');

  click(true);
  const arrived = await until(() =>
    app.selected === target.path && app.sourceLine === target.line
      ? document.querySelector('.source-line.ref')
      : null,
  );
  record(
    'navigation: a click with the key held goes to the definition',
    !!arrived && text('.source-line.ref .source-num') === String(target.line),
    `${target.path}:${target.line}`,
  );
  await sleep(300);
  await shot('04b-source-definition');

  if (target.path !== path) {
    await app.goBack();
    record(
      'navigation: Back returns to the file the name was followed from',
      !!(await until(() => app.selected === path && app.tab === 'source')),
    );
  }
  app.clearSymbol();
  await until(() => !document.querySelector('.symbol-panel'));
}

// Runs one Visualise job on `file` and checks what the app shows for it: the
// job's steps, the result of its checks, the visual in its frame and the
// inspector beside it.
//
// With `cancelAfter` set, the job is cancelled after that many seconds instead,
// and the tour checks that it stops within five seconds and leaves no version
// behind.
async function visualiseTour(
  file: string,
  instructions: string,
  cancelAfter: number | null,
  record: (name: string, ok: boolean, detail?: string) => void,
  shot: (name: string) => Promise<void>,
) {
  await until(() => app.agentsLoaded, 30000);
  record(
    'an agent is available to run the job',
    !!app.activeAgent,
    app.activeAgent
      ? `${app.activeAgent.name} ${app.activeAgent.version ?? ''}`
      : app.agents.map((a) => a.note).join(' | '),
  );
  if (!app.activeAgent) return;
  await app.selectFile(file);
  await app.setTab('visual');
  await app.startJob({ kind: 'visualise', subject: [file], instructions });
  const began = performance.now();
  await sleep(1500);
  await shot('10-job-running');
  if (cancelAfter != null) {
    await sleep(cancelAfter * 1000);
    const versionsBefore = app.visualArtifact?.versions.length ?? 0;
    record(
      'cancel: the agent was still working when the job was cancelled',
      app.job?.status === 'running',
      `phase: ${app.job?.phase}, ${app.job?.log.length} log lines`,
    );
    const asked = performance.now();
    await app.cancelJob();
    const stopped = await until(
      () => (app.job && app.job.status !== 'running' ? app.job : null),
      20000,
    );
    const took = Math.round(performance.now() - asked);
    record(
      'cancel: the job stops within five seconds',
      stopped?.status === 'cancelled' && took <= 5000,
      `status: ${stopped?.status}, after ${took} ms`,
    );
    await app.reloadArtifacts();
    record(
      'cancel: no version is added',
      (app.visualArtifact?.versions.length ?? 0) === versionsBefore,
    );
    await shot('11-job-cancelled');
    return;
  }
  // A real agent takes minutes. The job itself gives up on an agent that goes
  // silent.
  const ended = await until(
    () => (app.job && app.job.status !== 'running' ? app.job : null),
    25 * 60 * 1000,
  );
  const seconds = Math.round((performance.now() - began) / 1000);
  const job = app.job;
  await shot('11-job-ended');
  record(
    'the job ends by itself',
    !!ended,
    `status: ${job?.status}, after ${seconds} s`,
  );
  if (!job) return;
  record(
    "the write guard found no change outside the app's folder",
    job.violations.length === 0,
    job.violations.map((v) => v.path).join(', '),
  );
  record(
    'the job produced a version',
    job.status === 'done' && !!job.result,
    job.error ? `${job.error.code}: ${job.error.message}` : undefined,
  );
  const lastLines = job.log
    .slice(-6)
    .map((l) => l.text)
    .join(' | ');
  if (job.status !== 'done' || !job.result) {
    record('the job log', false, lastLines);
    return;
  }
  record(
    'the result passed its checks',
    job.result.passed,
    `${job.result.errors} error(s), ${job.result.warnings} warning(s), ${job.fixRound} fix round(s), cost ${job.usage?.costUsd ?? 'unknown'}, ${seconds} s`,
  );
  const issues = (job.report?.issues ?? [])
    .filter((i) => i.severity === 'error')
    .slice(0, 5)
    .map(
      (i) => `${i.check}: ${i.message ?? i.hint ?? ''} ${i.a?.selector ?? ''}`,
    );
  if (issues.length) record('remaining problems', false, issues.join(' | '));

  await until(() => document.querySelector('.inspector'), 15000);
  record(
    'the visual is shown with the inspector beside it',
    !!document.querySelector('.inspector') &&
      !!document.querySelector('.canvas iframe'),
  );
  record(
    'the file has a badge in the tree and an entry in the library',
    !!document.querySelector('.row.selected .badge') &&
      !!document.querySelector('.lib-item'),
  );
  const nodes = app.detail?.definition?.nodes ?? [];
  record(
    'the visual declares clickable parts with code references',
    nodes.length > 0 && nodes.some((n) => (n.refs?.length ?? 0) > 0),
    `${nodes.length} nodes`,
  );
  await sleep(2500);
  app.dockOpen = false;
  await tick();
  await sleep(400);
  await shot('12-visual');
  if (nodes.length) {
    app.selectedNode = nodes[0].id;
    app.frameSend?.({ cj: 'select', nodeId: nodes[0].id });
    await tick();
    await sleep(600);
    await shot('13-visual-selected');
  }

  // Reopening the workspace shows the saved visual from disk, without any
  // agent.
  const root = app.workspace!.root;
  await app.closeWorkspace();
  await app.openWorkspace(root);
  const reopened = performance.now();
  await app.selectFile(file);
  const back = await until(
    () => (app.detail && document.querySelector('.inspector') ? true : null),
    5000,
  );
  record(
    'reopening the workspace shows the saved visual at once',
    !!back && app.job === null,
    `${Math.round(performance.now() - reopened)} ms, ${app.artifacts.length} artifact(s)`,
  );

  // Editing the source file marks the visual stale, and nothing is regenerated.
  const versionsBefore = app.currentArtifact?.versions.length ?? 0;
  const edited = performance.now();
  await invoke('selfcheck_edit_file', { relPath: file });
  const stale = await until(
    () => (app.currentArtifact?.stale ? true : null),
    5000,
  );
  const took = Math.round(performance.now() - edited);
  record(
    'editing the source marks the visual stale within two seconds',
    !!stale && took <= 2000,
    `${took} ms`,
  );
  await sleep(500);
  record(
    'a stale visual is not regenerated by itself',
    app.job === null &&
      (app.currentArtifact?.versions.length ?? 0) === versionsBefore,
  );
  await tick();
  await shot('14-stale');
}

// Waits for the running job to end and records how it went. Returns true when
// it made a version.
async function recordJob(
  label: string,
  began: number,
  record: (name: string, ok: boolean, detail?: string) => void,
): Promise<boolean> {
  // A real agent takes minutes. The job itself gives up on an agent that goes
  // silent.
  const ended = await until(
    () => (app.job && app.job.status !== 'running' ? app.job : null),
    40 * 60 * 1000,
  );
  const seconds = Math.round((performance.now() - began) / 1000);
  const job = app.job;
  record(
    `${label}: the job ends by itself`,
    !!ended,
    `status: ${job?.status}, after ${seconds} s`,
  );
  if (!job) return false;
  record(
    `${label}: the write guard found no change the agent must not make`,
    job.violations.length === 0,
    job.violations.map((v) => v.path).join(', '),
  );
  record(
    `${label}: the job produced a version`,
    job.status === 'done' && !!job.result,
    job.error ? `${job.error.code}: ${job.error.message}` : undefined,
  );
  if (job.status !== 'done' || !job.result) {
    record(
      `${label}: the job log`,
      false,
      job.log
        .slice(-6)
        .map((l) => l.text)
        .join(' | '),
    );
    return false;
  }
  record(
    `${label}: the result passed its checks`,
    job.result.passed,
    `${job.result.errors} error(s), ${job.result.warnings} warning(s), ${job.fixRound} fix round(s), cost ${job.usage?.costUsd ?? 'unknown'}, ${seconds} s`,
  );
  const issues = (job.report?.issues ?? [])
    .filter((i) => i.severity === 'error')
    .slice(0, 6)
    .map(
      (i) =>
        `${i.check}${i.scene ? ' @' + i.scene : ''}: ${i.message ?? i.hint ?? ''} ${i.a?.selector ?? ''}`,
    );
  if (issues.length)
    record(`${label}: remaining problems`, false, issues.join(' | '));
  return true;
}

// Runs one Animate job on `file` and checks what the app shows for it: the
// suggested companions, the outline while the film is made, and the film with
// its chapters. Then, when `feedback` is given, sends it about a moment of the
// film and checks that a second version is made from the first.
async function animateTour(
  file: string,
  instructions: string,
  feedback: string | null,
  lengthSeconds: number,
  record: (name: string, ok: boolean, detail?: string) => void,
  shot: (name: string) => Promise<void>,
) {
  await until(() => app.agentsLoaded, 30000);
  record(
    'film: an agent is available to run the job',
    !!app.activeAgent,
    app.activeAgent
      ? `${app.activeAgent.name} ${app.activeAgent.version ?? ''}`
      : app.agents.map((a) => a.note).join(' | '),
  );
  if (!app.activeAgent) return;
  await app.selectFile(file);
  await app.setTab('film');
  const suggested = await invoke<
    { path: string; why: string; score: number }[]
  >('companions_suggest', { relPath: file });
  record(
    'film: companion files are suggested',
    suggested.length > 0,
    suggested.map((s) => `${s.path} (${s.why})`).join(' | '),
  );
  const companions = suggested
    .filter((s) => s.score >= 8)
    .slice(0, 6)
    .map((s) => s.path);

  let began = performance.now();
  await app.startJob({
    kind: 'animate',
    subject: [file],
    companions,
    instructions,
    lengthSeconds,
  });
  const outline = await until(
    () => app.job?.outline ?? (app.job?.status !== 'running' ? false : null),
    30 * 60 * 1000,
  );
  if (outline) {
    await tick();
    await sleep(400);
    await shot('20-outline');
  }
  // A recorded session writes all its files at once, so its outline arrives as
  // the turn ends. A real agent writes the outline minutes before it finishes.
  record(
    'film: the outline is shown in the job panel',
    !!outline,
    outline
      ? `${app.job?.status === 'running' ? 'while the agent was still working' : 'as the agent finished'}: ${outline.chapters.map((c) => c.title).join(' | ')}`
      : 'no outline arrived',
  );
  if (!(await recordJob('film', began, record))) {
    await shot('21-film-job-ended');
    return;
  }

  await until(() => document.querySelector('.player:not(.waiting)'), 20000);
  const chapters = app.detail?.manifest.chapters ?? [];
  record(
    'film: the film is shown with its chapters',
    !!document.querySelector('.player:not(.waiting)') && chapters.length >= 2,
    `${chapters.length} chapters, ${Math.round(app.detail?.manifest.durationSec ?? 0)} s: ${chapters.map((c) => c.name).join(' | ')}`,
  );
  // The film is served by the app's own URL scheme into a frame that may
  // only run scripts, and the bar below the film controls it by messages.
  const frame = document.querySelector<HTMLIFrameElement>('.canvas iframe');
  record(
    'film: the artifact frame allows scripts and nothing else',
    frame?.getAttribute('sandbox') === 'allow-scripts',
    frame?.getAttribute('sandbox') ?? 'no frame',
  );
  record(
    "film: the artifact frame is served by the app's own scheme",
    /^(codjiva:|http:\/\/codjiva\.localhost)/.test(frame?.src ?? ''),
    frame?.src,
  );
  // A film advances once per drawn frame, so it cannot play in a window that
  // is hidden behind others. The check is left out then.
  if (document.visibilityState === 'visible') {
    document.querySelector<HTMLButtonElement>('.player .ibtn')?.click();
    const moved = await until(
      () =>
        !text('.player .time').startsWith('0:00')
          ? text('.player .time')
          : null,
      8000,
    );
    record(
      'film: the film plays when asked through the host bar',
      !!moved,
      text('.player .time'),
    );
    document.querySelector<HTMLButtonElement>('.player .ibtn')?.click();
  }
  app.dockOpen = false;
  await tick();
  // One picture from the middle of every chapter, where its bubbles and motion
  // are.
  for (const [i, chapter] of chapters.entries()) {
    app.frameSend?.({ cj: 'seek', t: chapter.start + chapter.dur * 0.55 });
    await sleep(900);
    await shot(`22-film-chapter-${i + 1}`);
  }

  if (!feedback || chapters.length < 2) return;
  const at = chapters[1].start + chapters[1].dur * 0.55;
  app.frameSend?.({ cj: 'seek', t: at });
  await until(
    () => (app.filmMoment && Math.abs(app.filmMoment.t - at) < 1 ? true : null),
    5000,
  );
  began = performance.now();
  await app.sendFeedback(feedback);
  record(
    'feedback: the request names the moment the user was at',
    app.job?.request.feedback?.scene === chapters[1].id &&
      app.job.request.feedback.time != null,
    JSON.stringify({ ...app.job?.request.feedback, text: undefined }),
  );
  if (!(await recordJob('feedback', began, record))) return;
  await until(() => (app.detail?.manifest.version === 2 ? true : null), 15000);
  record(
    'feedback: a second version is shown, made from the first',
    app.detail?.manifest.version === 2 &&
      app.detail.manifest.parent === 1 &&
      app.detail.manifest.feedback === feedback,
    `version ${app.detail?.manifest.version}, parent ${app.detail?.manifest.parent}`,
  );
  app.dockOpen = false;
  await until(() => document.querySelector('.player:not(.waiting)'), 20000);
  app.frameSend?.({ cj: 'seek', t: at });
  await sleep(900);
  await shot('23-film-after-feedback');
}

// Joins the visuals of `files` into a still pipeline and checks what the app
// shows for it: the joins it proposes, the job, and the pipeline with its parts
// and joins in the inspector.
async function composeTour(
  files: string[],
  instructions: string,
  film: boolean,
  lengthSeconds: number,
  record: (name: string, ok: boolean, detail?: string) => void,
  shot: (name: string) => Promise<void>,
) {
  await until(() => app.agentsLoaded, 30000);
  await app.reloadArtifacts();
  const ids = files
    .map(
      (file) =>
        app.artifacts.find(
          (a) => a.kind === 'visual' && a.subject[0] === file && !a.scope,
        )?.id,
    )
    .filter((id): id is string => !!id);
  record(
    'pipeline: every file has a visual to join',
    ids.length === files.length && ids.length >= 2,
    `${ids.length} of ${files.length}: ${ids.join(', ')}`,
  );
  if (ids.length < 2 || !app.activeAgent) return;
  const proposal = await invoke<{
    parts: { title: string; ports: { id: string; symbol: string }[] }[];
    joins: any[];
  }>('compose_propose', { artifactIds: ids });
  record(
    'pipeline: the app proposes a join between the artifacts',
    proposal.joins.length > 0,
    proposal.joins
      .map((j) => `${j.fromPort} → ${j.toPort} (${j.strength}: ${j.reason})`)
      .join(' | ') ||
      proposal.parts
        .map((p) => `${p.title}: ${p.ports.map((x) => x.id).join(', ')}`)
        .join(' | '),
  );
  if (!proposal.joins.length) return;

  const began = performance.now();
  await app.startJob(
    {
      kind: 'compose',
      subject: [],
      parts: ids,
      joins: proposal.joins,
      film,
      lengthSeconds,
      instructions,
    },
    'pipeline',
  );
  await sleep(1500);
  await shot('30-compose-running');
  if (!(await recordJob('pipeline', began, record))) {
    await shot('31-compose-ended');
    return;
  }
  await until(
    () =>
      app.selectedPipelineId && app.detail?.manifest.kind === 'pipeline'
        ? true
        : null,
    15000,
  );
  const manifest = app.detail?.manifest;
  record(
    'pipeline: it opens with its parts and joins listed',
    manifest?.kind === 'pipeline' &&
      (manifest.parts?.length ?? 0) === ids.length &&
      (manifest.joins?.length ?? 0) > 0,
    `${manifest?.title}: parts ${manifest?.parts?.map((p) => p.key).join(', ')}; joins ${manifest?.joins?.map((j) => j.symbol).join(', ')}`,
  );
  app.dockOpen = false;
  if (film) {
    // A pipeline film: it must play, with chapters, and is pictured once per
    // chapter.
    await until(() => document.querySelector('.player:not(.waiting)'), 20000);
    const chapters = manifest?.chapters ?? [];
    record(
      'pipeline: the film is shown with its chapters',
      manifest?.form === 'film' && chapters.length >= 2,
      `${chapters.length} chapters, ${Math.round(manifest?.durationSec ?? 0)} s: ${chapters.map((c) => c.name).join(' | ')}`,
    );
    await tick();
    for (const [i, chapter] of chapters.entries()) {
      app.frameSend?.({ cj: 'seek', t: chapter.start + chapter.dur * 0.55 });
      await sleep(900);
      await shot(`34-pipeline-film-chapter-${i + 1}`);
    }
    return;
  }
  const nodes = app.detail?.definition?.nodes ?? [];
  record(
    'pipeline: each part and each join can be clicked',
    nodes.length >= ids.length + 1,
    `${nodes.length} nodes: ${nodes.map((n) => n.label).join(' | ')}`,
  );
  await tick();
  await sleep(2500);
  await shot('32-pipeline');
  app.frameSend?.({ cj: 'zoom', factor: 2.2 });
  await sleep(900);
  await shot('33-pipeline-zoomed');
}

// What the environment asked the tour to do, as the `selfcheck_config` command
// reports it.
type SelfCheckConfig = {
  workspace: string | null;
  visualise: string | null;
  instructions: string | null;
  animate: string | null;
  feedback: string | null;
  cancelAfter: number | null;
  compose: string[];
  composeFilm: boolean;
  length: number | null;
  large: string | null;
  copy: boolean;
  grow: boolean;
  edit: boolean;
  storm: boolean;
  terminal: boolean;
  lsp: string | null;
  windows: string | null;
  memory: boolean;
};

// Measures how long the app takes to answer, from the moment it is
// started until `stop` is called.
//   - `answer` is the longest time a command that does no work took to
//     come back. The core runs that command on the thread that also draws
//     the window and reads the mouse and the keys, so a long time means
//     the window did not react for that long.
//   - `pause` is the longest time the page itself did not run while it
//     was shown, read from a timer that is due every PROBE_EVERY
//     milliseconds.
// `read` gives both so far, with the share of the time the page was shown,
// and starts measuring anew.
const PROBE_EVERY = 25;
function answerProbe() {
  let answer = 0;
  let pause = 0;
  let running = true;
  // True when the page was not shown at the last tick of the timer.
  let hidden = document.visibilityState !== 'visible';
  // How many times the timer has fired, and how many of those times the
  // page was shown.
  let ticks = 0;
  let shownTicks = 0;
  let ticked = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    // The web engine runs the timers of a page it does not show much less
    // often, so a pause is counted only while the page is shown.
    if (document.visibilityState === 'visible' && !hidden)
      pause = Math.max(pause, now - ticked - PROBE_EVERY);
    hidden = document.visibilityState !== 'visible';
    ticks++;
    if (!hidden) shownTicks++;
    ticked = now;
  }, PROBE_EVERY);
  const asking = (async () => {
    while (running) {
      const asked = performance.now();
      await api.appInfo();
      answer = Math.max(answer, performance.now() - asked);
      await sleep(PROBE_EVERY);
    }
  })();
  const read = () => {
    const found = {
      answer: Math.round(answer),
      pause: Math.round(pause),
      // The share of the time the page was shown, in percent.
      shown: ticks ? Math.round((100 * shownTicks) / ticks) : 0,
    };
    answer = 0;
    pause = 0;
    ticks = 0;
    shownTicks = 0;
    return found;
  };
  return {
    read,
    stop: async () => {
      running = false;
      clearInterval(timer);
      await asking;
      return read();
    },
  };
}

// The longest the app may take to answer during `stormTour`, in
// milliseconds.
const STORM_ANSWER_LIMIT = 1000;

// The shell command that changes every file under `src/` of the folder it
// runs in, as a checkout of another branch does.
const STORM_COMMAND = `for f in src/*/*; do echo '// changed' >> "$f"; done`;

// The tour for a workspace in which every file has a film (`config.storm`).
// `probe` has been measuring since before the folder was opened.
//
// The tour selects one file, has a command add a line to every file under
// `src/`, and waits until the film of the selected file is shown as stale.
// It records how long the app took to answer while the folder opened and
// while the files changed, and that only the film of the selected file was
// checked.
//
// `large` is a file of more than 2 MiB that is not under `src/`, or null.
// With it, the tour first types into that file in the source view and
// does not save it. After the files changed, it checks that the typed
// text is still there, and then drops it, so that the app can quit.
async function stormTour(
  probe: ReturnType<typeof answerProbe>,
  record: (name: string, ok: boolean, detail?: string) => void,
  large: string | null,
) {
  await until(() => app.artifacts.length > 0, 120000);
  await sleep(1000);
  const opened = probe.read();
  record(
    'the app keeps answering while a folder with many films opens',
    opened.answer < STORM_ANSWER_LIMIT && opened.pause < STORM_ANSWER_LIMIT,
    `${app.artifacts.length} films, longest answer ${opened.answer} ms, ` +
      `longest pause of the page ${opened.pause} ms, ` +
      `the page was shown ${opened.shown}% of the time`,
  );

  let largeBefore = '';
  if (large) {
    await app.selectFile(large);
    await app.setTab('source');
    largeBefore = (await until(() => largeView.codeOf(2) || null)) ?? '';
    const field = largeBefore ? await clickLargeLine(2) : null;
    if (field) typeIntoField(field, TYPED_BY_TOUR);
    await sleep(300);
    record(
      'the large file has a change that is not saved before the files change',
      !!edits.large(large)?.dirty &&
        largeView.codeOf(2) === largeBefore + TYPED_BY_TOUR,
      `${edits.large(large)?.count} lines`,
    );
  }

  const film = app.artifacts.find((one) => one.subject[0]?.startsWith('src/'));
  if (!film) return record('the folder has a film of a file under src/', false);
  const file = film.subject[0];
  const filmNow = () => app.artifacts.find((one) => one.id === film.id);
  await app.selectFile(file);
  await sleep(1500);
  record(
    'the film of the selected file is not stale before the files change',
    filmNow()?.stale === false,
    file,
  );
  probe.read();

  const began = performance.now();
  const output = await api.logCommandStart(STORM_COMMAND, '');
  // The command has ended when the core says it is not running.
  let ended = false;
  while (!ended && performance.now() - began < 120000) {
    await sleep(200);
    ended = !(await api.logCommandStatus(output))?.running;
  }
  const changed = Math.round(performance.now() - began);
  const stale = await until(() => filmNow()?.stale, 20000);
  const marked = Math.round(performance.now() - began);
  record(
    'the film of the selected file is shown as stale after every file changed',
    ended && !!stale,
    `the files had changed after ${changed} ms, the film was stale after ${marked} ms`,
  );
  // The reports of the changes keep arriving for a moment after the last
  // file was written, and git is asked for the changed files after that.
  await sleep(15000);
  const during = await probe.stop();
  record(
    'the app keeps answering while every file changes',
    during.answer < STORM_ANSWER_LIMIT && during.pause < STORM_ANSWER_LIMIT,
    `longest answer ${during.answer} ms, longest pause of the page ` +
      `${during.pause} ms, the page was shown ${during.shown}% of the time, ` +
      `git reports ${app.gitEntries.length} changed files`,
  );
  const checked = app.artifacts.filter((one) => one.stale).length;
  record(
    'only the films on screen were checked for being stale',
    checked >= 1 && checked <= 3,
    `${checked} of ${app.artifacts.length} films are shown as stale`,
  );

  if (large) {
    await app.selectFile(large);
    await app.setTab('source');
    const kept = await until(
      () => largeView.codeOf(2) === largeBefore + TYPED_BY_TOUR || null,
    );
    record(
      'the change of the large file that is not saved is still there after every file changed',
      !!kept && !!edits.large(large)?.dirty && !edits.large(large)?.diskChanged,
      largeView.codeOf(2).slice(-60),
    );
    edits.close(large);
  }
}

// The tour of the language server (`config.lsp`), for a workspace whose
// language has a language server installed on this computer. `file` is a
// source file of that workspace, and `probe` has been measuring since
// before the folder was opened.
//
// What the tour does, in this order.
//   - It shows the source of `file` and waits until the app has found a
//     server for it, the server has read the project and it has been
//     ready for a second.
//   - It looks for a name the file declares and uses on a later line. At
//     that use it asks the server what the name is and what can be typed
//     after its first two letters, and has the core look the name up and
//     search for its references, which asks the server first.
//   - With `storm` true, it has a command add a line to every file of
//     the workspace that has the ending of `file`, and waits until the
//     source view shows that line in `file`. It records how long the
//     window took to answer while the files changed. This changes the
//     files.
//   - It types TYPED_MISTAKE at the end of the last line, one character
//     at a time, as a user does, and waits until the server reports
//     something on that line and the view underlines it. After the step
//     before, this also shows that the server has the text the file has
//     on disk now.
//   - It drops the typed text without saving, so that the app can quit.
// The details of the checks say how long each step took. The last check
// is how long the window took to answer in all that time. The limit for
// that is the one of `stormTour`.
const TYPED_MISTAKE = ' notDefinedAnywhere';
// The line the tour adds to every file when `storm` is true: a comment in
// the language of the file.
const ADDED_BY_TOUR = 'added by the self-check';
async function lspTour(
  file: string,
  probe: ReturnType<typeof answerProbe>,
  record: (name: string, ok: boolean, detail?: string) => void,
  shot: (name: string) => Promise<void>,
  storm: boolean,
) {
  const since = (began: number) =>
    `${Math.round(performance.now() - began)} ms`;
  await app.selectFile(file);
  await app.setTab('source');
  const shown = await until(() =>
    document.querySelector<HTMLElement>('.source-line[data-line="1"]'),
  );
  if (!shown) return record('the source of the file is shown', false, file);

  const began = performance.now();
  const found = await until(() => {
    const server = lsp.serverOf(file);
    return server && server.phase !== 'detecting' ? server : null;
  }, 60000);
  const installed = !!found && found.phase !== 'missing';
  let foundDetail = 'the app did not finish looking';
  if (found)
    foundDetail = `${found.label}: ${found.server ?? 'none'} ${found.version ?? ''}, after ${since(began)}`;
  record('a language server is found for the file', installed, foundDetail);
  if (!installed) return;
  const ready = await until(
    () => lsp.serverOf(file)?.phase === 'ready',
    180000,
  );
  const state = lsp.serverOf(file);
  record(
    'the server has read the project',
    !!ready,
    `${state?.phase} ${state?.detail ?? ''}, ${since(began)} after the file was shown`,
  );
  if (!ready) return;
  // A server can start more work right after it has read the project,
  // such as building its index, and says that it is not ready while that
  // runs. The core asks a server where a name is defined only while it
  // is ready. So the tour goes on when the server has been ready for a
  // whole second.
  let readySince = performance.now();
  await until(() => {
    if (lsp.serverOf(file)?.phase !== 'ready') readySince = performance.now();
    return performance.now() - readySince > 1000;
  }, 120000);
  record(
    'the server stays ready',
    lsp.serverOf(file)?.phase === 'ready',
    `${since(began)} after the file was shown`,
  );

  // A name the file declares and uses again on a later line.
  const content = await api.fileRead(file);
  const lines = content.text.split('\n');
  // The words that stand in front of a declared name in the languages
  // that have a language server.
  const starts =
    'func|fn|def|function|class|struct|type|const|let|var|int|void';
  const declared = new RegExp(`\\b(?:${starts})\\s+([A-Za-z_]\\w{3,})`);
  let use: { name: string; line: number; column: number } | null = null;
  for (let at = 0; at < lines.length && !use; at++) {
    const name = lines[at].match(declared)?.[1];
    if (!name) continue;
    const word = new RegExp(`\\b${name}\\b`);
    for (let later = at + 1; later < lines.length; later++) {
      const column = lines[later].search(word);
      if (column < 0) continue;
      use = { name, line: later + 1, column };
      break;
    }
  }
  if (!use) {
    record(
      'the file declares a name and uses it on a later line',
      false,
      `${lines.length} lines`,
    );
  } else {
    const where = `${use.name} at ${use.line}:${use.column}`;
    let asked = performance.now();
    const hover = await lsp.hover(file, use.line, use.column).catch(() => null);
    record(
      'the server says what a name is',
      !!hover?.text,
      `${where}, ${since(asked)}: ${hover?.text.slice(0, 100).replace(/\s+/g, ' ') ?? 'nothing'}`,
    );
    asked = performance.now();
    const fits = await lsp
      .completion(file, use.line, use.column + 2, use.name.slice(0, 2), null)
      .catch(() => null);
    record(
      'the server says what can be typed after the first letters of a name',
      !!fits?.items.length,
      `${fits?.items.length ?? 0} entries, ${since(asked)}: ${fits?.items
        .slice(0, 4)
        .map((item) => item.label)
        .join(', ')}`,
    );
    asked = performance.now();
    const lookup = await api
      .navLookup(file, use.line, use.column)
      .catch(() => null);
    record(
      'a lookup of the name is answered by the server',
      lookup?.basis === 'server' || lookup?.basis === 'scope',
      `${where}, ${since(asked)}: basis ${lookup?.basis}, ${lookup?.definitions.length ?? 0} definitions`,
    );
    // The reports of the search can arrive a moment after the command
    // itself has answered.
    asked = performance.now();
    let done: { total: number; server: boolean } | null = null;
    await api
      .navReferences(file, use.line, use.column, (event) => {
        if (event.type === 'done') done = event;
      })
      .catch(() => {});
    const outcome = await until(() => done, 5000);
    let referencesDetail = 'the search did not end';
    if (outcome) {
      const from = outcome.server ? 'the server' : 'the search of the app';
      referencesDetail = `${outcome.total} references, from ${from}, ${since(asked)}`;
    }
    record(
      'the references of the name are found',
      !!outcome && outcome.total > 0,
      referencesDetail,
    );
  }

  if (storm) {
    probe.read();
    const ending = file.slice(file.lastIndexOf('.') + 1);
    const comment = `${ending === 'py' ? '#' : '//'} ${ADDED_BY_TOUR}`;
    const lastText = () => {
      const all = document.querySelectorAll('.source-line .source-text');
      return all[all.length - 1]?.textContent ?? '';
    };
    const stormBegan = performance.now();
    const output = await api.logCommandStart(
      `find . -type f -name '*.${ending}' -not -path './.*' ` +
        `-not -path '*/node_modules/*' -not -path './target/*' | ` +
        `while read f; do echo '${comment}' >> "$f"; done`,
      '',
    );
    // The command has ended when the core says it is not running.
    let ended = false;
    while (!ended && performance.now() - stormBegan < 120000) {
      await sleep(200);
      ended = !(await api.logCommandStatus(output))?.running;
    }
    const changed = since(stormBegan);
    const drawn = await until(() => lastText() === comment, 30000);
    record(
      'the source view shows the file as it is on disk after every file changed',
      ended && !!drawn,
      `the files had changed after ${changed}, the view showed the new line after ${since(stormBegan)}`,
    );
    // The reports of the changes keep arriving for a moment after the
    // last file was written, and the server reads the files again.
    await sleep(15000);
    const during = probe.read();
    record(
      'the app keeps answering while every file changes and the language server is running',
      during.answer < STORM_ANSWER_LIMIT && during.pause < STORM_ANSWER_LIMIT,
      `longest answer ${during.answer} ms, longest pause of the page ${during.pause} ms, ` +
        `the page was shown ${during.shown}% of the time, server: ${lsp.serverOf(file)?.phase}`,
    );
  }

  // Typing, as a user does: a click behind the end of the last line, then
  // one `input` event of the text field for each character. The last
  // line of the file is in the page when the file is short. A longer file
  // is typed into at the last line that is in the page.
  // With `storm` true, the last line is the comment the tour added, and
  // text typed into a comment is no mistake. The line above it is typed
  // into then.
  const rows = document.querySelectorAll<HTMLElement>('.source-line');
  let fromEnd = 1;
  if (storm) fromEnd = 2;
  const row = rows[rows.length - fromEnd];
  const number = Number(row?.dataset.line);
  const code = row?.querySelector('.source-text');
  if (!row || !code) return record('a line of the file is in the page', false);
  const before = lsp.marksIn(file, number, number).length;
  const box = code.getBoundingClientRect();
  const at = {
    bubbles: true,
    cancelable: true,
    button: 0,
    detail: 1,
    clientX: box.right + 6,
    clientY: box.top + box.height / 2,
  };
  window.getSelection()?.removeAllRanges();
  for (const kind of ['mousedown', 'mouseup', 'click'])
    row.dispatchEvent(new MouseEvent(kind, at));
  const field = await until(
    () => document.querySelector<HTMLTextAreaElement>('.source-field'),
    5000,
  );
  if (!field) return record('a click in the code starts typing', false);
  let slowestKey = 0;
  for (const character of TYPED_MISTAKE) {
    field.value += character;
    field.setSelectionRange(field.value.length, field.value.length);
    const keyBegan = performance.now();
    field.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: character,
      }),
    );
    slowestKey = Math.max(slowestKey, performance.now() - keyBegan);
    await sleep(40);
  }
  const typed = performance.now();
  // The server may report the letters typed so far while the tour is
  // still typing. The check waits for a report about the whole word.
  const reported = await until(() => {
    const marks = lsp
      .marksIn(file, number, number)
      .filter((mark) => mark.line === number);
    return marks.length > before ? marks : null;
  }, 30000);
  let reportedDetail = `nothing on line ${number} within 30 s`;
  if (reported) {
    const first = reported[0];
    reportedDetail = `line ${number}, ${since(typed)} after the last key: ${first.severity}: ${first.message.slice(0, 120)}`;
  }
  record(
    'the server reports the typed mistake on its line',
    !!reported,
    reportedDetail,
  );
  await sleep(300);
  const underlined = [
    'lsp-error',
    'lsp-warning',
    'lsp-info',
    'lsp-hint',
  ].filter((name) => CSS.highlights.has(name));
  record(
    'the view underlines what the server reported',
    !reported || underlined.length > 0,
    `${underlined.join(', ') || 'no mark'}; the slowest key took ${Math.round(slowestKey)} ms`,
  );
  await shot('60-lsp-mistake');

  // The typed text is dropped, so that the app can quit without asking.
  edits.close(file);
  await sleep(500);
  const measured = await probe.stop();
  record(
    'the app keeps answering while the language server works',
    measured.answer < STORM_ANSWER_LIMIT && measured.pause < STORM_ANSWER_LIMIT,
    `longest answer ${measured.answer} ms, longest pause of the page ${measured.pause} ms, ` +
      `the page was shown ${measured.shown}% of the time`,
  );
}

// How many lines the tour of the terminal has a command print to measure
// how fast output is drawn, and for how many milliseconds it lets a
// command print without end.
const FLOOD_LINES = 1_000_000;
const FLOOD_TIME = 5000;
// The line both commands print, again and again.
const FLOOD_LINE = 'a line of output that repeats';

// The tour of the terminal panel (`config.terminal`), with the user's own
// shell. It works in sh, bash, zsh and fish.
//
// It types commands into the terminal as a user would and reads what the
// terminal draws. Each command prints a word that the typed text holds
// only in two halves (`echo co''de` prints `code`), so the word is found
// in the output of the command and not in the echo of what was typed.
//
// It checks that the shell starts in the folder of the workspace with the
// size of the panel, and measures two things while a command floods the
// terminal: how fast the output is drawn, and how long the window took to
// answer. The limit for the answer is the one of `stormTour`.
async function terminalTour(
  record: (name: string, ok: boolean, detail?: string) => void,
  shot: (name: string) => Promise<void>,
) {
  app.toggleTerminal();
  const view = await until(() => terminals.shown);
  if (!view) return record('the terminal panel shows a terminal', false);
  // The last 200 lines the terminal holds, as text. A line that was too
  // long for the terminal and continues on the next row is joined again.
  const drawn = () => {
    const buffer = view.term.buffer.active;
    let all = '';
    for (let n = Math.max(0, buffer.length - 200); n < buffer.length; n++) {
      const line = buffer.getLine(n);
      if (!line) continue;
      all += (line.isWrapped ? '' : '\n') + line.translateToString(true);
    }
    return all;
  };
  const type = (keys: string) => view.term.input(keys, true);
  // Types `command` and waits until the terminal shows `word`. Returns
  // how many milliseconds that took, or null when it did not happen
  // within `timeout` milliseconds.
  const run = async (command: string, word: string, timeout = 15000) => {
    const began = performance.now();
    type(`${command}\r`);
    const found = await until(() => drawn().includes(word), timeout);
    return found ? Math.round(performance.now() - began) : null;
  };

  // The shell has started when the terminal has its name. A shell that
  // could not be started takes the terminal out of the list and leaves a
  // notice with the reason.
  await until(
    () => view.title !== 'Terminal' || !terminals.list.includes(view),
    30000,
  );
  const started = view.title !== 'Terminal' && terminals.list.includes(view);
  record(
    'the terminal starts the shell of the user',
    started,
    started
      ? `${view.title}, ${view.term.cols} columns, ${view.term.rows} rows`
      : app.toasts.map((toast) => toast.text).join(' | '),
  );
  if (!started) return;
  // A shell reads its start files before it reads what is typed.
  const first = await run(`echo codjiva''check`, 'codjivacheck', 30000);
  record(
    'the shell runs a command that is typed in the terminal',
    first != null,
    `${first} ms after it was typed`,
  );
  const root = app.workspace?.root ?? '';
  record(
    'the shell starts in the folder of the workspace',
    (await run(`echo "in:$PWD"":here"`, `in:${root}:here`)) != null,
    root,
  );
  const size = `${view.term.rows} ${view.term.cols}`;
  record(
    'the shell knows the size of the terminal',
    (await run(`echo "size:$(stty size)"":here"`, `size:${size}:here`)) != null,
    size,
  );
  record(
    'the shell is told which terminal it runs in',
    (await run(
      `echo "is:$TERM:$TERM_PROGRAM:$COLORTERM"":here"`,
      'is:xterm-256color:codjiva:truecolor:here',
    )) != null,
  );
  await shot('40-terminal');

  // A command that prints a known amount, to see how fast it is drawn.
  let probe = answerProbe();
  const flooded = await run(
    `yes '${FLOOD_LINE}' | head -n ${FLOOD_LINES}; echo flood''done`,
    'flooddone',
    180000,
  );
  let during = await probe.stop();
  const megabytes = (FLOOD_LINES * (FLOOD_LINE.length + 1)) / 1e6;
  record(
    'a million lines of output are drawn and the app keeps answering',
    flooded != null &&
      during.answer < STORM_ANSWER_LIMIT &&
      during.pause < STORM_ANSWER_LIMIT,
    `${megabytes.toFixed(1)} MB in ${flooded} ms` +
      (flooded
        ? ` (${((megabytes * 1000) / flooded).toFixed(1)} MB a second)`
        : '') +
      `, longest answer ${during.answer} ms, longest pause of the page ` +
      `${during.pause} ms, the page was shown ${during.shown}% of the time`,
  );
  record(
    'the terminal keeps no more lines than its limit',
    view.term.buffer.active.length <= 1000 + view.term.rows,
    `${view.term.buffer.active.length} lines`,
  );

  // A command that prints without end, and Control+C to stop it.
  probe = answerProbe();
  type(`yes '${FLOOD_LINE}'\r`);
  await sleep(FLOOD_TIME);
  type('\x03');
  const back = await run(`echo back''again`, 'backagain', 30000);
  during = await probe.stop();
  record(
    'a command that prints without end is stopped by Control+C and the app keeps answering',
    back != null &&
      during.answer < STORM_ANSWER_LIMIT &&
      during.pause < STORM_ANSWER_LIMIT,
    `the shell answered ${back} ms after Control+C, longest answer ` +
      `${during.answer} ms, longest pause of the page ${during.pause} ms, ` +
      `the page was shown ${during.shown}% of the time`,
  );
  await shot('41-terminal-after-flood');

  // A second terminal is left running a program when the app quits.
  // scripts/selfcheck.sh checks that the program has ended then.
  await terminals.add();
  const second = await until(() =>
    terminals.shown && terminals.shown !== view ? terminals.shown : null,
  );
  await until(() => second && second.title !== 'Terminal', 30000);
  await sleep(1500);
  second?.term.input('sleep 987654\r', true);
  record(
    'a second terminal is listed beside the first',
    document.querySelectorAll('.term-dock .job-row').length === 2,
    terminals.list.map((one) => one.title).join(', '),
  );
  await shot('42-two-terminals');

  // The first shell ends by itself.
  terminals.show(view.key);
  await sleep(300);
  type('exit\r');
  const gone = await until(() => !terminals.list.includes(view), 10000);
  record(
    'a shell that exits takes its terminal out of the list',
    !!gone && terminals.list.length === 1 && app.toasts.length === 0,
    app.toasts.map((toast) => toast.text).join(' | '),
  );
  await sleep(500);
}

// The tour of the windows of the app (`config.windows`).
//
// The tour runs in the window the app opened first, which this comment
// calls the first window. It opens `folder` in a second window. The
// interface of that window runs `secondWindow`, which does what the tour
// tells it, because the tour cannot reach the page of another window.
//
// `restored` is true when the app started with a window for each of the
// two folders, because they were open when it last stopped. The tour then
// checks that each window has its folder and its layout again, and goes
// on with the second window the app opened.
//
// What the tour checks, in this order:
//   - The second window opens its folder by itself, and lists the files
//     of that folder, while the first window lists its own.
//   - A file that changes in one folder is told to the window of that
//     folder, and not to the other window.
//   - Opening a folder that another window has open brings that window to
//     the front.
//   - A setting that one window changes arrives in the other window. The
//     layout does not: each window keeps its own.
//   - With changes that are not saved in the second window, quitting the
//     app, the system telling the app to end (macOS only) and closing
//     that window all ask about them there, and "Cancel" keeps the window
//     and the app.
//   - "Do not save" closes the second window, and the folder of the first
//     window is then the only one the next start would open.
//   - "New window" opens a window with the welcome screen.
async function windowsTour(
  folder: string,
  restored: boolean,
  record: (
    name: string,
    ok: boolean,
    detail?: string,
    skipped?: boolean,
  ) => void,
  shot: (name: string) => Promise<void>,
) {
  type Seen = {
    label: string;
    folder: string | null;
    title: string;
    unsaved: boolean;
    focused: boolean;
  };
  type Kept = { folder: string; sidebarWidth: number };
  const windows = () => invoke<Seen[]>('selfcheck_windows');
  const kept = () => invoke<Kept[]>('selfcheck_saved_windows');
  const list = (seen: Seen[]) =>
    seen.map((one) => `${one.label}: ${one.folder ?? 'no folder'}`).join(', ');
  // Waits until `test` is true of the windows of the app, and returns the
  // windows as they are then, or as they are after `timeout` milliseconds.
  const untilWindows = async (
    test: (seen: Seen[]) => boolean,
    timeout = 20000,
  ) => {
    const began = performance.now();
    for (;;) {
      const seen = await windows();
      if (test(seen) || performance.now() - began > timeout) return seen;
      await sleep(150);
    }
  };

  // A folder on a remote machine is named by its address.
  const first = app.workspace?.address ?? app.workspace?.root ?? '';
  const mine = (await windows())[0];
  record(
    'the first window has the name of its folder as its title',
    !!mine &&
      mine.folder === first &&
      mine.title.startsWith(app.workspace?.name ?? '?'),
    `${mine?.label}: "${mine?.title}"`,
  );

  // The changes of files that this window is told of are counted.
  let told = 0;
  const stopCounting = await api.onFsChanged(() => told++);

  const began = performance.now();
  if (!restored) await invoke('selfcheck_window_open', { folder });
  const two = await untilWindows(
    (seen) => seen.length === 2 && !!seen[1].folder,
  );
  const second = two[1]?.label ?? '';
  const there = await tellWindow(second, 'state');
  record(
    'a second window opens the folder it was opened for',
    two.length === 2 && !!two[1].folder && there?.root === two[1].folder,
    `${list(two)}, after ${Math.round(performance.now() - began)} ms`,
  );
  if (!there) return stopCounting();
  if (restored) {
    const before = await kept();
    record(
      'the app starts with the windows that were open when it last stopped, each with its layout',
      before.length === 2 &&
        before[0].folder === first &&
        before[1].folder === there.root &&
        app.sidebarWidth === before[0].sidebarWidth &&
        there.sidebarWidth === before[1].sidebarWidth &&
        app.sidebarWidth !== there.sidebarWidth,
      `first: ${app.sidebarWidth}, second: ${there.sidebarWidth}, kept: ` +
        before.map((one) => one.sidebarWidth).join(' and '),
    );
  }
  const here = app.rows.map((row) => row.entry.name).join(' ');
  record(
    'each window lists the files of its own folder',
    there.root !== first && there.rows !== here && there.rows !== '',
    `first: ${here.slice(0, 60)} | second: ${there.rows.slice(0, 60)}`,
  );
  await shot('70-windows-first');
  await invoke('selfcheck_capture', {
    name: '71-windows-second',
    label: second,
  });

  // A file of each folder changes.
  told = 0;
  const edited = await tellWindow(second, 'edit');
  await sleep(1500);
  const afterTheirs = await tellWindow(second, 'state');
  record(
    'a change in the folder of the second window is told to that window only',
    !!afterTheirs && afterTheirs.fsChanged > there.fsChanged && told === 0,
    `${edited?.result}: second window told ${afterTheirs?.fsChanged}, first window told ${told}`,
  );
  const file = await firstSourceFile();
  if (file) await invoke('selfcheck_edit_file', { relPath: file });
  await until(() => told > 0, 5000);
  await sleep(500);
  const afterMine = await tellWindow(second, 'state');
  record(
    'a change in the folder of the first window is told to that window only',
    told > 0 && afterMine?.fsChanged === afterTheirs?.fsChanged,
    `${file}: first window told ${told}, second window told ${afterMine?.fsChanged}`,
  );
  stopCounting();

  // A folder is open in one window.
  const appInFront = document.hasFocus();
  const focusedTheirs = await api.workspaceFocus(folder);
  const front = await untilWindows((seen) => !!seen[1]?.focused, 3000);
  const focusedMine = await api.workspaceFocus(first);
  record(
    'a folder that another window has open is not opened again, and the window that has it is asked to come to the front',
    focusedTheirs && !focusedMine,
    `second folder: ${focusedTheirs}, own folder: ${focusedMine}`,
  );
  // The operating system gives the keyboard focus to a window of the app
  // only while the app is the one in front. When another app is in front
  // during the tour, this check cannot be made.
  record(
    'the window that has the folder gets the keyboard focus',
    !!front[1]?.focused,
    `second window has the focus: ${front[1]?.focused}, the app was in front: ${appInFront}`,
    !front[1]?.focused && !appInFront,
  );

  // The settings are shared, the layout is not.
  const shown = !!app.settings?.showIgnoredFiles;
  if (app.settings) {
    await app.saveSettings({ ...app.settings, showIgnoredFiles: !shown });
  }
  await sleep(700);
  const afterSetting = await tellWindow(second, 'state');
  record(
    'a setting that one window changes arrives in the other window',
    afterSetting?.showIgnored === !shown,
    `the first window set it to ${!shown}, the second window has ${afterSetting?.showIgnored}`,
  );
  app.sidebarWidth = 333;
  await app.saveLayout();
  await tellWindow(second, 'layout:411');
  await sleep(700);
  const afterLayout = await tellWindow(second, 'state');
  const layouts = await kept();
  record(
    'each window keeps its own layout, also for the next start',
    app.sidebarWidth === 333 &&
      afterLayout?.sidebarWidth === 411 &&
      layouts.length === 2 &&
      layouts[0].sidebarWidth === 333 &&
      layouts[1].sidebarWidth === 411,
    `first: ${app.sidebarWidth}, second: ${afterLayout?.sidebarWidth}, kept: ` +
      layouts.map((one) => one.sidebarWidth).join(' and '),
  );

  // Changes that are not saved, in the second window.
  const typed = await tellWindow(second, 'type');
  const dirty = await untilWindows((seen) => !!seen[1]?.unsaved, 5000);
  record(
    'the app knows which window holds changes that are not saved',
    !!dirty[1]?.unsaved && !dirty[0]?.unsaved,
    `${typed?.result}; first: ${dirty[0]?.unsaved}, second: ${dirty[1]?.unsaved}`,
  );
  // Waits for the question about those changes in the second window, and
  // returns its text.
  const question = async () => {
    for (let tries = 0; tries < 40; tries++) {
      const state = await tellWindow(second, 'state');
      if (state?.prompt) return state.prompt;
      await sleep(150);
    }
    return '';
  };
  await invoke('selfcheck_quit');
  const quitAsks = await question();
  await tellWindow(second, 'answer:Cancel');
  await sleep(700);
  const afterQuit = await windows();
  record(
    'quitting asks the window with changes that are not saved, and Cancel keeps the app',
    /Save the changes to/.test(quitAsks) && afterQuit.length === 2,
    `${quitAsks.slice(0, 60)} | ${list(afterQuit)}`,
  );
  // macOS tells the app to end for "Quit" in the menu of its icon in the
  // Dock, and when the user logs out.
  if (await invoke<boolean>('selfcheck_terminate')) {
    const systemAsks = await question();
    await tellWindow(second, 'answer:Cancel');
    await sleep(700);
    const afterSystem = await windows();
    record(
      'the system telling the app to end asks the window with changes that are not saved, and Cancel keeps the app',
      /Save the changes to/.test(systemAsks) && afterSystem.length === 2,
      `${systemAsks.slice(0, 60)} | ${list(afterSystem)}`,
    );
  }
  await invoke('selfcheck_window_close', { label: second });
  const closeAsks = await question();
  await invoke('selfcheck_capture', { name: '72-windows-asks', label: second });
  await tellWindow(second, 'answer:Cancel');
  await sleep(700);
  const afterCancel = await windows();
  record(
    'closing a window with changes that are not saved asks, and Cancel keeps the window',
    /Save the changes to/.test(closeAsks) &&
      afterCancel.length === 2 &&
      !!afterCancel[1]?.unsaved,
    `${closeAsks.slice(0, 60)} | ${list(afterCancel)}`,
  );
  await invoke('selfcheck_window_close', { label: second });
  await question();
  // The window is closed by this answer, so its interface may be gone
  // before it could say that it clicked.
  void tellWindow(second, 'answer:Do not save', 2000);
  const one = await untilWindows((seen) => seen.length === 1, 10000);
  await sleep(700);
  const keptAfter = await kept();
  record(
    'the window closes when the user drops the changes, and the next start would not open it',
    one.length === 1 &&
      one[0].folder === first &&
      keptAfter.length === 1 &&
      keptAfter[0].folder === first,
    `${list(one)} | kept: ${keptAfter.map((w) => w.folder).join(', ')}`,
  );

  // A new window.
  await app.newWindow();
  const withNew = await untilWindows((seen) => seen.length === 2, 10000);
  const added = withNew[1]?.label ?? '';
  const empty = await tellWindow(added, 'state');
  record(
    'a new window shows the welcome screen, and the first window keeps its folder',
    withNew.length === 2 &&
      withNew[1].folder === null &&
      empty?.welcome === true &&
      app.workspace?.root === first,
    `${list(withNew)}, welcome screen: ${empty?.welcome}`,
  );
  await invoke('selfcheck_capture', { name: '73-windows-new', label: added });
  await invoke('selfcheck_window_close', { label: added });
  const last = await untilWindows((seen) => seen.length === 1, 10000);
  record(
    'a window without changes closes at once',
    last.length === 1,
    list(last),
  );
}

// The tour for several windows that each show a folder in which every
// file has a film (`config.storm` with `config.windows`). The first window
// has such a folder open, and `probe` has been measuring in it since
// before the folder was opened.
//
// The tour opens each folder of `folders` in a window of its own, and
// waits until that window has listed its films. Then every file under
// `src/` of every folder changes at the same time: the other windows are
// told to start, and the first window runs `stormTour`. The checks say how
// long the app took to answer in each window, and how much memory the
// process of the app uses with one window and with all of them.
async function stormWindowsTour(
  folders: string[],
  probe: ReturnType<typeof answerProbe>,
  record: (name: string, ok: boolean, detail?: string) => void,
) {
  await until(() => app.artifacts.length > 0, 120000);
  const memoryWithOne = await invoke<number | null>('selfcheck_memory');
  const labels: string[] = [];
  for (const folder of folders) {
    const began = performance.now();
    await invoke('selfcheck_window_open', { folder });
    const label = `window-${labels.length + 2}`;
    let films = 0;
    let seen: WindowState | null = null;
    while (films === 0 && performance.now() - began < 120000) {
      seen = await tellWindow(label, 'state', 5000);
      films = seen?.artifacts ?? 0;
      if (films === 0) await sleep(500);
    }
    record(
      `${label} opens a folder full of films`,
      films > 0,
      `${films} films after ${Math.round(performance.now() - began)} ms; ` +
        `counted from the load of its page, the window was ready after ` +
        `${seen?.readyAfter} ms and had its films after ${seen?.filmsAfter} ms`,
    );
    if (films > 0) labels.push(label);
  }
  await sleep(2000);
  const opening = probe.read();
  const memoryWithAll = await invoke<number | null>('selfcheck_memory');
  record(
    'the first window keeps answering while the other windows open their folders',
    opening.answer < STORM_ANSWER_LIMIT && opening.pause < STORM_ANSWER_LIMIT,
    `longest answer ${opening.answer} ms, longest pause of the page ` +
      `${opening.pause} ms; the process of the app uses ${memoryWithOne} MB ` +
      `with one window and ${memoryWithAll} MB with ${labels.length + 1}`,
  );

  for (const label of labels) await tellWindow(label, 'storm');
  await stormTour(probe, record, null);
  for (const label of labels) {
    const state = await tellWindow(label, 'storm-read', 30000);
    const measured = state ? JSON.parse(state.result) : null;
    let answered = false;
    let detail = 'the window did not answer';
    if (measured) {
      answered =
        measured.answer < STORM_ANSWER_LIMIT &&
        measured.pause < STORM_ANSWER_LIMIT &&
        measured.stale === true;
      detail =
        `longest answer ${measured.answer} ms, longest pause of the page ` +
        `${measured.pause} ms, the page was shown ${measured.shown}% of ` +
        `the time, told of changes ${state?.fsChanged} times, film ` +
        `stale: ${measured.stale}, git reports ${measured.git} changed files`;
    }
    record(
      `${label} keeps answering while every file of every folder changes, and shows its film as stale`,
      answered,
      detail,
    );
  }
}

// What the interface of a window that the tour opened says about itself
// (see `secondWindow`).
type WindowState = {
  // What the thing the window was told to do came to, in words.
  result: string;
  // The folder that is open in the window, and the names of the entries
  // its tree lists, separated by spaces.
  root: string | null;
  rows: string;
  // True when the window shows the welcome screen.
  welcome: boolean;
  // How many times the window was told that files of its folder changed.
  fsChanged: number;
  showIgnored: boolean;
  sidebarWidth: number;
  // How many files have changes that are not saved.
  unsaved: number;
  // The text of the question that is on screen, or '' when none is.
  prompt: string;
  // How many films and visuals the folder of the window has.
  artifacts: number;
  // How long after the page of the window was loaded the window was ready
  // for the tour, in milliseconds. Its folder was open by then.
  readyAfter: number;
  // How long after the page of the window was loaded the window was seen
  // to have its films and visuals, in milliseconds. 0 while it has none.
  filmsAfter: number;
};

// How many things the tour has told other windows to do. Each has its
// number, so that a window does each of them once.
let toldWindows = 0;

// Tells the window `label` to do `what` (see `secondWindow` for what that
// can be), and returns what the window says about itself afterwards.
// Returns null when the window has not answered within `timeout`
// milliseconds.
//
// The tour and the other window reach each other through notes that the
// app keeps (`selfcheck_note_set` in src-tauri/src/selfcheck.rs). The tour
// writes the note `ask:<label>` with a number and `what`. The window
// writes the note `done:<label>` with the same number and its state.
async function tellWindow(
  label: string,
  what: string,
  timeout = 15000,
): Promise<WindowState | null> {
  const number = ++toldWindows;
  await invoke('selfcheck_note_set', {
    key: `ask:${label}`,
    value: JSON.stringify({ number, what }),
  });
  const began = performance.now();
  while (performance.now() - began < timeout) {
    const note = await invoke<string | null>('selfcheck_note_get', {
      key: `done:${label}`,
    });
    const done = note ? JSON.parse(note) : null;
    if (done?.number === number) return done.state as WindowState;
    await sleep(100);
  }
  return null;
}

// The first file of the tree that holds code or text, by its path. The
// folders of the tree are opened one after the other until one is found.
// Returns null when none is found.
async function firstSourceFile(): Promise<string | null> {
  for (let guard = 0; guard < 6; guard++) {
    const file = app.rows.find(
      (row) =>
        row.entry.kind === 'file' &&
        /\.(go|rs|ts|js|py|cpp|c|h|java|md)$/i.test(row.entry.name),
    );
    if (file) return file.entry.relPath;
    const dir = app.rows.find(
      (row) => row.entry.kind === 'dir' && !row.expanded,
    );
    if (!dir) return null;
    await app.toggleDir(dir.entry.relPath);
  }
  return null;
}

// Shows the source of the file at `path`, clicks behind the end of its
// first line and types `typed` there, as a user does. Returns whether the
// file then has changes that are not saved.
async function typeInSource(path: string, typed: string): Promise<boolean> {
  await app.selectFile(path);
  await app.setTab('source');
  const row = await until(() =>
    document.querySelector<HTMLElement>('.source-line[data-line="1"]'),
  );
  const code = row?.querySelector('.source-text');
  if (!row || !code) return false;
  const box = code.getBoundingClientRect();
  const at = {
    bubbles: true,
    cancelable: true,
    button: 0,
    detail: 1,
    clientX: box.right + 6,
    clientY: box.top + box.height / 2,
  };
  window.getSelection()?.removeAllRanges();
  for (const kind of ['mousedown', 'mouseup', 'click'])
    row.dispatchEvent(new MouseEvent(kind, at));
  const field = await until(
    () => document.querySelector<HTMLTextAreaElement>('.source-field'),
    5000,
  );
  if (!field) return false;
  for (const character of typed) {
    field.value += character;
    field.setSelectionRange(field.value.length, field.value.length);
    field.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: character,
      }),
    );
    await sleep(20);
  }
  return !!(await until(() => edits.unsaved.has(path), 3000));
}

// Runs in a window that the tour opened (see `windowsTour`). It does what
// the tour tells it, one thing after the other, and writes what the
// window is like after each (see `tellWindow`). It runs until the window
// is closed.
//
// What the tour can tell the window to do:
//   - `state`: nothing.
//   - `edit`: change the first source file of the folder on disk.
//   - `type`: type into the first source file of the folder, without
//     saving.
//   - `layout:<width>`: make the sidebar `width` pixels wide and save the
//     layout.
//   - `answer:<label>`: click the button `label` of the question on
//     screen.
//   - `storm`: show the film of a file under `src/`, start a command
//     that changes every file under `src/` of the folder, and start
//     measuring how long the app takes to answer in this window (see
//     `answerProbe`). The window does not wait for the command to end.
//   - `storm-read`: stop measuring. The result is what was measured,
//     whether the film on screen is shown as stale, and how many changed
//     files git reports, as JSON.
async function secondWindow(label: string) {
  let fsChanged = 0;
  await api.onFsChanged(() => fsChanged++);
  let probe: ReturnType<typeof answerProbe> | null = null;
  // The id of the film that `storm` put on screen.
  let stormFilm = '';
  const readyAfter = Math.round(performance.now());
  let filmsAfter = 0;
  const state = (result: string): WindowState => ({
    result,
    root: app.workspace?.address ?? app.workspace?.root ?? null,
    rows: app.rows.map((row) => row.entry.name).join(' '),
    welcome: !!document.querySelector('.welcome'),
    fsChanged,
    showIgnored: !!app.settings?.showIgnoredFiles,
    sidebarWidth: app.sidebarWidth,
    unsaved: edits.unsaved.size,
    prompt: text('.dialog.prompt'),
    artifacts: app.artifacts.length,
    readyAfter,
    filmsAfter,
  });
  const act = async (what: string): Promise<string> => {
    if (what === 'state') return 'nothing to do';
    if (what === 'storm') {
      // The film of a file under `src/` is put on screen first, as
      // `stormTour` does. The app watches the folder of that file then,
      // and checks that film for being stale.
      const film = app.artifacts.find((one) =>
        one.subject[0]?.startsWith('src/'),
      );
      if (!film) return 'no film of a file under src/';
      stormFilm = film.id;
      await app.selectFile(film.subject[0]);
      await sleep(1500);
      probe = answerProbe();
      await api.logCommandStart(STORM_COMMAND, '');
      return 'started';
    }
    if (what === 'storm-read') {
      const measured = await probe?.stop();
      const film = app.artifacts.find((one) => one.id === stormFilm);
      return JSON.stringify({
        ...measured,
        stale: film?.stale ?? null,
        git: app.gitEntries.length,
      });
    }
    if (what === 'edit') {
      const file = await firstSourceFile();
      if (!file) return 'no source file';
      await invoke('selfcheck_edit_file', { relPath: file });
      return `changed ${file}`;
    }
    if (what === 'type') {
      const file = await firstSourceFile();
      if (!file) return 'no source file';
      const dirty = await typeInSource(file, ' // typed by the self-check');
      return `typed into ${file}, not saved: ${dirty}`;
    }
    if (what.startsWith('layout:')) {
      app.sidebarWidth = Number(what.slice('layout:'.length));
      await app.saveLayout();
      return 'layout saved';
    }
    if (what.startsWith('answer:')) {
      const wanted = what.slice('answer:'.length);
      const buttons = document.querySelectorAll<HTMLElement>(
        '.dialog.prompt button',
      );
      const button = [...buttons].find(
        (one) => one.textContent?.trim() === wanted,
      );
      button?.click();
      return button ? `clicked ${wanted}` : `no button ${wanted}`;
    }
    return `unknown: ${what}`;
  };

  // The folder the window was opened for is open, and its tree is listed,
  // before the window does the first thing it is told.
  await until(() => !app.starting, 30000);
  let done = 0;
  for (;;) {
    if (filmsAfter === 0 && app.artifacts.length > 0)
      filmsAfter = Math.round(performance.now());
    const note = await invoke<string | null>('selfcheck_note_get', {
      key: `ask:${label}`,
    });
    const asked = note ? JSON.parse(note) : null;
    if (asked && asked.number !== done) {
      done = asked.number;
      const result = await act(asked.what).catch(
        (error: any) => `failed: ${error?.message ?? String(error)}`,
      );
      await tick();
      await invoke('selfcheck_note_set', {
        key: `done:${label}`,
        value: JSON.stringify({ number: done, state: state(result) }),
      });
    }
    await sleep(100);
  }
}

// How long `memoryTour` waits after a step before it records the time of
// the step, in milliseconds, so that the work the step started has ended
// when the memory is read.
const MEMORY_SETTLE = 6000;
// How long `memoryTour` waits after each scroll of the library, in
// milliseconds. It is long enough for the thumbnails of the rows that came
// into view to load.
const LIBRARY_STEP_MS = 600;

// How many thumbnail frames the library list has in the page, and how many
// of its rows are in view. A row is in view when a part of it is inside
// the box of the list.
function libraryFrames(list: HTMLElement) {
  const box = list.getBoundingClientRect();
  let rowsInView = 0;
  for (const row of list.querySelectorAll('.lib-item')) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > box.top && rect.top < box.bottom) rowsInView++;
  }
  return { frames: list.querySelectorAll('iframe').length, rowsInView };
}

// Scrolls the library list to its end, or to its start with `down` false,
// by the height of the list every LIBRARY_STEP_MS, as a user who looks at
// every row does. Returns the largest number of thumbnail frames that the
// list had in the page beyond the number of its rows in view, which is 0
// when only rows in view have a frame.
async function scrollLibrary(down: boolean): Promise<number> {
  let mostBeyondView = 0;
  // The list is at its end when two scrolls in a row did not move it. One
  // is not enough, because the list adds rows after a scroll near its end.
  let notMoved = 0;
  while (notMoved < 2) {
    const list = document.querySelector<HTMLElement>('.lib-list');
    if (!list) break;
    const before = list.scrollTop;
    let step = list.clientHeight;
    if (!down) step = -step;
    list.scrollTop = before + step;
    await sleep(LIBRARY_STEP_MS);
    if (list.scrollTop === before) notMoved++;
    else notMoved = 0;
    const { frames, rowsInView } = libraryFrames(list);
    mostBeyondView = Math.max(mostBeyondView, frames - rowsInView);
  }
  return mostBeyondView;
}

// The tour for measuring memory (`config.memory`), for a folder made by
// scripts/memory-workspace.py. It does what a user does, one step after
// another: it opens the folder, scrolls the library over all its rows four
// times, opens source files, a log, a diff, films and blueprints and the
// terminal, and closes them all again, several times.
//
// The tour measures nothing itself. After each step it waits MEMORY_SETTLE
// milliseconds and records a check named `memory: ` and the name of the
// step. The detail of that check is the time, in milliseconds since 1970.
// scripts/selfcheck.sh has scripts/memory-sample.py write down the memory
// of the app's processes meanwhile, and scripts/memory-report.py looks up
// the memory at the time of each step. The names of the steps are the keys
// of scripts/memory-baseline.json, so that file is written again when a
// step gets another name.
//
// The tour also checks that the library has a thumbnail frame only for
// rows that are in view, at every scroll.
async function memoryTour(
  workspace: string,
  record: (name: string, ok: boolean, detail?: string) => void,
) {
  const step = async (name: string) => {
    await sleep(MEMORY_SETTLE);
    record(`memory: ${name}`, true, String(Date.now()));
  };
  await step('the welcome screen');

  app.libraryOpen = false;
  await app.openWorkspace(workspace);
  await until(() => app.rows.length > 0);
  const artifacts = await until(() => app.artifacts.length > 0, 30000);
  record(
    'the folder of the memory tour opens with its artifacts',
    !!artifacts,
    `${app.artifacts.length} artifacts`,
  );
  await step('the folder open, the library closed');

  app.libraryOpen = true;
  await step('the library open, not scrolled');
  const list = document.querySelector<HTMLElement>('.lib-list');
  let atStart = { frames: 0, rowsInView: 0 };
  if (list) atStart = libraryFrames(list);
  record(
    'the rows of the library that are in view have thumbnails',
    atStart.frames > 0 && atStart.frames <= atStart.rowsInView,
    `${atStart.frames} frames, ${atStart.rowsInView} rows in view`,
  );

  let mostBeyondView = await scrollLibrary(true);
  const rowsAtEnd = document.querySelectorAll('.lib-item').length;
  await step('the library scrolled to its end');
  mostBeyondView = Math.max(mostBeyondView, await scrollLibrary(false));
  await step('the library scrolled back to its start');
  mostBeyondView = Math.max(mostBeyondView, await scrollLibrary(true));
  await step('the library scrolled to its end a second time');
  mostBeyondView = Math.max(mostBeyondView, await scrollLibrary(false));
  await step('the library scrolled back to its start a second time');
  record(
    'the library has a thumbnail frame only for rows in view while it is scrolled over all its rows',
    mostBeyondView <= 0 && rowsAtEnd === app.artifacts.length,
    `${mostBeyondView} frames beyond the rows in view, ${rowsAtEnd} rows at the end`,
  );
  await sleep(30000);
  await step('the library left alone for half a minute');
  app.libraryOpen = false;
  await step('the library closed again');

  await app.selectFile('src/d00/f0000.go');
  await app.setTab('source');
  await step('one small source file open');

  // The long source files are the files of the folder `long`.
  await app.toggleDir('long');
  const inLong = (path: string) => path.startsWith('long/');
  await until(() => app.rows.some((row) => inLong(row.entry.relPath)));
  const long = app.rows
    .map((row) => row.entry.relPath)
    .filter((path) => inLong(path));
  const openLongFiles = async () => {
    for (const path of long) {
      await app.selectFile(path);
      await app.setTab('source');
      await sleep(1500);
    }
  };
  await openLongFiles();
  await step('the long source files open in tabs');

  await app.selectFile('big.log');
  await sleep(2000);
  await step('a log of 8 MB open');
  await app.openDiff(long[0]);
  await step('the diff view of a file open');

  const film = app.artifacts.find((one) => one.kind === 'film');
  const blueprint = app.artifacts.find((one) => one.kind === 'visual');
  if (film) await app.openArtifact(film);
  await step('one film open');
  if (blueprint) await app.openArtifact(blueprint);
  await step('one blueprint open');
  for (const artifact of app.artifacts.slice(20, 40)) {
    await app.openArtifact(artifact);
    await sleep(1500);
  }
  await step('twenty more artifacts opened one after another');

  app.toggleTerminal();
  await step('the terminal open');
  const closeEveryTab = async () => {
    for (const file of [...app.openFiles])
      await app.closeOpenFile(file.path, true);
  };
  await closeEveryTab();
  await step('every tab closed');
  app.dockOpen = false;
  await step('the terminal closed');
  app.libraryOpen = true;
  await step('the library open again');
  app.libraryOpen = false;
  await step('the library closed a second time');

  // The same use four times over. Memory that is higher after every round
  // is memory the app does not give back.
  for (let round = 1; round <= 4; round++) {
    await openLongFiles();
    if (film) await app.openArtifact(film);
    await sleep(1500);
    if (blueprint) await app.openArtifact(blueprint);
    await sleep(1500);
    await closeEveryTab();
    await step(
      `round ${round} of opening files and artifacts and closing them`,
    );
  }
}

// Starts the tour if the app was started for a self-check. Returns true if
// it was, without waiting for the tour to end. In a window that the tour
// opened, it starts what such a window does for the tour (`secondWindow`),
// and returns true as well.
export async function runSelfCheckIfAsked(): Promise<boolean> {
  const config = await invoke<SelfCheckConfig | null>('selfcheck_config');
  if (config) {
    void runSelfCheck(config);
    return true;
  }
  const second = await invoke<boolean>('selfcheck_second');
  if (second) void secondWindow(getCurrentWebviewWindow().label);
  return second;
}

async function runSelfCheck(config: SelfCheckConfig): Promise<void> {
  const checks: Check[] = [];
  // With `skipped` true, the check could not be carried out, and does not
  // fail the tour.
  const record = (
    name: string,
    ok: boolean,
    detail?: string,
    skipped?: boolean,
  ) => {
    checks.push({ name, ok, skipped, detail });
  };
  const shot = async (name: string) => {
    try {
      await invoke('selfcheck_capture', { name });
    } catch (error: any) {
      record(
        `screenshot ${name}`,
        false,
        error?.detail ?? error?.message ?? String(error),
      );
    }
  };

  try {
    await until(() => app.info);
    record(
      'the app reports its platform',
      !!app.info?.platform,
      app.info?.platform,
    );
    record(
      'the app font is loaded',
      document.fonts.check('13px "JetBrains Mono"'),
    );
    // The app starts with the folder that was open when it last stopped.
    // It starts on the welcome screen when no folder was open then.
    const last = await api.workspaceLast().catch(() => null);
    record(
      'the app starts with the folder that was open last, or with the welcome screen',
      last
        ? app.workspace?.root === last
        : !app.workspace && !!document.querySelector('.welcome'),
      last ?? 'no folder was open',
    );
    await shot('01-welcome');

    if (config.workspace && config.windows && config.storm) {
      await until(() => document.visibilityState === 'visible', 10000);
      const probe = answerProbe();
      await app.openWorkspace(config.workspace);
      await stormWindowsTour(config.windows.split(','), probe, record);
    } else if (config.workspace && config.windows) {
      await until(() => document.visibilityState === 'visible', 10000);
      // The app starts with this folder open when it was open in the
      // first window the last time the app stopped.
      const restored = !!last && app.workspace?.root === last;
      if (!restored) await app.openWorkspace(config.workspace);
      await until(() => (app.rows.length > 0 ? app.rows : null));
      await windowsTour(config.windows, restored, record, shot);
    } else if (config.workspace && config.terminal) {
      await until(() => document.visibilityState === 'visible', 10000);
      await app.openWorkspace(config.workspace);
      await terminalTour(record, shot);
    } else if (config.workspace && config.memory) {
      await until(() => document.visibilityState === 'visible', 10000);
      await memoryTour(config.workspace, record);
    } else if (config.workspace && config.lsp) {
      await until(() => document.visibilityState === 'visible', 10000);
      const probe = answerProbe();
      await app.openWorkspace(config.workspace);
      await lspTour(config.lsp, probe, record, shot, config.storm);
    } else if (config.workspace && config.storm) {
      // The pauses of the page are measured only while the page is shown,
      // so the folder is opened once the window is on screen.
      await until(() => document.visibilityState === 'visible', 10000);
      const probe = answerProbe();
      await app.openWorkspace(config.workspace);
      await stormTour(probe, record, config.edit ? config.large : null);
    } else if (config.workspace) {
      await app.openWorkspace(config.workspace);
      await tick();
      const rows = await until(() => (app.rows.length > 0 ? app.rows : null));
      record(
        'the workspace opens and the tree lists its entries',
        !!rows,
        `${app.rows.length} rows`,
      );
      const firstFile = async (): Promise<string | null> => {
        for (let guard = 0; guard < 6; guard++) {
          const file = app.rows.find(
            (r) =>
              r.entry.kind === 'file' &&
              /\.(go|rs|ts|js|py|cpp|c|h|java|md)$/i.test(r.entry.name),
          );
          if (file) return file.entry.relPath;
          const dir = app.rows.find(
            (r) => r.entry.kind === 'dir' && !r.expanded,
          );
          if (!dir) return null;
          await app.toggleDir(dir.entry.relPath);
        }
        return null;
      };
      const file = await firstFile();
      if (file) {
        await app.selectFile(file);
        await until(() => app.fileInfo);
        record(
          'selecting a file shows its details',
          !!app.fileInfo && app.fileInfo.bytes >= 0,
          `${file}: ${app.fileInfo?.lang ?? '?'}, ${app.fileInfo?.lines ?? '?'} lines`,
        );
        await tick();
        await sleep(200);
        // No agent was asked about this file, so the core has no kept
        // answer for it, and none of the six views on the card is marked
        // as suggested.
        const kept = await api.suggestCached(file).then(
          (answer) => (answer === null ? 'none' : 'an answer'),
          (error) => `failed: ${error?.message ?? error}`,
        );
        record(
          'the card of a file offers its six views and none is suggested yet',
          kept === 'none' &&
            document.querySelectorAll('.empty .pick').length === 6 &&
            !document.querySelector('.empty .pick.suggested'),
          `kept answer: ${kept}`,
        );
        await shot('02-empty-state');
        await app.setTab('source');
        const line = await until(() => document.querySelector('.source-line'));
        record(
          'the source tab shows the file',
          !!line,
          text('.source-line').slice(0, 60),
        );
        await sleep(300);
        await shot('03-source');
        await sourceScrollChecks('', record);
        await shot('03b-source-end');
        await navigationTour(
          record,
          (name, detail) =>
            checks.push({ name, ok: false, skipped: true, detail }),
          shot,
        );
        await renderedTour(
          record,
          (name, detail) =>
            checks.push({ name, ok: false, skipped: true, detail }),
          shot,
        );
        await gitTour(
          record,
          (name, detail) =>
            checks.push({ name, ok: false, skipped: true, detail }),
          shot,
        );
        await diffTour(
          record,
          (name, detail) =>
            checks.push({ name, ok: false, skipped: true, detail }),
          shot,
        );
      } else {
        record('a source file was found to select', false);
      }
    }

    if (config.workspace && config.large)
      await largeFileTour(
        config.large,
        config.copy,
        config.grow,
        config.edit,
        record,
        shot,
      );

    if (config.workspace && config.visualise)
      await visualiseTour(
        config.visualise,
        config.instructions ?? '',
        config.cancelAfter,
        record,
        shot,
      );
    if (config.workspace && config.compose.length)
      await composeTour(
        config.compose,
        config.instructions ?? '',
        config.composeFilm,
        config.length ?? 90,
        record,
        shot,
      );
    if (config.workspace && config.animate)
      await animateTour(
        config.animate,
        config.instructions ?? '',
        config.feedback,
        config.length ?? 60,
        record,
        shot,
      );
    // With a film and its inspector on screen and the job panel open, a
    // click on a file in the inspector opens that file's source.
    const fileLink = document.querySelector<HTMLElement>(
      '.inspector button.ref',
    );
    if (config.animate && fileLink) {
      app.dockOpen = true;
      await tick();
      fileLink.click();
      const opened = await until(() => document.querySelector('.source-line'));
      record('film: a file named in the inspector opens as source', !!opened);
      if (opened) {
        await sleep(300);
        await sourceScrollChecks('film: ', record);
        await shot('24-source-from-film');
      }
    }

    // Counts the frames this page is given in one second. A window hidden
    // behind others is given none, and then a film cannot play; the count tells
    // that case apart from a real fault.
    const frames = await new Promise<number>((done) => {
      let count = 0;
      const step = () => {
        count++;
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
      setTimeout(() => done(count), 1000);
    });
    const drawn = frames > 5 && document.visibilityState === 'visible';
    checks.push({
      name: 'the window is visible and is being drawn',
      ok: drawn,
      skipped: !drawn,
      detail: `${frames} frames in one second, visibility: ${document.visibilityState}`,
    });
  } catch (error: any) {
    record(
      'the self-check ran to the end',
      false,
      error?.message ?? String(error),
    );
  }

  const ok = checks.every((c) => c.ok || c.skipped);
  const report = {
    ok,
    platform: app.info?.platform,
    userAgent: navigator.userAgent,
    checks,
  };
  // The tour of the windows ends by closing every window, this one too,
  // and the app checks what it does without a window.
  if (config.workspace && config.windows && !config.storm) {
    await invoke('selfcheck_close_all', { report });
    return;
  }
  await invoke('selfcheck_done', { report });
}
