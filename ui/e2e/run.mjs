// End-to-end test of the interface in a browser, without the desktop app.
//
// It serves the built interface (ui/dist) with the in-memory backend, plus the
// three built reference artifacts, and drives the pages the way a user would.
// Run `npm run build` first. A screenshot of each state is written to e2e/out/.
//
// Usage: node e2e/run.mjs [--browser webkit] [--scheme light]
import { chromium, webkit } from 'playwright';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const ui = path.join(here, '..');
const root = path.join(ui, '..');
const out = path.join(here, 'out');
const dist = path.join(ui, 'dist');
if (!existsSync(path.join(dist, 'index.html'))) {
  console.error('ui/dist is missing. Run `npm run build` first.');
  process.exit(2);
}
mkdirSync(path.join(out, 'artifact/reference'), { recursive: true });

// Build the reference artifacts. The mock shows them as the results of its
// jobs.
const build = (name) =>
  execFileSync(
    'cargo',
    [
      'run',
      '-q',
      '-p',
      'codjiva-build',
      '--',
      path.join(root, 'runtime/reference', name),
      path.join(out, 'artifact/reference', name + '.html'),
    ],
    { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] },
  );
build('film');
build('visual');
build('pipeline');
build('stepthrough');
// The four reference views, which the mock shows for a view of each name.
for (const view of ['schema', 'lanes', 'structure', 'map'])
  execFileSync(
    'cargo',
    [
      'run',
      '-q',
      '-p',
      'codjiva-build',
      '--',
      path.join(root, 'runtime/reference/views', view),
      path.join(out, 'artifact/reference', `view-${view}.html`),
    ],
    { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] },
  );

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
};
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const file = url.pathname.startsWith('/__artifact/')
    ? path.join(out, 'artifact', url.pathname.slice('/__artifact/'.length))
    : path.join(dist, url.pathname === '/' ? 'index.html' : url.pathname);
  if (!file.startsWith(out) && !file.startsWith(dist)) {
    response.writeHead(403).end();
    return;
  }
  try {
    response
      .writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
      })
      .end(readFileSync(file));
  } catch {
    response.writeHead(404).end('not found');
  }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}/`;

const engineName = process.argv.includes('--browser')
  ? process.argv[process.argv.indexOf('--browser') + 1]
  : 'chromium';
const browser = await (engineName === 'webkit' ? webkit : chromium).launch();
// The app follows the system's colour scheme until the theme setting says
// otherwise. The test tells the browser which scheme the system has: dark
// unless `--scheme light` is given.
const scheme = process.argv.includes('--scheme')
  ? process.argv[process.argv.indexOf('--scheme') + 1]
  : 'dark';
const context = await browser.newContext({
  viewport: { width: 1600, height: 960 },
  deviceScaleFactor: 1,
  colorScheme: scheme,
});
const page = await context.newPage();
const errors = [];
// WebKit reports this when it tells a ResizeObserver a size one frame
// late. It does so now and then when the first terminal is opened: it
// first gives the size of the terminal's place as 0 by 0, and the real
// size in the next frame. The app does nothing wrong then, so this one
// message is not counted as an error.
const SIZE_TOLD_LATE =
  'ResizeObserver loop completed with undelivered notifications';
page.on('pageerror', (e) => {
  if (!String(e).includes(SIZE_TOLD_LATE)) errors.push(String(e));
});
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});

let failed = 0;
const check = (ok, name, detail) => {
  if (!ok) failed++;
  console.log(
    (ok ? 'ok    ' : 'FAIL  ') +
      name +
      (ok || detail == null ? '' : '\n      ' + detail),
  );
};
const shot = (name) =>
  page.screenshot({ path: path.join(out, `${engineName}-${name}.png`) });
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
// The tree row whose name is exactly `name`.
// Selects `text` in the code of line `line` of the source view and opens
// the context menu on it. False when that line does not hold the text in
// one piece.
const menuOnText = (line, text) =>
  page.evaluate(
    ([line, text]) => {
      const code = document.querySelector(
        `.source-line[data-line="${line}"] .source-text`,
      );
      const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.data.indexOf(text);
        if (at < 0) continue;
        const range = new Range();
        range.setStart(node, at);
        range.setEnd(node, at + text.length);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const box = range.getBoundingClientRect();
        node.parentElement.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: box.left + 2,
            clientY: box.bottom - 2,
          }),
        );
        return true;
      }
      return false;
    },
    [line, text],
  );
// The value of the row `label` of the reading `title` in the box that
// shows what a selected text stands for, or null.
const inspected = (title, label) =>
  page.evaluate(
    ([title, label]) => {
      const reading = [...document.querySelectorAll('.inspect-reading')].find(
        (one) => one.querySelector('.inspect-title').textContent === title,
      );
      const row = [...(reading?.querySelectorAll('.inspect-row') ?? [])].find(
        (one) => one.querySelector('.inspect-label').textContent === label,
      );
      return row?.querySelector('.inspect-value').textContent ?? null;
    },
    [title, label],
  );
const row = (name) =>
  page.locator('.row').filter({ has: page.getByText(name, { exact: true }) });
// The command of an open menu whose label starts with `label`. The sentence
// that explains a command is in the same element, so the label is matched by
// itself.
const menuCommand = (label) =>
  page.locator('.menu-item').filter({
    has: page.locator('.menu-label', {
      hasText: new RegExp('^\\s*' + label),
    }),
  });
// Shows one kind of artifact of the selected file, as a user does: opens the
// menu of the toolbar's "Visuals" button and chooses the kind called `label`.
const showKind = async (label) => {
  await page.locator('.tab.kinds').click();
  await menuCommand(label).click();
};

await page.goto(base);

// ---- welcome
await page.getByRole('button', { name: 'Open folder…' }).waitFor();
check(
  (await page.locator('.recent').count()) === 2,
  'welcome lists recent workspaces',
);
check(
  await page.evaluate(() => document.fonts.check('13px "JetBrains Mono"')),
  'the app font is loaded',
);
await shot('01-welcome');

// ---- open a workspace, browse the tree
await page.locator('.recent', { hasText: 'shop' }).click();
await row('internal').waitFor();
const topRows = await page.locator('.row .name').allTextContents();
check(
  JSON.stringify(topRows) ===
    JSON.stringify(['internal', 'web', 'go.mod', 'Makefile', 'README.md']),
  'the tree lists folders first, then files',
  JSON.stringify(topRows),
);
check(
  (await page.locator('.titlebar .ws').textContent()) === 'shop',
  'the title bar shows the workspace name',
);
// The eye button in the head of the Files tab also lists what the ignore
// file leaves out. Those rows are pale. A second click hides them again.
{
  const eye = page.getByRole('button', { name: 'Show ignored files' });
  await eye.click();
  await page.locator('.row.ignored').first().waitFor();
  const withIgnored = await page.locator('.row .name').allTextContents();
  const pale = await page.locator('.row.ignored .name').allTextContents();
  const paleness = await page
    .locator('.row.ignored .name')
    .first()
    .evaluate((name) => getComputedStyle(name).opacity);
  await shot('02a-ignored-files');

  // A large file. The mock's debug.log is larger than the source view
  // reads as one text, so the reader for large files shows it, in chunks.
  // It has two million lines, which is more than a page can hold at 20
  // pixels a line.
  {
    await row('debug.log').click();
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    const codeOf = (line) =>
      page.locator(`.source-line[data-line="${line}"] .source-text`);
    await codeOf(1).filter({ hasText: 'line 1 accepted' }).waitFor();
    const source = page.locator('.source');
    check(
      (await source.getAttribute('data-reader')) === 'chunks',
      'a file of more than 2 MiB is shown by the reader for large files',
    );
    // A selected date can be read as a Unix time. The lines of the log
    // start with a date that names no time zone, which is local time.
    await menuOnText(1, '2026-01-05 10:00:00');
    await page
      .locator('.menu-item', { hasText: 'Inspect “2026-01-05 10:00:00”' })
      .click();
    await page.locator('.inspect').waitFor();
    await shot('02b-inspect-date');
    const asUnix = await page.evaluate(() =>
      String(new Date(2026, 0, 5, 10, 0, 0).getTime() / 1000),
    );
    check(
      (await inspected('Date in local time', 'Unix time in seconds')) ===
        asUnix,
      'a selected date of a large file can be inspected as a Unix time',
      `${await inspected('Date in local time', 'Unix time in seconds')} ${asUnix}`,
    );
    await page.keyboard.press('Escape');
    check(
      (await page.locator('.inspect').count()) === 0,
      'Escape closes the box that shows what a selected text stands for',
    );
    // The first line that is in view with its whole height.
    const firstInView = () =>
      source.evaluate((view) => {
        const top = view.getBoundingClientRect().top;
        const row = [...view.querySelectorAll('.source-line')].find(
          (one) => one.getBoundingClientRect().top >= top - 1,
        );
        return Number(row.dataset.line);
      });
    const inPage = await page.locator('.source-line').count();
    // The scroll bar at its end shows the last line of the file.
    await source.evaluate((view) => (view.scrollTop = view.scrollHeight));
    await codeOf(2_000_000)
      .filter({ hasText: 'batch 2000 was refused' })
      .waitFor();
    const atEnd = await source.evaluate((view) => {
      const last = view.querySelector('.source-line[data-line="2000000"]');
      return {
        lastInView:
          last.getBoundingClientRect().bottom <=
          view.getBoundingClientRect().bottom + 1,
        height: view.scrollHeight,
      };
    });
    check(
      inPage < 200 && atEnd.lastInView && atEnd.height < 2_000_000 * 20,
      'a file of two million lines is shown to its last line, with only the lines near the view in the page',
      `${inPage} lines in the page, ${JSON.stringify(atEnd)}`,
    );
    // The scroll bar in the middle shows the middle of the file, and the
    // wheel scrolls by the lines it means from there.
    await source.evaluate(
      (view) => (view.scrollTop = (view.scrollHeight - view.clientHeight) / 2),
    );
    await codeOf(1_000_000)
      .filter({ hasText: 'batch 1000 was refused' })
      .waitFor();
    const middle = await firstInView();
    await source.hover();
    await page.mouse.wheel(0, 200);
    await page.waitForFunction((before) => {
      const view = document.querySelector('.source');
      const top = view.getBoundingClientRect().top;
      const row = [...view.querySelectorAll('.source-line')].find(
        (one) => one.getBoundingClientRect().top >= top - 1,
      );
      return Number(row.dataset.line) !== before;
    }, middle);
    const wheeled = await firstInView();
    check(
      Math.abs(middle - 1_000_000) < 100 && wheeled - middle === 10,
      'the scroll bar of such a file goes to the same share of the file, and the wheel scrolls by lines',
      `${middle} then ${wheeled}`,
    );
    // Copying the whole file is left to the core, which gives the file to
    // the clipboard. The window holds only the lines near the view.
    await codeOf(await firstInView()).click();
    await page.keyboard.press(`${mod}+a`);
    await page.evaluate(() =>
      window.dispatchEvent(
        new ClipboardEvent('copy', { bubbles: true, cancelable: true }),
      ),
    );
    const copied = page.locator('.toast', {
      hasText: 'Copied the whole file',
    });
    await copied.waitFor();
    check(
      (await page.evaluate(() => window.__mockCopied)) === 'debug.log' &&
        (await copied.textContent()).includes('95.4 MB'),
      'copying all of a large file asks the core to put the file on the clipboard',
      await copied.textContent(),
    );
    await page.keyboard.press('Escape');
    // The search asks the core, which says how many places each chunk
    // holds. Every 1000th line of the log holds the word, so the file has
    // 2000 places. Line 1,000,000 is in view, and it holds the 1000th.
    await page.keyboard.press(`${mod}+f`);
    await page.getByLabel('Find in this file').fill('ERROR');
    const found = page.locator('.source-find .find-count');
    await found.filter({ hasText: '1000 of 2000' }).waitFor();
    const ticks = await page.locator('.source-tick.found').count();
    // The next place is in a chunk that was not in memory.
    await page.keyboard.press('Enter');
    await found.filter({ hasText: '1001 of 2000' }).waitFor();
    await codeOf(1_001_000)
      .filter({ hasText: 'batch 1001 was refused' })
      .waitFor();
    const atPlace = await firstInView();
    // The first tick goes to the first place of the file. From there, the
    // place before is the last of the file, and the one after it the first.
    // The ticks of 2000 places lie one pixel apart and cover each other,
    // so the tick is clicked as an element and not at a place of the page.
    await page
      .locator('.source-tick.found')
      .first()
      .evaluate((tick) => tick.click());
    await found.filter({ hasText: /^1 of 2000/ }).waitFor();
    await page.keyboard.press('Shift+Enter');
    await found.filter({ hasText: '2000 of 2000' }).waitFor();
    await codeOf(2_000_000)
      .filter({ hasText: 'batch 2000 was refused' })
      .waitFor();
    await page.keyboard.press('Enter');
    await found.filter({ hasText: /^1 of 2000/ }).waitFor();
    await codeOf(1000).filter({ hasText: 'batch 1 was refused' }).waitFor();
    const marked = await page.evaluate(() => ({
      all: CSS.highlights?.get('find-match')?.size ?? 0,
      current: CSS.highlights?.get('find-current')?.size ?? 0,
    }));
    check(
      Math.abs(atPlace - 1_001_000) < 40 &&
        ticks > 300 &&
        marked.all >= 1 &&
        marked.current === 1,
      'the search of a large file counts every place and goes to places in chunks that were not in memory',
      `${atPlace}, ${ticks} ticks, ${JSON.stringify(marked)}`,
    );
    await page.keyboard.press('Escape');
    // A file the user treats as a log cannot be changed: a click in its
    // text puts no text field over the line, and a typed character does
    // not go into the line.
    {
      const logLine = page.locator('.source-line .source-text').first();
      const logText = await logLine.textContent();
      const logBox = await logLine.boundingBox();
      await page.mouse.click(logBox.x + 30, logBox.y + logBox.height / 2);
      await page.keyboard.type('x');
      await page.waitForTimeout(100);
      check(
        (await page.locator('.source-field').count()) === 0 &&
          (await page.locator('.file-tab .unsaved').count()) === 0 &&
          (await logLine.textContent()) === logText,
        'a file in the log view cannot be changed',
      );
    }
    await page.keyboard.press('Alt+v');
    await page.getByRole('button', { name: 'Close debug.log' }).click();
    await page.locator('.file-tab').first().waitFor({ state: 'detached' });

    // A large file of code is coloured chunk by chunk. A comment that
    // starts in the first chunk and ends in the second is a comment in
    // both, because the highlighter goes on from the end of the first.
    await page.evaluate(() => {
      const lines = [];
      for (let at = 1; at <= 45_000; at++)
        lines.push(`func f${at}() int { return ${at} } // one line of many`);
      lines[39_989] = '/* a comment that starts in the first chunk';
      for (let at = 39_990; at < 40_010; at++) lines[at] = 'still the comment';
      lines[40_010] = 'and ends in the second chunk */';
      window.__mockSetFile('big.go', lines.join('\n') + '\n');
    });
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill('big.go');
    await page.locator('.quick-row').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: 'big.go' }).waitFor();
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await codeOf(1).locator('.tk-keyword').first().waitFor();
    const bigReader = await source.getAttribute('data-reader');
    await source.evaluate((view) => (view.scrollTop = 39_995 * 20));
    await codeOf(40_005).locator('.tk-comment').waitFor();
    await codeOf(40_020).locator('.tk-keyword').first().waitFor();
    check(
      bigReader === 'chunks' &&
        (await codeOf(40_005).textContent()) === 'still the comment',
      'a large file of code is coloured, and a comment that crosses two chunks is a comment in both',
    );
    // ---- Changing a large file (see "Changing the file" in
    // LargeSourceView.svelte). big.go has 45,000 lines.
    {
      const lineOf = (at) =>
        `func f${at}() int { return ${at} } // one line of many`;
      const textAt = (line) => codeOf(line).textContent();
      const scrollTo = (line) =>
        source.evaluate((view, top) => (view.scrollTop = top), (line - 1) * 20);
      // Clicks behind the end of the code of `line`.
      const clickEnd = async (line) => {
        const box = await codeOf(line).boundingBox();
        await page.mouse.click(box.x + box.width + 6, box.y + 10);
      };
      const place = page.locator('.source-frame .source-place');
      const unsaved = () => page.locator('.file-tab.on .unsaved').count();
      const bigSaves = () =>
        page.evaluate(() =>
          (window.__mockSaves ?? [])
            .filter((save) => save.relPath === 'big.go')
            .map((save) => save.text),
        );
      const tabOf = page.locator('.file-tab', { hasText: 'big.go' });

      // A click puts the caret into the line, and what is typed goes into
      // the text. The tab shows that the file is not saved.
      await scrollTo(1);
      await codeOf(3).waitFor();
      await clickEnd(3);
      await page.locator('.source-field').waitFor();
      const clickedAt = (await place.innerText()).trim();
      await page.keyboard.type(' needle');
      await codeOf(3).filter({ hasText: 'needle' }).waitFor();
      check(
        /^3:\d+ · \d+$/.test(clickedAt) &&
          (await textAt(3)) === lineOf(3) + ' needle' &&
          (await unsaved()) === 1 &&
          (await source.getAttribute('data-reader')) === 'chunks',
        'a click in a large file puts the caret there, what is typed goes into the line, and the tab shows that the file is not saved',
        `${clickedAt} ${await textAt(3)}`,
      );
      // The changed line gets its colours from the highlighter: the typed
      // word is part of the comment at the end of the line.
      await codeOf(3)
        .locator('.tk-comment', { hasText: 'one line of many needle' })
        .waitFor();
      // Enter makes a new line, and the lines below it have their numbers
      // one higher.
      await page.keyboard.press('Enter');
      await page.keyboard.type('added()');
      await codeOf(4).filter({ hasText: 'added()' }).waitFor();
      const afterEnter = [await textAt(4), await textAt(5)];
      // One undo takes back the text of the new line. A second undo takes
      // back the new line and the word that was typed in front of it. Redo
      // makes both again.
      await page.keyboard.press(`${mod}+z`);
      await page.keyboard.press(`${mod}+z`);
      await codeOf(4)
        .filter({ hasText: lineOf(4) })
        .waitFor();
      const afterUndo = [await textAt(3), await textAt(4)];
      await page.keyboard.press(`${mod}+Shift+z`);
      await page.keyboard.press(`${mod}+Shift+z`);
      await codeOf(4).filter({ hasText: 'added()' }).waitFor();
      check(
        afterEnter[0] === 'added()' &&
          afterEnter[1] === lineOf(4) &&
          afterUndo[0] === lineOf(3) &&
          afterUndo[1] === lineOf(4) &&
          (await textAt(5)) === lineOf(4),
        'Enter adds a line to a large file, and undo and redo take the changes back and make them again',
        JSON.stringify({ afterEnter, afterUndo }),
      );

      // The end of the file is in a chunk that was not in memory. The
      // caret goes there, and the last line can be changed.
      await page.keyboard.press('Control+End');
      await codeOf(45_001).waitFor();
      await page.keyboard.type('// the end');
      await codeOf(45_001).filter({ hasText: '// the end' }).waitFor();
      const lastLine = await textAt(45_001);

      // The search counts the places in the changed lines and puts the
      // places of the saved file on the lines they have now.
      await page.keyboard.press(`${mod}+f`);
      await page.locator('.source-find .input').fill('needle');
      const findCount = page.locator('.source-find .find-count');
      await findCount.filter({ hasText: '1 of 1' }).waitFor();
      await page.locator('.source-find .input').fill('f41000()');
      await findCount.filter({ hasText: '1 of 1' }).waitFor();
      await codeOf(41_001).filter({ hasText: 'f41000()' }).waitFor();
      await place.filter({ hasText: '41001' }).waitFor();
      const foundAt = (await place.innerText()).trim();
      check(
        foundAt.startsWith('41001'),
        'the search of a large file with changes finds text in the changed lines and shows the places of the saved file on the lines they have now',
        foundAt,
      );
      await page.keyboard.press('Escape');

      // Closing the tab asks about the changes, and Cancel keeps the tab.
      await tabOf.locator('.file-tab-close').click();
      await page.locator('.dialog.prompt').waitFor();
      const bigAsked = await page.locator('.dialog.prompt h2').textContent();
      await page.keyboard.press('Escape');
      await page.locator('.dialog.prompt').waitFor({ state: 'detached' });
      check(
        bigAsked === 'Save the changes to big.go?' &&
          (await tabOf.count()) === 1 &&
          (await unsaved()) === 1,
        'closing the tab of a large file with changes that are not saved asks about them',
        bigAsked,
      );

      // The save writes the changed lines and copies the others.
      const savesBefore = (await bigSaves()).length;
      await codeOf(41_001).click();
      await page.keyboard.press(`${mod}+s`);
      await page
        .locator('.file-tab.on .unsaved')
        .waitFor({ state: 'detached' });
      const written = (await bigSaves()).slice(savesBefore);
      const writtenLines = (written[0] ?? '').split('\n');
      check(
        written.length === 1 &&
          writtenLines.length === 45_002 &&
          writtenLines[2] === lineOf(3) + ' needle' &&
          writtenLines[3] === 'added()' &&
          writtenLines[4] === lineOf(4) &&
          writtenLines[45_000] === lastLine &&
          writtenLines[45_001] === '' &&
          (await source.getAttribute('data-reader')) === 'chunks',
        'saving a large file writes the changed lines and every other line of the file',
        `${written.length} ${writtenLines.length} ${writtenLines.slice(2, 5).join(' | ')}`,
      );
      // The view shows the saved file, and it can be changed again.
      await scrollTo(1);
      await codeOf(4).filter({ hasText: 'added()' }).waitFor();
      await codeOf(3).locator('.tk-comment').waitFor();
      await clickEnd(4);
      await page.locator('.source-field').waitFor();
      // A key does nothing until the view has read the saved file, so the
      // key is typed until it goes into the line.
      for (let tries = 0; tries < 20; tries++) {
        await page.keyboard.type('0');
        const went = await codeOf(4)
          .filter({ hasText: 'added()0' })
          .waitFor({ timeout: 500 })
          .then(
            () => true,
            () => false,
          );
        if (went) break;
      }
      await codeOf(4).filter({ hasText: 'added()0' }).waitFor();

      // The file changes on disk while it has changes that are not saved.
      // The changes stay on screen, a bar says so, and the save is not
      // made. "Load from disk" asks and then shows the file on disk.
      await page.evaluate(() => {
        const lines = [];
        for (let at = 1; at <= 45_000; at++)
          lines.push(`func g${at}() int { return ${at} } // another file`);
        window.__mockSetFile('big.go', lines.join('\n') + '\n');
        window.__mockEditFile('big.go');
      });
      const bigBar = page.locator('.source-changed');
      await bigBar.waitFor();
      const keptOnScreen = await textAt(4);
      const savesAtChange = (await bigSaves()).length;
      await page.keyboard.press(`${mod}+s`);
      await page
        .locator('.toast.error', { hasText: 'changed on disk' })
        .first()
        .waitFor();
      const notSaved = (await bigSaves()).length === savesAtChange;
      await bigBar.getByRole('button', { name: 'Load from disk' }).click();
      await page.locator('.dialog.prompt').waitFor();
      await page
        .locator('.dialog.prompt')
        .getByRole('button', { name: 'Load from disk', exact: true })
        .click();
      await codeOf(4).filter({ hasText: 'func g4()' }).waitFor();
      check(
        keptOnScreen === 'added()0' &&
          notSaved &&
          (await bigBar.count()) === 0 &&
          (await unsaved()) === 0,
        'a large file that changed on disk keeps the changes on screen and is not saved, and "Load from disk" shows the file on disk',
        `${keptOnScreen} ${notSaved}`,
      );

      // Keys that change selected code. With all the code selected they
      // change every line of the file, also those that are not in memory.
      const linesShown = () =>
        page
          .locator('.source-line')
          .last()
          .getAttribute('data-line')
          .then(Number);
      await scrollTo(1);
      await codeOf(5).waitFor();
      const [dragFrom, dragTo] = [
        await codeOf(5).boundingBox(),
        await codeOf(8).boundingBox(),
      ];
      await page.mouse.move(dragFrom.x + 1, dragFrom.y + 10);
      await page.mouse.down();
      await page.mouse.move(dragTo.x + 1, dragTo.y + 10, { steps: 6 });
      await page.mouse.up();
      const [fifth, eighth] = [await textAt(5), await textAt(8)];
      await page.keyboard.press('Delete');
      await codeOf(5).filter({ hasText: eighth }).waitFor();
      await page.keyboard.press(`${mod}+z`);
      await codeOf(5).filter({ hasText: fifth }).waitFor();
      await clickEnd(3);
      await page.keyboard.press(`${mod}+a`);
      await page.keyboard.press('Delete');
      await page.waitForFunction(
        () => document.querySelectorAll('.source-line').length === 1,
      );
      const emptied = [await linesShown(), (await textAt(1)).trim()].join();
      await page.keyboard.press(`${mod}+z`);
      await codeOf(5).filter({ hasText: fifth }).waitFor();
      await source.evaluate((view) => (view.scrollTop = view.scrollHeight));
      await codeOf(44_999).waitFor();
      check(
        emptied === '1,' && (await unsaved()) === 0,
        'Delete removes selected lines of a large file and all of its lines, and one undo brings them back',
        `${emptied} ${await unsaved()}`,
      );
      await scrollTo(1);
      await codeOf(2).waitFor();

      // With the Vim keys on, the keys of the normal mode change the text
      // of a large file. `o` on the last line puts the caret on the new
      // last line, which the page did not hold before, and `u` takes the
      // changes back.
      const vimKeys = async (on) => {
        await page.keyboard.press(`${mod}+,`);
        await page
          .locator('.dialog.settings')
          .getByRole('tab', { name: 'Keyboard shortcuts', exact: true })
          .click();
        const box = page
          .locator('.dialog.settings label.check', { hasText: 'Vim keys' })
          .getByRole('checkbox');
        if (on) await box.check();
        else await box.uncheck();
        await page.waitForFunction(
          (wanted) => window.__mockSettings().vimKeys === wanted,
          on,
        );
        await page.getByRole('button', { name: 'Done' }).click();
        await page.locator('.dialog.settings').waitFor({ state: 'detached' });
      };
      await vimKeys(true);
      const secondLine = await textAt(2);
      await codeOf(2).click();
      await page.locator('.vim-block').waitFor();
      await page.keyboard.type('x');
      await page.locator('.file-tab.on .unsaved').waitFor();
      const afterX = await textAt(2);
      // A count can reach over more lines than the keys have at hand.
      // Every line of the file has its own number in it.
      const line502 = (await textAt(9)).replaceAll('9', '502');
      await page.keyboard.type('500dd');
      await codeOf(2).filter({ hasText: line502 }).waitFor();
      await page.keyboard.type('u');
      await codeOf(2).filter({ hasText: afterX }).waitFor();
      await page.keyboard.type('5000dd');
      await page
        .locator('.toast', { hasText: 'too far from the caret' })
        .waitFor();
      const isUnchanged = (await textAt(2)) === afterX;
      check(
        isUnchanged,
        'a count of the Vim keys works over hundreds of lines of a large file, and one that reaches too far changes nothing and says so',
      );
      await page.keyboard.type('G');
      await codeOf(45_000).waitFor();
      await page.keyboard.type('oend');
      await page.keyboard.press('Escape');
      await codeOf(45_001).filter({ hasText: 'end' }).waitFor();
      await place.filter({ hasText: '45001:' }).waitFor();
      const vimLast = await textAt(45_001);
      await page.keyboard.type('u');
      await codeOf(45_001).waitFor({ state: 'detached' });
      await page.keyboard.type('u');
      await codeOf(2).filter({ hasText: secondLine }).waitFor();
      await page
        .locator('.file-tab.on .unsaved')
        .waitFor({ state: 'detached' });
      check(
        afterX.length === secondLine.length - 1 && vimLast === 'end',
        'the Vim keys change the text of a large file, a line opened below the last line gets the caret, and undo takes the changes back',
        `${afterX} | ${vimLast}`,
      );
      await vimKeys(false);
    }

    // When the file becomes small, the reader for whole files shows it.
    await page.evaluate(() => {
      window.__mockSetFile('big.go', 'package big\n');
      window.__mockEditFile('big.go');
    });
    await page.locator('.source:not([data-reader])').waitFor();
    await codeOf(1).filter({ hasText: 'package big' }).waitFor();
    check(
      (await page.locator('.source-line').count()) === 1,
      'a file that is no longer large is shown by the reader for whole files again',
    );
    await page.keyboard.press('Alt+v');
    await page.getByRole('button', { name: 'Close big.go' }).click();
    await page.locator('.file-tab').first().waitFor({ state: 'detached' });
    await page.evaluate(() => window.__mockDeleteFile('big.go'));

    // A large file that is added to at its end, as a log is. The view
    // keeps the chunks it has, stays on its lines, and reads only the
    // lines that were added. The search keeps its place and counts the
    // new places. Every 100th line of this file holds "ERROR".
    await page.evaluate(() => {
      window.__logLine = (at) =>
        `2026-01-05 10:00:00 ${at % 100 === 0 ? 'ERROR' : 'INFO '} ` +
        `item ${at} was stored in the warehouse`;
      window.__logText = '';
      for (let at = 1; at <= 45_000; at++)
        window.__logText += window.__logLine(at) + '\n';
      window.__mockSetFile('orders.log', window.__logText);
      window.__mockChunkReads = {};
    });
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill('orders.log');
    await page.locator('.quick-row').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: 'orders.log' }).waitFor();
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await codeOf(1).filter({ hasText: 'item 1 was stored' }).waitFor();
    await source.evaluate((view) => (view.scrollTop = view.scrollHeight));
    await codeOf(45_000).filter({ hasText: 'item 45000 was' }).waitFor();
    await page.keyboard.press(`${mod}+f`);
    await page.getByLabel('Find in this file').fill('ERROR');
    await found.filter({ hasText: '450 of 450' }).waitFor();
    const chunkReads = () =>
      page.evaluate(() => JSON.stringify(window.__mockChunkReads));
    const before = { top: await firstInView(), reads: await chunkReads() };
    // 500 more lines, and the start of a line after them.
    await page.evaluate(() => {
      for (let at = 45_001; at <= 45_500; at++)
        window.__logText += window.__logLine(at) + '\n';
      window.__logText += '2026-01-05 10:00:01 INFO  item 45501 was st';
      window.__mockSetFile('orders.log', window.__logText);
      window.__mockEditFile('orders.log');
    });
    await found.filter({ hasText: '450 of 455' }).waitFor();
    await codeOf(45_001).filter({ hasText: 'item 45001 was' }).waitFor();
    const grown = { top: await firstInView(), reads: await chunkReads() };
    check(
      grown.top === before.top &&
        before.reads === '{"orders.log:0":1,"orders.log:1":1}' &&
        grown.reads ===
          '{"orders.log:0":1,"orders.log:1":1,"orders.log:1:from":1}',
      'a large file that is added to keeps its chunks, its place and its search, and reads only the added lines',
      `${before.top} ${grown.top} ${before.reads} ${grown.reads}`,
    );
    // The last line had no line feed. It is read again when it has one.
    await source.evaluate((view) => (view.scrollTop = view.scrollHeight));
    await codeOf(45_501)
      .filter({ hasText: /item 45501 was st$/ })
      .waitFor();
    await page.evaluate(() => {
      window.__logText += 'ored in the warehouse\n';
      window.__mockSetFile('orders.log', window.__logText);
      window.__mockEditFile('orders.log');
    });
    await codeOf(45_501)
      .filter({ hasText: 'item 45501 was stored in the warehouse' })
      .waitFor();
    check(
      (await page.locator('.source-line').last().getAttribute('data-line')) ===
        '45501' &&
        (await chunkReads()) ===
          '{"orders.log:0":1,"orders.log:1":1,"orders.log:1:from":2}',
      'a last line that was not finished is read again when it is',
      await chunkReads(),
    );
    await page.keyboard.press('Escape');
    await page.keyboard.press('Alt+v');
    await page.getByRole('button', { name: 'Close orders.log' }).click();
    await page.locator('.file-tab').first().waitFor({ state: 'detached' });
    await page.evaluate(() => window.__mockDeleteFile('orders.log'));

    // The log view. The user turns it on for a file with the log button
    // of the toolbar. The file is then shown by the reader for large
    // files whatever its size, and the view follows it as it grows.
    await page.evaluate(() => {
      window.__logText = '';
      for (let at = 1; at <= 3000; at++)
        window.__logText += window.__logLine(at) + '\n';
      window.__mockSetFile('app.log', window.__logText);
    });
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill('app.log');
    await page.locator('.quick-row').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: 'app.log' }).waitFor();
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await page.locator('.source:not([data-reader])').waitFor();
    const logButton = page.getByRole('button', {
      name: 'Treat this file as a log',
    });
    const logLines = page.locator('.log-bar-lines');
    const follow = page.locator('.log-follow');
    await logButton.click();
    await page.locator('.source[data-reader="chunks"]').waitFor();
    await logLines.filter({ hasText: '3,000 lines' }).waitFor();
    // The place of the line cursor, in the bottom right corner of the
    // view. The Vim keys are off here, so the view says nothing until a
    // line is clicked. Then it gives the number of that line and the byte
    // of the file at which the line starts.
    {
      const corner = page.locator('.source-frame .source-place');
      const before = await corner.count();
      const second = await page
        .locator('.source-line[data-line="2"] .source-text')
        .boundingBox();
      await page.mouse.click(second.x + second.width + 30, second.y + 10);
      await corner.waitFor();
      const wanted = await page.evaluate(
        () => `2 · ${window.__logLine(1).length + 1}`,
      );
      const said = (await corner.innerText()).trim();
      check(
        before === 0 && said === wanted,
        'the reader for large files gives the line that was clicked and the byte it starts at, in the bottom right corner',
        `${before} / ${said} / ${wanted}`,
      );
    }
    // A button of the toolbar that is on has its icon in the main colour
    // and no background, and the log button is as tall as the Source
    // button beside it and at the same height.
    const lookOf = (selector) =>
      page.locator(selector).evaluate((button) => {
        const style = getComputedStyle(button);
        const box = button.getBoundingClientRect();
        return {
          background: style.backgroundColor,
          colour: style.color,
          top: box.top,
          height: box.height,
        };
      });
    const logLook = await lookOf('.toolbar .tab.log-tab.on');
    const sourceLook = await lookOf('.toolbar .tab.source-tab.on');
    const mainColour = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--main)';
      document.body.append(probe);
      const colour = getComputedStyle(probe).color;
      probe.remove();
      return colour;
    });
    check(
      logLook.background === 'rgba(0, 0, 0, 0)' &&
        sourceLook.background === 'rgba(0, 0, 0, 0)' &&
        logLook.colour === mainColour &&
        sourceLook.colour === mainColour &&
        logLook.top === sourceLook.top &&
        logLook.height === sourceLook.height,
      'a button of the toolbar that is on has the main colour and no background, and the log button is in line with the Source button',
      JSON.stringify([logLook, sourceLook, mainColour]),
    );
    check(
      (await logButton.getAttribute('aria-pressed')) === 'true' &&
        (await follow.getAttribute('aria-pressed')) === 'false',
      'the log button shows a small file in the log view, which does not keep to the end of a long file by itself',
    );
    // Lines that are added while the view is not at the end are counted,
    // and the view stays where it is. The change is not reported with the
    // changes of the folders.
    const reportsBefore = await page.evaluate(() => window.__mockFsReports);
    const addLines = (from, to) =>
      page.evaluate(
        ([from, to]) => {
          for (let at = from; at <= to; at++)
            window.__logText += window.__logLine(at) + '\n';
          window.__mockSetFile('app.log', window.__logText);
          window.__mockEditFile('app.log');
        },
        [from, to],
      );
    await addLines(3001, 3005);
    await logLines.filter({ hasText: '3,005 lines' }).waitFor();
    const newLines = page.locator('.log-new');
    await newLines.filter({ hasText: '5 new lines' }).waitFor();
    await shot('02c-log-view');
    check(
      (await firstInView()) === 1 &&
        (await page.evaluate(() => window.__mockFsReports)) === reportsBefore,
      'lines that are added to a log are counted in its bar, the view stays where it is, and the folders report no change',
    );
    // The count is a button that goes to the end and follows the file.
    await newLines.click();
    await codeOf(3005).filter({ hasText: 'item 3005 was' }).waitFor();
    await addLines(3006, 3008);
    await codeOf(3008).filter({ hasText: 'item 3008 was' }).waitFor();
    const lastInView = await source.evaluate((view) => {
      const bottom = view.getBoundingClientRect().bottom;
      const rows = [...view.querySelectorAll('.source-line')].filter(
        (one) => one.getBoundingClientRect().bottom <= bottom + 1,
      );
      return Number(rows[rows.length - 1].dataset.line);
    });
    check(
      lastInView === 3008 &&
        (await follow.getAttribute('aria-pressed')) === 'true' &&
        (await newLines.count()) === 0,
      'a log that is followed keeps its last line in view as it grows',
      String(lastInView),
    );
    // Scrolling away from the end stops following.
    await source.evaluate((view) => (view.scrollTop = 0));
    await codeOf(1).waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector('.log-follow').getAttribute('aria-pressed') ===
        'false',
    );
    // A file that is written over is not read again. The view keeps its
    // lines and asks what to do.
    const writeOver = (text) =>
      page.evaluate((text) => {
        window.__logText = text;
        window.__mockSetFile('app.log', text);
        window.__mockEditFile('app.log');
      }, text);
    const readsBefore = await chunkReads();
    await writeOver('written over 1\nwritten over 2\n');
    const changed = page.locator('.log-changed');
    await changed.waitFor();
    await shot('02d-log-changed');
    check(
      (await logLines.textContent()) === '3,008 lines' &&
        (await codeOf(1).textContent()).includes('item 1 was') &&
        (await chunkReads()) === readsBefore,
      'a log that was written over keeps its lines on screen and is not read again',
    );
    await changed.getByRole('button', { name: 'Read again' }).click();
    await codeOf(1).filter({ hasText: 'written over 1' }).waitFor();
    await logLines.filter({ hasText: '2 lines' }).waitFor();
    check(
      (await changed.count()) === 0,
      'reading a log again shows the file as it is now',
    );
    await writeOver('not a log\n');
    await changed.waitFor();
    await changed
      .getByRole('button', { name: 'Turn the log view off' })
      .click();
    await page.locator('.source:not([data-reader])').waitFor();
    await codeOf(1).filter({ hasText: 'not a log' }).waitFor();
    check(
      (await page.locator('.log-bar').count()) === 0 &&
        (await logButton.getAttribute('aria-pressed')) === 'false',
      'turning the log view off shows the file in the reader for whole files',
    );
    await page.keyboard.press('Alt+v');
    await page.getByRole('button', { name: 'Close app.log' }).click();
    await page.locator('.file-tab').first().waitFor({ state: 'detached' });
    await page.evaluate(() => window.__mockDeleteFile('app.log'));

    // Line syntax. The user chooses a syntax for a file in the log view,
    // and the lines get the colours of its rules.
    const openByName = async (name) => {
      await page.keyboard.press(`${mod}+KeyP`);
      await page.locator('.dialog.quick .input').fill(name);
      await page.locator('.quick-row').first().waitFor();
      await page.keyboard.press('Enter');
      await page.locator('.file-tab.on', { hasText: name }).waitFor();
      await page.getByRole('button', { name: 'Source', exact: true }).click();
    };
    // A file with one line that is wider than the view, and enough short
    // lines after it that the wide line is not in the page when the view
    // shows the end of the file.
    await page.evaluate(() =>
      window.__mockSetFile(
        'wide.log',
        `short\n${'wide '.repeat(400)}end\n${'short\n'.repeat(400)}`,
      ),
    );
    await openByName('wide.log');
    // Scrolls the source view on screen to the right end of line 2 and then
    // to the end of the file, and moves the wheel over the place the
    // pointer is put at. Returns what the view and the first tick that
    // matches `tickSelector` are like after each step.
    const scrollPastWideLine = async (
      viewSelector,
      tickSelector,
      pointerFromRight,
    ) => {
      const look = () =>
        page.evaluate(
          ([viewSelector, tickSelector]) => {
            const view = document.querySelector(viewSelector);
            const frame = view.closest('.source-frame').getBoundingClientRect();
            const tick = document.querySelector(tickSelector);
            return {
              left: view.scrollLeft,
              top: view.scrollTop,
              tickInView: view.contains(tick),
              tickFromEdge: Math.round(
                frame.right - tick.getBoundingClientRect().right,
              ),
              frameRight: frame.right,
              frameTop: frame.top,
            };
          },
          [viewSelector, tickSelector],
        );
      await page.evaluate((viewSelector) => {
        const view = document.querySelector(viewSelector);
        view.scrollLeft = view.scrollWidth;
      }, viewSelector);
      const atWideLine = await look();
      await page.evaluate((viewSelector) => {
        const view = document.querySelector(viewSelector);
        view.scrollTop = view.scrollHeight;
      }, viewSelector);
      await page
        .locator('.source-line[data-line="2"]')
        .waitFor({ state: 'detached' });
      const atEnd = await look();
      await page.mouse.move(
        atEnd.frameRight - pointerFromRight,
        atEnd.frameTop + 4,
      );
      await page.mouse.wheel(0, -200);
      await page.waitForFunction(
        ([viewSelector, top]) =>
          document.querySelector(viewSelector).scrollTop < top,
        [viewSelector, atEnd.top],
      );
      const afterWheel = await look();
      await page.evaluate((viewSelector) => {
        const view = document.querySelector(viewSelector);
        view.scrollTop = 0;
      }, viewSelector);
      await page.locator('.source-line[data-line="2"]').waitFor();
      return { atWideLine, atEnd, afterWheel };
    };
    // The source view of a file that is not treated as a log. A bookmark
    // on line 1 gives the file a tick.
    await page.locator('.source:not([data-reader])').waitFor();
    const firstNumber = page.locator('.source-line[data-line="1"] .source-num');
    await firstNumber.dblclick();
    await page.locator('.source-tick').waitFor();
    const plainView = await scrollPastWideLine(
      '.source:not([data-reader])',
      '.source-tick',
      22,
    );
    check(
      plainView.atWideLine.left > 0 &&
        plainView.atEnd.left === plainView.atWideLine.left &&
        plainView.atEnd.top > 0,
      'the source view stays scrolled sideways when the long line it was scrolled for is no longer in the page',
      JSON.stringify(plainView),
    );
    check(
      !plainView.atEnd.tickInView &&
        plainView.atWideLine.tickFromEdge === 16 &&
        plainView.atEnd.tickFromEdge === 16 &&
        plainView.afterWheel.top < plainView.atEnd.top,
      'a tick of the source view is outside the element that scrolls, 16 pixels from the right edge, and the wheel over it scrolls the code',
      JSON.stringify(plainView),
    );
    await firstNumber.dblclick();
    await page.locator('.source-tick').waitFor({ state: 'detached' });
    // The ticks of the log view are drawn on a strip at the right edge,
    // beside the element that scrolls. The text of a line that is wider
    // than the view ends left of that strip when the view is scrolled to
    // its end.
    await logButton.click();
    await page.locator('.source[data-reader="chunks"]').waitFor();
    await page.locator('.source-line[data-line="2"]').waitFor();
    // A file without a tick has no strip. A search gives the file a tick,
    // and with it a strip.
    const stripCount = () => page.locator('.source-tick-margin').count();
    const noStripYet = (await stripCount()) === 0;
    await page.keyboard.press(`${mod}+f`);
    await page.getByLabel('Find in this file').fill('end');
    await page.locator('.source-tick.found').waitFor();
    const wide = await page.evaluate(() => {
      const view = document.querySelector('.source[data-reader="chunks"]');
      view.scrollLeft = view.scrollWidth;
      const text = document.querySelector(
        '.source-line[data-line="2"] .source-text',
      );
      const letters = document.createRange();
      letters.selectNodeContents(text);
      const strip = document
        .querySelector('.source-tick-margin')
        .getBoundingClientRect();
      const frame = view.closest('.source-frame').getBoundingClientRect();
      return {
        textEnd: Math.round(letters.getBoundingClientRect().right),
        stripLeft: Math.round(strip.left),
        stripRight: Math.round(strip.right),
        stripHeight: Math.round(strip.height),
        stripWidth: Math.round(strip.width),
        stripInView: view.contains(document.querySelector('.source-ticks')),
        viewRight: Math.round(view.getBoundingClientRect().right),
        frameRight: Math.round(frame.right),
        frameHeight: Math.round(frame.height),
        scrolled: view.scrollLeft > 0,
      };
    });
    check(
      noStripYet &&
        wide.scrolled &&
        wide.stripWidth === 27 &&
        wide.textEnd <= wide.stripLeft &&
        wide.viewRight === wide.stripLeft &&
        wide.stripRight === wide.frameRight &&
        wide.stripHeight === wide.frameHeight &&
        !wide.stripInView,
      'the strip of the ticks of a log is beside the element that scrolls, and the text of a long line ends left of it',
      JSON.stringify(wide),
    );
    const logView = await scrollPastWideLine(
      '.source[data-reader="chunks"]',
      '.source-tick.found',
      6,
    );
    check(
      logView.atWideLine.left > 0 &&
        logView.atEnd.left === logView.atWideLine.left &&
        logView.atEnd.top > 0,
      'the log view stays scrolled sideways when the long line it was scrolled for is no longer in the page',
      JSON.stringify(logView),
    );
    check(
      logView.atWideLine.tickFromEdge === 18 &&
        logView.atEnd.tickFromEdge === 18 &&
        logView.afterWheel.top < logView.atEnd.top,
      'the ticks of a log stay 18 pixels from the right edge while the view is scrolled sideways, and the wheel over the strip scrolls the lines',
      JSON.stringify(logView),
    );
    await page.keyboard.press('Escape');
    await page.locator('.source-tick-margin').waitFor({ state: 'detached' });
    // The Wrap button of the log bar. With it on, the wide line is drawn
    // on several rows and still counts as one line, and the view does not
    // scroll sideways.
    const wrapButton = page.locator('.log-wrap');
    await wrapButton.click();
    await page.locator('.source-rows.wrap').waitFor();
    const wrappedLook = () =>
      page.evaluate(() => {
        const view = document.querySelector('.source[data-reader="chunks"]');
        const box = view.getBoundingClientRect();
        const rowOf = (line) =>
          view
            .querySelector(`.source-rows .source-line[data-line="${line}"]`)
            ?.getBoundingClientRect();
        const lines = [...view.querySelectorAll('.source-rows .source-line')];
        const last = lines[lines.length - 1];
        return {
          sideways: view.scrollWidth - view.clientWidth,
          short: rowOf(1)?.height,
          wide: rowOf(2)?.height,
          wideEnd: rowOf(2)?.bottom,
          thirdTop: rowOf(3)?.top,
          lastLine: Number(last.dataset.line),
          lastEnd: Math.round(last.getBoundingClientRect().bottom - box.bottom),
        };
      });
    const wrapped = await wrappedLook();
    check(
      (await wrapButton.getAttribute('aria-pressed')) === 'true' &&
        wrapped.sideways === 0 &&
        wrapped.wide >= 3 * wrapped.short &&
        wrapped.wideEnd === wrapped.thirdTop,
      'with Wrap on, a line of a log that is wider than the view is drawn on several rows, and the view does not scroll sideways',
      JSON.stringify(wrapped),
    );
    await page.evaluate(() => {
      const view = document.querySelector('.source[data-reader="chunks"]');
      view.scrollTop = view.scrollHeight;
    });
    await page.locator('.source-rows .source-line[data-line="402"]').waitFor();
    await page.waitForFunction(() =>
      document.querySelector('.log-follow').classList.contains('on'),
    );
    const wrappedEnd = await wrappedLook();
    check(
      wrappedEnd.lastLine === 402 && Math.abs(wrappedEnd.lastEnd) <= 1,
      'with Wrap on, the last line of a log ends at the bottom edge of the view when the view is scrolled to its end',
      JSON.stringify(wrappedEnd),
    );
    // The rows of the filtered view wrap as well.
    const wrapFilter = page.getByRole('textbox', { name: 'Filter the lines' });
    await wrapFilter.fill('wide');
    await page.locator('.log-filter-rows.wrap .flt-row .flt-text').waitFor();
    const wrappedRows = await page.evaluate(() => {
      const view = document.querySelector('.log-filter');
      const row = view.querySelector('.log-filter-rows .flt-row');
      const number = row.querySelector('.flt-num').getBoundingClientRect();
      return {
        sideways: view.scrollWidth - view.clientWidth,
        row: row.getBoundingClientRect().height,
        number: number.height,
      };
    });
    check(
      wrappedRows.sideways === 0 && wrappedRows.row >= 3 * wrappedRows.number,
      'with Wrap on, a row of the filtered view that is wider than the view is drawn on several rows',
      JSON.stringify(wrappedRows),
    );
    await wrapFilter.fill('');
    await page.locator('.log-filter').waitFor({ state: 'detached' });
    await wrapButton.click();
    await page.locator('.source-rows.wrap').waitFor({ state: 'detached' });
    const unwrapped = await wrappedLook();
    check(
      (await wrapButton.getAttribute('aria-pressed')) === 'false' &&
        unwrapped.sideways > 0,
      'with Wrap off again, the view of a log scrolls sideways as before',
      JSON.stringify(unwrapped),
    );
    // The file is removed again, so that the checks below find the files
    // and the logs they expect.
    await logButton.click();
    await page.locator('.source:not([data-reader])').waitFor();
    await page.getByRole('button', { name: 'Close wide.log' }).click();
    await page.locator('.file-tab').first().waitFor({ state: 'detached' });
    await page.evaluate(() => window.__mockDeleteFile('wide.log'));

    const levelsLog =
      '2026-12-05 10:00:00 INFO  started\n' +
      '2026-12-05 10:00:01 WARN  disk is nearly full\n' +
      '2026-12-05 10:00:02 ERROR write failed req=00ff\n' +
      '\tat write (store.go:12)\n' +
      '2026-12-05 10:00:03 INFO  fine again\n';
    await page.evaluate((text) => {
      window.__levelsText = text;
      window.__mockSetFile('levels.log', text);
    }, levelsLog);
    await openByName('levels.log');
    await logButton.click();
    await page.locator('.source[data-reader="chunks"]').waitFor();
    const rowOf = (line) => page.locator(`.source-line[data-line="${line}"]`);
    const syntaxButton = page.locator('.log-syntax');
    const pickSyntax = async (name) => {
      await syntaxButton.click();
      await page.locator('.menu-item', { hasText: name }).click();
    };
    check(
      (await syntaxButton.textContent()).includes('No syntax') &&
        (await rowOf(3).getAttribute('class')) === 'source-line ',
      'a file in the log view has no syntax until the user chooses one',
      await rowOf(3).getAttribute('class'),
    );
    await pickSyntax('Log levels');
    await page.locator('.source-line.lp-error[data-line="3"]').waitFor();
    check(
      (await syntaxButton.textContent()).includes('Log levels') &&
        (await rowOf(2).getAttribute('class')).includes('lp-warn') &&
        !(await rowOf(1).getAttribute('class')).includes('lp-row') &&
        !(await rowOf(4).getAttribute('class')).includes('lp-row') &&
        (await rowOf(1).locator('.lp.lp-dim').textContent()) ===
          '2026-12-05 10:00:00',
      'the rules of a syntax colour whole lines and places in lines',
    );
    // A line that is added is painted, and the lines that were painted
    // are not asked for again.
    await page.evaluate(() => {
      window.__levelsText += '2026-12-05 10:00:04 FATAL out of memory\n';
      window.__mockSetFile('levels.log', window.__levelsText);
      window.__mockEditFile('levels.log');
    });
    await page.locator('.source-line.lp-error[data-line="6"]').waitFor();
    check(
      (await rowOf(3).getAttribute('class')).includes('lp-error'),
      'a line that is added to a log gets the colours of the syntax',
    );
    await shot('02e-log-syntax');

    // The lines the syntax paints as errors and warnings are counted in
    // the log bar and have ticks at the right edge of the view.
    const levels = page.locator('.log-bar-levels');
    await levels.filter({ hasText: /2\s+errors/ }).waitFor();
    check(
      /1\s+warning$/.test((await levels.textContent()).trim()) &&
        (await page.locator('.source-tick.level.error').count()) === 2 &&
        (await page.locator('.source-tick.level.warn').count()) === 1,
      'the errors and the warnings of a log are counted and have ticks beside the scroll bar',
      await levels.textContent(),
    );
    const ticksInStrip = await page.evaluate(() => {
      const strip = document
        .querySelector('.source-tick-margin')
        .getBoundingClientRect();
      const ticks = [...document.querySelectorAll('.source-tick')];
      return (
        Math.round(strip.width) === 19 &&
        ticks.every((tick) => {
          const box = tick.getBoundingClientRect();
          return box.left >= strip.left && box.right <= strip.right;
        })
      );
    });
    check(
      ticksInStrip,
      'every tick of a log is on a narrow strip at the right edge of the view, and none is over the text',
    );

    // The filter shows only the lines that match, with the numbers they
    // have in the file.
    const filterBox = page.getByRole('textbox', { name: 'Filter the lines' });
    const filtered = page.locator('.log-filter');
    const filterCount = page.locator('.log-filter-count');
    const shownLines = () => filtered.locator('.flt-num').allTextContents();
    await filterBox.fill('info');
    await filterCount.filter({ hasText: '2 of 6 lines' }).waitFor();
    await filtered.locator('.flt-row[data-row="1"] .flt-num').waitFor();
    check(
      (await shownLines()).join() === '1,5' &&
        (await filtered.locator('.flt-hit').first().textContent()) === 'INFO' &&
        (await filtered
          .locator('.flt-row[data-row="0"] .lp.lp-dim')
          .textContent()) === '2026-12-05 10:00:00' &&
        !(await page.locator('.source').isVisible()),
      'the filter of a log shows the lines that match in place of the lines of the file',
      (await shownLines()).join(),
    );
    await page
      .getByRole('button', { name: 'Show the lines that do not match' })
      .click();
    await filterCount.filter({ hasText: '4 of 6 lines' }).waitFor();
    await filtered.locator('.flt-row[data-row="3"] .flt-num').waitFor();
    check(
      (await shownLines()).join() === '2,3,4,6' &&
        (
          await filtered.locator('.flt-row[data-row="1"]').getAttribute('class')
        ).includes('lp-error'),
      'the filter can show the lines that do not match, in the colours of the syntax',
      (await shownLines()).join(),
    );
    await page
      .getByRole('button', { name: 'Show the lines that do not match' })
      .click();
    await page
      .getByRole('button', { name: 'Read the text as a pattern' })
      .click();
    await filterBox.fill('(');
    const filterProblem = page.locator('.log-filter-problem');
    await filterProblem.waitFor();
    await filterBox.fill('WARN|FATAL');
    await filterCount.filter({ hasText: '2 of 6 lines' }).waitFor();
    check(
      (await filterProblem.count()) === 0 &&
        (await shownLines()).join() === '2,6',
      'the filter reads a pattern, and says so when it cannot read one',
      (await shownLines()).join(),
    );
    // The filter follows the file as it grows.
    await page.evaluate(() => {
      window.__levelsText += '2026-12-05 10:00:05 FATAL again\n';
      window.__mockSetFile('levels.log', window.__levelsText);
      window.__mockEditFile('levels.log');
    });
    await filterCount.filter({ hasText: '3 of 7 lines' }).waitFor();
    await filtered.locator('.flt-row[data-row="2"] .flt-num').waitFor();
    check(
      (await shownLines()).join() === '2,6,7',
      'a line that is added to a log and matches the filter is shown',
      (await shownLines()).join(),
    );
    await shot('02g-log-filter');
    // A click on the number of a line shows that line in the file. The
    // filter keeps its text and is turned on again with its count.
    await filtered
      .getByRole('button', { name: 'Show line 6 in the file' })
      .click();
    await page.locator('.source-line.ref[data-line="6"]').waitFor();
    check(
      (await filtered.count()) === 0 &&
        (await filterCount.getAttribute('aria-pressed')) === 'false' &&
        (await filterBox.inputValue()) === 'WARN|FATAL',
      'a click on the number of a filtered line shows the line in the file',
    );
    await filterCount.click();
    await filtered.locator('.flt-row[data-row="2"] .flt-num').waitFor();
    await filterBox.press('Escape');
    await filtered.waitFor({ state: 'detached' });
    check(
      (await filterBox.inputValue()) === '' &&
        (await page.locator('.source').isVisible()) &&
        (await filterCount.count()) === 0,
      'Escape in the box of the filter shows every line again',
    );
    await page
      .getByRole('button', { name: 'Read the text as a pattern' })
      .click();

    // The table shows the lines as rows with the fields the syntax names.
    const tableButton = page.locator('.log-table-toggle');
    const table = page.locator('.log-table');
    const tableCount = table.locator('.tbl-count');
    const cellsOf = (column) =>
      table
        .locator(`.tbl-row .tbl-td:nth-child(${column + 2})`)
        .allTextContents();
    await tableButton.click();
    await tableCount.filter({ hasText: '7 rows' }).waitFor();
    await table.locator('.tbl-row[data-row="6"] .tbl-td.num').waitFor();
    check(
      (await table.locator('.tbl-sort').allTextContents()).join() ===
        'time,level,message' &&
        (await cellsOf(1)).join() === 'INFO,WARN,ERROR,,INFO,FATAL,FATAL' &&
        (await cellsOf(2))[1] === 'disk is nearly full' &&
        !(await page.locator('.source').isVisible()),
      'the table of a log shows its lines as rows with the fields of the syntax',
      (await cellsOf(1)).join(),
    );
    // A click on the name of a column sorts by it, and a row without a
    // value comes last in both directions.
    await table.getByRole('button', { name: 'Sort by level' }).click();
    await table.locator('.tbl-arrow', { hasText: '▲' }).waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector('.log-table .tbl-row .tbl-td:nth-child(3)')
          ?.textContent === 'ERROR',
    );
    const rising = (await cellsOf(1)).join();
    await table.getByRole('button', { name: 'Sort by level' }).click();
    await page.waitForFunction(
      () =>
        document.querySelector('.log-table .tbl-row .tbl-td:nth-child(3)')
          ?.textContent === 'WARN',
    );
    check(
      rising === 'ERROR,FATAL,FATAL,INFO,INFO,WARN,' &&
        (await cellsOf(1)).join() === 'WARN,INFO,INFO,FATAL,FATAL,ERROR,',
      'a click on the name of a column sorts the table by it',
      rising + ' / ' + (await cellsOf(1)).join(),
    );
    await table.getByRole('button', { name: 'Sort by level' }).click();
    await table.locator('.tbl-arrow').waitFor({ state: 'detached' });
    // What a column holds, and a filter from one of its values.
    await table
      .getByRole('button', { name: 'What the column level holds' })
      .click();
    const panel = table.locator('.tbl-panel');
    await panel.locator('.tbl-top-row').first().waitFor();
    check(
      (await panel.locator('.tbl-panel-line').textContent())
        .replace(/\s+/g, ' ')
        .includes('6 rows with a value · 4 different · 1 without') &&
        (await panel.locator('.tbl-top-row').first().textContent()).includes(
          'FATAL',
        ),
      'the panel of a column counts its values and lists the most frequent',
      await panel.locator('.tbl-panel-line').textContent(),
    );
    await shot('02h-log-table');
    await panel.locator('.tbl-top-row', { hasText: 'FATAL' }).click();
    await tableCount.filter({ hasText: '2 rows' }).waitFor();
    await panel.waitFor({ state: 'detached' });
    check(
      (await table.locator('.tbl-chip').textContent())
        .replace(/\s+/g, ' ')
        .includes('level is “FATAL”') &&
        (await tableCount.textContent()).replace(/\s+/g, ' ').trim() ===
          '2 rows of 7' &&
        (await panel.count()) === 0,
      'a click on a value of a column filters the table by it',
      await tableCount.textContent(),
    );
    // The table is a picture of the file. Lines that are added are
    // counted beside it and taken in with Refresh.
    await page.evaluate(() => {
      window.__levelsText += '2026-12-05 10:00:06 FATAL a third time\n';
      window.__mockSetFile('levels.log', window.__levelsText);
      window.__mockEditFile('levels.log');
    });
    const tableAdded = table.locator('.tbl-added');
    await tableAdded.filter({ hasText: '1 new line' }).waitFor();
    const rowsBefore = (await cellsOf(2)).length;
    await table.getByRole('button', { name: 'Refresh' }).click();
    await tableCount.filter({ hasText: '3 rows' }).waitFor();
    check(
      rowsBefore === 2 &&
        (await tableAdded.count()) === 0 &&
        (await cellsOf(2))[2] === 'a third time',
      'the table stays as it is while the log grows, and Refresh takes the new lines in',
    );
    // A row shows all of its entry, and its number shows the line in the
    // file. The table keeps its filter meanwhile.
    await table.getByRole('textbox', { name: 'Search the rows' }).fill('third');
    await tableCount.filter({ hasText: '1 row' }).waitFor();
    await table.locator('.tbl-row[data-row="0"] .tbl-td').nth(2).click();
    const detail = table.locator('.tbl-detail');
    await detail.locator('.tbl-text', { hasText: 'a third time' }).waitFor();
    check(
      (await detail.locator('.tbl-panel-name').textContent()) === 'Line 8' &&
        (await detail.locator('.tbl-fields dd').allTextContents())[1] ===
          'FATAL',
      'a click on a row of the table shows the fields and the lines of its entry',
    );
    await table
      .getByRole('button', { name: 'Show line 8 in the file' })
      .click();
    await page.locator('.source-line.ref[data-line="8"]').waitFor();
    check(
      !(await table.isVisible()) &&
        (await tableButton.getAttribute('aria-pressed')) === 'false',
      'a click on the number of a row shows its line in the file',
    );
    await tableButton.click();
    await tableCount.filter({ hasText: '1 row' }).waitFor();
    check(
      (await table.isVisible()) &&
        (await table.locator('.tbl-chip').count()) === 1,
      'the table that is shown again has the filters it had',
    );
    await tableButton.click();
    await table.waitFor({ state: 'detached' });

    // The columns of the table can be put in another order. The order
    // belongs to the view: the syntax is not changed.
    await tableButton.click();
    await tableCount.filter({ hasText: '8 rows' }).waitFor();
    await table.locator('.tbl-row[data-row="7"] .tbl-td.num').waitFor();
    const headNames = async () =>
      (await table.locator('.tbl-sort').allTextContents())
        .map((name) => name.trim())
        .join();
    const sortButton = (name) =>
      table.getByRole('button', { name: `Sort by ${name}` });
    const middleOf = async (locator) => {
      const box = await locator.boundingBox();
      return [box.x + box.width / 2, box.y + box.height / 2];
    };
    const [fromX, fromY] = await middleOf(sortButton('message'));
    const levelBox = await sortButton('level').boundingBox();
    await page.mouse.move(fromX, fromY);
    await page.mouse.down();
    await page.mouse.move(fromX - 20, fromY, { steps: 3 });
    await page.mouse.move(levelBox.x + 2, fromY, { steps: 6 });
    const dropShown = await table.locator('.tbl-th.drop-before').count();
    await page.mouse.up();
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.log-table .tbl-sort')]
          .map((one) => one.textContent.trim())
          .join() === 'time,message,level',
    );
    check(
      dropShown === 1 &&
        (await cellsOf(1))[1] === 'disk is nearly full' &&
        (await cellsOf(2))[1] === 'WARN' &&
        (await table.locator('.tbl-arrow').count()) === 0,
      'dragging the name of a column moves the column, and does not sort the table',
      await headNames(),
    );
    await sortButton('time').focus();
    await page.keyboard.press('Alt+ArrowRight');
    await page.keyboard.press('Alt+ArrowRight');
    check(
      (await headNames()) === 'message,level,time' &&
        (await cellsOf(0))[1] === 'disk is nearly full',
      'Alt with an arrow key moves the column whose name has the focus',
      await headNames(),
    );
    // The line at the right edge of the name of a column changes the
    // width of the column, for its name and for its cells.
    const levelHandle = table.getByRole('separator', {
      name: 'Change the width of the column level',
    });
    const widthOf = (selector) =>
      table
        .locator(selector)
        .first()
        .evaluate((cell) => cell.getBoundingClientRect().width);
    const levelHead = '.tbl-th[data-col="1"]';
    // The columns are message, level, time: level is the second of a row,
    // after the number of the line.
    const levelCell = '.tbl-row .tbl-td:nth-child(3)';
    const headBefore = await widthOf(levelHead);
    const [handleX, handleY] = await middleOf(levelHandle);
    await page.mouse.move(handleX, handleY);
    await page.mouse.down();
    await page.mouse.move(handleX + 40, handleY, { steps: 4 });
    await page.mouse.move(handleX + 120, handleY, { steps: 4 });
    await page.mouse.up();
    const headDragged = await widthOf(levelHead);
    check(
      Math.abs(headDragged - headBefore - 120) < 4 &&
        Math.abs((await widthOf(levelCell)) - headDragged) < 1 &&
        (await headNames()) === 'message,level,time' &&
        (await table.locator('.tbl-arrow').count()) === 0,
      'dragging the right edge of the name of a column makes the column wider, and neither moves nor sorts it',
      `${headBefore} -> ${headDragged}`,
    );
    await levelHandle.focus();
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    const headKeyed = await widthOf(levelHead);
    check(
      headKeyed < headDragged - 30 &&
        headKeyed > headDragged - 60 &&
        Math.abs((await widthOf(levelCell)) - headKeyed) < 1,
      'the arrow keys on the edge of a column change its width one character at a time, and five with Shift',
      `${headDragged} -> ${headKeyed}`,
    );
    await page.mouse.move(0, 0);
    // The tip of the last column is aligned to its right edge, so that it
    // stays inside the window.
    const lastSigma = table.getByRole('button', {
      name: 'What the column time holds',
    });
    await lastSigma.hover();
    const tipInside = await lastSigma.evaluate((button) => {
      const tip = getComputedStyle(button, '::after');
      const box = button.getBoundingClientRect();
      // A tip that is aligned to the right edge of its button ends there.
      return (
        button.classList.contains('tip-end') &&
        tip.right === '0px' &&
        box.right <= window.innerWidth
      );
    });
    check(
      tipInside,
      'the tip of the last column of the table ends at the right edge of its button',
    );
    await page.mouse.move(0, 0);
    await sortButton('message').click();
    await table.locator('.tbl-arrow', { hasText: '▲' }).waitFor();
    check(
      (await headNames()).startsWith('message'),
      'a click on the name of a column still sorts by it after a column was moved',
    );
    await sortButton('message').click();
    await sortButton('message').click();
    await table.locator('.tbl-arrow').waitFor({ state: 'detached' });
    await tableButton.click();
    await table.waitFor({ state: 'detached' });

    // The numbers of errors and warnings in the log bar are buttons that
    // show only the lines of their kind.
    const onlyErrors = levels.getByRole('button', {
      name: 'Show only the errors',
    });
    const onlyWarnings = levels.getByRole('button', {
      name: 'Show only the warnings',
    });
    await onlyErrors.click();
    await filterCount.filter({ hasText: '4 of 8 lines' }).waitFor();
    await filtered.locator('.flt-row[data-row="3"] .flt-num').waitFor();
    const errorsOnly = (await shownLines()).join();
    await onlyWarnings.click();
    await filterCount.filter({ hasText: '5 of 8 lines' }).waitFor();
    await filtered.locator('.flt-row[data-row="4"] .flt-num').waitFor();
    check(
      errorsOnly === '3,6,7,8' &&
        (await shownLines()).join() === '2,3,6,7,8' &&
        (await onlyErrors.getAttribute('aria-pressed')) === 'true' &&
        (await filtered.locator('.flt-hit').count()) === 0,
      'a click on the number of errors or of warnings shows only those lines',
      errorsOnly + ' / ' + (await shownLines()).join(),
    );
    await filterBox.fill('again');
    await filterCount.filter({ hasText: '1 of 8 lines' }).waitFor();
    check(
      (await shownLines()).join() === '7' &&
        (await filtered.locator('.flt-hit').first().textContent()) === 'again',
      'the text of the filter is looked for in the errors and warnings only',
      (await shownLines()).join(),
    );
    await filterBox.fill('');
    await filterCount.filter({ hasText: '5 of 8 lines' }).waitFor();
    await onlyWarnings.click();
    await onlyErrors.click();
    await filtered.waitFor({ state: 'detached' });
    check(
      (await page.locator('.source').isVisible()) &&
        (await onlyErrors.getAttribute('aria-pressed')) === 'false',
      'the second click on the numbers shows every line again',
    );

    // The panel beside a log shows "Info" in place of "References".
    const sidePanel = page.locator('.source-panel');
    const logInfo = sidePanel.locator('.log-info');
    await logInfo.waitFor();
    const partOf = (name) => logInfo.getByRole('region', { name });
    const factsOf = async (name) =>
      (await partOf(name).locator('.li-facts').first().textContent())
        .replace(/\s+/g, ' ')
        .trim();
    await partOf('Overview').getByText('Covers').waitFor();
    check(
      (await sidePanel.locator('.sp-toggle', { hasText: 'Info' }).count()) ===
        1 &&
        (await sidePanel
          .locator('.sp-toggle', { hasText: 'References' })
          .count()) === 0 &&
        (await sidePanel.locator('.sp-switch').count()) === 0 &&
        (await factsOf('Overview')).includes('Lines 8') &&
        (await factsOf('Overview')).includes('Entries 8') &&
        (await factsOf('Overview')).includes(
          'First entry 2026-12-05 10:00:00 Last entry 2026-12-05 10:00:06',
        ) &&
        (await factsOf('Overview')).includes('Covers 6 s') &&
        (await factsOf('Overview')).includes('Syntax Log levels'),
      'the panel beside a log shows how large the log is and when it was written',
      await factsOf('Overview'),
    );
    const ruleCounts = async () =>
      (await partOf('Rules').locator('.li-rule').allTextContents()).map(
        (text) => text.replace(/\s+/g, ' ').trim(),
      );
    check(
      (await partOf('Levels').locator('.log-level').allTextContents())
        .map((text) => text.replace(/\s+/g, ' ').trim())
        .join() === '4 errors,1 warning' &&
        (await partOf('Levels').locator('.li-strip-tick').count()) === 5 &&
        (await partOf('Levels').locator('.li-facts').textContent())
          .replace(/\s+/g, ' ')
          .includes('Last error line 8') &&
        (await ruleCounts()).includes('error 4') &&
        (await ruleCounts()).includes('warning 1'),
      'the info of a log counts its errors, its warnings and the lines of each rule',
      (await ruleCounts()).join(),
    );
    await partOf('Levels')
      .getByRole('button', { name: 'Show only the errors' })
      .click();
    await filterCount.filter({ hasText: '4 of 8 lines' }).waitFor();
    check(
      (await onlyErrors.getAttribute('aria-pressed')) === 'true',
      'the numbers in the info of a log filter the log as the ones in its bar do',
    );
    await onlyErrors.click();
    await filtered.waitFor({ state: 'detached' });
    await partOf('Levels')
      .getByRole('button', { name: 'line 8', exact: true })
      .click();
    await page.locator('.source-line.ref[data-line="8"]').waitFor();

    // What the fields hold, and a filter of the table from one value.
    const levelField = partOf('Fields').locator('.li-field', {
      has: page.locator('.li-field-name', { hasText: /^level$/ }),
    });
    await levelField.locator('.li-value').first().waitFor();
    const valuesOf = async (field) =>
      (await field.locator('.li-value').allTextContents()).map((text) =>
        text.replace(/\s+/g, ' ').trim(),
      );
    check(
      (await valuesOf(levelField)).join() === 'FATAL3,INFO2,ERROR1,WARN1' &&
        (await levelField.locator('.li-field-about').textContent())
          .replace(/\s+/g, ' ')
          .trim() === '4 different values · 1 empty',
      'the info of a log lists the most frequent values of each field',
      (await valuesOf(levelField)).join() +
        ' / ' +
        (await levelField.locator('.li-field-about').textContent()),
    );
    await levelField
      .getByRole('button', { name: 'Show the entries whose level is INFO' })
      .click();
    await tableCount.filter({ hasText: '2 rows' }).waitFor();
    check(
      (await table.locator('.tbl-chip').textContent())
        .replace(/\s+/g, ' ')
        .includes('level is “INFO”') &&
        (await tableButton.getAttribute('aria-pressed')) === 'true',
      'a click on a value of a field shows the table with only those entries',
      await tableCount.textContent(),
    );
    await tableButton.click();
    await table.waitFor({ state: 'detached' });
    await tableButton.click();
    await tableCount.filter({ hasText: '8 rows' }).waitFor();
    check(
      (await table.locator('.tbl-chip').count()) === 0,
      'a table that is turned off and on again does not add that filter again',
    );
    await tableButton.click();
    await table.waitFor({ state: 'detached' });

    // A watch counts the lines that hold its text. Lines that are added
    // afterwards count as new, also while another file is on screen.
    const watchPart = partOf('Watches');
    const watchRows = watchPart.locator('.li-watch');
    await watchPart
      .getByRole('textbox', { name: 'The text a new watch looks for' })
      .fill('fatal');
    await watchPart
      .getByRole('textbox', { name: 'A name for the new watch' })
      .fill('Crashes');
    await watchPart.getByRole('button', { name: 'Add' }).click();
    await watchRows.first().locator('.li-watch-total').waitFor();
    const watchText = async () =>
      (await watchRows.first().textContent()).replace(/\s+/g, ' ').trim();
    check(
      (await watchText()).startsWith('Crashes 3') &&
        (await watchText()).includes('fatal') &&
        (await watchText()).includes('8 2026-12-05 10:00:06 FATAL a third') &&
        (await watchRows.first().locator('.li-watch-new').count()) === 0 &&
        (await page.locator('.file-tab .watch-dot').count()) === 0,
      'a watch counts the lines of the log that hold its text, and none of them is new',
      await watchText(),
    );
    await page.evaluate(() => {
      window.__levelsText += '2026-12-05 10:00:07 FATAL a fourth time\n';
      window.__mockSetFile('levels.log', window.__levelsText);
      window.__mockEditFile('levels.log');
    });
    await watchRows.first().locator('.li-watch-new').waitFor();
    check(
      (await watchText()).startsWith('Crashes 1 new 4') &&
        (await page.locator('.file-tab.on .watch-dot').count()) === 1,
      'a line that is added and holds the text of a watch counts as new, and the file gets a dot',
      await watchText(),
    );
    // The tree lists the log once it has read the folder again, which a
    // file that is added makes it do.
    await page.evaluate(() => {
      window.__mockSetFile('note.txt', 'a note\n');
      window.__mockEditFile('note.txt');
    });
    const logInTree = page.locator('.tree .row', { hasText: 'levels.log' });
    await logInTree.waitFor();
    check(
      (await logInTree.locator('.watch-dot').count()) === 1,
      'the row of a watched log in the tree has the dot too',
    );
    await page.evaluate(() => {
      window.__mockDeleteFile('note.txt');
      window.__mockEditFile('note.txt');
    });
    await page
      .locator('.tree .row', { hasText: 'note.txt' })
      .waitFor({ state: 'detached' });
    await shot('02k-log-info');
    // The file is not on screen: its watch still finds the line.
    await openByName('go.mod');
    await page.locator('.file-tab.on', { hasText: 'go.mod' }).waitFor();
    await page.evaluate(() => {
      window.__levelsText += '2026-12-05 10:00:08 FATAL a fifth time\n';
      window.__mockSetFile('levels.log', window.__levelsText);
      window.__mockEditFile('levels.log');
    });
    const levelsTab = page.locator('.file-tab', { hasText: 'levels.log' });
    await levelsTab.locator('.watch-dot').waitFor();
    check(
      (await sidePanel.locator('.log-info').count()) === 0 &&
        (await sidePanel
          .locator('.sp-toggle', { hasText: 'References' })
          .count()) === 1,
      'the panel beside a source file shows the references, and the tab of a watched log keeps its dot',
    );
    await levelsTab.click();
    await page.getByRole('button', { name: 'Close go.mod' }).click();
    await watchRows.first().locator('.li-watch-new').waitFor();
    check(
      (await watchText()).startsWith('Crashes 2 new 5'),
      'a watch finds the lines that are added while its file is not on screen',
      await watchText(),
    );
    // A click on the watch shows its lines and takes the dot away.
    await watchRows
      .first()
      .getByRole('button', { name: 'Show the lines of the watch Crashes' })
      .click();
    await filterCount.filter({ hasText: '5 of 10 lines' }).waitFor();
    await watchRows
      .first()
      .locator('.li-watch-new')
      .waitFor({ state: 'detached' });
    check(
      (await filterBox.inputValue()) === 'fatal' &&
        (await page.locator('.watch-dot').count()) === 0 &&
        (await watchText()).startsWith('Crashes 5'),
      'a click on a watch shows the lines it found, and they are not new any more',
      await watchText(),
    );
    await filterBox.press('Escape');
    await filtered.waitFor({ state: 'detached' });
    // A watch from a text that is selected in the log, and its removal.
    // The word is selected with a double click, as a user selects it.
    const selectedAt = await page.evaluate(() => {
      const line = document.querySelector('.source-line[data-line="2"]');
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && !node.textContent.includes('nearly')) {
        node = walker.nextNode();
      }
      const at = node.textContent.indexOf('nearly');
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 'nearly'.length);
      const box = range.getBoundingClientRect();
      return [box.left + box.width / 2, box.top + box.height / 2];
    });
    await page.mouse.dblclick(...selectedAt);
    await page.waitForFunction(() => String(getSelection()) === 'nearly');
    await page.mouse.click(...selectedAt, { button: 'right' });
    await page
      .locator('.menu-item', { hasText: 'Watch for this text' })
      .click();
    await watchRows.nth(1).locator('.li-watch-total').waitFor();
    check(
      (await watchRows.nth(1).textContent())
        .replace(/\s+/g, ' ')
        .trim()
        .startsWith('nearly 1'),
      'a text that is selected in a log can be made a watch from the menu',
      await watchRows.nth(1).textContent(),
    );
    await watchPart
      .getByRole('button', { name: 'Remove the watch nearly' })
      .click();
    await watchPart
      .getByRole('button', { name: 'Remove the watch Crashes' })
      .click();
    await watchRows.first().waitFor({ state: 'detached' });
    check(
      (await page.evaluate(() => window.__mockWatched())) === 0,
      'a watch that is removed is not looked for any more',
    );
    // The log has the eight lines again that the checks below count.
    await page.evaluate(() => {
      window.__levelsText = window.__levelsText
        .split('\n')
        .slice(0, 8)
        .map((line) => line + '\n')
        .join('');
      window.__mockSetFile('levels.log', window.__levelsText);
      window.__mockEditFile('levels.log');
    });
    await page
      .locator('.log-changed')
      .getByRole('button', { name: 'Read again' })
      .click();
    await page.locator('.log-bar-lines', { hasText: '8 lines' }).waitFor();

    // A syntax of the user, made in Settings. With `start`, a line that
    // does not start an entry has the style of the line above it.
    await syntaxButton.click();
    await page.locator('.menu-item', { hasText: 'Edit syntaxes…' }).click();
    const settings = page.locator('.dialog.settings');
    await settings
      .getByRole('tab', { name: 'Log syntax', selected: true })
      .waitFor();
    check(
      (await settings.locator('.syntax-area h4').allTextContents()).join(
        '|',
      ) === 'Syntaxes|File associations',
      'the syntaxes and the file associations are two parts of Settings, each with its heading',
    );
    await settings.getByRole('button', { name: 'New syntax' }).click();
    const editor = page.locator('.dialog.syntax-editor');
    await editor.waitFor();
    const syntaxText = editor.getByRole('textbox', {
      name: 'The text of the syntax',
    });
    await syntaxText.fill('name = 1 2');
    await editor.locator('.syntax-problem[role="alert"]').waitFor();
    check(
      await editor.getByRole('button', { name: 'Save' }).isDisabled(),
      'a text that is not a syntax cannot be saved',
    );
    await syntaxText.fill(
      [
        'name = "Store log"',
        "start = '^{{iso8601}}'",
        '[[rule]]',
        'name = "failed"',
        "match = 'ERROR|FATAL'",
        'style = "#ff8800"',
        'fill = true',
        '[[rule]]',
        'name = "request"',
        "match = 'req=(?P<id>[0-9a-f]+)'",
        'paint = "id"',
        'style = "cyan"',
        '[[rule]]',
        'name = "odd"',
        "match = 'x'",
        'style = "sparkly"',
      ].join('\n'),
    );
    await editor.locator('.syntax-rule', { hasText: 'request' }).waitFor();
    check(
      (await editor.locator('.syntax-rule').allTextContents()).join('|') ===
        'failed|request' &&
        (await editor.locator('.syntax-problem').textContent()).includes(
          '"sparkly" is not a style',
        ),
      'the editor of a syntax shows its rules and what cannot be used',
    );
    // The dialog of a syntax does not scroll as a whole: its buttons are
    // on screen whatever the length of the text.
    const editorFits = await page.evaluate(() => {
      const dialog = document.querySelector('.dialog.syntax-editor');
      const box = dialog.getBoundingClientRect();
      const buttons = [...dialog.querySelectorAll('.foot .btn')].map((one) =>
        one.getBoundingClientRect(),
      );
      return (
        dialog.scrollHeight === dialog.clientHeight &&
        buttons.length === 2 &&
        buttons.every((one) => one.bottom <= box.bottom && one.top >= box.top)
      );
    });
    check(
      editorFits,
      'the dialog of a syntax keeps its Save and Cancel buttons on screen',
    );
    await editor.getByRole('button', { name: 'Save' }).click();
    await editor.waitFor({ state: 'detached' });
    await settings.locator('.syntax-name', { hasText: 'Store log' }).waitFor();
    await shot('02f-log-syntax-settings');
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    await pickSyntax('Store log');
    await page.locator('.source-line.lp-own[data-line="4"]').waitFor();
    check(
      (await rowOf(3).getAttribute('style')).includes('#ff8800') &&
        (await rowOf(3).getAttribute('class')).includes('lp-fill') &&
        (await rowOf(3).locator('.lp.lp-cyan').textContent()) === '00ff' &&
        !(await rowOf(5).getAttribute('class')).includes('lp-row'),
      'a syntax of the user paints lines, and a line that does not start an entry has the style of the line above it',
    );
    // The syntax of one file can be made the syntax of every file with
    // its extension.
    await pickSyntax('Use for every file named *.log');
    await syntaxButton.click();
    await page.locator('.menu-item', { hasText: 'Edit syntaxes…' }).click();
    await settings.locator('.syntax-pattern', { hasText: '*.log' }).waitFor();
    check(
      (await settings.locator('.syntax-pattern').allTextContents()).join(
        '|',
      ) === '/mock/shop/levels.log|*.log',
      'the files that get a syntax are listed in Settings',
      (await settings.locator('.syntax-pattern').allTextContents()).join('|'),
    );
    // A path that is too long for its place is cut in the middle: its
    // start and the name of the file stay in view.
    const longPath =
      '/var/log/shop/services/checkout/region-north/2026/11/payments-gateway.log';
    await settings.getByLabel('A name or a pattern for files').fill(longPath);
    await settings
      .getByLabel('The syntax', { exact: true })
      .selectOption({ label: 'Store log' });
    await settings.getByRole('button', { name: 'Add', exact: true }).click();
    const longRow = settings.locator('.syntax-pattern', {
      hasText: 'payments-gateway.log',
    });
    await longRow.waitFor();
    const longLook = await longRow.evaluate((pattern) => {
      const [start, end] = pattern.children;
      const box = pattern.getBoundingClientRect();
      return {
        title: pattern.title,
        startCut: start.scrollWidth > start.clientWidth,
        startShown: start.clientWidth > 20,
        end: end.textContent,
        endWhole: end.scrollWidth <= end.clientWidth,
        endInside: end.getBoundingClientRect().right <= box.right + 0.5,
      };
    });
    check(
      longLook.title === longPath &&
        longLook.startCut &&
        longLook.startShown &&
        longLook.end === '/payments-gateway.log' &&
        longLook.endWhole &&
        longLook.endInside,
      'a long path in the file associations is cut in the middle, keeps the name of the file in view, and has the whole path as its tooltip',
      JSON.stringify(longLook),
    );
    await shot('02f-log-syntax-long-path');
    await settings
      .getByRole('button', { name: `Remove the line for ${longPath}` })
      .click();
    await longRow.waitFor({ state: 'detached' });
    await settings
      .getByRole('button', { name: 'Remove the line for *.log' })
      .click();
    await settings
      .getByRole('button', { name: 'Remove the syntax Store log' })
      .click();
    await settings
      .locator('.syntax-name', { hasText: 'Store log' })
      .waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    await page.locator('.log-syntax', { hasText: 'No syntax' }).waitFor();
    check(
      (await rowOf(3).getAttribute('class')) === 'source-line ',
      'a file whose syntax was removed has no syntax',
    );

    // The agent writes a syntax for the file. The dialog says how much
    // of the file is sent, and sends nothing before the user agrees.
    const agentDialog = page.locator('.dialog.syntax-agent');
    const agentAsks = () => page.evaluate(() => window.__mockSyntaxAsks ?? 0);
    await pickSyntax('New syntax (AI assist)…');
    const sizeNote = agentDialog.locator('.syntax-agent-size');
    await sizeNote.filter({ hasText: 'What is sent' }).waitFor();
    await agentDialog.getByRole('button', { name: 'Show it' }).click();
    check(
      /What is sent: 8\s+lines of the file/.test(
        await sizeNote.textContent(),
      ) &&
        (
          await agentDialog.getByLabel('What is sent to the agent').inputValue()
        ).includes('\tat write (store.go:12)') &&
        (await agentAsks()) === 0,
      'the dialog shows what of the file is sent to the agent, and sends nothing before the user agrees',
      await sizeNote.textContent(),
    );
    await page.evaluate(() => (window.__mockSyntaxSlow = true));
    await agentDialog.getByRole('button', { name: 'Send' }).click();
    await agentDialog
      .locator('.lead', { hasText: 'Mock Agent is writing the syntax.' })
      .waitFor();
    await agentDialog.getByRole('button', { name: 'Cancel' }).click();
    await agentDialog.waitFor({ state: 'detached' });
    check(
      (await syntaxButton.textContent()).includes('No syntax'),
      'cancelling the agent closes the dialog and saves no syntax',
    );
    await page.evaluate(() => {
      window.__mockSyntaxSlow = false;
      window.__mockSyntaxPoor = true;
    });
    await pickSyntax('New syntax (AI assist)…');
    await agentDialog.getByRole('button', { name: 'Send' }).click();
    const written = agentDialog.getByLabel('The syntax the agent wrote');
    await written.waitFor();
    const triedText = async () =>
      (await agentDialog.locator('.syntax-agent-tried').textContent())
        .replace(/\s+/g, ' ')
        .trim();
    check(
      (await agentDialog.locator('.warn-box').textContent()).includes(
        'The rule "panic" matches none of 8 lines.',
      ) &&
        (await agentDialog.locator('.lead').textContent()).includes(
          'It was sent back once to be put right.',
        ) &&
        (await triedText()) ===
          'A rule colours 1 of 8 lines that were tried. The table has fields for 7 of 7 entries.' &&
        (await written.inputValue()).startsWith('name = "Agent log"'),
      'the dialog shows the syntax the agent wrote, what the app found when it tried it, and what does not fit',
      await triedText(),
    );
    await page.evaluate(() => (window.__mockSyntaxPoor = false));
    await agentDialog.getByRole('button', { name: 'Write it again' }).click();
    await agentDialog.locator('.warn-box').waitFor({ state: 'detached' });
    await written.waitFor();
    await agentDialog.getByRole('button', { name: 'Save and use' }).click();
    await agentDialog.waitFor({ state: 'detached' });
    await page.locator('.log-syntax', { hasText: 'Agent log' }).waitFor();
    await page.locator('.source-line.lp-error[data-line="4"]').waitFor();
    check(
      (await rowOf(3).getAttribute('class')).includes('lp-error') &&
        (await rowOf(3).locator('.lp.lp-purple').textContent()) === '00ff' &&
        !(await rowOf(5).getAttribute('class')).includes('lp-row') &&
        (await agentAsks()) === 3,
      'the syntax the agent wrote is saved and colours the file',
      await rowOf(3).getAttribute('class'),
    );
    // The agent changes the syntax of the file as the user asks. The
    // dialog starts from the saved syntax, and what the user saves there
    // is saved as that syntax.
    const refines = () => page.evaluate(() => window.__mockSyntaxRefines ?? []);
    const requestBox = agentDialog.getByLabel('What the agent should change');
    await pickSyntax('Refine syntax (AI assist)…');
    await sizeNote.filter({ hasText: 'What is sent' }).waitFor();
    const sendButton = agentDialog.getByRole('button', { name: 'Send' });
    check(
      (await agentDialog.locator('h2').textContent()).includes(
        'Refine the syntax “Agent log”',
      ) &&
        (await sendButton.isDisabled()) &&
        (await refines()).length === 0,
      'the dialog for refining a syntax sends nothing before the user has written what should change',
      await agentDialog.locator('h2').textContent(),
    );
    await requestBox.fill('Colour the warnings');
    await sendButton.click();
    await written.waitFor();
    await shot('02i-log-syntax-refine');
    const firstRefine = (await refines())[0];
    check(
      firstRefine.relPath === 'levels.log' &&
        firstRefine.request === 'Colour the warnings' &&
        firstRefine.text.startsWith('name = "Agent log"') &&
        (await written.inputValue()).includes(
          '# Colour the warnings\n[[rule]]\nname = "refined 1"',
        ) &&
        (await agentDialog.locator('.lead').textContent()).includes(
          'You asked: “Colour the warnings”',
        ) &&
        (await requestBox.inputValue()) === '',
      'the agent gets the syntax of the file and what the user asks for, and the dialog shows the changed syntax',
      (await agentDialog.locator('.lead').textContent()).trim(),
    );
    // A second change starts from the syntax on screen. Stopping the
    // agent keeps that syntax and the text of the box.
    await page.evaluate(() => (window.__mockSyntaxSlow = true));
    await requestBox.fill('Also the request ids');
    await agentDialog.getByRole('button', { name: 'Refine' }).click();
    await agentDialog
      .locator('.lead', { hasText: 'Mock Agent is changing the syntax.' })
      .waitFor();
    await agentDialog.getByRole('button', { name: 'Stop' }).click();
    await written.waitFor();
    const secondRefine = (await refines())[1];
    check(
      secondRefine.text.includes('name = "refined 1"') &&
        (await written.inputValue()).includes('name = "refined 1"') &&
        !(await written.inputValue()).includes('name = "refined 2"') &&
        (await requestBox.inputValue()) === 'Also the request ids',
      'a second change starts from the syntax on screen, and stopping the agent keeps that syntax and what the user wrote',
    );
    await page.evaluate(() => (window.__mockSyntaxSlow = false));
    await agentDialog
      .getByRole('button', { name: 'Save', exact: true })
      .click();
    await agentDialog.waitFor({ state: 'detached' });
    await page.locator('.source-line.lp-warn[data-line="2"]').waitFor();
    await syntaxButton.click();
    const agentLogs = await page
      .locator('.menu-item', { hasText: 'Agent log' })
      .count();
    check(
      agentLogs === 1 &&
        (await syntaxButton.textContent()).includes('Agent log'),
      'the changed syntax is saved as the syntax it was made from, and colours the file',
      String(agentLogs),
    );
    await page.locator('.menu-item', { hasText: 'Edit syntaxes…' }).click();

    // The editor of a syntax in Settings lets the agent change the text.
    // The answer replaces the text in the editor and is not saved.
    await settings
      .getByRole('button', { name: 'Edit the syntax Agent log' })
      .click();
    const askAgent = editor.getByRole('button', { name: 'Ask the agent' });
    const settingsRequest = editor.getByLabel('What the agent should change');
    const withLog = editor.locator('.syntax-with-log');
    await withLog.filter({ hasText: 'lines' }).waitFor();
    const textBefore = await syntaxText.inputValue();
    check(
      (await askAgent.isDisabled()) &&
        new RegExp(
          'Also send a part of levels\\.log \\(8 lines, .*\\), ' +
            'and try the answer on its lines',
        ).test((await withLog.textContent()).replace(/\s+/g, ' ')) &&
        (await withLog.locator('input').isChecked()),
      'the editor of a syntax offers to let the agent change it, and says what of the log on screen is sent',
      (await withLog.textContent()).replace(/\s+/g, ' ').trim(),
    );
    await settingsRequest.fill('Name the warnings');
    await askAgent.click();
    const putBack = editor.getByRole('button', {
      name: 'Put the earlier text back',
    });
    await putBack.waitFor();
    const answerText = (await editor.locator('.syntax-answer').textContent())
      .replace(/\s+/g, ' ')
      .trim();
    check(
      (await syntaxText.inputValue()).includes(
        '# Name the warnings\n[[rule]]\nname = "refined 3"',
      ) &&
        (await refines())[2].relPath === 'levels.log' &&
        (await refines())[2].text === textBefore &&
        answerText.startsWith('Mock Agent wrote the text on the left.') &&
        answerText.includes('lines of levels.log that were tried.'),
      'the answer of the agent replaces the text in the editor, with what the app found when it tried it on the log',
      answerText,
    );
    await editor.locator('.syntax-rule', { hasText: 'refined 3' }).waitFor();
    await shot('02j-log-syntax-refine-settings');
    await putBack.click();
    check(
      (await syntaxText.inputValue()) === textBefore &&
        (await putBack.count()) === 0,
      'the text from before the answer of the agent can be put back',
    );
    await withLog.locator('input').uncheck();
    await settingsRequest.fill('Name the warnings');
    await askAgent.click();
    await putBack.waitFor();
    check(
      (await refines())[3].relPath === null &&
        !(await editor.locator('.syntax-answer').textContent()).includes(
          'that were tried',
        ),
      'without the tick, no part of the log is sent to the agent',
    );
    await editor.getByRole('button', { name: 'Cancel' }).click();
    await editor.waitFor({ state: 'detached' });
    await settings
      .getByRole('button', { name: 'Edit the syntax Agent log' })
      .click();
    check(
      (await syntaxText.inputValue()) === textBefore,
      'the answer of the agent is not saved until the user saves it',
    );
    await page.keyboard.press('Escape');
    await editor.waitFor({ state: 'detached' });
    check(
      await settings.isVisible(),
      'the Escape key closes the dialog of a syntax and leaves Settings open',
    );
    await settings
      .getByRole('button', { name: 'Remove the syntax Agent log' })
      .click();
    await settings
      .locator('.syntax-name', { hasText: 'Agent log' })
      .waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });
    await page.locator('.log-syntax', { hasText: 'No syntax' }).waitFor();

    // A gzip file is unpacked into a file of the app, which is shown as
    // a log.
    const treeRow = (name) => page.locator('.tree .row', { hasText: name });
    const menuItem = (label) => page.locator('.menu-item', { hasText: label });
    await page.evaluate(() => {
      window.__mockSetFile(
        'old.log.gz',
        '2026-12-05 09:59:58 INFO  packed one\n' +
          '2026-12-05 10:00:02 INFO  packed two\n',
      );
      window.__mockEditFile('old.log.gz');
    });
    await treeRow('old.log.gz').click({ button: 'right' });
    await menuItem('Open as a log').click();
    await page
      .locator('.file-tab.on', { hasText: '0000aaaa-old.log' })
      .waitFor();
    await page.locator('.source[data-reader="chunks"]').waitFor();
    await logLines.filter({ hasText: '2 lines' }).waitFor();
    check(
      (await rowOf(2).textContent()).includes('packed two') &&
        (await page.locator('.log-command').count()) === 0,
      'a gzip file is unpacked and its content is shown as a log',
      await rowOf(2).textContent(),
    );

    // The menu of a file has no command that runs a command.
    await treeRow('old.log.gz').click({ button: 'right' });
    await menuItem('Open as a log').waitFor();
    check(
      (await menuItem('Run a command…').count()) === 0,
      'the menu of a file has no command that runs a command',
    );
    await page.keyboard.press('Escape');
    // A command runs in the folder of the row, and the log view follows
    // the file its output is written to.
    await row('web').click({ button: 'right' });
    await menuItem('Run a command…').click();
    const logDialog = page.locator('.dialog.log-dialog');
    const lead = (await logDialog.locator('.lead').textContent())
      .replace(/\s+/g, ' ')
      .trim();
    check(
      lead === 'Runs in web/. Its output opens as a log.' &&
        (await logDialog.getByRole('button', { name: 'Run' }).isDisabled()),
      'the dialog of a command names the folder the command runs in, and needs a command',
      lead,
    );
    await logDialog.locator('.input').fill('tail -f app.log');
    await page.keyboard.press('Enter');
    await logDialog.waitFor({ state: 'detached' });
    await page.locator('.file-tab.on', { hasText: 'cmd-1-tail.log' }).waitFor();
    const commandControl = page.locator('.log-command');
    await commandControl.filter({ hasText: 'Stop' }).waitFor();
    await page.locator('.log-follow.on').waitFor();
    await page.evaluate(() => {
      const path = '.codjiva/logs/cmd-1-tail.log';
      window.__mockSetFile(
        path,
        'started tail -f app.log in web/\nprinted later\n',
      );
      window.__mockEditFile(path);
    });
    await logLines.filter({ hasText: '2 lines' }).waitFor();
    check(
      (await rowOf(1).textContent()).includes(
        'started tail -f app.log in web/',
      ) && (await rowOf(2).textContent()).includes('printed later'),
      'the output of a command is followed as the command prints it',
      await rowOf(1).textContent(),
    );
    const controlWidth = (await commandControl.boundingBox()).width;
    await commandControl.click();
    await page.locator('.log-command.ended', { hasText: 'Stopped' }).waitFor();
    check(
      (await commandControl.boundingBox()).width === controlWidth,
      'a stopped command is shown as stopped, in the place of the Stop button',
    );

    // The logs the user chooses are merged into one file in the order of
    // their times.
    await treeRow('levels.log').click({ button: 'right' });
    await menuItem('Merge with other logs by time…').click();
    const merge = logDialog.getByRole('button', { name: 'Merge' });
    check(
      (await merge.isDisabled()) &&
        (await logDialog.locator('.log-merge-row').count()) === 2,
      'the dialog for merging lists the other logs, and needs one of them',
      await logDialog.locator('.log-merge-row').allTextContents(),
    );
    await logDialog
      .locator('.log-merge-row', { hasText: '0000aaaa-old.log' })
      .click();
    await merge.click();
    await logDialog.waitFor({ state: 'detached' });
    await page.locator('.file-tab.on', { hasText: 'merged-2.log' }).waitFor();
    await logLines.filter({ hasText: '10 lines' }).waitFor();
    check(
      (await rowOf(1).textContent()).includes(
        '0000aaaa-old.log | 2026-12-05 09:59:58 INFO  packed one',
      ) &&
        (await rowOf(2).textContent()).includes(
          'levels.log       | 2026-12-05 10:00:00 INFO  started',
        ) &&
        (await rowOf(5).textContent()).includes('at write (store.go:12)') &&
        (await rowOf(6).textContent()).includes('packed two'),
      'merged logs are in the order of their times, each line with the name of its log',
      await rowOf(1).textContent(),
    );
    for (const name of ['merged-2.log', 'cmd-1-tail.log', '0000aaaa-old.log'])
      await page.getByRole('button', { name: `Close ${name}` }).click();
    await page.evaluate(() => {
      window.__mockDeleteFile('old.log.gz');
      window.__mockEditFile('old.log.gz');
    });
    await treeRow('old.log.gz').waitFor({ state: 'detached' });
    await page.locator('.file-tab.on', { hasText: 'levels.log' }).waitFor();
    await logButton.click();
    await page.locator('.source:not([data-reader])').waitFor();
    await page.keyboard.press('Alt+v');
    await page.getByRole('button', { name: 'Close levels.log' }).click();
    await page.locator('.file-tab').first().waitFor({ state: 'detached' });
    await page.evaluate(() => window.__mockDeleteFile('levels.log'));

    // A file whose language the app colours keeps those colours until
    // the user agrees to replace them.
    await openByName('Makefile');
    await logButton.click();
    await page.locator('.source[data-reader="chunks"]').waitFor();
    await pickSyntax('Log levels');
    const warned = page.locator('.log-changed');
    await warned.waitFor();
    check(
      (await warned.textContent()).includes(
        'colours this file by its language',
      ) && (await syntaxButton.textContent()).includes('No syntax'),
      'a syntax for a file the app colours by itself is used only after a warning',
    );
    await warned.getByRole('button', { name: 'Use the syntax' }).click();
    await page.locator('.log-syntax', { hasText: 'Log levels' }).waitFor();
    check(
      (await warned.count()) === 0 &&
        (await rowOf(1).locator('.source-text span').count()) === 0,
      'a syntax the user agreed to replaces the colours of the language',
    );
    await pickSyntax('No syntax');
    await page.locator('.log-syntax', { hasText: 'No syntax' }).waitFor();
    await logButton.click();
    await page.locator('.source:not([data-reader])').waitFor();
    await page.keyboard.press('Alt+v');
    await page.getByRole('button', { name: 'Close Makefile' }).click();
    await page.locator('.file-tab').first().waitFor({ state: 'detached' });
  }
  await eye.click();
  await page.locator('.row.ignored').first().waitFor({ state: 'detached' });
  check(
    JSON.stringify(withIgnored) ===
      JSON.stringify([
        'bin',
        'internal',
        'web',
        'debug.log',
        'go.mod',
        'Makefile',
        'README.md',
      ]) &&
      JSON.stringify(pale) === JSON.stringify(['bin', 'debug.log']) &&
      paleness === '0.5' &&
      (await page.locator('.row').count()) === topRows.length,
    'the eye button lists the ignored files as pale rows, and hides them again',
    `${JSON.stringify(withIgnored)} / ${JSON.stringify(pale)} / ${paleness}`,
  );
}
await row('internal').click();
await row('orders').click();
await row('handler.go').click();
await page.locator('.empty .fname', { hasText: 'handler.go' }).waitFor();
await page.locator('.empty .meta', { hasText: 'lines' }).waitFor();
const meta = await page.locator('.empty .meta').textContent();
check(
  /Go/.test(meta) &&
    /\d+ lines/.test(meta) &&
    (await page.locator('.empty .pick').count()) === 6 &&
    (await page.locator('.empty .pick.made').count()) === 0,
  'the empty state shows language, line count and the six views to make',
  meta,
);
check(
  (await page.locator('.empty .path').textContent()) ===
    'internal/orders/handler.go',
  'the empty state shows the path',
);
check(
  (await page.locator('.row.selected .name').textContent()) === 'handler.go',
  'the selected row is marked',
);

// The icon of a file in the tree says what kind of file it is: a mark of
// letters for code, and a drawing for other kinds.
{
  // What the icon of the row called `name` is: the letters of its mark, or
  // the path of its drawing. The row of a folder has a second icon, in its
  // button, so the first icon is taken.
  const iconOf = (name) =>
    row(name)
      .locator('.ico')
      .first()
      .evaluate(
        (icon) =>
          icon.querySelector('text')?.textContent ??
          icon.querySelector('path')?.getAttribute('d'),
      );
  const drawings = [
    await iconOf('README.md'),
    await iconOf('Makefile'),
    await iconOf('go.mod'),
    await iconOf('orders'),
  ];
  check(
    (await iconOf('handler.go')) === 'go' &&
      drawings.every((drawing) => drawing.startsWith('M')) &&
      new Set(drawings).size === 4,
    'a file in the tree has the icon of its kind',
    JSON.stringify([await iconOf('handler.go'), ...drawings]),
  );
}
const crumb = (await page.locator('.toolbar .crumb').textContent()).replace(
  /\s+/g,
  '',
);
check(
  crumb === 'internal/orders/handler.go',
  'the toolbar shows the path as a breadcrumb',
  crumb,
);
await shot('02-empty-state');

// ---- the job panel before any job: closed, with a handle on the bottom edge
// of the window
const dockHandle = page.getByRole('separator', {
  name: 'Resize the job panel',
});
const dockBox = () => page.locator('.dock-panel').boundingBox();
const windowHeight = page.viewportSize().height;
{
  const closed = await dockHandle.boundingBox();
  check(
    (await page.locator('.dock').count()) === 0 &&
      closed &&
      Math.round(closed.y + closed.height) === windowHeight,
    'with the job panel closed, its handle lies on the bottom edge of the window',
    JSON.stringify(closed),
  );
  await dockHandle.click();
  check(
    /No job has run/.test(await page.locator('.dock.idle').textContent()),
    'a click on the handle opens the job panel, which says that nothing has run yet',
  );
  await page
    .locator('.dock.idle')
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  check(
    (await page.locator('.dock').count()) === 0,
    'the empty job panel closes again',
  );
}

// ---- Visualise: the .gitignore question once, then the instructions step,
// then the job
check(
  /Mock Agent · ready/.test(
    await page.locator('.titlebar .agent').textContent(),
  ),
  'the title bar shows the agent that will run jobs',
);
await page
  .locator('.empty')
  .getByRole('button', { name: 'Visualise', exact: true })
  .click();
await page.getByRole('dialog').getByText('to .gitignore?').waitFor();
check(
  (await page.getByRole('dialog').getByRole('button').allTextContents()).join(
    ' | ',
  ) === 'Do not ask again | Ask later | Keep tracked (share with team) | Add',
  'the .gitignore question can be added, kept tracked, put off, or stopped',
  (await page.getByRole('dialog').getByRole('button').allTextContents()).join(
    ' | ',
  ),
);
await shot('03-gitignore');
await page.getByRole('button', { name: 'Add', exact: true }).click();
await page.getByRole('dialog').getByText('Visualise handler.go').waitFor();
check(true, 'after the .gitignore answer the instructions step opens');
await page
  .locator('#instructions-text')
  .fill('Show what happens when the batch is full');
await page.locator('.chip').first().click();
const typed = await page.locator('#instructions-text').inputValue();
check(
  typed.startsWith('Show what happens when the batch is full Emphasise '),
  'a suggestion chip adds to the instructions',
  typed,
);
await shot('03b-instructions');
await page
  .getByRole('dialog')
  .getByRole('button', { name: 'Visualise' })
  .click();
await page.locator('.dock .step.now').first().waitFor();
check(
  await page.getByRole('button', { name: 'Visualising…' }).isDisabled(),
  'the file shows that a job is running for it',
);
await page.locator('.dock .log .tool').first().waitFor();
await page.waitForTimeout(500);
await shot('03c-job');
// The job ends with the visual on screen, after the hidden frame has run the
// real self-test.
await page.locator('.inspector').waitFor({ timeout: 40000 });
check(
  /Done\. The visual passed every check\./.test(
    await page.locator('.dock .log').textContent(),
  ),
  'the job log ends with the outcome',
  (await page.locator('.dock .log').textContent()).slice(-200),
);
check(
  /write guard: no file outside the version folder changed/.test(
    await page.locator('.dock .log').textContent(),
  ),
  'the job log shows the write guard result',
);
check(
  /\$0\.42/.test(await page.locator('.dock-meta').textContent()),
  'the dock shows what the job cost',
);
check(
  (await page.locator('.validator').count()) === 0,
  'the hidden validation frame is removed after the check',
);
check(
  (await page.locator('.row.selected .badge.dot').count()) === 1,
  'the file gets a badge in the tree',
);
check(
  (await page.locator('.lib-item').count()) === 1,
  'the visual appears in the library',
);
// Every folder above the file has a small dot, also when it is closed. The
// background of such a row stays clear, because a background means that the
// row is selected or under the mouse.
check(
  (await row('internal').locator('.dot.inside').count()) === 1 &&
    (await row('orders').locator('.dot.inside').count()) === 1 &&
    (await page.locator('.row .dot.inside').count()) === 2,
  'the folders above a file with a visual have a small dot',
);
await row('internal').click();
await page.mouse.move(800, 400);
check(
  (await row('internal').locator('.dot.inside').count()) === 1 &&
    (await row('internal').evaluate(
      (el) => getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)',
    )) &&
    (await row('handler.go').count()) === 0,
  'a closed folder shows that a file inside it has a visual',
);
await shot('03d-tree-dots');
await row('internal').click();
await row('handler.go').waitFor();
await page.getByRole('button', { name: 'Close', exact: true }).click();

// ---- the library can be closed to its heading, and its top edge can be
// dragged
const libraryHeight = () =>
  page
    .locator('.library')
    .evaluate((el) => Math.round(el.getBoundingClientRect().height));
const heightAsMade = await libraryHeight();
await page.locator('.lib-toggle').click();
check(
  (await page.locator('.lib-item').count()) === 0 &&
    (await libraryHeight()) <= 38 &&
    /1/.test(await page.locator('.lib-toggle .count').textContent()),
  "clicking the library's heading leaves only the heading, with the number of artifacts",
);
await page.locator('.lib-toggle').click();
check(
  (await page.locator('.lib-item').count()) === 1 &&
    (await libraryHeight()) === heightAsMade,
  'clicking the heading again shows the list',
);
const grip = await page.locator('.library .splitter').boundingBox();
await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
await page.mouse.down();
await page.mouse.move(grip.x + grip.width / 2, grip.y - 200, { steps: 4 });
await page.mouse.up();
check(
  Math.abs((await libraryHeight()) - (heightAsMade + 203)) <= 4,
  "dragging the library's top edge up makes it taller",
  `${heightAsMade} -> ${await libraryHeight()}`,
);
await page.mouse.move(grip.x + grip.width / 2, grip.y - 200);
await page.mouse.down();
await page.mouse.move(grip.x + grip.width / 2, grip.y - 2000, { steps: 4 });
await page.mouse.up();
check(
  (await page
    .locator('.tree')
    .evaluate((el) => Math.round(el.getBoundingClientRect().height))) >= 120,
  'the library cannot be dragged over the whole file tree',
  String(await libraryHeight()),
);
await shot('03d-library-tall');
await page.mouse.move(
  grip.x + grip.width / 2,
  await page
    .locator('.library .splitter')
    .evaluate((el) => el.getBoundingClientRect().top + 3),
);
await page.mouse.down();
await page.mouse.move(grip.x + grip.width / 2, 2000, { steps: 4 });
await page.mouse.up();
check(
  (await libraryHeight()) === 96,
  'the library keeps a least height while its list is showing',
  String(await libraryHeight()),
);
// The library is left tall enough for the rows that later steps click.
await page.mouse.move(
  grip.x + grip.width / 2,
  await page
    .locator('.library .splitter')
    .evaluate((el) => el.getBoundingClientRect().top + 3),
);
await page.mouse.down();
await page.mouse.move(grip.x + grip.width / 2, 560, { steps: 4 });
await page.mouse.up();

// ---- the job panel can be shown again, and the toolbar's icons say what they
// do
check((await page.locator('.dock').count()) === 0, 'Close hides the job panel');
{
  // Dragging the handle up from the bottom edge opens the panel at the height
  // of the drag.
  const across = (await dockHandle.boundingBox()).x + 300;
  const drag = async (fromY, toY) => {
    await page.mouse.move(across, fromY);
    await page.mouse.down();
    await page.mouse.move(across, toY, { steps: 6 });
    await page.mouse.up();
  };
  await drag(windowHeight - 3, windowHeight - 300);
  check(
    (await page.evaluate(() => String(window.getSelection()))) === '',
    'dragging a handle does not select the text the pointer passes over',
    await page.evaluate(() => String(window.getSelection()).slice(0, 80)),
  );
  let box = await dockBox();
  check(
    box &&
      Math.abs(box.height - 297) <= 4 &&
      (await page.locator('.dock .outcome').count()) === 1,
    'dragging the handle up from the bottom edge shows the job panel again, with the last job in it',
    JSON.stringify(box),
  );
  await drag(box.y, box.y + 100);
  box = await dockBox();
  check(
    box && Math.abs(box.height - 197) <= 4,
    'dragging the top edge of the job panel changes its height',
    JSON.stringify(box),
  );
  await drag(box.y, 40);
  box = await dockBox();
  const mainBox = await page.locator('main.main').boundingBox();
  check(
    mainBox.height >= 160,
    'the job panel cannot be dragged over the whole editor area',
    `${mainBox.height} left, panel ${box.height}`,
  );
  await drag(box.y, windowHeight - 90);
  check(
    (await dockBox()).height === 120,
    'the job panel keeps a least height while it is open',
    String((await dockBox())?.height),
  );
  await drag((await dockBox()).y, windowHeight - 20);
  check(
    (await page.locator('.dock').count()) === 0,
    'dragging the job panel down to the bottom edge closes it',
  );
  await page.keyboard.press(`${mod}+Shift+Y`);
  check(
    (await page.locator('.dock').count()) === 1,
    'the key for the job panel shows it',
  );
  await page.keyboard.press(`${mod}+Shift+Y`);
  check((await page.locator('.dock').count()) === 0, 'the same key hides it');
}

// ---- the inspector: the same handle on its left edge, a button and a key
{
  const windowWidth = page.viewportSize().width;
  const handle = page.getByRole('separator', { name: 'Resize the inspector' });
  const width = async () =>
    (await page.locator('.inspector').boundingBox())?.width ?? 0;
  const drag = async (fromX, toX) => {
    await page.mouse.move(fromX, 400);
    await page.mouse.down();
    await page.mouse.move(toX, 400, { steps: 6 });
    await page.mouse.up();
  };
  const edgeOf = async () => {
    const box = await handle.boundingBox();
    return box.x + box.width / 2;
  };
  check(
    (await width()) === 320,
    'the inspector starts 320 pixels wide',
    String(await width()),
  );
  await drag(await edgeOf(), windowWidth - 420);
  check(
    Math.abs((await width()) - 420) <= 3,
    'dragging the left edge of the inspector changes its width',
    String(await width()),
  );
  await drag(await edgeOf(), 300);
  check(
    (await width()) === 560,
    'the inspector has a greatest width',
    String(await width()),
  );
  await drag(await edgeOf(), windowWidth - 200);
  check(
    (await width()) === 240,
    'the inspector keeps a least width while it is open',
    String(await width()),
  );
  await drag(await edgeOf(), windowWidth - 10);
  const closed = await handle.boundingBox();
  check(
    (await page.locator('.inspector').count()) === 0 &&
      Math.round(closed.x + closed.width) === windowWidth,
    'dragging the inspector to the right edge closes it and leaves its handle there',
    JSON.stringify(closed),
  );
  await drag(windowWidth - 4, windowWidth - 330);
  check(
    Math.abs((await width()) - 326) <= 4,
    'dragging the handle in from the right edge shows the inspector again',
    String(await width()),
  );
  const button = page
    .locator('.titlebar')
    .getByRole('button', { name: 'Inspector' });
  await button.click();
  check(
    (await page.locator('.inspector').count()) === 0,
    'the inspector button in the title bar hides the inspector',
  );
  await handle.click();
  check(
    (await page.locator('.inspector').count()) === 1,
    'a click on the handle at the right edge shows it',
  );
  await page.keyboard.press(`${mod}+Alt+Digit0`);
  check(
    (await page.locator('.inspector').count()) === 0,
    'the key for the inspector hides it',
  );
  await button.click();
  await drag(await edgeOf(), windowWidth - 320);
  check(
    (await width()) === 320,
    'the inspector is back at its first width',
    String(await width()),
  );
}
const panelButton = page
  .locator('.titlebar')
  .getByRole('button', { name: 'Job panel' });
await panelButton.hover();
check(
  await panelButton.evaluate(
    (el) =>
      getComputedStyle(el, '::after').display !== 'none' &&
      getComputedStyle(el, '::after').content.includes('Show the job panel'),
  ),
  'the job panel button has a label that appears at once',
);
await panelButton.click();
check(
  (await page.locator('.dock .outcome').count()) === 1,
  'the button in the title bar shows the job panel again, with the last job in it',
);
await panelButton.click();
check(
  (await page.locator('.dock').count()) === 0,
  'the same button hides the job panel',
);
const actionNames = await page
  .locator('.toolbar .actions button')
  .evaluateAll((buttons) => buttons.map((b) => b.getAttribute('aria-label')));
check(
  actionNames.join(' | ') ===
    'Regenerate… | Animate… | Export HTML | Open in browser | Reveal in .codjiva',
  'the actions on the version are icons in the toolbar',
  actionNames.join(' | '),
);
const exportButton = page
  .locator('.toolbar')
  .getByRole('button', { name: 'Export HTML' });
await exportButton.hover();
check(
  await exportButton.evaluate(
    (el) =>
      getComputedStyle(el, '::after').display === 'block' &&
      getComputedStyle(el, '::after').content.includes(
        'Export as an HTML file',
      ),
  ),
  'an icon shows its label as soon as the pointer is over it',
);
await shot('03d-toolbar-tip');
// The page inside the frame is see-through around its drawing, so the grid
// shows there.
check(
  await page
    .locator('.canvas iframe')
    .evaluate((el) => getComputedStyle(el).colorScheme === 'light'),
  'the frame of an artifact has the colour scheme of its page, which keeps it see-through',
);
// The toolbar is as wide as the editor area and the inspector together, and
// the controls at its right end stay where they are when the inspector goes
// away. The Source button is measured. The "Visuals" button beside it is as
// wide as its label, which is the name of the kind on screen.
const placeOf = (selector) =>
  page.locator(selector).evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [
      Math.round(box.left),
      Math.round(box.right),
      Math.round(box.bottom),
    ];
  });
const tabsWithInspector = await placeOf('.toolbar .source-tab');
const barWithInspector = await placeOf('.toolbar');
const inspectorTop = await page
  .locator('.inspector')
  .evaluate((el) => Math.round(el.getBoundingClientRect().top));
check(
  inspectorTop === barWithInspector[2] &&
    barWithInspector[1] === page.viewportSize().width,
  'the inspector is below the toolbar, which reaches the right edge of the window',
  JSON.stringify({ inspectorTop, barWithInspector }),
);
await showKind('Film');
await page.locator('.empty').waitFor();
check(
  (await page.locator('.inspector').count()) === 0 &&
    JSON.stringify(await placeOf('.toolbar .source-tab')) ===
      JSON.stringify(tabsWithInspector),
  'the tabs do not move when the inspector closes',
  JSON.stringify([tabsWithInspector, await placeOf('.toolbar .source-tab')]),
);
await showKind('Blueprint');
await page.locator('.inspector').waitFor();

// ---- the visual: select a part, follow a code reference, switch a layer
const visual = page.frameLocator('.canvas iframe');
await visual.locator('.v-submit').waitFor({ timeout: 15000 });
const gate = await visual.locator('.v-submit').boundingBox();
await page.mouse.click(gate.x + gate.width / 2, gate.y + gate.height / 2);
await page
  .locator('.inspector h3', { hasText: 'Submit()' })
  .waitFor({ timeout: 5000 });
check(true, 'clicking a machine shows its name and role in the inspector');
// The inspector also shows the detail of the part: the lines of its code,
// read from the file, what it reads and writes, where the work goes on, and
// its edge cases.
await page.locator('.inspector .excerpt-line').first().waitFor();
const partDetail = await page.evaluate(() => {
  const inspector = document.querySelector('.inspector');
  return {
    firstLine: inspector.querySelector('.excerpt-num').textContent,
    lines: inspector.querySelectorAll('.excerpt-line').length,
    heading: inspector.querySelector('.excerpt .ref').textContent,
    io: Array.from(inspector.querySelectorAll('.io-row')).map(
      (el) => el.textContent,
    ),
    transitions: Array.from(inspector.querySelectorAll('.transition')).map(
      (el) => el.textContent.replace(/\s+/g, ' ').trim(),
    ),
    edgeCase: inspector.querySelector('.edge-case')?.textContent ?? '',
  };
});
check(
  partDetail.firstLine === '20' &&
    partDetail.lines === 7 &&
    partDetail.heading === 'handler.go:20–26' &&
    partDetail.io.includes('o: the order') &&
    partDetail.transitions[0] === 'the order is valid → flushLocked()' &&
    /repeated ID/.test(partDetail.edgeCase) &&
    /handler\.go:22/.test(partDetail.edgeCase),
  'the inspector shows the code, the inputs, the transitions and the edge cases of a part',
  JSON.stringify(partDetail),
);
// A transition that leads to another part selects that part.
await page.locator('.inspector .transition button').first().click();
await page.locator('.inspector h3', { hasText: 'flushLocked()' }).waitFor();
// The drawing learns of the selection through a message, a moment later.
await visual.locator('.v-flush.cj-selected').waitFor();
check(true, 'a transition in the inspector selects the part it leads to');
await page.mouse.click(gate.x + gate.width / 2, gate.y + gate.height / 2);
await page.locator('.inspector h3', { hasText: 'Submit()' }).waitFor();
// The legend strip: the packets the visual draws, each with its short name.
// It lies in the lower left corner of the visual, beside the zoom buttons,
// and the inspector has no switch for it.
const visualKeys = await visual
  .locator('#legendbar .cj-key-label')
  .allTextContents();
const visualStrip = await visual.locator('#legendbar').boundingBox();
const zoomButtons = await page.locator('.zoomctl').boundingBox();
const canvasBox = await page.locator('.canvas').boundingBox();
check(
  visualKeys.join() ===
    'Order,Priority order,Verdict,Order ID,Shed order,Batch',
  'a visual shows its legend as a strip of packets with their names',
  visualKeys.join(),
);
check(
  visualStrip.x >= canvasBox.x &&
    visualStrip.x + visualStrip.width < zoomButtons.x &&
    visualStrip.y + visualStrip.height <= canvasBox.y + canvasBox.height &&
    Math.abs(
      visualStrip.y +
        visualStrip.height / 2 -
        (zoomButtons.y + zoomButtons.height / 2),
    ) < 6,
  'the legend strip of a visual is on the line of the zoom buttons, to their left',
  JSON.stringify({ visualStrip, zoomButtons }),
);
check(
  !(await page.locator('.inspector .layer').allTextContents()).some((name) =>
    /legend/i.test(name),
  ),
  'the layers of the inspector have no switch for the legend',
);
await visual.locator('#legendbar .cj-key').first().hover();
check(
  (await visual
    .locator('#legendbar .cj-key')
    .first()
    .locator('.cj-key-card')
    .evaluate((card) => getComputedStyle(card).visibility)) === 'visible' &&
    /will be queued or deferred/.test(
      await visual.locator('#legendbar .cj-key-card').first().textContent(),
    ),
  'the pointer over a packet of the legend strip shows what the packet is',
);
await shot('03e-visual-legend');
await page.mouse.move(gate.x + gate.width / 2, gate.y + gate.height / 2);
await shot('03d-visual');
check(
  await visual.locator('.v-pipe10').isVisible(),
  'the data layer starts on',
);
await page.getByRole('switch', { name: 'Data flow' }).click();
// The switch reaches the visual as a message, so the change arrives a moment
// later.
const hidden = await visual
  .locator('.v-pipe10')
  .waitFor({ state: 'hidden', timeout: 3000 })
  .then(
    () => true,
    () => false,
  );
check(hidden, 'switching a layer off in the inspector hides it in the visual');
await page.getByRole('switch', { name: 'Data flow' }).click();

// ---- rationale: why a part is built the way it is
const flushMachine = await visual.locator('.v-flush').boundingBox();
await page.mouse.click(
  flushMachine.x + 14,
  flushMachine.y + flushMachine.height - 14,
);
await page.locator('.inspector h3', { hasText: 'flushLocked()' }).waitFor();
const nodeRationale = page.locator('.inspector .rationale');
check(
  (await page
    .locator('.inspector .kicker', { hasText: 'Rationale' })
    .count()) === 1 &&
    /the next flush writes it again/.test(await nodeRationale.textContent()) &&
    (await nodeRationale.locator('code').textContent()) === 'flushLocked' &&
    (await nodeRationale.locator('.basis').textContent()) ===
      'Stated in the code' &&
    (await nodeRationale.locator('button.ref').textContent()) ===
      'handler.go:33',
  'a selected part shows its rationale, where the reason comes from and the line that shows it',
  await nodeRationale.textContent(),
);
await shot('03e-rationale');
const whyShown = () =>
  visual
    .locator('.cj-marker.cj-why')
    .evaluateAll(
      (els) =>
        els.filter((el) => getComputedStyle(el).display !== 'none').length,
    );
check(
  (await whyShown()) === 0,
  'the "?" markers of a visual are hidden at first',
);
await page.getByRole('switch', { name: 'Rationale' }).click();
await page.waitForTimeout(300);
check(
  (await whyShown()) === 4 &&
    (await page
      .getByRole('switch', { name: 'Rationale' })
      .getAttribute('aria-checked')) === 'true',
  'the Rationale switch shows a "?" marker on each part that has a rationale',
  String(await whyShown()),
);
await shot('03f-rationale-markers');
await page.getByRole('switch', { name: 'Rationale' }).click();
await page.waitForTimeout(300);
check((await whyShown()) === 0, 'switching it off hides the markers again');
await nodeRationale.locator('button.ref').click();
await page.locator('.source-line.ref').waitFor({ timeout: 5000 });
check(
  (await page.locator('.source-line.ref .source-num').textContent()).trim() ===
    '33',
  "the reference of a rationale opens the source at the reason's line",
);
await showKind('Blueprint');
await visual.locator('.v-submit').waitFor({ timeout: 15000 });
const gateAgain = await visual.locator('.v-submit').boundingBox();
await page.mouse.click(
  gateAgain.x + gateAgain.width / 2,
  gateAgain.y + gateAgain.height / 2,
);
await page.locator('.inspector h3', { hasText: 'Submit()' }).waitFor();
check(
  (await page.locator('.inspector .rationale').count()) === 0,
  'a part without a rationale shows none',
);
await page.locator('.inspector button.ref').first().click();
await page.locator('.source-line.ref').waitFor({ timeout: 5000 });
check(
  (await page.locator('.source-line.ref .source-num').textContent()).trim() ===
    '20',
  'a code reference opens the source at its line',
);
await showKind('Blueprint');
await page.locator('.inspector').waitFor();

// ---- regenerate adds a version; the instructions are remembered
await page
  .locator('.toolbar')
  .getByRole('button', { name: 'Regenerate…' })
  .click();
check(
  (await page.locator('#instructions-text').inputValue()) === typed,
  'Regenerate starts from the instructions of the version on screen',
);
await page
  .getByRole('dialog')
  .getByRole('button', { name: 'Regenerate' })
  .click();
await page.locator('.dock .outcome').waitFor({ timeout: 40000 });
const versions = await page.locator('.toolbar select option').allTextContents();
check(
  versions.length === 2 &&
    versions[0].startsWith('v2') &&
    versions[1].includes('(earlier)'),
  'the version picker lists both versions, newest first',
  JSON.stringify(versions),
);
await page.locator('.toolbar select').selectOption('1');
await page.getByText('You are looking at an earlier version.').waitFor();
check(true, 'an earlier version can be shown');
await page.locator('.toolbar select').selectOption('2');

// ---- editing a source file marks the visual stale; nothing regenerates by
// itself
await page.evaluate(() => window.__mockEditFile('internal/orders/handler.go'));
await page.locator('.toolbar .badge-stale').waitFor({ timeout: 5000 });
check(
  (await page.locator('.row.selected .badge.hollow').count()) === 1,
  'the tree badge turns hollow when the visual is stale',
);
check(
  /handler\.go.*changed after this version was made/.test(
    await page.locator('.inspector').textContent(),
  ),
  'the inspector says which file changed and offers Regenerate',
);
check(
  (await page.locator('.toolbar select option').count()) === 2,
  'a stale visual is not regenerated automatically',
);
await shot('03e-stale');

// ---- several changes at once are handled together: the artifacts are not
// read again, the shown artifact is checked once the changes have stopped,
// and git is asked once
await page.evaluate(() => {
  window.__mockArtifactLists = 0;
  window.__mockArtifactChecks = 0;
  window.__mockGitAsks = 0;
  for (let i = 0; i < 6; i++)
    window.__mockEditFile('internal/orders/handler.go');
});
await page.waitForTimeout(400);
const early = await page.evaluate(() => [
  window.__mockArtifactChecks,
  window.__mockGitAsks,
]);
await page.waitForFunction(
  () => window.__mockArtifactChecks > 0 && window.__mockGitAsks > 0,
);
await page.waitForTimeout(600);
const late = await page.evaluate(() => [
  window.__mockArtifactLists,
  window.__mockArtifactChecks,
  window.__mockGitAsks,
]);
check(
  early[0] === 0 && early[1] === 0,
  'changes on disk are not acted on until they have stopped for a moment',
  early,
);
check(
  late[0] === 0 && late[1] >= 1 && late[1] <= 3 && late[2] === 1,
  'six changes at once check the shown artifacts once and ask git once',
  late,
);
check(
  (await page.locator('.toolbar .badge-stale').count()) === 1,
  'the visual is still shown as stale after the changes',
);

// ---- a running job can be cancelled
await page
  .locator('.toolbar')
  .getByRole('button', { name: 'Regenerate…' })
  .click();
await page
  .getByRole('dialog')
  .getByRole('button', { name: 'Regenerate' })
  .click();
await page.locator('.dock .step.now').first().waitFor();
await page.getByRole('button', { name: 'Cancel' }).click();
await page
  .locator('.dock .log', { hasText: 'Cancelled.' })
  .waitFor({ timeout: 5000 });
check(
  (await page.locator('.toolbar select option').count()) === 2,
  'a cancelled job adds no version',
);
await page.getByRole('button', { name: 'Close', exact: true }).click();

// ---- several jobs at the same time: a second file can be visualised while
// the first job runs, and only a second job for the same visual is refused
await page
  .locator('.toolbar')
  .getByRole('button', { name: 'Regenerate…' })
  .click();
await page
  .getByRole('dialog')
  .getByRole('button', { name: 'Regenerate' })
  .click();
await page.locator('.dock .step.now').first().waitFor();
check(
  await page
    .locator('.toolbar')
    .getByRole('button', { name: 'Regenerate…' })
    .isDisabled(),
  'a visual cannot be regenerated while a job is making a version of it',
);
await row('store.go').click();
const visualiseOther = page
  .locator('.empty')
  .getByRole('button', { name: 'Visualise', exact: true });
await visualiseOther.waitFor();
check(
  !(await visualiseOther.isDisabled()),
  'another file can be visualised while that job runs',
);
await visualiseOther.click();
await page
  .getByRole('dialog')
  .getByRole('button', { name: 'Visualise' })
  .click();
await page.locator('.dock .job-row').nth(1).waitFor();
check(
  (await page.locator('.dock .job-row').count()) === 2 &&
    (await page.locator('.dock .job-pick .state.running').count()) === 2,
  'the job panel lists both running jobs',
);
check(
  /2 jobs running/.test(await page.locator('.titlebar .agent').textContent()),
  'the title bar says how many jobs are running',
);
check(
  /store\.go/.test(await page.locator('.dock .steps .kicker').textContent()) &&
    (await page.locator('.dock .job-row.on').textContent()).includes(
      'store.go',
    ),
  'the job panel shows the job that was started last',
);
check(
  await page
    .locator('.empty')
    .getByRole('button', { name: 'Visualising…' })
    .isDisabled(),
  'the second file shows that a job is running for it',
);
await page.locator('.dock .log .tool').first().waitFor();
// The whole title of a job, with its status, is shown as soon as the pointer
// is over the job in the list.
await page.locator('.dock .job-pick', { hasText: 'handler.go' }).hover();
check(
  (await page.locator('.job-tip').count()) === 1 &&
    (await page.locator('.job-tip').textContent()).trim() ===
      'Visualise · handler.go (running)' &&
    (await page.locator('.dock .job-pick[title]').count()) === 0,
  'a job in the list shows its whole title and status under the pointer at once',
  await page.locator('.job-tip').allTextContents(),
);
await shot('03f-two-jobs');
await page.mouse.move(800, 400);
check(
  (await page.locator('.job-tip').count()) === 0,
  'the label of a job in the list goes when the pointer leaves the job',
);
await page.locator('.dock .job-pick', { hasText: 'handler.go' }).click();
check(
  /handler\.go/.test(await page.locator('.dock .steps .kicker').textContent()),
  'clicking a job in the list shows that job',
);
await page.getByRole('button', { name: 'Cancel' }).click();
await page
  .locator('.dock .log', { hasText: 'Cancelled.' })
  .waitFor({ timeout: 5000 });
check(
  (await page.locator('.dock .job-pick .state.running').count()) === 1 &&
    /Mock Agent · working/.test(
      await page.locator('.titlebar .agent').textContent(),
    ),
  'cancelling one job leaves the other running',
);
await page.locator('.dock .job-pick', { hasText: 'store.go' }).click();
await page.getByRole('button', { name: 'Cancel' }).click();
await page
  .locator('.dock .log', { hasText: 'Cancelled.' })
  .waitFor({ timeout: 5000 });
await page.locator('.dock .job-row.on .job-drop').click();
check(
  (await page.locator('.dock .job-list').count()) === 0 &&
    /handler\.go/.test(
      await page.locator('.dock .steps .kicker').textContent(),
    ),
  'a job that has ended can be removed from the list',
);
await page.getByRole('button', { name: 'Close', exact: true }).click();
await row('handler.go').click();
await page.locator('.toolbar select').waitFor();
check(
  (await page.locator('.toolbar select option').count()) === 2 &&
    (await page.locator('.lib-item').count()) === 1,
  'the cancelled jobs added nothing',
);

// ---- Animate: companions, instructions and length, then the outline, then the
// film
await showKind('Film');
await page.getByRole('button', { name: 'Animate with companions…' }).click();
await page.getByRole('dialog').getByText('Animate handler.go').waitFor();
await page.locator('.companions .check').first().waitFor();
const companionRows = await page
  .locator('.companions .check')
  .evaluateAll((rows) =>
    rows.map((row) => [
      row.textContent.trim().split(/\s{2,}/)[0],
      row.querySelector('input').checked,
    ]),
  );
check(
  companionRows.length === 4 &&
    companionRows[0][0].startsWith('internal/orders/handler_test.go') &&
    companionRows[0][1] &&
    companionRows[1][1] &&
    !companionRows[2][1],
  'the Animate dialog lists suggested companions with reasons and ticks the strongest',
  JSON.stringify(companionRows),
);
check(
  !companionRows.some(([text]) => text.startsWith('vendor/')),
  'a file in a folder on the ignore list is not suggested',
  JSON.stringify(companionRows),
);

// ---- a suggested companion can be ignored for good, as a file or as a folder
// it is in
const ignoreDialog = page.locator('.dialog.ignore');
await page
  .locator('.companions .companion', { hasText: 'limiter.go' })
  .getByRole('button', { name: 'Ignore always…' })
  .click();
await ignoreDialog.waitFor();
await page.keyboard.press('Escape');
await ignoreDialog.waitFor({ state: 'detached' });
check(
  (await page.locator('.dialog.animate').isVisible()) &&
    (await page.locator('.companions .companion').count()) === 4,
  'Escape closes the ignore dialog only, and nothing is ignored',
);
await page
  .locator('.companions .companion', { hasText: 'lib/acme/metrics/counter.go' })
  .getByRole('button', { name: 'Ignore always…' })
  .click();
await ignoreDialog.waitFor();
check(
  (await ignoreDialog.locator('#ignore-pattern').inputValue()) ===
    '/lib/acme/metrics/counter.go' &&
    (await ignoreDialog.locator('.scope').count()) === 4,
  'the ignore dialog starts from the file itself and offers each folder above it',
);
await ignoreDialog.locator('.scope').nth(2).click();
check(
  (await ignoreDialog.locator('#ignore-pattern').inputValue()) === '/lib/acme/',
  'choosing a folder puts its pattern in the field',
);
await ignoreDialog
  .getByText(
    'Matches 3 code files in this workspace, 1 of them in the list of companions.',
  )
  .waitFor();
await ignoreDialog.locator('#ignore-pattern').fill('/lib/[z-a]/');
await ignoreDialog.getByText('This cannot be read as a pattern.').waitFor();
check(
  await ignoreDialog
    .getByRole('button', { name: 'Ignore always' })
    .isDisabled(),
  'a pattern that cannot be read cannot be added',
);
await ignoreDialog.locator('#ignore-pattern').fill('/lib/acme/');
await ignoreDialog.getByText('Matches 3 code files').waitFor();
await shot('09a-ignore-dialog');
await ignoreDialog.getByRole('button', { name: 'Ignore always' }).click();
await ignoreDialog.waitFor({ state: 'detached' });
check(
  (await page.locator('.companions .companion').count()) === 3 &&
    (await page
      .locator('.companions .companion', { hasText: 'lib/acme' })
      .count()) === 0,
  "the ignored folder's file leaves the list of companions",
);
check(
  (await page.locator('.companions .check input:checked').count()) === 2,
  'ignoring a file keeps the ticks of the others',
);
// The ticked companion files are listed first. A file whose tick is taken
// off moves to directly under the ticked files, and back when it is ticked
// again. The rows slide to their new places.
const companionNames = () =>
  page
    .locator('.companions .check span')
    .evaluateAll((spans) =>
      spans.map((span) => span.firstChild.textContent.trim().split('/').pop()),
    );
const companionsAtRest = () =>
  page.waitForFunction(() =>
    document
      .querySelector('.companions')
      .getAnimations({ subtree: true })
      .every((animation) => animation.playState !== 'running'),
  );
await page.evaluate(() => {
  window.__rowsMoved = new Set();
  const animate = Element.prototype.animate;
  Element.prototype.animate = function (...args) {
    const moved = (Array.isArray(args[0]) ? args[0] : []).some((frame) =>
      /translateY\((?!0px)/.test(frame.transform ?? ''),
    );
    if (moved && this.classList.contains('companion'))
      window.__rowsMoved.add(
        this.querySelector('.check span').firstChild.textContent.trim(),
      );
    return animate.apply(this, args);
  };
});
const namesAtStart = (await companionNames()).join();
const firstCompanion = page.locator('.companions .companion').first();
await firstCompanion.locator('input').uncheck();
await companionsAtRest();
const namesUnticked = (await companionNames()).join();
const rowsMoved = await page.evaluate(() => window.__rowsMoved.size);
await page
  .locator('.companions .companion', { hasText: 'handler_test.go' })
  .locator('input')
  .check();
await companionsAtRest();
check(
  namesAtStart === 'handler_test.go,store.go,limiter.go' &&
    namesUnticked === 'store.go,handler_test.go,limiter.go' &&
    (await companionNames()).join() === namesAtStart,
  'the ticked companion files are listed first, and a file moves when its tick changes',
  `${namesAtStart} | ${namesUnticked} | ${await companionNames()}`,
);
check(
  rowsMoved === 2,
  'the rows of the companion files slide to their new places',
  String(rowsMoved),
);
// The files that match the search are listed over the dialog, below the
// search field. The dialog keeps its place and its size, nothing covers the
// list, and the list scrolls when it has more files than fit.
// The folder gets six more files for this, so that more files match than
// fit in the list. They are deleted again below.
const spareFiles = [1, 2, 3, 4, 5, 6].map((n) => `spare/e${n}.txt`);
await page.evaluate((paths) => {
  for (const path of paths) window.__mockSetFile(path, '');
}, spareFiles);
const animateBox = () => page.locator('.dialog.animate').boundingBox();
const animateBefore = JSON.stringify(await animateBox());
await page.getByLabel('Add a companion file').fill('e');
await page.locator('.hit').first().waitFor();
const hitList = await page.locator('.hits').evaluate((list) => {
  const box = list.getBoundingClientRect();
  const field = document
    .querySelector('[aria-label="Add a companion file"]')
    .getBoundingClientRect();
  const shows = (x, y) => list.contains(document.elementFromPoint(x, y));
  return {
    files: list.children.length,
    scrolls: list.scrollHeight > list.clientHeight,
    inWindow: box.top >= 0 && box.bottom <= window.innerHeight,
    uncovered:
      shows(box.left + 4, box.top + 4) &&
      shows(box.left + box.width / 2, box.top + box.height / 2) &&
      shows(box.right - 24, box.bottom - 4),
    underField:
      box.top >= field.bottom &&
      box.top - field.bottom < 8 &&
      Math.abs(box.left - field.left) < 1 &&
      Math.abs(box.width - field.width) < 1,
  };
});
check(
  JSON.stringify(await animateBox()) === animateBefore,
  'the list of matching files leaves the dialog as large as it was',
  `${animateBefore} ${JSON.stringify(await animateBox())}`,
);
check(
  hitList.inWindow && hitList.uncovered && hitList.underField,
  'the list of matching files is below the search field, inside the window, with nothing over it',
  JSON.stringify(hitList),
);
check(
  hitList.files > 8 && hitList.scrolls,
  'the list of matching files scrolls when it has more files than fit',
  JSON.stringify(hitList),
);
await shot('09b-companion-search');
// Scrolling the list to its end keeps it open, and the last file can be
// reached.
await page.locator('.hits').evaluate((list) => {
  list.scrollTop = list.scrollHeight;
});
await page.waitForFunction(
  () => document.querySelector('.hits')?.scrollTop > 0,
);
const lastHit = await page.locator('.hits').evaluate((list) => {
  const box = list.getBoundingClientRect();
  const last = list.lastElementChild.getBoundingClientRect();
  return last.bottom <= box.bottom + 1 && last.top >= box.top;
});
check(lastHit, 'the last matching file can be scrolled into view');
// Escape closes the list and leaves the dialog open.
await page.keyboard.press('Escape');
await page.locator('.hits').waitFor({ state: 'detached' });
check(
  (await page.locator('.dialog.animate').count()) === 1 &&
    JSON.stringify(await animateBox()) === animateBefore,
  'Escape closes the list of matching files and not the dialog',
);
// The arrow keys move through the list of matching files, the list scrolls
// to keep the file they are on in view, and Enter adds that file. The list
// of companion files is made lower and scrolled to its end for this, so that
// the row of the added file, which is the first of the list, is out of view
// until the list is scrolled to it.
await page.locator('.companions').evaluate((list) => {
  list.style.maxHeight = '100px';
  list.scrollTop = list.scrollHeight;
  // The list of matching files closes when the companion files are
  // scrolled, so the scroll is let finish before the search starts.
  return new Promise((done) =>
    requestAnimationFrame(() => requestAnimationFrame(done)),
  );
});
await page.getByLabel('Add a companion file').fill('e');
await page.locator('.hit.on').waitFor();
const hitNames = await page.locator('.hit').allTextContents();
const markedHit = async () =>
  (await page.locator('.hit.on').allTextContents()).join();
const startsOnFirst = (await markedHit()) === hitNames[0];
for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowDown');
const onTwelfth = (await markedHit()) === hitNames[12];
const twelfthInView = await page.locator('.hits').evaluate((list) => {
  const box = list.getBoundingClientRect();
  const row = list.querySelector('.hit.on').getBoundingClientRect();
  return row.top >= box.top - 1 && row.bottom <= box.bottom + 1;
});
// Back up to ledger.py, the fifth file of the list.
for (let i = 0; i < 8; i++) await page.keyboard.press('ArrowUp');
const onFifth = (await markedHit()) === hitNames[4];
check(
  startsOnFirst && onTwelfth && onFifth && hitNames[4].endsWith('ledger.py'),
  'the arrow keys move through the list of matching files',
  `${startsOnFirst} ${onTwelfth} ${onFifth} ${hitNames.join()}`,
);
check(
  twelfthInView,
  'the list of matching files scrolls to the file the arrow keys are on',
);
await page.keyboard.press('Enter');
await page.locator('.hits').waitFor({ state: 'detached' });
check(
  (await page
    .locator('.companions .check', { hasText: 'ledger.py' })
    .locator('input')
    .isChecked()) &&
    (await page.getByLabel('Add a companion file').inputValue()) === '' &&
    (await page.locator('.dialog.animate').count()) === 1,
  'Enter adds the file the arrow keys are on and empties the search field',
);
// The row of the added file is scrolled into view and highlighted, and the
// highlight is taken off after it faded out.
const addedRow = await page.locator('.companions').evaluate((list) => {
  const row = list.querySelector('.companion.added');
  if (!row) return null;
  const box = list.getBoundingClientRect();
  const at = row.getBoundingClientRect();
  return {
    name: row.querySelector('.check span').firstChild.textContent.trim(),
    inView: at.top >= box.top - 1 && at.bottom <= box.bottom + 1,
    first: row === list.querySelector('.companion'),
    scrolled: list.scrollTop === 0,
  };
});
check(
  addedRow?.name.endsWith('ledger.py') &&
    addedRow.first &&
    addedRow.inView &&
    addedRow.scrolled,
  'an added file is listed with the ticked files, scrolled into view and highlighted',
  JSON.stringify(addedRow),
);
await shot('09g-companion-added');
await page.locator('.companion.added').waitFor({ state: 'detached' });
check(true, 'the highlight of an added file is taken off after it faded out');
await page.locator('.companions').evaluate((list) => {
  list.style.maxHeight = '';
});
await page.evaluate((paths) => {
  for (const path of paths) window.__mockDeleteFile(path);
}, spareFiles);
await page.getByLabel('Add a companion file').fill('ledger');
await page.locator('.hit').first().click();
check(
  await page
    .locator('.companions .check', { hasText: 'ledger.py' })
    .locator('input')
    .isChecked(),
  'any file can be added as a companion',
);
// The dialog says how long the film usually takes to make. The range follows
// the length the user picks.
const estimateLine = page.locator('.dialog.animate .estimate');
const rangeOf = async () =>
  ((await estimateLine.textContent()) ?? '').match(
    /Usually takes (\d+–\d+ min) to make\./,
  )?.[1];
await page.getByRole('button', { name: 'Deep · ~5 min' }).click();
await page.waitForFunction(() =>
  /Usually takes \d+–\d+ min to make/.test(
    document.querySelector('.dialog.animate .estimate')?.textContent ?? '',
  ),
);
const deepRange = await rangeOf();
check(
  !!deepRange &&
    /first estimate from the size of the code/.test(
      (await estimateLine.textContent()) ?? '',
    ),
  'the Animate dialog says how long the film usually takes to make',
  await estimateLine.textContent(),
);
await page.evaluate(() => (window.__mockEstimateSamples = 4));
await page.locator('#animate-text').fill('Follow one order to the store');
await page.getByRole('button', { name: 'Short · ~1 min' }).click();
await page.waitForFunction(
  (deep) =>
    !(
      document.querySelector('.dialog.animate .estimate')?.textContent ?? deep
    ).includes(deep),
  deepRange,
);
const shortRange = await rangeOf();
check(
  !!shortRange &&
    parseInt(shortRange) < parseInt(deepRange) &&
    /Going by 4 earlier jobs with Mock Agent on this computer/.test(
      ((await estimateLine.textContent()) ?? '').replace(/\s+/g, ' '),
    ),
  'the estimate is shorter for a shorter film and names the earlier jobs it goes by',
  `${deepRange} then ${await estimateLine.textContent()}`,
);
await shot('09-animate-dialog');
await page
  .getByRole('dialog')
  .getByRole('button', { name: 'Animate', exact: true })
  .click();
await page.locator('.outline-pane').waitFor();
check(
  (await page.locator('.dock .kicker').first().textContent()) ===
    'Animate · handler.go',
  'the dock names the job and the file',
);
check(
  (await page.locator('.outline-list li').count()) === 3,
  'the story outline is shown while the film is being made',
);
const animateRequest = await page.evaluate(() => window.__mockLastRequest);
check(
  animateRequest.kind === 'animate' &&
    animateRequest.lengthSeconds === 60 &&
    animateRequest.companions.length === 3 &&
    animateRequest.instructions === 'Follow one order to the store',
  'the job is started with the ticked companions, the instructions and the length',
  JSON.stringify(animateRequest),
);
await page
  .locator('.dock .step.now', { hasText: 'Animating chapter' })
  .waitFor();
check(
  (await page.locator('.dock .pill.estimate').textContent()) ===
    `usually ${shortRange}`,
  'the dock says how long the running job usually takes',
  await page.locator('.dock .pill.estimate').textContent(),
);
// The tags under the job's title are on one line and inside the column, and the
// row of buttons below the steps holds the Cancel button and no tag.
const dockLayout = await page.evaluate(() => {
  const column = document.querySelector('.dock .steps').getBoundingClientRect();
  const pills = Array.from(document.querySelectorAll('.dock-meta .pill')).map(
    (el) => el.getBoundingClientRect(),
  );
  const foot = document.querySelector('.dock-foot');
  return {
    pills: pills.length,
    oneLine: pills.every((box) => Math.abs(box.top - pills[0].top) < 1),
    inside: pills.every(
      (box) => box.left >= column.left && box.right <= column.right,
    ),
    footButtons: Array.from(foot.querySelectorAll('button')).map((el) =>
      el.textContent.trim(),
    ),
    footPills: foot.querySelectorAll('.pill').length,
  };
});
check(
  dockLayout.pills === 3 &&
    dockLayout.oneLine &&
    dockLayout.inside &&
    dockLayout.footButtons.join() === 'Cancel' &&
    dockLayout.footPills === 0,
  'the tags of a job are on one line, and Cancel is by itself below the steps',
  JSON.stringify(dockLayout),
);
// A step whose label is too long for one line wraps, grows taller, and pushes
// the next step down. The label is made longer here because the in-memory
// backend plays no fix round, which is the step with the longest label.
const wrapped = await page.evaluate(() => {
  const steps = Array.from(document.querySelectorAll('.dock .step'));
  const label = steps[0].querySelector('.label');
  const text = label.textContent;
  const before = steps[0].getBoundingClientRect().height;
  label.textContent = 'Fixing what the checks found in the film (round 12)';
  const first = steps[0].getBoundingClientRect();
  const second = steps[1].getBoundingClientRect();
  const words = label.getBoundingClientRect();
  const result = {
    before,
    after: first.height,
    clear: second.top >= words.bottom,
  };
  label.textContent = text;
  return result;
});
check(
  wrapped.after > wrapped.before && wrapped.clear,
  'a step with a long label wraps without touching the step below it',
  JSON.stringify(wrapped),
);
await shot('09b-animate-job');
// The user reads the source while the film is being made. The finished film
// replaces the source view without a click.
await page.locator('.tab.source-tab').click();
await page.locator('.player:not(.waiting)').waitFor({ timeout: 60000 });
check(
  (await page.locator('.tab.kinds.on', { hasText: 'Film' }).count()) === 1 &&
    (await page.locator('.dock .outcome').count()) === 1 &&
    (await page
      .locator('.dock')
      .getByRole('button', { name: 'Show the film' })
      .count()) === 0,
  'a finished film is shown on the Film tab without a click',
);
check(
  /4 chapters/.test(await page.locator('.inspector').textContent()),
  'the film is shown with its chapters in the inspector',
);
await page.locator('.tab.kinds').click();
const madeMarks = [
  await menuCommand('Blueprint').locator('.menu-mark').innerText(),
  await menuCommand('Film').locator('.menu-mark').innerText(),
];
await page.keyboard.press('Escape');
check(
  madeMarks.join() === 'made,made' &&
    (await page.locator('.lib-item').count()) === 2,
  'the file now has a film next to its blueprint',
  madeMarks.join(),
);
await page.getByRole('button', { name: 'Close', exact: true }).click();
await page.locator('.chapter-row').nth(2).click();
await page.waitForFunction(() =>
  /^3 \/ 4/.test(document.querySelector('.player .chap').textContent),
);
check(true, 'clicking a chapter in the inspector seeks the film to it');
// The film's rationales are listed in the inspector, each under the heading
// of its bubble. A click on a heading goes to the chapter of that bubble.
const filmRationales = page.locator('.inspector .rationale-item');
check(
  (await filmRationales.count()) === 2 &&
    (await filmRationales.locator('.rationale-head').allTextContents()).join(
      ' | ',
    ) === 'ROUTING · PRIORITY | FLUSH · flushLocked()' &&
    (await filmRationales.locator('.basis.inferred').count()) === 1 &&
    (await filmRationales.locator('.on').count()) === 0,
  'the inspector lists the rationales of a film and says which are inferred',
  await filmRationales.allTextContents().then((all) => all.join(' | ')),
);
await filmRationales.nth(1).locator('.rationale-head').click();
await page.waitForFunction(() =>
  /^4 \/ 4/.test(document.querySelector('.player .chap').textContent),
);
check(
  await filmRationales.nth(1).evaluate((el) => el.classList.contains('on')),
  'a click on the heading of a rationale goes to its chapter, and the rationale is marked',
);
check(
  (await page
    .frameLocator('.canvas iframe')
    .locator('.cj-why-chip')
    .count()) === 3,
  'the bubbles of the film that have a rationale carry a chip',
);
await shot('09f-film-rationale');
await page.locator('.chapter-row').nth(2).click();
await page.waitForFunction(() =>
  /^3 \/ 4/.test(document.querySelector('.player .chap').textContent),
);
const speed = page.getByLabel('Speed');
check(
  (await speed.locator('option').allTextContents()).join(' ') ===
    '0.75× 1× 1.25× 2× 4×',
  'the film can be slowed to 0.75× and sped up to 4×',
);
await speed.selectOption('4');
await page.waitForTimeout(600);
check(
  (await speed.inputValue()) === '4' &&
    (await speed.locator('option[value="4"]').isEnabled()),
  'the film reports that it plays at 4×',
);
await speed.selectOption('1');
await shot('09c-film');

// ---- Back and Forward: a code link leaves the film, Back returns to it where
// it was
const seconds = async () => {
  const [m, sec] = (await page.locator('.player .time').textContent())
    .trim()
    .split(' / ')[0]
    .split(':')
    .map(Number);
  return m * 60 + sec;
};
const backButton = page
  .locator('.toolbar')
  .getByRole('button', { name: 'Back', exact: true });
const forwardButton = page
  .locator('.toolbar')
  .getByRole('button', { name: 'Forward', exact: true });
const leftAt = await seconds();
check(
  leftAt > 30 &&
    (await forwardButton.isDisabled()) &&
    (await backButton.isEnabled()),
  'Forward is disabled at the newest place and Back is enabled',
  String(leftAt),
);
// Every companion file is given 600 lines, so that the file that opens is
// much longer than the window.
await page.evaluate(() => {
  const text = Array.from(
    { length: 600 },
    (_, i) => `    total += lines[${i}].price // line ${i + 1}`,
  ).join('\n');
  for (const name of [
    'internal/billing/ledger.py',
    'internal/orders/store.go',
    'internal/orders/limiter.go',
    'internal/orders/handler_test.go',
  ])
    window.__mockSetFile(name, text + '\n');
});
await page.locator('.inspector .companion .ref').first().click();
await page.locator('.tab.source-tab.on').waitFor();
await page.locator('.source-line').first().waitFor();
// Scrolls the source view to its end and measures where things are.
const longSource = await page.evaluate(async () => {
  const source = document.querySelector('.source');
  source.scrollTop = source.scrollHeight;
  await new Promise((done) => setTimeout(done, 200));
  const box = source.getBoundingClientRect();
  const lines = Array.from(source.querySelectorAll('.source-line'));
  const last = lines[lines.length - 1];
  return {
    pageScrolls: document.scrollingElement.scrollHeight - window.innerHeight,
    sourceBottom: Math.round(box.bottom),
    windowHeight: window.innerHeight,
    lastNumber: last.querySelector('.source-num').textContent,
    gapAfterLastLine: Math.round(
      box.bottom - last.getBoundingClientRect().bottom,
    ),
  };
});
check(
  longSource.pageScrolls <= 0 &&
    longSource.sourceBottom <= longSource.windowHeight,
  'a long file scrolls inside the source view, which ends inside the window',
  JSON.stringify(longSource),
);
check(
  longSource.lastNumber === '600' &&
    longSource.gapAfterLastLine >= 0 &&
    longSource.gapAfterLastLine < 20,
  'the last line of a long file is at the bottom of the source view when it is scrolled to its end',
  JSON.stringify(longSource),
);
check(
  /ledger\.py|store\.go|limiter\.go|handler_test\.go/.test(
    await page.locator('.toolbar .crumb').textContent(),
  ) && (await page.locator('.player').count()) === 0,
  'a companion file opens in the source view',
  await page.locator('.toolbar .crumb').textContent(),
);
const companionCrumb = await page.locator('.toolbar .crumb').textContent();
await backButton.hover();
check(
  await backButton.evaluate(
    (el) =>
      getComputedStyle(el, '::after').display === 'block' &&
      /^"Back \(/.test(getComputedStyle(el, '::after').content),
  ),
  'the Back button says what it does and names its keys',
);
await shot('09c-back-tip');
await backButton.click();
await page.locator('.player:not(.waiting)').waitFor({ timeout: 20000 });
await page
  .waitForFunction(
    () =>
      !/^0:0[0-2] /.test(
        document.querySelector('.player .time').textContent.trim(),
      ),
    null,
    { timeout: 5000 },
  )
  .catch(() => {});
check(
  /handler\.go/.test(await page.locator('.toolbar .crumb').textContent()) &&
    (await page.locator('.tab.kinds.on', { hasText: 'Film' }).count()) === 1,
  'Back returns to the film the link was clicked in',
);
check(
  Math.abs((await seconds()) - leftAt) <= 3,
  'the film continues from the moment it was left at',
  `${leftAt} -> ${await seconds()}`,
);
check(await forwardButton.isEnabled(), 'Forward is enabled after going back');
await forwardButton.click();
await page.locator('.tab.source-tab.on').waitFor();
check(
  (await page.locator('.toolbar .crumb').textContent()) === companionCrumb,
  'Forward goes to the companion file again',
);
// The browser build is not macOS to the app, so Back is Alt with the left
// arrow.
await page.keyboard.press('Alt+ArrowLeft');
await page.locator('.player:not(.waiting)').waitFor({ timeout: 20000 });
check(
  (await page.locator('.tab.kinds.on', { hasText: 'Film' }).count()) === 1,
  'the keyboard goes back as well',
);
// Going somewhere new from the middle of the list drops the places after it.
await showKind('Blueprint');
await page.locator('.inspector', { hasText: 'This blueprint' }).waitFor();
check(
  await forwardButton.isDisabled(),
  'a new place replaces the ones Forward led to',
);
await backButton.click();
await page.locator('.player:not(.waiting)').waitFor({ timeout: 20000 });

// ---- a film continues where it was left when its tab is opened again
{
  const filmWasAt = await seconds();
  await page.locator('.tab.source-tab').click();
  await page.locator('.source-line').first().waitFor();
  await showKind('Film');
  await page.locator('.player:not(.waiting)').waitFor({ timeout: 20000 });
  await page
    .waitForFunction(
      () =>
        !/^0:0[0-2] /.test(
          document.querySelector('.player .time').textContent.trim(),
        ),
      null,
      { timeout: 5000 },
    )
    .catch(() => {});
  check(
    filmWasAt > 30 && Math.abs((await seconds()) - filmWasAt) <= 3,
    'a film that is opened again by its tab continues where it was left',
    `${filmWasAt} -> ${await seconds()}`,
  );

  // The film's buttons name themselves at once, above the bar.
  const play = page
    .locator('.player')
    .getByRole('button', { name: /^(Play|Pause)$/ });
  await play.hover();
  check(
    await play.evaluate((el) => {
      const tip = getComputedStyle(el, '::after');
      return (
        tip.display === 'block' &&
        /\(Space\)/.test(tip.content) &&
        parseFloat(tip.bottom) > 0
      );
    }),
    'the Play button has a label that appears at once, above it',
  );

  // A click inside the film does not take the keyboard away from the app.
  const stage = await page.locator('.canvas iframe').boundingBox();
  await page.mouse.click(stage.x + stage.width / 2, stage.y + stage.height / 2);
  await page.waitForTimeout(200);
  check(
    await page.evaluate(() => document.activeElement?.tagName !== 'IFRAME'),
    'a click inside the film leaves the keyboard focus with the app',
  );
  await page.keyboard.press('Alt+ArrowLeft');
  await page
    .locator('.tab.source-tab.on')
    .waitFor({ timeout: 5000 })
    .catch(() => {});
  check(
    (await page.locator('.tab.source-tab.on').count()) === 1,
    'the key for Back works after a click inside the film',
  );
  await page.keyboard.press('Alt+ArrowRight');
  await page.locator('.player:not(.waiting)').waitFor({ timeout: 20000 });
  if (
    await page.locator('.player').getByRole('button', { name: 'Pause' }).count()
  )
    await page
      .locator('.player')
      .getByRole('button', { name: 'Pause' })
      .click();

  // Back passes over a file that was deleted after the user looked at it.
  await row('README.md').click();
  await page.locator('.toolbar .crumb', { hasText: 'README.md' }).waitFor();
  await row('go.mod').click();
  await page.locator('.toolbar .crumb', { hasText: 'go.mod' }).waitFor();
  await page.evaluate(() => window.__mockDeleteFile('README.md'));
  await backButton.click();
  await page.locator('.player:not(.waiting)').waitFor({ timeout: 20000 });
  check(
    /handler\.go/.test(await page.locator('.toolbar .crumb').textContent()) &&
      (await page
        .locator('.toast', { hasText: 'README.md is no longer there.' })
        .count()) === 1,
    'Back passes over a deleted file, says so, and shows the place before it',
    await page.locator('.toolbar .crumb').textContent(),
  );
  check(
    await forwardButton.isEnabled(),
    'Forward still leads to the place after the deleted file',
  );
}

// ---- feedback on the film: a pinned moment, a pointed-at element, then a new
// version
const filmScrub = await page.locator('.player .scrub').boundingBox();
await page.keyboard.down('Alt');
await page.mouse.click(
  filmScrub.x + filmScrub.width * 0.5,
  filmScrub.y + filmScrub.height / 2,
);
await page.keyboard.up('Alt');
await page.locator('.feedback .pill', { hasText: 'pinned at 0:41' }).waitFor();
check(
  (await page.locator('.player .scrub .pin').count()) === 1,
  'holding Alt while clicking the scrubber pins that moment for feedback',
);
// Where the two buttons of the feedback box are, measured from the top left
// corner of the text box above them, as "x,y x,y". Measuring from the text box
// leaves out how far the inspector is scrolled.
const feedbackButtons = () =>
  page.locator('.feedback').evaluate((box) => {
    const origin = box.querySelector('textarea').getBoundingClientRect();
    return Array.from(box.querySelectorAll('.line .btn'))
      .map((button) => button.getBoundingClientRect())
      .map(
        (at) => `${Math.round(at.x - origin.x)},${Math.round(at.y - origin.y)}`,
      )
      .join(' ');
  });
const buttonsBefore = await feedbackButtons();
await page.getByRole('button', { name: 'Point at…' }).click();
await page.locator('.feedback .picking').waitFor();
await page.getByRole('button', { name: 'Stop pointing' }).waitFor();
check(
  (await feedbackButtons()) === buttonsBefore,
  'the buttons of the feedback box stay in place when "Point at…" is clicked',
  `${buttonsBefore} -> ${await feedbackButtons()}`,
);
const filmFrame = page.frameLocator(
  'iframe[aria-label="How an order moves through the orders Handler"]',
);
await filmFrame.locator('body.picking').waitFor();
// The camera is zoomed in, so some machines are outside the frame. One whose
// centre is inside the frame is clicked.
const frameBox = await page
  .locator('iframe[aria-label="How an order moves through the orders Handler"]')
  .boundingBox();
const machines = filmFrame.locator('.scene-box:visible [data-cj="machine"]');
let target = null;
for (let i = 0; i < (await machines.count()) && !target; i++) {
  const box = await machines.nth(i).boundingBox();
  const [cx, cy] = [box.x + box.width / 2, box.y + box.height / 2];
  if (
    cx > frameBox.x + 20 &&
    cx < frameBox.x + frameBox.width - 20 &&
    cy > frameBox.y + 80 &&
    cy < frameBox.y + frameBox.height - 20
  )
    target = [cx, cy];
}
await page.mouse.click(target[0], target[1]);
await page.locator('.feedback .pill', { hasText: 'points at:' }).waitFor();
check(
  (await feedbackButtons()) === buttonsBefore,
  'the buttons stay in place when the pointed-at element is attached',
  `${buttonsBefore} -> ${await feedbackButtons()}`,
);
check(
  (await filmFrame.locator('body.picking').count()) === 0,
  'pointing at an element attaches it and ends point-at mode',
);
await page.getByLabel('Feedback').fill('This machine needs a clearer label');
await shot('09d-feedback');
await page.getByRole('button', { name: 'Send feedback' }).click();
await page
  .locator('.dock .kicker', { hasText: 'Film feedback · handler.go' })
  .waitFor();
const feedbackRequest = await page.evaluate(() => window.__mockLastRequest);
check(
  feedbackRequest.kind === 'feedback' &&
    feedbackRequest.baseVersion === 1 &&
    feedbackRequest.feedback.text === 'This machine needs a clearer label' &&
    Math.abs(feedbackRequest.feedback.time - 41.5) < 3 &&
    !!feedbackRequest.feedback.pointAt.selector &&
    feedbackRequest.feedback.pointAt.box.length === 4 &&
    !!feedbackRequest.feedback.pointAt.scene,
  'the feedback job carries the words, the moment and the pointed-at element',
  JSON.stringify(feedbackRequest.feedback),
);
await page
  .locator('.dock .log', { hasText: 'Done. The film passed every check.' })
  .waitFor({ timeout: 45000 });
await page
  .locator('.inspector', { hasText: 'Changed after feedback' })
  .waitFor();
check(
  (await page.locator('.toolbar select option').count()) === 2 &&
    (await page
      .locator('.feedback .pill', { hasText: 'points at:' })
      .count()) === 0,
  'feedback adds a version and what was attached is cleared',
);
await page.getByRole('button', { name: 'Close', exact: true }).click();

// ---- changing the outline restarts the film with the edited outline
await page
  .locator('.toolbar')
  .getByRole('button', { name: 'Regenerate…' })
  .click();
await page
  .getByRole('dialog')
  .getByText('Make the film again for handler.go')
  .waitFor();
check(
  (await page.locator('.companions .check input:checked').count()) === 3,
  'making a film again starts from the companions of the film on screen',
);
await page
  .getByRole('dialog')
  .getByRole('button', { name: 'Make it again' })
  .click();
await page.locator('.outline-pane').waitFor();
await page.getByRole('button', { name: 'Change the outline…' }).click();
await page.getByLabel('Title of chapter 2').fill('2 · Waiting in the queue');
await page.getByRole('button', { name: 'Remove chapter 3' }).click();
check(
  await page.getByRole('button', { name: 'Remove chapter 1' }).isDisabled(),
  'an outline keeps at least two chapters',
);
await shot('09e-outline');
await page
  .getByRole('button', { name: 'Make the film with this outline' })
  .click();
await page.waitForFunction(
  () =>
    !!window.__mockLastRequest?.outline &&
    document.querySelectorAll('.outline-list li').length === 2,
);
const outlineRequest = await page.evaluate(() => window.__mockLastRequest);
check(
  outlineRequest.outline.chapters.length === 2 &&
    outlineRequest.outline.chapters[1].title === '2 · Waiting in the queue' &&
    outlineRequest.companions.length === 3,
  'the film is started again with the edited outline',
  JSON.stringify(outlineRequest.outline),
);
check(
  (await page.locator('.outline-list li').count()) === 2,
  'the dock shows the edited outline',
);
await page
  .locator('.dock .log', { hasText: 'Done. The film passed every check.' })
  .waitFor({ timeout: 45000 });
await page.locator('.player:not(.waiting)').waitFor({ timeout: 20000 });
check(
  (await page.locator('.toolbar select option').count()) === 3,
  'a film made from an outline the user edited is shown as a new version',
);
await page.getByRole('button', { name: 'Close', exact: true }).click();
await showKind('Blueprint');
await page.locator('.inspector', { hasText: 'This blueprint' }).waitFor();
check(true, 'Blueprint still shows the blueprint of the same file');

// ---- a whole folder: the size estimate and the warning, then a visual of the
// folder
await row('web').hover();
await row('web').locator('.folder-viz').click();
await page.locator('.empty .warn-box').waitFor();
check(
  /This is a large folder\./.test(
    await page.locator('.empty .warn-box').textContent(),
  ) &&
    /about 120 thousand tokens/.test(
      await page.locator('.empty .meta').textContent(),
    ),
  'a large folder shows its size and a stronger warning',
  await page.locator('.empty .meta').textContent(),
);
await row('orders').hover();
await row('orders').locator('.folder-viz').click();
await page.locator('.empty .fname', { hasText: 'orders/' }).waitFor();
check(
  /4 code files/.test(await page.locator('.empty .meta').textContent()) &&
    /costs more than a file/.test(
      await page.locator('.empty .warn-box').textContent(),
    ),
  'selecting a folder shows how much code a visual of it has to read',
  await page.locator('.empty .meta').textContent(),
);
check(
  (await page.locator('.toolbar .tab').allTextContents())
    .map((text) => text.trim())
    .join() === 'Blueprint,Map' &&
    (await page.locator('.toolbar .crumb').textContent()).replace(
      /\s+/g,
      '',
    ) === 'internal/orders/',
  'a folder has the Blueprint tab and the Map tab',
);
await shot('10-folder');
await page.getByRole('button', { name: 'Visualise this folder…' }).click();
check(
  /4 files, about 4 thousand tokens/.test(
    await page.getByRole('dialog').locator('.warn-box').textContent(),
  ),
  'the instructions step repeats the warning before the job starts',
);
await page
  .getByRole('dialog')
  .getByRole('button', { name: 'Visualise the folder' })
  .click();
await page
  .locator('.dock .kicker', { hasText: 'Visualise · orders/' })
  .waitFor();
check(
  (await page.evaluate(() => window.__mockLastRequest.subject[0])) ===
    'internal/orders/',
  'the job is started for the folder',
);
await page
  .locator('.dock .log', { hasText: 'Done. The visual passed every check.' })
  .waitFor({ timeout: 45000 });
await page.locator('.inspector', { hasText: 'This blueprint' }).waitFor();
check(
  (await row('orders').locator('.badge.dot').count()) === 1 &&
    (await page.locator('.lib-item').count()) === 3,
  'the folder gets a badge in the tree and its visual is in the library',
);
// The thumbnails of the library. A thumbnail is a frame with the page of
// its artifact. Only a thumbnail that is in view has its frame, and the
// page is asked for the theme of the app.
{
  const framesInLibrary = (count) =>
    page.waitForFunction(
      (wanted) =>
        document.querySelectorAll('.lib-item .thumb iframe').length === wanted,
      count,
      { timeout: 5000 },
    );
  await framesInLibrary(3);
  const asked = await page.evaluate(() => {
    const frame = document.querySelector('.lib-item .thumb iframe');
    return [
      new URL(frame.src).searchParams.get('theme'),
      document.documentElement.dataset.theme,
    ];
  });
  // The list is made so low that only its first row is in view.
  await page.evaluate(() => {
    const list = document.querySelector('.lib-list');
    list.style.flex = 'none';
    list.style.height = '40px';
  });
  const onlyInView = await framesInLibrary(1).then(
    () => true,
    () => false,
  );
  await page.evaluate(() => {
    const list = document.querySelector('.lib-list');
    list.style.flex = '';
    list.style.height = '';
  });
  const backInView = await framesInLibrary(3).then(
    () => true,
    () => false,
  );
  check(
    asked[0] === asked[1] && onlyInView && backInView,
    'a thumbnail of the library has its frame only while it is in view, and its page is asked for the theme of the app',
    `${asked.join(' / ')} ${onlyInView} ${backInView}`,
  );
}
await page.getByRole('button', { name: 'Close', exact: true }).click();
await row('handler.go').click();
await page.locator('.inspector', { hasText: 'This blueprint' }).waitFor();

// ---- a pipeline: two artifacts joined where their code meets
await row('store.go').click();
await page
  .locator('.empty')
  .getByRole('button', { name: 'Visualise', exact: true })
  .click();
await page
  .getByRole('dialog')
  .getByRole('button', { name: 'Visualise' })
  .click();
// The user selects another file while the visual is being made. The finished
// visual does not take them away from that file, and the dock offers a button
// that opens it.
await row('handler.go').click();
await page
  .locator('.dock .log', { hasText: 'Done. The visual passed every check.' })
  .waitFor({ timeout: 45000 });
check(
  (await page.locator('.row.selected', { hasText: 'handler.go' }).count()) ===
    1,
  'a visual that finishes while another file is selected does not replace that file',
);
await page
  .locator('.dock')
  .getByRole('button', { name: 'Show the visual' })
  .click();
await page.locator('.inspector', { hasText: 'store.go' }).waitFor();
check(
  (await page.locator('.row.selected', { hasText: 'store.go' }).count()) ===
    1 &&
    (await page
      .locator('.dock')
      .getByRole('button', { name: 'Show the visual' })
      .count()) === 0,
  'the button in the dock opens the finished visual and its file',
);
await page.getByRole('button', { name: 'Close', exact: true }).click();
check(
  /ports · 1 in · 0 out/.test(
    await page.locator('.lib-item', { hasText: 'store.go' }).textContent(),
  ),
  'the library shows how many ports an artifact has',
);
check(
  /Connects to/.test(await page.locator('.inspector').textContent()),
  'an artifact that meets another in the code says what it connects to',
);
// How far the middle of the tick box of a library item is to the side of
// the middle of the cross of its delete button, in pixels.
const tickBesideCross = await page
  .locator('.lib-item', { hasText: 'store.go' })
  .evaluate((item) => {
    const middle = (element) => {
      const box = element.getBoundingClientRect();
      return box.left + box.width / 2;
    };
    const cross = item.querySelector('.lib-del .ico');
    const tick = item.querySelector('.lib-tick');
    return Math.abs(middle(cross) - middle(tick));
  });
check(
  tickBesideCross <= 0.5,
  'the tick box of a library item is straight below the cross of its delete button',
  `${tickBesideCross} pixels to the side`,
);
await page
  .locator('.lib-item', { hasText: 'store.go' })
  .locator('.lib-tick')
  .check();
check(
  await page.getByRole('button', { name: 'Compose 1…' }).isDisabled(),
  'one ticked artifact is not enough to compose',
);
await page
  .locator('.lib-item', { hasText: 'handler.go' })
  .first()
  .locator('.lib-tick')
  .check();
await page.getByRole('button', { name: 'Compose 2…' }).click();
await page.getByRole('dialog').getByText('Compose a pipeline').waitFor();
await page.locator('.dialog.compose .check').first().waitFor();
const partOrder = await page
  .locator('.dialog.compose .part .t')
  .allTextContents();
check(
  partOrder.length === 2 &&
    /handler\.go/.test(partOrder[0]) &&
    /store\.go/.test(partOrder[1]),
  'the parts are listed in the order work flows, the sender first',
  JSON.stringify(partOrder),
);
const joinRow = page.locator('.dialog.compose .check').first();
check(
  (await joinRow.locator('input').isChecked()) &&
    /Store\.WriteBatch.*same name/.test(
      (await joinRow.textContent()).replace(/\s+/g, ' '),
    ),
  'the join between the two ports is proposed and ticked, with its reason',
  await joinRow.textContent(),
);
await page.locator('#compose-text').fill('Follow one batch to the store');
await shot('11-compose-dialog');
await page
  .getByRole('dialog')
  .getByRole('button', { name: 'Compose', exact: true })
  .click();
await page.locator('.dock .kicker', { hasText: 'Compose · 2 parts' }).waitFor();
const composeRequest = await page.evaluate(() => window.__mockLastRequest);
check(
  composeRequest.kind === 'compose' &&
    composeRequest.parts.length === 2 &&
    composeRequest.joins.length === 1 &&
    composeRequest.joins[0].fromPort === 'out:Store.WriteBatch' &&
    !composeRequest.film,
  'the compose job is started with the parts and the confirmed join',
  JSON.stringify(composeRequest),
);
await page
  .locator('.dock .step', { hasText: 'Checking the joins in the code' })
  .waitFor();
await page
  .locator('.dock .log', { hasText: 'Done. The pipeline passed every check.' })
  .waitFor({ timeout: 45000 });
await page.locator('.inspector', { hasText: 'This pipeline' }).waitFor();
check(
  (await page.locator('.toolbar .crumb').textContent())
    .replace(/\s+/g, ' ')
    .trim() === 'Pipeline / Orders: from the handler to the store',
  'the pipeline opens by itself, under its own name',
);
// The toolbar of a pipeline ends with its action buttons, so their labels are
// the ones nearest the right edge of the window. A label is as wide as its
// text and is not wrapped. The label of a button with the class `tip-end`
// ends at the button's right edge. Any other label is centred under its
// button. A label has a width only while it shows, so each button is hovered
// before its label is measured.
{
  const buttons = page.locator('.toolbar .actions .tb-btn');
  const cutOff = [];
  for (let i = 0; i < (await buttons.count()); i++) {
    await buttons.nth(i).hover();
    const right = await buttons.nth(i).evaluate((button) => {
      const box = button.getBoundingClientRect();
      const style = getComputedStyle(button, '::after');
      const width =
        parseFloat(style.width) +
        parseFloat(style.paddingLeft) +
        parseFloat(style.paddingRight) +
        parseFloat(style.borderLeftWidth) +
        parseFloat(style.borderRightWidth);
      return button.classList.contains('tip-end')
        ? box.right
        : box.left + box.width / 2 + width / 2;
    });
    if (!(right <= page.viewportSize().width))
      cutOff.push(await buttons.nth(i).getAttribute('data-tip'));
  }
  await page.mouse.move(0, 0);
  check(
    cutOff.length === 0,
    'the labels of the toolbar buttons of a pipeline fit inside the window',
    JSON.stringify(cutOff),
  );
}
check(
  (await page.locator('.inspector .part-row').count()) === 2 &&
    /handler.*→.*store/.test(
      (await page.locator('.inspector .join').first().textContent()).replace(
        /\s+/g,
        ' ',
      ),
    ),
  'the inspector lists the parts and the joins of the pipeline',
);
const pipelineFrame = page.frameLocator(
  'iframe[aria-label="Orders: from the handler to the store"]',
);
await pipelineFrame.locator('.cj-bay').first().waitFor();
check(
  (await pipelineFrame.locator('.cj-bay').count()) === 2,
  'the pipeline shows each part in its own bay',
);
check(
  /pipeline · v1/.test(
    (await page.locator('.lib-item.on').textContent()).replace(/\s+/g, ' '),
  ) && (await page.locator('.lib-tick:checked').count()) === 0,
  'the pipeline is in the library and the ticks are cleared',
);
await page.getByRole('button', { name: 'Close', exact: true }).click();
await shot('11b-pipeline');
await page.locator('.inspector .part-row').first().click();
await page.locator('.inspector', { hasText: 'This blueprint' }).waitFor();
check(
  (await page.locator('.row.selected .name').textContent()) === 'handler.go',
  "clicking a part opens that part's own artifact",
);

// ---- source tab
await page.locator('.tab.source-tab').click();
await page.locator('.source-line').first().waitFor();
check(
  (await page.locator('.source-line').first().textContent()).includes(
    'package orders',
  ),
  'the source tab shows the file',
);
await page
  .locator('.source .hljs-keyword')
  .first()
  .waitFor({ timeout: 5000 })
  .catch(() => {});
check(
  (await page.locator('.source .tk-keyword').count()) > 3,
  'the source is coloured',
);
// The brackets of the code are coloured as pairs. Line 24 is inside the
// curly brackets of a function, so its brackets are one pair deeper than
// the ones of line 20, where the function starts.
const bracketsOf = (number) =>
  page
    .locator(`.source-line[data-line="${number}"] .source-text`)
    .evaluate((code) =>
      [...code.querySelectorAll('.br1, .br2, .br3')]
        .flatMap((span) =>
          [...span.textContent].map((bracket) => bracket + span.className),
        )
        .join(' '),
    );
const bracketColours = await page.evaluate(() =>
  ['.br1', '.br2'].map(
    (name) => getComputedStyle(document.querySelector(`.source ${name}`)).color,
  ),
);
check(
  (await bracketsOf(20)) === '(br1 )br1 (br1 )br1 {br1' &&
    (await bracketsOf(24)) === '(br2 )br2 {br2' &&
    bracketColours[0] !== bracketColours[1],
  'a bracket has the colour of the bracket that closes it, and a pair inside another has the next colour',
  `${await bracketsOf(20)} | ${await bracketsOf(24)} | ${bracketColours}`,
);
await shot('04-source');

// ---- the outline of a file
// The heading of the first section of the panel beside the source view has
// a button that shows the outline of the file in place of the references,
// and the references again. The button stays at the same place.
{
  const sidePanel = page.locator('.source-panel');
  // The words of the heading of the first section, without its arrow.
  const headingText = async () =>
    (await sidePanel.locator('.sp-section.first .sp-toggle').innerText())
      .replace(/[▾▸]/g, '')
      .trim()
      .toUpperCase();
  const swap = sidePanel.locator('.sp-switch');
  const names = () => sidePanel.locator('.outline-name').allTextContents();
  const marked = () =>
    sidePanel.locator('.outline-row.on .outline-name').allTextContents();
  // What the button looks like: its label, the label the app shows for it
  // while the pointer is over it, and where it is.
  const swapLook = async () => {
    await swap.hover();
    return swap.evaluate((button) => ({
      label: button.getAttribute('aria-label'),
      shown: getComputedStyle(button, '::after').content,
      native: button.getAttribute('title'),
      left: Math.round(button.getBoundingClientRect().left),
    }));
  };
  const before = await swapLook();
  check(
    (await headingText()) === 'REFERENCES' &&
      before.label === 'Outline' &&
      before.shown === '"Outline"' &&
      before.native === null,
    'the heading of the references has a button with the label Outline',
    JSON.stringify(before),
  );
  await swap.click();
  await sidePanel.locator('.outline-row').first().waitFor();
  const after = await swapLook();
  check(
    (await names()).join() === 'maxBatch,ErrQueueFull,Handler,Submit,Flush' &&
      (await sidePanel.locator('.symbol-empty, .symbol-panel').count()) === 0 &&
      (await headingText()) === 'OUTLINE',
    'the outline lists what the file defines, in the order of the file',
    (await names()).join(),
  );
  check(
    after.label === 'References' &&
      after.shown === '"References"' &&
      after.left === before.left,
    'with the outline shown, the button has the label References and is at the same place',
    JSON.stringify(after),
  );
  await sidePanel.locator('.outline-go', { hasText: 'Flush' }).click();
  await page.locator('.source-line.ref[data-line="34"]').waitFor();
  await sidePanel
    .locator('.outline-row.on .outline-name', { hasText: 'Flush' })
    .waitFor();
  check(
    (await marked()).join() === 'Flush',
    'a click on a definition of the outline goes to it, and the outline marks it',
    (await marked()).join(),
  );
  await shot('04a-outline');
  // A click on another line of the code marks the definition that line is
  // in.
  await page.locator('.source-line[data-line="22"] .source-num').click();
  await sidePanel
    .locator('.outline-row.on .outline-name', { hasText: 'Submit' })
    .waitFor();
  check(true, 'the outline marks the definition of the line the user clicked');
  // What the section shows is kept in the settings.
  await page.waitForFunction(
    () => window.__mockSettings().layout.sourceOutline === true,
  );
  check(true, 'the layout remembers that the outline is chosen');
  await swap.click();
  await sidePanel.locator('.symbol-empty').waitFor();
  check(
    (await sidePanel.locator('.outline').count()) === 0 &&
      (await swap.getAttribute('aria-label')) === 'Outline',
    'the button shows the definitions and uses of a name again',
  );
  await page.waitForFunction(
    () => window.__mockSettings().layout.sourceOutline === false,
  );
}

// ---- file tabs
// Every file that was selected so far has a tab. The context menu of a tab
// closes the others.
const tabNames = () => page.locator('.file-tab .name').allTextContents();
const fileTab = (name) =>
  page
    .locator('.file-tab')
    .filter({ has: page.getByText(name, { exact: true }) });
const menuItems = () => page.locator('.menu-item').allTextContents();
check(
  (await tabNames()).length > 1 &&
    (await page.locator('.file-tab.on .name').textContent()) === 'handler.go',
  'every selected file has a tab, and the tab of the file on screen is marked',
  (await tabNames()).join(),
);
await fileTab('handler.go').click({ button: 'right' });
check(
  (await menuItems()).join('|') ===
    'Close|Close the other tabs|Split right|Split down|Reveal in file manager|Copy path|Copy relative path',
  'a right-click on a tab opens its menu',
  (await menuItems()).join('|'),
);
await page.locator('.menu-item', { hasText: 'Close the other tabs' }).click();
check(
  (await tabNames()).join() === 'handler.go' &&
    (await page.locator('.menu').count()) === 0,
  'Close the other tabs leaves one tab, and choosing a command closes the menu',
  (await tabNames()).join(),
);
await row('store.go').click();
await page.locator('.file-tab.on', { hasText: 'store.go' }).waitFor();
check(
  (await tabNames()).join() === 'handler.go,store.go',
  'a click on a file in the tree opens it in a new tab',
  (await tabNames()).join(),
);
// The menu of a tab has a row of colours. A colour chosen there is shown on
// the tab, stays on it while the user goes to other tabs, and is taken away
// with the first button of the row.
const tabColour = (name) => fileTab(name).getAttribute('data-colour');
const swatch = (label) => page.locator(`.menu-swatch[aria-label="${label}"]`);
await fileTab('store.go').click({ button: 'right' });
check(
  (await page.locator('.menu-swatch').count()) === 6 &&
    (await swatch('No colour').getAttribute('aria-checked')) === 'true',
  'the menu of a tab has a row of five colours and a button for no colour',
);
await swatch('Mark this tab blue').click();
const blueLine = await fileTab('store.go').evaluate(
  (tab) => getComputedStyle(tab).boxShadow,
);
// The blue of a tab is `--tab-blue`, which has one value in the dark theme
// and another in the light theme.
let tabBlue = 'rgb(83, 155, 245)';
if (scheme === 'light') tabBlue = 'rgb(9, 105, 218)';
check(
  (await page.locator('.menu').count()) === 0 &&
    (await tabColour('store.go')) === 'blue' &&
    (await tabColour('handler.go')) === null &&
    blueLine.includes(tabBlue),
  'a colour chosen in the menu of a tab is drawn on that tab only',
  blueLine,
);
await fileTab('handler.go').click({ button: 'right' });
await swatch('Mark this tab red').click();
await fileTab('handler.go').click();
await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
await fileTab('store.go').click();
await page.locator('.file-tab.on', { hasText: 'store.go' }).waitFor();
check(
  (await tabColour('store.go')) === 'blue' &&
    (await tabColour('handler.go')) === 'red',
  'the tabs keep their colours while the user goes from one to the other',
);
await shot('07c-tab-colours');
await fileTab('store.go').click({ button: 'right' });
const blueChosen =
  await swatch('Mark this tab blue').getAttribute('aria-checked');
await page.locator('.menu-item').first().focus();
await page.keyboard.press('ArrowUp');
await page.keyboard.press('ArrowLeft');
const reached = await page.evaluate(() =>
  document.activeElement.getAttribute('aria-label'),
);
check(
  blueChosen === 'true' && reached === 'Mark this tab purple',
  'the row shows the colour of the tab as chosen, and the arrow keys move along it',
  `${blueChosen} ${reached}`,
);
await page.keyboard.press('Escape');
await fileTab('handler.go').click({ button: 'right' });
await swatch('No colour').click();
check(
  (await tabColour('handler.go')) === null &&
    (await tabColour('store.go')) === 'blue',
  'the button for no colour takes the colour of the tab away',
);
await fileTab('store.go').click({ button: 'right' });
await swatch('No colour').click();

// ---- moving and deleting in the file tree
// The files of this part are added for it and are gone at its end.
{
  await page.evaluate(() => {
    window.__mockSetFile('notes/todo.md', '# to do\n');
    window.__mockSetFile('archive/keep.md', 'kept\n');
    window.__mockSetFile('scratch.txt', 'one\n');
    window.__mockSetFile('notes/taken.txt', 'the one in notes\n');
    window.__mockSetFile('taken.txt', 'the one at the top\n');
    window.__mockEditFile('scratch.txt');
  });
  await row('scratch.txt').waitFor();
  const centreOf = async (name) => {
    const box = await row(name).boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  // Presses the row `name` and moves the pointer onto the row `onto`,
  // with the button still down.
  const dragOnto = async (name, onto) => {
    const [fromX, fromY] = await centreOf(name);
    const [toX, toY] = await centreOf(onto);
    await page.mouse.move(fromX, fromY);
    await page.mouse.down();
    await page.mouse.move(fromX + 8, fromY + 4, { steps: 2 });
    await page.mouse.move(toX, toY, { steps: 5 });
  };
  const answer = (label) =>
    page
      .locator('.dialog.prompt')
      .getByRole('button', { name: label, exact: true })
      .click();
  const fileOf = (path) =>
    page.evaluate((one) => window.__mockFileText(one) ?? null, path);

  // The file gets a tab with a colour first, to see that both follow it.
  await row('scratch.txt').click();
  await page.locator('.file-tab.on', { hasText: 'scratch.txt' }).waitFor();
  await fileTab('scratch.txt').click({ button: 'right' });
  await swatch('Mark this tab green').click();

  await dragOnto('scratch.txt', 'notes');
  const whileDragging = [
    await page.locator('.tree-drag').textContent(),
    await row('notes').evaluate((el) => el.classList.contains('drop')),
    await row('scratch.txt').evaluate((el) => el.classList.contains('dragged')),
  ];
  await shot('07d-tree-drag');
  await page.mouse.up();
  await page.locator('.dialog.prompt').waitFor();
  const question = await page.locator('#prompt-title').textContent();
  await answer('Cancel');
  check(
    whileDragging[0].trim() === 'scratch.txt' &&
      whileDragging[1] &&
      whileDragging[2] &&
      question === 'Move scratch.txt into notes/?' &&
      (await fileOf('scratch.txt')) === 'one\n',
    'dragging a file onto a folder marks the folder, asks before it moves the file, and Cancel moves nothing',
    `${JSON.stringify(whileDragging)} ${question}`,
  );

  // Escape ends a drag, and the click after it works as before.
  await dragOnto('scratch.txt', 'notes');
  await page.keyboard.press('Escape');
  const gone = (await page.locator('.tree-drag').count()) === 0;
  await page.mouse.up();
  await page.waitForTimeout(100);
  check(
    gone && (await page.locator('.dialog.prompt').count()) === 0,
    'Escape ends a drag and nothing is asked',
  );

  // A drag that rests at the bottom or the top edge of the tree scrolls
  // the tree. The folder `bulk` has more files than the tree can show.
  {
    await page.evaluate(() => {
      for (let n = 1; n <= 60; n++)
        window.__mockSetFile(`bulk/f${String(n).padStart(2, '0')}.txt`, 'x\n');
      // The mock tells the tree about new files when it reports a change,
      // and a change of a file at the top makes the tree list the top
      // folder again.
      window.__mockEditFile('scratch.txt');
    });
    await row('bulk').click();
    await row('f01.txt').waitFor();
    const tree = page.locator('.tree');
    const box = await tree.boundingBox();
    const scrolled = () => tree.evaluate((el) => el.scrollTop);
    const rootIsTarget = () =>
      tree.evaluate((el) => el.classList.contains('drop-root'));
    const [fromX, fromY] = await centreOf('f01.txt');
    await page.mouse.move(fromX, fromY);
    await page.mouse.down();
    await page.mouse.move(fromX + 8, fromY + 4, { steps: 2 });
    await page.mouse.move(fromX, box.y + box.height - 6, { steps: 5 });
    const targetAtStart = await rootIsTarget();
    const atStart = await scrolled();
    await page.waitForTimeout(400);
    const afterResting = await scrolled();
    // The pointer does not move from here on. At the end of the tree it is
    // over the empty part under the last row, which stands for the top
    // folder.
    await page.locator('.tree.drop-root').waitFor();
    await page.mouse.move(fromX, box.y + box.height / 2, { steps: 3 });
    const inTheMiddle = await scrolled();
    await page.waitForTimeout(300);
    const stillInTheMiddle = await scrolled();
    await page.mouse.move(fromX, box.y + 6, { steps: 3 });
    await page.waitForFunction(
      () => document.querySelector('.tree').scrollTop === 0,
    );
    await page.keyboard.press('Escape');
    await page.mouse.up();
    check(
      !targetAtStart &&
        afterResting > atStart + 60 &&
        inTheMiddle > afterResting &&
        stillInTheMiddle === inTheMiddle,
      'a drag that rests at the bottom or the top edge of the tree scrolls it, the folder under the pointer becomes the target, and the tree stays still while the pointer is between the edges',
      JSON.stringify({ atStart, afterResting, inTheMiddle, stillInTheMiddle }),
    );
    await row('bulk').click({ button: 'right' });
    await menuCommand('Delete…').click();
    await answer('Move to Trash');
    await row('bulk').waitFor({ state: 'detached' });
  }

  // A file is not moved over a file of the same name.
  await dragOnto('taken.txt', 'notes');
  await page.mouse.up();
  await answer('Move');
  await page.locator('.toast', { hasText: 'already exists' }).waitFor();
  check(
    (await fileOf('taken.txt')) === 'the one at the top\n' &&
      (await fileOf('notes/taken.txt')) === 'the one in notes\n',
    'a file is not moved into a folder that has a file of the same name',
  );

  await dragOnto('scratch.txt', 'notes');
  await page.mouse.up();
  await answer('Move');
  // The tree shows the moved file, which is on screen, in its new folder.
  const rowAt = (path) => page.locator(`.row[data-path="${path}"]`);
  await rowAt('notes/scratch.txt').waitFor();
  await page.locator('.toolbar .crumb', { hasText: 'scratch.txt' }).waitFor();
  const movedTab = fileTab('scratch.txt');
  check(
    (await fileOf('notes/scratch.txt')) === 'one\n' &&
      (await fileOf('scratch.txt')) === null &&
      (await rowAt('scratch.txt').count()) === 0 &&
      (await rowAt('notes/scratch.txt').getAttribute('aria-selected')) ===
        'true' &&
      (await movedTab.getAttribute('title')) === 'notes/scratch.txt' &&
      (await movedTab.getAttribute('data-colour')) === 'green' &&
      (await movedTab.evaluate((el) => el.classList.contains('on'))),
    'a moved file is in its new folder, and its tab stays open with its colour under the new path',
    await movedTab.getAttribute('title'),
  );

  // A folder moves with what is in it, and the tab of a file inside it
  // follows.
  await dragOnto('notes', 'archive');
  await page.mouse.up();
  const folderQuestion = await page.locator('#prompt-title').textContent();
  await answer('Move');
  await rowAt('archive/notes/scratch.txt').waitFor();
  await page.locator('.file-tab[title="archive/notes/scratch.txt"]').waitFor();
  check(
    folderQuestion === 'Move notes/ into archive/?' &&
      (await rowAt('notes').count()) === 0 &&
      (await fileOf('archive/notes/scratch.txt')) === 'one\n' &&
      (await fileOf('archive/notes/todo.md')) === '# to do\n' &&
      (await fileOf('notes/todo.md')) === null,
    'a moved folder takes its files with it, and an open file inside it keeps its tab',
    folderQuestion,
  );

  // New file in the menu of a folder makes an empty file there and shows it
  // in the source view. A name the folder has already is refused, and the
  // dialog stays open.
  {
    const dialog = page.locator('.dialog.new-file');
    const name = page.locator('#new-file-name');
    await row('archive').click({ button: 'right' });
    await menuCommand('New file…').click();
    await name.fill('keep.md');
    await name.press('Enter');
    const refused = await dialog.locator('.warn-box').textContent();
    await shot('07e-new-file');
    check(
      refused === 'archive/keep.md already exists.' &&
        (await fileOf('archive/keep.md')) === 'kept\n',
      'a new file does not replace a file that has its name',
      refused,
    );
    await name.fill('fresh.ts');
    await name.press('Enter');
    await dialog.waitFor({ state: 'detached' });
    await page.locator('.file-tab.on', { hasText: 'fresh.ts' }).waitFor();
    await page.locator('.row.selected', { hasText: 'fresh.ts' }).waitFor();
    await page.locator('.tab.source-tab.on').waitFor();
    await page.locator('.source-line').first().waitFor();
    await shot('07f-new-file-shown');
    check(
      (await fileOf('archive/fresh.ts')) === '',
      'New file in the menu of a folder makes an empty file and shows its source',
    );
    // The user can write in the new file at once.
    await page.locator('.source-line').first().click();
    await page.keyboard.type('let a = 1;');
    await page.keyboard.press(`${mod}+s`);
    await page.waitForFunction(
      () => window.__mockFileText('archive/fresh.ts') !== '',
    );
    const written = await fileOf('archive/fresh.ts');
    check(
      written.trim() === 'let a = 1;',
      'the user can write in a new file and save it',
      JSON.stringify(written),
    );
  }

  // Delete asks first and then moves the folder to the trash. The tab of
  // the file inside it is closed.
  await row('archive').click({ button: 'right' });
  await menuCommand('Delete…').click();
  const deleteQuestion = await page.locator('#prompt-title').textContent();
  await answer('Cancel');
  const keptAfterCancel = (await fileOf('archive/keep.md')) === 'kept\n';
  await row('archive').click({ button: 'right' });
  await menuCommand('Delete…').click();
  await answer('Move to Trash');
  await row('archive').waitFor({ state: 'detached' });
  check(
    deleteQuestion === 'Move archive/ to the Trash?' &&
      keptAfterCancel &&
      (await page.evaluate(() => window.__mockTrashed.join())) ===
        'bulk,archive' &&
      (await fileOf('archive/keep.md')) === null &&
      (await fileTab('scratch.txt').count()) === 0,
    'Delete asks first, moves the folder to the trash and closes the tabs of its files',
    deleteQuestion,
  );
  await row('taken.txt').click({ button: 'right' });
  await menuCommand('Delete…').click();
  await answer('Move to Trash');
  await row('taken.txt').waitFor({ state: 'detached' });

  // ---- the blueprint of a file follows the file
  // store.go has a blueprint. At the end of this part the file is where it
  // was before.
  {
    const ORDERS = 'internal/orders/store.go';
    const libItem = page.locator('.lib-item', { hasText: 'store.go' }).first();
    const itemOf = (path) => page.locator(`.lib-item[title="${path}"]`);
    // Waits until the editor area shows a blueprint of the file at `path`.
    const blueprintOf = async (path) => {
      await page.locator(`.file-tab.on[title="${path}"]`).waitFor();
      await page.waitForFunction(() =>
        [...document.querySelectorAll('iframe')].some(
          (frame) => !frame.closest('.lib-item, .validator'),
        ),
      );
    };
    await fileTab('store.go').click();
    await page.locator('.file-tab.on', { hasText: 'store.go' }).waitFor();
    await dragOnto('store.go', 'web');
    await page.mouse.up();
    await answer('Move');
    await rowAt('web/store.go').waitFor();
    await itemOf('web/store.go').waitFor();
    const badges = await rowAt('web/store.go').locator('.badge.dot').count();
    await libItem.click();
    await blueprintOf('web/store.go');
    check(
      badges === 1 && (await page.locator('.dialog.prompt').count()) === 0,
      'the blueprint of a file that was dragged into another folder belongs to the file at its new place, and opens from the library',
      String(badges),
    );
    await dragOnto('store.go', 'orders');
    await page.mouse.up();
    await answer('Move');
    await rowAt(ORDERS).waitFor();
    await itemOf(ORDERS).waitFor();

    // The file is moved without the app, as another program would do it.
    const moveOutside = (from, to) =>
      page.evaluate(
        ([from, to]) => {
          window.__mockSetFile(to, window.__mockFileText(from));
          window.__mockDeleteFile(from);
        },
        [from, to],
      );
    await moveOutside(ORDERS, 'web/store.go');
    await libItem.click();
    await page.locator('.dialog.prompt').waitFor();
    const goneTitle = await page.locator('#prompt-title').textContent();
    const offered = await page.locator('.dialog.prompt .btn').allTextContents();
    await answer('Use web/store.go');
    await itemOf('web/store.go').waitFor();
    await blueprintOf('web/store.go');
    check(
      goneTitle === 'store.go is no longer there' &&
        offered.join(' | ') === 'Cancel | Choose file… | Use web/store.go',
      'a blueprint whose file was moved outside the app asks where the file is, offers the file of the same name, and opens once that file is chosen',
      `${goneTitle}: ${offered.join(' | ')}`,
    );
    await moveOutside('web/store.go', ORDERS);
    await page.evaluate((to) => (window.__mockPicked = to), ORDERS);
    await libItem.click();
    await page.locator('.dialog.prompt').waitFor();
    await answer('Choose file…');
    await itemOf(ORDERS).waitFor();
    await blueprintOf(ORDERS);
    check(
      (await fileOf(ORDERS)) !== null &&
        (await fileOf('web/store.go')) === null,
      'the file of a blueprint can also be chosen in the dialog of the operating system',
    );
  }
  await fileTab('store.go').click();
  await page.locator('.file-tab.on', { hasText: 'store.go' }).waitFor();
}
// Each tab remembers its own view. handler.go was left on Source. store.go is
// switched to Blueprint here.
await showKind('Blueprint');
await fileTab('handler.go').click();
await page.locator('.row.selected', { hasText: 'handler.go' }).waitFor();
await page.locator('.source-line').first().waitFor();
const handlerOnSource = await page.locator('.tab.source-tab.on').count();
await fileTab('store.go').click();
await page.locator('.row.selected', { hasText: 'store.go' }).waitFor();
check(
  handlerOnSource === 1 &&
    (await page.locator('.tab.kinds.on', { hasText: 'Blueprint' }).count()) ===
      1,
  'a tab comes back in the view it was left in',
);
// A new tab is put directly after the tab the user came from.
await fileTab('handler.go').click();
await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
await row('limiter.go').click();
await page.locator('.file-tab.on', { hasText: 'limiter.go' }).waitFor();
check(
  (await tabNames()).join() === 'handler.go,limiter.go,store.go',
  'a new tab is put directly after the tab the user came from',
  (await tabNames()).join(),
);
await shot('13-file-tabs');
// Waits until the tabs have stopped moving. Svelte starts the animation of a
// tab a frame or two after the list of tabs changed, so two frames pass
// before the animations are looked at.
const tabsAtRest = async () => {
  await page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
  await page.waitForFunction(() =>
    document
      .querySelector('.file-tabs')
      .getAnimations({ subtree: true })
      .every((animation) => animation.playState !== 'running'),
  );
};
// Dragging a tab changes the order of the tabs, and leaves the file on screen
// alone. A line shows where the tab would be put.
{
  const middleOf = async (name) => {
    const box = await fileTab(name).boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  // Presses the tab `name` and moves the pointer `past` pixels to the right
  // of the middle of the tab `other`, with the button still down.
  const dragTab = async (name, other, past) => {
    const [fromX, y] = await middleOf(name);
    const [otherX] = await middleOf(other);
    await page.mouse.move(fromX, y);
    await page.mouse.down();
    await page.mouse.move(otherX + past, y, { steps: 6 });
  };
  const onScreen = () => page.locator('.file-tab.on .name').textContent();

  await dragTab('handler.go', 'store.go', 20);
  const whileDragging = [
    await page.locator('.file-tab.dragged .name').textContent(),
    await page.locator('.file-tab.drop-after .name').textContent(),
    await page.locator('.file-tab.drop-before').count(),
  ].join();
  await shot('13a-tab-drag');
  await page.mouse.up();
  await tabsAtRest();
  check(
    whileDragging === 'handler.go,store.go,0' &&
      (await tabNames()).join() === 'limiter.go,store.go,handler.go' &&
      (await onScreen()) === 'limiter.go' &&
      (await page.locator('.file-tab.dragged').count()) === 0,
    'a tab can be dragged to the end of the row, and the file on screen stays',
    `${whileDragging} ${(await tabNames()).join()} ${await onScreen()}`,
  );

  await dragTab('store.go', 'limiter.go', -20);
  const lineWasAt = await page
    .locator('.file-tab.drop-before .name')
    .textContent();
  await page.keyboard.press('Escape');
  const ended = (await page.locator('.file-tab.dragged').count()) === 0;
  await page.mouse.up();
  check(
    lineWasAt === 'limiter.go' &&
      ended &&
      (await tabNames()).join() === 'limiter.go,store.go,handler.go',
    'Escape ends the drag of a tab and leaves the order as it was',
    `${lineWasAt} ${(await tabNames()).join()}`,
  );

  // A click still shows a tab after a drag. The tab goes back to its first
  // place for the checks that follow.
  await page.mouse.move(700, 500);
  await dragTab('handler.go', 'limiter.go', -20);
  await page.mouse.up();
  await tabsAtRest();
  await fileTab('handler.go').click();
  await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
  await fileTab('limiter.go').click();
  await page.locator('.file-tab.on', { hasText: 'limiter.go' }).waitFor();
  check(
    (await tabNames()).join() === 'handler.go,limiter.go,store.go',
    'a tab can be dragged to the start of the row, and a click still shows a tab',
    (await tabNames()).join(),
  );
}
// The tabs have one width. The window is made so narrow here that the row
// of tabs is 480 pixels wide, which is less than three tabs at their widest.
const tabWidths = () =>
  page
    .locator('.file-tab')
    .evaluateAll((tabs) =>
      tabs.map((tab) => tab.getBoundingClientRect().width),
    );
const wideRow = await page
  .locator('.file-tabs')
  .evaluate((tabRow) => tabRow.clientWidth);
await page.setViewportSize({ width: 1600 - (wideRow - 480), height: 960 });
await page.waitForFunction(
  () => document.querySelector('.file-tabs').clientWidth === 480,
);
const threeTabs = await tabWidths();
check(
  threeTabs.length === 3 && threeTabs.every((w) => Math.abs(w - 160) < 0.5),
  'the tabs share the width of the row in equal parts',
  threeTabs.join(),
);
// Closing the tab on screen shows the tab to its right. That tab moves to
// where the closed tab was, so its close button is under the pointer, and
// the widths of the tabs stay as they are while the pointer is on the row.
// The names of the tabs that were moved sideways with an animation.
await page.evaluate(() => {
  window.__tabsMoved = new Set();
  const animate = Element.prototype.animate;
  Element.prototype.animate = function (...args) {
    const sideways = (Array.isArray(args[0]) ? args[0] : []).some((frame) =>
      /translateX\((?!0px)/.test(frame.transform ?? ''),
    );
    if (sideways && this.classList.contains('file-tab'))
      window.__tabsMoved.add(this.querySelector('.name').textContent);
    return animate.apply(this, args);
  };
});
const closeLeft = async (name) =>
  (await fileTab(name).locator('.file-tab-close').boundingBox()).x;
const closedAt = await closeLeft('limiter.go');
await fileTab('limiter.go').locator('.file-tab-close').click();
await page.locator('.file-tab.on', { hasText: 'store.go' }).waitFor();
await tabsAtRest();
const nextAt = await closeLeft('store.go');
const keptTabs = await tabWidths();
check(
  Math.abs(nextAt - closedAt) < 0.5,
  'the close button of the next tab is where the closed tab had its own',
  `${closedAt} ${nextAt}`,
);
check(
  keptTabs.length === 2 && keptTabs.every((w) => Math.abs(w - 160) < 0.5),
  'the tabs keep their widths while the pointer is on the row of tabs',
  keptTabs.join(),
);
const tabsMoved = await page.evaluate(() => [...window.__tabsMoved].join());
check(
  tabsMoved === 'store.go',
  'the tab after a closed tab slides to its new place',
  tabsMoved,
);
await page.mouse.move(700, 500);
await page.waitForFunction(() => !document.querySelector('.file-tab.kept'));
await tabsAtRest();
const freedTabs = await tabWidths();
check(
  freedTabs.every((w) => Math.abs(w - 200) < 0.5),
  'the tabs share the row again when the pointer leaves the row of tabs',
  freedTabs.join(),
);
await page.setViewportSize({ width: 1600, height: 960 });
check(
  (await tabNames()).join() === 'handler.go,store.go' &&
    (await page.locator('.row.selected .name').textContent()) === 'store.go',
  'closing the tab on screen shows the tab to its right',
  (await tabNames()).join(),
);
// A click of the middle button closes a tab. This tab is not on screen, so
// the file on screen stays.
await fileTab('handler.go').click({ button: 'middle' });
check(
  (await tabNames()).join() === 'store.go' &&
    (await page.locator('.row.selected .name').textContent()) === 'store.go',
  'a middle click closes a tab and leaves the file on screen alone',
  (await tabNames()).join(),
);
// Closing the last tab leaves nothing selected, and Back opens it again.
await fileTab('store.go').locator('.file-tab-close').click();
await page.getByText('Select a file in the explorer').waitFor();
check(
  (await page.locator('.file-tab').count()) === 0 &&
    (await page.locator('.row.selected').count()) === 0,
  'closing the last tab leaves nothing selected',
);
await page.locator('.toolbar [aria-label="Back"]').click();
await page.locator('.file-tab.on', { hasText: 'store.go' }).waitFor();
check(
  (await tabNames()).join() === 'store.go',
  'Back opens the tab that was closed last',
  (await tabNames()).join(),
);

// ---- two files side by side
// "Split right" in the menu of a tab moves the tab to a second side of the
// editor area. Each side has its own row of tabs. The toolbar and the keys
// work on the side that has the focus.
{
  const panes = page.locator('.editor-pane');
  const tabRows = page.locator('.file-tabs');
  const namesOf = (side) =>
    tabRows.nth(side).locator('.name').allTextContents();
  const shownOf = (side) =>
    tabRows.nth(side).locator('.file-tab.on .name').textContent();
  // The sides as one text: the tabs of each side with the one on screen in
  // brackets, and a star at the side that has the focus.
  const sides = async () => {
    const texts = [];
    for (let side = 0; side < (await tabRows.count()); side++) {
      const on = await shownOf(side);
      const names = (await namesOf(side)).map((name) =>
        name === on ? `[${name}]` : name,
      );
      const beside = await tabRows
        .nth(side)
        .evaluate((el) => el.classList.contains('beside'));
      texts.push((beside ? '' : '*') + names.join(' '));
    }
    return texts.join(' | ');
  };
  const sidesAre = (text) =>
    page
      .waitForFunction(
        (wanted) => {
          const rows = [...document.querySelectorAll('.file-tabs')];
          const now = rows.map((row) => {
            const names = [...row.querySelectorAll('.file-tab')].map((tab) => {
              const name = tab.querySelector('.name').textContent;
              return tab.classList.contains('on') ? `[${name}]` : name;
            });
            const star = row.classList.contains('beside') ? '' : '*';
            return star + names.join(' ');
          });
          return now.join(' | ') === wanted;
        },
        text,
        { timeout: 5000 },
      )
      .then(
        () => true,
        () => false,
      );
  const tabMenu = async (name, label) => {
    await fileTab(name).click({ button: 'right' });
    await page.locator('.menu-item', { hasText: label }).click();
  };
  const codeIn = (side, line) =>
    panes.nth(side).locator(`.source-line[data-line="${line}"] .source-text`);
  const crumb = () => page.locator('.toolbar .crumb').textContent();

  await page.locator('.tab.source-tab').click();
  await row('handler.go').click();
  await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
  await row('limiter.go').click();
  await page.locator('.file-tab.on', { hasText: 'limiter.go' }).waitFor();
  await page.locator('.source-line').first().waitFor();
  await tabMenu('limiter.go', 'Split right');
  const splitRight = await sidesAre('store.go [handler.go] | *[limiter.go]');
  await codeIn(0, 1).waitFor();
  await codeIn(1, 1).waitFor();
  await shot('13c-split-right');
  const boxes = [
    await panes.nth(0).boundingBox(),
    await panes.nth(1).boundingBox(),
  ];
  const secondRow = await tabRows.nth(1).boundingBox();
  check(
    splitRight &&
      (await panes.count()) === 2 &&
      boxes[1].x >= boxes[0].x + boxes[0].width - 1 &&
      Math.abs(boxes[0].width - boxes[1].width) < 2 &&
      Math.abs(secondRow.x - boxes[1].x) < 2 &&
      (await crumb()).includes('limiter.go'),
    'Split right moves the tab to a second side with its own row of tabs, and the toolbar is about that side',
    `${await sides()} ${JSON.stringify(boxes)} ${secondRow.x} ${await crumb()}`,
  );

  // A click in the code of the other side gives it the focus and puts the
  // caret there.
  const typeAtEnd = async (side, line, text) => {
    const box = await codeIn(side, line).boundingBox();
    await page.mouse.click(box.x + box.width + 6, box.y + box.height / 2);
    await page.keyboard.type(text);
  };
  await typeAtEnd(0, 1, ' // left');
  const leftFocused = await sidesAre('*store.go [handler.go] | [limiter.go]');
  await typeAtEnd(1, 1, ' // right');
  const rightFocused = await sidesAre('store.go [handler.go] | *[limiter.go]');
  const unsavedTabs = () =>
    page.locator('.file-tab:has(.unsaved) .name').allTextContents();
  const bothUnsaved = (await unsavedTabs()).join();
  await page.keyboard.press(`${mod}+s`);
  await page.waitForFunction(
    () => document.querySelectorAll('.file-tab .unsaved').length === 1,
  );
  check(
    leftFocused &&
      rightFocused &&
      bothUnsaved === 'handler.go,limiter.go' &&
      (await unsavedTabs()).join() === 'handler.go' &&
      (await codeIn(0, 1).textContent()).endsWith(' // left') &&
      (await codeIn(1, 1).textContent()).endsWith(' // right'),
    'a click in a side gives it the focus, typing changes only its file, and the save key saves only that file',
    `${leftFocused} ${rightFocused} ${bothUnsaved} ${(await unsavedTabs()).join()}`,
  );

  // The search opens in the side that has the focus, and its marks and those
  // of the other side are drawn together.
  await page.keyboard.press(`${mod}+f`);
  await page.locator('.source-find').first().waitFor();
  const searches = await page.locator('.source-find').count();
  const searchesRight = await panes.nth(1).locator('.source-find').count();
  await page.getByLabel('Find in this file').fill('total');
  await panes.nth(1).locator('.find-count', { hasText: /of \d/ }).waitFor();
  const marksOf = () =>
    page.evaluate(() => {
      const sides = [...document.querySelectorAll('.editor-pane')];
      const marked = [...(CSS.highlights.get('find-match') ?? [])];
      return sides.map(
        (side) =>
          marked.filter((range) => side.contains(range.startContainer)).length,
      );
    });
  const oneSide = await marksOf();
  await codeIn(0, 3).click();
  await page.keyboard.press(`${mod}+f`);
  await panes.nth(0).locator('.source-find').waitFor();
  await panes.nth(0).getByLabel('Find in this file').fill('func');
  await panes.nth(0).locator('.find-count', { hasText: /of \d/ }).waitFor();
  await page.waitForTimeout(100);
  const bothSides = await marksOf();
  check(
    searches === 1 &&
      searchesRight === 1 &&
      oneSide[0] === 0 &&
      oneSide[1] > 0 &&
      bothSides[0] > 0 &&
      bothSides[1] === oneSide[1],
    'the search key opens the search of the focused side only, and the marks of both sides are drawn',
    `${searches} ${searchesRight} ${oneSide} ${bothSides}`,
  );
  await page.keyboard.press('Escape');
  await page.keyboard.press(`${mod}+z`);
  for (let at = 0; at < ' // left'.length; at++)
    if ((await unsavedTabs()).length) await page.keyboard.press(`${mod}+z`);

  // A file that has its tab on the other side is shown there.
  await row('limiter.go').click();
  check(
    await sidesAre('store.go [handler.go] | *[limiter.go]'),
    'a file that is open on the other side is shown there and not opened twice',
    await sides(),
  );

  // A blueprint fills the editor area. A click on a tab of the other side
  // brings both sides back.
  await fileTab('handler.go').click();
  await showKind('Blueprint');
  await page.locator('.editor-pane iframe').waitFor();
  const whileBlueprint = [await panes.count(), await tabRows.count()].join();
  await shot('13d-split-blueprint');
  await fileTab('limiter.go').click();
  await codeIn(1, 1).waitFor();
  check(
    whileBlueprint === '1,2' &&
      (await panes.count()) === 2 &&
      (await codeIn(0, 1).count()) === 1 &&
      (await sides()) === 'store.go [handler.go] | *[limiter.go]',
    'a blueprint fills the editor area, and the other side is back when one of its tabs is clicked',
    `${whileBlueprint} ${await panes.count()} ${await sides()}`,
  );

  // The divider changes the share of the sides, and the row of tabs of the
  // right side moves with it.
  const divider = page.getByRole('separator', {
    name: 'Resize the two sides of the editor',
  });
  const handle = await divider.boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 200);
  await page.mouse.down();
  await page.mouse.move(handle.x - 150, handle.y + 200, { steps: 4 });
  await page.mouse.up();
  const narrow = await panes.nth(0).boundingBox();
  const movedRow = await tabRows.nth(1).boundingBox();
  check(
    boxes[0].width - narrow.width > 100 &&
      Math.abs(movedRow.x - (narrow.x + narrow.width)) < 2,
    'the divider between the sides can be dragged, and the tabs of the right side stay above it',
    `${boxes[0].width} -> ${narrow.width}, tabs at ${movedRow.x}`,
  );

  await tabMenu('handler.go', 'Arrange one above the other');
  await page.waitForFunction(() =>
    document.querySelector('.editor-sides').classList.contains('down'),
  );
  const [upper, lower] = [
    await panes.nth(0).boundingBox(),
    await panes.nth(1).boundingBox(),
  ];
  await shot('13e-split-down');
  check(
    lower.y >= upper.y + upper.height &&
      Math.abs(lower.width - upper.width) < 1 &&
      (await tabRows.count()) === 2,
    'the two sides can be put one above the other',
    `${JSON.stringify(upper)} ${JSON.stringify(lower)}`,
  );

  // Opening the folder again shows both sides as they were.
  const beforeReopening = await sides();
  await page.locator('[aria-label="Open folder"]').click();
  await page.locator('.toolbar [aria-label="Back"][disabled]').waitFor();
  const asBefore = await sidesAre(beforeReopening);
  await codeIn(1, 1).waitFor();
  check(
    asBefore &&
      (await page.locator('.editor-sides.down').count()) === 1 &&
      (await panes.count()) === 2,
    'opening a folder again shows the split it had, with the same tabs on both sides',
    `${beforeReopening} -> ${await sides()}`,
  );

  // A tab that is dragged into the row of the other side moves to that side,
  // to the place the line shows. `past` is how many pixels to the right of
  // the middle of the tab `other` the pointer goes.
  const dragAcross = async (name, other, past) => {
    const from = await fileTab(name).boundingBox();
    const onto = await fileTab(other).boundingBox();
    const [fromX, fromY] = [from.x + from.width / 2, from.y + from.height / 2];
    await page.mouse.move(fromX, fromY);
    await page.mouse.down();
    await page.mouse.move(
      onto.x + onto.width / 2 + past,
      onto.y + onto.height / 2,
      { steps: 6 },
    );
  };
  const lineIn = (side) =>
    tabRows
      .nth(side)
      .locator('.file-tab.drop-before .name, .file-tab.drop-after .name')
      .allTextContents();

  // One side is above the other here, so the pointer goes down.
  await dragAcross('handler.go', 'limiter.go', -20);
  const lineBelow = [await lineIn(0), await lineIn(1)].join('|');
  await shot('13g-drag-across');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  const afterEscape = await sides();
  await dragAcross('handler.go', 'limiter.go', -20);
  await page.mouse.up();
  const draggedDown = await sidesAre('[store.go] | *[handler.go] limiter.go');
  await codeIn(1, 1).filter({ hasText: 'package orders' }).waitFor();
  check(
    lineBelow === '|limiter.go' &&
      afterEscape === beforeReopening &&
      draggedDown,
    'a tab can be dragged into the row of the side below, to the place the line shows, and Escape leaves it where it was',
    `${lineBelow} ${afterEscape} ${await sides()}`,
  );

  await tabMenu('handler.go', 'Arrange side by side');
  await page.waitForFunction(
    () => !document.querySelector('.editor-sides').classList.contains('down'),
  );
  await dragAcross('handler.go', 'store.go', 20);
  await page.mouse.up();
  const draggedLeft = await sidesAre('*store.go [handler.go] | [limiter.go]');
  // The tab of a folder stays on its side.
  await row('billing').click({ button: 'right' });
  await menuCommand('Visualise this folder…').click();
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await fileTab('billing/').waitFor();
  await dragAcross('billing/', 'limiter.go', -20);
  const lineForFolder = (await lineIn(1)).join();
  await page.mouse.up();
  const folderStays = !(await namesOf(1)).includes('billing/');
  await fileTab('billing/').locator('.file-tab-close').click();
  await fileTab('handler.go').click();
  const asBeforeFolder = await sidesAre(
    '*store.go [handler.go] | [limiter.go]',
  );
  check(
    draggedLeft && lineForFolder === '' && folderStays && asBeforeFolder,
    'a tab can be dragged to the side on the left, and the tab of a folder stays on its side',
    `${draggedLeft} "${lineForFolder}" ${folderStays} ${await sides()}`,
  );

  // The last tab of a side is put where it is dropped, and the split ends.
  // A tab was closed with the pointer above, so its row keeps its widths until
  // the pointer has left it.
  await page.mouse.move(700, 500);
  await page.waitForFunction(() => !document.querySelector('.file-tab.kept'));
  await tabsAtRest();
  await dragAcross('limiter.go', 'handler.go', -20);
  await page.mouse.up();
  const lastDropped = await sidesAre('*store.go [limiter.go] handler.go');
  check(
    lastDropped && (await panes.count()) === 1,
    'dragging the last tab of a side to the other side puts it there and ends the split',
    await sides(),
  );
  // The sides as they were before the drags.
  await fileTab('handler.go').click();
  await tabMenu('limiter.go', 'Split down');
  await sidesAre('store.go [handler.go] | *[limiter.go]');

  // A side goes away with its last tab.
  await tabMenu('handler.go', 'Move to the other side');
  const moved = await sidesAre('[store.go] | *limiter.go [handler.go]');
  await fileTab('store.go').locator('.file-tab-close').click();
  const joined = await sidesAre('*limiter.go [handler.go]');
  check(
    moved && joined && (await panes.count()) === 1,
    'a tab can be moved to the other side, and the split ends when a side has no tab left',
    `${moved} ${await sides()}`,
  );

  // Two logs that are written to at the same time are both followed, and a
  // large file is shown by the reader for large files on either side.
  await page.evaluate(() => {
    for (const name of ['left.log', 'right.log'])
      window.__mockSetFile(`logs-split/${name}`, 'first line\n');
    window.__mockEditFile('logs-split/left.log');
  });
  for (const name of ['left.log', 'right.log']) {
    await page.keyboard.press(`${mod}+p`);
    await page.getByPlaceholder('Go to file…').fill(`logs-split/${name}`);
    await page.locator('.quick-row', { hasText: name }).first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: name }).waitFor();
    if ((await page.locator('.tab.source-tab.on').count()) === 0)
      await page.locator('.tab.source-tab').click();
    await page
      .getByRole('button', { name: 'Treat this file as a log' })
      .click();
    await page.locator('.log-bar').waitFor();
  }
  await tabMenu('right.log', 'Split right');
  await page.waitForFunction(
    () => document.querySelectorAll('.editor-pane').length === 2,
  );
  await fileTab('left.log').click();
  await page.waitForFunction(
    () => document.querySelectorAll('.editor-pane .log-bar').length === 2,
  );
  await page.evaluate(() => {
    for (const name of ['left.log', 'right.log']) {
      window.__mockSetFile(`logs-split/${name}`, `first line\nmore ${name}\n`);
      window.__mockEditFile(`logs-split/${name}`);
    }
  });
  const grew = await Promise.all(
    ['left.log', 'right.log'].map((name, side) =>
      codeIn(side, 2)
        .filter({ hasText: `more ${name}` })
        .waitFor({ timeout: 5000 })
        .then(
          () => true,
          () => false,
        ),
    ),
  );
  const readers = await panes.evaluateAll((all) =>
    all.map((one) => one.querySelector('[data-reader]')?.dataset.reader),
  );
  await shot('13f-split-logs');
  const follow = await panes
    .nth(0)
    .getByRole('button', { name: 'Follow' })
    .boundingBox();
  const leftSide = await panes.nth(0).boundingBox();
  check(
    leftSide.width < 400 &&
      follow.x + follow.width <= leftSide.x + leftSide.width,
    'every control of the log bar can be reached in a narrow side',
    `${JSON.stringify(follow)} ${JSON.stringify(leftSide)}`,
  );
  check(
    grew.join() === 'true,true' && readers.join() === 'chunks,chunks',
    'two logs beside each other both show the lines that are added to them',
    `${grew} ${readers}`,
  );

  // Back to one tab for the checks that follow.
  await tabMenu('left.log', 'Join the two sides');
  await page.waitForFunction(
    () => document.querySelectorAll('.file-tabs').length === 1,
  );
  for (const name of ['left.log', 'right.log']) {
    await fileTab(name).click();
    await page
      .getByRole('button', { name: 'Treat this file as a log' })
      .click();
  }
  await row('store.go').click();
  await page.locator('.file-tab.on', { hasText: 'store.go' }).waitFor();
  await tabMenu('store.go', 'Close the other tabs');
  await page.evaluate(() => {
    for (const name of ['left.log', 'right.log'])
      window.__mockDeleteFile(`logs-split/${name}`);
  });
  check(
    (await sides()) === '*[store.go]',
    'joining the sides puts every tab in one row',
    await sides(),
  );
}

// ---- the context menu of the tree, and copying a path
// Chromium lets a test read the clipboard once it has been given leave. The
// other engines do not, so there the toast is the only evidence.
const canReadClipboard = engineName === 'chromium';
if (canReadClipboard)
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
await row('limiter.go').click({ button: 'right' });
check(
  (await menuItems()).join('|') ===
    'Visualise…|Animate…|Step through…|Schema view…|Lanes view…|Structure view…|Show history|Copy path|Copy relative path|Delete…' &&
    (await page.evaluate(() => document.activeElement.textContent)) ===
      'Visualise…',
  'a right-click on a file opens a menu, with keyboard focus on its first command',
  (await menuItems()).join('|'),
);
await shot('13b-context-menu');
await page.keyboard.press('ArrowDown');
const afterArrow = await page.evaluate(
  () => document.activeElement.textContent,
);
await page.keyboard.press('Escape');
check(
  afterArrow === 'Animate…' && (await page.locator('.menu').count()) === 0,
  'the arrow keys move through the menu and Escape closes it',
  afterArrow,
);
await row('limiter.go').click({ button: 'right' });
await page.locator('.menu-item', { hasText: 'Copy relative path' }).click();
await page
  .locator('.toast', { hasText: 'Copied internal/orders/limiter.go' })
  .waitFor();
check(
  !canReadClipboard || (await clipboard()) === 'internal/orders/limiter.go',
  'Copy relative path puts the path inside the workspace on the clipboard',
);
await row('limiter.go').click({ button: 'right' });
await page.locator('.menu-item', { hasText: 'Copy path' }).first().click();
const copiedFull = await page
  .locator('.toast', {
    hasText: /Copied .+[\\/]internal[\\/]orders[\\/]limiter\.go/,
  })
  .locator('.toast-text')
  .textContent();
check(
  !canReadClipboard || 'Copied ' + (await clipboard()) === copiedFull,
  'Copy path puts the full path on the clipboard',
  copiedFull,
);
// A folder can be visualised and cannot be animated.
await row('billing').click({ button: 'right' });
check(
  (await menuItems()).join('|') ===
    'New file…|Visualise this folder…|Map this folder…|Run a command…|Copy path|Copy relative path|Delete…',
  'the menu of a folder has no Animate command',
  (await menuItems()).join('|'),
);
await page.keyboard.press('Escape');
// A press of the pointer outside the menu closes it.
await row('limiter.go').click({ button: 'right' });
await page.locator('.titlebar .ws').click();
check(
  (await page.locator('.menu').count()) === 0,
  'a click outside the menu closes it',
);
// Animate in the menu selects the file and opens the Animate dialog for it.
await row('limiter.go').click({ button: 'right' });
await page.locator('.menu-item', { hasText: 'Animate…' }).click();
await page.locator('.dialog', { hasText: 'limiter.go' }).waitFor();
check(
  (await page.locator('.row.selected .name').textContent()) === 'limiter.go' &&
    (await page.locator('.file-tab.on .name').textContent()) === 'limiter.go',
  'Animate in the menu selects the file and opens the Animate dialog',
);
await page.keyboard.press('Escape');
await page.locator('.dialog').waitFor({ state: 'detached' });
// Visualise in the menu opens the instructions step for the file.
await row('limiter.go').click({ button: 'right' });
await page.locator('.menu-item', { hasText: 'Visualise…' }).click();
await page.locator('.dialog', { hasText: 'limiter.go' }).waitFor();
check(
  (await page.getByRole('button', { name: /^Visualise/ }).count()) > 0,
  'Visualise in the menu opens the instructions step for the file',
);
await page.keyboard.press('Escape');
await page.locator('.dialog').waitFor({ state: 'detached' });
// The button after the path in the toolbar copies the path the toolbar shows.
await page.locator('.toolbar .copy-path').click();
await page.locator('.toolbar .copy-path[data-tip="Copied"]').waitFor();
check(
  !canReadClipboard || (await clipboard()) === 'internal/orders/limiter.go',
  'the copy button in the toolbar copies the path and says so',
);
await page.locator('.toolbar .crumb').click({ button: 'right' });
check(
  (await menuItems()).join('|') === 'Copy path|Copy relative path',
  'a right-click on the path in the toolbar offers both ways to copy it',
  (await menuItems()).join('|'),
);
await page.keyboard.press('Escape');
// ---- a step-through: a visual the user can run on an input
await row('limiter.go').click();
await page.locator('.file-tab.on', { hasText: 'limiter.go' }).waitFor();
await showKind('Step-through');
await page.getByRole('button', { name: 'Step through…' }).click();
await page.locator('.dialog', { hasText: 'Step through limiter.go' }).waitFor();
await shot('14-stepthrough-dialog');
await page
  .locator('.dialog')
  .getByRole('button', { name: 'Step through', exact: true })
  .click();
await page
  .locator('.dock .step', { hasText: 'Writing the step function' })
  .waitFor();
const stepRequestKind = await page.evaluate(
  () => window.__mockLastRequest.kind,
);
check(
  (await page.locator('.dock .kicker').first().textContent()).includes(
    'Step through',
  ) && stepRequestKind === 'stepthrough',
  'Step through starts a step-through job, which lists its own steps',
  stepRequestKind,
);
const steps = page.frameLocator('.canvas iframe');
await steps.locator('#cj-count').waitFor({ timeout: 20000 });
await page
  .locator('.inspector .kicker', { hasText: 'Current state' })
  .waitFor();
check(
  (await page.locator('.tab.on').textContent()).includes('Step-through') &&
    (await steps.locator('#cj-count').textContent()) === 'step 1 / 3' &&
    (await page.locator('.inspector h3').first().textContent()) ===
      'Allowing' &&
    /step-through · v1/.test(
      (await page.locator('.lib-item.on').textContent()).replace(/\s+/g, ' '),
    ),
  'the finished step-through is on its own tab, and the inspector describes the state it is in',
  await steps.locator('#cj-count').textContent(),
);
await page.getByRole('button', { name: 'Close', exact: true }).click();
// The inspector follows the steps.
await steps
  .locator('#cj-presets button', { hasText: 'Over the hard limit' })
  .click();
await steps.locator('#cj-last').click();
await page.locator('.inspector h3', { hasText: 'Blocked' }).waitFor();
// The code of the state is shown once it has been coloured in a Web Worker.
await page.locator('.inspector .excerpt-line').first().waitFor();
check(
  (await page.locator('.inspector .edge-case').count()) === 2 &&
    (await page.locator('.inspector .excerpt-line').count()) > 0,
  'the inspector follows the steps, with the edge cases and the code of the state',
);
await shot('14b-stepthrough');
// An edge case with an example runs the step-through on that example.
await page.locator('.inspector .edge-case .chip').first().click();
await steps.locator('#cj-count', { hasText: '/ 61' }).waitFor();
check(
  (await steps.locator('#cj-input').inputValue()) === 'o'.repeat(61) &&
    (await steps.locator('#cj-count').textContent()) === 'step 1 / 61',
  'an edge case in the inspector runs the step-through on its example',
  await steps.locator('#cj-count').textContent(),
);
// A click on a state pins it in the inspector, whatever the step on screen.
const noWindow = await steps.locator('.v-none').first().boundingBox();
await page.mouse.click(
  noWindow.x + noWindow.width / 2,
  noWindow.y + noWindow.height / 2,
);
await page.locator('.inspector .kicker', { hasText: 'Selected' }).waitFor();
check(
  (await page.locator('.inspector h3').first().textContent()) === 'No window',
  'a click on a state pins it in the inspector',
);
// The strip of panels under the step-through is resized by dragging its top
// edge, and the app remembers the height.
{
  // The height of the strip, and how far the bottom of the zoom controls is
  // above the strip's top edge.
  const strip = async () => {
    const panel = await steps.locator('#steppanel').boundingBox();
    const zoom = await page.locator('.zoomctl').boundingBox();
    return {
      height: Math.round(panel.height),
      zoomGap: Math.round(panel.y - (zoom.y + zoom.height)),
    };
  };
  const before = await strip();
  const edge = await steps.locator('#stepgrip').boundingBox();
  const x = edge.x + edge.width / 2;
  const y = edge.y + edge.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 120, { steps: 4 });
  await page.mouse.up();
  await page.waitForFunction(
    () => window.__mockSettings().layout.stepPanelHeight != null,
    null,
    { timeout: 5000 },
  );
  const dragged = await strip();
  const saved = await page.evaluate(
    () => window.__mockSettings().layout.stepPanelHeight,
  );
  check(
    before.height === 190 &&
      before.zoomGap === 12 &&
      dragged.height === 310 &&
      dragged.zoomGap === 12 &&
      saved === 310,
    "dragging the top edge of a step-through's panels makes them taller, moves the zoom buttons up and saves the height",
    JSON.stringify({ before, dragged, saved }),
  );
  await shot('14c-stepthrough-tall');
  // Leaving the step-through and coming back loads its page again.
  await page.locator('.tab.source-tab').click();
  await showKind('Step-through');
  await steps.locator('#cj-count').waitFor({ timeout: 20000 });
  await page.waitForFunction(
    () =>
      getComputedStyle(document.querySelector('.zoomctl')).bottom === '322px',
    null,
    { timeout: 5000 },
  );
  const reopened = await strip();
  check(
    reopened.height === 310 && reopened.zoomGap === 12,
    'a step-through that is opened again has the height its panels were dragged to',
    JSON.stringify(reopened),
  );
}
// The context menu now offers to make the step-through again.
await row('limiter.go').click({ button: 'right' });
check(
  (await menuItems()).includes('Step through again…'),
  'the menu of a file that has a step-through offers to make it again',
  (await menuItems()).join('|'),
);
await page.keyboard.press('Escape');

// ---- the views, which Codjiva draws from data
// The menu of the "Visuals" button lists the six kinds of a file. The
// sentence on what a kind is for is shown while the pointer is on its command.
await row('handler.go').click();
await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
await page.locator('.tab.kinds').click();
const kindLabels = await page
  .locator('.menu-item .menu-label')
  .evaluateAll((labels) =>
    labels.map((label) => label.firstChild.textContent.trim()),
  );
const shownDetails = () => page.locator('.menu-detail.shown');
const detailsAtFirst = await shownDetails().count();
await menuCommand('Lanes').hover();
const lanesDetail = await shownDetails().allInnerTexts();
// The box of the sentence must be beside the menu, inside the window.
const detailPlace = await page.evaluate(() => {
  const menu = document.querySelector('.menu').getBoundingClientRect();
  const box = document
    .querySelector('.menu-detail.shown')
    .getBoundingClientRect();
  return { besideMenu: box.right <= menu.left, inWindow: box.left >= 0 };
});
await shot('14-kind-menu');
await page.mouse.move(40, 500);
const detailsAfter = await shownDetails().count();
check(
  kindLabels.join('|') ===
    'Blueprint|Film|Step-through|Schema|Lanes|Structure|Which view fits this file?',
  'the Visuals button lists the six kinds of a file',
  kindLabels.join('|'),
);
check(
  detailsAtFirst === 0 &&
    lanesDetail.length === 1 &&
    lanesDetail[0].startsWith('Who talks to whom') &&
    detailPlace.besideMenu &&
    detailPlace.inWindow &&
    detailsAfter === 0,
  'the menu explains a kind only while the pointer is on it',
  JSON.stringify({ detailsAtFirst, lanesDetail, detailPlace, detailsAfter }),
);
// The arrow keys show the sentence of the command they move to.
await page.keyboard.press('ArrowDown');
check(
  (await shownDetails().allInnerTexts()).join().startsWith('A film in'),
  'an arrow key shows what the command it moves to is for',
  (await shownDetails().allInnerTexts()).join(),
);
await menuCommand('Schema').click();
await page.getByRole('button', { name: 'Make the schema view…' }).click();
await page
  .locator('.dialog', { hasText: 'Make the schema view of handler.go' })
  .waitFor();
await page
  .locator('.dialog')
  .getByRole('button', { name: 'Make the view', exact: true })
  .click();
await page
  .locator('.dock .kicker', { hasText: 'Schema · handler.go' })
  .waitFor();
const viewRequest = await page.evaluate(() => window.__mockLastRequest);
const schema = page.frameLocator('.canvas iframe');
await schema.locator('.v-Order').first().waitFor({ timeout: 20000 });
check(
  viewRequest.kind === 'view' &&
    viewRequest.view === 'schema' &&
    (await page.locator('.tab.kinds.on').textContent()).includes('Schema') &&
    /schema view · v1/.test(
      (await page.locator('.lib-item.on').textContent()).replace(/\s+/g, ' '),
    ),
  'a view job makes the schema view, and the Visuals button has its name',
  JSON.stringify(viewRequest),
);
await page.getByRole('button', { name: 'Close', exact: true }).click();
// Selecting a type shows its fields, and who writes each of them.
// Closing the job panel gives the frame more room, and the drawing is fitted
// again a moment later. `settled` returns the box of an element once the
// element has stopped moving, so that a click lands on it.
const settled = async (locator) => {
  let box = await locator.boundingBox();
  for (let tries = 0; tries < 20; tries++) {
    await page.waitForTimeout(100);
    const again = await locator.boundingBox();
    const still = again.x === box.x && again.y === box.y;
    box = again;
    if (still) break;
  }
  return box;
};
const orderCard = await settled(schema.locator('.v-Order').first());
await page.mouse.click(orderCard.x + 40, orderCard.y + 12);
await page.locator('.inspector h3', { hasText: /^Order$/ }).waitFor();
const fieldsShown = await page.evaluate(() => ({
  fields: document.querySelectorAll('.inspector .field-row').length,
  uses: Array.from(document.querySelectorAll('.inspector .field-use')).map(
    (el) => el.textContent.replace(/\s+/g, ' ').trim(),
  ),
}));
check(
  fieldsShown.fields === 9 &&
    fieldsShown.uses.includes('written by price') &&
    fieldsShown.uses.includes('read by Submit'),
  'the inspector lists the fields of a type and the functions that write and read them',
  JSON.stringify(fieldsShown),
);
await shot('15-schema-view');
// The function that writes a field leads to its line in the source.
await page
  .locator('.inspector .field-use button', { hasText: 'price' })
  .first()
  .click();
await page.locator('.tab.source-tab.on').waitFor();
// The lines are on the page once the text has been coloured, which is done
// in a Web Worker and takes a moment.
await page.locator('.source-line').first().waitFor();
// The in-memory backend's copy of the file is shorter than the real file the
// view was made of, so the line itself cannot be looked for here.
check(
  /handler\.go/.test(await page.locator('.toolbar .crumb').textContent()) &&
    (await page.locator('.source-line').count()) > 0,
  'a function that writes a field opens the source of its file',
);

// A lanes view is played one message at a time, like a step-through.
await showKind('Lanes');
await page.getByRole('button', { name: 'Make the lanes view…' }).click();
await page
  .locator('.dialog')
  .getByRole('button', { name: 'Make the view', exact: true })
  .click();
const lanes = page.frameLocator('.canvas iframe');
await lanes.locator('#cj-count').waitFor({ timeout: 20000 });
await page.getByRole('button', { name: 'Close', exact: true }).click();
await lanes.locator('#cj-next').click();
await page.locator('.inspector h3', { hasText: 'Limiter' }).waitFor();
check(
  (await lanes.locator('#cj-count').textContent()) === 'step 2 / 6' &&
    (await page.locator('.zoomctl.above-strip').count()) === 1,
  'a lanes view is stepped through, and the inspector follows the participant',
  await lanes.locator('#cj-count').textContent(),
);
await shot('15b-lanes-view');

// A folder has a map. Its menu in the explorer starts one.
await row('orders').click({ button: 'right' });
await page.locator('.menu-item', { hasText: 'Map this folder…' }).click();
await page.locator('.dialog', { hasText: 'Make the map of orders/' }).waitFor();
await page
  .locator('.dialog')
  .getByRole('button', { name: 'Make the map', exact: true })
  .click();
const map = page.frameLocator('.canvas iframe');
await map.locator('.v-orders').first().waitFor({ timeout: 20000 });
await page.getByRole('button', { name: 'Close', exact: true }).click();
check(
  (await page.locator('.tab.on').textContent()).trim().startsWith('Map') &&
    (await page.locator('.file-tab.on .name').textContent()) === 'orders/',
  'the map of a folder is shown on the Map tab of the folder',
);
// Two clicks on a box that has parts inside open its level.
const packageBox = await settled(map.locator('.v-orders').first());
await page.mouse.dblclick(
  packageBox.x + packageBox.width / 2,
  packageBox.y + 20,
);
await map.locator('#stepbar [data-page="orders"]').waitFor();
// A node that stands for a file links to it and to what was made of it.
const fileBox = await settled(map.locator('.v-handler').first());
await page.mouse.click(fileBox.x + fileBox.width / 2, fileBox.y + 20);
await page.locator('.inspector h3', { hasText: 'handler.go' }).waitFor();
const mapLinks = await page.locator('.inspector button.ref').allTextContents();
check(
  mapLinks.some((text) => text.includes('Open internal/orders/handler.go')) &&
    mapLinks.some((text) => text.includes('Show its schema view')) &&
    mapLinks.some((text) => text.includes('Show its blueprint')),
  'a file on the map links to the file and to everything that was made of it',
  mapLinks.join(' | '),
);
await shot('15c-map-view');
await page
  .locator('.inspector button.ref', { hasText: 'Show its schema view' })
  .click();
await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
check(
  (await page.locator('.tab.kinds.on').textContent()).includes('Schema'),
  'a link on the map opens the schema view of that file',
);

// The checks that follow were written with the Source view showing, which a
// file opened next keeps.
await page.locator('.tab.source-tab').click();
await page.locator('.source-line').first().waitFor();

// ---- quick open
await page.keyboard.press(`${mod}+p`);
await page.getByPlaceholder('Go to file…').fill('ledger');
await page.locator('.quick-row').first().waitFor();
await shot('05-quick-open');
await page.keyboard.press('Enter');
await page.locator('.row.selected', { hasText: 'ledger.py' }).waitFor();
check(
  (await row('billing').count()) === 1,
  'quick-open selects the file and expands the folders above it',
);

// The arrow keys keep the chosen row in view. The window is made short, so
// that the list is shorter than its rows, and the pointer rests over the
// list, where a list that scrolls under it must not take the chosen row
// back. A real movement of the pointer does choose the row under it.
{
  await page.setViewportSize({ width: 1600, height: 420 });
  await page.keyboard.press(`${mod}+p`);
  await page.getByPlaceholder('Go to file…').fill('o');
  const list = page.locator('.dialog.quick .quick-list');
  const rows = list.locator('.quick-row');
  await rows.nth(7).waitFor();
  const listBox = await list.boundingBox();
  await page.mouse.move(listBox.x + 200, listBox.y + 20);
  const inView = () =>
    page.evaluate(() => {
      const list = document.querySelector('.dialog.quick .quick-list');
      const on = list.querySelector('.quick-row.on');
      const outer = list.getBoundingClientRect();
      const row = on.getBoundingClientRect();
      const rows = [...list.querySelectorAll('.quick-row')];
      return {
        index: rows.indexOf(on),
        visible: row.top >= outer.top - 1 && row.bottom <= outer.bottom + 1,
        scrolled: list.scrollTop,
        overflows: list.scrollHeight > list.clientHeight,
      };
    });
  const count = await rows.count();
  for (let step = 0; step < count - 1; step++)
    await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(150);
  const atEnd = await inView();
  for (let step = 0; step < count - 1; step++)
    await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(150);
  const atStart = await inView();
  check(
    atEnd.overflows &&
      atEnd.index === count - 1 &&
      atEnd.visible &&
      atEnd.scrolled > 0 &&
      atStart.index === 0 &&
      atStart.visible &&
      atStart.scrolled === 0,
    'the arrow keys of the quick-open dialog scroll the list so that the chosen row stays in view',
    `${JSON.stringify(atEnd)} / ${JSON.stringify(atStart)}`,
  );
  await page.mouse.move(listBox.x + 210, listBox.y + 50);
  await page.mouse.move(listBox.x + 220, listBox.y + 52);
  await page.waitForTimeout(100);
  check(
    (await inView()).index === 1,
    'moving the pointer over a row of the quick-open dialog chooses that row',
    JSON.stringify(await inView()),
  );
  await page.keyboard.press('Escape');
  await page.locator('.dialog.quick').waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1600, height: 960 });
}

// ---- the tree keeps its scroll position while the user works in it
// The window is made short, so that the tree is shorter than its rows and
// can be scrolled. ledger.py is selected and is the third row.
await page.setViewportSize({ width: 1600, height: 560 });
const tree = page.locator('.tree');
const scrollDown = () =>
  tree.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
// True when the selected row is inside the visible part of the tree.
const selectedInView = () =>
  page.evaluate(() => {
    const view = document.querySelector('.tree').getBoundingClientRect();
    const row = document.querySelector('.row.selected');
    if (!row) return false;
    const box = row.getBoundingClientRect();
    return box.top >= view.top - 1 && box.bottom <= view.bottom + 1;
  });
// The folder `web` is closed first when it is open, so that the click below
// opens it. Opening a folder adds rows below it and leaves every row above
// it where it is.
const webWasOpen = (await row('src').count()) === 1;
if (webWasOpen) {
  await row('web').click();
  await row('src').waitFor({ state: 'detached' });
}
// The tree is scrolled until the row of `web` is its first visible row.
// The selected row is then above the visible part.
const scrolledTo = await tree.evaluate((el) => {
  const web = Array.from(el.querySelectorAll('.row')).find(
    (one) => one.getAttribute('title') === 'web',
  );
  el.scrollTop +=
    web.getBoundingClientRect().top - el.getBoundingClientRect().top;
  return el.scrollTop;
});
await page.waitForTimeout(100);
const outOfView = !(await selectedInView());
await row('web').click();
await row('src').waitFor();
await page.waitForTimeout(150);
const afterToggle = await tree.evaluate((el) => el.scrollTop);
check(
  outOfView && scrolledTo > 0 && afterToggle === scrolledTo,
  'opening a folder does not scroll the tree back to the selected file',
  `selected row out of view: ${outOfView}, scrollTop ${scrolledTo} -> ${afterToggle}`,
);
// A selection made outside the tree still scrolls the tree to its row.
await page.locator('.file-tab', { hasText: 'handler.go' }).click();
await page.locator('.row.selected', { hasText: 'handler.go' }).waitFor();
await scrollDown();
await page.locator('.file-tab', { hasText: 'ledger.py' }).click();
await page.locator('.row.selected', { hasText: 'ledger.py' }).waitFor();
await page.waitForTimeout(150);
check(
  await selectedInView(),
  'choosing a file tab scrolls the tree to the row of that file',
  String(await tree.evaluate((el) => el.scrollTop)),
);
// The row is put in the middle of the tree, or as near to the middle as the
// scroll range allows. `wanted` is the scroll position that puts it there.
const centred = await tree.evaluate((el) => {
  const row = el.querySelector('.row.selected');
  const top =
    row.getBoundingClientRect().top -
    el.getBoundingClientRect().top +
    el.scrollTop;
  const middle = top - (el.clientHeight - row.offsetHeight) / 2;
  const wanted = Math.max(
    0,
    Math.min(el.scrollHeight - el.clientHeight, middle),
  );
  return { wanted, scrollTop: el.scrollTop };
});
check(
  Math.abs(centred.scrollTop - centred.wanted) <= 8,
  'the row of that file is put in the middle of the tree',
  JSON.stringify(centred),
);
if (!webWasOpen) {
  await row('web').click();
  await row('src').waitFor({ state: 'detached' });
}
await page.setViewportSize({ width: 1600, height: 960 });

// ---- keyboard navigation in the tree
await page.locator('.tree').focus();
await page.keyboard.press('Home');
await page.keyboard.press('ArrowLeft');
const collapsed = await page.locator('.row .name').allTextContents();
check(
  !collapsed.includes('orders') && collapsed.includes('internal'),
  'the Left key closes a folder',
  JSON.stringify(collapsed),
);
await page.keyboard.press('ArrowRight');
await page.keyboard.press('ArrowDown');
await page.keyboard.press('ArrowDown');
await page.keyboard.press('ArrowDown');
await page.keyboard.press('Enter');
await page.locator('.empty .fname, .source-line').first().waitFor();
check(
  (await page.locator('.row.selected .name').textContent()) != null,
  'arrow keys and Enter open a file',
);

// ---- sidebar resize
const before = (await page.locator('.sidebar').boundingBox()).width;
const edge = await page
  .getByRole('separator', { name: 'Resize the sidebar' })
  .boundingBox();
await page.mouse.move(edge.x + 3, edge.y + 200);
await page.mouse.down();
await page.mouse.move(edge.x + 123, edge.y + 200, { steps: 4 });
await page.mouse.up();
const after = (await page.locator('.sidebar').boundingBox()).width;
check(
  Math.abs(after - before - 120) < 3,
  'dragging the sidebar edge resizes it',
  `${before} -> ${after}`,
);
{
  const handle = page.getByRole('separator', { name: 'Resize the sidebar' });
  const drag = async (fromX, toX) => {
    await page.mouse.move(fromX, edge.y + 200);
    await page.mouse.down();
    await page.mouse.move(toX, edge.y + 200, { steps: 6 });
    await page.mouse.up();
  };
  const mainLeft = async () =>
    (await page.locator('main.main').boundingBox()).x;
  await drag((await handle.boundingBox()).x + 3, 150);
  check(
    (await page.locator('.sidebar').boundingBox()).width === 200,
    'the sidebar keeps a least width while it is open',
  );
  await drag((await handle.boundingBox()).x + 3, 20);
  const closed = await handle.boundingBox();
  check(
    (await page.locator('.sidebar').count()) === 0 &&
      (await mainLeft()) === 0 &&
      closed.x === 0,
    'dragging the sidebar to the left edge closes it and leaves its handle there',
    JSON.stringify(closed),
  );
  check(
    (await page.locator('.toolbar').boundingBox()).x === 0,
    'the toolbar and the editor area take the room of the closed sidebar',
  );
  await drag(4, 300);
  check(
    Math.abs((await page.locator('.sidebar').boundingBox()).width - 296) <= 4,
    'dragging the handle in from the left edge shows the sidebar again',
  );
  const button = page
    .locator('.titlebar')
    .getByRole('button', { name: 'Sidebar' });
  await button.click();
  check(
    (await page.locator('.sidebar').count()) === 0,
    'the sidebar button in the title bar hides the sidebar',
  );
  await handle.click();
  check(
    (await page.locator('.sidebar').count()) === 1,
    'a click on the handle at the left edge shows it',
  );
  await page.keyboard.press(`${mod}+Digit0`);
  check(
    (await page.locator('.sidebar').count()) === 0,
    'the key for the sidebar hides it',
  );
  await page.keyboard.press(`${mod}+Digit0`);
  check(
    (await page.locator('.sidebar .row').count()) > 0,
    'the same key shows it again, with the file tree as it was',
  );
  // The layout is written to the settings a moment after the last change.
  await page.waitForTimeout(800);
  const saved = await page.evaluate(() => window.__mockSettings().layout);
  check(
    saved.sidebarOpen === true &&
      saved.sidebarWidth ===
        Math.round((await page.locator('.sidebar').boundingBox()).width) &&
      saved.inspectorWidth === 320,
    'the sizes of the panels are saved with the settings',
    JSON.stringify(saved),
  );
}

// ---- settings
await page.keyboard.press(`${mod}+,`);
await page.getByRole('dialog').getByText('Settings').first().waitFor();
const section = (name) =>
  page.locator('.dialog.settings').getByRole('tab', { name, exact: true });
check(
  (await page.locator('.dialog.settings [role=tab]').allTextContents()).join(
    ', ',
  ) ===
    'Agent, API keys, Jobs, Films, Companion files, Source code, Language servers, Formatters, Log syntax, Appearance, Remote folders, Keyboard shortcuts, Experimental, Updates' &&
    (await page.locator('.pane h3').textContent()) === 'Agent',
  'Settings is divided into sections and opens on the first',
);
// A line in the list separates one group of sections from the next. Each
// line is directly above the first section of its group.
const groupStarts = await page
  .locator('.dialog.settings .group-line + [role=tab]')
  .allTextContents();
check(
  groupStarts.join(', ') === 'Jobs, Source code, Appearance',
  'the sections of Settings are listed in four groups with a line between them',
  groupStarts.join(', '),
);
await shot('06-settings');
// The Keyboard shortcuts section lists the keys of the app in groups. The
// test runs outside macOS, so the keys are written with Ctrl and Alt.
await section('Keyboard shortcuts').click();
{
  const keysOf = (does) =>
    page
      .locator('.keys-row', { hasText: does })
      .locator('kbd')
      .allTextContents();
  const groups = await page.locator('.keys-group h4').allTextContents();
  const trailKeys = (await keysOf('Previous and next file of the trail')).join(
    ' ',
  );
  check(
    groups[0] === 'Go to' &&
      groups.includes('Source view') &&
      (await keysOf('Go to a file by its name')).join(' ') === 'Ctrl+P' &&
      trailKeys === 'Alt+Shift+↑ Alt+Shift+↓',
    'the Keyboard shortcuts section of Settings lists the keys in groups',
    `${groups.join(', ')} / ${trailKeys}`,
  );
  await shot('06b-settings-shortcuts');
}
await section('Jobs').click();
await page.locator('#set-fix').fill('5');
await page.locator('#set-fix').blur();
check(
  (await page.locator('#set-speed').count()) === 0,
  'a section shows only its own settings',
);

// ---- the ignore list in Settings
await section('Companion files').click();
check(
  (await page.locator('#set-ignore').inputValue())
    .split('\n')
    .includes('/lib/acme/'),
  'a pattern added from the Animate dialog is in the ignore list in Settings',
);
await page.getByText(/These patterns match 4 code files in shop/).waitFor();
await page
  .locator('#set-ignore')
  .fill('vendor/\n\n  *.pb.go  \nvendor/\n/lib/[z-a]/');
await page.locator('#set-ignore').blur();
await page
  .getByText('Cannot be read as a pattern, and matches nothing:')
  .waitFor();
check(
  (await page.locator('#set-ignore').inputValue()) ===
    'vendor/\n*.pb.go\n/lib/[z-a]/',
  'the ignore list is saved one pattern per line, without empty lines and repeats',
);
await shot('06b-settings-companions');
await page.locator('#set-ignore').fill('vendor/\nthird_party/\nnode_modules/');
await page.locator('#set-ignore').blur();

// ---- light and dark theme
await section('Appearance').click();
const theme = () =>
  page.evaluate(() => [
    document.documentElement.dataset.theme,
    getComputedStyle(document.body).backgroundColor,
  ]);
await page.getByRole('button', { name: 'Light', exact: true }).click();
await page.waitForFunction(
  () => document.documentElement.dataset.theme === 'light',
);
const lightTheme = await theme();
// The thumbnails of the library are loaded again in the light theme, and
// none of them keeps a dark background.
const lightThumbnails = await page
  .waitForFunction(
    () => {
      const frames = [...document.querySelectorAll('.lib-item .thumb iframe')];
      return (
        frames.length > 0 &&
        frames.every((frame) => frame.src.includes('theme=light')) &&
        document.querySelectorAll('.thumb.dark-page').length === 0
      );
    },
    null,
    { timeout: 5000 },
  )
  .then(
    () => true,
    () => false,
  );
check(
  lightThumbnails,
  'in the light theme the thumbnails of the library are light',
);
await shot('06c-settings-light');
await page.getByRole('button', { name: 'Dark', exact: true }).click();
await page.waitForFunction(
  () => document.documentElement.dataset.theme === 'dark',
);
const darkTheme = await theme();
check(
  lightTheme[1] === 'rgb(227, 224, 216)' && darkTheme[1] === 'rgb(12, 14, 18)',
  'the theme setting switches the window between light and dark',
  JSON.stringify([lightTheme, darkTheme]),
);
// The setting "Diff colours" is saved, and the root element of the page
// says which colours the diff view uses.
const diffColoursOfPage = (value) =>
  page.waitForFunction(
    (wanted) => document.documentElement.dataset.diffColours === wanted,
    value,
  );
await page
  .getByRole('button', { name: 'Blue and orange', exact: true })
  .click();
await diffColoursOfPage('blue-orange');
const savedDiffColours = await page.evaluate(
  () => window.__mockSettings().diffColours,
);
await shot('06d-settings-diff-colours');
await page.getByRole('button', { name: 'Red and green', exact: true }).click();
await diffColoursOfPage('red-green');
check(
  savedDiffColours === 'blue-orange' &&
    (await page.evaluate(() => window.__mockSettings().diffColours)) ===
      'red-green',
  'the setting "Diff colours" is saved and applied to the page at once',
  savedDiffColours,
);

// ---- API providers
const provider = (id) => page.locator(`.provider[data-provider="${id}"]`);
await section('API keys').click();
await provider('api-anthropic').waitFor();
check(
  (await page.locator('.provider').count()) === 4,
  'Settings lists the four API providers',
);
check(
  (await provider('api-anthropic').locator('.pill').textContent()) ===
    'needs a key',
  'a provider without a key says so',
);
await provider('api-anthropic').locator('summary').click();
check(
  await provider('api-anthropic')
    .getByRole('button', { name: 'Test the connection' })
    .isDisabled(),
  'a provider that is not set up cannot be tested',
);
await page.locator('#key-api-anthropic').fill('sk-test-key');
await provider('api-anthropic').getByRole('button', { name: 'Save' }).click();
await provider('api-anthropic').locator('.pill.ready').waitFor();
check(
  (await page.locator('#key-api-anthropic').inputValue()) === '',
  'a saved key does not stay in the page',
);
await section('Agent').click();
check(
  await page
    .locator('.agent-pick', { hasText: 'Anthropic API' })
    .locator('input')
    .isEnabled(),
  'a provider with a key can be chosen as the agent',
);
// Each agent is one row. The settings of the chosen agent are directly
// below its row, and what is known about an agent is the label of the
// mark at the end of its row. The label is the app's own, not the one the
// webview draws for a `title` attribute.
const agentRows = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('.dialog.settings .agent')];
  const chosen = rows.find((row) => row.querySelector('input').checked);
  const own = document.querySelector('.dialog.settings .agent-own');
  const pane = document.querySelector('.dialog.settings .pane');
  return {
    tallest: Math.max(...rows.map((row) => row.offsetHeight)),
    ownBelowChosen: chosen?.nextElementSibling === own,
    model: !!own?.querySelector('#set-model'),
    modelInView:
      own.getBoundingClientRect().bottom <= pane.getBoundingClientRect().bottom,
    labels: rows.filter((row) => row.querySelector('.agent-about[data-tip]'))
      .length,
    titles: document.querySelectorAll('.dialog.settings .agent [title]').length,
  };
});
check(
  agentRows.tallest <= 40 &&
    agentRows.ownBelowChosen &&
    agentRows.model &&
    agentRows.modelInView &&
    agentRows.labels > 0 &&
    agentRows.titles === 0,
  'each agent is one row in Settings, and the model of the chosen agent is set directly below its row',
  JSON.stringify(agentRows),
);
await shot('18a-settings-agent');
// The label of a mark is shown while the pointer is over the mark, and all
// of it is inside the part of the dialog that scrolls.
for (const which of ['first', 'last']) {
  const about = page.locator('.dialog.settings .agent-about')[which]();
  await about.hover();
  const label = await about.evaluate((mark) => {
    const style = getComputedStyle(mark, '::after');
    const at = mark.getBoundingClientRect();
    const pane = mark.closest('.pane').getBoundingClientRect();
    const [wide, tall] = [parseFloat(style.width), parseFloat(style.height)];
    const top = mark.classList.contains('tip-up')
      ? at.top - 6 - tall
      : at.bottom + 6;
    return {
      shown: style.display === 'block',
      wide,
      inside:
        top >= pane.top &&
        top + tall <= pane.bottom &&
        at.right - wide >= pane.left,
    };
  });
  check(
    label.shown && label.wide <= 340 && label.inside,
    `the label of the ${which} agent's mark is shown inside the dialog`,
    JSON.stringify(label),
  );
  if (which === 'first') await shot('18b-settings-agent-label');
}
await page.mouse.move(0, 0);
// The mock agent can be started without the user's own setup for it, so the
// Agent section offers the switch that leaves those arguments out.
const ownSetup = page.locator('label.check', { hasText: 'load my own setup' });
check(
  /--plain/.test(await ownSetup.textContent()),
  "the Agent section names the arguments that keep out the user's own setup",
);
await ownSetup.locator('input').check();
await page.waitForTimeout(200);
check(
  (await page.evaluate(() => window.__mockSettings().agentCustomizations)) ===
    true,
  "the agent can be allowed to load the user's own setup",
);
await ownSetup.locator('input').uncheck();
await section('API keys').click();
await provider('api-anthropic').locator('summary').click();
await provider('api-anthropic')
  .getByRole('button', { name: 'Test the connection' })
  .click();
await provider('api-anthropic').locator('.test.ok').waitFor();
check(
  /claude-opus-5-5 answered/.test(
    await provider('api-anthropic').locator('.test').textContent(),
  ),
  'the connection test names the model that answered',
);
await page.locator('#key-api-anthropic').fill('bad-key');
await page.locator('#key-api-anthropic').press('Enter');
await page.waitForFunction(
  () => document.querySelector('#key-api-anthropic').value === '',
);
await provider('api-anthropic')
  .getByRole('button', { name: 'Test the connection' })
  .click();
await provider('api-anthropic').locator('.test.failed').waitFor();
check(
  /rejected the API key/.test(
    await provider('api-anthropic').locator('.test').textContent(),
  ),
  'a rejected key is reported next to the test button',
);
await provider('api-compatible').locator('summary').click();
check(
  /Enter the endpoint's address/.test(
    await provider('api-compatible').locator('.need').textContent(),
  ),
  'the compatible endpoint asks for its address first',
);
await page.locator('#address-api-compatible').fill('http://localhost:11434/v1');
await page.locator('#address-api-compatible').press('Tab');
await page.locator('#model-api-compatible').fill('llama');
await page.locator('#model-api-compatible').press('Tab');
await provider('api-compatible').locator('.pill.ready').waitFor();
check(
  true,
  'a local endpoint is ready with an address and a model, without a key',
);
await provider('api-anthropic').getByRole('button', { name: 'Remove' }).click();
await provider('api-anthropic').locator('.pill:not(.ready)').waitFor();
check(true, 'removing the key makes the provider unavailable again');
await provider('api-anthropic').scrollIntoViewIfNeeded();
await shot('06d-api-providers');
await section('Jobs').click();
await page.getByRole('button', { name: 'High', exact: true }).click();
check(
  await page
    .getByRole('button', { name: 'High', exact: true })
    .evaluate((b) => b.classList.contains('on')),
  'the thinking effort can be changed',
);
await page.getByRole('button', { name: 'Done' }).click();
await page.keyboard.press(`${mod}+,`);
await section('Jobs').click();
check(
  (await page.locator('#set-fix').inputValue()) === '5',
  'a changed setting is kept',
);
await page.keyboard.press('Escape');
check((await page.getByRole('dialog').count()) === 0, 'Escape closes a dialog');

// ---- updates of the app: a check on request, the notice in the title bar,
// the download and the restart
{
  const pane = page.locator('.dialog.settings .pane');
  const notice = page.locator('.titlebar .update');
  await page.keyboard.press(`${mod}+,`);
  await section('Updates').click();
  check(
    /Codjiva 0\.1\.0/.test(await pane.textContent()) &&
      (await notice.count()) === 0,
    'the Updates section names the running version, and no notice is shown',
  );
  await pane.getByRole('button', { name: 'Check for updates' }).click();
  await pane.getByText('This is the newest version.').waitFor();
  check(true, 'a check that finds nothing newer says so');

  await page.evaluate(() => {
    window.__mockUpdate = { version: '0.2.0', notes: 'Films start faster.' };
  });
  await pane.getByRole('button', { name: 'Check for updates' }).click();
  await pane.getByText('Version 0.2.0 is available.').waitFor();
  check(
    /Films start faster\./.test(await pane.textContent()),
    'a newer release is offered with its notes',
  );
  const automatic = pane.getByRole('checkbox');
  await automatic.uncheck();
  await page.waitForTimeout(200);
  check(
    (await page.evaluate(() => window.__mockSettings().checkForUpdates)) ===
      false,
    'the automatic check can be switched off',
  );
  await automatic.check();
  await page.getByRole('button', { name: 'Done' }).click();

  check(
    (await notice.getByRole('button', { name: 'Update to 0.2.0' }).count()) ===
      1,
    'the title bar offers the update',
  );
  await shot('12-update-notice');
  await notice.getByRole('button', { name: 'Update to 0.2.0' }).click();
  await notice.getByText(/Updating · \d+%/).waitFor();
  check(true, 'the notice shows the download as it arrives');
  await notice.getByRole('button', { name: 'Restart to update' }).waitFor();
  await notice.getByRole('button', { name: 'Restart to update' }).click();
  check(
    await page.evaluate(() => window.__mockRelaunched === true),
    'after the update is installed the notice restarts the app',
  );
  await notice.getByRole('button', { name: 'Hide the update notice' }).click();
  check((await notice.count()) === 0, 'the notice can be hidden');
}

// ---- a film in the sandboxed frame
// The page is loaded again and a film is made of handler.go, so that the
// checks below start from a film that nothing has been done to.
await page.reload();
check(
  (await page.locator('.welcome .actions .btn').allTextContents())
    .map((label) => label.trim())
    .join(' | ') === 'Open folder… | Open remote folder…',
  'the welcome screen offers to open a folder and no example',
  (await page.locator('.welcome .actions .btn').allTextContents()).join(' | '),
);
await page.locator('.recent', { hasText: 'shop' }).click();
await row('internal').waitFor();
// Starts the job of the dialog that is open. The first job after the page
// was loaded asks about .gitignore before its own dialog.
const startJob = async (title, button) => {
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  const add = dialog.getByRole('button', { name: 'Add', exact: true });
  if ((await add.count()) === 1) await add.click();
  await dialog.getByText(title).waitFor();
  await dialog.getByRole('button', { name: button, exact: true }).click();
};
await page.keyboard.press(`${mod}+p`);
await page.getByPlaceholder('Go to file…').fill('orders/handler.go');
await page.locator('.quick-row').first().waitFor();
await page.keyboard.press('Enter');
await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
await showKind('Film');
await page.getByRole('button', { name: 'Animate with companions…' }).click();
await startJob('Animate handler.go', 'Animate');
await page.locator('.player:not(.waiting)').waitFor({ timeout: 60000 });
const frame = page.locator('.canvas iframe');
check(
  (await frame.getAttribute('sandbox')) === 'allow-scripts',
  'the artifact frame is sandboxed with scripts only',
);
await page
  .locator('.player .chap', { hasText: '1 / 4' })
  .waitFor({ timeout: 15000 });
check(
  / \/ 1:2[23]$/.test(await page.locator('.player .time').textContent()),
  'the film reports its length to the host bar',
  await page.locator('.player .time').textContent(),
);
check(
  (await page.locator('.player .mark').count()) === 3,
  'the scrubber shows a tick for each later chapter',
);
await page.getByRole('button', { name: 'Play' }).click();
// The time shows whole seconds, so it changes about one second after playback
// starts.
const advanced = await page
  .waitForFunction(
    () =>
      !document.querySelector('.player .time').textContent.startsWith('0:00'),
    null,
    { timeout: 5000 },
  )
  .then(
    () => true,
    () => false,
  );
await page.getByRole('button', { name: 'Pause' }).click();
check(
  advanced,
  'Play advances the film',
  await page.locator('.player .time').textContent(),
);
const scrub = await page.locator('.player .scrub').boundingBox();
await page.mouse.click(scrub.x + scrub.width * 0.5, scrub.y + scrub.height / 2);
await page
  .locator('.player .chap', { hasText: '3 / 4' })
  .waitFor({ timeout: 5000 });
check(true, 'clicking the scrubber seeks to another chapter');
// The legend strip of a film is a row under the picture, directly above the
// bar of the player, and it is there in every chapter.
const filmKeys = await page
  .frameLocator('.canvas iframe')
  .locator('#legendbar .cj-key-label')
  .allTextContents();
const filmStrip = await page
  .frameLocator('.canvas iframe')
  .locator('#legendbar')
  .boundingBox();
const playerBar = await page.locator('.player').boundingBox();
check(
  filmKeys.join() === 'An order,The batch' &&
    Math.abs(filmStrip.y + filmStrip.height - playerBar.y) < 2 &&
    Math.abs(filmStrip.width - playerBar.width) < 2,
  'a film shows its legend as a row above the bar of the player, in every chapter',
  JSON.stringify({ filmKeys, filmStrip, playerBar }),
);
await page.waitForTimeout(300);
await shot('07-film');
await page.locator('.player select').selectOption('1.25');
await page.getByRole('button', { name: 'Turn sound on' }).click();
await page.getByRole('button', { name: 'Mute' }).waitFor({ timeout: 3000 });
check(true, "the sound button switches the film's sound and mirrors its state");

// ---- the film is drawn in the app's theme
const filmFrameInTheme = page.frameLocator('.canvas iframe');
await page.keyboard.press(`${mod}+,`);
await section('Appearance').click();
await page.getByRole('button', { name: 'Light', exact: true }).click();
await page.getByRole('button', { name: 'Done' }).click();
await filmFrameInTheme
  .locator('html[data-theme="light"]')
  .waitFor({ timeout: 5000 });
await page
  .locator('.canvas iframe:not(.dark-stage)')
  .waitFor({ timeout: 5000 });
const paper = await page
  .locator('.canvas')
  .evaluate((el) => getComputedStyle(el).backgroundColor);
check(
  paper === 'rgb(247, 245, 239)',
  'in the light theme the film and the canvas behind it are light',
  paper,
);
await shot('07b-film-light');
await page.keyboard.press(`${mod}+,`);
await section('Appearance').click();
await page.getByRole('button', { name: 'Dark', exact: true }).click();
await page.getByRole('button', { name: 'Done' }).click();
await filmFrameInTheme
  .locator('html:not([data-theme])')
  .waitFor({ timeout: 5000 });
await page.locator('.canvas iframe.dark-stage').waitFor({ timeout: 5000 });
check(true, 'back in the dark theme the film is dark again, without reloading');

// ---- the zoom buttons of a blueprint
await showKind('Blueprint');
await page.locator('.empty .pick').first().click();
await startJob('Visualise handler.go', 'Visualise');
await page.locator('.zoomctl').waitFor({ timeout: 60000 });
await page.waitForTimeout(800);
await page.getByRole('button', { name: 'Zoom in' }).click();
await page.waitForTimeout(200);
// The zoom buttons are in the bottom right corner of the visual. Each
// tooltip must lie inside the visual's area, or its end is cut off.
const zoomTips = [];
for (const name of ['Zoom out', 'Fit', 'Zoom in', 'Full screen']) {
  const button = page.getByRole('button', { name, exact: true });
  await button.hover();
  zoomTips.push(
    await button.evaluate((el) => {
      const tip = getComputedStyle(el, '::after');
      const area = el.closest('.canvas').getBoundingClientRect();
      const box = el.getBoundingClientRect();
      // The tooltip's right edge is `right` pixels left of the button's.
      const right = box.right - parseFloat(tip.right);
      const left = right - parseFloat(tip.width);
      return {
        shown: tip.display === 'block',
        inside: left >= area.left && right <= area.right,
        text: tip.content,
      };
    }),
  );
}
check(
  zoomTips.every((tip) => tip.shown && tip.inside),
  'the tooltips of the zoom buttons lie inside the visual and are not cut off',
  JSON.stringify(zoomTips),
);
await shot('08-visual');
// The last button shows the blueprint alone, without the panels around it.
// The F key does the same, and Escape leaves full screen.
const alone = async () =>
  (await page.locator('.app.theater').count()) === 1 &&
  (await page.locator('.sidebar').count()) === 0 &&
  (await page.locator('.file-tabs').count()) === 0;
await page.getByRole('button', { name: 'Full screen', exact: true }).click();
await page.locator('.app.theater').waitFor();
const aloneByButton = await alone();
await shot('08b-visual-full-screen');
await page.keyboard.press('Escape');
await page.locator('.app:not(.theater)').waitFor();
const backByEscape = (await page.locator('.sidebar').count()) === 1;
// The key is pressed while no button has the keyboard focus.
await page.evaluate(() => document.activeElement?.blur());
await page.keyboard.press('f');
await page.locator('.app.theater').waitFor();
const aloneByKey = await alone();
await page.keyboard.press('f');
await page.locator('.app:not(.theater)').waitFor();
check(
  aloneByButton && backByEscape && aloneByKey,
  'a blueprint has a full screen button, the F key does the same, and Escape leaves full screen',
  `${aloneByButton} ${backByEscape} ${aloneByKey}`,
);
// The next checks start from the welcome screen.
await page.reload();
await page.getByRole('button', { name: 'Open folder…' }).waitFor();

// ---- the colours of code, on a C++ header that is added to the workspace
await page.evaluate(() =>
  window.__mockSetFile(
    'internal/billing/index.h',
    [
      '#ifndef BILLING_INDEX_H',
      '#define BILLING_INDEX_H',
      '#include <map>',
      '',
      'namespace billing {',
      '',
      '/// Finds the ledger entries of one customer.',
      'template <typename Id, typename Less = std::less<Id>>',
      'class Index {',
      'public:',
      '    explicit Index(size_t limit) : limit_(limit) {}',
      '    Index(const Index&) = delete;',
      '',
      '    bool add(const Id& id, int cents) {',
      '        if (cents_.size() >= limit_) return false;',
      '        cents_[id] += cents * 100;',
      '        return true;',
      '    }',
      '',
      '    const char* name() const { return "index"; }',
      '',
      'private:',
      '    const size_t limit_;',
      '    std::map<Id, int, Less> cents_;',
      '};',
      '',
      '} // namespace billing',
      '',
      '#endif // BILLING_INDEX_H',
      '',
    ].join('\n'),
  ),
);
await page.locator('.recent', { hasText: 'shop' }).click();
await row('internal').waitFor();
await page.keyboard.press(`${mod}+p`);
await page.getByPlaceholder('Go to file…').fill('index.h');
await page.locator('.quick-row').first().waitFor();
await page.keyboard.press('Enter');
await page.locator('.tab.source-tab').click();
await page.locator('.source .tk-keyword').first().waitFor();
// The text of every piece of each kind in the file.
const coloured = await page.evaluate(() =>
  Object.fromEntries(
    ['meta', 'comment', 'keyword', 'type', 'function', 'string', 'number'].map(
      (kind) => [
        kind,
        Array.from(document.querySelectorAll(`.source .tk-${kind}`)).map((el) =>
          el.textContent.trim(),
        ),
      ],
    ),
  ),
);
check(
  coloured.keyword.includes('class') &&
    coloured.keyword.includes('const') &&
    coloured.type.includes('Index') &&
    coloured.function.includes('add') &&
    coloured.string.includes('"index"') &&
    coloured.number.includes('100') &&
    coloured.comment.some((text) => text.startsWith('///')) &&
    coloured.meta.length > 0,
  'C++ is coloured by kind: keywords, types, function names, strings, numbers, comments and compiler lines',
  JSON.stringify(coloured),
);
const kindColours = await page.evaluate(() =>
  ['keyword', 'type', 'function', 'string', 'number', 'comment'].map(
    (kind) =>
      getComputedStyle(document.querySelector(`.source .tk-${kind}`)).color,
  ),
);
check(
  new Set(kindColours).size === kindColours.length,
  'each kind of code has a colour of its own',
  kindColours.join(' | '),
);
await shot('10-source-cpp');
// In the light theme each kind has a darker colour, which reads on the light
// ground. The theme is switched on the page itself for this look.
const themeBefore = await page.evaluate(() => {
  const before = document.documentElement.getAttribute('data-theme');
  document.documentElement.setAttribute('data-theme', 'light');
  return before;
});
const lightKeyword = await page.evaluate(
  () => getComputedStyle(document.querySelector('.source .tk-keyword')).color,
);
check(
  lightKeyword === 'rgb(116, 70, 196)',
  'in the light theme the code colours are the darker set',
  lightKeyword,
);
await shot('10b-source-cpp-light');
await page.evaluate((before) => {
  if (before) document.documentElement.setAttribute('data-theme', before);
  else document.documentElement.removeAttribute('data-theme');
}, themeBefore);

// ---- code navigation in the source view
// Two files are added to the workspace. The first has eighty lines of
// comment above its code, so that it has to be scrolled to reach the code.
await page.evaluate(() => {
  const filler = Array.from({ length: 80 }, (_, i) => `// note ${i + 1}`);
  window.__mockSetFile(
    'nav/meter.go',
    [
      'package nav',
      ...filler,
      'type Meter struct {',
      '\ttotal int',
      '}',
      '',
      'func (m *Meter) Add(amount int) {',
      '\tm.total += amount',
      '}',
      '',
      'func Run() int {',
      '\tmeter := &Meter{}',
      '\tmeter.Add(2)',
      '\tmeter.Add(3)',
      '\treturn Total(meter) // Add and Total',
      '}',
      '',
    ].join('\n'),
  );
  window.__mockSetFile(
    'nav/total.go',
    [
      'package nav',
      ...filler,
      'func Total(m *Meter) int {',
      '\treturn m.total',
      '}',
      '',
    ].join('\n'),
  );
});
await page.keyboard.press(`${mod}+KeyP`);
await page.locator('.dialog.quick .input').fill('nav/meter');
await page.locator('.quick-row').first().waitFor();
await page.keyboard.press('Enter');
await page.locator('.tab.source-tab').click();
await page.locator('.source-line').first().waitFor();
// Scrolls the code into view, as a user would with the wheel.
await page.evaluate(async () => {
  document.querySelector('.source').scrollTop = 70 * 20;
  await new Promise((done) => setTimeout(done, 150));
});
// The middle of the `nth` place, counted from 0, of `word` in a line of
// the source view, in pixels of the window. A place inside a longer word
// counts too.
const pointOf = (line, word, nth = 0) =>
  page.evaluate(
    ([line, word, nth]) => {
      const holder = document.querySelector(
        `.source-line[data-line="${line}"] .source-text`,
      );
      let at = -1;
      for (let i = 0; i <= nth; i++)
        at = holder.textContent.indexOf(word, at + 1);
      const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
      let before = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (at < before + node.data.length) {
          const range = new Range();
          range.setStart(node, at - before);
          range.setEnd(node, at - before + word.length);
          const box = range.getBoundingClientRect();
          return {
            x: box.left + box.width / 2,
            y: box.top + box.height / 2,
            box: {
              x: Math.floor(box.left),
              y: Math.floor(box.top),
              width: Math.ceil(box.width),
              height: Math.ceil(box.height),
            },
          };
        }
        before += node.data.length;
      }
      return null;
    },
    [line, word, nth],
  );
// A click with the Control key held, which is "go to definition" outside
// macOS. The events are made in the page, because a real Control-click on a
// Mac opens the context menu instead.
const followClick = ({ x, y }) =>
  page.evaluate(
    ([x, y]) => {
      const target = document.elementFromPoint(x, y);
      for (const type of ['mousedown', 'mouseup', 'click'])
        target.dispatchEvent(
          new MouseEvent(type, {
            bubbles: true,
            clientX: x,
            clientY: y,
            button: 0,
            detail: 1,
            ctrlKey: true,
          }),
        );
    },
    [x, y],
  );
// How wide the tab at the start of a line of code is, in characters,
// rounded to a whole number. It is measured on the first row that starts
// with a tab and has a letter after it. `within` is the selector of the
// rows that are looked at: those of the source view or those of the diff
// view. Null when no row starts with a tab.
//
// The width of a character is measured over ten characters, because WebKit
// reports the place of a single character in whole pixels. For the same
// reason the width of the tab can be up to one pixel off, which is less
// than half a character, so the rounded number is still right.
const tabInCharacters = (within) =>
  page.evaluate((within) => {
    const holder = [
      ...document.querySelectorAll(`${within} .source-text`),
    ].find((one) => /^\t\w/.test(one.textContent));
    if (!holder) return null;
    // The tab is the first character of the first piece of text.
    const first = document
      .createTreeWalker(holder, NodeFilter.SHOW_TEXT)
      .nextNode();
    const range = new Range();
    range.setStart(first, 0);
    range.setEnd(first, 1);
    const tab = range.getBoundingClientRect().width;
    const probe = document.createElement('span');
    probe.textContent = '0000000000';
    holder.append(probe);
    const character = probe.getBoundingClientRect().width / 10;
    probe.remove();
    return Math.round(tab / character);
  }, within);
// Line 82 of this file is a tab and then `total int`. The file has more
// than 99 lines, so its line numbers are three characters wide.
const tabInSource = await tabInCharacters('.source-line');
check(
  tabInSource === 4,
  'a tab at the start of a line of the source view is four characters wide',
  String(tabInSource),
);
// How the second call of `Add` looks before any name is selected.
const secondAdd = await pointOf(93, 'Add');
const unmarked = await page.screenshot({ clip: secondAdd.box });

// A click on a name selects it.
const firstAdd = await pointOf(92, 'Add');
await page.mouse.click(firstAdd.x, firstAdd.y);
await page.locator('.symbol-panel').waitFor();
await page.locator('.symbol-panel .ref-row').nth(3).waitFor();
check(
  (await page.locator('.symbol-panel h3').textContent()) === 'Add',
  'a click on a name in the source view selects it and opens its panel',
);
check(
  (
    await page
      .locator('.symbol-panel .nav-row .nav-where')
      .first()
      .textContent()
  )
    .trim()
    .startsWith('meter.go:86'),
  'the panel lists where the selected name is defined',
  await page.locator('.symbol-panel .nav-row .nav-where').first().textContent(),
);
const listed = await page
  .locator('.symbol-panel .ref-row .nav-num')
  .allTextContents();
check(
  listed.join(',') === '86,92,93,94',
  'the panel lists the lines the selected name is used on',
  listed.join(','),
);
// The mouse is moved away, so that the second call is not under it.
await page.mouse.move(firstAdd.x, firstAdd.y + 200);
const marks = await page.evaluate(() => ({
  supported: typeof Highlight !== 'undefined' && 'highlights' in CSS,
  uses: CSS.highlights?.get('nav-use')?.size ?? 0,
  selected: CSS.highlights?.get('nav-selected')?.size ?? 0,
}));
const marked = await page.screenshot({ clip: secondAdd.box });
check(
  marks.supported && marks.uses === 4 && marks.selected === 1,
  'every use of the selected name in the file is marked',
  JSON.stringify(marks),
);
check(
  !unmarked.equals(marked),
  'a marked use is drawn differently from one that is not marked',
);
await shot('11-source-name-selected');

// Each line with a use of the selected name has a tick at the right edge,
// and the tick of the line the name was selected on stands out. A click on
// a tick scrolls to its line and keeps the name selected.
const useTicks = page.locator('.source-tick.use');
check(
  (await useTicks.count()) === 4 &&
    (await page.locator('.source-tick.use.selected').count()) === 1,
  'each line with a use of the selected name has a tick, and the selected one stands out',
  String(await useTicks.count()),
);
await useTicks.last().click();
check(
  (await page.locator('.symbol-panel').count()) === 1 &&
    (await useTicks.count()) === 4,
  'a click on a tick of a use keeps the name selected',
);

// A word in a comment is not a name.
const inComment = await pointOf(94, 'Total', 1);
await page.mouse.click(inComment.x, inComment.y);
await page.locator('.symbol-panel').waitFor({ state: 'detached' });
check(
  (await page.locator('.symbol-panel').count()) === 0 &&
    (await page.locator('.source-tick.use').count()) === 0,
  'a click on a word in a comment selects nothing, and the ticks of the uses go away',
);

// A right-click on a name offers the commands, without "Go to declaration"
// for a language that has no prototypes. The file can be changed, so the
// menu ends with Paste. WebKit selects the word under a right-click by
// itself, and the source view takes that selection back, so the menu has no
// Copy or Cut in either browser.
await page.mouse.click(firstAdd.x, firstAdd.y, { button: 'right' });
await page.locator('.menu').waitFor();
const commands = await page.locator('.menu button').allTextContents();
check(
  commands.join('|') === 'Go to definition|Find references|Pin this line|Paste',
  'a right-click on a name offers to go to its definition, to find its references and to pin its line',
  commands.join('|'),
);
await page.locator('.menu button', { hasText: 'Find references' }).click();
await page.locator('.symbol-panel .ref-row').nth(3).waitFor();
check(
  (await page.locator('.symbol-panel h3').textContent()) === 'Add',
  '"Find references" opens the panel for the name',
);

// A click with the key held goes to the definition, in another file.
const leftAtScroll = await page.evaluate(
  () => document.querySelector('.source').scrollTop,
);
await followClick(await pointOf(94, 'Total'));
await page.locator('.source-line.ref').waitFor();
await page
  .locator('.toolbar .crumb', { hasText: 'total.go' })
  .waitFor({ timeout: 5000 });
const arrived = await page.evaluate(() => ({
  line: document
    .querySelector('.source-line.ref .source-num')
    .textContent.trim(),
  target: CSS.highlights?.get('nav-target')?.size ?? 0,
  panel: document.querySelector('.symbol-panel h3')?.textContent,
}));
check(
  arrived.line === '82' && arrived.target === 1,
  'a click with the key held goes to the definition and marks the name there',
  JSON.stringify(arrived),
);
check(
  arrived.panel === 'Add',
  'going to a definition leaves the selected name and its list as they were',
  String(arrived.panel),
);
await shot('12-source-definition');

// Back shows the first file scrolled as it was left. `__cameBack` gets the
// number of every line that is highlighted because Back returned to it.
await page.evaluate(() => {
  window.__cameBack = [];
  addEventListener('animationstart', (event) => {
    if (event.animationName === 'came-back')
      window.__cameBack.push(event.target.dataset.line);
  });
});
await page.keyboard.press('Alt+ArrowLeft');
await page.locator('.toolbar .crumb', { hasText: 'meter.go' }).waitFor();
await page.locator('.source-line[data-line="94"]').waitFor();
const cameBackTo = await page.evaluate(async () => {
  await new Promise((done) => setTimeout(done, 150));
  return document.querySelector('.source').scrollTop;
});
check(
  Math.abs(cameBackTo - leftAtScroll) < 20,
  'Back returns to the line the user went to the definition from',
  `${leftAtScroll} then ${cameBackTo}`,
);
check(
  (await page.evaluate(() => window.__cameBack)).join() === '94',
  'Back highlights the line the user followed the name from',
  (await page.evaluate(() => window.__cameBack)).join(),
);
await page.waitForFunction(() => !document.querySelector('.came-back'));
check(true, 'the highlight of that line goes away by itself');

// A file is scrolled as the user left it when they come back to it through
// its tab or with Back. No line is highlighted then.
{
  const top = () =>
    page.evaluate(async () => {
      await new Promise((done) => setTimeout(done, 200));
      return document.querySelector('.source').scrollTop;
    });
  const crumb = (name) =>
    page.locator('.toolbar .crumb', { hasText: name }).waitFor();
  const tab = (name) => page.locator('.file-tab', { hasText: name });
  await page.evaluate(() => {
    window.__cameBack = [];
    document.querySelector('.source').scrollTop = 40 * 20;
  });
  await top();
  await tab('total.go').click();
  await crumb('total.go');
  await page.locator('.source-line').first().waitFor();
  await page.evaluate(
    () => (document.querySelector('.source').scrollTop = 20 * 20),
  );
  await top();
  await tab('meter.go').click();
  await crumb('meter.go');
  const byTab = await top();
  check(
    byTab === 40 * 20,
    'a click on a tab keeps the scroll position',
    `${byTab}`,
  );
  await tab('total.go').click();
  await crumb('total.go');
  const other = await top();
  check(
    other === 20 * 20,
    'each file keeps a scroll position of its own',
    `${other}`,
  );
  await page.keyboard.press('Alt+ArrowLeft');
  await crumb('meter.go');
  const byBack = await top();
  check(byBack === 40 * 20, 'Back keeps the scroll position', `${byBack}`);
  const highlighted = await page.evaluate(() => window.__cameBack);
  check(
    highlighted.length === 0,
    'no line is highlighted when the user left the file without following a name',
    highlighted.join(),
  );
}

// "Go to definition" shows the definition also when the tab the user clicked
// just before is still loading. The app then still has the scroll position of
// that tab's file. The answer about a file is made late here, so that the tab
// is loading when the name is clicked.
{
  await page.evaluate(() => {
    const filler = (count) =>
      Array.from({ length: count }, (_, i) => `// step ${i + 1}`);
    window.__mockSetFile(
      'nav/relay.go',
      [
        'package nav',
        ...filler(28),
        '\tRelayed()',
        '\tTotal(nil)',
        ...filler(170),
        'func Relayed() {',
        '}',
        ...filler(100),
        '',
      ].join('\n'),
    );
  });
  const crumb = (name) =>
    page.locator('.toolbar .crumb', { hasText: name }).waitFor();
  // The number of the first line in view, and whether `line` is in view.
  const viewAt = (line) =>
    page.evaluate((line) => {
      const view = document.querySelector('.source');
      const row = view.querySelector(`.source-line[data-line="${line}"]`);
      const top = Math.floor(view.scrollTop / 20) + 1;
      if (!row) return { top, shown: false };
      const [outer, inner] = [view, row].map((el) =>
        el.getBoundingClientRect(),
      );
      const shown = inner.top >= outer.top && inner.bottom <= outer.bottom;
      return { top, shown };
    }, line);
  // Leaves relay.go scrolled to line 21, comes back to it with a click on its
  // tab, and follows the name `word` on line `from` while the tab is loading.
  // Waits until everything has loaded.
  const LOADING_MS = 400;
  const followWhileLoading = async (from, word) => {
    await fileTab('relay.go').click();
    await crumb('relay.go');
    await page.locator('.source-line').first().waitFor();
    await page.evaluate(
      () => (document.querySelector('.source').scrollTop = 20 * 20),
    );
    await page.waitForTimeout(200);
    await fileTab('meter.go').click();
    await crumb('meter.go');
    await page.waitForTimeout(200);
    await page.evaluate((ms) => (window.__mockInfoDelay = ms), LOADING_MS);
    await fileTab('relay.go').click();
    await page
      .locator(`.source-line[data-line="${from}"]`, { hasText: word })
      .waitFor();
    await followClick(await pointOf(from, word));
    await page.waitForTimeout(2 * LOADING_MS + 200);
    await page.evaluate(() => (window.__mockInfoDelay = 0));
  };

  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('nav/relay');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await fileTab('relay.go').waitFor();

  await followWhileLoading(30, 'Relayed');
  const sameFile = await viewAt(202);
  check(
    sameFile.shown,
    'a definition in the same file is shown when the tab of the file is still loading',
    JSON.stringify(sameFile),
  );

  // The place the definition was shown at is the scroll position of the file
  // from then on.
  await fileTab('meter.go').click();
  await crumb('meter.go');
  await page.waitForTimeout(200);
  await fileTab('relay.go').click();
  await crumb('relay.go');
  await page.waitForTimeout(200);
  const cameBack = await viewAt(202);
  check(
    cameBack.shown && cameBack.top === sameFile.top,
    'a file is scrolled to the definition when the user comes back to it',
    `${JSON.stringify(sameFile)} then ${JSON.stringify(cameBack)}`,
  );

  await followWhileLoading(31, 'Total');
  await crumb('total.go');
  const otherFile = await viewAt(82);
  check(
    otherFile.shown,
    'a definition in another open file is shown when the tab the name is in is still loading',
    JSON.stringify(otherFile),
  );

  await fileTab('relay.go').locator('.file-tab-close').click();
  await fileTab('relay.go').waitFor({ state: 'detached' });
  await page.evaluate(() => window.__mockDeleteFile('nav/relay.go'));
  await fileTab('meter.go').click();
  await crumb('meter.go');
}

// A click on a reference in the panel shows that place.
await page.locator('.symbol-panel .ref-row').nth(0).click();
await page.locator('.source-line.ref[data-line="86"]').waitFor();
check(
  await page
    .locator('.symbol-panel .ref-row')
    .nth(0)
    .evaluate((row) => row.classList.contains('on')),
  'a click on a reference shows its line, and the reference is drawn as chosen',
);

// A click on the same line again scrolls back to it after the view moved.
await page.evaluate(() => (document.querySelector('.source').scrollTop = 0));
await page.locator('.symbol-panel .ref-row').nth(0).click();
await page.locator('.source-line[data-line="86"]').waitFor();
check(
  (await page.evaluate(() => document.querySelector('.source').scrollTop)) > 0,
  'going to the line that is already marked scrolls to it again',
);

// Escape selects nothing.
await page.keyboard.press('Escape');
await page.locator('.symbol-panel').waitFor({ state: 'detached' });
check(
  await page.evaluate(() => !CSS.highlights?.has('nav-use')),
  'Escape selects nothing and removes the marks',
);

// With no symbol selected, the panel beside the source view stays and says
// how to select one. Dragging it shut leaves its handle on the right edge of
// the window and its button in the title bar enabled, and a click in the code
// does not take them away.
{
  const inspectorButton = page
    .locator('.titlebar')
    .getByRole('button', { name: 'Inspector' });
  check(
    /Click a symbol in the code/.test(
      await page.locator('.symbol-empty').textContent(),
    ) && (await inspectorButton.isEnabled()),
    'with no symbol selected, the panel beside the source view says how to select one',
  );
  await inspectorButton.click();
  const blank = await page.locator('.source').boundingBox();
  await page.mouse.click(
    blank.x + blank.width - 200,
    blank.y + blank.height - 40,
  );
  check(
    (await page.locator('.inspector').count()) === 0 &&
      (await page.locator('.insp-edge.closed').count()) === 1 &&
      (await inspectorButton.isEnabled()),
    'the closed panel beside the source view keeps its handle and its button after a click in the code',
  );
  await inspectorButton.click();
  await page.locator('.symbol-empty').waitFor();
}

// A definition is found by its name in the quick-open dialog.
await page.keyboard.press(`${mod}+KeyT`);
check(
  (await page.locator('.dialog.quick .input').inputValue()) === '#',
  'the key for going to a definition opens the dialog with "#"',
);
await page.locator('.dialog.quick .input').fill('#tota');
await page.locator('.quick-row', { hasText: 'Total' }).waitFor();
await page.keyboard.press('Enter');
await page.locator('.toolbar .crumb', { hasText: 'total.go' }).waitFor();
await page.locator('.source-line.ref').waitFor();
check(
  (await page.locator('.source-line.ref .source-num').textContent()).trim() ===
    '82',
  'choosing a definition in the dialog shows it in the source view',
);

// Two more files. `Reset` is defined in both of them, and `meter` is built
// from the type `Meter` of the file added above.
await page.evaluate(() => {
  window.__mockSetFile(
    'nav/gauge.go',
    [
      'package nav',
      '',
      'func Reset() {}',
      '',
      'func Read() int {',
      '\tmeter := &Meter{}',
      '\tReset()',
      '\treturn meter.total',
      '}',
      '',
    ].join('\n'),
  );
  window.__mockSetFile(
    'nav/reset.go',
    ['package nav', '', 'func Reset() {}', ''].join('\n'),
  );
});
await page.keyboard.press(`${mod}+KeyP`);
await page.locator('.dialog.quick .input').fill('nav/gauge');
await page.locator('.quick-row').first().waitFor();
await page.keyboard.press('Enter');
await page.locator('.source-line[data-line="7"]').waitFor();
const resetCall = await pointOf(7, 'Reset');
await page.mouse.click(resetCall.x, resetCall.y);
await page.locator('.symbol-panel .nav-others').waitFor();
const shownRows = () =>
  page.locator('.symbol-panel .nav-row:not(.ref-row):visible').count();
check(
  (await shownRows()) === 1 &&
    (await page.locator('.nav-others summary').textContent()).trim() ===
      'Others with this name · 1',
  'definitions that only share the name are kept behind one line',
  `${await shownRows()} rows`,
);
await page.locator('.nav-others summary').click();
check(
  (await page.locator('.nav-others .nav-where').textContent())
    .trim()
    .startsWith('reset.go:3'),
  'opening that line lists the other definitions',
);

// The references of a file can be closed, and the button beside the word
// "References" closes and opens the references of every file.
const fileHeads = page.locator('.symbol-panel .nav-file');
const refRows = page.locator('.symbol-panel .ref-row');
const allFiles = page.locator('.symbol-panel .nav-refs-head .tb-btn');
await fileHeads.nth(1).waitFor();
const rowsOpen = await refRows.count();
const rowsOfFirst = Number(
  await fileHeads.nth(0).locator('.muted').last().textContent(),
);
await fileHeads.nth(0).click();
check(
  (await refRows.count()) === rowsOpen - rowsOfFirst &&
    (await fileHeads.nth(0).getAttribute('aria-expanded')) === 'false' &&
    (await fileHeads.count()) === 2,
  'a click on the heading of a file closes the references of that file only',
  `${await refRows.count()} of ${rowsOpen} rows`,
);
await allFiles.click();
check(
  (await refRows.count()) === 0 &&
    (await fileHeads.count()) === 2 &&
    (await allFiles.getAttribute('aria-label')) === 'Expand all files',
  'the button beside "References" closes every file and leaves the headings',
  `${await refRows.count()} rows`,
);
await fileHeads.nth(1).click();
check(
  (await refRows.count()) === rowsOpen - rowsOfFirst &&
    (await allFiles.getAttribute('aria-label')) === 'Collapse all files',
  'a file can be opened alone after every file was closed',
  `${await refRows.count()} rows`,
);
check(
  (await page.locator('.insp-tabs').count()) === 0,
  'the panel beside the source view has no About and Ask tabs',
);
await allFiles.click();
await allFiles.click();
check(
  (await refRows.count()) === rowsOpen &&
    (await fileHeads.nth(0).getAttribute('aria-expanded')) === 'true',
  'the same button opens every file again',
  `${await refRows.count()} of ${rowsOpen} rows`,
);
const builtName = await pointOf(6, 'meter');
await page.mouse.click(builtName.x, builtName.y);
await page.locator('.symbol-panel .kicker', { hasText: 'Type' }).waitFor();
check(
  (await page.locator('.symbol-panel .kicker', { hasText: 'Type' }).innerText())
    .toLowerCase()
    .includes('type · meter') &&
    (
      await page
        .locator('.symbol-panel .nav-row .nav-where')
        .first()
        .innerText()
    )
      .trim()
      .startsWith('meter.go:82'),
  'the panel offers the definition of the type the code gives a name',
);
await shot('12-source-name-type');

// A named constant is drawn in the colour of a number. A click on it selects
// it like any other name.
await page.evaluate(() =>
  window.__mockSetFile(
    'nav/limits.ts',
    [
      'const MAX_BATCH = 64;',
      '',
      'export const full = (count: number) => count >= MAX_BATCH;',
      '',
    ].join('\n'),
  ),
);
await page.keyboard.press(`${mod}+KeyP`);
await page.locator('.dialog.quick .input').fill('nav/limits');
await page.locator('.quick-row').first().waitFor();
await page.keyboard.press('Enter');
// When the coloured constant does not appear, the test prints what the
// window shows instead, and then ends with the error of the wait.
await page
  .locator('.source-line[data-line="3"] .tk-number')
  .waitFor()
  .catch(async (error) => {
    const shown = await page.evaluate(() => {
      const text = (selector) =>
        document.querySelector(selector)?.textContent.trim() ?? null;
      const line = document.querySelector('.source-line[data-line="3"]');
      return {
        tab: text('.file-tab.on'),
        crumb: text('.toolbar .crumb'),
        note: text('.source-note'),
        quickDialogOpen: !!document.querySelector('.dialog.quick'),
        reader: document.querySelector('.source')?.dataset.reader ?? null,
        lines: document.querySelectorAll('.source-line').length,
        colouredPieces: document.querySelectorAll('.source-line [class^="tk-"]')
          .length,
        line3: line?.innerHTML ?? null,
        toast: text('.toast'),
      };
    });
    console.log(
      'The constant on line 3 of nav/limits.ts did not get its colour. ' +
        'The window shows: ' +
        JSON.stringify(shown),
    );
    throw error;
  });
const constantUse = await pointOf(3, 'MAX_BATCH');
const constantKind = await page.evaluate(
  ([x, y]) => document.elementFromPoint(x, y).className,
  [constantUse.x, constantUse.y],
);
await page.mouse.click(constantUse.x, constantUse.y);
await page.locator('.symbol-panel h3', { hasText: 'MAX_BATCH' }).waitFor();
check(
  constantKind === 'tk-number',
  'a click on a named constant, which has the colour of a number, selects it',
  constantKind,
);

// F12 and Shift with F12 act on the name the caret is on. The caret is put
// on another name with a click and then moved with keys to the end of
// MAX_BATCH, which is the last name of line 3.
{
  const other = await pointOf(3, 'count');
  await page.mouse.click(other.x, other.y);
  await page.locator('.source-field').waitFor();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Shift+F12');
  await page.locator('.symbol-panel h3', { hasText: 'MAX_BATCH' }).waitFor();
  const listed = await page.locator('.symbol-panel h3').textContent();
  await page.keyboard.press('F12');
  await page.locator('.source-line.ref[data-line="1"]').waitFor();
  check(
    /MAX_BATCH/.test(listed),
    'F12 goes to the definition of the name the caret is on, and Shift with F12 lists its uses',
    listed,
  );
}

// The text size is chosen in Settings by name. It sets the size of the
// code, where a line stays 20 pixels tall for every 13 pixels of the size,
// and the text and the rows of the sidebar and of the panel on the right
// grow with it.
const codeMetrics = () =>
  page.evaluate(() => {
    const line = document.querySelector('.source-line');
    const row = document.querySelector('.sidebar .row');
    const panel = document.querySelector('.inspector h3');
    return {
      font: getComputedStyle(line).fontSize,
      height: line.getBoundingClientRect().height,
      row: row.getBoundingClientRect().height,
      rowFont: getComputedStyle(row).fontSize,
      panelFont: getComputedStyle(panel).fontSize,
    };
  });
const codeBefore = await codeMetrics();
await page.keyboard.press(`${mod}+,`);
await section('Appearance').click();
await page.getByRole('button', { name: 'Larger', exact: true }).click();
await page
  .getByRole('button', { name: 'Larger', exact: true, pressed: true })
  .waitFor();
await shot('12b-code-size');
await page.getByRole('button', { name: 'Done' }).click();
const codeLarger = await codeMetrics();
check(
  codeBefore.font === '13px' &&
    codeBefore.height === 20 &&
    codeLarger.font === '15px' &&
    codeLarger.height === 23,
  'Settings changes the size of the code in the source view',
  JSON.stringify([codeBefore, codeLarger]),
);
check(
  codeBefore.row === 26 &&
    codeLarger.row === 30 &&
    parseFloat(codeLarger.rowFont) > parseFloat(codeBefore.rowFont) &&
    parseFloat(codeLarger.panelFont) > parseFloat(codeBefore.panelFont),
  'the text size also scales the sidebar and the panel on the right',
  JSON.stringify([codeBefore, codeLarger]),
);
await shot('12b-text-larger');
await page.keyboard.press(`${mod}+,`);
await section('Appearance').click();
await page.getByRole('button', { name: 'Medium', exact: true }).click();
await page
  .getByRole('button', { name: 'Medium', exact: true, pressed: true })
  .waitFor();
await page.getByRole('button', { name: 'Done' }).click();
const codeAgain = await codeMetrics();
check(
  codeAgain.font === '13px' &&
    codeAgain.row === 26 &&
    codeAgain.panelFont === codeBefore.panelFont,
  'the size Medium sets the text back to its default size',
  JSON.stringify(codeAgain),
);

// ---- the last change of a line
// A click on a line asks git who changed it last. The answer is written
// after the code of the line, and a card with the whole commit shows while
// the pointer is over it. The mock tracks every file but those under `nav/`.
{
  const blameOf = (line) =>
    page.locator(`.source-line[data-line="${line}"] .source-blame`);
  const numberOf = (line) =>
    page.locator(`.source-line[data-line="${line}"] .source-num`);
  await numberOf(1).click();
  await page.waitForTimeout(300);
  check(
    (await page.locator('.source-blame').count()) === 0,
    'a line of a file that git does not track has no last change',
  );
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('orders/handler.go');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
  await page.locator('.tab.source-tab').click();
  await numberOf(3).waitFor();
  await numberOf(3).click();
  await blameOf(3).waitFor();
  check(
    (await blameOf(3).textContent()).trim() ===
      'You, last week • Refuse an order when the batch is full',
    'a click on a line shows who changed it last, how long ago and why',
    await blameOf(3).textContent(),
  );
  const copied = await page.evaluate(() => {
    const line = document.querySelector('.source-line[data-line="3"]');
    const range = document.createRange();
    range.selectNodeContents(line);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const text = selection.toString();
    selection.removeAllRanges();
    return text;
  });
  check(
    !copied.includes('Refuse an order'),
    'the last change is not selected with the code of its line',
    copied,
  );
  await blameOf(3).hover();
  const card = page.locator('.blame-card');
  await card.waitFor();
  const cardText = await card.innerText();
  check(
    cardText.includes('You') &&
      cardText.includes('9dbe511') &&
      cardText.includes('The batch holds at most 64 orders.') &&
      !cardText.includes('9dbe5110'),
    'the card over the last change shows the whole commit message and the short hash',
    cardText,
  );
  await shot('12c-blame');
  // The card stays while the pointer is over it, and goes when it leaves.
  await card.hover();
  await page.waitForTimeout(400);
  const stayed = (await card.count()) === 1;
  await page.mouse.move(5, 5);
  await card.waitFor({ state: 'detached' });
  check(stayed, 'the card stays while the pointer is over it');
  await numberOf(4).click();
  await blameOf(4).waitFor();
  check(
    (await blameOf(4).textContent()).trim().startsWith('Ada Writer, ') &&
      (await page.locator('.source-blame').count()) === 1,
    'a click on another line moves the last change to that line',
    await blameOf(4).textContent(),
  );
}

// ---- bookmarks in the source view
// A double click on a line number sets a bookmark on the line and a second
// one removes it. F2 and Shift with F2 go through the bookmarks of the file,
// each has a tick on the right edge of the view, and the bookmark button of
// the toolbar lists them. They are there again when the folder is opened
// again.
{
  const numberOf = (line) =>
    page.locator(`.source-line[data-line="${line}"] .source-num`);
  const marked = () =>
    page
      .locator('.source-line.bookmarked')
      .evaluateAll((rows) => rows.map((row) => Number(row.dataset.line)));
  const shownLine = () =>
    page
      .locator('.source-line.ref')
      .evaluate((row) => Number(row.dataset.line));
  for (const line of [9, 27, 34]) await numberOf(line).dblclick();
  await page.locator('.source-tick').nth(2).waitFor();
  check(
    (await marked()).join() === '9,27,34' &&
      (await page.locator('.bookmark-mark').count()) === 3 &&
      (await page.locator('.bookmarks-tab .count').textContent()) === '3',
    'a double click on a line number sets a bookmark, which the line and the toolbar show',
    (await marked()).join(),
  );
  const amber = await numberOf(9).evaluate(
    (number) => getComputedStyle(number).color,
  );
  const plain = await numberOf(10).evaluate(
    (number) => getComputedStyle(number).color,
  );
  check(
    amber !== plain,
    'the number of a bookmarked line has a colour of its own',
    `${amber} and ${plain}`,
  );
  // The ticks are at the right edge of the view, in the order of the lines.
  const ticks = await page.evaluate(() => {
    const view = document.querySelector('.source').getBoundingClientRect();
    return Array.from(document.querySelectorAll('.source-tick')).map((tick) => {
      const box = tick.getBoundingClientRect();
      return {
        atEdge: Math.abs(box.right - view.right) < 20,
        top: Math.round(box.top - view.top),
      };
    });
  });
  check(
    ticks.every((tick) => tick.atEdge) &&
      ticks[0].top < ticks[1].top &&
      ticks[1].top < ticks[2].top,
    'each bookmark has a tick on the right edge of the source view',
    JSON.stringify(ticks),
  );
  await shot('12d-bookmarks');

  // F2 goes down through the bookmarks and starts again at the top.
  const order = [9, 27, 34];
  await page.keyboard.press('F2');
  await page.locator('.source-line.ref.bookmarked').waitFor();
  const first = await shownLine();
  const after = (line, steps) =>
    order[(order.indexOf(line) + steps + order.length) % order.length];
  const visited = [first];
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('F2');
    await page.waitForTimeout(150);
    visited.push(await shownLine());
  }
  await page.keyboard.press('Shift+F2');
  await page.waitForTimeout(150);
  visited.push(await shownLine());
  check(
    order.includes(first) &&
      visited[1] === after(first, 1) &&
      visited[2] === after(first, 2) &&
      visited[3] === first &&
      visited[4] === after(first, -1),
    'F2 goes to the next bookmark, around the end of the file, and Shift with F2 goes back',
    visited.join(),
  );

  // The list of the toolbar and a tick go to a bookmark too.
  await page.locator('.bookmarks-tab').click();
  const listed = await page.locator('.menu-item').allTextContents();
  check(
    listed.length === 4 &&
      listed[0].trim().startsWith('9 · ') &&
      listed[3].trim() === 'Remove all bookmarks of this file',
    'the bookmark button lists the bookmarks of the file',
    listed.join(' | '),
  );
  await page.locator('.menu-item').nth(1).click();
  await page.locator('.source-line.ref[data-line="27"]').waitFor();
  await page.locator('.source-tick').first().click();
  await page.locator('.source-line.ref[data-line="9"]').waitFor();
  check(true, 'the list and a tick go to the line of a bookmark');

  // The folder is opened again, and the bookmarks are still there.
  await page.keyboard.press(`${mod}+o`);
  await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
  await page.locator('.source-tick').nth(2).waitFor();
  check(
    (await marked()).join() === '9,27,34',
    'the bookmarks are there again when the folder is opened again',
    (await marked()).join(),
  );

  // The scroll position is saved a second after the last scrolling, and the
  // file is scrolled there when the folder is opened again. The window is
  // made low, so that the file is taller than the view.
  await page.setViewportSize({ width: 1600, height: 500 });
  await page.evaluate(
    () => (document.querySelector('.source').scrollTop = 7 * 20),
  );
  await page.waitForTimeout(1300);
  await page.keyboard.press(`${mod}+o`);
  await page.waitForTimeout(300);
  await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
  await page.locator('.source-tick').nth(2).waitFor();
  await page.waitForTimeout(200);
  const reopenedAt = await page.evaluate(
    () => document.querySelector('.source').scrollTop,
  );
  check(
    reopenedAt === 7 * 20,
    'a file is scrolled as it was when the folder is opened again',
    `${reopenedAt}`,
  );

  // The same holds for a click on the file in the file tree.
  await row('store.go').click();
  await page.locator('.file-tab.on', { hasText: 'store.go' }).waitFor();
  await page.waitForTimeout(200);
  await row('handler.go').click();
  await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
  await page.waitForTimeout(200);
  const byTree = await page.evaluate(
    () => document.querySelector('.source').scrollTop,
  );
  check(
    byTree === 7 * 20,
    'a click in the file tree keeps the scroll position',
    `${byTree}`,
  );
  await page.setViewportSize({ width: 1600, height: 960 });

  // The highlight of the line a jump led to goes away when the user clicks
  // in the code, and when they press a key there that makes no jump. A key
  // that is only held with another key leaves it, and so does F2, which
  // goes on to the bookmark after the highlighted line.
  const highlighted = () => page.locator('.source-line.ref').count();
  await page.locator('.source-tick').first().click();
  await page.locator('.source-line.ref[data-line="9"]').waitFor();
  await page.locator('.source-line[data-line="12"] .source-text').click();
  await page.locator('.source-line.ref').waitFor({ state: 'detached' });
  const afterPress = await highlighted();
  await page.keyboard.press('F2');
  await page.locator('.source-line.ref[data-line="27"]').waitFor();
  await page.keyboard.press('F2');
  await page.locator('.source-line.ref[data-line="34"]').waitFor();
  await page.keyboard.press('Shift');
  await page.waitForTimeout(150);
  const afterShift = await highlighted();
  await page.keyboard.press('ArrowDown');
  await page.locator('.source-line.ref').waitFor({ state: 'detached' });
  check(
    afterPress === 0 && afterShift === 1 && (await highlighted()) === 0,
    'the highlight of the line a jump led to goes away with the next click or key in the code, and a key that jumps keeps the line it went to',
    `${afterPress} after the click, ${afterShift} after Shift, ${await highlighted()} after the arrow key`,
  );

  // A second double click removes one, and the list removes the rest. The
  // line a jump went to is highlighted, and removing its bookmark removes
  // that highlight too.
  await page.locator('.source-tick').first().click();
  await page.locator('.source-line.ref[data-line="9"]').waitFor();
  await numberOf(9).dblclick();
  await page.locator('.bookmarks-tab .count', { hasText: '2' }).waitFor();
  const afterOne = (await marked()).join();
  const highlightAfterOne = await page.locator('.source-line.ref').count();
  await page.keyboard.press('F2');
  await page.locator('.source-line.ref.bookmarked').waitFor();
  await page.locator('.bookmarks-tab').click();
  await page
    .locator('.menu-item', { hasText: 'Remove all bookmarks of this file' })
    .click();
  await page.locator('.source-tick').first().waitFor({ state: 'detached' });
  check(
    highlightAfterOne === 0 &&
      (await page.locator('.source-line.ref').count()) === 0,
    'removing a bookmark removes the highlight of the line a jump to it left',
    `${highlightAfterOne} then ${await page.locator('.source-line.ref').count()}`,
  );
  check(
    afterOne === '27,34' &&
      (await marked()).length === 0 &&
      (await page.locator('.bookmarks-tab .count').count()) === 0,
    'a second double click removes a bookmark, and the list removes them all',
    afterOne,
  );
}

// ---- finding text in the source view
// The key with F opens the search of the file on screen, which is
// handler.go. Every place the text stands is marked, the view shows one of
// them, and Enter goes to the next. A place far down a long file is
// scrolled to, although its line was not in the page.
{
  const count = page.locator('.source-find .find-count');
  const box = page.getByLabel('Find in this file');
  const marks = () =>
    page.evaluate(() => ({
      all: CSS.highlights?.get('find-match')?.size ?? 0,
      current: CSS.highlights?.get('find-current')?.size ?? 0,
    }));
  await page.keyboard.press(`${mod}+f`);
  await box.waitFor();
  check(
    await box.evaluate((input) => input === document.activeElement),
    'the key with F opens the search of the file with the keyboard in its box',
  );
  await page.keyboard.type('handler');
  await count.filter({ hasText: ' of ' }).waitFor();
  const anyCase = await count.textContent();
  const total = Number(anyCase.split(' of ')[1]);
  const marked = await marks();
  check(
    anyCase.startsWith('1 of ') &&
      total > 1 &&
      marked.all === total &&
      marked.current === 1,
    'every place the text stands in the file is marked, and one of them more strongly',
    `${anyCase} ${JSON.stringify(marked)}`,
  );
  // The right edge of the view has a tick for every place, in the colour of
  // the marked text, and a click on a tick goes to its place.
  const ticks = page.locator('.source-tick.found');
  const tickLook = await ticks.first().evaluate((tick) => {
    const probe = document.createElement('div');
    probe.style.background = 'var(--accent)';
    document.body.append(probe);
    const accent = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const view = tick.closest('.source-frame').getBoundingClientRect();
    const box = tick.getBoundingClientRect();
    // The element under the middle of the tick is the tick itself, and not
    // the handle that changes the width of the panel on the right.
    const under = document.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    );
    return {
      colour: getComputedStyle(tick).backgroundColor === accent,
      // The tick is 16 pixels in from the right edge, clear of the scroll
      // bar that is drawn over the code.
      atEdge: Math.round(view.right - box.right) === 16,
      takesPointer: under === tick,
      clearOfHandle: !document
        .elementsFromPoint(box.right - 1, box.top + 1)
        .some((one) => one.classList.contains('splitter')),
    };
  });
  const tickCount = await ticks.count();
  await ticks.last().click();
  const afterTick = await count.textContent();
  await ticks.first().click();
  check(
    tickCount > 1 &&
      tickCount <= total &&
      tickLook.colour &&
      tickLook.atEdge &&
      tickLook.takesPointer &&
      tickLook.clearOfHandle &&
      Number(afterTick.split(' of ')[0]) > 1 &&
      (await count.textContent()) === `1 of ${total}`,
    'the right edge has a tick for the places the search found, and a click on one goes there',
    `${tickCount} ticks, ${JSON.stringify(tickLook)}, ${afterTick}`,
  );
  await shot('12e-find');
  await page.keyboard.press('Enter');
  const second = await count.textContent();
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.press('Shift+Enter');
  const last = await count.textContent();
  check(
    second === `2 of ${total}` && last === `${total} of ${total}`,
    'Enter goes to the next place, and Shift with Enter goes back around the start of the file',
    `${second} then ${last}`,
  );
  await page.getByRole('button', { name: 'Match case' }).click();
  await page.waitForTimeout(150);
  const exactCase = await count.textContent();
  check(
    exactCase === 'No results' || Number(exactCase.split(' of ')[1]) < total,
    'the "Aa" button tells capital letters from small ones',
    `${anyCase} then ${exactCase}`,
  );
  await page.getByRole('button', { name: 'Match case' }).click();
  await box.fill('no such text anywhere');
  await count.filter({ hasText: 'No results' }).waitFor();
  check(
    (await marks()).all === 0 &&
      (await page.locator('.source-tick.found').count()) === 0,
    'text that is not in the file has no result, no mark and no tick',
  );
  await page.keyboard.press('Escape');
  await page.locator('.source-find').waitFor({ state: 'detached' });
  check(true, 'Escape closes the search');

  // A long file, with the word only on line 300.
  await page.evaluate(() =>
    window.__mockSetFile(
      'nav/long.go',
      Array.from({ length: 400 }, (_, i) =>
        i === 299 ? 'var needle = 1' : `// line ${i + 1}`,
      ).join('\n'),
    ),
  );
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('nav/long');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.file-tab.on', { hasText: 'long.go' }).waitFor();
  await page.locator('.source-line[data-line="1"]').waitFor();
  await page.keyboard.press(`${mod}+f`);
  await box.fill('needle');
  await page.locator('.source-line[data-line="300"]').waitFor();
  const needle = await page.evaluate(() => {
    const view = document.querySelector('.source').getBoundingClientRect();
    const line = document
      .querySelector('.source-line[data-line="300"]')
      .getBoundingClientRect();
    return {
      inView: line.top > view.top && line.bottom < view.bottom,
      current: CSS.highlights?.get('find-current')?.size ?? 0,
    };
  });
  check(
    needle.inView &&
      needle.current === 1 &&
      (await count.textContent()) === '1 of 1',
    'the search scrolls to a place on a line that was not in the page',
    JSON.stringify(needle),
  );
  await page.getByRole('button', { name: 'Close the search' }).click();
  await page.locator('.source-find').waitFor({ state: 'detached' });
  check(
    await page.evaluate(() => !CSS.highlights?.has('find-match')),
    'closing the search removes its marks',
  );
}

// ---- going to a line by its number
// The key with L opens the dialog that goes to a file by name with a ":" in
// its box. A number after the ":" is a line of the file on screen, which is
// nav/long.go with its 400 lines.
{
  const input = page.locator('.dialog.quick .input');
  const shownLine = () =>
    page.evaluate(() => {
      const view = document.querySelector('.source').getBoundingClientRect();
      const row = document.querySelector('.source-line.ref');
      if (!row) return null;
      const box = row.getBoundingClientRect();
      return {
        line: Number(row.dataset.line),
        inView: box.top >= view.top && box.bottom <= view.bottom,
      };
    });
  await page.keyboard.press(`${mod}+l`);
  await input.waitFor();
  check(
    (await input.inputValue()) === ':' &&
      (await page.locator('.quick-none').textContent()).includes(
        'Type a line number of long.go, from 1 to 400.',
      ),
    'the key with L opens "Go to line", which says which lines the file has',
    await page.locator('.quick-none').textContent(),
  );
  await page.keyboard.type('25x');
  const notNumber = await page.locator('.quick-row').count();
  await page.keyboard.press('Backspace');
  await page.keyboard.type('0');
  await page.locator('.quick-row', { hasText: 'Go to line 250' }).waitFor();
  await shot('12f-go-to-line');
  await page.keyboard.press('Enter');
  await page.locator('.source-line.ref[data-line="250"]').waitFor();
  const at250 = await shownLine();
  check(
    notNumber === 0 &&
      at250.inView &&
      (await page.locator('.dialog.quick').count()) === 0,
    'Enter goes to the line with the typed number and closes the dialog',
    `${notNumber} rows for "25x", ${JSON.stringify(at250)}`,
  );
  // A number past the end of the file goes to the last line, and a click on
  // the row works as Enter does.
  await page.keyboard.press(`${mod}+l`);
  await input.fill(':99999');
  await page.locator('.quick-row', { hasText: 'Go to line 400' }).click();
  await page.locator('.source-line.ref[data-line="400"]').waitFor();
  check(
    (await shownLine()).inView,
    'a number past the end of the file goes to its last line',
  );
  // Back returns to the line the view was at before.
  await page.keyboard.press('Alt+ArrowLeft');
  await page.locator('.source-line.ref[data-line="250"]').waitFor();
  check(true, 'Back returns to the line "Go to line" was used from');
}

// ---- switching between a C++ header and its source file
// Alt with O, and the button after the path in the toolbar, go from a
// source file to the header with the same name and back. Of two headers
// with that name, the one whose folders are closer to the source file is
// taken.
{
  await page.evaluate(() => {
    window.__mockSetFile(
      'logbuf/src/sinks/Spool.cpp',
      '#include "sinks/Spool.h"\n\nint Spool::size() const { return count; }\n',
    );
    window.__mockSetFile(
      'logbuf/include/sinks/Spool.h',
      'class Spool {\n public:\n  int size() const;\n\n private:\n  int count = 0;\n};\n',
    );
    window.__mockSetFile('vendor/Spool.h', 'struct Spool;\n');
    window.__mockSetFile('logbuf/src/main.cpp', 'int main() { return 0; }\n');
  });
  const open = async (text, name) => {
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill(text);
    await page.locator('.quick-row').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: name }).waitFor();
  };
  const crumb = async () =>
    (await page.locator('.toolbar .crumb').textContent()).replace(/\s+/g, ' ');
  const button = page.locator('.toolbar .switch-pair');
  const noButton = await button.count();
  await open('src/sinks/Spool.cpp', 'Spool.cpp');
  await button.waitFor();
  const tip = await button.getAttribute('data-tip');
  await page.keyboard.press('Alt+KeyO');
  await page.locator('.file-tab.on', { hasText: 'Spool.h' }).waitFor();
  const header = await crumb();
  const tipBack = await button.getAttribute('data-tip');
  check(
    noButton === 0 &&
      tip === 'Go to the header (Alt+O)' &&
      header === 'logbuf / include / sinks / Spool.h' &&
      tipBack === 'Go to the source file (Alt+O)',
    'Alt with O goes from a C++ source file to the nearest header of the same name',
    `${noButton} buttons for a Go file, "${tip}", ${header}, "${tipBack}"`,
  );
  await shot('12g-header-source');
  await button.click();
  await page.locator('.file-tab.on', { hasText: 'Spool.cpp' }).waitFor();
  await page
    .locator('.source-line[data-line="1"]', { hasText: 'sinks/Spool.h' })
    .waitFor();
  check(
    (await crumb()) === 'logbuf / src / sinks / Spool.cpp',
    'the button after the path goes back to the source file, in the source view',
    await crumb(),
  );
  // A source file without a header says so and stays on screen.
  await open('src/main.cpp', 'main.cpp');
  await page.keyboard.press('Alt+KeyO');
  await page
    .locator('.toast', {
      hasText: 'No header of main.cpp was found in this folder.',
    })
    .waitFor();
  check(
    (await crumb()) === 'logbuf / src / main.cpp',
    'a source file without a header says that none was found',
  );
}

// ---- switching between the source of a file and its visual
// Alt with V goes from the source view to the visual of the file and back.
// The file on screen is main.cpp, which shows its source.
{
  const sourceOn = page.locator('.toolbar .tab.source-tab.on');
  const visualsOn = page.locator('.toolbar .tab.kinds.on');
  await sourceOn.waitFor();
  await page.keyboard.press('Alt+KeyV');
  await visualsOn.waitFor();
  const away =
    (await sourceOn.count()) === 0 &&
    (await page.locator('.source-line').count()) === 0;
  await page.keyboard.press('Alt+KeyV');
  await sourceOn.waitFor();
  await page.locator('.source-line[data-line="1"]').waitFor();
  check(
    away && (await visualsOn.count()) === 0,
    'Alt with V switches between the source of a file and its visual',
  );
}

// ---- the Vim keys of the source view
// They are off until the setting in Settings is turned on. Then `j`, `k`,
// `gg`, `G` and the other keys move a line cursor through the file, `/`
// and `:` open the search and "Go to line", and `mm` sets a bookmark.
{
  // Opens the file and scrolls to its top. A file that was open before is
  // scrolled as it was left.
  const openLong = async () => {
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill('nav/long');
    await page.locator('.quick-row').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: 'long.go' }).waitFor();
    await page.locator('.source-line').first().waitFor();
    await page.waitForTimeout(150);
    await page.evaluate(
      () => (document.querySelector('.source').scrollTop = 0),
    );
    await page.locator('.source-line[data-line="1"]').waitFor();
  };
  const scrolled = () =>
    page.evaluate(() => document.querySelector('.source').scrollTop);
  const setVimKeys = async (on) => {
    await page.keyboard.press(`${mod}+,`);
    await page
      .locator('.dialog.settings')
      .getByRole('tab', { name: 'Keyboard shortcuts', exact: true })
      .click();
    const box = page
      .locator('.dialog.settings label.check', { hasText: 'Vim keys' })
      .getByRole('checkbox');
    if (on) await box.check();
    else await box.uncheck();
    await page.waitForFunction(
      (wanted) => window.__mockSettings().vimKeys === wanted,
      on,
    );
    await page.getByRole('button', { name: 'Done' }).click();
    await page.locator('.dialog.settings').waitFor({ state: 'detached' });
  };
  // The line of the line cursor, or null when no line has it, and whether
  // that line is in view with its whole height.
  const cursor = () =>
    page.evaluate(() => {
      const view = document.querySelector('.source').getBoundingClientRect();
      const row = document.querySelector('.source-line.vim-cursor');
      if (!row) return null;
      const box = row.getBoundingClientRect();
      return {
        line: Number(row.dataset.line),
        inView: box.top >= view.top - 1 && box.bottom <= view.bottom + 1,
        fromTop: Math.round(box.top - view.top),
      };
    });
  const cursorAt = (line) =>
    page.locator(`.source-line.vim-cursor[data-line="${line}"]`).waitFor();
  const type = async (keys) => {
    for (const key of keys) await page.keyboard.press(key);
  };

  await openLong();
  const scrolledBefore = await scrolled();
  await type(['j', 'j', 'g', 'g']);
  await page.waitForTimeout(150);
  check(
    (await cursor()) === null && (await scrolled()) === scrolledBefore,
    'the Vim keys do nothing until they are turned on in Settings',
  );

  await setVimKeys(true);
  const listed = await page.evaluate(() => window.__mockSettings().vimKeys);
  await type(['g', 'g']);
  await cursorAt(1);
  await type(['j', 'j', 'j']);
  await cursorAt(4);
  await type(['5', 'j']);
  await cursorAt(9);
  await type(['k']);
  await cursorAt(8);
  check(
    listed === true,
    'j and k move the line cursor, and a number in front moves it that many lines',
  );
  await shot('12h-vim-cursor');
  // This view draws the caret as a block on the line of the line cursor,
  // and no frame around that line.
  const drawn = await page.evaluate(() => {
    const row = document.querySelector('.source-line.vim-cursor');
    const block = document.querySelector('.vim-block');
    const rowBox = row.getBoundingClientRect();
    const blockBox = block?.getBoundingClientRect();
    return {
      frame: getComputedStyle(row).outlineStyle,
      blockOnLine: !!blockBox && Math.abs(blockBox.top - rowBox.top) < 1,
    };
  });
  check(
    drawn.frame === 'none' && drawn.blockOnLine,
    'the line of the line cursor has the block caret and no frame',
    JSON.stringify(drawn),
  );

  // Going to a line by its number is a jump: the line is highlighted.
  await type(['4', '2', 'Shift+G']);
  await page.locator('.source-line.ref.vim-cursor[data-line="42"]').waitFor();
  await type(['Shift+G']);
  await cursorAt(400);
  const atEnd = await cursor();
  await type(['g', 'g']);
  await cursorAt(1);
  check(
    atEnd.inView && (await cursor()).inView,
    '42G goes to line 42, G to the last line and gg to the first',
    JSON.stringify(atEnd),
  );

  // Half a page down and up again.
  await page.keyboard.press('Control+d');
  await page.waitForFunction(
    () => document.querySelector('.source').scrollTop > 0,
  );
  const halfDown = await cursor();
  await page.keyboard.press('Control+u');
  await cursorAt(1);
  check(
    halfDown.line > 10 && halfDown.inView,
    'Control with d and u move the view and the line cursor by half a page',
    JSON.stringify(halfDown),
  );

  // Holding j at the bottom of the view scrolls, and the line cursor stays
  // in view. Scrolling with the mouse takes the line cursor along.
  await type(['6', '0', 'j']);
  await cursorAt(61);
  const scrolledTo = await cursor();
  await page.locator('.source').hover();
  await page.mouse.wheel(0, 3000);
  await page.waitForFunction(
    () =>
      Number(document.querySelector('.source-line.vim-cursor')?.dataset.line) >
      100,
  );
  const dragged = await cursor();
  check(
    scrolledTo.inView && dragged.inView,
    'the line cursor stays in view when it moves past the edge and when the mouse scrolls',
    `${JSON.stringify(scrolledTo)} then ${JSON.stringify(dragged)}`,
  );
  await type(['z', 't']);
  await page.waitForTimeout(100);
  const atTop = await cursor();
  check(
    atTop.line === dragged.line && Math.abs(atTop.fromTop) <= 1,
    'zt scrolls the line of the cursor to the top of the view',
    JSON.stringify(atTop),
  );

  // The search: `/` opens it, Enter leaves its box at the first place, and
  // n and N go on from the code.
  await type(['g', 'g']);
  await cursorAt(1);
  const box = page.getByLabel('Find in this file');
  const count = page.locator('.source-find .find-count');
  await page.keyboard.press('/');
  await box.waitFor();
  const inBox = await box.evaluate((el) => el === document.activeElement);
  await page.keyboard.type('line 39');
  await count.filter({ hasText: '1 of 11' }).waitFor();
  const typed = await box.inputValue();
  await page.keyboard.press('Enter');
  await cursorAt(39);
  const left = await box.evaluate((el) => el !== document.activeElement);
  await type(['n']);
  await cursorAt(390);
  const next = await count.textContent();
  await type(['Shift+N']);
  await cursorAt(39);
  check(
    inBox && typed === 'line 39' && left && next === '2 of 11',
    '"/" opens the search, Enter leaves its box, and n and N step through the places',
    `${typed}, ${next}`,
  );
  // After Escape closed the search, n opens it again with the same text.
  await page.keyboard.press('Escape');
  await page.locator('.source-find').waitFor({ state: 'detached' });
  await type(['n']);
  await cursorAt(390);
  check(
    (await count.textContent()) === '2 of 11' &&
      (await box.evaluate((el) => el !== document.activeElement)),
    'n searches for the last text again after the search was closed',
  );
  // Escape takes the keyboard out of a text box, and the keys of the app
  // that use Command or Control still work.
  await page.keyboard.press(`${mod}+f`);
  await box.evaluate((el) => el === document.activeElement);
  await page.keyboard.press('Escape');
  await page.locator('.source-find').waitFor({ state: 'detached' });
  check(
    true,
    'the key with F still opens the search while the Vim keys are on',
  );

  // ":" opens "Go to line".
  await page.keyboard.press(':');
  const input = page.locator('.dialog.quick .input');
  await input.waitFor();
  const start = await input.inputValue();
  await page.keyboard.type('120');
  await page.keyboard.press('Enter');
  await page.locator('.source-line.ref.vim-cursor[data-line="120"]').waitFor();
  check(
    start === ':',
    '":" opens "Go to line", and the line cursor goes along',
  );

  // Bookmarks: mm sets and removes one, mn and mp go through them.
  const marked = () =>
    page
      .locator('.source-line.bookmarked')
      .evaluateAll((rows) => rows.map((row) => Number(row.dataset.line)));
  await type(['m', 'm']);
  await page.locator('.source-line.bookmarked[data-line="120"]').waitFor();
  await type(['1', '0', 'j', 'm', 'm']);
  await page.locator('.source-line.bookmarked[data-line="130"]').waitFor();
  const two = (await marked()).join();
  await type(['m', 'p']);
  await page.locator('.source-line.ref.vim-cursor[data-line="120"]').waitFor();
  await type(['m', 'n']);
  await page.locator('.source-line.ref.vim-cursor[data-line="130"]').waitFor();
  await type(['m', 'm', 'm', 'p', 'm', 'm']);
  await page
    .locator('.source-line.bookmarked')
    .first()
    .waitFor({ state: 'detached' });
  check(
    two === '120,130',
    'mm sets and removes a bookmark on the line of the cursor, and mn and mp go through the bookmarks',
    two,
  );

  // ---- changing a file with the Vim keys
  // A made-up file is changed, so that no other check sees the changes.
  const EDITED = 'edit/tally.go';
  const TALLY = [
    'package edit',
    '',
    '// Tally counts the orders of one day.',
    'type Tally struct {',
    '\tcount int',
    '}',
    '',
    'func tallyOf(orders []int) Tally {',
    '\ttally := Tally{}',
    '\tfor _, order := range orders {',
    '\t\ttally.count += order',
    '\t}',
    '\treturn tally',
    '}',
  ];
  const setTally = (lines) =>
    page.evaluate(
      ([path, text]) => window.__mockSetFile(path, text),
      [EDITED, lines.join('\n') + '\n'],
    );
  const openTally = async () => {
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill('edit/tally');
    await page.locator('.quick-row', { hasText: 'tally.go' }).first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: 'tally.go' }).waitFor();
    await page.locator('.source-line[data-line="3"]').waitFor();
  };
  // The code of the lines in the page. The page draws an empty line as
  // one space.
  const code = () =>
    page
      .locator('.source-line .source-text')
      .evaluateAll((rows) =>
        rows.map((row) => (row.textContent === ' ' ? '' : row.textContent)),
      );
  const codeIs = (lines) =>
    page.waitForFunction(
      (wanted) =>
        [...document.querySelectorAll('.source-line .source-text')]
          .map((row) => (row.textContent === ' ' ? '' : row.textContent))
          .join('\n') === wanted,
      lines.join('\n'),
    );
  // Line `line` of TALLY with `text` in its place, as the page shows the
  // file. An empty line is shown as it is.
  const tallyWith = (changes) => {
    const lines = TALLY.slice();
    for (const [line, removed, ...added] of changes)
      lines.splice(line - 1, removed, ...added);
    return lines;
  };
  // Where the block of the caret is: its line, the column of the
  // character it is on, and whether it lies on the row of the line cursor.
  const block = () =>
    page.evaluate(() => {
      const box = document.querySelector('.vim-block')?.getBoundingClientRect();
      const row = document.querySelector('.source-line.vim-cursor');
      const holder = row?.querySelector('.source-text');
      if (!box || !row || !holder) return null;
      // The column is found by measuring the code up to each character.
      const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
      let column = 0;
      let found = -1;
      for (
        let node = walker.nextNode();
        node && found < 0;
        node = walker.nextNode()
      )
        for (let at = 0; at < node.data.length; at++, column++) {
          const range = new Range();
          range.setStart(node, at);
          range.setEnd(node, at + 1);
          if (Math.abs(range.getBoundingClientRect().left - box.left) < 0.6) {
            found = column;
            break;
          }
        }
      return {
        line: Number(row.dataset.line),
        column: found,
        onRow: Math.abs(box.top - row.getBoundingClientRect().top) < 1,
        width: box.width,
      };
    });
  const blockAt = (line, column) =>
    page.waitForFunction(
      ([line, column]) => {
        const box = document
          .querySelector('.vim-block')
          ?.getBoundingClientRect();
        const row = document.querySelector('.source-line.vim-cursor');
        const holder = row?.querySelector('.source-text');
        if (!box || !holder || Number(row.dataset.line) !== line) return false;
        const range = new Range();
        const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
        let before = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (column < before + node.data.length) {
            range.setStart(node, column - before);
            range.setEnd(node, column - before + 1);
            return (
              Math.abs(range.getBoundingClientRect().left - box.left) < 0.6
            );
          }
          before += node.data.length;
        }
        return false;
      },
      [line, column],
    );
  const unsavedTabs = () => page.locator('.file-tab .unsaved').count();
  const saves = () =>
    page.evaluate(() => (window.__mockSaves ?? []).map((save) => save.text));
  // Runs a command after ":", as `:w`.
  const command = async (text) => {
    await page.keyboard.press(':');
    await page.locator('.dialog.quick .input').waitFor();
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
    await page.locator('.dialog.quick').waitFor({ state: 'detached' });
  };

  await setTally(TALLY);
  await openTally();
  await type(['g', 'g']);
  await blockAt(1, 0);
  const atStart = await block();
  // "func tallyOf(orders []int) Tally {" is line 8.
  await type(['7', 'j', 'w']);
  await blockAt(8, 5);
  await type(['l', 'l']);
  await blockAt(8, 7);
  await type(['$']);
  await blockAt(8, 33);
  await type(['0', 'w', 'w', 'b']);
  await blockAt(8, 5);
  await type(['e']);
  await blockAt(8, 11);
  // The column is kept across the shorter line 9 on the way to line 10.
  await type(['0', 'w', 'w', 'w', 'w']);
  await blockAt(8, 20);
  await type(['j']);
  await blockAt(9, 16);
  await type(['j']);
  await blockAt(10, 20);
  check(
    atStart.onRow &&
      atStart.width > 6 &&
      (await unsavedTabs()) === 0 &&
      (await page.locator('.source-field').count()) === 0,
    'with the Vim keys the caret is a block on a character, and h, l, w, b, e, 0 and $ move it without changing the file',
    JSON.stringify(atStart),
  );
  await shot('12i-vim-block');

  // `J` joins the line below to the line of the caret. Code that is selected
  // is removed with Delete in the normal mode too.
  await type(['g', 'g', '3', 'j']);
  await page.keyboard.press('Shift+J');
  await codeIs(tallyWith([[4, 2, 'type Tally struct { count int']]));
  await blockAt(4, 19);
  await type(['u']);
  await codeIs(TALLY);
  await page.locator('.source-line[data-line="3"] .source-text').click();
  await page.keyboard.press(`${mod}+a`);
  await page.keyboard.press('Delete');
  await codeIs(['']);
  const emptied = await unsavedTabs();
  await type(['u']);
  await codeIs(TALLY);
  check(
    emptied === 1 && (await unsavedTabs()) === 0,
    'with the Vim keys, J joins the line below, and Delete removes the code that is selected',
  );

  // Counts, text objects, a search in the line and `.`.
  await type(['g', 'g', '8', 'j', '3', 'd', 'd']);
  await codeIs(tallyWith([[9, 3]]));
  await type(['u']);
  await codeIs(TALLY);
  await type(['g', 'g', '7', 'j', 'c', 'i', '(']);
  await page.locator('.source-field').waitFor();
  await page.keyboard.type('all []int');
  await page.keyboard.press('Escape');
  await codeIs(tallyWith([[8, 1, 'func tallyOf(all []int) Tally {']]));
  await type(['u']);
  await codeIs(TALLY);
  await type(['g', 'g', '4', 'j', '>', '>', 'j', '.']);
  // The file is indented with tabs, so one level is a tab.
  await codeIs(tallyWith([[5, 2, '\t\tcount int', '\t}']]));
  await type(['u', 'u']);
  await codeIs(TALLY);
  await type(['L']);
  await blockAt(14, 0);
  await type(['H']);
  await blockAt(1, 0);
  await type(['7', 'j', '0', 'f', '(', '%']);
  await blockAt(8, 25);
  check(
    (await unsavedTabs()) === 0,
    'with the Vim keys, counts, text objects, f, %, >>, the dot, H and L work, and u takes the changes back',
  );

  // Typing: `cw` changes a word, and Escape leaves the insert mode. No
  // question is asked.
  await type(['g', 'g', '8', 'j', 'w']);
  await blockAt(9, 1);
  await type(['c', 'w']);
  await page.locator('.source-field').waitFor();
  await page.keyboard.type('sum');
  await codeIs(tallyWith([[9, 1, '\tsum := Tally{}']]));
  const whileTyping = {
    focused: await page.evaluate(
      () => document.activeElement === document.querySelector('.source-field'),
    ),
    block: await page.locator('.vim-block').count(),
    // The text field lies exactly over the code of its line.
    over: await page.evaluate(() => {
      const field = document
        .querySelector('.source-field')
        .getBoundingClientRect();
      const row = document.querySelector('.source-line.vim-cursor');
      const text = row.querySelector('.source-text').getBoundingClientRect();
      return (
        Math.abs(field.left - text.left) < 0.5 &&
        Math.abs(field.top - row.getBoundingClientRect().top) < 0.5
      );
    }),
  };
  await page.keyboard.press('Escape');
  await page.locator('.source-field').waitFor({ state: 'detached' });
  await blockAt(9, 3);
  check(
    whileTyping.focused &&
      whileTyping.block === 0 &&
      whileTyping.over &&
      (await page.locator('.dialog').count()) === 0 &&
      (await unsavedTabs()) === 1,
    'cw changes a word in a text field that lies over the line, and Escape goes back to the normal mode without a question',
    JSON.stringify(whileTyping),
  );

  // The changed line gets its colours again.
  await type(['Shift+A']);
  await page.keyboard.type(' // made');
  await page.keyboard.press('Escape');
  await page
    .locator('.source-line[data-line="9"] .tk-comment', { hasText: '// made' })
    .waitFor();
  check(true, 'a changed line is coloured again');
  await type(['u']);
  await codeIs(tallyWith([[9, 1, '\tsum := Tally{}']]));

  // Deleting, copying and putting.
  await type(['j', 'd', 'd']);
  await codeIs(tallyWith([[9, 2, '\tsum := Tally{}']]));
  await type(['u']);
  await codeIs(tallyWith([[9, 1, '\tsum := Tally{}']]));
  await page.keyboard.press('Control+r');
  await codeIs(tallyWith([[9, 2, '\tsum := Tally{}']]));
  await type(['u', 'u']);
  await codeIs(TALLY);
  const cleanAgain = await unsavedTabs();
  // Line 9 is "\ttally := Tally{}".
  await type(['g', 'g', '8', 'j', 'w', 'd', 'w']);
  await codeIs(tallyWith([[9, 1, '\t:= Tally{}']]));
  await type(['Shift+P']);
  await codeIs(TALLY);
  await type(['y', 'y', 'p']);
  await codeIs(tallyWith([[9, 0, TALLY[8]]]));
  await type(['x', 'x']);
  await codeIs(
    tallyWith([
      [9, 0, TALLY[8]],
      [10, 1, '\tlly := Tally{}'],
    ]),
  );
  await type(['u', 'u', 'u']);
  await codeIs(TALLY);
  await type(['0', 'w', 'd', 'i', 'w', 'i']);
  await page.keyboard.type('total');
  await page.keyboard.press('Escape');
  await codeIs(tallyWith([[9, 1, '\ttotal := Tally{}']]));
  await type(['o']);
  await page.keyboard.type('total.count = 1');
  await page.keyboard.press('Escape');
  const opened = tallyWith([[9, 1, '\ttotal := Tally{}', '\ttotal.count = 1']]);
  await codeIs(opened);
  check(
    cleanAgain === 0,
    'x, dd, dw, diw, yy, p and o change the text, u takes a change back and Control with r makes it again, and a file that is back at its saved text is not marked',
    `${cleanAgain} marked`,
  );

  // The first line and the last line can be reached, and a bookmark that
  // was set stays on its line when a line is added above it.
  await type(['g', 'g', '3', 'j', 'm', 'm']);
  await page.locator('.source-line.bookmarked[data-line="4"]').waitFor();
  await type(['g', 'g', 'Shift+O']);
  await page.keyboard.type('// made up');
  await page.keyboard.press('Escape');
  await page.locator('.source-line.bookmarked[data-line="5"]').waitFor();
  const markedText = await page
    .locator('.source-line.bookmarked .source-text')
    .textContent();
  await type(['u']);
  await page.locator('.source-line.bookmarked[data-line="4"]').waitFor();
  await type(['3', 'j', 'm', 'm']);
  await page.locator('.source-line.bookmarked').waitFor({ state: 'detached' });
  check(
    markedText === 'type Tally struct {',
    'a bookmark stays on its line when a line is added above it',
    markedText,
  );

  // ":w" saves, and the file stays on screen as it was changed.
  const before = (await saves()).length;
  await command('w');
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  const written = await saves();
  await page.waitForTimeout(200);
  check(
    written.length === before + 1 &&
      written[written.length - 1] === opened.join('\n') + '\n' &&
      (await code()).join('\n') === opened.join('\n'),
    '":w" saves the changed text, and the view keeps showing it',
    JSON.stringify(written[written.length - 1]),
  );

  // ":q" asks about changes that are not saved, and ":q!" drops them.
  await type(['x']);
  await page.locator('.file-tab .unsaved').waitFor();
  await command('q');
  await page.locator('.dialog.prompt').waitFor();
  const asked = await page.locator('.dialog.prompt h2').textContent();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.locator('.dialog.prompt').waitFor({ state: 'detached' });
  const kept = await page.locator('.file-tab', { hasText: 'tally.go' }).count();
  await command('q!');
  await page
    .locator('.file-tab', { hasText: 'tally.go' })
    .waitFor({ state: 'detached' });
  check(
    asked === 'Save the changes to tally.go?' &&
      kept === 1 &&
      (await saves()).length === before + 1 &&
      (await unsavedTabs()) === 0,
    '":q" asks before it closes a file with changes that are not saved, and ":q!" closes it and drops them',
    `${asked}, ${kept} tab`,
  );
  await openLong();

  await setVimKeys(false);
  await type(['j']);
  await page.waitForTimeout(100);
  check(
    (await cursor()) === null,
    'turning the setting off takes the line cursor and the Vim keys away',
  );

  // ---- changing a file without the Vim keys
  // Clicks in the code of line `line`, in front of the character at
  // `column`. A column past the end of the line clicks after the line.
  const clickAt = async (line, column) => {
    const point = await page.evaluate(
      ([line, column]) => {
        const holder = document.querySelector(
          `.source-line[data-line="${line}"] .source-text`,
        );
        const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
        const range = new Range();
        let before = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (column < before + node.data.length) {
            range.setStart(node, column - before);
            range.setEnd(node, column - before + 1);
            const box = range.getBoundingClientRect();
            return { x: box.left + 1, y: box.top + box.height / 2 };
          }
          before += node.data.length;
        }
        range.selectNodeContents(holder);
        const box = range.getBoundingClientRect();
        const row = holder.getBoundingClientRect();
        return { x: box.right + 4, y: row.top + row.height / 2 };
      },
      [line, column],
    );
    await page.mouse.click(point.x, point.y);
  };
  const saveButton = page.locator('.toolbar .save-tab');
  // Takes changes back until the file is as it was saved.
  const undoAll = async () => {
    for (let n = 0; n < 60 && (await unsavedTabs()) > 0; n++) {
      await page.keyboard.press(`${mod}+z`);
      await page.waitForTimeout(30);
    }
  };
  const announce = (lines) =>
    page.evaluate(
      ([path, text]) => {
        if (text != null) window.__mockSetFile(path, text);
        window.__mockEditFile(path);
      },
      [EDITED, lines ? lines.join('\n') + '\n' : null],
    );

  await setTally(TALLY);
  await openTally();
  await codeIs(TALLY);
  const untouched = {
    field: await page.locator('.source-field').count(),
    save: await saveButton.isDisabled(),
  };
  // Line 5 is "\tcount int".
  await clickAt(5, 99);
  await page.locator('.source-field').waitFor();
  await page.keyboard.type(' // each');
  await codeIs(tallyWith([[5, 1, '\tcount int // each']]));
  await page
    .locator('.source-line[data-line="5"] .tk-comment', { hasText: '// each' })
    .waitFor();
  const typedNow = {
    focused: await page.evaluate(
      () => document.activeElement === document.querySelector('.source-field'),
    ),
    over: await page.evaluate(() => {
      const field = document
        .querySelector('.source-field')
        .getBoundingClientRect();
      const row = document.querySelector('.source-line[data-line="5"]');
      const text = row.querySelector('.source-text').getBoundingClientRect();
      return (
        Math.abs(field.left - text.left) < 0.5 &&
        Math.abs(field.top - row.getBoundingClientRect().top) < 0.5
      );
    }),
    marked: await unsavedTabs(),
    save: await saveButton.isDisabled(),
  };
  check(
    untouched.field === 0 &&
      untouched.save &&
      typedNow.focused &&
      typedNow.over &&
      typedNow.marked === 1 &&
      !typedNow.save,
    'without the Vim keys a click in the code puts the caret there, what is typedNow goes into the line with its colours, and the tab and the Save button show that the file is not saved',
    JSON.stringify({ untouched, typedNow }),
  );
  await shot('12j-typing');

  await page.keyboard.press('Enter');
  await page.keyboard.type('sum int');
  await page.keyboard.press('Tab');
  await page.keyboard.type('// all');
  const twoLines = tallyWith([
    [5, 1, '\tcount int // each', '\tsum int\t// all'],
  ]);
  await codeIs(twoLines);
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Home');
  await page.keyboard.press('Backspace');
  await codeIs(tallyWith([[5, 1, '\tcount int // each\tsum int\t// al']]));
  check(
    true,
    'Enter starts the new line with the indentation of the line above, Tab puts in the indentation the file uses, and Backspace at the start of a line joins it to the line above',
  );

  await undoAll();
  await codeIs(TALLY);
  const undone = await saveButton.isDisabled();
  await page.keyboard.press(`${mod}+Shift+z`);
  await page.locator('.file-tab .unsaved').waitFor();
  const redone = (await code()).join('\n') !== TALLY.join('\n');
  await undoAll();
  await codeIs(TALLY);
  check(
    undone && redone,
    'Command or Control with Z takes changes back until the file is as it was saved, and with Shift makes one again',
    `${undone} ${redone}`,
  );

  // Typing over selected text.
  const wordBox = await page.evaluate(() => {
    const holder = document.querySelector(
      '.source-line[data-line="5"] .source-text',
    );
    const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf('count');
      if (at < 0) continue;
      const range = new Range();
      range.setStart(node, at);
      range.setEnd(node, at + 5);
      const box = range.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    }
    return null;
  });
  await page.mouse.dblclick(wordBox.x, wordBox.y);
  await page.waitForFunction(() => String(window.getSelection()) === 'count');
  await page.keyboard.type('total');
  await codeIs(tallyWith([[5, 1, '\ttotal int']]));
  await undoAll();
  await codeIs(TALLY);

  // Keys that change code of several lines that is selected. The drag goes
  // from one place in the code to another.
  const pointAt = (line, column) =>
    page.evaluate(
      ([line, column]) => {
        const holder = document.querySelector(
          `.source-line[data-line="${line}"] .source-text`,
        );
        const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
        let before = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (column < before + node.data.length) {
            const range = new Range();
            range.setStart(node, column - before);
            range.setEnd(node, column - before + 1);
            const box = range.getBoundingClientRect();
            return { x: box.left + 1, y: box.top + box.height / 2 };
          }
          before += node.data.length;
        }
        return null;
      },
      [line, column],
    );
  const dragCode = async (fromLine, fromColumn, toLine, toColumn) => {
    const start = await pointAt(fromLine, fromColumn);
    const end = await pointAt(toLine, toColumn);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => !window.getSelection().isCollapsed);
  };
  // TALLY with `text` in the place of the code from column 5 of line 8 up to
  // column 5 of line 10.
  const overLines = (text) => {
    const now = TALLY[7].slice(0, 5) + text + TALLY[9].slice(5);
    return tallyWith([[8, 3, ...now.split('\n')]]);
  };
  const steps = [];
  await dragCode(8, 5, 10, 5);
  await page.keyboard.press('Backspace');
  await codeIs(overLines(''));
  steps.push('Backspace');
  await page.keyboard.press(`${mod}+z`);
  await codeIs(TALLY);
  await dragCode(8, 5, 10, 5);
  await page.keyboard.press('Delete');
  await codeIs(overLines(''));
  steps.push('Delete');
  await page.keyboard.press(`${mod}+z`);
  await codeIs(TALLY);
  // What is typed over the code and after it is taken back with one undo.
  await dragCode(8, 5, 10, 5);
  await page.keyboard.type('new');
  await codeIs(overLines('new'));
  steps.push('typing');
  await page.keyboard.press(`${mod}+z`);
  await codeIs(TALLY);
  await dragCode(8, 5, 10, 5);
  await page.keyboard.press('Enter');
  await codeIs(overLines('\n'));
  steps.push('Enter');
  await page.keyboard.press(`${mod}+z`);
  await codeIs(TALLY);
  check(
    (await unsavedTabs()) === 0,
    'Backspace, Delete, a character and Enter change code of several lines that is selected, and one undo brings it back',
    steps.join(),
  );

  // Cut puts the code on the clipboard, and paste puts text in its place.
  await page.evaluate(() => {
    document.addEventListener('copy', (event) => {
      const { clipboardData } = event;
      const set = clipboardData.setData.bind(clipboardData);
      clipboardData.setData = (kind, text) => {
        window.__cutText = text;
        return set(kind, text);
      };
    });
  });
  await dragCode(8, 5, 10, 5);
  await page.keyboard.press(`${mod}+x`);
  await codeIs(overLines(''));
  const cutText = await page.evaluate(() => window.__cutText);
  await page.keyboard.press(`${mod}+z`);
  await codeIs(TALLY);
  await page.evaluate(() => (window.__mockClipboard = 'one\r\ntwo'));
  await dragCode(8, 5, 10, 5);
  await page.keyboard.press(`${mod}+v`);
  await codeIs(overLines('one\ntwo'));
  await page.keyboard.press(`${mod}+z`);
  await codeIs(TALLY);
  const codeThatWasCut = [TALLY[7].slice(5), TALLY[8], TALLY[9].slice(0, 5)];
  check(
    cutText === codeThatWasCut.join('\n') && (await unsavedTabs()) === 0,
    'selected code can be cut, and pasted text takes the place of selected code',
    JSON.stringify(cutText),
  );

  // With all the code selected, the keys change the whole file.
  await clickAt(3, 4);
  await page.keyboard.press(`${mod}+a`);
  await page.keyboard.press('Backspace');
  await codeIs(['']);
  await page.keyboard.type('fresh');
  await codeIs(['fresh']);
  await page.keyboard.press(`${mod}+a`);
  await page.keyboard.type('x');
  await codeIs(['x']);
  await undoAll();
  await codeIs(TALLY);
  check(
    true,
    'with all the code selected, Backspace empties the file, a character replaces it, and undo brings it back',
  );
  await page.keyboard.press('Escape');
  await clickAt(5, 99);

  // Enter after a line that opens a block starts the new line one level
  // deeper, and a closing bracket typed at the start of a line goes back to
  // where the block began. The file is indented with tabs.
  await clickAt(10, 99);
  await page.keyboard.press('Enter');
  await page.keyboard.type('x++');
  await page.keyboard.press('Enter');
  await page.keyboard.type('if x > 0 {');
  await page.keyboard.press('Enter');
  await page.keyboard.type('}');
  await codeIs(tallyWith([[11, 0, '\t\tx++', '\t\tif x > 0 {', '\t\t}']]));
  await undoAll();
  await codeIs(TALLY);
  check(
    (await unsavedTabs()) === 0,
    'Enter indents the new line one level more inside a block, and a closing bracket goes back to where the block began',
  );

  // Only the lines in view and a few around them are in the page. Code that is
  // selected while the view scrolls can begin far outside of them, and the
  // keys still change all of it.
  {
    const LONG = Array.from({ length: 400 }, (_, at) => `x${at + 1} := 0`);
    await page.evaluate(
      (text) => window.__mockSetFile('edit/long2.go', text),
      LONG.join('\n') + '\n',
    );
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill('edit/long2');
    await page.locator('.quick-row', { hasText: 'long2.go' }).first().waitFor();
    await page.keyboard.press('Enter');
    const codeAt = (line) =>
      page.locator(`.source-line[data-line="${line}"] .source-text`);
    const scrollTo = (line) =>
      page
        .locator('.source')
        .evaluate((view, top) => (view.scrollTop = top), (line - 1) * 20);
    await codeAt(5).filter({ hasText: LONG[4] }).waitFor();
    // Drags from the start of line 5, scrolls the view while the button is
    // down, and releases the pointer at the start of a line about 200 lines
    // below. Returns that line.
    const dragFar = async () => {
      await scrollTo(1);
      await codeAt(5).waitFor();
      const start = await codeAt(5).boundingBox();
      const [x, y] = [start.x + 1, start.y + 10];
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 60, { steps: 3 });
      // The view is scrolled as a whole, because how far one turn of the wheel
      // scrolls during a drag differs between the engines. The pointer then
      // moves, so that the end of the selection follows it.
      await page.locator('.source').evaluate((view) => (view.scrollTop = 4000));
      await page.waitForFunction(
        () => document.querySelector('.source').scrollTop === 4000,
      );
      await page.mouse.move(x, y + 66, { steps: 3 });
      await page.waitForTimeout(100);
      const line = await page.evaluate(
        ([x, y]) =>
          Number(
            document.elementFromPoint(x, y).closest('.source-line').dataset
              .line,
          ),
        [x, y + 66],
      );
      await page.mouse.up();
      return line;
    };
    const last = await dragFar();
    await page.keyboard.press('Delete');
    await codeAt(5)
      .filter({ hasText: LONG[last - 1] })
      .waitFor();
    const lastLeft = 400 - (last - 5);
    await scrollTo(400);
    await codeAt(lastLeft).waitFor();
    const isLastLine = (await codeAt(lastLeft + 1).count()) === 0;
    await page.keyboard.press(`${mod}+z`);
    await scrollTo(400);
    await codeAt(400).waitFor();

    // The code is copied as a whole, and is seen to be selected again when the
    // user scrolls back to where the selection began.
    const copiedTo = await dragFar();
    await page.evaluate(() => (window.__cutText = null));
    await page.keyboard.press(`${mod}+c`);
    const copied = await page.evaluate(() => window.__cutText);
    await scrollTo(1);
    await codeAt(5).waitFor();
    await page.waitForFunction(() => {
      const { anchorNode } = window.getSelection();
      const row = anchorNode?.parentElement?.closest('.source-line');
      return row?.dataset.line === '5';
    });
    check(
      last > 150 &&
        isLastLine &&
        copied === LONG.slice(4, copiedTo - 1).join('\n') + '\n',
      'code that is selected while the view scrolls is deleted and copied from where the selection began',
      `${last} ${isLastLine} ${copiedTo} ${copied?.length}`,
    );

    // All the code stays selected while the user scrolls.
    await codeAt(3).click();
    await page.keyboard.press(`${mod}+a`);
    await scrollTo(300);
    await codeAt(300).waitFor();
    await page.waitForTimeout(100);
    const inView = await page.evaluate(() => String(window.getSelection()));
    await page.keyboard.press('Backspace');
    await codeIs(['']);
    await page.keyboard.press(`${mod}+z`);
    await codeAt(1).filter({ hasText: LONG[0] }).waitFor();
    check(
      inView.includes('x300 := 0') && (await unsavedTabs()) === 0,
      'all the code stays selected while the user scrolls, and Backspace removes all of it',
      `${inView.length}`,
    );
    await page.getByRole('button', { name: 'Close long2.go' }).click();
    await openTally();
    await codeIs(TALLY);
    await clickAt(5, 99);
  }

  // What the view shows about a line follows the line. A line is added at
  // the top, so every line of the saved file is one line further down.
  await clickAt(1, 0);
  await page.keyboard.type('// made up');
  await page.keyboard.press('Enter');
  const shifted = tallyWith([[1, 0, '// made up']]);
  await codeIs(shifted);
  // "func tallyOf(orders []int) Tally {" is line 9 now.
  await clickAt(9, 6);
  await page.locator('.source-line[data-line="9"] .source-blame').waitFor();
  await page.locator('.sp-what', { hasText: 'tallyOf' }).waitFor();
  const useTicks = await page
    .locator('.source-tick.use')
    .evaluateAll((ticks) =>
      ticks.map((tick) => tick.getAttribute('aria-label')),
    );
  await page.locator('.sp-switch').click();
  await page.locator('.outline-row.on', { hasText: 'tallyOf' }).waitFor();
  const outlineOn = await page
    .locator('.outline-row.on .outline-name')
    .textContent();
  await page.locator('.sp-switch').click();
  // A line of the saved file is shown as not committed while its text is
  // changed, and has its commit again when it has its saved text again.
  const blameText = async () =>
    (await page.locator('.source-blame').textContent()).trim();
  await clickAt(9, 99);
  await page.keyboard.type('x');
  await clickAt(9, 99);
  await page
    .locator('.source-line[data-line="9"] .source-blame:not(.committed)')
    .waitFor();
  const changedBlame = await blameText();
  await page.keyboard.press('Backspace');
  await clickAt(9, 99);
  await page
    .locator('.source-line[data-line="9"] .source-blame.committed')
    .waitFor();
  const restoredBlame = await blameText();
  // The added line is not a line of the saved file. The core knows
  // nothing about it, and it is shown as not committed.
  await clickAt(1, 4);
  await page
    .locator('.source-line[data-line="1"] .source-blame:not(.committed)')
    .waitFor();
  const addedBlame = await blameText();
  await page.locator('.sp-what').waitFor({ state: 'detached' });
  check(
    changedBlame === 'Not committed yet' &&
      addedBlame === 'Not committed yet' &&
      /^(You|Ada Writer), /.test(restoredBlame),
    'a line that was added or changed and not saved is shown as not committed, and a line that has its saved text again has its commit',
    JSON.stringify({ changedBlame, addedBlame, restoredBlame }),
  );
  // The search counts what is on screen.
  await page.keyboard.press(`${mod}+f`);
  await page.locator('.source-find .input').fill('tally');
  await page.locator('.find-count', { hasText: 'of 8' }).waitFor();
  await clickAt(1, 99);
  const scrolledBeforeTyping = await scrolled();
  await page.keyboard.type(' tally');
  await page.locator('.find-count', { hasText: 'of 9' }).waitFor();
  const scrolledAfterTyping = await scrolled();
  await page.locator('.source-find [aria-label="Close the search"]').click();
  check(
    useTicks.join() === 'Go to the use on line 9' &&
      outlineOn === 'tallyOf' &&
      scrolledAfterTyping === scrolledBeforeTyping,
    'while a file has changes that are not saved, the last change of a line, the uses of a name, the outline and the search are shown for the lines as they are on screen',
    `${useTicks.join()} · ${outlineOn}`,
  );

  // Saving.
  const savedBefore = (await saves()).length;
  const mine = tallyWith([[1, 0, '// made up tally']]);
  await clickAt(1, 99);
  await page.keyboard.press(`${mod}+s`);
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  await page.waitForTimeout(250);
  const afterSave = {
    saves: await saves(),
    code: (await code()).join('\n'),
    button: await saveButton.isDisabled(),
    told: await page.evaluate(() => window.__mockUnsaved),
  };
  await page.keyboard.type('!');
  await page.locator('.file-tab .unsaved').waitFor();
  await saveButton.click();
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  const mineToo = tallyWith([[1, 0, '// made up tally!']]);
  const afterButton = await saves();
  check(
    afterSave.saves.length === savedBefore + 1 &&
      afterSave.saves[savedBefore] === mine.join('\n') + '\n' &&
      afterSave.code === mine.join('\n') &&
      afterSave.button &&
      afterSave.told === false &&
      afterButton[afterButton.length - 1] === mineToo.join('\n') + '\n',
    'Command or Control with S and the Save button write the changed text, and the view keeps showing it',
    JSON.stringify(afterSave.saves.slice(savedBefore)),
  );

  // The file changes on disk.
  const theirs = tallyWith([[2, 1, 'package other']]);
  await announce(theirs);
  await codeIs(theirs);
  const tookDisk = await unsavedTabs();
  await clickAt(1, 99);
  await page.keyboard.type(' mine');
  const mineNow = tallyWith([
    [1, 1, 'package edit mine'],
    [2, 1, 'package other'],
  ]);
  await codeIs(mineNow);
  await announce(TALLY);
  const changedBar = page.locator('.source-changed');
  await changedBar.waitFor();
  const closeTally = () =>
    page
      .locator('.file-tab', { hasText: 'tally.go' })
      .locator('.file-tab-close')
      .click();
  const prompt = page.locator('.dialog.prompt');
  const answer = async (label) => {
    await prompt.getByRole('button', { name: label, exact: true }).click();
    await prompt.waitFor({ state: 'detached' });
  };
  const keptMine = (await code()).join('\n') === mineNow.join('\n');
  // The changes are not saved, neither with the keys nor with "Save" in
  // the question that closing the tab asks.
  const savesBeforeRefusal = (await saves()).length;
  await clickAt(1, 99);
  await page.keyboard.press(`${mod}+s`);
  const refusal = page.locator('.toast.error', { hasText: 'changed on disk' });
  await refusal.first().waitFor();
  const refusalText = await refusal.first().textContent();
  await closeTally();
  await prompt.waitFor();
  await answer('Save');
  await page.waitForTimeout(150);
  const refused = {
    saves: (await saves()).length - savesBeforeRefusal,
    tabs: await page.locator('.file-tab', { hasText: 'tally.go' }).count(),
    unsaved: await unsavedTabs(),
    kept: (await code()).join('\n') === mineNow.join('\n'),
    bar: await changedBar.count(),
  };
  check(
    tookDisk === 0 &&
      keptMine &&
      /tally\.go changed on disk, so your changes were not saved/.test(
        refusalText,
      ) &&
      refused.saves === 0 &&
      refused.tabs === 1 &&
      refused.unsaved === 1 &&
      refused.kept &&
      refused.bar === 1,
    'a file that changed on disk is shown as it is on disk when nothing was unsaved, and otherwise the changes stay on screen and are not saved',
    JSON.stringify({ tookDisk, keptMine, refusalText, refused }),
  );
  // The bar can be hidden, and a save that is not made shows it again.
  await changedBar.getByRole('button', { name: 'Hide this notice' }).click();
  await changedBar.waitFor({ state: 'detached' });
  const stillUnsaved = await unsavedTabs();
  await clickAt(1, 99);
  await page.keyboard.press(`${mod}+s`);
  await changedBar.waitFor();
  check(
    stillUnsaved === 1 && (await saves()).length === savesBeforeRefusal,
    'the bar about the change on disk can be hidden, and a save that is not made shows it again',
  );
  // The button of the bar asks before it drops the changes.
  const loadButton = changedBar.getByRole('button', { name: 'Load from disk' });
  await loadButton.click();
  await prompt.waitFor();
  const loadAsked = await prompt.textContent();
  await answer('Cancel');
  const keptAfterCancel = (await code()).join('\n') === mineNow.join('\n');
  await loadButton.click();
  await prompt.waitFor();
  await answer('Load from disk');
  await codeIs(TALLY);
  await page.waitForTimeout(150);
  check(
    /Load the file from disk\?/.test(loadAsked) &&
      /Your changes to tally\.go that are not saved are lost/.test(loadAsked) &&
      keptAfterCancel &&
      (await unsavedTabs()) === 0 &&
      (await changedBar.count()) === 0,
    '"Load from disk" asks first, then drops the changes and shows the file as it is on disk',
    loadAsked,
  );
  // Closing the tab without saving and opening the file again shows the
  // file as it is on disk too.
  await clickAt(1, 99);
  await page.keyboard.type('!');
  await announce(theirs);
  await changedBar.waitFor();
  await closeTally();
  await prompt.waitFor();
  await answer('Do not save');
  await page
    .locator('.file-tab', { hasText: 'tally.go' })
    .waitFor({ state: 'detached' });
  await openTally();
  await codeIs(theirs);
  const reopened = {
    unsaved: await unsavedTabs(),
    bar: await changedBar.count(),
  };
  await announce(TALLY);
  await codeIs(TALLY);
  check(
    reopened.unsaved === 0 && reopened.bar === 0,
    'closing the tab without saving and opening the file again shows the file as it is on disk',
    JSON.stringify(reopened),
  );

  // The core can read the file just before a save writes it, and answer
  // after the save. The view then reads the file again, and does not take
  // the text from before the save for a change another program made. Here
  // the answer of the read is late, and the file is saved when the read
  // was made.
  await clickAt(5, 99);
  await page.keyboard.type(' // a');
  await page.keyboard.press(`${mod}+s`);
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  await page.waitForTimeout(200);
  await page.keyboard.type('b');
  await page.locator('.file-tab .unsaved').waitFor();
  await page.evaluate(() => {
    window.__mockReadDelay = 15;
    const arm = () =>
      (window.__mockOnRead = (path) =>
        path.endsWith('tally.go')
          ? document.querySelector('.toolbar .save-tab').click()
          : arm());
    arm();
  });
  await announce();
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  await page.waitForTimeout(250);
  await page.evaluate(() => {
    window.__mockReadDelay = 0;
    window.__mockOnRead = null;
  });
  const savedLate = tallyWith([[5, 1, '\tcount int // ab']]);
  const afterLateRead = (await code()).join('\n') === savedLate.join('\n');
  // The changes can still be taken back, so the view kept them.
  await page.keyboard.press(`${mod}+z`);
  await page.locator('.file-tab .unsaved').waitFor();
  const undoneLine = (await code())[4];
  await undoAll();
  await page.keyboard.press(`${mod}+s`);
  await page.waitForTimeout(150);
  await announce(TALLY);
  await codeIs(TALLY);
  check(
    afterLateRead && undoneLine === '\tcount int // a',
    'a read of the file that a save ran during does not replace the text and the changes of the view',
    `${afterLateRead} ${JSON.stringify(undoneLine)}`,
  );

  // Changes that are not saved stay while another file is on screen.
  await clickAt(5, 99);
  await page.keyboard.type(' // kept');
  const keptText = tallyWith([[5, 1, '\tcount int // kept']]);
  await codeIs(keptText);
  await page.locator('.file-tab', { hasText: 'long.go' }).click();
  await page.locator('.file-tab.on', { hasText: 'long.go' }).waitFor();
  // `long.go` is scrolled as it was left. `tally.go` has fewer than 20
  // lines, so a line with a number from 20 on is a line of `long.go`.
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.source-line')].some(
      (line) => Number(line.dataset.line) >= 20,
    ),
  );
  const markedElsewhere = await unsavedTabs();
  await page.locator('.file-tab', { hasText: 'tally.go' }).click();
  await page.locator('.file-tab.on', { hasText: 'tally.go' }).waitFor();
  await codeIs(keptText);
  check(
    markedElsewhere === 1,
    'changes that are not saved are kept while another file is on screen',
  );

  // Closing the tab asks.
  const savesBeforeClose = (await saves()).length;
  await closeTally();
  await page.locator('.dialog.prompt').waitFor();
  const closeAsked = await page.locator('.dialog.prompt h2').textContent();
  await page.keyboard.press('Escape');
  await page.locator('.dialog.prompt').waitFor({ state: 'detached' });
  const stillOpen = await page
    .locator('.file-tab', { hasText: 'tally.go' })
    .count();
  await closeTally();
  await page.getByRole('button', { name: 'Do not save', exact: true }).click();
  await page
    .locator('.file-tab', { hasText: 'tally.go' })
    .waitFor({ state: 'detached' });
  const droppedSaves = (await saves()).length;
  await openTally();
  await codeIs(TALLY);
  await clickAt(5, 99);
  await page.keyboard.type(' // kept');
  await codeIs(keptText);
  await closeTally();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page
    .locator('.file-tab', { hasText: 'tally.go' })
    .waitFor({ state: 'detached' });
  const closedSaves = await saves();
  check(
    closeAsked === 'Save the changes to tally.go?' &&
      stillOpen === 1 &&
      droppedSaves === savesBeforeClose &&
      closedSaves.length === savesBeforeClose + 1 &&
      closedSaves[closedSaves.length - 1] === keptText.join('\n') + '\n',
    'closing the tab of a file with changes that are not saved asks whether to save them, to drop them or to keep the tab',
    `${closeAsked} ${stillOpen} ${droppedSaves - savesBeforeClose} ${closedSaves.length - savesBeforeClose}`,
  );

  // Ending the app asks too.
  await openTally();
  await codeIs(keptText);
  await clickAt(1, 99);
  await page.keyboard.type('!');
  await page.locator('.file-tab .unsaved').waitFor();
  const toldUnsaved = await page.evaluate(() => window.__mockUnsaved);
  await page.evaluate(() => window.__mockQuit());
  await page.locator('.dialog.prompt').waitFor();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.locator('.dialog.prompt').waitFor({ state: 'detached' });
  const quitAfterCancel = await page.evaluate(() => window.__mockQuitted ?? 0);
  await page.evaluate(() => window.__mockQuit());
  await page.getByRole('button', { name: 'Do not save', exact: true }).click();
  await page.waitForFunction(() => window.__mockQuitted === 1);
  check(
    toldUnsaved === true &&
      quitAfterCancel === 0 &&
      (await page.evaluate(() => window.__mockUnsaved)) === false,
    'closing the window with changes that are not saved asks about them before the app ends',
    `${toldUnsaved} ${quitAfterCancel}`,
  );

  // The app asks again while the question is on screen, as it does when
  // the user closes the window and then quits. No second question is
  // shown, and the app is told that the changes must be kept. The app can
  // also give the sentence that says what happens to the changes.
  await openTally();
  await codeIs(keptText);
  await clickAt(1, 99);
  await page.keyboard.type('!');
  await page.locator('.file-tab .unsaved').waitFor();
  const keptBefore = await page.evaluate(() => window.__mockKept ?? 0);
  await page.evaluate(() => {
    window.__mockQuit('Another window ends the app.');
    window.__mockQuit();
  });
  await page.locator('.dialog.prompt').waitFor();
  await page.waitForFunction(
    (before) => (window.__mockKept ?? 0) === before + 1,
    keptBefore,
  );
  const askedTwice = {
    dialogs: await page.locator('.dialog.prompt').count(),
    text: await page.locator('.dialog.prompt').textContent(),
  };
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.locator('.dialog.prompt').waitFor({ state: 'detached' });
  await page.waitForFunction(
    (before) => (window.__mockKept ?? 0) === before + 2,
    keptBefore,
  );
  check(
    askedTwice.dialogs === 1 &&
      /Another window ends the app\./.test(askedTwice.text) &&
      (await page.evaluate(() => window.__mockQuitted)) === 1 &&
      (await page.locator('.file-tab .unsaved').count()) === 1,
    'a second question about the same changes is not shown, and Cancel tells the app to keep the window',
    JSON.stringify(askedTwice),
  );
  await page.evaluate(() => window.__mockQuit());
  await page.getByRole('button', { name: 'Do not save', exact: true }).click();
  await page.waitForFunction(() => window.__mockQuitted === 2);

  // A file whose text is not exactly what is on disk cannot be changed.
  await codeIs(keptText);
  await page.evaluate((path) => {
    window.__mockNotEditable = { [path]: true };
    window.__mockEditFile(path);
  }, EDITED);
  await page.waitForTimeout(250);
  await clickAt(5, 99);
  await page.keyboard.type('zz');
  await page.waitForTimeout(150);
  check(
    (await code()).join('\n') === keptText.join('\n') &&
      (await page.locator('.source-field').count()) === 0 &&
      (await unsavedTabs()) === 0,
    'a file that was read with bytes that are not text cannot be changed',
  );
  await closeTally();
  await page
    .locator('.file-tab', { hasText: 'tally.go' })
    .waitFor({ state: 'detached' });
  await page.evaluate((path) => {
    delete window.__mockNotEditable;
    window.__mockDeleteFile(path);
  }, EDITED);
  await openLong();

  // A jump to a line goes to that line while the caret is in the code,
  // with and without the Vim keys. The jumps are further than the view is
  // high, and the lines of the jump before stay in the page.
  const inView = (line) =>
    page.evaluate((line) => {
      const view = document.querySelector('.source').getBoundingClientRect();
      const row = document.querySelector(`.source-line[data-line="${line}"]`);
      if (!row) return false;
      const box = row.getBoundingClientRect();
      return box.top >= view.top && box.bottom <= view.bottom;
    }, line);
  const goTo = async (line) => {
    await page.keyboard.press(`${mod}+l`);
    await page.locator('.dialog.quick .input').waitFor();
    await page.keyboard.type(String(line));
    await page.keyboard.press('Enter');
    await page.locator('.dialog.quick').waitFor({ state: 'detached' });
    await page.locator(`.source-line.ref[data-line="${line}"]`).waitFor();
    await page.waitForTimeout(150);
    return inView(line);
  };
  await clickAt(3, 0);
  await page.locator('.source-field').waitFor();
  const typingJumps = [await goTo(300), await goTo(250), await goTo(305)];
  await setVimKeys(true);
  const vimJumps = [await goTo(300), await goTo(250)];
  await type(['3', '0', '5', 'Shift+G']);
  await page.waitForTimeout(150);
  vimJumps.push(await inView(305));
  await type(['i']);
  await page.locator('.source-field').waitFor();
  const insertJumps = [await goTo(250), await goTo(300)];
  await page.keyboard.press('Escape');
  await setVimKeys(false);
  check(
    [...typingJumps, ...vimJumps, ...insertJumps].every(Boolean) &&
      (await unsavedTabs()) === 0,
    'a jump to a line shows that line while the caret is in the code, with and without the Vim keys',
    JSON.stringify({ typingJumps, vimJumps, insertJumps }),
  );

  // A file that starts with a byte order mark, has the line endings of
  // Windows and has no line break at its end is saved in that form. Two
  // files with the same text are changed, one without the Vim keys and
  // one with them.
  const windowsText = [
    '﻿package edit',
    '',
    'func one() int {',
    '\treturn 1',
    '}',
  ].join('\r\n');
  const openWindows = async (name) => {
    await page.evaluate(
      ([path, text]) => window.__mockSetFile(path, text),
      [`edit/${name}.go`, windowsText],
    );
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill(`edit/${name}`);
    await page
      .locator('.quick-row', { hasText: `${name}.go` })
      .first()
      .waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: `${name}.go` }).waitFor();
    await page.locator('.source-line[data-line="5"]').waitFor();
  };
  const lastSave = async () => {
    const all = await saves();
    return all[all.length - 1];
  };
  await openWindows('windows');
  await clickAt(1, 99);
  await page.keyboard.type(' // top');
  await clickAt(4, 99);
  await page.keyboard.type(' + 1');
  await codeIs([
    'package edit // top',
    '',
    'func one() int {',
    '\treturn 1 + 1',
    '}',
  ]);
  await page.keyboard.press(`${mod}+s`);
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  const typedForm = await lastSave();

  await setVimKeys(true);
  await openWindows('windows-vim');
  // `x` on the first and on the last character of the first line, and
  // text added at the end of line 4.
  await type(['g', 'g', 'x', '$', 'x', '3', 'j', 'Shift+A']);
  await page.locator('.source-field').waitFor();
  await page.keyboard.type(' + 1');
  await page.keyboard.press('Escape');
  await codeIs(['ackage edi', '', 'func one() int {', '\treturn 1 + 1', '}']);
  await command('w');
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  const vimForm = await lastSave();
  await setVimKeys(false);
  check(
    typedForm ===
      '﻿package edit // top\r\n\r\nfunc one() int {\r\n\treturn 1 + 1\r\n}' &&
      vimForm === '﻿ackage edi\r\n\r\nfunc one() int {\r\n\treturn 1 + 1\r\n}',
    'a file with a byte order mark, the line endings of Windows and no line break at its end is saved in the same form',
    JSON.stringify({ typedForm, vimForm }),
  );
  for (const name of ['windows-vim', 'windows']) {
    await page
      .locator('.file-tab', { hasText: `${name}.go` })
      .locator('.file-tab-close')
      .click();
    await page.evaluate(
      (path) => window.__mockDeleteFile(path),
      `edit/${name}.go`,
    );
  }

  // Opens the section "Source code" of the Settings dialog, runs `act`
  // with the dialog, and closes the dialog.
  const inSourceSettings = async (act) => {
    await page.keyboard.press(`${mod}+,`);
    const dialog = page.locator('.dialog.settings');
    await dialog.getByRole('tab', { name: 'Source code', exact: true }).click();
    await act(dialog);
    await page.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });
  };
  // Picks the choice `label` of the setting with the title `title`.
  const pick = (title, label) =>
    inSourceSettings(async (dialog) => {
      const button = dialog
        .locator('.field', { hasText: title })
        .getByRole('button', { name: label, exact: true });
      await button.click();
      await dialog
        .locator('.field', { hasText: title })
        .locator('.btn.on', { hasText: label })
        .waitFor();
    });
  const detectIndent = (on) =>
    inSourceSettings(async (dialog) => {
      const box = dialog
        .locator('label.check', { hasText: 'Use the indentation of the file' })
        .getByRole('checkbox');
      if (on) await box.check();
      else await box.uncheck();
      await page.waitForFunction(
        (wanted) => window.__mockSettings().detectIndent === wanted,
        on,
      );
    });
  // Makes the file `edit/<name>.go` with the text `text` and shows it.
  const openMade = async (name, text) => {
    await page.evaluate(
      ([path, text]) => window.__mockSetFile(path, text),
      [`edit/${name}.go`, text],
    );
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill(`edit/${name}`);
    await page
      .locator('.quick-row', { hasText: `${name}.go` })
      .first()
      .waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: `${name}.go` }).waitFor();
    await page.locator('.source-line[data-line="1"]').waitFor();
  };
  const closeMade = async (name) => {
    await page
      .locator('.file-tab', { hasText: `${name}.go` })
      .locator('.file-tab-close')
      .click();
    await page
      .locator('.file-tab', { hasText: `${name}.go` })
      .waitFor({ state: 'detached' });
    await page.evaluate(
      (path) => window.__mockDeleteFile(path),
      `edit/${name}.go`,
    );
  };
  // Makes a file with the text `text`, types "!" at the end of its first
  // line, saves it, and returns the text that was written.
  let made = 0;
  const savedFrom = async (text) => {
    const name = `ending${++made}`;
    await openMade(name, text);
    await clickAt(1, 99);
    await page.keyboard.type('!');
    await page.locator('.file-tab .unsaved').waitFor();
    await page.keyboard.press(`${mod}+s`);
    await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
    const written = await lastSave();
    await closeMade(name);
    return written;
  };

  // The line ending of a saved file. Two of the three line breaks of
  // `mixed` are the ones of Windows.
  const mixed = 'one\r\ntwo\r\nthree\nfour';
  const endings = {};
  // "As git is set up", and git says nothing.
  endings.most = await savedFrom(mixed);
  await page.evaluate(() => (window.__mockGitLineEnding = 'lf'));
  endings.git = await savedFrom(mixed);
  endings.gitOnOwn = await savedFrom('one\r\ntwo\r\n');
  await page.evaluate(() => (window.__mockGitLineEnding = 'crlf'));
  endings.gitOnNone = await savedFrom('one');
  await pick('Line endings', 'LF');
  endings.lf = await savedFrom(mixed);
  await pick('Line endings', 'CRLF');
  await page.evaluate(() => (window.__mockGitLineEnding = 'lf'));
  endings.crlf = await savedFrom('one\ntwo\r\nthree\nfour\n');
  endings.crlfOnOwn = await savedFrom('one\ntwo\n');
  await pick('Line endings', 'As git is set up');
  await page.evaluate(() => delete window.__mockGitLineEnding);
  check(
    endings.most === 'one!\r\ntwo\r\nthree\r\nfour' &&
      endings.git === 'one!\ntwo\nthree\nfour' &&
      endings.gitOnOwn === 'one!\r\ntwo\r\n' &&
      endings.gitOnNone === 'one!' &&
      endings.lf === 'one!\ntwo\nthree\nfour' &&
      endings.crlf === 'one!\r\ntwo\r\nthree\r\nfour\r\n' &&
      endings.crlfOnOwn === 'one!\ntwo\n',
    'a file with both kinds of line ending is saved with the one the setting says or git is set up for, and a file with one kind keeps it',
    JSON.stringify(endings),
  );

  // Trailing whitespace. With the setting on, a save first removes the
  // spaces and tabs at the end of every line, also of the lines the user
  // did not change. One undo brings them back.
  const trimOnSave = (on) =>
    inSourceSettings(async (dialog) => {
      const box = dialog
        .locator('label.check', { hasText: 'Trim trailing whitespace on save' })
        .getByRole('checkbox');
      if (on) await box.check();
      else await box.uncheck();
      await page.waitForFunction(
        (wanted) => window.__mockSettings().trimTrailingWhitespace === wanted,
        on,
      );
    });
  const spaced = 'one  \n\ttwo\t \nthree\n   \nfive \n';
  const firstLine = () =>
    page.locator('.source-line[data-line="1"] .source-text').textContent();
  const trim = { off: await savedFrom(spaced) };
  await trimOnSave(true);
  await openMade('trim', spaced);
  await clickAt(1, 99);
  await page.keyboard.type('! ');
  await page.locator('.file-tab .unsaved').waitFor();
  await page.keyboard.press(`${mod}+s`);
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  trim.on = await lastSave();
  trim.shown = await firstLine();
  await page.keyboard.press(`${mod}+z`);
  await page.locator('.file-tab .unsaved').waitFor();
  trim.undone = await firstLine();
  await page.keyboard.press(`${mod}+s`);
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  // The caret was in the characters that were removed, so it is at the end
  // of the line now.
  await page.keyboard.type('x');
  await page.locator('.file-tab .unsaved').waitFor();
  trim.typed = await firstLine();
  await page.keyboard.press(`${mod}+s`);
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  await closeMade('trim');
  await trimOnSave(false);
  check(
    trim.off === 'one  !\n\ttwo\t \nthree\n   \nfive \n' &&
      trim.on === 'one  !\n\ttwo\nthree\n\nfive\n' &&
      trim.shown === 'one  !' &&
      trim.undone === 'one  ! ' &&
      trim.typed === 'one  !x',
    'with its setting on, a save removes the spaces and tabs at the end of every line, and undo brings them back',
    JSON.stringify(trim),
  );

  // What the Tab key puts in at the start of a line. `flat` has no
  // indented line, and `tabbed` is indented with tab characters.
  const tabbed = ['package edit', '', 'func one() int {', '\treturn 1', '}'];
  const tabs = {};
  const tabAt = async (line) => {
    await clickAt(line, 0);
    await page.keyboard.press('Tab');
    return (await code())[line - 1];
  };
  await pick('Tab size', '2');
  await openMade('flat', 'one\ntwo\n');
  tabs.setting = await tabAt(2);
  await page.keyboard.press(`${mod}+s`);
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  await closeMade('flat');
  await openMade('tabbed', tabbed.join('\n') + '\n');
  tabs.ofFile = await tabAt(2);
  await detectIndent(false);
  tabs.notDetected = await tabAt(2);
  await pick('Indent with', 'Tabs');
  tabs.tabs = await tabAt(2);
  await detectIndent(true);
  await pick('Indent with', 'Spaces');
  // How many characters wide the tab at the start of line 4 is drawn. The
  // width of one character is a sixth of the width of the word "return",
  // because an engine can round the width of a single character to whole
  // pixels.
  const tabCells = () =>
    page.evaluate(() => {
      const holder = document.querySelector(
        '.source-line[data-line="4"] .source-text',
      );
      const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
      const widthOf = (wanted) => {
        walker.currentNode = holder;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const at = node.data.indexOf(wanted);
          if (at < 0) continue;
          const range = new Range();
          range.setStart(node, at);
          range.setEnd(node, at + wanted.length);
          return range.getBoundingClientRect().width;
        }
        return 0;
      };
      return Math.round(widthOf('\t') / (widthOf('return') / 6));
    });
  tabs.drawn2 = await tabCells();
  await pick('Tab size', '8');
  tabs.drawn8 = await tabCells();
  await pick('Tab size', '4');
  tabs.drawn4 = await tabCells();
  check(
    tabs.setting === '  two' &&
      tabs.ofFile === '\t' &&
      tabs.notDetected === '  \t' &&
      tabs.tabs === '\t  \t',
    'the Tab key puts in the indentation of the file, and what the settings say for a file without indentation or with the detection off',
    JSON.stringify(tabs),
  );
  check(
    tabs.drawn2 === 2 && tabs.drawn8 === 8 && tabs.drawn4 === 4,
    'a tab character is drawn as wide as the setting for the tab size says',
    JSON.stringify(tabs),
  );

  // An update of the app while `tabbed.go` has changes that are not
  // saved. The update that is offered ends the app when it is installed,
  // as the installer on Windows does.
  await page.evaluate(() => {
    window.__mockRelaunched = false;
    window.__mockInstalled = false;
    window.__mockUpdate = {
      version: '0.3.0',
      notes: 'Made up.',
      installEndsApp: true,
    };
  });
  await page.keyboard.press(`${mod}+,`);
  const settings = page.locator('.dialog.settings');
  await settings.getByRole('tab', { name: 'Updates', exact: true }).click();
  await settings.getByRole('button', { name: 'Check for updates' }).click();
  await settings.getByText('Version 0.3.0 is available.').waitFor();
  await page.getByRole('button', { name: 'Done' }).click();
  await settings.waitFor({ state: 'detached' });
  const notice = page.locator('.titlebar .update');
  const updating = {};
  await notice.getByRole('button', { name: 'Update to 0.3.0' }).click();
  await prompt.waitFor();
  updating.installAsks = await prompt.textContent();
  await answer('Cancel');
  await notice.getByRole('button', { name: 'Update to 0.3.0' }).waitFor();
  updating.installedAfterCancel = await page.evaluate(
    () => window.__mockInstalled,
  );
  // Another window of the app has changes too, and its user answers
  // "Cancel" there. The update is not installed.
  await page.evaluate(() => {
    window.__mockOthersKeep = true;
    window.__mockOthersAsked = [];
  });
  await notice.getByRole('button', { name: 'Update to 0.3.0' }).click();
  await prompt.waitFor();
  await answer('Do not save');
  await notice.getByRole('button', { name: 'Update to 0.3.0' }).waitFor();
  updating.installedWhileOtherKeeps = await page.evaluate(
    () => window.__mockInstalled,
  );
  updating.othersAsked = await page.evaluate(() => window.__mockOthersAsked);
  await page.evaluate(() => (window.__mockOthersKeep = false));
  await notice.getByRole('button', { name: 'Update to 0.3.0' }).click();
  await prompt.waitFor();
  await answer('Do not save');
  await notice.getByRole('button', { name: 'Restart to update' }).waitFor();
  updating.installed = await page.evaluate(() => window.__mockInstalled);
  await notice.getByRole('button', { name: 'Restart to update' }).click();
  await prompt.waitFor();
  updating.restartAsks = await prompt.textContent();
  await answer('Cancel');
  updating.relaunchedAfterCancel = await page.evaluate(
    () => window.__mockRelaunched,
  );
  await notice.getByRole('button', { name: 'Restart to update' }).click();
  await prompt.waitFor();
  await answer('Do not save');
  await page.waitForFunction(() => window.__mockRelaunched === true);
  updating.unsavedKept = await unsavedTabs();
  check(
    /Save the changes to tabbed\.go\?/.test(updating.installAsks) &&
      /closes to install the update/.test(updating.installAsks) &&
      updating.installedAfterCancel === false &&
      updating.installedWhileOtherKeeps === false &&
      updating.othersAsked.length === 1 &&
      /closes to install the update/.test(updating.othersAsked[0]) &&
      updating.installed === true &&
      /restarts to use the update/.test(updating.restartAsks) &&
      updating.relaunchedAfterCancel === false &&
      updating.unsavedKept === 1,
    'an update asks about changes that are not saved before the step that ends the app, in this window and in the other windows, and does not go on when the answer is Cancel in any of them',
    JSON.stringify(updating),
  );
  await notice.getByRole('button', { name: 'Hide the update notice' }).click();
  await page.evaluate(() => delete window.__mockUpdate);

  // Switching to another branch while `tabbed.go` has changes that are
  // not saved. The user is asked first. "Cancel" does not switch, and "Do
  // not save" switches and keeps the changes in the editor.
  const switching = {};
  const switchTo = async (name) => {
    await page
      .locator('.branch-log .log-row', { hasText: name })
      .click({ button: 'right' });
    await page
      .locator('.menu .menu-item', { hasText: 'Switch to the branch' })
      .click();
  };
  await page.evaluate(() => (window.__mockSwitches = []));
  await page.getByRole('tab', { name: 'Branches', exact: true }).click();
  await page.locator('.branch-log .log-row').nth(1).waitFor();
  await switchTo('batch-limit');
  await prompt.waitFor();
  switching.asks = await prompt.textContent();
  await answer('Cancel');
  switching.afterCancel = await page.evaluate(() => window.__mockSwitches);
  await switchTo('batch-limit');
  await prompt.waitFor();
  await answer('Do not save');
  await page
    .locator('.toast', { hasText: 'Switched to batch-limit' })
    .waitFor();
  switching.afterDrop = await page.evaluate(() => window.__mockSwitches);
  switching.unsavedKept = await unsavedTabs();
  check(
    /Save the changes to tabbed\.go\?/.test(switching.asks) &&
      /Switching to batch-limit changes files on disk/.test(switching.asks) &&
      /stay in the editor/.test(switching.asks) &&
      switching.afterCancel.length === 0 &&
      switching.afterDrop.join() === 'refs/heads/batch-limit' &&
      switching.unsavedKept === 1,
    'switching to a branch asks about changes that are not saved, does not switch on Cancel, and keeps the changes in the editor on "Do not save"',
    JSON.stringify(switching),
  );
  await page.evaluate(() => {
    delete window.__mockGitBranch;
    delete window.__mockSwitches;
    window.dispatchEvent(new Event('focus'));
  });
  await page.getByRole('tab', { name: 'Files', exact: true }).click();
  await page.keyboard.press(`${mod}+s`);
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  await closeMade('tabbed');

  // ---- formatting a file
  {
    // The mock has stand-ins for the formatter programs (see
    // ui/src/lib/ipc/mock-format.ts): `gofmt` for Go, which cannot format a
    // part of a file, and `ruff` and `black` for Python, which can. A
    // stand-in removes the spaces at the end of a line and puts spaces
    // around `=` and `:=`, and in a Go file it turns every two spaces at
    // the start of a line into a tab. A text with `@@` makes it fail.
    const UNFORMATTED = [
      'package edit',
      '',
      'func total() int {',
      '  x:=1',
      '  y:=2   ',
      '  return x',
      '}',
    ];
    const FORMATTED = [
      'func total() int {',
      '\tx := 1',
      '\ty := 2',
      '\treturn x',
    ];
    // The text of the lines 3 to 6 of the file on screen.
    const bodyNow = async () =>
      (await page.locator('.source-line .source-text').allTextContents()).slice(
        2,
        6,
      );
    const bodyIs = (wanted) =>
      page.waitForFunction(
        (wanted) =>
          [...document.querySelectorAll('.source-line .source-text')]
            .slice(2, 6)
            .map((line) => line.textContent)
            .join('\n') === wanted.join('\n'),
        wanted,
      );
    const formatKeys = async () => {
      await page.keyboard.press(`${mod}+k`);
      await page.keyboard.press(`${mod}+f`);
    };
    const formatAsks = () => page.evaluate(() => window.__mockFormat ?? []);
    const toast = (words) => page.locator('.toast', { hasText: words });
    // Selects the code of the lines `from` to `to` of the file on screen.
    const selectLines = (from, to) =>
      page.evaluate(
        ([from, to]) => {
          const holder = (line) =>
            document.querySelector(
              `.source-line[data-line="${line}"] .source-text`,
            );
          const range = new Range();
          range.setStart(holder(from), 0);
          range.setEnd(holder(to), holder(to).childNodes.length);
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        },
        [from, to],
      );
    // Does `act` in the Formatters section of the settings.
    const inFormatterSettings = async (act) => {
      await page.keyboard.press(`${mod}+,`);
      const dialog = page.locator('.dialog.settings');
      await dialog
        .getByRole('tab', { name: 'Formatters', exact: true })
        .click();
      const result = await act(dialog);
      await page.getByRole('button', { name: 'Done' }).click();
      await dialog.waitFor({ state: 'detached' });
      return result;
    };

    await openMade('unformatted', UNFORMATTED.join('\n') + '\n');
    await clickAt(1, 99);
    await page.keyboard.type(' // a');
    await page.keyboard.press(`${mod}+s`);
    await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
    check(
      (await lastSave()) ===
        ['package edit // a', ...UNFORMATTED.slice(1)].join('\n') + '\n' &&
        (await formatAsks()).length === 0,
      'a save does not format the file while "Format on save" is off for its language, which it is at first',
      JSON.stringify({ saved: await lastSave(), asks: await formatAsks() }),
    );

    // Command with K, then Command with F.
    await formatKeys();
    await bodyIs(FORMATTED);
    const keyed = {
      unsaved: await unsavedTabs(),
      searchOpen: await page.locator('.source-find-holder').count(),
      asks: await formatAsks(),
    };
    await page.keyboard.press(`${mod}+z`);
    await bodyIs(UNFORMATTED.slice(2, 6));
    check(
      keyed.unsaved === 1 &&
        keyed.searchOpen === 0 &&
        keyed.asks.length === 1 &&
        keyed.asks[0].lines === null &&
        (await unsavedTabs()) === 0,
      'Command with K and then with F formats the whole file when nothing is selected, does not save it and does not open the search, and one undo takes the formatting back',
      JSON.stringify(keyed),
    );
    // The undo shows the text of line 4 at once, in one colour. Its final
    // colours arrive a moment later and replace the content of the line,
    // which removes a selection made by `selectLines`. Only the final
    // colours have a `tk-operator` element, for the `:=`, so the test waits
    // for that element before it selects the line.
    await page
      .locator('.source-line[data-line="4"] .source-text .tk-operator')
      .first()
      .waitFor();
    await selectLines(4, 4);
    await formatKeys();
    await toast('gofmt cannot format a selection').waitFor();
    const wholeAsk = (await formatAsks()).pop();
    check(
      JSON.stringify(await bodyNow()) === JSON.stringify(FORMATTED) &&
        wholeAsk.lines.first === 4 &&
        wholeAsk.lines.last === 4,
      'with lines selected, a formatter that cannot format a part of a file formats the whole file, and the user is told so',
      JSON.stringify({ body: await bodyNow(), wholeAsk }),
    );
    await page.keyboard.press(`${mod}+z`);
    await bodyIs(UNFORMATTED.slice(2, 6));

    // The Formatters section of the settings.
    const formatterRows = await inFormatterSettings(async (dialog) => {
      const rows = await dialog.locator('.agent').allInnerTexts();
      await page.screenshot({
        path: path.join(out, `${engineName}-12r-formatters.png`),
      });
      await dialog
        .locator('.agent', { hasText: 'Go' })
        .getByLabel('Format on save')
        .check();
      await dialog
        .getByLabel('Formatter for Python', { exact: true })
        .selectOption('black');
      return rows.map((row) => row.replace(/\s+/g, ' ').trim());
    });
    check(
      formatterRows.length === 6 &&
        formatterRows[0] === 'C and C++ Not installed' &&
        formatterRows[2] === 'Go gofmt · gofmt 1.0.0 (mock) Format on save ⓘ' &&
        /^Python .*ruff · ruff 1\.0\.0 \(mock\) Format on save ⓘ$/.test(
          formatterRows[4],
        ) &&
        formatterRows[5] === 'Svelte Not installed',
      'the Formatters section lists every family of languages with its installed formatter and a switch "Format on save", or says that none is installed',
      JSON.stringify(formatterRows),
    );

    // A save with "Format on save" on.
    await clickAt(1, 99);
    await page.keyboard.type(' b');
    await page.keyboard.press(`${mod}+s`);
    await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
    check(
      (await lastSave()) ===
        ['package edit // a b', '', ...FORMATTED, '}'].join('\n') + '\n' &&
        JSON.stringify(await bodyNow()) === JSON.stringify(FORMATTED),
      'with "Format on save" on for its language, Command with S formats the file and then saves it',
      JSON.stringify({ saved: await lastSave(), body: await bodyNow() }),
    );

    // A formatter that fails.
    await clickAt(2, 99);
    await page.keyboard.type('@@  ');
    await page.keyboard.press(`${mod}+s`);
    await toast('unformatted.go was saved without formatting').waitFor();
    await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
    const failedSave = {
      saved: await lastSave(),
      toast: await toast('was saved without formatting').textContent(),
    };
    await clickAt(1, 99);
    await page.keyboard.type('  ');
    const beforeKeys = await page
      .locator('.source-line .source-text')
      .allTextContents();
    await formatKeys();
    await page
      .locator('.toast', {
        hasText: /^gofmt: edit\/unformatted\.go:2:1: expected declaration/,
      })
      .waitFor();
    const afterKeys = await page
      .locator('.source-line .source-text')
      .allTextContents();
    check(
      failedSave.saved ===
        ['package edit // a b', '@@  ', ...FORMATTED, '}'].join('\n') + '\n' &&
        /gofmt: edit\/unformatted\.go:2:1: expected declaration/.test(
          failedSave.toast,
        ) &&
        JSON.stringify(afterKeys) === JSON.stringify(beforeKeys),
      'when the formatter fails, a save writes the file as it is and says why it was not formatted, and Command with K and then with F says why and changes nothing',
      JSON.stringify({
        failedSave,
        same: afterKeys.join() === beforeKeys.join(),
      }),
    );
    await page.keyboard.press(`${mod}+s`);
    await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
    await closeMade('unformatted');

    // A formatter that can format a part of a file, and the formatter the
    // user picked for a language that has two.
    await page.evaluate(
      (text) => window.__mockSetFile('edit/shape.py', text),
      ['def total():', '    x=1', '    y=2', '    z=3', '    return x'].join(
        '\n',
      ) + '\n',
    );
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill('edit/shape');
    await page.locator('.quick-row', { hasText: 'shape.py' }).first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: 'shape.py' }).waitFor();
    await page.locator('.source-line[data-line="1"]').waitFor();
    // The file is shown as plain text first, and its colours are added a
    // moment later. Adding them replaces the content of each line. A
    // selection made before that would end at the start of line 4, so the
    // test waits until line 4 has its colours.
    await page
      .locator('.source-line[data-line="4"] .source-text [class*="tk-"]')
      .first()
      .waitFor();
    await clickAt(1, 99);
    await selectLines(3, 4);
    await formatKeys();
    await page.waitForFunction(
      () =>
        document.querySelector('.source-line[data-line="3"] .source-text')
          ?.textContent === '    y = 2',
    );
    const partAsk = (await formatAsks()).pop();
    const partBody = await page
      .locator('.source-line .source-text')
      .allTextContents();
    check(
      JSON.stringify(partBody) ===
        JSON.stringify([
          'def total():',
          '    x=1',
          '    y = 2',
          '    z = 3',
          '    return x',
        ]) &&
        partAsk.formatter === 'black' &&
        partAsk.lines.first === 3 &&
        partAsk.lines.last === 4,
      'with lines selected, a formatter that can format a part of a file formats only those lines, and it is the formatter picked in the settings',
      JSON.stringify({ partBody, partAsk }),
    );
    await page.keyboard.press(`${mod}+z`);
    await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
    await page
      .locator('.file-tab', { hasText: 'shape.py' })
      .locator('.file-tab-close')
      .click();
    await page
      .locator('.file-tab', { hasText: 'shape.py' })
      .waitFor({ state: 'detached' });
    await page.evaluate(() => window.__mockDeleteFile('edit/shape.py'));
    // The settings as they were.
    await inFormatterSettings(async (dialog) => {
      await dialog
        .locator('.agent', { hasText: 'Go' })
        .getByLabel('Format on save')
        .uncheck();
      await dialog
        .getByLabel('Formatter for Python', { exact: true })
        .selectOption('ruff');
    });
  }

  // ---- the language server of a file
  // The mock has a stand-in for the language server of Go (see
  // ui/src/lib/ipc/mock-lsp.ts). The word `nope` is an error for it, the
  // word `unusedThing` a warning, and a line that ends with `=` an error
  // at the end of that line.
  const METER = [
    'package edit',
    '',
    '// Meter counts what passes.',
    'type Meter struct {',
    '\tcount int',
    '}',
    '',
    'func read(meter Meter) int {',
    '\treturn nope + meter.count',
    '}',
    '',
    'func report() {',
    '\tunusedThing := 1',
    '}',
  ];
  const METER_PATH = 'edit/tachy.go';
  // The text of every place the mark `name` is drawn at, with the line
  // each is on, in the order of the lines.
  const markedIs = (name, wanted) =>
    page.waitForFunction(
      ([name, wanted]) => {
        const highlight = CSS.highlights.get(name);
        const found = [...(highlight ?? [])]
          .map((range) => ({
            text: range.toString(),
            line: Number(
              range.startContainer.parentElement.closest('.source-line')
                ?.dataset.line,
            ),
          }))
          .sort((a, b) => a.line - b.line);
        return JSON.stringify(found) === wanted;
      },
      [name, JSON.stringify(wanted)],
    );
  // The middle of the word `word` on line `line`, in pixels of the window.
  const wordPoint = (line, word) =>
    page.evaluate(
      ([line, word]) => {
        const holder = document.querySelector(
          `.source-line[data-line="${line}"] .source-text`,
        );
        const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const at = node.data.indexOf(word);
          if (at < 0) continue;
          const range = new Range();
          range.setStart(node, at);
          range.setEnd(node, at + word.length);
          const box = range.getBoundingClientRect();
          return {
            x: box.left + box.width / 2,
            y: box.top + box.height / 2,
            bottom: box.bottom,
          };
        }
        return null;
      },
      [line, word],
    );
  // Waits until the stand-in has the text `lines` of the file.
  const serverHas = (lines) =>
    page.waitForFunction(
      ([path, text]) => window.__mockLspText(path) === text,
      [METER_PATH, lines.join('\n') + '\n'],
    );
  const listIs = (wanted) =>
    page.waitForFunction(
      (wanted) =>
        [...document.querySelectorAll('.completion-item .completion-label')]
          .map((label) => label.textContent)
          .join(',') === wanted,
      wanted.join(','),
    );
  const noList = () =>
    page.locator('.completion-list').waitFor({ state: 'detached' });
  const markedEntry = () =>
    page.locator('.completion-item.on .completion-label').textContent();

  await page.evaluate(() => delete window.__mockLsp);
  await openMade('tachy', METER.join('\n') + '\n');
  await markedIs('lsp-error', [{ text: 'nope', line: 9 }]);
  await markedIs('lsp-warning', [{ text: 'unusedThing', line: 13 }]);
  const levelTicks = () =>
    page
      .locator('.source-tick.level')
      .evaluateAll((ticks) =>
        ticks.map((tick) => tick.getAttribute('aria-label')),
      );
  const openedTexts = await page.evaluate(
    (path) =>
      window.__mockLsp.opened
        .filter((one) => one.path === path)
        .map((one) => one.text),
    METER_PATH,
  );
  const firstTicks = await levelTicks();
  check(
    openedTexts.length === 1 &&
      openedTexts[0] === METER.join('\n') + '\n' &&
      firstTicks.join('|') ===
        'Go to the error on line 9|Go to the warning on line 13',
    'a file that has a language server is told to it once, and its errors and warnings are underlined in the code and have ticks at the right edge',
    JSON.stringify({ opened: openedTexts.length, firstTicks }),
  );
  await shot('12s-lsp-marks');

  // The card under the pointer.
  const nope = await wordPoint(9, 'nope');
  await page.mouse.move(nope.x, nope.y, { steps: 3 });
  await page.locator('.lsp-card').waitFor();
  const errorCard = {
    text: await page.locator('.lsp-card').innerText(),
    box: await page.locator('.lsp-card').boundingBox(),
  };
  check(
    /undefined: nope/.test(errorCard.text) &&
      /compiler \(UndeclaredName\)/.test(errorCard.text) &&
      Math.abs(errorCard.box.y - nope.bottom) < 2,
    'the pointer resting on an error opens a card under it with what the server says and who found it',
    JSON.stringify(errorCard),
  );
  await shot('12s-lsp-error-card');
  const meterUse = await wordPoint(9, 'meter');
  await page.mouse.move(meterUse.x, meterUse.y, { steps: 3 });
  await page
    .locator('.lsp-card-code', { hasText: 'func read(meter Meter) int' })
    .waitFor();
  const typeCard = {
    marks: await page.locator('.lsp-card-mark').count(),
    box: await page.locator('.lsp-card').boundingBox(),
  };
  await page.mouse.move(
    typeCard.box.x + 20,
    typeCard.box.y + typeCard.box.height / 2,
    { steps: 4 },
  );
  await page.waitForTimeout(450);
  typeCard.staysUnderPointer = await page.locator('.lsp-card').count();
  await shot('12s-lsp-type-card');
  // A place in the view that has no code.
  await page.mouse.move(typeCard.box.x + 700, nope.y + 300, { steps: 4 });
  await page.locator('.lsp-card').waitFor({ state: 'detached' });
  check(
    typeCard.marks === 0 && typeCard.staysUnderPointer === 1,
    'the pointer resting on a name opens a card with what the server says about the name, which stays while the pointer is on it and closes when the pointer leaves',
    JSON.stringify(typeCard),
  );
  // The parts of the card, in their order, each as its kind and its text.
  // `colours` are the kinds of the coloured pieces of the code in it.
  const cardParts = () =>
    page.locator('.lsp-card').evaluate((card) => ({
      parts: [...card.children].map((part) => [
        part.className,
        part.textContent,
      ]),
      colours: [...card.querySelectorAll('.lsp-card-code [class^="tk-"]')].map(
        (piece) => `${piece.className}:${piece.textContent}`,
      ),
    }));
  // The stand-in answers for `Meter` with the line that defines it as a
  // block of Go code, the comment above that line, and a link to a page
  // of pkg.go.dev, with a line of dashes in front of each of the two.
  const meterType = await wordPoint(8, 'Meter');
  await page.mouse.move(meterType.x, meterType.y, { steps: 3 });
  await page.locator('.lsp-card-code .tk-keyword').waitFor();
  const docCard = await cardParts();
  check(
    JSON.stringify(docCard.parts) ===
      JSON.stringify([
        ['lsp-card-code', 'type Meter struct'],
        ['lsp-card-rule', ''],
        ['lsp-card-text', 'Meter counts what passes.'],
        ['lsp-card-rule', ''],
        ['lsp-card-text', '`edit.Meter` on pkg.go.dev'],
      ]) &&
      docCard.colours.includes('tk-type:Meter') &&
      docCard.colours.includes('tk-keyword:struct'),
    'the card shows the code of the server in the colours of the source view, then a line where the server put one, then the documentation as text',
    JSON.stringify(docCard),
  );
  await shot('12s-lsp-doc-card');
  // The link of the card. The mock opens no browser and keeps the address
  // it was asked to open in `window.__mockOpenedAddress`.
  const cardLink = page.locator('.lsp-card-link');
  const linkWords = await cardLink.textContent();
  const linkTip = await cardLink.getAttribute('title');
  await cardLink.click();
  const openedAddress = await page.evaluate(() => window.__mockOpenedAddress);
  check(
    linkWords === '`edit.Meter` on pkg.go.dev' &&
      linkTip === 'https://pkg.go.dev/example.com/edit#Meter' &&
      openedAddress === linkTip &&
      (await page.locator('.lsp-card').count()) === 1,
    'a link in the card has its address as its tooltip, and a click on it asks for that address to be opened in the browser and leaves the card open',
    JSON.stringify({ linkWords, linkTip, openedAddress }),
  );
  // No line of the file defines `return`, so the stand-in answers for it
  // with the word alone, on one line and not in a block of code.
  const bareWord = await wordPoint(9, 'return');
  await page.mouse.move(bareWord.x, bareWord.y, { steps: 3 });
  await page.locator('.lsp-card-code .tk-keyword').waitFor();
  const bareCard = await cardParts();
  check(
    JSON.stringify(bareCard.parts) ===
      JSON.stringify([['lsp-card-code', 'return']]) &&
      bareCard.colours.join() === 'tk-keyword:return',
    'an answer of the server that is one line of text and not a block of code is drawn as code in the colours of the language of the file',
    JSON.stringify(bareCard),
  );
  await page.mouse.move(typeCard.box.x + 700, nope.y + 300, { steps: 4 });
  await page.locator('.lsp-card').waitFor({ state: 'detached' });

  // A change of the text: the marks move with their lines at once, and
  // the server is told the lines that changed.
  await clickAt(1, 0);
  await page.keyboard.type('// top');
  await page.keyboard.press('Enter');
  const withTop = ['// top', ...METER];
  await codeIs(withTop);
  await markedIs('lsp-error', [{ text: 'nope', line: 10 }]);
  await markedIs('lsp-warning', [{ text: 'unusedThing', line: 14 }]);
  await serverHas(withTop);
  const changesSent = await page.evaluate(
    (path) =>
      window.__mockLsp.changes
        .filter((one) => one.path === path)
        .map((one) => one.changes.map((change) => change.line)),
    METER_PATH,
  );
  check(
    changesSent.length > 0 &&
      changesSent.flat().every((line) => line !== null) &&
      (await levelTicks()).join('|') ===
        'Go to the error on line 10|Go to the warning on line 14',
    'a line typed above an error moves the mark and the tick with the line, and the server is told the lines that changed and not the whole text',
    JSON.stringify(changesSent),
  );

  // A name is looked up at its place on screen while the file has
  // changes that are not saved, and a place the server gives is shown as
  // a place of the saved file.
  await page.evaluate(() => (window.__mockNavServer = true));
  await clickAt(9, 6);
  await page.locator('.symbol-panel h3', { hasText: 'read' }).waitFor();
  await page
    .locator('.symbol-basis', { hasText: 'Found by the language server' })
    .waitFor();
  const byServer = {
    shown: await page.evaluate(() => window.__mockNavShown),
    definition: await page
      .locator('.symbol-panel .nav-row .nav-where')
      .first()
      .textContent(),
  };
  await page.evaluate(() => (window.__mockNavServer = false));
  await page.keyboard.press('Escape');
  await page.locator('.symbol-panel').waitFor({ state: 'detached' });
  check(
    byServer.shown?.line === 9 && /tachy\.go:8\b/.test(byServer.definition),
    'a name is asked of the language server at its line on screen, the panel says that the server found it, and the definition is listed at its line of the saved file',
    JSON.stringify(byServer),
  );

  // The error is corrected: its mark and its tick go away.
  await clickAt(10, 12);
  for (let n = 0; n < 4; n++) await page.keyboard.press('Backspace');
  await page.keyboard.type('zero');
  const fixed = withTop.slice();
  fixed[9] = '\treturn zero + meter.count';
  await codeIs(fixed);
  await page.waitForFunction(() => !CSS.highlights.has('lsp-error'));
  await serverHas(fixed);
  check(
    (await levelTicks()).join('|') === 'Go to the warning on line 14',
    'an error that is corrected loses its mark and its tick',
    (await levelTicks()).join('|'),
  );

  // An error about something that is missing covers no character. It is
  // drawn under the last character of its line.
  await clickAt(14, 99);
  await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  fixed[13] = '\tunusedThing :=';
  await codeIs(fixed);
  await markedIs('lsp-error', [{ text: '=', line: 14 }]);
  check(
    true,
    'an error at the end of a line is drawn under its last character',
  );

  // What can be typed: the list opens while a name is typed.
  await page.keyboard.type(' me');
  await listIs(['meter', 'Meter']);
  const list = { first: await markedEntry() };
  const listBox = await page.locator('.completion-list').boundingBox();
  const typedBox = await wordPoint(14, 'me');
  list.under = Math.abs(listBox.y - typedBox.bottom) < 2;
  list.focus = await page.evaluate(
    () => document.activeElement === document.querySelector('.source-field'),
  );
  await shot('12s-lsp-completion');
  await page.keyboard.press('ArrowDown');
  list.second = await markedEntry();
  await page.keyboard.press('ArrowDown');
  list.around = await markedEntry();
  await page.keyboard.press('Enter');
  await noList();
  fixed[13] = '\tunusedThing := meter';
  await codeIs(fixed);
  check(
    list.first === 'meter' &&
      list.under &&
      list.focus &&
      list.second === 'Meter' &&
      list.around === 'meter',
    'typing a name opens a list of what fits under the name, the arrow keys go through it while the keyboard stays in the code, and Enter puts the marked entry in',
    JSON.stringify(list),
  );

  // After a dot the list has the members, and it follows what is typed.
  await page.keyboard.type('.');
  await listIs(['Flush', 'Submit', 'Validate']);
  await page.keyboard.type('Su');
  await listIs(['Submit']);
  await page.keyboard.press('Tab');
  await noList();
  fixed[13] = '\tunusedThing := meter.Submit';
  await codeIs(fixed);
  await page.keyboard.press(`${mod}+z`);
  fixed[13] = '\tunusedThing := meter.Su';
  await codeIs(fixed);
  const afterUndo = await page.locator('.completion-list').count();
  // Escape closes the list and the user goes on typing.
  await page.keyboard.type('b');
  await listIs(['Submit']);
  await page.keyboard.press('Escape');
  await noList();
  const stillTyping = await page.locator('.source-field').count();
  // The marked entry is what is typed already: Enter starts a new line.
  for (let n = 0; n < 3; n++) await page.keyboard.press('Backspace');
  await page.keyboard.type('Flush');
  await listIs(['Flush']);
  await page.keyboard.press('Enter');
  await noList();
  fixed.splice(13, 1, '\tunusedThing := meter.Flush', '\t');
  await codeIs(fixed);
  await serverHas(fixed);
  check(
    afterUndo === 0 && stillTyping === 1,
    'the list opens after a dot and follows the letters, Tab puts the entry in as one step of undo, Escape closes the list, and Enter starts a new line when the marked entry is typed already',
    JSON.stringify({ afterUndo, stillTyping }),
  );

  // With the Vim keys the list is for the insert mode, and Escape closes
  // it and leaves the insert mode.
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  fixed.splice(14, 1);
  await codeIs(fixed);
  await setVimKeys(true);
  await type(['Shift+A']);
  await page.locator('.source-field').waitFor();
  await page.keyboard.type(' + me');
  await listIs(['meter', 'Meter']);
  await page.keyboard.press('Escape');
  await noList();
  await page.locator('.source-field').waitFor({ state: 'detached' });
  await type(['u']);
  await codeIs(fixed);
  await setVimKeys(false);
  check(
    true,
    'with the Vim keys the list opens in the insert mode, and Escape closes it and goes back to the normal mode',
  );

  // Settings lists the servers.
  await page.keyboard.press(`${mod}+,`);
  await page
    .locator('.dialog.settings')
    .getByRole('tab', { name: 'Language servers', exact: true })
    .click();
  const serverRows = await page
    .locator('.dialog.settings .pane .agent')
    .evaluateAll((rows) =>
      rows.map((row) => row.textContent.replace(/\s+/g, ' ').trim()),
    );
  const serverNote = await page
    .locator('.dialog.settings .server-note')
    .last()
    .textContent();
  await shot('12s-lsp-settings');
  await page.getByRole('button', { name: 'Done' }).click();
  await page.locator('.dialog.settings').waitFor({ state: 'detached' });
  check(
    serverRows.length === 6 &&
      serverRows.some((row) => /^Go gopls · .*v0\.25\.0 Running/.test(row)) &&
      serverRows.some((row) => /^Rust Not installed$/.test(row)) &&
      serverRows.some((row) => /^Svelte Not installed$/.test(row)) &&
      /does not install language servers/.test(serverNote),
    'Settings lists the language server of each language with its version and its state, and says that servers are installed by the user',
    JSON.stringify(serverRows),
  );

  // Saving tells the server, and so does closing the file.
  await page.keyboard.press(`${mod}+s`);
  await page.locator('.file-tab .unsaved').waitFor({ state: 'detached' });
  await page.waitForFunction(
    (path) => window.__mockLsp.saved.includes(path),
    METER_PATH,
  );
  await serverHas(fixed);
  await closeMade('tachy');
  await page.waitForFunction(
    (path) => window.__mockLsp.closed.includes(path),
    METER_PATH,
  );
  check(
    true,
    'the server is told when the file is saved and when it is closed',
  );

  // The names in the file tree of files with errors or warnings. The colours
  // are read with what the row says about the file.
  const treeRow = (name) =>
    page.locator(`.tree .row[data-path="edit/${name}.go"]`);
  const nameIn = (name) =>
    treeRow(name).evaluate((element) => {
      const colourOf = (variable) => {
        const probe = document.createElement('span');
        probe.style.color = `var(${variable})`;
        document.body.append(probe);
        const colour = getComputedStyle(probe).color;
        probe.remove();
        return colour;
      };
      const { problem, git } = element.dataset;
      const colour = getComputedStyle(element.querySelector('.name')).color;
      const letter = element.querySelector('.git-letter');
      return {
        problem: problem ?? null,
        coloured: colour === colourOf(`--problem-${problem}`),
        title: element.title,
        letterOfGit:
          !!letter &&
          getComputedStyle(letter).color === colourOf(`--git-${git}`),
      };
    });
  const problemIs = (name, problem) => {
    let wanted = ':not([data-problem])';
    if (problem) wanted = `[data-problem="${problem}"]`;
    return page
      .locator(`.tree .row[data-path="edit/${name}.go"]${wanted}`)
      .waitFor();
  };
  // The tree learns of the two files as of any other, from a report of the
  // folder they were added to.
  const FAULTY = 'package edit\n\nvar a = nope\nvar unusedThing = 1\n';
  const CAREFUL = 'package edit\n\nvar unusedThing = 1\n';
  await page.evaluate((text) => {
    window.__mockSetFile('edit/faulty.go', text);
    window.__mockEditFile('go.mod');
  }, FAULTY);
  const editFolder = page.locator('.tree .row[data-path="edit"]');
  await editFolder.waitFor();
  if ((await editFolder.getAttribute('aria-expanded')) === 'false')
    await editFolder.click();
  await page.evaluate((text) => {
    window.__mockSetFile('edit/careful.go', text);
    window.__mockEditFile('edit/careful.go');
  }, CAREFUL);
  await treeRow('careful').waitFor();

  await openMade('faulty', FAULTY);
  await problemIs('faulty', 'error');
  await openMade('careful', CAREFUL);
  await problemIs('careful', 'warning');
  const faulty = await nameIn('faulty');
  const careful = await nameIn('careful');
  check(
    faulty.problem === 'error' &&
      faulty.coloured &&
      /Has errors/.test(faulty.title) &&
      careful.coloured &&
      /Has warnings/.test(careful.title),
    'the file tree colours the name of a file with errors or warnings, also when another file is on screen',
    JSON.stringify({ faulty, careful }),
  );

  // The name shows the error and the letter shows what git says.
  await page.evaluate(() => {
    window.__mockGitStatus = [{ path: 'edit/faulty.go', status: 'modified' }];
    window.__mockEditFile('go.mod');
  });
  await treeRow('faulty').locator('.git-letter').waitFor();
  const both = await nameIn('faulty');
  await shot('12s-lsp-tree');
  check(
    both.problem === 'error' && both.coloured && both.letterOfGit,
    'a changed file with errors has the colour of the errors, and its letter the colour of git',
    JSON.stringify(both),
  );
  await page.evaluate(() => {
    window.__mockGitStatus = [];
    window.__mockEditFile('go.mod');
  });
  await treeRow('faulty').locator('.git-letter').waitFor({ state: 'detached' });

  // A file that is not on screen keeps its colour until it is shown again.
  await page.evaluate(() =>
    window.__mockSetFile('edit/faulty.go', 'package edit\n\nvar a = 1\n'),
  );
  const stale = await nameIn('faulty');
  await page.locator('.file-tab', { hasText: 'faulty.go' }).click();
  await problemIs('faulty', null);
  await page
    .locator('.file-tab', { hasText: 'careful.go' })
    .locator('.file-tab-close')
    .click();
  await problemIs('careful', null);
  check(
    stale.problem === 'error',
    'the colour goes away when the file is shown again without errors, and when its tab is closed',
    JSON.stringify(stale),
  );
  await closeMade('faulty');
  await page.evaluate(() => {
    window.__mockDeleteFile('edit/careful.go');
    window.__mockEditFile('edit/careful.go');
  });
  await treeRow('careful').waitFor({ state: 'detached' });
  await editFolder.click();
  await page
    .locator('.tree .row[data-path="edit"][aria-expanded="false"]')
    .waitFor();

  await openLong();
}

// ---- the source view shows the text of a file before its colours
{
  // Records what the source view holds each time the page changes:
  // "reading" for the note "Reading…", "plain" for lines without colours,
  // "coloured" for lines with colours, and "empty" for neither.
  await page.evaluate(() => {
    window.__sourceLog = [];
    const held = () =>
      document.querySelector('.source-line')
        ? document.querySelector('.source-line [class^="tk-"]')
          ? 'coloured'
          : 'plain'
        : document.querySelector('.source-note')?.textContent === 'Reading…'
          ? 'reading'
          : 'empty';
    let state = held();
    new MutationObserver(() => {
      const now = held();
      if (now !== state) window.__sourceLog.push((state = now));
    }).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
  // What the source view held since the log was last read, without the
  // moments it was empty.
  const seen = async () =>
    (await page.evaluate(() => window.__sourceLog.splice(0))).filter(
      (state) => state !== 'empty',
    );
  // True when the source view held no lines without colours and no note.
  const onlyColoured = (states) =>
    states.every((state) => state === 'coloured');
  const goText = (first) =>
    [
      first,
      ...Array.from(
        { length: 600 },
        (_, i) => `func pebble${i}() int { return ${i} }`,
      ),
    ].join('\n');
  const firstLine = (text) =>
    page.locator('.source-line[data-line="1"]', { hasText: text });
  await page.evaluate(
    (text) => window.__mockSetFile('nav/pebbles.go', text),
    goText('package pebbles'),
  );
  const openPebbles = async () => {
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill('nav/pebbles');
    await page.locator('.quick-row').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.file-tab.on', { hasText: 'pebbles.go' }).waitFor();
  };

  await seen();
  await openPebbles();
  await page.locator('.source-line .tk-keyword').first().waitFor();
  const opened = await seen();
  check(
    JSON.stringify(opened) === JSON.stringify(['plain', 'coloured']),
    'a file that is shown for the first time has its text on screen before its colours',
    JSON.stringify(opened),
  );

  // The view is at line 500, so that coming back can be seen to scroll
  // there again.
  await page.keyboard.press(`${mod}+KeyL`);
  await page.locator('.dialog.quick .input').fill(':500');
  await page.keyboard.press('Enter');
  await page.locator('.source-line.ref[data-line="500"]').waitFor();
  await page.keyboard.press('Alt+KeyV');
  await page.locator('.source-line').first().waitFor({ state: 'detached' });
  await seen();
  await page.keyboard.press('Alt+KeyV');
  await page.locator('.source-line.ref[data-line="500"]').waitFor();
  const back = await seen();
  check(
    onlyColoured(back) &&
      (await page.locator('.source-line .tk-keyword').count()) > 0,
    'coming back to the source shows the coloured lines at once, at the line it was on',
    JSON.stringify(back),
  );

  // The file changes while another tab is on screen, and nothing reports
  // the change. The source view reads the file when it shows it again.
  await page.keyboard.press('Alt+KeyV');
  await page.locator('.source-line').first().waitFor({ state: 'detached' });
  await page.evaluate(
    (text) => window.__mockSetFile('nav/pebbles.go', text),
    goText('package gravel'),
  );
  await page.keyboard.press('Alt+KeyV');
  await page.locator('.source-line').first().waitFor();
  await page.evaluate(() => {
    document.querySelector('.source').scrollTop = 0;
  });
  await firstLine('package gravel').waitFor();
  check(
    (await firstLine('package gravel').locator('.tk-keyword').count()) === 1,
    'a file that changed since it was shown is read again and shows its new text',
  );

  // Another file and back, in the Source tab all the time.
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('nav/long');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.file-tab.on', { hasText: 'long.go' }).waitFor();
  await page.locator('.source-line .tk-comment').first().waitFor();
  await seen();
  await openPebbles();
  await page.locator('.source-line').first().waitFor();
  await page.evaluate(() => {
    document.querySelector('.source').scrollTop = 0;
  });
  await firstLine('package gravel').waitFor();
  const again = await seen();
  check(
    onlyColoured(again) &&
      (await firstLine('package gravel').locator('.tk-keyword').count()) === 1,
    'going to a file that was shown before shows its coloured lines at once',
    JSON.stringify(again),
  );
}

// ---- pictures, and files shown rendered
// An image file is shown as its picture. An SVG file and an HTML file are
// text, and the Preview command of the file tree and the Preview button of
// the toolbar show them rendered.
{
  await page.evaluate(() => {
    window.__mockSetFile('art/dot.png', 'not text');
    window.__mockSetFile(
      'art/logo.svg',
      '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="teal"/></svg>',
    );
    window.__mockSetFile(
      'art/page.html',
      '<!doctype html><h1>Orders</h1><p>A page of the shop.</p>',
    );
    window.__mockSetFile(
      'art/guide.md',
      [
        '# Guide',
        '',
        'Read the [manual](https://example.com/manual) first.',
        '',
        '![The logo](logo.svg)',
        '',
        '- [x] one',
        '- [ ] two',
        '',
        '```go',
        'func main() {}',
        '```',
      ].join('\n'),
    );
    // The stand-in backend lists the root folder again when it is told that
    // a file there changed. That is how the new folder gets its row.
    window.__mockEditFile('go.mod');
  });
  await row('art').waitFor();
  const open = async (name) => {
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill(name);
    await page.locator('.quick-row').first().waitFor();
    await page.keyboard.press('Enter');
    await page
      .locator('.file-tab.on', { hasText: name.split('/').pop() })
      .waitFor();
  };
  await open('art/dot.png');
  await page.locator('.preview-about', { hasText: 'px' }).waitFor();
  check(
    (await page.locator('.preview-about').innerText()).trim() ===
      '2 × 1 px · 70 B' &&
      (await page.locator('.source').count()) === 0 &&
      (await page.locator('.preview-tab').isDisabled()),
    'an image file is shown as its picture, with its size in pixels and in bytes',
    await page.locator('.preview-about').innerText(),
  );
  await shot('12f-picture');

  // An SVG file opens as text. The Preview button shows the picture and
  // shows the text again.
  await open('art/logo.svg');
  await page.locator('.source-line').first().waitFor();
  // Where each button of the toolbar is, from "Visuals" to Source, and
  // which of them are disabled.
  const toolbarButtons = () =>
    page.locator('.toolbar .tabs .tab').evaluateAll((buttons) =>
      buttons.map((button) => ({
        name: button.getAttribute('aria-label') ?? button.textContent.trim(),
        left: Math.round(button.getBoundingClientRect().left),
        disabled: button.disabled,
      })),
    );
  const disabledOf = (buttons) =>
    buttons
      .filter((button) => button.disabled)
      .map((button) => button.name)
      .join(', ');
  const placesOf = (buttons) => buttons.map((button) => button.left).join(',');
  const withText = await toolbarButtons();
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.locator('.preview-about', { hasText: '40 × 20 px' }).waitFor();
  const withPicture = await toolbarButtons();
  check(
    (await page.locator('.source').count()) === 0 &&
      (await page.locator('.bookmarks-tab').isDisabled()),
    'the Preview button shows an SVG file as the picture it describes',
  );
  check(
    withText.length === 9 &&
      disabledOf(withText) === 'Save the changes of this file' &&
      placesOf(withPicture) === placesOf(withText) &&
      disabledOf(withPicture) ===
        'Save the changes of this file, Discuss this file, Bookmarks of this file, Treat this file as a log, Spaces, tabs and line endings',
    'the toolbar has the same buttons in the same places while a file is shown rendered, and the ones that need the text are disabled',
    JSON.stringify({ withText, withPicture }),
  );
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.locator('.source-line').first().waitFor();
  check(
    (await page.locator('.preview').count()) === 0,
    'the same button shows the text of the file again',
  );

  // The Preview command of the file tree opens an HTML file as a page, in a
  // frame that may do nothing.
  await row('page.html').click({ button: 'right' });
  check(
    (await page.locator('.menu-item').allTextContents())
      .map((label) => label.trim())
      .includes('Preview'),
    'the menu of a file that can be shown rendered has a Preview command',
    (await page.locator('.menu-item').allTextContents()).join('|'),
  );
  await page.locator('.menu-item', { hasText: 'Preview' }).click();
  const framed = page.locator('.preview-frame');
  await framed.waitFor();
  check(
    (await framed.getAttribute('sandbox')) === '' &&
      (await framed.getAttribute('srcdoc')).includes('<h1>Orders</h1>') &&
      (await page.locator('.file-tab.on .name').textContent()) === 'page.html',
    'the Preview command opens an HTML file as a page, in a frame that runs no scripts',
    await framed.getAttribute('sandbox'),
  );
  const heading = page.frameLocator('.preview-frame').locator('h1');
  await heading.waitFor({ timeout: 5000 });
  check(
    (await heading.textContent()) === 'Orders',
    'the page of the HTML file is laid out in the frame',
  );
  await shot('12g-page');

  // A Markdown file opens as text, and the Preview button shows it as a
  // document in the colours of the app. The picture it names is a file of
  // the workspace, so it is shown. The link keeps its address as a tooltip
  // and cannot be followed.
  await open('art/guide.md');
  await page.locator('.source-line').first().waitFor();
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const rendered = page.frameLocator('.preview-frame');
  await rendered.locator('h1').waitFor({ timeout: 5000 });
  const guide = await rendered.locator('body').evaluate((body) => ({
    title: body.querySelector('h1').textContent,
    picture: body.querySelector('img').getAttribute('src').slice(0, 19),
    link: body.querySelector('a').getAttribute('href'),
    tip: body.querySelector('a').getAttribute('title'),
    boxes: body.querySelectorAll('input[type=checkbox]').length,
    code: body.querySelector('pre code').textContent.trim(),
    ground: getComputedStyle(body.ownerDocument.documentElement)
      .backgroundColor,
  }));
  const ground = await page.evaluate(
    () => getComputedStyle(document.querySelector('.preview')).backgroundColor,
  );
  check(
    guide.title === 'Guide' &&
      guide.picture === 'data:image/svg+xml;' &&
      guide.link === null &&
      guide.tip === 'https://example.com/manual' &&
      guide.boxes === 2 &&
      guide.code === 'func main() {}' &&
      (await page.locator('.preview-frame').getAttribute('sandbox')) === '',
    'the Preview button shows a Markdown file as a document, with its picture from the workspace',
    JSON.stringify(guide),
  );
  check(
    guide.ground === ground,
    'the Markdown document has the ground of the app',
    `${guide.ground} / ${ground}`,
  );
  await shot('12h-markdown');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.locator('.source-line').first().waitFor();
}

// ---- what git says about the files, in the file tree
// The stand-in backend reports the changes the test gives it, and is asked
// again when a file changes on disk and when the window comes to the front.
{
  const git = (name) =>
    row(name).evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.color = `var(--git-${element.dataset.git})`;
      document.body.append(probe);
      const wanted = getComputedStyle(probe).color;
      probe.remove();
      const name = element.querySelector('.name');
      const letter = element.querySelector('.git-letter');
      return {
        status: element.dataset.git ?? null,
        letter: letter?.textContent ?? null,
        coloured:
          getComputedStyle(name).color === wanted &&
          (!letter || getComputedStyle(letter).color === wanted),
        title: element.getAttribute('title'),
      };
    });
  const plain = await git('guide.md');
  check(
    plain.status === null && plain.letter === null,
    'a file without a change has no git mark',
    JSON.stringify(plain),
  );
  await page.evaluate(() => {
    window.__mockGitStatus = [
      { path: 'art/logo.svg', status: 'modified' },
      { path: 'art/guide.md', status: 'untracked' },
      { path: 'art/page.html', status: 'conflicted' },
      { path: 'art/dot.png', status: 'added' },
      { path: 'internal/orders/gone.go', status: 'deleted' },
    ];
    window.__mockEditFile('go.mod');
  });
  await page.locator('.row[data-git="modified"]').first().waitFor();
  const marks = {
    logo: await git('logo.svg'),
    guide: await git('guide.md'),
    page: await git('page.html'),
    dot: await git('dot.png'),
    art: await git('art'),
    internal: await git('internal'),
  };
  check(
    marks.logo.letter === 'M' &&
      marks.guide.letter === 'U' &&
      marks.page.letter === '!' &&
      marks.dot.letter === 'A' &&
      Object.values(marks).every((mark) => mark.coloured) &&
      marks.logo.title === 'art/logo.svg · Modified',
    'a changed file has the letter and the colour of its git status',
    JSON.stringify(marks),
  );
  check(
    marks.art.status === 'conflicted' &&
      marks.art.letter === null &&
      marks.art.title.includes('Has files with a conflict') &&
      marks.internal.status === 'deleted',
    'a folder has the colour of the changes inside it, and no letter',
    JSON.stringify([marks.art, marks.internal]),
  );
  await shot('12i-git');

  // Git tracks nothing in a folder: every row inside it is untracked. The
  // window coming to the front asks git again.
  await page.evaluate(() => {
    window.__mockGitStatus = [{ path: 'art/', status: 'untracked' }];
    window.dispatchEvent(new Event('focus'));
  });
  await page.locator('.row[data-git="untracked"]').first().waitFor();
  await page.waitForFunction(
    () => document.querySelectorAll('.row[data-git="conflicted"]').length === 0,
  );
  const inside = [
    await git('art'),
    await git('logo.svg'),
    await git('dot.png'),
  ];
  check(
    inside.every((mark) => mark.status === 'untracked' && mark.coloured) &&
      inside[0].letter === null &&
      inside[1].letter === 'U' &&
      (await git('internal')).status === null,
    'everything inside a folder that git does not track is untracked',
    JSON.stringify(inside),
  );
  await page.evaluate(() => {
    window.__mockGitStatus = [];
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForFunction(
    () => document.querySelectorAll('.row[data-git]').length === 0,
  );
  check(
    (await page.locator('.git-letter').count()) === 0,
    'the marks go when git reports no changes',
  );
}

// ---- the changes of a file, walked from what is not committed
// The stand-in backend gives `diffs/price.go` three commits and a change
// that is not committed. The Changes button of the toolbar shows one change
// at a time, compared with the version before it.
{
  await page.evaluate(() => {
    // The file after each commit. Each version is the one before with one
    // edit, so every change has a known number of lines.
    const first = ['package price', ''];
    for (let i = 1; i <= 60; i++) first.push(`const Step${i} = ${i}`);
    const second = [...first];
    second[4] = 'const Step3 = 300';
    const third = [...second];
    third.splice(50, 0, 'const Extra = 1', 'const More = 2');
    const now = [...third];
    now[10] = 'const Step9 = 900';
    now.splice(20, 1);
    const text = (lines) => lines.join('\n') + '\n';
    window.__mockSetFile('diffs/price.go', text(now));
    const day = 86_400;
    const at = Math.floor(Date.now() / 1000);
    window.__mockGitHistory = {
      'diffs/price.go': {
        pending: true,
        commits: [
          {
            commit: 'c3'.padEnd(40, '0'),
            author: 'Bo Reader',
            time: at - 2 * day,
            summary: 'Add two prices',
            text: text(third),
          },
          {
            commit: 'c2'.padEnd(40, '0'),
            author: 'Ada Writer',
            time: at - 5 * day,
            summary: 'Raise the third step',
            text: text(second),
          },
          {
            commit: 'c1'.padEnd(40, '0'),
            author: 'Ada Writer',
            time: at - 9 * day,
            summary: 'Add the prices',
            text: text(first),
          },
        ],
      },
    };
    window.__mockGitStatus = [{ path: 'diffs/price.go', status: 'modified' }];
    window.__mockEditFile('go.mod');
  });
  await row('diffs').waitFor();
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('diffs/price.go');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.file-tab.on', { hasText: 'price.go' }).waitFor();
  await page.locator('.tab.source-tab').click();
  await page.locator('.source-line').first().waitFor();

  // Where the buttons at the right end of the toolbar are, from left to
  // right. They must not move when the list of changes appears.
  const places = () =>
    page
      .locator('.toolbar .tabs .tab')
      .evaluateAll((tabs) =>
        tabs.map((tab) => Math.round(tab.getBoundingClientRect().left)),
      );
  const before = await places();
  const changesButton = page.getByRole('button', {
    name: 'Changes',
    exact: true,
  });
  await changesButton.click();
  await page.locator('.diff-line').first().waitFor();
  const picker = page.locator('.commit-button');
  const shown = async () => (await picker.innerText()).replace(/\s*▾$/, '');
  // The words of the left part of the bar of the diff view, with one space
  // between its pieces.
  const barText = async () =>
    (await page.locator('.diff-what').innerText()).replace(/\s+/g, ' ').trim();
  // Waits until the left part of the bar has the words `text`.
  const barHas = (text) =>
    page.waitForFunction(
      (wanted) =>
        (document.querySelector('.diff-what')?.innerText ?? '')
          .replace(/\s+/g, ' ')
          .includes(wanted),
      text,
    );
  check(
    (await shown()) === 'Uncommitted changes' &&
      (await page.locator('.source').count()) === 0,
    'the Changes button shows what is not committed in place of the text',
    await shown(),
  );
  check(
    JSON.stringify(await places()) === JSON.stringify(before) &&
      before.length >= 3,
    'the buttons at the right end of the toolbar stay where they are when the list of changes appears',
    `${JSON.stringify(before)} -> ${JSON.stringify(await places())}`,
  );
  const pickerWidth = (await picker.boundingBox()).width;

  // One column: the removed lines and the added lines of the change, with
  // the unchanged lines far from them folded away.
  const lines = (kind) => page.locator(`.diff-line.${kind}`);
  const texts = async (kind) =>
    (await lines(kind).locator('.source-text').allTextContents()).join('|');
  check(
    (await texts('removed')) === 'const Step9 = 9|const Step19 = 19' &&
      (await texts('added')) === 'const Step9 = 900' &&
      (await page.locator('.diff-counts').innerText()).replace(/\s+/g, ' ') ===
        '+1 −2',
    'a change is shown as the lines it removed and the lines it added',
    `${await texts('removed')} / ${await texts('added')} / ${await page.locator('.diff-counts').innerText()}`,
  );
  const folds = page.locator('.diff-fold');
  const foldCount = await folds.count();
  const rowsBefore = await page.locator('.diff-line').count();
  check(
    foldCount === 2 &&
      (await folds.first().innerText()).trim() === '⋯ 7 unchanged lines',
    'the unchanged lines far from a change are folded away',
    (await folds.allInnerTexts()).join(' | '),
  );
  await folds.first().click();
  check(
    (await folds.count()) === foldCount - 1 &&
      (await page.locator('.diff-line').count()) === rowsBefore + 7,
    'a click on a row of folded lines shows those lines',
    `${await folds.count()} folds, ${await page.locator('.diff-line').count()} lines`,
  );
  await shot('12j-diff');

  // A click on a number of the new version shows that line in the text.
  await lines('added').locator('.diff-num.to-line').click();
  await page.locator('.source-line.ref').waitFor();
  check(
    (await page.locator('.source-line.ref').getAttribute('data-line')) ===
      '11' && (await page.locator('.diff').count()) === 0,
    'a click on a line number of the file on disk shows that line in the text',
    await page.locator('.source-line.ref').getAttribute('data-line'),
  );
  await changesButton.click();
  await page.locator('.diff-line').first().waitFor();

  // The whole file: nothing is folded. The buttons of the bar go from one
  // place where lines changed to the next.
  await page.getByRole('button', { name: 'Whole file' }).click();
  const pane = page.locator('.diff-pane').first();
  const top = () => pane.evaluate((element) => element.scrollTop);
  await page.waitForFunction(
    () => document.querySelectorAll('.diff-fold').length === 0,
  );
  const sizer = await page
    .locator('.diff-sizer')
    .evaluate((element) => element.getBoundingClientRect().height);
  check(
    sizer === 65 * 20,
    'the whole file is shown with every line',
    `${sizer} px`,
  );
  const atFirst = await top();
  // The rows that are highlighted: the class each has for its highlight and
  // whether it is a changed row.
  const flashed = () =>
    page
      .locator('.diff-line.flash-a, .diff-line.flash-b')
      .evaluateAll((lines) =>
        lines.map(
          (line) =>
            (line.classList.contains('flash-a') ? 'a' : 'b') +
            (line.matches('.added, .removed') ? ' changed' : ' same'),
        ),
      );
  await page.getByRole('button', { name: 'Next change' }).click();
  const atSecond = await top();
  const flashedSecond = await flashed();
  await shot('12n-diff-went-to-change');
  await page.keyboard.press('Shift+F7');
  const flashedFirst = await flashed();
  check(
    atSecond > atFirst && (await top()) === atFirst,
    'the bar and the F7 key go to the next and the previous change',
    `${atFirst} -> ${atSecond} -> ${await top()}`,
  );
  check(
    flashedSecond.length > 0 &&
      flashedSecond.every((line) => line === 'a changed') &&
      flashedFirst.length > 0 &&
      flashedFirst.every((line) => line === 'b changed'),
    'the rows of the change the view went to are highlighted',
    `${flashedSecond.join()} | ${flashedFirst.join()}`,
  );
  await page.waitForFunction(
    () => !document.querySelector('.diff-line.flash-a, .diff-line.flash-b'),
  );
  check(true, 'the highlight of a change is removed after it faded out');

  // Two columns: the old version on the left, the new one on the right, and
  // both scroll up and down together.
  await page.getByRole('button', { name: 'Split' }).click();
  await page.locator('.diff-pane[data-column="new"]').waitFor();
  const oldPane = page.locator('.diff-pane[data-column="old"]');
  const newPane = page.locator('.diff-pane[data-column="new"]');
  check(
    (await oldPane.locator('.diff-line.removed').count()) === 2 &&
      (await oldPane.locator('.diff-line.added').count()) === 0 &&
      (await newPane.locator('.diff-line.added').count()) === 1 &&
      (await newPane.locator('.diff-line.removed').count()) === 0 &&
      (await newPane.locator('.diff-line.blank').count()) === 1,
    'two columns show the old version on the left and the new one on the right',
  );
  // Both columns are inside one element that scrolls up and down, so a row
  // of the left column is always beside the same row of the right column.
  const bothColumns = page.locator('.diff-scroll');
  // How far the view is scrolled, and how far each column is from the top
  // of the window.
  const columnsAt = () =>
    page.evaluate(() => ({
      scrolled: document.querySelector('.diff-scroll').scrollTop,
      tops: [...document.querySelectorAll('.diff-pane')].map((column) =>
        Math.round(column.getBoundingClientRect().top),
      ),
    }));
  const columnsBefore = await columnsAt();
  await bothColumns.evaluate((element) => (element.scrollTop = 240));
  const columnsAfter = await columnsAt();
  check(
    columnsAfter.scrolled === 240 &&
      columnsAfter.tops[0] === columnsBefore.tops[0] - 240 &&
      columnsAfter.tops[1] === columnsAfter.tops[0],
    'the two columns scroll up and down together',
    JSON.stringify([columnsBefore, columnsAfter]),
  );
  // Wheel steps that follow each other quickly, as a trackpad sends them.
  // The pointer is over the left column, and every step must count.
  await bothColumns.evaluate((element) => (element.scrollTop = 0));
  await page.waitForTimeout(100);
  const oldBox = await oldPane.boundingBox();
  const wheelOverOld = async () => {
    await page.mouse.move(oldBox.x + oldBox.width / 2, oldBox.y + 300);
    for (let step = 0; step < 10; step++) await page.mouse.wheel(0, 20);
    await page.waitForTimeout(300);
  };
  await wheelOverOld();
  const wheeled = await columnsAt();
  check(
    wheeled.scrolled === 200 && wheeled.tops[1] === wheeled.tops[0],
    'a wheel over one column scrolls both columns',
    JSON.stringify(wheeled),
  );
  await shot('12k-diff-split');

  // With the setting "Scroll the two columns of the diff view as one" off,
  // each column scrolls by itself and the other one is moved after it.
  const scrollAsOne = async (on) => {
    await page.keyboard.press(`${mod}+,`);
    await section('Experimental').click();
    const box = page
      .locator('.dialog.settings label.check', { hasText: 'as one' })
      .locator('input');
    if (on) await box.check();
    else await box.uncheck();
    await page.getByRole('button', { name: 'Done' }).click();
    await page.locator('.dialog.settings').waitFor({ state: 'detached' });
  };
  await scrollAsOne(false);
  check(
    (await page.evaluate(() => window.__mockSettings().diffScrollAsOne)) ===
      false && (await top()) === 200,
    'the setting that makes each column scroll by itself is saved, and the view stays where it was',
    String(await top()),
  );
  await oldPane.evaluate((element) => (element.scrollTop = 240));
  await page.waitForFunction(
    () =>
      document.querySelector('.diff-pane[data-column="new"]').scrollTop === 240,
  );
  check(true, 'a column that scrolls by itself is followed by the other one');
  // Each wheel step must count: the column that follows the other must not
  // move the column under the pointer back.
  await oldPane.evaluate((element) => (element.scrollTop = 0));
  await page.waitForFunction(
    () =>
      document.querySelector('.diff-pane[data-column="new"]').scrollTop === 0,
  );
  await page.waitForTimeout(100);
  await wheelOverOld();
  const wheeledApart = await page.evaluate(() =>
    [...document.querySelectorAll('.diff-pane')].map((one) => one.scrollTop),
  );
  check(
    wheeledApart.join() === '200,200',
    'with columns that scroll by themselves every wheel step scrolls both',
    wheeledApart.join(),
  );
  await scrollAsOne(true);
  check(
    (await columnsAt()).scrolled === 200,
    'the view stays where it was when the columns scroll as one again',
    JSON.stringify(await columnsAt()),
  );
  check(
    await page.evaluate(() => {
      const layout = window.__mockSettings().layout;
      return layout.diffSplit === true && layout.diffWholeFile === true;
    }),
    'the layout of the diff view is kept in the settings',
  );
  await page.getByRole('button', { name: 'Single' }).click();
  await page.getByRole('button', { name: 'Changes only' }).click();
  await page.locator('.diff-fold').first().waitFor();

  // Older and Newer walk through the commits of the file.
  const older = page.getByRole('button', { name: 'Older change' });
  const newer = page.getByRole('button', { name: 'Newer change' });
  check(
    (await newer.isDisabled()) && !(await older.isDisabled()),
    'what is not committed is the newest change',
  );
  // The label of a disabled button covers what is behind it. Only the icon
  // of the button is pale.
  await newer.hover();
  const disabledLook = await newer.evaluate((button) => ({
    button: getComputedStyle(button).opacity,
    label: getComputedStyle(button, '::after').display,
    icon: Number(getComputedStyle(button.querySelector('.ico')).opacity),
  }));
  await page.mouse.move(700, 500);
  check(
    disabledLook.button === '1' &&
      disabledLook.label === 'block' &&
      disabledLook.icon < 1,
    'the label of a disabled button is not see-through',
    JSON.stringify(disabledLook),
  );
  await older.click();
  await barHas('Add two prices');
  await page.waitForFunction(
    () => !document.querySelector('.diff-panes.reading'),
  );
  check(
    (await shown()) === 'Add two prices' &&
      (await texts('added')) === 'const Extra = 1|const More = 2' &&
      (await lines('removed').count()) === 0 &&
      (await barText()).includes('c300000 · Bo Reader · 2 days ago') &&
      (await picker.boundingBox()).width === pickerWidth,
    'Older shows the commit before, compared with the version before it',
    await barText(),
  );
  await older.click();
  await barHas('Raise the third');
  await older.click();
  await barHas('Add the prices');
  await page.waitForFunction(
    () => !document.querySelector('.diff-panes.reading'),
  );
  check(
    (await older.isDisabled()) &&
      (await barText()).includes('created the file') &&
      (await lines('removed').count()) === 0 &&
      (await page.locator('.diff-counts').innerText()).replace(/\s+/g, ' ') ===
        '+62 −0',
    'the commit that created the file shows every line as added',
    await page.locator('.diff-counts').innerText(),
  );
  await newer.click();
  await barHas('Raise the third');
  await page.waitForFunction(
    () => !document.querySelector('.diff-panes.reading'),
  );
  check(
    (await texts('removed')) === 'const Step3 = 3' &&
      (await texts('added')) === 'const Step3 = 300',
    'Newer shows the commit after',
    `${await texts('removed')} / ${await texts('added')}`,
  );

  // The list of changes.
  await picker.click();
  const entries = page.locator('.commit-row');
  await entries.first().waitFor();
  check(
    (await entries.locator('.commit-title').allTextContents()).join('|') ===
      'Uncommitted changes|Add two prices|Raise the third step|Add the prices' &&
      (await page.locator('.commit-row.on .commit-title').textContent()) ===
        'Raise the third step' &&
      (await entries.nth(0).locator('.commit-detail').textContent()) ===
        'Compared with the last commit',
    'the list has what is not committed first and then the commits, newest first',
    (await entries.locator('.commit-title').allTextContents()).join('|'),
  );
  await shot('12l-diff-list');
  await page.keyboard.press('Escape');
  check(
    (await entries.count()) === 0 &&
      (await page.locator('.diff').count()) === 1,
    'Escape closes the list of changes',
  );
  await picker.click();
  await entries.nth(1).click();
  await barHas('Add two prices');
  check(
    (await entries.count()) === 0 && (await shown()) === 'Add two prices',
    'choosing an entry of the list shows that change',
    await shown(),
  );

  // The change on screen is the same one when the user comes back to the
  // file.
  await page.locator('.file-tab', { hasText: 'guide.md' }).click();
  await page.locator('.source-line').first().waitFor();
  check(
    (await page.locator('.commit-picker').count()) === 0,
    'the list of changes is in the toolbar only while changes are on screen',
  );
  await page.locator('.file-tab', { hasText: 'price.go' }).click();
  await barHas('Add two prices');
  check(
    (await shown()) === 'Add two prices',
    'a file shows the change that was last on screen for it',
    await shown(),
  );

  // Two versions of the file are compared with the command at the right
  // end of two entries of the list.
  const entry = (at) => page.locator('.commit-entry').nth(at);
  const command = (at) => entry(at).locator('.commit-command');
  // The command of an entry is visible while the pointer is over the entry.
  const useCommand = async (at) => {
    await entry(at).hover();
    await command(at).click();
  };
  const seen = (at) =>
    command(at).evaluate((el) => getComputedStyle(el).visibility === 'visible');
  const settled = () =>
    page.waitForFunction(() => !document.querySelector('.diff-panes.reading'));
  const what = barText;
  await picker.click();
  await entries.first().waitFor();
  const detailWidth = () =>
    entry(3)
      .locator('.commit-detail')
      .evaluate(
        (el) => el.clientWidth - parseFloat(getComputedStyle(el).paddingRight),
      );
  await page.mouse.move(5, 5);
  const widthBefore = await detailWidth();
  const hiddenBefore = !(await seen(3)) && !(await seen(0));
  await entry(3).hover();
  check(
    hiddenBefore &&
      (await seen(3)) &&
      !(await seen(0)) &&
      (await command(3).textContent()).trim() === 'Select to compare' &&
      (await detailWidth()) === widthBefore,
    'the entry under the pointer has a command that selects it, and its text keeps its width',
    `${hiddenBefore} ${await seen(3)} ${await seen(0)} ${await command(3).textContent()}`,
  );
  await useCommand(1);
  const commandTexts = async () =>
    (await page.locator('.commit-command').allTextContents())
      .map((text) => text.trim())
      .join('|');
  check(
    (await entries.count()) === 4 &&
      (await page
        .locator('.commit-entry.picked .commit-title')
        .textContent()) === 'Add two prices' &&
      (await commandTexts()) ===
        'Compare with selected|Cancel|Compare with selected|Compare with selected' &&
      (await seen(0)) &&
      (await seen(3)) &&
      (await shown()) === 'Add two prices',
    'selecting an entry keeps the list open and offers every other entry to compare with',
    await commandTexts(),
  );
  await shot('12o-diff-select-to-compare');
  await useCommand(1);
  check(
    (await page.locator('.commit-entry.picked').count()) === 0 &&
      (await commandTexts()) === Array(4).fill('Select to compare').join('|'),
    'Cancel removes the selection',
    await commandTexts(),
  );

  // A selection is lost when the list is closed.
  await useCommand(1);
  await page.locator('.commit-entry.picked').waitFor();
  await page.locator('.diff-what').click();
  check(
    (await entries.count()) === 0,
    'a press outside the list closes it while an entry is selected',
  );
  await picker.click();
  await entries.first().waitFor();
  check(
    (await page.locator('.commit-entry.picked').count()) === 0 &&
      (await page.locator('.commit-list.selecting').count()) === 0 &&
      (await commandTexts()) === Array(4).fill('Select to compare').join('|'),
    'the selection is lost when the list is closed',
    await commandTexts(),
  );

  // The newer entry is selected first. The older one is still the old
  // version of the comparison.
  await useCommand(1);
  await useCommand(3);
  await barHas('c100000 → c300000');
  await settled();
  check(
    (await entries.count()) === 0 &&
      (await shown()) === 'c100000 → c300000' &&
      (await picker.boundingBox()).width === pickerWidth &&
      (await texts('removed')) === 'const Step3 = 3' &&
      (await texts('added')) ===
        'const Step3 = 300|const Extra = 1|const More = 2' &&
      (await what()).includes('2 commits') &&
      (await what()).includes('from “Add the prices” to “Add two prices”'),
    'two entries are compared from the older to the newer, whichever was selected first',
    `${await shown()} / ${await what()} / ${await texts('removed')} / ${await texts('added')}`,
  );
  await shot('12p-diff-two-versions');

  // Older and Newer replace only the newer version.
  await older.click();
  await barHas('c100000 → c200000');
  await settled();
  check(
    (await older.isDisabled()) &&
      (await texts('added')) === 'const Step3 = 300' &&
      (await what()).includes('1 commit ·'),
    'Older replaces the newer version and stops in front of the older version',
    await what(),
  );
  await newer.click();
  await newer.click();
  await barHas('c100000 → Uncommitted');
  await settled();
  check(
    (await newer.isDisabled()) &&
      (await shown()) === 'c100000 → Uncommitted' &&
      (await texts('removed')) ===
        'const Step3 = 3|const Step9 = 9|const Step19 = 19' &&
      (await what()).includes('2 commits and the uncommitted changes'),
    'Newer goes on to the file on disk, compared with the same older version',
    `${await what()} / ${await texts('removed')}`,
  );
  await picker.click();
  await entries.first().waitFor();
  check(
    (await page.locator('.commit-row.on .commit-title').textContent()) ===
      'Uncommitted changes' &&
      (await page.locator('.commit-row.base .commit-title').textContent()) ===
        'Add the prices',
    'the list shows both compared entries as chosen',
  );
  await page.keyboard.press('Escape');

  // The comparison is the same one when the user comes back to the file.
  await page.locator('.file-tab', { hasText: 'guide.md' }).click();
  await page.locator('.source-line').first().waitFor();
  await page.locator('.file-tab', { hasText: 'price.go' }).click();
  await barHas('c100000 → Uncommitted');
  check(
    (await shown()) === 'c100000 → Uncommitted',
    'a file shows the comparison that was last on screen for it',
    await shown(),
  );

  // The keys: the right arrow key goes to the command of an entry. This
  // time the older entry is selected first.
  await picker.click();
  await entries.first().waitFor();
  const focusOn = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      const title = el
        ?.closest('.commit-entry')
        ?.querySelector('.commit-title');
      return `${el?.className} ${title?.textContent}`;
    });
  for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowRight'])
    await page.keyboard.press(key);
  const onCommand = await focusOn();
  await page.keyboard.press('Enter');
  await page.locator('.commit-entry.picked').waitFor();
  await page.keyboard.press('ArrowLeft');
  const onEntry = await focusOn();
  for (const key of ['ArrowUp', 'ArrowRight', 'Enter'])
    await page.keyboard.press(key);
  await barHas('c100000 → c200000');
  check(
    onCommand === 'commit-command Add the prices' &&
      onEntry.startsWith('commit-row') &&
      onEntry.endsWith('Add the prices') &&
      (await entries.count()) === 0 &&
      (await shown()) === 'c100000 → c200000',
    'the arrow keys and Enter select an entry and compare it with another one',
    `${onCommand} / ${onEntry} / ${await shown()}`,
  );

  // Two versions with the same text. The newest commit is given the text
  // of the first one for the length of this check.
  const thirdText = await page.evaluate(() => {
    const commits = window.__mockGitHistory['diffs/price.go'].commits;
    const kept = commits[0].text;
    commits[0].text = commits[2].text;
    return kept;
  });
  await picker.click();
  await useCommand(3);
  await useCommand(1);
  await barHas('c100000 → c300000');
  await page
    .locator('.diff .source-note', { hasText: 'have the same text' })
    .waitFor();
  check(
    (await page.locator('.diff-line').count()) === 0,
    'two versions with the same text are reported as the same',
  );
  await page.evaluate((text) => {
    window.__mockGitHistory['diffs/price.go'].commits[0].text = text;
  }, thirdText);

  // A click on an entry ends the comparison.
  await picker.click();
  await entries.nth(1).click();
  await barHas('Add two prices');
  await settled();
  check(
    (await shown()) === 'Add two prices' &&
      (await texts('added')) === 'const Extra = 1|const More = 2' &&
      (await lines('removed').count()) === 0,
    'choosing an entry shows that change again, compared with the version before it',
    `${await shown()} / ${await texts('added')}`,
  );

  // The menu of the tree opens the changes of a changed file and the
  // history of every other file.
  await changesButton.click();
  await page.locator('.source-line').first().waitFor();
  await row('price.go').click({ button: 'right' });
  const commands = async () =>
    (await page.locator('.menu-item').allTextContents()).map((label) =>
      label.trim(),
    );
  check(
    (await commands()).includes('Show changes') &&
      !(await commands()).includes('Show history'),
    'the menu of a changed file has a command that shows its changes',
    (await commands()).join('|'),
  );
  await page.keyboard.press('Escape');
  await row('guide.md').click({ button: 'right' });
  check(
    (await commands()).includes('Show history'),
    'the menu of an unchanged file has a command that shows its history',
    (await commands()).join('|'),
  );
  await page.locator('.menu-item', { hasText: 'Show history' }).click();
  await barHas('Add guide.md');
  check(
    (await shown()) === 'Add guide.md' &&
      (await page.locator('.file-tab.on .name').textContent()) === 'guide.md',
    'a file without changes opens on its newest commit',
    await shown(),
  );
  await changesButton.click();
  await page.locator('.source-line').first().waitFor();

  // The card about the last change of a line opens that change.
  await page.locator('.source-line[data-line="3"] .source-num').click();
  await page.locator('.source-blame').waitFor();
  await page.locator('.source-blame').hover();
  await page.mouse.move(600, 300);
  await page.locator('.source-blame').hover();
  await page.locator('.blame-card').waitFor();
  await page.getByRole('button', { name: 'Show this change' }).click();
  await barHas('Add guide.md');
  check(
    (await page.locator('.blame-card').count()) === 0 &&
      (await barText()).includes('9dbe511'),
    'the card about the last change of a line shows that change',
    await barText(),
  );
  await changesButton.click();
  await page.locator('.source-line').first().waitFor();

  // The text of a file is where the user left it when the file stops
  // showing its changes.
  await page.locator('.file-tab', { hasText: 'price.go' }).click();
  await page.locator('.source-line').first().waitFor();
  const scrollOfText = () =>
    page.locator('.source').evaluate((view) => Math.round(view.scrollTop));
  await page.locator('.source').evaluate((view) => {
    view.scrollTop = 400;
  });
  await page.locator('.source-line[data-line="30"]').waitFor();
  const leftAt = await scrollOfText();
  await page.locator('.source-line[data-line="30"] .source-num').click();
  await page.locator('.source-blame').waitFor();
  await page.locator('.source-blame').hover();
  await page.mouse.move(600, 300);
  await page.locator('.source-blame').hover();
  await page.locator('.blame-card').waitFor();
  await page.getByRole('button', { name: 'Show this change' }).click();
  await page.locator('.diff-line').first().waitFor();
  await changesButton.click();
  await page.locator('.source-line[data-line="30"]').waitFor();
  const backAt = await scrollOfText();
  // The Changes button does the same. The file is also put back on the
  // change it showed before, for the checks that follow.
  await changesButton.click();
  await page.locator('.diff-line').first().waitFor();
  await picker.click();
  await entries.nth(1).click();
  await barHas('Add two prices');
  await changesButton.click();
  await page.locator('.source-line[data-line="30"]').waitFor();
  check(
    leftAt === 400 && backAt === 400 && (await scrollOfText()) === 400,
    'a file that stops showing its changes shows its text where the user left it',
    `${leftAt} -> ${backAt} -> ${await scrollOfText()}`,
  );
  await page.locator('.source').evaluate((view) => {
    view.scrollTop = 0;
  });
  await page.locator('.file-tab', { hasText: 'guide.md' }).click();
  await page.locator('.source-line').first().waitFor();

  // ---- the files that are not committed, listed in the sidebar
  // Git now reports a modified file, a deleted file and a new file in a
  // folder of its own.
  await page.evaluate(() => {
    const at = Math.floor(Date.now() / 1000);
    window.__mockSetFile(
      'diffs/deep/inner/new.go',
      'package inner\n\nconst New = 1\n',
    );
    window.__mockGitHistory['diffs/old.go'] = {
      pending: false,
      commits: [
        {
          commit: 'c9'.padEnd(40, '0'),
          author: 'Ada Writer',
          time: at - 86_400,
          summary: 'Add old.go',
          text: 'package diffs\n\nconst Old = 1\n',
        },
      ],
    };
    window.__mockGitStatus = [
      { path: 'diffs/price.go', status: 'modified' },
      { path: 'diffs/old.go', status: 'deleted' },
      { path: 'diffs/deep/inner/new.go', status: 'untracked' },
    ];
    window.dispatchEvent(new Event('focus'));
  });
  const changeRows = page.locator('.changes-tree .row');
  const changeRow = (name) =>
    changeRows.filter({ has: page.getByText(name, { exact: true }) });
  // The rows of the list: each name, indented by two spaces for each level,
  // with the letter of its status after a file and a slash after a folder.
  const changeNames = async () =>
    (
      await changeRows.evaluateAll((rows) =>
        rows.map((row) => {
          const depth = Number(row.style.getPropertyValue('--depth'));
          const letter = row.querySelector('.git-letter');
          return (
            '  '.repeat(depth) +
            row.querySelector('.name').textContent +
            (letter ? ` ${letter.textContent}` : '/')
          );
        }),
      )
    ).join('|');
  const fileTree = page.locator('.tree[aria-label="Files"]');
  const tabOn = page.locator('.file-tab.on');
  const openFileButton = page.getByRole('button', { name: 'Open the file' });
  // Where the head of the sidebar ends and its list starts, in pixels from
  // the top of the window. They must be the same for the file tree and for
  // the list of changed files.
  const sidebarTop = (list) =>
    page.evaluate((selector) => {
      const head = document.querySelector('.sidebar .side-head');
      return [
        Math.round(head.getBoundingClientRect().bottom),
        Math.round(
          document.querySelector(selector).getBoundingClientRect().top,
        ),
      ].join('/');
    }, list);
  const topOfTree = await sidebarTop('.tree[aria-label="Files"]');

  // The Commits tab of the sidebar lists what is not committed first, and
  // then the commits of the branch, newest first.
  const filesTab = page.getByRole('tab', { name: 'Files', exact: true });
  const commitsTab = page.getByRole('tab', { name: 'Commits', exact: true });
  const logRows = page.locator('.commit-log .log-row');
  const logTitles = async () =>
    (await logRows.locator('.log-summary').allTextContents()).join('|');
  await commitsTab.click();
  await logRows.nth(1).waitFor();
  check(
    (await fileTree.count()) === 0 &&
      (await commitsTab.getAttribute('aria-selected')) === 'true' &&
      (await logTitles()) ===
        'Uncommitted changes|Add two prices|Raise the third step|' +
          'Refuse an order when the batch is full|Add the prices' &&
      (await logRows.first().locator('.log-detail').innerText()).trim() ===
        '3 changed files' &&
      (await logRows.nth(1).locator('.log-detail').innerText())
        .replace(/\s+/g, ' ')
        .trim() === 'c300000 · Bo Reader · 2 days ago' &&
      (await sidebarTop('.commit-log')) === topOfTree,
    'the Commits tab lists what is not committed and then the commits of the branch',
    await logTitles(),
  );
  await shot('12v-commits-tab');
  // The box about a commit is the app's own, so it appears at once.
  await logRows.nth(1).hover();
  await page.locator('.changes-whole').waitFor();
  const aboutLogRow = await page.locator('.changes-whole').innerText();
  const nativeTip = await logRows.nth(1).getAttribute('title');
  // The pointer can be moved into the box, where the hash can be copied.
  const aboutBox = page.locator('.changes-whole');
  await aboutBox.locator('code').hover();
  await page.waitForTimeout(400);
  const stays = (await aboutBox.count()) === 1;
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (text) => {
      window.__copied = text;
    };
  });
  await aboutBox
    .getByRole('button', { name: 'Copy the hash of the commit' })
    .click();
  const copiedHash = await page.evaluate(() => window.__copied);
  check(
    stays && copiedHash === 'c3'.padEnd(40, '0'),
    'the pointer can be moved into the box about a commit, where a button copies the hash',
    `${stays} / ${copiedHash}`,
  );
  await page.mouse.move(700, 500);
  await aboutBox.waitFor({ state: 'detached' });
  check(
    aboutLogRow.includes('Add two prices') &&
      aboutLogRow.includes('Bo Reader') &&
      aboutLogRow.includes('c3'.padEnd(40, '0')) &&
      nativeTip === null &&
      (await page.locator('.changes-whole').count()) === 0,
    'a box with everything about a commit is shown while the pointer is over its row',
    aboutLogRow,
  );
  await logRows.first().click();
  await changeRow('new.go').waitFor();
  check(
    (await fileTree.count()) === 0 &&
      (await page.locator('.changes-what').innerText()).trim() ===
        'Uncommitted changes' &&
      (await page.locator('.changes-count').innerText()).trim() === '3 files' &&
      (await sidebarTop('.changes-tree')) === topOfTree &&
      (await changeNames()) ===
        'diffs/|  deep/inner/|    new.go U|  old.go D|  price.go M',
    'the sidebar lists the files that are not committed in place of the file tree',
    await changeNames(),
  );

  // A deleted file is not in the workspace, and still has a tab.
  await changeRow('old.go').click();
  await page.locator('.file-tab.on .name.gone').waitFor();
  await settled();
  check(
    (await tabOn.locator('.name').textContent()) === 'old.go' &&
      (await tabOn.locator('.where').textContent()) === 'uncommitted' &&
      (await page.locator('.diff-counts').innerText()).replace(/\s+/g, ' ') ===
        '+0 −3' &&
      (await lines('removed').count()) === 3 &&
      (await barText()) === 'Uncommitted changes all files · deleted this file',
    'a click on a deleted file opens a tab that shows its lines as removed',
    `${await tabOn.innerText()} / ${await barText()}`,
  );
  check(
    (await page.locator('.toolbar .crumb b.gone').count()) === 1 &&
      (await page.locator('.crumb-tag').innerText()).trim() === 'uncommitted' &&
      (await page.locator('.commit-picker').count()) === 0 &&
      (await openFileButton.count()) === 0 &&
      (await changeRow('old.go').getAttribute('class')).includes('selected'),
    'the tab of a deleted file has no list of changes and no file to open',
  );
  await shot('12q-uncommitted-deleted');

  // A file that is on disk can be opened from its change tab, and Back
  // shows the change tab again.
  await changeRow('price.go').click();
  await page
    .locator('.file-tab.on .where', { hasText: 'uncommitted' })
    .waitFor();
  await page.locator('.diff-line.removed').first().waitFor();
  await settled();
  check(
    (await tabOn.locator('.name').textContent()) === 'price.go' &&
      (await texts('removed')) === 'const Step9 = 9|const Step19 = 19' &&
      (await openFileButton.count()) === 1,
    'a click on a modified file opens a tab that compares it with the last commit',
    await texts('removed'),
  );
  await openFileButton.click();
  await page.locator('.source-line').first().waitFor();
  const onFile =
    (await tabOn.locator('.where').count()) === 0 &&
    (await tabOn.locator('.name').textContent()) === 'price.go';
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page
    .locator('.file-tab.on .where', { hasText: 'uncommitted' })
    .waitFor();
  await page.locator('.diff-line').first().waitFor();
  check(
    onFile && (await tabOn.locator('.name').textContent()) === 'price.go',
    '"Open the file" shows the tab of the file, and Back shows the change tab again',
    `on the file: ${onFile}`,
  );
  await filesTab.click();
  await fileTree.waitFor();
  check(
    (await changeRows.count()) === 0 &&
      (await page
        .locator('.file-tab .where', { hasText: 'uncommitted' })
        .count()) === 2,
    'the Files tab shows the file tree again and keeps the change tabs',
  );

  // ---- every file of a commit
  // The commit "Add two prices" is given three more files: one it deleted,
  // one it renamed, and one outside the workspace folder.
  await page.evaluate(() => {
    const commits = window.__mockGitHistory['diffs/price.go'].commits;
    window.__mockGitCommits = {
      [commits[0].commit]: {
        author: commits[0].author,
        time: commits[0].time,
        summary: commits[0].summary,
        body: 'The two new prices are for the winter.\nThey come after step 48.',
        files: [
          { path: '../notes.md', status: 'added', newText: 'one\ntwo\n' },
          {
            path: 'diffs/legacy.go',
            status: 'deleted',
            oldText: 'package diffs\n\nconst Legacy = 1\n',
          },
          {
            path: 'diffs/price.go',
            status: 'modified',
            oldText: commits[1].text,
            newText: commits[0].text,
          },
          {
            path: 'internal/orders/store.go',
            from: 'internal/orders/storage.go',
            status: 'renamed',
            oldText: 'package orders\n\nvar a = 1\n',
            newText: 'package orders\n\nvar a = 2\n',
          },
        ],
      },
    };
  });
  await page
    .locator('.file-tab')
    .filter({ hasText: 'price.go' })
    .filter({ hasNot: page.locator('.where') })
    .click();
  await page.locator('.source-line').first().waitFor();
  await changesButton.click();
  await barHas('Add two prices');
  await page.locator('.diff-hash', { hasText: 'c300000' }).click();
  await changeRow('legacy.go').waitFor();
  check(
    (await fileTree.count()) === 0 &&
      (await commitsTab.getAttribute('aria-selected')) === 'true' &&
      (await page.locator('.changes-what').innerText())
        .replace(/\s+/g, ' ')
        .trim() === 'c300000 · Add two prices · Bo Reader · 2 days ago' &&
      (await page.locator('.changes-count').innerText()).trim() === '4 files' &&
      (await sidebarTop('.changes-tree')) === topOfTree &&
      (await changeNames()) ===
        '../|  notes.md A|diffs/|  legacy.go D|  price.go M|internal/orders/|  store.go R',
    'a click on the hash in the bar of the diff view lists every file of that commit',
    await changeNames(),
  );
  check(
    (await changeRows
      .locator('xpath=self::*[contains(@class,"selected")]')
      .count()) === 1 &&
      (await changeRow('price.go').getAttribute('class')).includes('selected'),
    'the file the user came from is the selected row of the list',
  );
  await shot('12r-commit-files');

  await changeRow('legacy.go').click();
  await page.locator('.file-tab.on .name.gone').waitFor();
  await settled();
  check(
    (await tabOn.locator('.where').textContent()) === 'c300000' &&
      (await page.locator('.crumb-tag').innerText()).trim() === 'at c300000' &&
      (await barText()) ===
        'Add two prices c300000 · Bo Reader · 2 days ago · deleted this file' &&
      (await page.locator('.diff-counts').innerText()).replace(/\s+/g, ' ') ===
        '+0 −3',
    'a file the commit deleted opens in a tab named by the file and the commit',
    `${await tabOn.innerText()} / ${await barText()}`,
  );
  // The rest of the commit message is shown while the pointer is over the
  // title.
  await page.locator('.diff-title').hover();
  await page.locator('.diff-whole').waitFor();
  const wholeText = await page.locator('.diff-whole').innerText();
  await page.mouse.move(700, 500);
  check(
    wholeText.includes('They come after step 48.') &&
      (await page.locator('.diff-whole').count()) === 0,
    'the title of the bar shows the whole commit message while the pointer is over it',
    wholeText,
  );
  await changeRow('store.go').click();
  await page.locator('.file-tab.on .name', { hasText: 'store.go' }).waitFor();
  await page.locator('.diff-line.added').first().waitFor();
  await settled();
  check(
    (await barText()).includes('renamed from internal/orders/storage.go') &&
      (await texts('removed')) === 'var a = 1' &&
      (await texts('added')) === 'var a = 2' &&
      (await openFileButton.count()) === 1,
    'a renamed file is compared with the file under its earlier name',
    await barText(),
  );
  await changeRow('notes.md').click();
  await page.locator('.file-tab.on .name', { hasText: 'notes.md' }).waitFor();
  await page.locator('.diff-line.added').first().waitFor();
  await settled();
  check(
    (await texts('added')) === 'one|two' &&
      (await page.locator('.toolbar .crumb').innerText())
        .replace(/\s+/g, ' ')
        .includes('.. / notes.md') &&
      (await openFileButton.count()) === 0,
    'a file outside the workspace folder is shown as well',
    await page.locator('.toolbar .crumb').innerText(),
  );

  // Folders of the list close and open, and the keys work in it.
  await changeRow('internal/orders').click();
  const closedNames = await changeNames();
  await changeRow('internal/orders').click();
  check(
    closedNames ===
      '../|  notes.md A|diffs/|  legacy.go D|  price.go M|internal/orders/' &&
      (await changeRow('store.go').count()) === 1,
    'a click on a folder of the list closes it and opens it again',
    closedNames,
  );
  await page.locator('.changes-tree').focus();
  for (const key of ['Home', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter'])
    await page.keyboard.press(key);
  await page.locator('.file-tab.on .name', { hasText: 'legacy.go' }).waitFor();
  await page.keyboard.press('Escape');
  await logRows.nth(1).waitFor();
  check(
    (await changeRows.count()) === 0 &&
      (await page.locator('.log-row.selected .log-summary').innerText()) ===
        'Add two prices',
    'the arrow keys and Enter open a file of the list, and Escape goes back to the commits, where the commit on screen is the selected row',
  );

  // A click on a commit lists its files, and the button in the head of the
  // sidebar goes back to the commits.
  await logRows.filter({ hasText: 'Add two prices' }).click();
  await changeRow('legacy.go').waitFor();
  await page.getByRole('button', { name: 'Back to the commits' }).click();
  await logRows.nth(1).waitFor();
  // The row of the commit the user came back from has a background that
  // fades away. No row has it any more once the fading has ended.
  const leftRows = page.locator('.log-row.left');
  const leftSummary = await leftRows.locator('.log-summary').allInnerTexts();
  check(
    (await changeRows.count()) === 0 &&
      (await page
        .getByRole('button', { name: 'Back to the commits' })
        .count()) === 0,
    'a click on a commit lists its files, and "Back to the commits" shows the list again',
  );
  await leftRows.waitFor({ state: 'detached' });
  check(
    JSON.stringify(leftSummary) === JSON.stringify(['Add two prices']) &&
      (await leftRows.count()) === 0,
    'the commit the user came back from is marked for a moment, and the mark fades away',
    JSON.stringify(leftSummary),
  );

  // The search box of the Commits tab cuts the list down to the commits
  // that hold the words: in the message, the hash or the author.
  const findCommits = page.getByRole('button', { name: 'Find in the commits' });
  const rowGap = await logRows.evaluateAll(
    (rows) =>
      rows[1].getBoundingClientRect().top - rows[0].getBoundingClientRect().top,
  );
  await findCommits.click();
  await page.locator('.side-search input').waitFor();
  const searchBox = page.locator('.side-search input');
  const searchFocused = await searchBox.evaluate(
    (box) => document.activeElement === box,
  );
  // The box is in the head of the sidebar, in place of the tabs, so the
  // list does not move when it appears.
  const searchLayout = {
    listTop: await sidebarTop('.commit-log'),
    tabs: await page.locator('.side-tabs').count(),
    inHead: await page.locator('.sidebar .side-head .side-search').count(),
  };
  await searchBox.fill('THIRD');
  const byMessage = await logTitles();
  await searchBox.fill('c1000');
  const byHash = await logTitles();
  await searchBox.fill('prices bo');
  const byAuthor = await logTitles();
  const leftCount = (
    await page.locator('.side-search .muted').innerText()
  ).trim();
  await searchBox.fill('no such words');
  const noneNote = (await page.locator('.changes-note').innerText()).trim();
  await page.keyboard.press('Escape');
  await logRows.nth(3).waitFor();
  check(
    rowGap === 50 &&
      searchFocused &&
      searchLayout.listTop === topOfTree &&
      searchLayout.tabs === 0 &&
      searchLayout.inHead === 1 &&
      byMessage === 'Raise the third step' &&
      byHash === 'Add the prices' &&
      byAuthor === 'Add two prices' &&
      leftCount === '1' &&
      noneNote === 'No commit has these words.' &&
      (await page.locator('.side-search').count()) === 0 &&
      (await logTitles()).startsWith('Uncommitted changes|Add two prices|'),
    'the search box of the Commits tab finds commits by message, hash and author, and Escape shows them all again',
    `${rowGap} / ${JSON.stringify(searchLayout)} / ${byMessage} / ${byHash} / ${byAuthor} / ${leftCount} / ${noneNote}`,
  );
  // The button beside the box closes the search as well.
  await findCommits.click();
  await page.locator('.side-search input').fill('third');
  await page.getByRole('button', { name: 'Close the search' }).click();
  await logRows.nth(3).waitFor();
  check(
    (await page.locator('.side-search').count()) === 0 &&
      (await page.locator('.side-tabs').count()) === 1 &&
      (await sidebarTop('.commit-log')) === topOfTree,
    'the button beside the search box closes it and shows the tabs and the whole list again',
  );
  // The same button finds files in the list of the files of a commit.
  await logRows.filter({ hasText: 'Add two prices' }).click();
  await changeRow('legacy.go').waitFor();
  await page
    .getByRole('button', { name: 'Find files or changed text' })
    .click();
  await page.locator('.side-search input').fill('LEGACY');
  const filesFound = await changeNames();
  await page.locator('.side-search input').fill('nothing here');
  const noFile = (await page.locator('.changes-note').innerText()).trim();
  await page.keyboard.press('Escape');
  await changeRow('store.go').waitFor();
  await page.getByRole('button', { name: 'Back to the commits' }).click();
  await logRows.nth(1).waitFor();
  check(
    filesFound === 'diffs/|  legacy.go D' &&
      noFile === 'No file has these words.',
    'the search box finds the files of a commit by a part of their path',
    `${filesFound} / ${noFile}`,
  );

  // A long history is read in parts as the list is scrolled, and a merge
  // commit is marked.
  await page.evaluate(() => {
    const at = Math.floor(Date.now() / 1000);
    window.__mockGitLog = Array.from({ length: 450 }, (_, i) => ({
      commit: String(i).padStart(4, '0').padEnd(40, 'e'),
      author: 'Ada Writer',
      time: at - (i + 1) * 3600,
      summary: i === 1 ? 'Merge the winter prices' : `Change number ${i}`,
      merge: i === 1,
    }));
    window.__mockGitBranch = 'feature/winter-prices';
    window.dispatchEvent(new Event('focus'));
  });
  await logRows.filter({ hasText: 'Change number 0' }).waitFor();
  const rowsRead = () =>
    page
      .locator('.commit-log .tree-sizer')
      .evaluate((sizer) =>
        Math.round(sizer.getBoundingClientRect().height / 50),
      );
  const merged = logRows.filter({ hasText: 'Merge the winter prices' });
  const firstPart = await rowsRead();
  const inPage = await logRows.count();
  check(
    firstPart === 201 &&
      inPage < 60 &&
      (await merged.getAttribute('class')).includes('merge') &&
      (await merged.locator('.log-merge').innerText()).trim() === 'merge' &&
      (await logRows.locator('.log-merge').count()) === 1,
    'a merge commit is marked, and only the rows in view are in the page',
    `${firstPart} rows read, ${inPage} in the page`,
  );
  const scrollLog = () =>
    page.locator('.commit-log').evaluate((list) => {
      list.scrollTop = list.scrollHeight;
    });
  await scrollLog();
  await page.waitForFunction(
    () =>
      document.querySelector('.commit-log .tree-sizer').getBoundingClientRect()
        .height >=
      401 * 50,
  );
  await scrollLog();
  await page.waitForFunction(
    () =>
      document.querySelector('.commit-log .tree-sizer').getBoundingClientRect()
        .height >=
      451 * 50,
  );
  await scrollLog();
  await logRows.filter({ hasText: 'Change number 449' }).waitFor();
  check(
    (await rowsRead()) === 451,
    'the older commits are read as the list is scrolled down',
    `${await rowsRead()} rows`,
  );
  // The search also reads the older parts of the list. Another long
  // history is given, of which the first part is read. Only its oldest
  // commit has the words, so every part has to be read to find it.
  await page.evaluate(() => {
    window.__mockGitLog = window.__mockGitLog.map((one, i) => ({
      ...one,
      commit: String(i).padStart(4, '0').padEnd(40, 'd'),
      summary: `Later change ${i}`,
    }));
    window.dispatchEvent(new Event('focus'));
  });
  await logRows.filter({ hasText: 'Later change 0' }).first().waitFor();
  const readBefore = await rowsRead();
  const listTop = await page
    .locator('.commit-log')
    .evaluate((list) => list.scrollTop);
  await findCommits.click();
  await page.locator('.side-search input').fill('later 449');
  await logRows.filter({ hasText: 'Later change 449' }).waitFor();
  check(
    readBefore === 201 &&
      listTop === 0 &&
      (await logTitles()) === 'Later change 449',
    'a list that takes the place of another starts at its top, and the search reads the older commits until it has looked through all of them',
    `${readBefore} rows before at ${listTop}px, then ${await logTitles()}`,
  );
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    delete window.__mockGitLog;
    delete window.__mockGitBranch;
    window.dispatchEvent(new Event('focus'));
  });
  await logRows.filter({ hasText: 'Add two prices' }).waitFor();

  // ---- the Branches tab of the sidebar
  // The stand-in backend is given five branches. `main` has another number
  // in `diffs/price.go` than `fix/batch-limit`, has a file `diffs/quota.go`
  // that `fix/batch-limit` lacks, and lacks `go.mod`. At the commit where
  // `main` parted from the other branches (`split`), it already had its
  // number and lacked `go.mod`, and did not have `diffs/quota.go` yet. So
  // since then `main` has only added that file. `origin/topic` is a
  // remote-tracking branch without a local branch of its name.
  await page.evaluate(() => {
    const at = Math.floor(Date.now() / 1000);
    const hash = (start) => start.padEnd(40, '0');
    const main = {
      commit: hash('b1'),
      time: at - 2 * 86_400,
      author: 'Bo Reader',
      summary: 'Add two prices',
      files: {
        'diffs/price.go': 'package diffs\n\nconst Quota = 20\n',
        'diffs/quota.go': 'package diffs\n\nconst Limit = 5\n',
        'go.mod': null,
      },
      split: {
        commit: hash('b9'),
        files: {
          'diffs/price.go': 'package diffs\n\nconst Quota = 20\n',
          'diffs/quota.go': null,
          'go.mod': null,
        },
      },
    };
    window.__mockBranches = [
      { name: 'main', ...main },
      {
        name: 'fix/batch-limit',
        commit: hash('b2'),
        time: at - 3 * 3600,
        author: 'Ada Writer',
        summary: 'Limit the batch',
        files: { 'diffs/price.go': 'package diffs\n\nconst Quota = 10\n' },
      },
      {
        name: 'release',
        commit: hash('b3'),
        time: at - 30 * 86_400,
        author: 'Ada Writer',
        summary: 'Cut the release',
      },
      { name: 'origin/main', remote: true, ...main },
      {
        name: 'origin/topic',
        remote: true,
        commit: hash('b4'),
        time: at - 5 * 86_400,
        author: 'Bo Reader',
        summary: 'Try a topic',
      },
    ];
    window.__mockSwitches = [];
  });
  const branchesTab = page.getByRole('tab', { name: 'Branches', exact: true });
  const branchRows = page.locator('.branch-log .log-row');
  const branchRow = (name) =>
    branchRows.filter({
      has: page.locator('.log-summary').getByText(name, { exact: true }),
    });
  // The rows of the list: each name, with the words after it in brackets.
  const branchNames = async () =>
    (
      await branchRows.evaluateAll((rows) =>
        rows.map((row) => {
          // The word of a mark is its first piece of text. The mark of the
          // branch that is selected for compare has a button after it.
          const marks = [...row.querySelectorAll('.log-merge')]
            .map((mark) => mark.firstChild.textContent.trim())
            .join(',');
          const name = row.querySelector('.log-summary').textContent;
          return marks ? `${name} [${marks}]` : name;
        }),
      )
    ).join('|');
  const menuLabels = async () =>
    (await page.locator('.menu .menu-item .menu-label').allTextContents()).join(
      '|',
    );
  const menuItem = (label) =>
    page.locator('.menu .menu-item', { hasText: label });
  await branchesTab.click();
  await branchRows.nth(4).waitFor();
  check(
    (await branchesTab.getAttribute('aria-selected')) === 'true' &&
      (await branchNames()) ===
        'main [current]|fix/batch-limit|release|origin/main [remote]|' +
          'origin/topic [remote]' &&
      (await branchRow('fix/batch-limit').locator('.log-detail').innerText())
        .replace(/\s+/g, ' ')
        .trim() === 'b200000 · 3 hours ago · Limit the batch' &&
      (await sidebarTop('.branch-log')) === topOfTree,
    'the Branches tab lists the branch that is checked out, the other local branches and then the remote ones',
    await branchNames(),
  );
  await shot('12w-branches-tab');

  // While the pointer is over a branch, a box of the app describes it. The
  // pointer can be moved into the box, where a button copies the hash.
  await branchRow('fix/batch-limit').hover();
  const branchAbout = page.locator('.changes-whole');
  await branchAbout.waitFor();
  const branchAboutText = await branchAbout.innerText();
  const branchNativeTip =
    await branchRow('fix/batch-limit').getAttribute('title');
  await shot('12w-branch-about');
  await branchAbout.locator('code').hover();
  await page.waitForTimeout(400);
  const branchAboutStays = (await branchAbout.count()) === 1;
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (text) => {
      window.__copied = text;
    };
  });
  await branchAbout
    .getByRole('button', { name: 'Copy the hash of the commit' })
    .click();
  const branchHash = await page.evaluate(() => window.__copied);
  await page.mouse.move(700, 500);
  await branchAbout.waitFor({ state: 'detached' });
  check(
    branchAboutText.startsWith('fix/batch-limit') &&
      branchAboutText.includes('Limit the batch') &&
      branchAboutText.includes('Ada Writer') &&
      branchAboutText.includes('b2'.padEnd(40, '0')) &&
      branchNativeTip === null &&
      branchAboutStays &&
      branchHash === 'b2'.padEnd(40, '0'),
    'a box with everything about a branch is shown while the pointer is over its row, and a button in it copies the hash',
    `${branchAboutText} / ${branchNativeTip} / ${branchAboutStays} / ${branchHash}`,
  );

  // The box is gone while the menu of a branch is open, also when the
  // pointer moves to another row.
  await branchRow('fix/batch-limit').hover();
  await branchAbout.waitFor();
  await branchRow('fix/batch-limit').click({ button: 'right' });
  await page.locator('.menu').waitFor();
  const aboutUnderMenu = await branchAbout.count();
  await branchRow('main').hover();
  const aboutOfOtherRow = await branchAbout.count();
  await page.keyboard.press('Escape');
  await page.locator('.menu').waitFor({ state: 'detached' });
  check(
    aboutUnderMenu === 0 && aboutOfOtherRow === 0,
    'the box about a branch is not shown while the menu of a branch is open',
    `${aboutUnderMenu} / ${aboutOfOtherRow}`,
  );

  // In a window that ends just below the last branch, the box about that
  // branch is moved up until all of it is in the window.
  const lastBranch = await branchRows.nth(4).boundingBox();
  const windowSize = page.viewportSize();
  const shortHeight = Math.ceil(lastBranch.y + lastBranch.height + 4);
  await page.setViewportSize({ width: windowSize.width, height: shortHeight });
  await page.mouse.move(700, 100);
  await branchRows.nth(4).hover();
  await branchAbout.waitFor();
  const lowBox = await branchAbout.boundingBox();
  await page.mouse.move(700, 100);
  await branchAbout.waitFor({ state: 'detached' });
  await page.setViewportSize(windowSize);
  check(
    lowBox.y >= 0 && lowBox.y + lowBox.height <= shortHeight,
    'the box about a branch low in the window stays inside the window',
    `${lowBox.y} + ${lowBox.height} of ${shortHeight}`,
  );

  // The search box cuts the list down to the branches that hold the
  // words, in their name or in the name of the author of their newest
  // commit.
  await page.getByRole('button', { name: 'Find in the branches' }).click();
  const branchBox = page.locator('.side-search input');
  await branchBox.waitFor();
  await branchBox.fill('ORIGIN');
  const byRemote = await branchNames();
  const branchCount = (
    await page.locator('.side-search .muted').innerText()
  ).trim();
  await branchBox.fill('batch fix');
  const byWords = await branchNames();
  await branchBox.fill('ada');
  const byBranchAuthor = await branchNames();
  await branchBox.fill('origin reader');
  const byNameAndAuthor = await branchNames();
  await branchBox.fill('no such branch');
  const noBranch = (await page.locator('.changes-note').innerText()).trim();
  await page.keyboard.press('Escape');
  await branchRows.nth(4).waitFor();
  check(
    byRemote === 'origin/main [remote]|origin/topic [remote]' &&
      branchCount === '2' &&
      byWords === 'fix/batch-limit' &&
      byBranchAuthor === 'fix/batch-limit|release' &&
      byNameAndAuthor === 'origin/main [remote]|origin/topic [remote]' &&
      noBranch === 'No branch has these words.' &&
      (await page.locator('.side-search').count()) === 0 &&
      (await sidebarTop('.branch-log')) === topOfTree,
    'the search box of the Branches tab finds branches by their name and by the author of their newest commit, and Escape shows them all again',
    `${byRemote} / ${branchCount} / ${byWords} / ${byBranchAuthor} / ${byNameAndAuthor} / ${noBranch}`,
  );

  // A branch that was made outside the app is in the list when the window
  // comes to the front again. Making a branch changes neither the changed
  // files nor the branch and the commit that are checked out, so git's
  // answer about those is the same as before.
  await page.evaluate(() => {
    window.__mockBranches = [
      ...window.__mockBranches,
      {
        name: 'made-outside',
        commit: 'b5'.padEnd(40, '0'),
        time: Math.floor(Date.now() / 1000) - 60 * 86_400,
        author: 'Ada Writer',
        summary: 'Start outside',
      },
    ];
  });
  const beforeFocus = await branchRow('made-outside').count();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await branchRow('made-outside').waitFor();
  await page.evaluate(() => {
    window.__mockBranches = window.__mockBranches.filter(
      (branch) => branch.name !== 'made-outside',
    );
    window.dispatchEvent(new Event('focus'));
  });
  await branchRow('made-outside').waitFor({ state: 'detached' });
  check(
    beforeFocus === 0 && (await branchRows.count()) === 5,
    'a branch that was made or deleted outside the app is listed or gone when the window comes to the front',
    `${beforeFocus} before, ${await branchRows.count()} rows after`,
  );

  // The menu of a branch switches to it or selects it for compare. The
  // branch that is checked out cannot be switched to.
  await branchRow('fix/batch-limit').click({ button: 'right' });
  await page.locator('.menu').waitFor();
  const plainMenu = await menuLabels();
  await page.keyboard.press('Escape');
  await branchRow('main').click({ button: 'right' });
  await page.locator('.menu').waitFor();
  const currentCannot = await menuItem('Switch to the branch').isDisabled();
  await menuItem('Select for compare').click();
  await branchRow('main').locator('.log-merge.picked').waitFor();
  // The cross after the word "compare" takes the choice back: the word is
  // gone, and no other branch offers to compare with `main`. The row keeps
  // its height while it has the word with the cross.
  const rowWithWord = await branchRow('main').evaluate(
    (row) => row.getBoundingClientRect().height,
  );
  const unpickButton = branchRow('main').getByRole('button', {
    name: 'Do not compare with this branch',
  });
  // While the pointer is over the cross, the app's own label is above it,
  // and the box about the row is not shown. The box is back when the
  // pointer moves from the cross to the rest of the row.
  await unpickButton.hover();
  const unpickLabel = page.locator('.job-tip');
  await unpickLabel.waitFor();
  const labelBox = await unpickLabel.boundingBox();
  const crossBox = await unpickButton.boundingBox();
  const unpickTip = {
    text: (await unpickLabel.innerText()).trim(),
    above: labelBox.y + labelBox.height <= crossBox.y,
    boxes: await branchAbout.count(),
    title: await unpickButton.getAttribute('title'),
  };
  await branchRow('main').locator('.log-detail').hover();
  await branchAbout.waitFor();
  const labelsOnRow = await unpickLabel.count();
  check(
    unpickTip.text === 'Do not compare with this branch' &&
      unpickTip.above &&
      unpickTip.boxes === 0 &&
      unpickTip.title === null &&
      labelsOnRow === 0,
    'the cross after the word "compare" shows the app\'s own label in place of the box about the branch',
    `${JSON.stringify(unpickTip)} / ${labelsOnRow}`,
  );
  await unpickButton.click();
  await branchRow('main')
    .locator('.log-merge.picked')
    .waitFor({ state: 'detached' });
  await branchRow('fix/batch-limit').click({ button: 'right' });
  await page.locator('.menu').waitFor();
  const menuAfterUnpick = await menuLabels();
  await page.keyboard.press('Escape');
  check(
    rowWithWord === 50 &&
      menuAfterUnpick === 'Switch to the branch|Select for compare' &&
      (await branchNames()).startsWith('main [current]|'),
    'the cross after the word "compare" takes the choice of a branch for compare back',
    `${rowWithWord} / ${menuAfterUnpick} / ${await branchNames()}`,
  );
  await branchRow('main').click({ button: 'right' });
  await menuItem('Select for compare').click();
  await branchRow('main').locator('.log-merge.picked').waitFor();
  const ownMenu = async () => {
    await branchRow('main').click({ button: 'right' });
    await page.locator('.menu').waitFor();
    const labels = await menuLabels();
    await page.keyboard.press('Escape');
    return labels;
  };
  const menuOfPicked = await ownMenu();
  await branchRow('fix/batch-limit').click({ button: 'right' });
  await page.locator('.menu').waitFor();
  const menuAfterPick = await menuLabels();
  check(
    plainMenu === 'Switch to the branch|Select for compare' &&
      currentCannot &&
      menuOfPicked === plainMenu &&
      menuAfterPick ===
        'Switch to the branch|Select for compare|Compare with main' &&
      (await branchNames()).startsWith('main [current,compare]|'),
    'the menu of a branch switches to it or selects it for compare, and every other branch can then be compared with the selected one',
    `${plainMenu} / ${currentCannot} / ${menuOfPicked} / ${menuAfterPick} / ${await branchNames()}`,
  );

  // The comparison lists the files that differ, in place of the branches.
  // The branch that was selected for compare, `main`, is the one whose
  // changes are shown, and the foot names the two branches as a pull
  // request does: the branch with the changes, then the branch it is
  // compared with.
  await menuItem('Compare with main').click();
  await changeRow('quota.go').waitFor();
  const backToBranches = page.getByRole('button', {
    name: 'Back to the branches',
  });
  check(
    (await branchRows.count()) === 0 &&
      (await changeNames()) === 'diffs/|  price.go M|  quota.go A|go.mod D' &&
      (await page.locator('.changes-what').innerText())
        .replace(/\s+/g, ' ')
        .trim() === 'main → fix/batch-limit' &&
      (await page.locator('.changes-count').innerText()).trim() === '3 files' &&
      (await backToBranches.count()) === 1 &&
      (await sidebarTop('.changes-tree')) === topOfTree,
    'comparing two branches lists the files that differ, with a button that goes back to the branches',
    `${await changeNames()} / ${await page.locator('.changes-what').innerText()}`,
  );

  // The foot has a button that exchanges the two branches. What `main`
  // added is then what `fix/batch-limit` lacks, and the other way round.
  const footNames = async () =>
    (await page.locator('.changes-what').innerText())
      .replace(/\s+/g, ' ')
      .trim();
  const swapBranches = page.getByRole('button', {
    name: 'Swap the two branches',
  });
  // The button is directly after the names, and the button for the view of
  // a pull request is further right, in front of the count of files.
  const footOrder = await page.evaluate(() => {
    const box = (selector) =>
      document.querySelector(selector).getBoundingClientRect();
    const names = box('.changes-foot .changes-what');
    const swap = box('.changes-foot [aria-label="Swap the two branches"]');
    const request = box(
      '.changes-foot [aria-label="Compare as a pull request"]',
    );
    const count = box('.changes-foot .changes-count');
    return {
      afterNames: Math.round(swap.left - names.right),
      swapFirst: swap.right <= request.left,
      requestBeforeCount: request.right <= count.left,
    };
  });
  check(
    footOrder.afterNames >= 0 &&
      footOrder.afterNames <= 10 &&
      footOrder.swapFirst &&
      footOrder.requestBeforeCount,
    'the swap button is directly after the names of the two branches',
    JSON.stringify(footOrder),
  );
  // While the pointer is over the names, a box of the app above the foot has
  // both names and says which commits are compared.
  const footWhat = page.locator('.changes-foot .changes-what');
  await footWhat.hover();
  const footAbout = page.locator('.changes-whole');
  await footAbout.waitFor();
  const footAboutText = (await footAbout.innerText()).replace(/\s+/g, ' ');
  const footAboutBox = await footAbout.boundingBox();
  const footWhatBox = await footWhat.boundingBox();
  const footNativeTip = await footWhat.getAttribute('title');
  await shot('12x-compared-about');
  await page.mouse.move(700, 400);
  await footAbout.waitFor({ state: 'detached' });
  check(
    footAboutText.trim() ===
      'main → fix/batch-limit main at b100000 compared with fix/batch-limit at b200000' &&
      footAboutBox.y >= 0 &&
      footAboutBox.y + footAboutBox.height <= footWhatBox.y &&
      footNativeTip === null,
    'a box above the foot of a comparison has the names of the two branches and the commits that are compared',
    `${footAboutText} / ${JSON.stringify(footAboutBox)} / ${footNativeTip}`,
  );
  // The two buttons have the app's own label, which is drawn above the
  // button and inside the window, and not the tooltip of the system.
  await swapBranches.hover();
  const footTips = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('.changes-foot .tb-btn')];
    const swap = buttons[0];
    const label = getComputedStyle(swap, '::after');
    const at = swap.getBoundingClientRect();
    return {
      tips: buttons.map((button) => button.dataset.tip),
      titles: buttons.filter((button) => button.hasAttribute('title')).length,
      shown: label.display,
      above: parseFloat(label.bottom) > at.height,
    };
  });
  await page.mouse.move(700, 400);
  check(
    footTips.tips.join('|') ===
      'Swap the two branches|Pull request view: only what the first branch changed' &&
      footTips.titles === 0 &&
      footTips.shown === 'block' &&
      footTips.above,
    "the buttons of the foot show the app's own label above them",
    JSON.stringify(footTips),
  );
  await swapBranches.click();
  await page.locator('.changes-what', { hasText: /^fix/ }).waitFor();
  await page
    .locator('.changes-tree .row[data-git="deleted"]')
    .first()
    .waitFor();
  const swapped = { names: await footNames(), files: await changeNames() };
  await swapBranches.click();
  await page.locator('.changes-what', { hasText: /^main/ }).waitFor();
  await changeRow('quota.go').locator('..').waitFor();
  await page.waitForFunction(
    () =>
      document.querySelector('.changes-tree .row[data-git="added"] .name')
        ?.textContent === 'quota.go',
  );
  check(
    swapped.names === 'fix/batch-limit → main' &&
      swapped.files === 'diffs/|  price.go M|  quota.go D|go.mod A' &&
      (await footNames()) === 'main → fix/batch-limit' &&
      (await changeNames()) === 'diffs/|  price.go M|  quota.go A|go.mod D',
    'the swap button exchanges the two branches of a comparison',
    `${JSON.stringify(swapped)} / ${await footNames()} / ${await changeNames()}`,
  );

  // The other button of the foot shows only what `main` changed since it
  // parted from the other branches, as a pull request does. A file of that
  // list has a tab of its own, and its bar says what is shown.
  const asRequest = page.getByRole('button', {
    name: 'Compare as a pull request',
  });
  const pressedBefore = await asRequest.getAttribute('aria-pressed');
  await asRequest.click();
  await page.locator('.changes-count', { hasText: '1 file' }).waitFor();
  const request = {
    pressed: await asRequest.getAttribute('aria-pressed'),
    names: await footNames(),
    files: await changeNames(),
  };
  await changeRow('quota.go').click();
  await page.locator('.diff-line.added').first().waitFor();
  request.bar = await barText();
  request.where = await tabOn.locator('.where').textContent();
  request.tabs = await page
    .locator('.file-tab')
    .filter({ hasText: 'quota.go' })
    .count();
  // That tab is closed again with its menu, so that the row of file tabs
  // is as the next steps expect it.
  await tabOn.click({ button: 'right' });
  await page
    .locator('.menu .menu-label')
    .getByText('Close', { exact: true })
    .click();
  await page.waitForFunction(
    () =>
      ![...document.querySelectorAll('.file-tab .name')].some(
        (name) => name.textContent === 'quota.go',
      ),
  );
  await asRequest.click();
  await page.locator('.changes-count', { hasText: '3 files' }).waitFor();
  check(
    pressedBefore === 'false' &&
      request.pressed === 'true' &&
      request.names === 'main → fix/batch-limit' &&
      request.files === 'diffs/|  quota.go A' &&
      request.bar ===
        'main → fix/batch-limit all files · changes since the branches parted · created the file' &&
      request.where === 'main → fix/batch-limit' &&
      request.tabs === 1 &&
      (await asRequest.getAttribute('aria-pressed')) === 'false' &&
      (await changeNames()) === 'diffs/|  price.go M|  quota.go A|go.mod D',
    'the pull request button lists only what the branch changed since the two parted, and a second click shows every difference again',
    `${pressedBefore} / ${JSON.stringify(request)} / ${await changeNames()}`,
  );

  // A file of the comparison opens a change tab with the version of each
  // branch.
  await changeRow('quota.go').click();
  await page.locator('.diff-line.added').first().waitFor();
  const comparedBar = await barText();
  const comparedTab = {
    name: await tabOn.locator('.name').textContent(),
    where: await tabOn.locator('.where').textContent(),
    tag: (await page.locator('.crumb-tag').innerText()).trim(),
    counts: (await page.locator('.diff-counts').innerText()).replace(
      /\s+/g,
      ' ',
    ),
    selected: (await changeRow('quota.go').getAttribute('class')).includes(
      'selected',
    ),
    explain: await page.getByRole('button', { name: /^Explain/ }).count(),
  };
  check(
    comparedBar === 'main → fix/batch-limit all files · created the file' &&
      comparedTab.name === 'quota.go' &&
      comparedTab.where === 'main → fix/batch-limit' &&
      comparedTab.tag === 'main → fix/batch-limit' &&
      comparedTab.counts === '+3 −0' &&
      comparedTab.selected &&
      comparedTab.explain === 0,
    'a file of the comparison opens a change tab that names the two branches',
    `${comparedBar} / ${JSON.stringify(comparedTab)}`,
  );
  await shot('12x-branches-compared');
  await changeRow('price.go').click();
  await page.locator('.diff-line.removed').first().waitFor();
  check(
    (await texts('removed')) === 'const Quota = 10' &&
      (await texts('added')) === 'const Quota = 20' &&
      (await barText()) === 'main → fix/batch-limit all files',
    'a file both branches have is compared with the old version from the first branch and the new version from the second',
    `${await texts('removed')} / ${await texts('added')} / ${await barText()}`,
  );

  // The toolbar of a change tab has the button that copies the path.
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (text) => {
      window.__copied = text;
    };
  });
  await page.locator('.toolbar .copy-path').click();
  await page.locator('.toolbar .copy-path[data-tip="Copied"]').waitFor();
  check(
    (await page.evaluate(() => window.__copied)) === 'diffs/price.go' &&
      (await page.locator('.toolbar .copy-path').count()) === 1,
    'the copy button in the toolbar of a change tab copies the path of its file',
    await page.evaluate(() => window.__copied),
  );

  // The search box finds files of the comparison, and the back button
  // shows the branches again.
  await page
    .getByRole('button', { name: 'Find files or changed text' })
    .click();
  await page.locator('.side-search input').fill('QUOTA');
  const comparedFound = await changeNames();
  // The same box finds text in the lines that differ.
  await page.getByRole('button', { name: 'Text in files' }).click();
  await page.locator('.side-search input').fill('const limit');
  const comparedHits = page.locator('.changes-tree .hit-line');
  await comparedHits.first().waitFor();
  const comparedLines = (await comparedHits.allTextContents()).join();
  await page.getByRole('button', { name: 'File name' }).click();
  await page.keyboard.press('Escape');
  await changeRow('go.mod').waitFor();
  await backToBranches.click();
  await branchRows.nth(4).waitFor();
  check(
    comparedFound === 'diffs/|  quota.go A' &&
      /^\+\d+(,[+−]\d+)*$/.test(comparedLines) &&
      (await backToBranches.count()) === 0 &&
      (await branchNames()).startsWith('main [current,compare]|'),
    'the search box finds the files of a comparison, and the back button shows the branches again',
    `${comparedFound} / ${comparedLines} / ${await branchNames()}`,
  );

  // The link "all files" of the change tab lists the comparison again,
  // also from another tab of the sidebar.
  await filesTab.click();
  await fileTree.waitFor();
  await page.locator('.diff-what').getByText('all files').click();
  await changeRow('quota.go').waitFor();
  check(
    (await branchesTab.getAttribute('aria-selected')) === 'true' &&
      (await changeNames()) === 'diffs/|  price.go M|  quota.go A|go.mod D',
    'the link "all files" of a compared file lists the comparison in the Branches tab',
    await changeNames(),
  );
  await backToBranches.click();
  await branchRows.nth(4).waitFor();

  // Switching checks the branch out. The list then has it first, and the
  // title bar names it.
  await branchRow('fix/batch-limit').click({ button: 'right' });
  await menuItem('Switch to the branch').click();
  await page
    .locator('.toast', { hasText: 'Switched to fix/batch-limit' })
    .waitFor();
  await branchRow('fix/batch-limit').locator('.log-merge').waitFor();
  check(
    (await branchNames()).startsWith(
      'fix/batch-limit [current]|main [compare]|release|',
    ) &&
      (await page.locator('.titlebar .title-branch .name').innerText()) ===
        'fix/batch-limit' &&
      JSON.stringify(await page.evaluate(() => window.__mockSwitches)) ===
        JSON.stringify(['refs/heads/fix/batch-limit']),
    'switching to a branch checks it out, and the list and the title bar show it',
    `${await branchNames()} / ${JSON.stringify(await page.evaluate(() => window.__mockSwitches))}`,
  );

  // While git switches, the row says so and no second switch can start.
  await page.evaluate(() => (window.__mockSwitchDelay = 600));
  await branchRow('release').click({ button: 'right' });
  await menuItem('Switch to the branch').click();
  await branchRow('release')
    .locator('.log-merge', { hasText: 'switching…' })
    .waitFor();
  await branchRow('main').click({ button: 'right' });
  await page.locator('.menu').waitFor();
  const secondCannot = await menuItem('Switch to the branch').isDisabled();
  await page.keyboard.press('Escape');
  await page.locator('.toast', { hasText: 'Switched to release' }).waitFor();
  await page.evaluate(() => delete window.__mockSwitchDelay);
  check(
    secondCannot && (await branchNames()).startsWith('release [current]|'),
    'a branch says that git is switching to it, and no other switch can start meanwhile',
    `${secondCannot} / ${await branchNames()}`,
  );

  // When git refuses, a dialog shows what git printed, and the branch
  // stays as it is.
  const refusal =
    'error: Your local changes to the following files would be ' +
    'overwritten by checkout:\n\tdiffs/price.go\nPlease commit your ' +
    'changes or stash them before you switch branches.\nAborting';
  await page.evaluate((text) => (window.__mockSwitchFails = text), refusal);
  await branchRow('main').click({ button: 'right' });
  await menuItem('Switch to the branch').click();
  const refused = page.locator('.dialog.prompt');
  await refused.waitFor();
  const refusedSays = {
    title: await refused.locator('h2').textContent(),
    output: await refused.locator('.prompt-output').textContent(),
    breaks: await refused
      .locator('.prompt-output')
      .evaluate((box) => getComputedStyle(box).whiteSpace),
  };
  await refused.getByRole('button', { name: 'OK', exact: true }).click();
  await refused.waitFor({ state: 'detached' });
  await page.evaluate(() => delete window.__mockSwitchFails);
  check(
    refusedSays.title === 'Git did not switch to main.' &&
      refusedSays.output === refusal &&
      refusedSays.breaks === 'pre-wrap' &&
      (await branchNames()).startsWith('release [current]|'),
    'when git refuses to switch, a dialog shows what git printed and the branch stays',
    JSON.stringify(refusedSays),
  );

  // A remote-tracking branch is switched to as a local branch that
  // follows it.
  await branchRow('origin/topic').click({ button: 'right' });
  await menuItem('Switch to the branch').click();
  await page
    .locator('.toast', {
      hasText: 'Switched to a local branch that follows origin/topic',
    })
    .waitFor();
  check(
    (await page.evaluate(() => window.__mockSwitches.at(-1))) ===
      'refs/remotes/origin/topic' &&
      (await page.locator('.titlebar .title-branch .name').innerText()) ===
        'topic',
    'switching to a remote branch checks out a local branch that follows it',
  );
  await page.evaluate(() => {
    delete window.__mockBranches;
    delete window.__mockGitBranch;
    delete window.__mockSwitches;
    window.dispatchEvent(new Event('focus'));
  });
  await branchRow('batch-limit').waitFor();
  // `main` is still the branch that was selected for compare.
  check(
    (await branchNames()) ===
      'main [current,compare]|batch-limit|origin/main [remote]',
    'the list of branches is read again when git gives another answer',
    await branchNames(),
  );
  // The two change tabs of the comparison are closed with the menu of
  // each tab, so that the row of file tabs is as it was before. The tab of
  // `price.go` itself stays.
  const comparedTabs = page.locator('.file-tab').filter({
    has: page.locator('.where', { hasText: 'fix/batch-limit' }),
  });
  const comparedOpen = await comparedTabs.count();
  for (let left = comparedOpen; left > 0; left--) {
    await comparedTabs.first().click({ button: 'right' });
    await page
      .locator('.menu .menu-label')
      .getByText('Close', { exact: true })
      .click();
    await page.waitForFunction(
      (count) =>
        [...document.querySelectorAll('.file-tab .where')].filter((where) =>
          where.textContent.includes('fix/batch-limit'),
        ).length === count,
      left - 1,
    );
  }
  const ownTabs = await page
    .locator('.file-tab')
    .filter({ hasText: 'price.go' })
    .filter({ hasNot: page.locator('.where') })
    .count();
  check(
    comparedOpen === 2 && ownTabs === 1,
    'closing the change tabs of a comparison leaves the tab of the file itself',
    `${comparedOpen} compared, ${ownTabs} of the file`,
  );
  await commitsTab.click();
  await logRows.filter({ hasText: 'Add two prices' }).waitFor();

  // ---- the hash in the card about the last change of a line
  // The commit of that card is given a message that is longer than the bar
  // of the diff view is wide.
  const longSummary =
    'Refuse an order when the batch is full, and say so in the answer, ' +
    'so that the caller can tell a full batch from an order that is wrong ' +
    'and can send the order again when the batch has been flushed';
  await page.evaluate((summary) => {
    window.__mockGitCommits['9dbe5110c0ffee00000000000000000000000001'] = {
      author: 'Ada Writer',
      time: Math.floor(Date.now() / 1000) - 8 * 86_400,
      summary,
      body: '',
      files: [
        {
          path: 'art/guide.md',
          status: 'modified',
          oldText: '# Guide\n',
          newText: '# Guide\n\nRead this first.\n',
        },
      ],
    };
  }, longSummary);
  await page
    .locator('.file-tab')
    .filter({ hasText: 'guide.md' })
    .filter({ hasNot: page.locator('.where') })
    .click();
  await page.locator('.source-line').first().waitFor();
  if ((await page.locator('.source-blame').count()) === 0)
    await page.locator('.source-line[data-line="3"] .source-num').click();
  await page.locator('.source-blame').waitFor();
  await page.locator('.source-blame').hover();
  await page.mouse.move(600, 300);
  await page.locator('.source-blame').hover();
  await page.locator('.blame-card').waitFor();
  await page.locator('.blame-commit').click();
  await changeRow('guide.md').waitFor();
  check(
    (await page.locator('.blame-card').count()) === 0 &&
      (await page.locator('.changes-what').innerText()).includes(longSummary) &&
      (await changeNames()) === 'art/|  guide.md M',
    'a click on the hash in the card about the last change of a line lists the files of that commit',
    await changeNames(),
  );
  // The foot of the list is one line. The words about the commit are cut
  // short, and the box above the foot has all of them.
  const foot = await page.evaluate(() => {
    const what = document.querySelector('.changes-what');
    const count = document.querySelector('.changes-count');
    return {
      height: Math.round(
        document.querySelector('.changes-foot').getBoundingClientRect().height,
      ),
      cut: what.scrollWidth > what.clientWidth,
      countWhole: count.scrollWidth <= count.clientWidth,
    };
  });
  await page.locator('.changes-foot').hover();
  await page.locator('.changes-whole').waitFor();
  const aboutCommit = await page.locator('.changes-whole').innerText();
  const aboutInWindow = await page.locator('.changes-whole').evaluate((box) => {
    const at = box.getBoundingClientRect();
    return at.left >= 0 && at.right <= window.innerWidth && at.top >= 0;
  });
  await shot('12t-commit-foot');
  await page.mouse.move(700, 500);
  check(
    foot.height === 26 &&
      foot.cut &&
      foot.countWhole &&
      (await sidebarTop('.changes-tree')) === topOfTree &&
      aboutInWindow &&
      aboutCommit.includes(longSummary) &&
      aboutCommit.includes('Ada Writer') &&
      aboutCommit.includes('9dbe5110c0ffee00000000000000000000000001') &&
      (await page.locator('.changes-whole').count()) === 0,
    'the foot of the list is one line, and everything about the commit is shown while the pointer is over it',
    `${JSON.stringify(foot)} ${aboutInWindow} ${aboutCommit}`,
  );
  await changeRow('guide.md').click();
  await page.locator('.file-tab.on .where', { hasText: '9dbe511' }).waitFor();
  await page.locator('.diff-line.added').first().waitFor();
  const fits = await page.evaluate(() => {
    const box = (selector) =>
      document.querySelector(selector).getBoundingClientRect();
    const title = document.querySelector('.diff-title');
    const rest = document.querySelector('.diff-rest');
    return {
      cut: title.scrollWidth > title.clientWidth,
      hash: Math.round(box('.diff-hash').width),
      hashWhole:
        document.querySelector('.diff-hash').scrollWidth <=
        document.querySelector('.diff-hash').clientWidth,
      restWhole: rest.scrollWidth <= rest.clientWidth,
      inBar: box('.diff-rest').right <= box('.diff-counts').left,
      line: Math.round(box('.diff-bar').height),
    };
  });
  await page.locator('.diff-title').hover();
  await page.locator('.diff-whole').waitFor();
  const longWhole = await page.locator('.diff-whole').innerText();
  await shot('12s-long-commit-message');
  await page.mouse.move(700, 500);
  check(
    fits.cut &&
      fits.hash > 40 &&
      fits.hashWhole &&
      fits.restWhole &&
      fits.inBar &&
      longWhole.includes(longSummary),
    'a long commit message is cut short, the hash and the author keep their room, and the whole message is shown while the pointer is over it',
    JSON.stringify(fits),
  );

  // ---- discussions about a change
  // The panel on the right of the diff view holds the discussions about
  // the change, and no references.
  const talk = page.locator('.source-panel');
  const talkBox = talk.locator('.ask-box textarea');
  const talkAsk = talk.getByRole('button', { name: 'Ask', exact: true });
  const lastAsk = () => page.evaluate(() => window.__mockLastAsk);
  const answers = () => talk.locator('.ask-a:not(.waiting)').count();
  // Asks `text` in the panel and waits for the answer. The first question
  // after the page was loaded asks about .gitignore before it is sent.
  const askInTalk = async (text) => {
    const before = await answers();
    await talkBox.fill(text);
    await talkAsk.click();
    const ignore = page.getByRole('dialog').getByText('to .gitignore?');
    await ignore.or(talk.locator('.ask-q').last()).first().waitFor();
    if (await ignore.count())
      await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.waitForFunction(
      (count) =>
        document.querySelectorAll('.source-panel .ask-a:not(.waiting)').length >
        count,
      before,
    );
  };
  const c3 = 'c3'.padEnd(40, '0');
  await page
    .locator('.file-tab')
    .filter({ hasText: 'price.go' })
    .filter({ hasNot: page.locator('.where') })
    .click();
  await barHas('Add two prices');
  // The panel beside the diff view is the panel of the source view. Its
  // first section is "References", which is closed to its heading while no
  // name is selected, and its second section holds the discussion about
  // the change.
  const talkHeads = talk.locator('.sp-toggle');
  check(
    (await talk.count()) === 1 &&
      (await talkHeads.count()) === 2 &&
      /references/i.test(await talkHeads.first().innerText()) &&
      (await talkHeads.first().getAttribute('aria-expanded')) === 'false' &&
      /discussion/i.test(await talkHeads.last().innerText()) &&
      (await talkHeads.last().getAttribute('aria-expanded')) === 'true' &&
      (await talk.locator('.symbol-panel').count()) === 0 &&
      (await talk.locator('.chip').allTextContents())
        .map((text) => text.trim())
        .join('|') === 'This file|Whole commit',
    'the panel beside the diff view has the two sections of the source view, with the references closed and the discussion about the change open',
    await talk.innerText(),
  );
  await page
    .getByRole('button', { name: 'Discuss the changes of this file' })
    .click();
  const boxFocused = await talkBox.evaluate(
    (box) => document.activeElement === box,
  );
  await askInTalk('Why were these two prices added?');
  const aboutFile = await lastAsk();
  check(
    boxFocused &&
      aboutFile.change.commit === c3 &&
      aboutFile.change.path === 'diffs/price.go' &&
      aboutFile.change.old.commit === c3 + '^' &&
      aboutFile.change.new.commit === c3 &&
      !aboutFile.scope &&
      (await talk.locator('.ask-a').last().innerText()).includes(
        'The commit c300000 changes price.go.',
      ),
    'the toolbar button asks about what the commit did to the file on screen',
    JSON.stringify(aboutFile),
  );

  // "Explain this commit" asks at once, about every file of the commit.
  await page.getByRole('button', { name: 'Explain this commit' }).click();
  await talk.locator('.ask-a.waiting').waitFor();
  const continues = await talk.locator('.ask-a.waiting .ask-who').innerText();
  await page.waitForFunction(
    () => !document.querySelector('.source-panel .ask-a.waiting'),
  );
  const askedCommit = await lastAsk();
  check(
    (await talk.locator('.chip.on').innerText()).trim() === 'Whole commit' &&
      askedCommit.change.commit === c3 &&
      !askedCommit.change.path &&
      askedCommit.text === 'Explain this commit: what it changes and why.' &&
      continues.includes('continues the conversation') &&
      (await talk.locator('.ask-a').last().innerText()).includes(
        'The commit c300000 changes several files.',
      ),
    '"Explain this commit" asks about the whole commit at once, in the conversation of that commit',
    `${continues} / ${JSON.stringify(askedCommit)}`,
  );
  await page.getByRole('button', { name: 'Explain this commit' }).click();
  await page.waitForTimeout(300);
  check(
    (await talk.locator('.ask-a').count()) === 1 &&
      (await talk.locator('.ask-a.waiting').count()) === 0,
    'a commit that was explained is not explained again',
  );
  await shot('12u-explain-commit');

  // Selected lines of the diff are sent with a question about the file.
  const addedText = page.locator('.diff-line.added .source-text');
  const from = await addedText.first().boundingBox();
  const to = await addedText.nth(1).boundingBox();
  await page.mouse.move(from.x + 1, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width, to.y + to.height / 2, { steps: 6 });
  await page.mouse.up();
  const selectBar = page.locator('.select-bar');
  await selectBar.waitFor();
  // The bar of the diff view is at the right edge of the code as well,
  // level with the first selected row.
  const diffBarAt = await page.evaluate(() => {
    const code = document.querySelector('.diff-panes').getBoundingClientRect();
    const box = document.querySelector('.select-bar').getBoundingClientRect();
    const first = document
      .querySelector('.diff-line.added')
      .getBoundingClientRect();
    return {
      fromRight: Math.round(code.right - box.right),
      level: Math.round(box.top - first.top),
    };
  });
  check(
    diffBarAt.fromRight === 60 && Math.abs(diffBarAt.level) <= 1,
    'the bar for selected lines of a diff is at the right edge of the code, level with the first selected row',
    JSON.stringify(diffBarAt),
  );
  const barLabel = (await selectBar.locator('.what').innerText()).trim();
  await selectBar.getByRole('button', { name: 'Discuss' }).click();
  await talk.locator('.ask-box .pill').waitFor();
  const pill = (await talk.locator('.ask-box .pill').innerText()).trim();
  const chipOn = (await talk.locator('.chip.on').innerText()).trim();
  await askInTalk('What are these for?');
  const aboutLines = await lastAsk();
  check(
    barLabel === 'new 51–52' &&
      pill.startsWith('new 51–52') &&
      chipOn === 'This file' &&
      aboutLines.about.lines.newStart === 51 &&
      aboutLines.about.lines.newEnd === 52 &&
      aboutLines.about.lines.oldStart == null &&
      aboutLines.about.lines.text === '+const Extra = 1\n+const More = 2' &&
      (await talk.locator('.ask-box .pill').count()) === 0 &&
      (await selectBar.count()) === 0 &&
      (await talk.locator('.ask-a').last().innerText()).includes(
        'You selected 2 lines.',
      ),
    'selected lines of the diff are sent with the next question about the file',
    `${barLabel} / ${pill} / ${JSON.stringify(aboutLines.about)}`,
  );

  // A change tab has the same panel. An agent that cannot read git is not
  // asked about a change.
  await page.locator('.file-tab').filter({ hasText: 'legacy.go' }).click();
  await page.locator('.file-tab.on .name.gone').waitFor();
  await page
    .getByRole('button', { name: 'Discuss the changes of this file' })
    .click();
  await askInTalk('Why was this file deleted?');
  const aboutDeleted = await lastAsk();
  await page.evaluate(() => (window.__mockNoGit = true));
  await talkBox.fill('And who used it?');
  await talkAsk.click();
  await page
    .locator('.toast.error', { hasText: 'cannot read git history' })
    .waitFor();
  await page.evaluate(() => delete window.__mockNoGit);
  check(
    aboutDeleted.change.commit === c3 &&
      aboutDeleted.change.path === 'diffs/legacy.go' &&
      aboutDeleted.change.old.commit === c3 + '^' &&
      !aboutDeleted.change.new &&
      (await talkBox.inputValue()) === 'And who used it?',
    'a change tab has the discussions about its file, and an agent without git is not asked',
    JSON.stringify(aboutDeleted),
  );
  await talkBox.fill('');

  // The dialog that lists every discussion goes to a discussion about a
  // change as well: from the tab of a file, it opens the change tab of the
  // file the discussion is about, with the discussion beside the diff.
  {
    const pick = page.locator('.dialog.quick[aria-label="Go to a discussion"]');
    await page
      .locator('.file-tab')
      .filter({ hasText: 'guide.md' })
      .filter({ hasNot: page.locator('.where') })
      .click();
    await page.locator('.file-tab.on', { hasText: 'guide.md' }).waitFor();
    await page.keyboard.press('Control+Shift+D');
    await pick.locator('.input').fill('file deleted');
    await pick.locator('.quick-row').first().waitFor();
    const found = {
      title: await pick.locator('.quick-row .name').first().textContent(),
      where: (
        await pick
          .locator('.quick-row')
          .first()
          .locator('.where > *')
          .allTextContents()
      ).join('|'),
      kind: await pick.locator('.quick-row .nav-tag').first().textContent(),
    };
    await page.keyboard.press('Enter');
    await pick.waitFor({ state: 'detached' });
    await page.locator('.file-tab.on .name.gone').waitFor();
    await talk.locator('.ask-q').first().waitFor();
    check(
      found.title === 'Why was this file deleted?' &&
        found.where === 'legacy.go|commit c300000|diffs' &&
        found.kind === 'change' &&
        (await tabOn.locator('.name').textContent()) === 'legacy.go' &&
        (await talk.locator('.ask-q').first().innerText()).includes(
          'Why was this file deleted?',
        ),
      'choosing a discussion about a change opens the change tab of its file, with the discussion beside the diff',
      JSON.stringify(found),
    );
  }

  // The change tabs are closed, and the workspace is as it was before.
  for (;;) {
    const tab = page
      .locator('.file-tab')
      .filter({ has: page.locator('.where') });
    const left = await tab.count();
    if (!left) break;
    await tab.first().locator('.file-tab-close').click();
    await page.waitForFunction(
      (count) =>
        document.querySelectorAll('.file-tab .where').length === count - 1,
      left,
    );
  }
  await filesTab.click();
  await fileTree.waitFor();
  await page.locator('.file-tab').filter({ hasText: 'price.go' }).click();
  await page.locator('.diff-line').first().waitFor();
  await changesButton.click();
  await page.locator('.source-line').first().waitFor();

  // The diff view shows the text of the two versions before their colours
  // are worked out. The colours are worked out in a worker. Here every
  // message to a worker is sent 300 ms late, so the colours cannot be
  // there when the rows are first drawn.
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    window.__sendToWorker = send;
    Worker.prototype.postMessage = function (...message) {
      setTimeout(() => send.apply(this, message), 300);
    };
    const seen = (window.__diffSeen = { text: 0, colours: 0 });
    const look = (now) => {
      const codes = [...document.querySelectorAll('.diff-line .source-text')];
      if (!seen.text && codes.some((code) => code.textContent.trim()))
        seen.text = now;
      if (codes.some((code) => code.querySelector('[class^="tk-"]')))
        seen.colours = now;
      if (!seen.colours) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await changesButton.click();
  await page.waitForFunction(() => window.__diffSeen.colours > 0);
  const diffSeen = await page.evaluate(() => {
    Worker.prototype.postMessage = window.__sendToWorker;
    return window.__diffSeen;
  });
  check(
    diffSeen.text > 0 && diffSeen.text < diffSeen.colours,
    'the diff view shows the text before its colours are worked out',
    JSON.stringify(diffSeen),
  );
  await changesButton.click();
  await page.locator('.source-line').first().waitFor();

  await page.locator('.file-tab').filter({ hasText: 'guide.md' }).click();
  await page.locator('.source-line').first().waitFor();
  await page.evaluate(() => {
    delete window.__mockGitCommits;
    delete window.__mockGitHistory['diffs/old.go'];
    window.__mockDeleteFile('diffs/deep/inner/new.go');
  });

  // ---- a discussion about a whole file
  const panel = page.locator('.source-panel');
  await page.getByRole('button', { name: 'Discuss this file' }).click();
  const fileBox = panel.locator('.ask-box textarea');
  await fileBox.waitFor();
  const fileBoxFocused = await fileBox.evaluate(
    (box) => document.activeElement === box,
  );
  await fileBox.fill('What is this file for?');
  await panel.getByRole('button', { name: 'Ask', exact: true }).click();
  await panel.locator('.ask-a:not(.waiting)').waitFor();
  const aboutWhole = await page.evaluate(() => window.__mockLastAsk);
  check(
    fileBoxFocused &&
      aboutWhole.file === true &&
      aboutWhole.path === 'art/guide.md' &&
      !aboutWhole.scope &&
      !aboutWhole.change &&
      /whole file/i.test(await panel.locator('.sp-head').last().innerText()),
    '"Discuss this file" asks about the whole file, by its path',
    JSON.stringify(aboutWhole),
  );
  await page.getByRole('button', { name: 'Close the discussion' }).click();
  const wholeRow = panel.locator('.scope-row', { hasText: 'Whole file' });
  await wholeRow.waitFor();
  const listed = (await wholeRow.innerText()).replace(/\s+/g, ' ').trim();
  await wholeRow.click();
  await panel.locator('.ask-a').waitFor();
  check(
    listed === 'Whole file 1 discussion',
    'the list of what a file has names the discussion about the whole file',
    listed,
  );
  // The discussion is deleted, so that the file has none for the checks
  // that follow.
  await panel
    .getByRole('button', { name: 'Delete this discussion', exact: true })
    .click();
  await panel
    .getByRole('button', { name: /^Click again to delete this discussion/ })
    .click();
  await page.getByRole('button', { name: 'Close the discussion' }).click();
  await panel.locator('.scope-list').waitFor();

  // ---- Command or Control with A selects the code and nothing else
  await page.locator('.source-line[data-line="5"] .source-text').click();
  await page.keyboard.press(`${mod}+KeyA`);
  const allCode = await page.evaluate(() => {
    const selection = window.getSelection();
    const copied = new DataTransfer();
    window.dispatchEvent(
      new ClipboardEvent('copy', { clipboardData: copied, cancelable: true }),
    );
    return {
      text: selection.toString(),
      copied: copied.getData('text/plain'),
    };
  });
  await page.locator('.toolbar .crumb').click();
  await page.keyboard.press(`${mod}+KeyA`);
  const outside = await page.evaluate(() => window.getSelection().toString());
  check(
    allCode.text.includes('# Guide') &&
      allCode.text.includes('func main() {}') &&
      !/explorer|references|discussion/i.test(allCode.text) &&
      allCode.copied.startsWith('# Guide') &&
      allCode.copied.includes('func main() {}') &&
      outside === '',
    'Command or Control with A selects the code alone, and nothing outside the code',
    JSON.stringify({ ...allCode, outside }),
  );
  await page.locator('.source-line[data-line="1"] .source-text').click();
  await page.evaluate(() => {
    window.__mockGitStatus = [];
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForFunction(
    () => document.querySelectorAll('.row[data-git]').length === 0,
  );
}

// ---- a file chosen outside the tree is put in the middle of the tree
// A folder of eighty files is added, so that the tree is much longer than
// its visible part and the fortieth of them can be put in the middle.
await page.evaluate(() => {
  for (let i = 1; i <= 80; i++)
    window.__mockSetFile(
      `pad/pad-${String(i).padStart(2, '0')}.go`,
      'package pad\n',
    );
  // The stand-in backend lists the root folder again when it is told that
  // a file there changed. That is how the new folder gets its row.
  window.__mockEditFile('go.mod');
});
await row('pad').waitFor();
await page.keyboard.press(`${mod}+KeyP`);
await page.locator('.dialog.quick .input').fill('pad/pad-40');
await page.locator('.quick-row').first().waitFor();
await page.keyboard.press('Enter');
await page.locator('.row.selected', { hasText: 'pad-40.go' }).waitFor();
await page.waitForTimeout(150);
const offCentre = await page.locator('.tree').evaluate((el) => {
  const view = el.getBoundingClientRect();
  const row = el.querySelector('.row.selected').getBoundingClientRect();
  return Math.abs(row.top + row.height / 2 - (view.top + view.height / 2));
});
check(
  offCentre <= 16,
  'a file chosen outside the tree is put in the middle of the tree',
  `${offCentre}px from the middle`,
);
await shot('13-tree-selected-in-the-middle');

// ---- asking the agent which view fits a file
// api.ts has no artifact, so the editor area shows the card with the six
// views and the button that asks. The stand-in agent puts the lanes view
// first for a `.ts` file.
await page.keyboard.press(`${mod}+KeyP`);
await page.locator('.dialog.quick .input').fill('web/src/api');
await page.locator('.quick-row').first().waitFor();
await page.keyboard.press('Enter');
await page.locator('.file-tab.on', { hasText: 'api.ts' }).waitFor();
await showKind('Blueprint');
await page.locator('.empty .meta', { hasText: 'lines' }).waitFor();
// The size of the card and of each of the six small cards, as text.
const cardSizes = () =>
  page.evaluate(() =>
    ['.file-card', ...Array(6).keys()]
      .map((one) =>
        typeof one === 'string'
          ? document.querySelector(one)
          : document.querySelectorAll('.pick')[one],
      )
      .map((el) => {
        const box = el.getBoundingClientRect();
        return `${Math.round(box.width)}x${Math.round(box.height)}`;
      })
      .join(' '),
  );
const sizesBefore = await cardSizes();
check(
  (await page.locator('.pick').count()) === 6 &&
    new Set(sizesBefore.split(' ').slice(1)).size === 1 &&
    (await page.locator('.pick.suggested').count()) === 0,
  'the card of a file offers the six views as small cards of one size',
  sizesBefore,
);
// No small card touches the next one.
const apart = await page.evaluate(() => {
  const boxes = Array.from(document.querySelectorAll('.pick'), (el) =>
    el.getBoundingClientRect(),
  );
  return boxes.every((a, i) =>
    boxes.every(
      (b, j) =>
        i === j ||
        a.right + 6 <= b.left ||
        b.right + 6 <= a.left ||
        a.bottom + 6 <= b.top ||
        b.bottom + 6 <= a.top,
    ),
  );
});
check(apart, 'there is space between any two of the small cards');
await page.getByRole('button', { name: 'Which view fits this file?' }).click();
const sizesWhileAsking = await cardSizes();
await page.locator('.pick.suggested').waitFor();
const suggestedPick = page.locator('.pick.suggested');
check(
  (await page.locator('.pick.suggested').count()) === 1 &&
    (await suggestedPick.locator('.pick-name').innerText()).startsWith(
      'Lanes',
    ) &&
    (await suggestedPick.locator('.pick-tag').innerText()) === 'suggested' &&
    (await page.locator('.pick-note').innerText()).startsWith(
      'Suggested: Lanes.',
    ),
  'the view the agent puts first is marked as suggested, with its reason',
  await page.locator('.pick-note').innerText(),
);
const sizesAfter = await cardSizes();
check(
  sizesWhileAsking === sizesBefore && sizesAfter === sizesBefore,
  'the card keeps its size while the agent is asked and after it answered',
  `${sizesBefore} | ${sizesWhileAsking} | ${sizesAfter}`,
);
check(
  (await page.locator('.tab.kinds.suggested').count()) === 1,
  'the Visuals button is marked once the agent has suggested a kind',
);
// The note shows the reason for the view the pointer is on.
await page.locator('.pick', { hasText: 'Schema' }).hover();
check(
  (await page.locator('.pick-note').innerText()).startsWith(
    'Schema, as Mock Agent sees it.',
  ) && (await cardSizes()) === sizesBefore,
  'pointing at a view shows the reason the agent gave for it',
  await page.locator('.pick-note').innerText(),
);
await shot('14-suggested-view');
await page.mouse.move(40, 500);
await page.locator('.tab.kinds').click();
const lanesItem = menuCommand('Lanes');
await lanesItem.hover();
check(
  (await lanesItem.locator('.menu-mark').innerText()) === 'suggested' &&
    (await page.locator('.menu-mark').count()) === 1 &&
    (await page.locator('.menu-detail.shown').innerText()).startsWith(
      'Suggested for this file.',
    ) &&
    (await page
      .locator('.menu-item', { hasText: 'Ask again which view fits' })
      .count()) === 1,
  'the menu of the Visuals button marks the suggested kind and gives the reason',
);
await shot('14-suggested-view-menu');
await page.keyboard.press('Escape');
// A click on a small card opens the dialog that makes that view.
// The question about `.gitignore` comes first when it has not been answered
// for the workspace that is open at this point.
await suggestedPick.click();
const lanesDialog = page.locator('.dialog', {
  hasText: 'Make the lanes view of api.ts',
});
const ignoreQuestion = page.getByRole('dialog').getByText('to .gitignore?');
await lanesDialog.or(ignoreQuestion).first().waitFor();
if (await ignoreQuestion.count())
  await page.getByRole('button', { name: 'Add', exact: true }).click();
await lanesDialog.waitFor();
check(true, 'a click on a small card opens the dialog that makes that view');
await page
  .locator('.dialog')
  .getByRole('button', { name: 'Cancel', exact: true })
  .click();
await page.locator('.dialog').waitFor({ state: 'detached' });
// The answer is kept for the file: it is on the card again after another
// file was shown, without asking again.
await page.locator('.file-tab', { hasText: 'gauge.go' }).click();
await page.locator('.file-tab.on', { hasText: 'gauge.go' }).waitFor();
await showKind('Blueprint');
await page.locator('.empty .meta', { hasText: 'lines' }).waitFor();
const otherFile = await page.locator('.pick.suggested').count();
const sizesOtherFile = await cardSizes();
await page.locator('.file-tab', { hasText: 'api.ts' }).click();
await page.locator('.file-tab.on', { hasText: 'api.ts' }).waitFor();
await showKind('Blueprint');
await page.locator('.pick.suggested').waitFor();
check(
  otherFile === 0 &&
    sizesOtherFile === sizesBefore &&
    (await page.locator('.pick.suggested .pick-name').innerText()).startsWith(
      'Lanes',
    ),
  'the answer is shown again for its file and for no other file',
  `${otherFile} suggested for the other file, sizes ${sizesOtherFile}`,
);

// ---- opening a folder again shows the tabs it had
// The file tabs of a folder, and which of them was on screen, are remembered
// for the folder. The "Open folder" button of the title bar opens the same
// folder again here, because the in-memory backend always picks that folder.
// Opening a folder empties the list of places the user has been, so the Back
// button is disabled once the folder has been opened again.
// The first tab is dragged to the end before that, because the order the user
// gave the tabs is remembered as well. There are more tabs here than fit in
// the row, so the drag rests at the right end of the row until the row has
// scrolled to its last tab.
const tabsBeforeDrag = await tabNames();
{
  const strip = page.locator('.file-tabs');
  await strip.evaluate((el) => (el.scrollLeft = 0));
  const box = await strip.boundingBox();
  const first = await page.locator('.file-tab').first().boundingBox();
  const y = first.y + first.height / 2;
  await page.mouse.move(first.x + first.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 4, y, { steps: 6 });
  await page.waitForFunction(() => {
    const el = document.querySelector('.file-tabs');
    return el.scrollLeft >= el.scrollWidth - el.clientWidth - 1;
  });
  await page.mouse.up();
  await tabsAtRest();
}
check(
  (await tabNames()).join() ===
    [...tabsBeforeDrag.slice(1), tabsBeforeDrag[0]].join(),
  'the first tab is at the end of the row after it was dragged there',
  `${tabsBeforeDrag.join()} -> ${(await tabNames()).join()}`,
);
const tabsBeforeReopening = (await tabNames()).join();
const shownBeforeReopening = await page
  .locator('.file-tab.on .name')
  .textContent();
await page.locator('[aria-label="Open folder"]').click();
await page.locator('.toolbar [aria-label="Back"][disabled]').waitFor();
await page.locator('.file-tab.on', { hasText: shownBeforeReopening }).waitFor();
check(
  tabsBeforeReopening.includes(',') &&
    (await tabNames()).join() === tabsBeforeReopening &&
    (await page.locator('.row.selected .name').textContent()) ===
      shownBeforeReopening,
  'opening a folder again shows the file tabs it had, with the same tab on screen',
  `${tabsBeforeReopening} -> ${(await tabNames()).join()}`,
);

// The text of an element with every run of white space as one space. The
// sentences of the interface are written over several lines in its source,
// and where a line breaks is not what a check is about.
const words = async (locator) =>
  (await locator.textContent()).replace(/\s+/g, ' ').trim();

// ---- asking about a visual, and notes on it
// The Ask tab of the inspector holds the discussion about the visual on
// screen. An answer names places in the code, which are links when they
// exist, and can put notes on parts of the visual. The page inside the frame
// draws a mark for each note.
{
  await page.keyboard.press(`${mod}+p`);
  await page.getByPlaceholder('Go to file…').fill('orders/handler.go');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
  await showKind('Blueprint');
  // Earlier checks may have left the file without a blueprint, or the panel
  // on the right closed. Both are put right here.
  await page.locator('.main .canvas').first().waitFor();
  await page.waitForTimeout(300);
  if ((await page.locator('.main .canvas iframe').count()) === 0) {
    await page.locator('.empty .pick').first().click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Visualise', exact: true })
      .click();
    await page
      .locator('.dock .log', {
        hasText: 'Done. The visual passed every check.',
      })
      .waitFor({ timeout: 30000 });
    await page.locator('.main .canvas iframe').waitFor();
  }
  if ((await page.locator('.insp-edge.closed').count()) === 1)
    await page
      .locator('.titlebar')
      .getByRole('button', { name: 'Inspector' })
      .click();
  await page.locator('.insp-tabs').waitFor();
  const stage = page.frameLocator('.main .canvas iframe');
  await stage.locator('.cj-node').first().waitFor();

  // The two tab buttons stay at the top of the inspector while the About tab
  // scrolls below them. The window is made low, so that the About tab is
  // taller than the panel.
  {
    await page.setViewportSize({ width: 1600, height: 420 });
    const tabsTop = () =>
      page
        .locator('.insp-tabs')
        .evaluate((tabs) => tabs.getBoundingClientRect().top);
    const topBefore = await tabsTop();
    const scrolled = await page.locator('.insp-body').evaluate((body) => {
      body.scrollTop = body.scrollHeight;
      return body.scrollTop;
    });
    check(
      scrolled > 0 && (await tabsTop()) === topBefore,
      'the tab buttons of the inspector stay in place while the About tab scrolls',
      `scrolled ${scrolled}, top ${topBefore} -> ${await tabsTop()}`,
    );
    await page.setViewportSize({ width: 1600, height: 960 });
  }
  const askTab = page.locator('.insp-tabs .itab', { hasText: 'Ask' });
  const ask = page.locator('.inspector .ask');
  const question = ask.getByLabel('Question');
  const askButton = ask.getByRole('button', { name: 'Ask', exact: true });
  await askTab.click();
  check(
    /The agent that drew it answers/.test(await words(ask)) &&
      (await askButton.isDisabled()) &&
      (await page.locator('.inspector .feedback').count()) === 0,
    'the Ask tab starts with a hint and takes the place of the About tab',
  );

  await page.evaluate(() => (window.__mockAskDelay = 600));
  await question.fill('What does Submit do?');
  await askButton.click();
  await ask.locator('.ask-a.waiting').waitFor();
  check(
    /Mock Agent · continues the conversation/.test(
      await ask.locator('.ask-a.waiting .ask-who').textContent(),
    ) &&
      (await question.inputValue()) === '' &&
      (await askButton.isDisabled()),
    'a question that waits for its answer names the agent and empties the box',
  );
  await ask.locator('.ask-a:not(.waiting)').waitFor();
  await page.evaluate(() => (window.__mockAskDelay = 0));
  const asked = await page.evaluate(() => window.__mockLastAsk);
  check(
    asked.text === 'What does Submit do?' &&
      /^visual-/.test(asked.about.artifactId) &&
      asked.about.version >= 1 &&
      asked.path === 'internal/orders/handler.go' &&
      asked.scope == null,
    'a question about a visual says which visual and version is on screen',
    JSON.stringify(asked),
  );
  const answer = ask.locator('.ask-a').first();
  check(
    /queues the order/.test(await answer.textContent()) &&
      (await answer.locator('li').count()) === 2 &&
      (await answer.locator('button.ref').allTextContents()).join() ===
        'internal/orders/handler.go:20' &&
      (await answer.locator('code').allTextContents()).includes(
        'internal/orders/handler.go:9000',
      ),
    'an answer is shown with its list, and only a place that exists is a link',
    await answer.innerHTML(),
  );
  check(
    (await ask.locator('.ask-q .ask-who').textContent()).includes(
      'Mock User',
    ) &&
      /What does Submit do\?/.test(
        await ask.locator('.ask-title').textContent(),
      ),
    'a question is listed with the name of who asked, and names its discussion',
  );
  check(
    (await askTab.locator('.count').textContent()) === '1',
    'the Ask tab counts the discussions of the visual',
  );

  // The note of the answer.
  const note = ask.locator('.ask-note');
  check(
    (await note.count()) === 1 &&
      (await note.locator('.n').textContent()) === '1' &&
      (await note.locator('.where').textContent()) === 'Submit()' &&
      /is where the order comes in/.test(
        await note.locator('.t').textContent(),
      ),
    'a note of an answer is listed with its number, its part and its text',
    await note.first().textContent(),
  );
  await stage.locator('.cj-note').first().waitFor();
  check(
    (await stage.locator('.cj-note').count()) === 1 &&
      (await stage.locator('.cj-note').textContent()) === '1' &&
      !(await stage.locator('.cj-note-card').isVisible()),
    'the visual draws a numbered mark for the note without being built again',
  );
  await note.click();
  await stage.locator('.cj-note-card').waitFor({ state: 'visible' });
  check(
    /NOTE 1Submit\(\) is where the order comes in\./.test(
      await stage.locator('.cj-note-card').textContent(),
    ) && (await ask.locator('.ask-note.on').count()) === 1,
    'a click on a note in the answer opens its text on the visual',
  );
  await shot('16-ask-note');

  // A second question in the same discussion, which also flags a part.
  // Shift with Enter starts a new line and sends nothing. Enter sends.
  await question.fill('Is there a flag');
  await question.press('Shift+Enter');
  await question.pressSequentially('worth raising?');
  check(
    (await question.inputValue()) === 'Is there a flag\nworth raising?' &&
      (await ask.locator('.ask-q').count()) === 1,
    'Shift with Enter starts a new line in a question and does not send it',
    await question.inputValue(),
  );
  await question.press('Enter');
  await ask.locator('.ask-note.flag').waitFor();
  const second = await page.evaluate(() => window.__mockLastAsk);
  check(
    !!second.threadId &&
      (await ask.locator('.ask-q').count()) === 2 &&
      (await ask.locator('.ask-note .n').allTextContents()).join() ===
        '1,2,3' &&
      (await stage.locator('.cj-note').count()) === 3 &&
      (await stage.locator('.cj-note.cj-flag').count()) === 1,
    'a second question goes into the same discussion, and its notes are numbered on',
    JSON.stringify(second),
  );

  // The notes can be switched off, here and on the About tab.
  const notesSwitch = ask.locator('.ask-notes .layer');
  check(
    /Notes on the blueprint · 3/.test(await words(notesSwitch)) &&
      (await notesSwitch.getAttribute('aria-checked')) === 'true' &&
      (await ask.locator('.ask-old').count()) === 0,
    'the discussion says how many notes the visual has',
    await notesSwitch.textContent(),
  );
  await notesSwitch.click();
  await stage.locator('.cj-note').first().waitFor({ state: 'hidden' });
  await page.locator('.insp-tabs .itab', { hasText: 'About' }).click();
  const layerSwitch = page.locator('.inspector .layer', { hasText: 'Notes' });
  check(
    (await layerSwitch.getAttribute('aria-checked')) === 'false' &&
      (await page.locator('.inspector .feedback').count()) === 1,
    'the About tab has the same switch among the layers, and is off too',
  );
  await layerSwitch.click();
  await stage.locator('.cj-note').first().waitFor({ state: 'visible' });
  check(true, 'switching the notes on shows the marks again');

  // A click on a mark of the visual opens the Ask tab.
  await stage.locator('.cj-note').nth(1).click();
  await ask.waitFor();
  check(
    (await ask.locator('.ask-note.on .n').textContent()) === '2',
    'a click on a mark on the visual shows the answer the note comes from',
  );

  // A question is sent with the part that is selected.
  await stage.locator('.cj-node').first().click({ force: true });
  await ask.locator('.ask-box .pill').waitFor();
  const selectedPart = await ask.locator('.ask-box .pill').textContent();
  const newButton = page.getByRole('button', {
    name: 'New discussion about this blueprint',
    exact: true,
  });
  await newButton.click();
  check(
    (await ask.locator('.ask-q').count()) === 0 &&
      (await ask.locator('select[aria-label="Discussion"]').inputValue()) ===
        '' &&
      (await question.evaluate((el) => el === document.activeElement)) &&
      (await newButton.isDisabled()),
    'the button in the row of the tabs starts an empty discussion, keeps the earlier one in the list, and puts the focus in the question box',
  );
  await question.fill('And this part?');
  await askButton.click();
  await ask.locator('.ask-a:not(.waiting)').waitFor();
  const third = await page.evaluate(() => window.__mockLastAsk);
  check(
    third.threadId == null &&
      !!third.about.part &&
      (await askTab.locator('.count').textContent()) === '2' &&
      (await ask.locator('select[aria-label="Discussion"] option').count()) ===
        2,
    'a question in a new discussion is sent with the selected part',
    `${selectedPart} ${JSON.stringify(third.about)}`,
  );

  // A question that fails keeps the text, and adds nothing.
  await question.fill('Please fail here');
  await askButton.click();
  await page.locator('.toast.error', { hasText: 'Not logged in' }).waitFor();
  check(
    (await question.inputValue()) === 'Please fail here' &&
      (await ask.locator('.ask-q').count()) === 1,
    'a question that fails is put back in the box and adds no message',
  );
  await question.fill('');

  // Deleting a discussion takes two clicks, and removes its notes.
  const marksBefore = await stage.locator('.cj-note').count();
  const deleteButton = ask.locator('.ask-head .tb-btn');
  check(
    (await deleteButton.getAttribute('aria-label')) ===
      'Delete this discussion',
    'the row that names a discussion has a button that deletes it',
  );
  await deleteButton.click();
  check(
    (await deleteButton.getAttribute('aria-label')) ===
      'Click again to delete this discussion and its notes' &&
      (await deleteButton.evaluate((el) => el.classList.contains('armed'))) &&
      (await askTab.locator('.count').textContent()) === '2',
    'the first click on the delete button only asks for a second click',
  );
  await deleteButton.click();
  await page.locator('.insp-tabs .itab .count', { hasText: '1' }).waitFor();
  await stage
    .locator('.cj-note')
    .nth(marksBefore - 1)
    .waitFor({ state: 'detached' });
  check(
    (await ask.locator('.ask-q').count()) === 2 &&
      (await stage.locator('.cj-note').count()) === 3,
    'the second click deletes the discussion with its notes, and the other one is shown',
    `${await stage.locator('.cj-note').count()} marks, ${marksBefore} before`,
  );

  // The feedback job that is started from a discussion names the
  // discussion, so that the agent knows what was said.
  const refine = ask.getByRole('button', {
    name: 'Refine the blueprint from the follow-up…',
  });
  await refine.click();
  await page
    .locator('.dock .kicker', { hasText: 'Blueprint feedback · handler.go' })
    .waitFor();
  const applied = await page.evaluate(() => window.__mockLastRequest);
  check(
    applied.kind === 'feedback' &&
      !!applied.thread &&
      /what our discussion found/.test(applied.feedback.text) &&
      (await askButton.isDisabled()),
    'changing the visual from a discussion starts a feedback job that names the discussion',
    JSON.stringify(applied),
  );
  await page
    .locator('.dock .log', { hasText: 'Done. The visual passed every check.' })
    .waitFor({ timeout: 30000 });
  await page.locator('.insp-tabs').waitFor();

  // The new version was made from the discussion. The button is offered
  // again only when a question was asked after that version was made.
  await askTab.click();
  await ask.locator('.ask-a').first().waitFor();
  await page.waitForTimeout(150);
  const offeredAtOnce = await refine.count();
  await question.fill('What happens when the queue is full?');
  await askButton.click();
  await refine.waitFor();
  check(
    offeredAtOnce === 0,
    'the button that refines a visual from its discussion is shown only after a question that is newer than the version on screen',
    `${offeredAtOnce}`,
  );
}

// ---- discussing and visualising selected code
// In the source view the user selects lines. A small bar offers to discuss
// them or to make a visual of them. Both open in the lower section of the
// panel on the right, whose upper section lists the references of a name.
{
  await page.locator('.tab.source-tab').click();
  // The lines are on the page once the text has been coloured in a Web
  // Worker. Until then the view cannot be scrolled to a line.
  await page.locator('.source-line').first().waitFor();
  const panel = page.locator('.inspector.source-panel');
  await panel.waitFor();
  check(
    (await panel.locator('.sp-section').count()) === 2 &&
      /Click a symbol/.test(await words(panel.locator('.symbol-empty'))) &&
      /Select code in the file to discuss it/.test(
        await words(panel.locator('.scope-list')),
      ) &&
      (await panel.locator('.sp-split').count()) === 1,
    'beside the code the panel has a section for references and one for discussions',
  );

  // Selects the lines `from` to `to` with the pointer, from the first
  // character of the first line to the end of the last.
  // The first line is brought near the top of the view before, so that the
  // pointer stays away from the lower edge, where a drag scrolls the code.
  const selectLines = async (from, to) => {
    await page
      .locator('.source')
      .evaluate((view, line) => (view.scrollTop = (line - 3) * 20), from);
    await page.waitForTimeout(100);
    const first = await page
      .locator(`.source-line[data-line="${from}"] .source-text`)
      .boundingBox();
    const lastLine = page.locator(`.source-line[data-line="${to}"]`);
    // The right end of a line that is in view. A line can be wider than the
    // view, and the pointer must stay over the code.
    const view = await page.locator('.source').boundingBox();
    const rightOf = (box) =>
      Math.min(box.x + box.width, view.x + view.width - 16);
    // A click in the empty room at the end of a line removes an earlier
    // selection. A press on selected text would drag that text and select
    // nothing new.
    await page.mouse.click(
      rightOf(await lastLine.boundingBox()) - 12,
      first.y + 10,
    );
    // The click shows the last change of the line it was on, which can make
    // every line wider or narrower. The last line is measured after that.
    await page.waitForTimeout(150);
    const last = await lastLine.boundingBox();
    await page.mouse.move(first.x + 1, first.y + 10);
    await page.mouse.down();
    await page.mouse.move(first.x + 60, first.y + 12, { steps: 3 });
    await page.mouse.move(rightOf(last) - 30, last.y + 10, { steps: 6 });
    await page.mouse.up();
  };
  const bar = page.locator('.select-bar');

  // A whole function is named by its name.
  await selectLines(20, 32);
  await bar.waitFor();
  // The bar is at the right edge of the code, level with the first selected
  // line and about as tall as one line of code, so the selected code stays
  // readable under it.
  const barAt = await page.evaluate(() => {
    const view = document.querySelector('.source');
    const code = view.getBoundingClientRect();
    const box = document.querySelector('.select-bar').getBoundingClientRect();
    const first = document
      .querySelector('.source-line[data-line="20"] .source-text')
      .getBoundingClientRect();
    const scrollBar = view.offsetWidth - view.clientWidth;
    return {
      fromRight: Math.round(code.right - scrollBar - box.right),
      level: Math.round(box.top - first.top),
      height: Math.round(box.height),
      clearOfCode: box.left > first.right,
    };
  });
  check(
    barAt.fromRight === 60 &&
      Math.abs(barAt.level) <= 1 &&
      barAt.height === 28 &&
      barAt.clearOfCode,
    'the bar for selected lines is at the right edge of the code, level with the first selected line and one line tall',
    JSON.stringify(barAt),
  );
  check(
    (await bar.locator('.what').textContent()) === 'Handler.Submit' &&
      (await bar.locator('.seg').count()) === 0,
    'selecting a whole function offers to discuss the function by its name',
    await bar.textContent(),
  );
  // Lines inside it offer the lines or the function around them.
  await selectLines(21, 23);
  await bar.locator('.seg').waitFor();
  check(
    (await bar.locator('.seg button').allTextContents()).join('|') ===
      'lines 21–23|Handler.Submit' &&
      (await bar.locator('.seg button.on').textContent()) === 'lines 21–23',
    'selecting lines inside a function offers the lines or the whole function',
    await bar.textContent(),
  );
  await shot('17-select-bar');
  // The code of a line starts with an empty box that is as tall as the row
  // and takes no width (`.source-text::before` in app-extra.css). The
  // engine of the desktop app on macOS draws a thin line of the colour of
  // the selection in the last selected line without it. That engine is not
  // the one of this test, so the test looks at the box and not at the
  // line.
  const strut = await page.evaluate(() => {
    const text = document.querySelector('.source-line .source-text');
    const look = getComputedStyle(text, '::before');
    return {
      display: look.display,
      height: look.height,
      width: look.width,
      row: getComputedStyle(text.closest('.source-line')).height,
    };
  });
  check(
    strut.display === 'inline-block' &&
      strut.height === strut.row &&
      strut.width === '0px',
    'the code of a line starts with an empty box as tall as the row, which takes no width',
    JSON.stringify(strut),
  );
  // A click on selected code removes the selection, and the bar with it.
  // The bar is looked for after a moment, because it is removed when the
  // pointer goes down and must not come back when the pointer is released.
  await page
    .locator('.source-line[data-line="22"] .source-text')
    .click({ position: { x: 60, y: 10 } });
  await page.waitForTimeout(500);
  check(
    (await page.evaluate(() => getSelection().isCollapsed)) &&
      (await bar.count()) === 0,
    'a click on selected code removes the selection and the bar for it',
    `${await bar.count()} bar`,
  );
  // A second click, with nothing selected, puts the text about the last
  // change of a line on line 22. The lines 21 to 23 are then selected
  // around it. The text is no part of the selection: it does not get the
  // colour of the selection, and it is not in the text that a copy takes.
  await page
    .locator('.source-line[data-line="22"] .source-text')
    .click({ position: { x: 60, y: 10 } });
  await page.locator('.source-line[data-line="22"] .source-blame').waitFor();
  const noteInSelection = await page.evaluate(() => {
    const holder = (line) =>
      document.querySelector(`.source-line[data-line="${line}"] .source-text`);
    const range = new Range();
    range.setStart(holder(21), 0);
    range.setEnd(holder(23), holder(23).childNodes.length);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    const note = document.querySelector('.source-blame');
    const look = getComputedStyle(note);
    const selected = getSelection().toString();
    return {
      background: look.backgroundColor,
      shadow: look.boxShadow,
      copied: selected.includes(note.textContent.trim()),
      selected: selected.length,
    };
  });
  check(
    noteInSelection.background === 'rgba(0, 0, 0, 0)' &&
      noteInSelection.shadow === 'none' &&
      !noteInSelection.copied &&
      noteInSelection.selected > 0,
    'the text about the last change of a line is not coloured as selected and is not copied with the code',
    JSON.stringify(noteInSelection),
  );
  await page.evaluate(() => getSelection().removeAllRanges());
  // A word that is selected, to copy it, brings no bar up.
  await page
    .locator('.source-line[data-line="27"] .source-text')
    .dblclick({ position: { x: 40, y: 10 } });
  await page.waitForTimeout(150);
  check((await bar.count()) === 0, 'a selected word brings no bar up');

  await selectLines(21, 23);
  await bar.getByRole('button', { name: 'Discuss' }).click();
  const scopeSection = panel.locator('.sp-section', {
    has: page.locator('.sp-body.scope'),
  });
  const ask = scopeSection.locator('.ask');
  await ask.waitFor();
  check(
    (await scopeSection.locator('.sp-what').textContent()) === 'lines 21–23' &&
      (await bar.count()) === 0 &&
      (await ask
        .getByLabel('Question')
        .evaluate((el) => el === document.activeElement)) &&
      (await page.locator('.source-line.in-scope').count()) === 3 &&
      /Lines 21–23/.test(await words(scopeSection.locator('.scope-where'))),
    'Discuss opens the lines in the panel, tints them, and is ready for a question',
  );
  await ask.getByLabel('Question').fill('Why is the order checked first?');
  await ask.getByRole('button', { name: 'Ask', exact: true }).click();
  await ask.locator('.ask-a:not(.waiting)').waitFor();
  const asked = await page.evaluate(() => window.__mockLastAsk);
  const mark = page.locator('.source-line[data-line="21"] .scope-mark');
  await mark.waitFor();
  check(
    asked.scope?.id === 'l21_23' &&
      asked.about.artifactId == null &&
      /Lines 21 to 23 queues/.test(await ask.locator('.ask-a').textContent()) &&
      (await ask.locator('.ask-note').count()) === 0 &&
      (await page.locator('.scope-mark').count()) === 1 &&
      !(await mark.evaluate((el) => el.classList.contains('visual'))) &&
      (await mark.getAttribute('data-tip')) === 'lines 21–23 · discussion',
    'a question about selected code is about those lines, and the lines get a mark',
    JSON.stringify(asked),
  );

  // ---- finding a discussion
  // The file of that discussion has a speech bubble in the file tree, and
  // the folders above it have a smaller one.
  const talkMark = (path) =>
    page.locator(`.row[data-path="${path}"] .talk-mark`);
  await talkMark('internal/orders/handler.go').waitFor();
  const talkMarks = {
    file: await talkMark('internal/orders/handler.go').getAttribute('class'),
    fileSays: await talkMark('internal/orders/handler.go').getAttribute(
      'title',
    ),
    folder: await talkMark('internal/orders').getAttribute('class'),
    folderSays: await talkMark('internal/orders').getAttribute('title'),
  };
  check(
    !talkMarks.file.includes('inside') &&
      /^Has (a discussion|\d+ discussions)$/.test(talkMarks.fileSays) &&
      talkMarks.folder.includes('inside') &&
      /inside ha(s|ve) a discussion$/.test(talkMarks.folderSays),
    'a file that has a discussion has a speech bubble in the file tree, and so have the folders above it',
    JSON.stringify(talkMarks),
  );

  // The key lists every discussion in a dialog, the one that was added to
  // last first. The stand-in backend is not macOS, so the key is Control
  // and Shift with D.
  const discussionsKey = 'Control+Shift+D';
  const pick = page.locator('.dialog.quick[aria-label="Go to a discussion"]');
  const pickBox = pick.locator('.input');
  const pickRows = pick.locator('.quick-row');
  const pickTitles = async () =>
    (await pickRows.locator('.name').allTextContents()).join('|');
  await page.keyboard.press(discussionsKey);
  await pickRows.first().waitFor();
  const newest = {
    title: await pickRows.first().locator('.name').textContent(),
    where: (
      await pickRows.first().locator('.where > *').allTextContents()
    ).join('|'),
    kind: await pickRows.first().locator('.nav-tag').textContent(),
    focused: await pickBox.evaluate((box) => box === document.activeElement),
    all: await pickRows.count(),
  };
  // Every row has two lines and the same height: the title on one line,
  // and under it the name of the file, which is never cut short, with the
  // part and the folder after it.
  const rowLayout = await pickRows.evaluateAll((rows) => ({
    heights: [...new Set(rows.map((row) => Math.round(row.offsetHeight)))]
      .length,
    wrappedTitles: rows.filter((row) => {
      const title = row.querySelector('.name');
      const lineHeight = parseFloat(getComputedStyle(title).lineHeight);
      return title.offsetHeight > lineHeight * 1.5;
    }).length,
    clippedFiles: rows.filter((row) => {
      const file = row.querySelector('.file');
      return file && file.scrollWidth > file.clientWidth;
    }).length,
    titleAboveFile: rows.every((row) => {
      const title = row.querySelector('.name').getBoundingClientRect();
      const where = row.querySelector('.where').getBoundingClientRect();
      return where.top >= title.bottom - 1;
    }),
  }));
  check(
    rowLayout.heights === 1 &&
      rowLayout.wrappedTitles === 0 &&
      rowLayout.clippedFiles === 0 &&
      rowLayout.titleAboveFile,
    'every row of the dialog of discussions has its title on one line and the whole name of its file under it',
    JSON.stringify(rowLayout),
  );
  // Words of the title, of the file and the part, and of the selected
  // code each find the discussion. Line 21 of the file holds
  // `o.Validate()`.
  await pickBox.fill('CHECKED first');
  const byTitle = await pickTitles();
  await pickBox.fill('handler.go lines 21');
  const byPlace = await pickTitles();
  await pickBox.fill('o.validate()');
  const byCode = await pickTitles();
  await pickBox.fill('no such words anywhere');
  const noneFound = (await pick.locator('.quick-none').innerText()).trim();
  await page.keyboard.press(discussionsKey);
  await pick.waitFor({ state: 'detached' });
  check(
    newest.title === 'Why is the order checked first?' &&
      newest.where === 'handler.go|lines 21–23|internal/orders' &&
      newest.kind === 'code' &&
      newest.focused &&
      newest.all > 1 &&
      byTitle === 'Why is the order checked first?' &&
      byPlace.split('|').includes('Why is the order checked first?') &&
      byCode.split('|').includes('Why is the order checked first?') &&
      noneFound === 'No discussion has these words.',
    'the dialog of discussions lists them newest first and finds one by its title, its file and part, and its code',
    `${JSON.stringify(newest)} / ${byTitle} / ${byPlace} / ${byCode} / ${noneFound}`,
  );

  // A discussion about a visual is in the list too. Choosing it shows the
  // visual, with the discussion in the Ask tab of the panel beside it.
  await page.keyboard.press(discussionsKey);
  await pickBox.fill('what does submit do');
  await pickRows.first().waitFor();
  const aboutVisual = {
    title: await pickRows.first().locator('.name').textContent(),
    kind: await pickRows.first().locator('.nav-tag').textContent(),
  };
  await page.keyboard.press('Enter');
  await pick.waitFor({ state: 'detached' });
  const visualAsk = page.locator('.inspector .ask');
  await visualAsk.locator('.ask-q').first().waitFor();
  check(
    aboutVisual.title === 'What does Submit do?' &&
      aboutVisual.kind === 'visual' &&
      // The tab also has the number of discussions after its name.
      (await page.locator('.insp-tabs .itab.on').innerText())
        .trim()
        .startsWith('Ask') &&
      (await visualAsk.locator('.ask-q').first().innerText()).includes(
        'What does Submit do?',
      ),
    'choosing a discussion about a visual shows the visual with the discussion in the Ask tab',
    JSON.stringify(aboutVisual),
  );

  // Enter goes to the discussion: from another file, the file is shown at
  // the lines of the discussion, and the panel has the discussion open.
  await row('store.go').click();
  await page.locator('.file-tab.on', { hasText: 'store.go' }).waitFor();
  // The speech bubbles of the file tree are in one column. `store.go` gets
  // a discussion and has no visual, so its row has no dot after the
  // bubble. `handler.go` has a visual, and the folders have the small dot.
  // The step before left a visual on screen, and a file is discussed
  // beside its text, so the text of the file is shown first.
  await page.locator('.tab.source-tab').click();
  await page.locator('.source-line').first().waitFor();
  await page
    .getByRole('button', { name: 'Discuss this file', exact: true })
    .click();
  await ask.getByLabel('Question').fill('What is the store for?');
  await ask.getByRole('button', { name: 'Ask', exact: true }).click();
  await ask.locator('.ask-a:not(.waiting)').waitFor();
  await talkMark('internal/orders/store.go').waitFor();
  const bubbleColumn = await page.evaluate(() =>
    [...document.querySelectorAll('.tree .row .talk-mark')].map((mark) => {
      const at = mark.getBoundingClientRect();
      return {
        path: mark.closest('.row').dataset.path,
        middle: Math.round((at.left + at.right) / 2),
        dotAfter: !!mark.nextElementSibling,
      };
    }),
  );
  check(
    bubbleColumn.length >= 3 &&
      new Set(bubbleColumn.map((one) => one.middle)).size === 1 &&
      bubbleColumn.some((one) => one.dotAfter) &&
      bubbleColumn.some((one) => !one.dotAfter),
    'the speech bubbles of the file tree are in one column, in rows with the dot of a visual and in rows without it',
    JSON.stringify(bubbleColumn),
  );
  // A bubble is level with the dot of a visual in the same row. The
  // picture of the icon is 16 units tall, and the bubble in it, without
  // its tail, is between 3 and 10.5 units from the top, so its middle is
  // at 6.75 units.
  const levels = await page.evaluate(() =>
    [...document.querySelectorAll('.tree .row .talk-mark')]
      .filter((mark) => mark.nextElementSibling)
      .map((mark) => {
        const icon = mark.querySelector('svg').getBoundingClientRect();
        const dot = mark.nextElementSibling.getBoundingClientRect();
        const bubble = icon.top + (6.75 / 16) * icon.height;
        return Math.round((bubble - (dot.top + dot.bottom) / 2) * 10) / 10;
      }),
  );
  check(
    levels.length >= 2 && levels.every((off) => Math.abs(off) <= 0.5),
    'a speech bubble of the file tree is level with the dot of a visual in its row',
    JSON.stringify(levels),
  );
  await page.keyboard.press(discussionsKey);
  await pickBox.fill('checked first');
  await pickRows.first().waitFor();
  await page.keyboard.press('Enter');
  await pick.waitFor({ state: 'detached' });
  await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
  await page.locator('.source-line.in-scope').first().waitFor();
  check(
    (await scopeSection.locator('.sp-what').textContent()) === 'lines 21–23' &&
      (await page.locator('.source-line.in-scope').count()) === 3 &&
      /Lines 21 to 23 queues/.test(await ask.locator('.ask-a').textContent()),
    'choosing a discussion in the dialog shows its file at its lines, with the discussion open beside it',
    await scopeSection.locator('.sp-what').textContent(),
  );

  // The file of that discussion is reported as changed. The discussions
  // are read again, because the discussion says where its lines are now.
  {
    const lists = await page.evaluate(() => window.__mockThreadLists ?? 0);
    await page.evaluate((path) => window.__mockEditFile(path), asked.path);
    const again = await page
      .waitForFunction(
        (lists) => (window.__mockThreadLists ?? 0) > lists,
        lists,
        { timeout: 5000 },
      )
      .then(
        () => true,
        () => false,
      );
    check(
      again,
      'the discussions are read again when a file changes that one of them is about a part of',
      asked.path,
    );
  }

  // The mark and the tint of the discussed lines stay on their lines
  // while the file has changes that are not saved. A line is added above
  // them, and then taken back.
  const discussed = () =>
    page.evaluate(() => ({
      marks: [...document.querySelectorAll('.source-line')]
        .filter((row) => row.querySelector('.scope-mark'))
        .map((row) => Number(row.dataset.line)),
      tinted: [...document.querySelectorAll('.source-line.in-scope')].map(
        (row) => Number(row.dataset.line),
      ),
      unsaved: document.querySelectorAll('.file-tab .unsaved').length,
    }));
  const above = await page
    .locator('.source-line[data-line="19"] .source-text')
    .boundingBox();
  await page.mouse.click(above.x + above.width + 6, above.y + 10);
  await page.locator('.source-field').waitFor();
  await page.keyboard.press('Enter');
  await page.keyboard.type('// made up');
  await page.locator('.source-line[data-line="22"] .scope-mark').waitFor();
  const moved = await discussed();
  for (let n = 0; n < 20 && (await discussed()).unsaved > 0; n++)
    await page.keyboard.press(`${mod}+z`);
  await mark.waitFor();
  const back = await discussed();
  check(
    moved.marks.join() === '22' &&
      moved.tinted.join() === '22,23,24' &&
      moved.unsaved === 1 &&
      back.marks.join() === '21' &&
      back.tinted.join() === '21,22,23' &&
      back.unsaved === 0,
    'the mark and the tint of discussed lines stay on those lines while a line is added above them and taken back',
    JSON.stringify({ moved, back }),
  );

  // A click on a name fills the upper section and leaves the lower one.
  const flushName = await page
    .locator('.source-line[data-line="29"] .source-text')
    .evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.data.indexOf('Flush');
        if (at < 0) continue;
        const range = new Range();
        range.setStart(node, at);
        range.setEnd(node, at + 5);
        const box = range.getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      }
      return null;
    });
  await page.mouse.click(flushName.x, flushName.y);
  await panel.locator('.symbol-panel h3', { hasText: 'Flush' }).waitFor();
  check(
    (await ask.locator('.ask-q').count()) === 1 &&
      (await scopeSection.locator('.sp-what').textContent()) ===
        'lines 21–23' &&
      (await panel.locator('.sp-head .sp-what').allTextContents()).join('|') ===
        'Flush|lines 21–23',
    'the references of a clicked name are shown above the discussion, which stays',
  );
  await shot('18-source-panel');

  // The line between the two sections can be dragged, and they can be
  // swapped.
  const split = await panel.locator('.sp-split .splitter').boundingBox();
  const refsBefore = (await panel.locator('.sp-section').first().boundingBox())
    .height;
  await page.mouse.move(split.x + 100, split.y + 3);
  await page.mouse.down();
  await page.mouse.move(split.x + 100, split.y + 123, { steps: 4 });
  await page.mouse.up();
  const refsAfter = (await panel.locator('.sp-section').first().boundingBox())
    .height;
  check(
    Math.abs(refsAfter - refsBefore - 120) < 4,
    'dragging the line between the two sections gives the upper one more room',
    `${refsBefore} -> ${refsAfter}`,
  );
  await panel.getByRole('button', { name: 'Swap the two sections' }).click();
  check(
    (await panel.locator('.sp-head .sp-what').allTextContents()).join('|') ===
      'lines 21–23|Flush',
    'the two sections can be swapped',
  );
  await panel.getByRole('button', { name: 'Swap the two sections' }).click();
  await page.waitForFunction(
    () => window.__mockSettings().layout.sourceSplit > 40,
  );
  check(
    (await page.evaluate(
      () => window.__mockSettings().layout.sourceSwapped,
    )) === false,
    'the share of the two sections is kept with the layout',
  );

  // A visual of the selected lines. The mock records the runtime the test
  // names, so that this visual looks as if an older app had built it.
  await page.evaluate(() => (window.__mockRuntime = '1.4.0'));
  await scopeSection.locator('.scope-kinds .chip.make').click();
  await menuCommand('Blueprint').click();
  await page
    .getByRole('dialog')
    .getByText('Visualise lines 21–23 in handler.go')
    .waitFor();
  check(
    /draws how the selected code works/.test(
      await words(page.locator('.dialog .lead')),
    ),
    'the dialog for a visual of selected code names the lines and says what is drawn',
  );
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Visualise', exact: true })
    .click();
  await page
    .locator('.dock .kicker', {
      hasText: 'Visualise · handler.go › lines 21–23',
    })
    .waitFor();
  const request = await page.evaluate(() => window.__mockLastRequest);
  check(
    request.scope?.id === 'l21_23' &&
      /^t-mock-/.test(request.thread ?? '') &&
      request.subject.join() === 'internal/orders/handler.go',
    'the job is for those lines of the file and names the discussion about them',
    JSON.stringify(request),
  );
  await page
    .locator('.dock .log', { hasText: 'Done. The visual passed every check.' })
    .waitFor({ timeout: 30000 });
  await page.evaluate(() => (window.__mockRuntime = undefined));
  const chip = scopeSection.locator('.scope-kinds .chip.on');
  await chip.waitFor();
  const scoped = page.frameLocator('.scope-frame iframe');
  await scoped.locator('.cj-node').first().waitFor();
  // The visual was made with the discussion, so the panel does not offer
  // to refine it from that discussion.
  const refineOffered = await ask.locator('.ask-apply').count();
  check(
    (await chip.textContent()).trim() === 'Blueprint · v1' &&
      (await page.locator('.main .canvas iframe').count()) === 0 &&
      (await mark.evaluate((el) => el.classList.contains('visual'))) &&
      (await mark.getAttribute('data-tip')) ===
        'lines 21–23 · discussion · Blueprint',
    'the visual of the lines is shown in the panel beside the code, and the mark says so',
  );
  const libraryItem = page.locator('.lib-item', {
    has: page.locator('.lib-part'),
  });
  check(
    (await libraryItem.count()) === 1 &&
      (await libraryItem.locator('.lib-part').textContent()) ===
        'handler.go › lines 21–23' &&
      (await libraryItem.locator('.lib-tick').count()) === 0,
    'the library names the file and the lines of such a visual',
  );
  await shot('19-scoped-visual');

  // The blueprint of the whole file is still the one on the Blueprint tab.
  await showKind('Blueprint');
  await page.locator('.insp-tabs').waitFor();
  check(
    !/lines 21–23/.test(await page.locator('.toolbar .crumb').textContent()) &&
      (await page.locator('.toolbar .select option').count()) >= 2,
    'the Blueprint tab of the file still shows the blueprint of the whole file',
  );
  await page.locator('.tab.source-tab').click();
  await scoped.locator('.cj-node').first().waitFor();

  // A question with the visual on screen puts a note on it. The visual was
  // built by an older runtime, so the panel offers to build it again.
  await ask.getByLabel('Question').fill('Show me where it starts');
  await ask.getByRole('button', { name: 'Ask', exact: true }).click();
  await ask.locator('.ask-note').waitFor();
  // That question is newer than the visual, so the panel now offers to
  // refine the visual from it.
  await ask
    .getByRole('button', { name: 'Refine the blueprint from the follow-up…' })
    .waitFor();
  check(
    refineOffered === 0,
    'a visual made from a discussion about selected code offers to be refined only after a later question',
    `${refineOffered}`,
  );
  const old = ask.locator('.ask-old');
  await old.waitFor();
  check(
    /built before notes could be drawn on it/.test(await words(old)),
    'a visual built before notes existed offers to be built again',
  );
  await old.getByRole('button', { name: 'Update it' }).click();
  await scopeSection
    .locator('.scope-kinds .chip.on', { hasText: 'Blueprint · v2' })
    .waitFor();
  await page.locator('.toast', { hasText: 'version 2' }).waitFor();
  await scoped.locator('.cj-note').first().waitFor();
  check(
    (await ask.locator('.ask-old').count()) === 0 &&
      (await scoped.locator('.cj-note').count()) === 1,
    'building it again makes a new version that shows the note',
  );

  // The panel beside the code can be much wider than the inspector.
  const edge = await page.locator('.insp-edge .splitter').boundingBox();
  await page.mouse.move(edge.x + 3, edge.y + 200);
  await page.mouse.down();
  await page.mouse.move(edge.x - 500, edge.y + 200, { steps: 5 });
  await page.mouse.up();
  const wide = (await panel.boundingBox()).width;
  check(
    wide > 800 && (await page.locator('.source').boundingBox()).width >= 150,
    'the panel beside the code can be dragged far wider than the inspector',
    `${wide}`,
  );
  await shot('20-scoped-visual-wide');

  // Maximise shows the visual in place of the code, as a file's visual is
  // shown, and the Source button at the right end of the toolbar returns.
  await panel.getByRole('button', { name: 'Maximise the visual' }).click();
  const toSource = page.locator('.toolbar .source-tab');
  await toSource.waitFor();
  await page.locator('.main .canvas iframe').waitFor();
  const inspectorWidth = (await page.locator('.inspector').boundingBox()).width;
  check(
    /handler\.go › lines 21–23/.test(
      await page.locator('.toolbar .crumb').textContent(),
    ) &&
      (await page.locator('.source').count()) === 0 &&
      (await page.locator('.inspector.source-panel').count()) === 0 &&
      inspectorWidth <= 560 &&
      (await page.locator('.toolbar .select option').count()) === 2 &&
      (await page.locator('.insp-tabs .itab .count').textContent()) === '1',
    'maximise shows the visual with its controls and its inspector in place of the code',
    `${inspectorWidth}`,
  );
  await shot('21-scoped-visual-maximised');
  // The Source button is the last control of the toolbar.
  const sourceIsLast = await toSource.evaluate((button) => {
    const bar = button.closest('.toolbar').getBoundingClientRect();
    const box = button.getBoundingClientRect();
    const buttons = [...button.closest('.toolbar').querySelectorAll('button')];
    return buttons[buttons.length - 1] === button && bar.right - box.right < 24;
  });
  const noBackButton =
    (await page
      .locator('.toolbar', { hasText: 'Back to the code' })
      .count()) === 0;
  await toSource.click();
  await panel.waitFor();
  check(
    (await page.locator('.source').count()) === 1 &&
      Math.abs((await panel.boundingBox()).width - wide) < 2 &&
      (await scopeSection.locator('.scope-kinds .chip.on').count()) === 1 &&
      sourceIsLast &&
      noBackButton,
    'the Source button at the right end of the toolbar shows the code again with the visual beside it',
    `${sourceIsLast} ${noBackButton}`,
  );

  // Closing the open code lists what the file has, and the mark opens it
  // again.
  await panel.getByRole('button', { name: 'Close the discussion' }).click();
  const listed = panel.locator('.scope-list .scope-row');
  check(
    (await listed.count()) === 1 &&
      /lines 21–23/.test(await words(listed)) &&
      /1 discussion · blueprint/.test(await words(listed)) &&
      (await page.locator('.source-line.in-scope').count()) === 0,
    'with nothing open, the panel lists the code that has a discussion or a visual',
    await listed.first().textContent(),
  );
  await mark.click();
  await scopeSection.locator('.scope-kinds .chip.on').waitFor();
  check(
    (await page.locator('.source-line.in-scope').count()) === 3 &&
      (await ask.locator('.ask-q').count()) === 2,
    'a click on the mark in front of the code opens its discussion and visual again',
  );

  // The library opens such a visual beside its code too.
  await showKind('Blueprint');
  await page.locator('.insp-tabs').waitFor();
  await libraryItem.click();
  await panel.waitFor();
  await scopeSection.locator('.scope-kinds .chip.on').waitFor();
  check(
    (await page.locator('.source-line.ref').getAttribute('data-line')) === '21',
    'the library opens a visual of selected code beside that code',
  );
  // Leave the panel at a usual width for whatever runs after this.
  const wideEdge = await page.locator('.insp-edge .splitter').boundingBox();
  await page.mouse.move(wideEdge.x + 3, wideEdge.y + 200);
  await page.mouse.down();
  await page.mouse.move(wideEdge.x + 480, wideEdge.y + 200, { steps: 5 });
  await page.mouse.up();
}

// ---- a streaming answer and the scroll position of the discussion
// While an answer streams in, the discussion keeps its newest text in view
// only while it is scrolled to its end. A user who scrolls up to read is
// left where they are, also when the answer is complete. A new question
// brings the end into view again.
{
  await page.locator('.tab.source-tab').click();
  await page.locator('.source-line').first().waitFor();
  await page
    .getByRole('button', { name: 'Discuss this file', exact: true })
    .click();
  const ask = page.locator('.source-panel .ask');
  const log = ask.locator('.ask-log');
  const question = ask.getByLabel('Question');
  const askButton = ask.getByRole('button', { name: 'Ask', exact: true });
  // How far the log is from its end, in pixels.
  const fromEnd = () =>
    log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  const scrolled = () => log.evaluate((el) => el.scrollTop);
  // Waits until the streamed text is taller than the log by `extra` pixels.
  const tallerBy = (extra) =>
    log.evaluate(
      (el, extra) =>
        new Promise((done) => {
          const look = () =>
            el.scrollHeight > el.clientHeight + extra
              ? done()
              : requestAnimationFrame(look);
          look();
        }),
      extra,
    );

  await page.evaluate(() => (window.__mockAskStream = 40));
  await question.fill('Walk me through this file.');
  await askButton.click();
  await ask.locator('.ask-a.waiting').waitFor();
  await tallerBy(200);
  check(
    (await fromEnd()) <= 24,
    'while an answer streams in, the discussion follows its newest text',
    String(await fromEnd()),
  );
  await log.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(400);
  check(
    (await scrolled()) === 0,
    'after the user scrolls up, newly streamed text does not move the discussion',
    String(await scrolled()),
  );
  await ask.locator('.ask-a.waiting').waitFor({ state: 'detached' });
  check(
    (await scrolled()) === 0,
    'the complete answer does not move the discussion either',
    String(await scrolled()),
  );

  await question.fill('And the next part?');
  await askButton.click();
  await ask.locator('.ask-a.waiting').waitFor();
  await page.waitForTimeout(400);
  check(
    (await fromEnd()) <= 24,
    'a new question brings the end of the discussion into view again',
    String(await fromEnd()),
  );
  await ask.locator('.ask-a.waiting').waitFor({ state: 'detached' });
  await page.evaluate(() => (window.__mockAskStream = 0));
}

// ---- pinned discussions
// A discussion about code is closed when the user goes to another file. A
// pinned discussion stays open, and the panel lists it beside every file. A
// click on a link in an answer that leads to another file pins the
// discussion. The button with the pin in the heading pins it and takes the
// pin away.
{
  const panel = page.locator('.inspector.source-panel');
  const scopeSection = panel.locator('.sp-section', { hasText: 'Discussion' });
  const ask = panel.locator('.ask');
  const heading = scopeSection.locator('.sp-what');
  const pin = panel.getByRole('button', {
    name: /^(Pin|Unpin) this discussion/,
  });
  const close = panel.getByRole('button', { name: 'Close the discussion' });
  const pinnedRows = panel.locator('.scope-list .scope-row.pinned');

  // The discussion about lines 21 to 23 of handler.go, with an answer that
  // names a line of store.go.
  await close.click();
  await panel
    .locator('.scope-list .scope-row', { hasText: 'lines 21–23' })
    .click();
  await ask.getByLabel('Question').fill('Where does the batch go elsewhere?');
  await ask.getByRole('button', { name: 'Ask', exact: true }).click();
  await ask.locator('.ask-a.waiting').waitFor();
  await ask.locator('.ask-a.waiting').waitFor({ state: 'detached' });
  const questions = await ask.locator('.ask-q').count();
  const title = await ask
    .locator('.ask-title, select[aria-label="Discussion"] option:checked')
    .first()
    .textContent();
  check(
    (await pin.getAttribute('aria-pressed')) === 'false' &&
      (await heading.textContent()) === 'lines 21–23',
    'a discussion is not pinned until the user pins it',
    await heading.textContent(),
  );

  // A link to a line of the same file pins nothing.
  await ask
    .locator('button.ref', { hasText: 'internal/orders/handler.go:20' })
    .last()
    .click();
  await page.locator('.source-line.ref[data-line="20"]').waitFor();
  check(
    (await pin.getAttribute('aria-pressed')) === 'false' &&
      (await ask.locator('.ask-q').count()) === questions,
    'a link to a line of the same file leaves the discussion open and not pinned',
  );

  // Without a pin, another file closes the discussion.
  await row('store.go').click();
  await page.locator('.source-line[data-line="6"]').waitFor();
  await panel.locator('.sp-section').first().waitFor();
  check(
    (await ask.count()) === 0 && (await pinnedRows.count()) === 0,
    'a discussion that is not pinned is closed when the user goes to another file',
  );

  // A link to a line of another file pins the discussion and keeps it open.
  await row('handler.go').click();
  await panel
    .locator('.scope-list .scope-row', { hasText: 'lines 21–23' })
    .click();
  await ask
    .locator('button.ref', { hasText: 'internal/orders/store.go:6' })
    .click();
  await page.locator('.source-line.ref[data-line="6"]').waitFor();
  check(
    (await ask.locator('.ask-q').count()) === questions &&
      (await pin.getAttribute('aria-pressed')) === 'true' &&
      (await heading.textContent()) === 'handler.go › lines 21–23' &&
      /handler\.go · Lines 21–23/.test(
        await words(scopeSection.locator('.scope-where')),
      ) &&
      (await page.locator('.source-line.in-scope').count()) === 0,
    'a link to a line of another file pins the discussion, which stays open beside that file and names its own file',
    `${await heading.textContent()} | ${await words(scopeSection.locator('.scope-where'))}`,
  );
  await shot('21b-pinned-discussion');

  // The code trail lists the places the links of the discussion led to,
  // under the file the discussion is about: the line of the same file from
  // the click before, and the line of the other file.
  await page.getByRole('tab', { name: 'Trail', exact: true }).click();
  const trailList = page.locator('.trail-list').first();
  const fromTalk = trailList.locator('.trail-row:not(.file)', {
    has: page.locator('.nav-tag', { hasText: 'cited' }),
  });
  await fromTalk.nth(1).waitFor();
  const talkStops = await fromTalk.evaluateAll((rows) =>
    rows.map(
      (row) =>
        (row.classList.contains('on') ? '*' : '') +
        row.querySelector('.name').textContent,
    ),
  );
  const talkHint = await fromTalk
    .nth(1)
    .locator('.trail-go')
    .getAttribute('title');
  // The name of the file whose row is the last file row above the row of
  // the stop in the other file.
  const talkFile = await fromTalk.nth(1).evaluate((row) => {
    let above = row.previousElementSibling;
    while (above && !above.classList.contains('file'))
      above = above.previousElementSibling;
    return above?.querySelector('.name')?.textContent ?? null;
  });
  check(
    talkStops.join(' | ') === 'handler.go:20 | *store.go:6' &&
      talkFile === 'handler.go' &&
      talkHint ===
        `internal/orders/store.go:6, cited in the discussion "${title}", which is about handler.go:21`,
    'a link of a discussion becomes a stop of the trail under the file the discussion is about',
    `${talkStops.join(' | ')} / ${talkFile} / ${talkHint}`,
  );
  await shot('21d-trail-of-discussion');
  await page.getByRole('tab', { name: 'Files', exact: true }).click();
  await row('store.go').waitFor();

  // With nothing open, the pinned discussion is listed beside the other
  // file, and a click opens it there.
  await close.click();
  await pinnedRows.first().waitFor();
  check(
    (await pinnedRows.count()) === 1 &&
      (await pinnedRows.locator('.pinned-title').textContent()) === title &&
      /handler\.go › lines 21–23/.test(await words(pinnedRows)),
    'with nothing open, the panel lists the pinned discussion beside another file',
    await words(pinnedRows),
  );
  await shot('21c-pinned-list');
  await pinnedRows.click();
  await ask.locator('.ask-q').first().waitFor();
  check(
    (await ask.locator('.ask-q').count()) === questions &&
      (await page.locator('.source-line[data-line="6"]').count()) === 1 &&
      (await heading.textContent()) === 'handler.go › lines 21–23',
    'a click on a pinned discussion opens it and leaves the file on screen',
  );

  // The visual of the pinned discussion fills the editor area while
  // another file is selected. The toolbar and the step that regenerates
  // the visual name the file of the discussion, not the selected file.
  {
    const chip = scopeSection.locator('.scope-kinds .chip:not(.make)').first();
    if (!(await chip.evaluate((el) => el.classList.contains('on'))))
      await chip.click();
    await panel.getByRole('button', { name: 'Maximise the visual' }).click();
    await page.locator('.main .canvas iframe').waitFor();
    const crumb = await page.locator('.toolbar .crumb').textContent();
    await page
      .locator('.toolbar')
      .getByRole('button', { name: 'Regenerate…' })
      .click();
    const step = page.locator('.dialog[aria-labelledby="instructions-title"]');
    await step.waitFor();
    const stepTitle = await words(step.locator('h2'));
    await page.keyboard.press('Escape');
    await step.waitFor({ state: 'detached' });
    await page.locator('.toolbar .source-tab').click();
    await panel.waitFor();
    await ask.locator('.ask-q').first().waitFor();
    check(
      /handler\.go › lines 21–23/.test(crumb) &&
        /lines 21–23 in handler\.go/.test(stepTitle) &&
        (await page.locator('.source-line[data-line="6"]').count()) === 1,
      'the enlarged visual of a pinned discussion is regenerated for the file of the discussion, while another file is selected',
      `${crumb} | ${stepTitle}`,
    );
  }

  // The link above the discussion goes to its own file.
  await scopeSection.locator('.scope-where button.ref').click();
  await page.locator('.source-line.ref[data-line="21"]').waitFor();
  check(
    (await page.locator('.source-line.in-scope').count()) === 3 &&
      (await heading.textContent()) === 'lines 21–23' &&
      (await pin.getAttribute('aria-pressed')) === 'true',
    'the link above a pinned discussion goes to the code it is about',
  );

  // Without its pin, the discussion is closed by the next file again.
  await pin.click();
  check(
    (await pin.getAttribute('aria-pressed')) === 'false',
    'the pin button takes the pin away',
  );
  // The discussion is open and not pinned. Beside the changes of the same
  // file the panel shows the discussion about the change in its place,
  // and the open discussion is on show again when the text is.
  const changesOfFile = page.getByRole('button', {
    name: 'Changes',
    exact: true,
  });
  await changesOfFile.click();
  await page.locator('.diff').waitFor();
  await panel.locator('.ask').waitFor();
  const besideChanges = {
    heading: await heading.textContent(),
    pins: await pin.count(),
    closes: await close.count(),
  };
  await changesOfFile.click();
  await page.locator('.source-line.in-scope').first().waitFor();
  check(
    besideChanges.heading === 'handler.go' &&
      besideChanges.pins === 0 &&
      besideChanges.closes === 0 &&
      (await heading.textContent()) === 'lines 21–23',
    'an open discussion that is not pinned gives way to the discussion about the change beside a diff, and is back with the text',
    `${JSON.stringify(besideChanges)} / ${await heading.textContent()}`,
  );
  await row('store.go').click();
  await page.locator('.source-line[data-line="6"]').waitFor();
  check(
    (await ask.count()) === 0 && (await pinnedRows.count()) === 0,
    'a discussion whose pin was taken away is closed by the next file and is no longer listed',
  );

  // The pin button pins a discussion about a whole file too.
  await row('handler.go').click();
  await page.locator('.source-line').first().waitFor();
  await page
    .getByRole('button', { name: 'Discuss this file', exact: true })
    .click();
  await ask.locator('.ask-q').first().waitFor();
  await pin.click();
  await row('store.go').click();
  await page.locator('.source-line[data-line="6"]').waitFor();
  check(
    (await ask.locator('.ask-q').count()) > 0 &&
      (await heading.textContent()) === 'handler.go' &&
      (await words(scopeSection.locator('.scope-where'))) === 'handler.go',
    'a pinned discussion about a whole file stays open beside another file and names its file',
    await heading.textContent(),
  );

  // The same panel is beside a diff, so the pinned discussion stays open
  // beside the changes of the file on screen.
  await changesOfFile.click();
  await page.locator('.diff').waitFor();
  const pinnedBesideDiff = {
    panels: await panel.count(),
    heading: await heading.textContent(),
    questions: await ask.locator('.ask-q').count(),
    pinned: await pin.getAttribute('aria-pressed'),
  };
  // "Discuss the changes of this file" shows the discussion about the
  // change. The pinned discussion is listed above it.
  await page
    .getByRole('button', { name: 'Discuss the changes of this file' })
    .first()
    .click();
  await panel.locator('.chip', { hasText: 'This file' }).waitFor();
  const changeOnShow = {
    heading: await heading.textContent(),
    listed: await pinnedRows.count(),
    pins: await pin.count(),
  };
  // A click on the pinned discussion opens it beside the diff, and closing
  // it shows the discussion about the change again.
  await pinnedRows.first().click();
  await ask.locator('.ask-q').first().waitFor();
  const reopened = {
    heading: await heading.textContent(),
    diff: await page.locator('.diff').count(),
    closeSays: await close.getAttribute('data-tip'),
  };
  await close.click();
  await panel.locator('.chip', { hasText: 'This file' }).waitFor();
  check(
    pinnedBesideDiff.panels === 1 &&
      pinnedBesideDiff.heading === 'handler.go' &&
      pinnedBesideDiff.questions > 0 &&
      pinnedBesideDiff.pinned === 'true' &&
      changeOnShow.heading === 'store.go' &&
      changeOnShow.listed === 1 &&
      changeOnShow.pins === 0 &&
      reopened.heading === 'handler.go' &&
      reopened.diff === 1 &&
      reopened.closeSays ===
        'Close this and show the discussion of the change' &&
      (await pinnedRows.count()) === 1,
    'a pinned discussion is shown beside a diff as it is beside a file: it stays open, it is listed above the discussion about the change, and it opens and closes there',
    `${JSON.stringify(pinnedBesideDiff)} / ${JSON.stringify(changeOnShow)} / ${JSON.stringify(reopened)}`,
  );
  // The text of the file is shown again, with the pinned discussion open,
  // as the next steps expect it.
  await changesOfFile.click();
  await page.locator('.source-line[data-line="6"]').waitFor();
  await pinnedRows.first().click();
  await ask.locator('.ask-q').first().waitFor();
  // Deleting a pinned discussion takes its pin with it.
  await ask.locator('.ask-head .tb-btn').click();
  await ask.locator('.ask-head .tb-btn').click();
  await ask.locator('.ask-q').first().waitFor({ state: 'detached' });
  await close.click();
  check(
    (await pinnedRows.count()) === 0,
    'a pinned discussion that is deleted is no longer listed',
  );
  await row('handler.go').click();
  await page.locator('.source-line').first().waitFor();
}

// ---- the app starts with the folder that was open when it last stopped
// The stand-in backend names that folder when the test has put its path in
// the session storage. The page is loaded again, which is a new start of the
// app. Without the path, the app starts on the welcome screen.
{
  await page.evaluate(() =>
    sessionStorage.setItem('mockLastWorkspace', '/mock/shop'),
  );
  await page.reload();
  await row('go.mod').waitFor();
  check(
    (await page.locator('.welcome').count()) === 0 &&
      (await page.locator('.titlebar').innerText()).includes('shop'),
    'the app opens the folder that was open when it last stopped',
  );
  await page.evaluate(() => sessionStorage.removeItem('mockLastWorkspace'));
  await page.reload();
  await page.getByRole('button', { name: 'Open folder…' }).waitFor();
  check(
    (await page.locator('.tree .row').count()) === 0,
    'the app starts on the welcome screen when no folder was open',
  );
}

// ---- several windows
// The app can have several windows, each with a folder of its own. The
// browser has one window, so the stand-in backend stands for the other
// windows (see `windowNew`, `workspaceFocus` and `onSettingsChanged` in
// src/lib/ipc/mock.ts). The page shows the welcome screen here.
{
  // A new window is asked for with the button of the title bar and with
  // the key. This window stays as it is.
  await page.getByRole('button', { name: 'New window' }).click();
  await page.keyboard.press(`${mod}+Shift+KeyN`);
  await page.waitForFunction(() => window.__mockNewWindows === 2);
  check(
    (await page.locator('.welcome').count()) === 1,
    'the button "New window" of the title bar and the key with Shift and N each ask for a new window, and this window stays as it is',
  );

  // A folder that another window has open is not opened in this window.
  await page.evaluate(
    () => (window.__mockOtherWindow = '/mock/ledger-service'),
  );
  await page.locator('.recent', { hasText: 'ledger-service' }).click();
  await page.waitForFunction(() => window.__mockFocused?.length === 1);
  check(
    (await page.locator('.welcome').count()) === 1 &&
      (await page.locator('.tree .row').count()) === 0,
    'a folder that another window has open is brought to the front in that window, and this window does not open it',
    await page.evaluate(() => JSON.stringify(window.__mockFocused)),
  );
  await page.evaluate(() => delete window.__mockOtherWindow);

  // A setting that another window changed is used here at once. The
  // setting that lists the ignored files is one the tree shows.
  await page.locator('.recent', { hasText: 'shop' }).click();
  await row('go.mod').waitFor();
  const paleBefore = await page.locator('.row.ignored').count();
  await page.evaluate(() =>
    window.__mockSettingsChanged({ showIgnoredFiles: true }),
  );
  await page.locator('.row.ignored').first().waitFor();
  const eye = page.getByRole('button', { name: 'Show ignored files' });
  const eyeOn = await eye.getAttribute('aria-pressed');
  await page.evaluate(() =>
    window.__mockSettingsChanged({ showIgnoredFiles: false }),
  );
  await page.locator('.row.ignored').first().waitFor({ state: 'detached' });
  check(
    paleBefore === 0 && eyeOn === 'true',
    'a setting that another window changed is used in this window, and the tree is listed again for it',
    `${paleBefore} ${eyeOn}`,
  );
  await page.reload();
  await page.getByRole('button', { name: 'Open folder…' }).waitFor();
}

// ---- the branch in the title bar
// The name of the branch that is checked out is shown after the name of the
// app, whichever tab of the sidebar is open. It is read from git again
// when the window comes to the front. A long name is cut short, and its
// label gives all of it.
{
  await page.locator('.recent', { hasText: 'shop' }).click();
  await row('internal').waitFor();
  const branch = page.locator('.titlebar .title-branch');
  await branch.locator('.name', { hasText: 'main' }).waitFor();
  check(
    (await page
      .getByRole('tab', { name: 'Files', exact: true })
      .getAttribute('aria-selected')) === 'true' &&
      (await branch.getAttribute('data-tip')) ===
        'The branch that is checked out: main',
    'the title bar names the branch while the Files tab of the sidebar is open',
    String(await branch.getAttribute('data-tip')),
  );
  const long =
    'feature/a-branch-with-a-name-that-is-too-long-for-the-title-bar';
  await page.evaluate((name) => {
    window.__mockGitBranch = name;
    window.dispatchEvent(new Event('focus'));
  }, long);
  await branch.locator('.name', { hasText: 'feature/' }).waitFor();
  check(
    (await branch
      .locator('.name')
      .evaluate((name) => name.scrollWidth > name.clientWidth)) &&
      (await branch.getAttribute('data-tip')).endsWith(long),
    'a long branch name is cut short in the title bar, and its label gives all of it',
  );
  await page.evaluate(() => {
    delete window.__mockGitBranch;
    window.dispatchEvent(new Event('focus'));
  });
  await branch.locator('.name', { hasText: 'main' }).waitFor();
}

// ---- finding text in the files
// The key with Shift and F opens the Search tab of the sidebar. The text is
// searched for in every file as it is typed, the results are grouped by
// file, and a click on one shows it in the source view. The first three
// buttons beside the box match the case, whole words and a regular
// expression. The fourth button shows two fields that take glob patterns
// for the files to search and the files to leave out.
{
  const tab = (name) => page.getByRole('tab', { name, exact: true });
  const box = page.getByLabel('Find in files');
  const note = page.locator('.search-note');
  const groups = page.locator('.search-results .nav-file');
  const hits = page.locator('.search-results .nav-row');
  const option = (name) => page.getByRole('button', { name, exact: true });
  const says = (text) => note.filter({ hasText: text }).waitFor();
  await row('internal').click();
  await row('orders').click();
  await row('handler.go').click();
  await page.locator('.tab.source-tab').click();
  await page.locator('.source-line').first().waitFor();
  check(
    (await page.locator('.side-tabs .side-tab').count()) === 5 &&
      (await page.locator('.side-tabs .side-tab .ico').count()) === 5 &&
      (await page.locator('.side-tabs').innerText()).trim() === '',
    'the tabs of the sidebar are five icons: files, search, trail, commits and branches',
  );

  // The key with Shift and T, C, B or E opens the Trail, the Commits, the
  // Branches or the Files tab.
  const chosenTab = () =>
    page
      .locator('.side-tabs .side-tab[aria-selected="true"]')
      .getAttribute('aria-label');
  const byKey = [];
  for (const letter of ['t', 'c', 'b', 'e']) {
    await page.keyboard.press(`${mod}+Shift+${letter}`);
    await page.waitForTimeout(100);
    byKey.push(await chosenTab());
  }
  check(
    byKey.join() === 'Trail,Commits,Branches,Files' &&
      (await page.locator('.dialog').count()) === 0,
    'the key with Shift and T, C, B or E opens the Trail, the Commits, the Branches or the Files tab of the sidebar, and no dialog',
    byKey.join(),
  );

  await page.keyboard.press(`${mod}+Shift+f`);
  await box.waitFor();
  check(
    (await tab('Search').getAttribute('aria-selected')) === 'true' &&
      (await box.evaluate((input) => input === document.activeElement)) &&
      (await page.locator('.source-find').count()) === 0,
    'the key with Shift and F opens the Search tab with the keyboard in its box, and not the search of the file',
  );
  await page.keyboard.type('batch');
  await says('9 results in 2 files.');
  const heads = (await groups.allInnerTexts()).map((text) =>
    text.replace(/\s+/g, ' ').trim(),
  );
  check(
    (await hits.count()) === 9 &&
      heads.join(' | ') ===
        '▾ handler.go internal/orders 7 | ▾ store.go internal/orders 2',
    'the text is searched for in every file as it is typed, and the results are grouped by file',
    heads.join(' | '),
  );
  await shot('22-search');

  // A click on a result goes to its line, with the found text marked.
  await hits.nth(3).click();
  await page.locator('.source-line.ref[data-line="28"]').waitFor();
  check(
    (await page.evaluate(
      () => CSS.highlights?.get('nav-target')?.size ?? 0,
    )) === 1 &&
      (await hits.nth(3).getAttribute('class')).includes('on') &&
      (await hits.nth(3).locator('mark').innerText()) === 'Batch',
    'a click on a result shows its line in the source view with the found text marked',
  );
  await hits.nth(7).click();
  await page.locator('.toolbar .crumb', { hasText: 'store.go' }).waitFor();
  await page.locator('.source-line.ref[data-line="6"]').waitFor();
  check(
    (await hits.count()) === 9,
    'a result in another file opens that file, and the list of results stays',
  );

  // The files of a result can be closed to their heading.
  await groups.first().click();
  check(
    (await hits.count()) === 2 &&
      (await groups.first().getAttribute('aria-expanded')) === 'false',
    'a click on the heading of a file closes the results of that file',
    String(await hits.count()),
  );
  await groups.first().click();

  // The button at the right of the sentence about the search closes every
  // file, and opens every file when all of them are closed.
  const allGroups = page.locator('.search-head .tb-btn');
  await allGroups.click();
  check(
    (await hits.count()) === 0 &&
      (await groups.count()) === 2 &&
      (await allGroups.getAttribute('aria-label')) === 'Expand all files',
    'the button beside the sentence about the search closes every file and leaves the headings',
    `${await hits.count()} rows`,
  );
  await shot('22a-search-closed');
  await groups.nth(1).click();
  check(
    (await hits.count()) === 2 &&
      (await allGroups.getAttribute('aria-label')) === 'Collapse all files',
    'a file of the results can be opened alone after every file was closed',
    `${await hits.count()} rows`,
  );
  await allGroups.click();
  await allGroups.click();
  check(
    (await hits.count()) === 9 &&
      (await allGroups.getAttribute('aria-label')) === 'Collapse all files',
    'the button opens every file of the results when all of them are closed',
    `${await hits.count()} rows`,
  );

  // The three options.
  await box.fill('Batch');
  await option('Match case').click();
  await says('5 results in 2 files.');
  await option('Match case').click();
  await box.fill('batch');
  await option('Match whole word').click();
  await says('4 results in 2 files.');
  await option('Match whole word').click();
  await says('9 results in 2 files.');
  check(
    true,
    'matching the case and matching whole words each leave fewer results',
  );
  await option('Use a regular expression').click();
  await box.fill('max\\w+ =');
  await says('1 result in 1 file.');
  const found = await hits.first().locator('mark').innerText();
  await box.fill('(batch');
  await says('That regular expression cannot be read');
  check(
    found === 'maxBatch =' &&
      (await hits.count()) === 0 &&
      (await note.getAttribute('class')).includes('problem'),
    'a regular expression is searched for, and one that cannot be read is explained in place of the results',
    found,
  );
  await shot('22b-search-problem');
  // The same text is fine when it is not a regular expression.
  await option('Use a regular expression').click();
  await says('No results.');

  // The files to include and exclude.
  const include = page.getByLabel('Files to include', { exact: true });
  const exclude = page.getByLabel('Files to exclude', { exact: true });
  const filesButton = option('Files to include and exclude');
  // True when the button is drawn as on.
  const filesOn = () =>
    filesButton.evaluate((button) => button.classList.contains('on'));
  await box.fill('batch');
  await says('9 results in 2 files.');
  await filesButton.click();
  await include.waitFor();
  check(
    (await include.evaluate((input) => input === document.activeElement)) &&
      (await exclude.count()) === 1 &&
      (await filesButton.getAttribute('aria-expanded')) === 'true' &&
      !(await filesOn()),
    'the fourth button shows the fields for the files to include and exclude, with the keyboard in the first',
  );
  await page.keyboard.type('store.go');
  await says('2 results in 1 file.');
  await include.fill('*.go');
  await exclude.fill('store.*, web');
  await says('7 results in 1 file.');
  const leftAfterExclude = (await groups.allInnerTexts()).join(' ');
  await shot('22c-search-files');
  await include.fill('./internal/orders/s*');
  await exclude.fill('');
  await says('2 results in 1 file.');
  const leftFromRoot = (await groups.allInnerTexts()).join(' ');
  await include.fill('billing, *.{ts,md}');
  await says('No results.');
  check(
    leftAfterExclude.includes('handler.go') &&
      !leftAfterExclude.includes('store.go') &&
      leftFromRoot.includes('store.go'),
    'only the files that a pattern to include matches are searched, and a file that a pattern to exclude matches is not',
    `${leftAfterExclude} / ${leftFromRoot}`,
  );
  await include.fill('*.{go');
  await says('The file pattern "*.{go" cannot be read');
  check(
    (await hits.count()) === 0 &&
      (await note.getAttribute('class')).includes('problem'),
    'a file pattern that cannot be read is explained in place of the results',
    await note.innerText(),
  );
  // A pattern that matches a folder leaves out every file below it. The
  // patterns are used also while the two fields are hidden, and the button
  // is then drawn as on.
  await include.fill('');
  await exclude.fill('orders');
  await says('No results.');
  await filesButton.click();
  check(
    (await include.count()) === 0 &&
      (await filesButton.getAttribute('aria-expanded')) === 'false' &&
      (await filesOn()) &&
      (await hits.count()) === 0,
    'hiding the two fields keeps their patterns in use, and the button is drawn as on',
  );
  await filesButton.click();
  await exclude.fill('');
  await says('9 results in 2 files.');
  await filesButton.click();
  check(
    (await exclude.count()) === 0 && !(await filesOn()),
    'without a pattern every file is searched again, and the button is drawn as off',
  );

  // Text that is selected in the code is searched for when the key is
  // pressed.
  await page.locator('.file-tab', { hasText: 'handler.go' }).click();
  await page.locator('.toolbar .crumb', { hasText: 'handler.go' }).waitFor();
  await page.locator('.source-line[data-line="15"] .source-text').waitFor();
  const word = await pointOf(15, 'Limiter');
  await page.mouse.dblclick(word.x, word.y);
  await page.keyboard.press(`${mod}+Shift+f`);
  await says('results in');
  check(
    (await box.inputValue()) === 'Limiter' &&
      (await box.evaluate((input) => input === document.activeElement)),
    'the key searches for the text that is selected in the code',
    await box.inputValue(),
  );
  await tab('Files').click();
  await row('go.mod').waitFor();
  check(
    (await page.locator('.search-panel').count()) === 0,
    'the Files tab shows the file tree again',
  );
}

// ---- the code trail and the pinned lines
// The Trail tab of the sidebar lists how the user went through the code. A
// file the user opened is a row, and a name the user followed is a row
// under the row it was followed from. A click on Back or Forward with the
// Alt key held moves in the trail. A click without the key goes to the
// place the user looked at before or after this one, and leaves the trail
// as it is. A double click on a line number with the Alt key held pins the
// line, and the tab lists the pinned lines of every file.
{
  const tab = (name) => page.getByRole('tab', { name, exact: true });
  const trail = page.locator('.trail-list').first();
  const pins = page.locator('.trail-list.pins .trail-row');
  const back = page.locator('.toolbar [aria-label="Back"]');
  const forward = page.locator('.toolbar [aria-label="Forward"]');
  const crumb = (name) =>
    page.locator('.toolbar .crumb', { hasText: name }).waitFor();
  const atLine = (line) =>
    page.locator(`.source-line.ref[data-line="${line}"]`).waitFor();
  const numberOf = (line) =>
    page.locator(`.source-line[data-line="${line}"] .source-num`);
  // Each row of the trail as its level, a star when it is drawn as chosen,
  // and its text.
  const stops = async () =>
    (
      await trail
        .locator('.trail-row')
        .evaluateAll((rows) =>
          rows.map(
            (row) =>
              row.dataset.level +
              (row.classList.contains('on') ? '*' : '') +
              ' ' +
              row.querySelector('.trail-go').innerText,
          ),
        )
    ).map((text) => text.replace(/\s+/g, ' ').trim());
  const pinned = async () =>
    (await pins.locator('.trail-go').allInnerTexts()).map((text) =>
      text.replace(/\s+/g, ' ').trim(),
    );

  await tab('Trail').click();
  await page.getByRole('button', { name: 'Clear the trail' }).click();
  await trail.locator('.trail-note').waitFor();
  check(
    (await stops()).length === 0 && (await pins.count()) === 0,
    'the button in the heading of the trail empties it',
  );

  // A name is followed into another file.
  await followClick(await pointOf(24, 'Allow'));
  await crumb('limiter.go');
  await trail.locator('.trail-row').nth(1).waitFor();
  check(
    (await stops()).join(' | ') ===
      '0 handler.go internal/orders | 1* Allow limiter.go:5',
    'following a name adds a stop under the file it was followed from',
    (await stops()).join(' | '),
  );

  // Back with the Alt key goes to the stop the name was followed from, at
  // the line it was followed on.
  await back.click({ modifiers: ['Alt'] });
  await crumb('handler.go');
  await atLine(24);
  check(
    (await stops()).join(' | ') ===
      '0* handler.go internal/orders | 1 Allow limiter.go:5' &&
      (await forward.isEnabled()),
    'Back with the Alt key held goes to the line the name was followed on, and adds no stop',
    (await stops()).join(' | '),
  );

  // A definition in the same file is a stop too, beside the first one.
  await followClick(await pointOf(29, 'Flush'));
  await atLine(34);
  const withTwo =
    '0 handler.go internal/orders | 1 Allow limiter.go:5 | ' +
    '1* Flush handler.go:34';
  check(
    (await stops()).join(' | ') === withTwo,
    'going back and following another name keeps the first stop and adds a second one beside it',
    (await stops()).join(' | '),
  );
  await shot('23-trail');

  // Back without the key goes to the place the user looked at before this
  // one. The line the name was followed on is highlighted for a moment, and
  // the line an earlier jump led to is not.
  await back.click();
  await page.locator('.source-line.came-back[data-line="29"]').waitFor();
  check(
    (await page.locator('.source-line.ref').count()) === 0,
    'Back highlights only the line the name was followed on',
  );
  check(
    (await stops()).length === 3,
    'Back without the Alt key goes to the place before and adds no stop',
    (await stops()).join(' | '),
  );
  await forward.click({ modifiers: ['Alt'] });
  await atLine(34);
  check(
    (await stops()).join(' | ') === withTwo,
    'Forward with the Alt key held goes to the stop under the current one that was visited last',
    (await stops()).join(' | '),
  );

  // The keys for Back and Forward with Shift held move in the trail too.
  await page.keyboard.press('Alt+Shift+ArrowLeft');
  await atLine(29);
  const afterBackKey = (await stops()).join(' | ');
  await page.keyboard.press('Alt+Shift+ArrowRight');
  await atLine(34);
  check(
    afterBackKey ===
      '0* handler.go internal/orders | 1 Allow limiter.go:5 | ' +
        '1 Flush handler.go:34' && (await stops()).join(' | ') === withTwo,
    'the keys for Back and Forward with Shift held go back and forward in the trail',
    afterBackKey,
  );

  // A click on a stop goes there.
  await trail.locator('.trail-go', { hasText: 'Allow' }).click();
  await crumb('limiter.go');
  await atLine(5);
  check(
    (await stops())[1] === '1* Allow limiter.go:5',
    'a click on a stop of the trail goes to its line and makes it the current stop',
    (await stops()).join(' | '),
  );

  // A double click on a line number with the Alt key held pins the line.
  await numberOf(5).dblclick({ modifiers: ['Alt'] });
  await page.locator('.source-line.pinned[data-line="5"]').waitFor();
  await numberOf(3).dblclick();
  await page.locator('.source-line.bookmarked[data-line="3"]').waitFor();
  const colours = await page.evaluate(() =>
    [5, 3, 1].map(
      (line) =>
        getComputedStyle(
          document.querySelector(
            `.source-line[data-line="${line}"] .source-num`,
          ),
        ).color,
    ),
  );
  check(
    new Set(colours).size === 3 &&
      (await page.locator('.source .bookmark-mark.pin').count()) === 1 &&
      (await page.locator('.source-tick.pin').count()) === 1 &&
      (await page.locator('.bookmarks-tab .count').textContent()) === '1',
    'a pinned line has its own colour, ribbon and tick, and is not counted with the bookmarks of the file',
    colours.join(' | '),
  );
  check(
    (await pinned()).join(' | ') ===
      'limiter.go:5 func (l *Limiter) Allow(customer string) bool { return true }' &&
      (await trail
        .locator('.trail-row', { hasText: 'Allow' })
        .locator('.trail-act')
        .getAttribute('aria-pressed')) === 'true',
    'the Trail tab lists the pinned line, and the stop of that line shows that it is pinned',
    (await pinned()).join(' | '),
  );

  // A line can be bookmarked and pinned together. It then has one ribbon
  // and one tick in both colours, and the number of a bookmarked line.
  await numberOf(5).dblclick();
  await page.locator('.source-line.bookmarked.pinned[data-line="5"]').waitFor();
  const together = await page.evaluate(() => {
    const style = (selector) =>
      getComputedStyle(document.querySelector(selector));
    return {
      ribbons: document.querySelectorAll(
        '.source-line[data-line="5"] .bookmark-mark',
      ).length,
      ribbon: style('.source-line[data-line="5"] .bookmark-mark.both')
        .backgroundImage,
      tick: style('.source-tick.pin.both').backgroundImage,
      number: style('.source-line[data-line="5"] .source-num').color,
      bookmarkNumber: style('.source-line[data-line="3"] .source-num').color,
      width: document
        .querySelector('.source-line[data-line="5"] .source-mark')
        .getBoundingClientRect().width,
      plainWidth: document
        .querySelector('.source-line[data-line="1"] .source-mark')
        .getBoundingClientRect().width,
    };
  });
  check(
    together.ribbons === 1 &&
      together.ribbon.includes('gradient') &&
      together.tick.includes('gradient') &&
      together.number === together.bookmarkNumber &&
      together.width === together.plainWidth &&
      (await page.locator('.bookmarks-tab .count').textContent()) === '2' &&
      (await pins.count()) === 1,
    'a line that is bookmarked and pinned has one ribbon and one tick in both colours, in the room one ribbon has',
    JSON.stringify(together),
  );
  await shot('23c-bookmark-and-pin');
  // Each of the two is removed by its own double click, and the other one
  // stays.
  await numberOf(5).dblclick({ modifiers: ['Alt'] });
  await page
    .locator('.source-line.bookmarked:not(.pinned)[data-line="5"]')
    .waitFor();
  const pinsWithout = await pins.count();
  await numberOf(5).dblclick({ modifiers: ['Alt'] });
  await page.locator('.source-line.bookmarked.pinned[data-line="5"]').waitFor();
  await numberOf(5).dblclick();
  await page
    .locator('.source-line.pinned:not(.bookmarked)[data-line="5"]')
    .waitFor();
  check(
    pinsWithout === 0 &&
      (await pins.count()) === 1 &&
      (await page.locator('.source-line.bookmarked').count()) === 1,
    'removing the pin of such a line leaves its bookmark, and removing the bookmark leaves its pin',
  );

  // A stop is pinned with the button of its row.
  const flush = trail.locator('.trail-row', { hasText: 'Flush' });
  await flush.hover();
  await flush.getByRole('button', { name: 'Pin this line' }).click();
  await pins.nth(1).waitFor();
  check(
    (await pinned())[0] ===
      'handler.go:34 func (h *Handler) Flush(ctx context.Context) error {',
    'the pin button of a stop pins its line, and the pinned lines are in the order of their files',
    (await pinned()).join(' | '),
  );
  await pins.first().locator('.trail-go').click();
  await crumb('handler.go');
  await atLine(34);
  check(
    (await page.locator('.source-line.pinned[data-line="34"]').count()) === 1,
    'a click on a pinned line goes to it',
  );
  await shot('23b-trail-pins');

  // The pinned lines and the trail are kept with the folder. Opening the
  // folder shows the Files tab of the sidebar and then the file tabs it
  // had, so the test waits for both before it looks at the Trail tab.
  const openAgain = async () => {
    await page.keyboard.press(`${mod}+o`);
    await page.locator('.side-tab.on[aria-label="Files"]').waitFor();
    await page.locator('.file-tab.on', { hasText: 'handler.go' }).waitFor();
    await tab('Trail').click();
    await trail.locator('.trail-row').first().waitFor();
  };
  const beforeOpening = (await stops()).join(' | ');
  await openAgain();
  await pins.nth(1).waitFor();
  check(
    (await pinned()).length === 2 &&
      beforeOpening ===
        '0* handler.go internal/orders | 1 Allow limiter.go:5 | ' +
          '1 Flush handler.go:34' &&
      (await stops()).join(' | ') === beforeOpening,
    'the pinned lines and the trail are there again when the folder is opened again',
    `${beforeOpening} / ${(await stops()).join(' | ')}`,
  );
  // A trail that was emptied is empty when the folder is opened again. The
  // file tab that is shown then becomes its first stop.
  await page.getByRole('button', { name: 'Clear the trail' }).click();
  await trail.locator('.trail-note').waitFor();
  await openAgain();
  check(
    (await stops()).join(' | ') === '0* handler.go internal/orders',
    'a trail that was emptied starts again when the folder is opened again',
    (await stops()).join(' | '),
  );
  await pins.first().hover();
  await pins
    .first()
    .getByRole('button', { name: /^Remove the pin from/ })
    .click();
  await pins.nth(1).waitFor({ state: 'detached' });
  check(
    (await pinned()).join(' | ').startsWith('limiter.go:5 ') &&
      (await page.locator('.source-line.pinned').count()) === 0,
    'the button of a pinned line in the list removes the pin',
    (await pinned()).join(' | '),
  );

  // Names that are followed one after the other stay in one column, and a
  // row is set in only under a stop that has several stops under it. The
  // file has four functions: One calls Two, and Two calls Three and Four.
  await followClick(await pointOf(24, 'Allow'));
  await crumb('limiter.go');
  await page.evaluate(() =>
    window.__mockSetFile(
      'nav/chain.go',
      [
        'package nav',
        '',
        'func One() int {',
        '\treturn Two()',
        '}',
        '',
        'func Two() int {',
        '\treturn Three() + Four()',
        '}',
        '',
        'func Three() int {',
        '\treturn 3',
        '}',
        '',
        'func Four() int {',
        '\treturn 4',
        '}',
        '',
      ].join('\n'),
    ),
  );
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('nav/chain');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await crumb('chain.go');
  await page.locator('.tab.source-tab').click();
  await page.locator('.source-line[data-line="4"] .source-text').waitFor();
  // How each row under a file is joined to the stop it was followed from.
  // A row that starts a branch has a horizontal line into its square, and
  // is written with a dot. A row that continues from the row above it has
  // a vertical line down to its square, and is written with a bar.
  const drawn = () =>
    trail
      .locator('.trail-row:not(.file)')
      .evaluateAll((rows) =>
        rows
          .map(
            (row) =>
              (row.querySelector('.trail-rail.branch') ? '•' : '') +
              (row.querySelector('.trail-rail.stop.from') ? '|' : '') +
              row.querySelector('.trail-go .name').innerText,
          )
          .join(' '),
      );
  const foldOf = (name) =>
    trail.locator('.trail-row.file', { hasText: name }).locator('.trail-fold');
  check(
    (await stops()).join(' | ') ===
      '0 handler.go internal/orders | 0* chain.go nav' &&
      (await foldOf('handler.go').getAttribute('aria-expanded')) === 'false' &&
      (await trail
        .locator('.trail-row.file', { hasText: 'handler.go' })
        .locator('.trail-count')
        .innerText()) === '1' &&
      (await foldOf('chain.go').getAttribute('aria-expanded')) === null,
    'a file that does not hold the current stop is one row with the number of its stops',
    (await stops()).join(' | '),
  );
  await followClick(await pointOf(4, 'Two'));
  await atLine(7);
  await followClick(await pointOf(8, 'Three'));
  await atLine(11);
  const inOneColumn =
    '0 handler.go internal/orders | 0 chain.go nav | ' +
    '1 Two chain.go:7 | 1* Three chain.go:11';
  const chain = `${(await stops()).join(' | ')} / ${await drawn()}`;
  check(
    chain === `${inOneColumn} / •Two |Three`,
    'names followed one after the other are rows in one column, joined by a line',
    chain,
  );
  await page.keyboard.press('Alt+Shift+ArrowLeft');
  await atLine(8);
  await followClick(await pointOf(8, 'Four'));
  await atLine(15);
  const fork = `${(await stops()).join(' | ')} / ${await drawn()}`;
  check(
    fork ===
      '0 handler.go internal/orders | 0 chain.go nav | 1 Two chain.go:7 | ' +
        '2 Three chain.go:11 | 2* Four chain.go:15 / •Two •Three •Four',
    'a second name followed from the same stop sets both rows in by one step, each with a line from that stop',
    fork,
  );
  await shot('23d-trail-columns');

  // The arrow of a file hides its stops and shows them.
  await foldOf('handler.go').click();
  const bothOpen = (await stops()).length;
  await foldOf('chain.go').click();
  const hidden = (await stops()).join(' | ');
  check(
    bothOpen === 6 &&
      hidden ===
        '0 handler.go internal/orders | 1 Allow limiter.go:5 | 0* chain.go nav' &&
      (await trail
        .locator('.trail-row.file', { hasText: 'chain.go' })
        .locator('.trail-count')
        .innerText()) === '3',
    'the arrow of a file shows its stops and hides them, and a file that hides the current stop is drawn as chosen',
    hidden,
  );
  // Another current stop in a file shows the stops of that file again.
  await page.keyboard.press('Alt+Shift+ArrowLeft');
  await atLine(8);
  check(
    (await stops()).join(' | ') ===
      '0 handler.go internal/orders | 1 Allow limiter.go:5 | ' +
        '0 chain.go nav | 1* Two chain.go:7 | 2 Three chain.go:11 | ' +
        '2 Four chain.go:15',
    'when another stop of a file becomes the current one, the file shows its stops again',
    (await stops()).join(' | '),
  );

  // The up and down arrows with Alt and Shift held go to the file the list
  // shows above and below the file that holds the current stop.
  await page.keyboard.press('Alt+Shift+ArrowUp');
  await crumb('handler.go');
  const fileAbove = (await stops()).join(' | ');
  // handler.go is the first file of the list, so the key does nothing now.
  await page.keyboard.press('Alt+Shift+ArrowUp');
  await page.keyboard.press('Alt+Shift+ArrowDown');
  await crumb('chain.go');
  check(
    fileAbove ===
      '0* handler.go internal/orders | 1 Allow limiter.go:5 | ' +
        '0 chain.go nav' &&
      (await stops()).join(' | ') ===
        '0 handler.go internal/orders | 1 Allow limiter.go:5 | ' +
          '0* chain.go nav | 1 Two chain.go:7 | 2 Three chain.go:11 | ' +
          '2 Four chain.go:15',
    'the up and down arrows with Alt and Shift held go to the previous and the next file of the trail',
    `${fileAbove} / ${(await stops()).join(' | ')}`,
  );

  // The key with E lists the trail in a dialog. The text box of the dialog
  // has the keyboard focus, and the arrow keys choose a row.
  const pick = page.locator('.trail-pick');
  const box = page.locator('.dialog.quick .input');
  // Each row of the dialog as its name, with `>` in front of the chosen
  // row, a star in front of the row of the current stop, and `~` in front
  // of a row that is listed only because a row under it matches.
  const picks = async () =>
    (
      await pick
        .locator('.trail-row')
        .evaluateAll((rows) =>
          rows.map(
            (row) =>
              (row.classList.contains('on') ? '>' : '') +
              (row.classList.contains('here') ? '*' : '') +
              (row.classList.contains('above') ? '~' : '') +
              row.querySelector('.trail-go .name').innerText,
          ),
        )
    ).join(' ');
  const boxHasFocus = () =>
    box.evaluate((input) => document.activeElement === input);
  await page.keyboard.press(`${mod}+KeyE`);
  await pick.waitFor();
  const opened = `${await picks()} / ${await boxHasFocus()}`;
  check(
    opened === 'handler.go >*chain.go Two Three Four / true',
    'the key with E lists the trail in a dialog, with the current stop as the chosen row and the keyboard in the text box',
    opened,
  );
  await shot('23e-trail-dialog');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const moved = await picks();
  await page.keyboard.press('Enter');
  await pick.waitFor({ state: 'detached' });
  await atLine(11);
  check(
    moved === 'handler.go *chain.go Two >Three Four' &&
      (await stops()).at(-2) === '2* Three chain.go:11',
    'the arrow keys choose a row of the dialog, and Enter goes to its stop and closes the dialog',
    `${moved} / ${(await stops()).join(' | ')}`,
  );

  // Text in the box leaves the stops that match it, under the stops they
  // were followed from. A click on a row goes to its stop.
  await page.keyboard.press(`${mod}+KeyE`);
  await pick.waitFor();
  await page.keyboard.type('limiter');
  const searched = `${await picks()} / ${await boxHasFocus()}`;
  await shot('23f-trail-dialog-search');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('rx');
  const none = await pick.locator('.trail-note').innerText();
  await box.fill('limiter');
  await pick.locator('.trail-go', { hasText: 'Allow' }).click();
  await pick.waitFor({ state: 'detached' });
  await crumb('limiter.go');
  await atLine(5);
  check(
    searched === '~handler.go >Allow / true' &&
      none.includes('No stop of the trail') &&
      (await stops())[1] === '1* Allow limiter.go:5',
    'text in the box of the dialog leaves the stops that match, and a click on a row goes to its stop',
    `${searched} / ${none} / ${(await stops()).join(' | ')}`,
  );

  // With an empty box, the left and right arrows hide and show the stops
  // of a file, and the left arrow on a stop chooses the row of its file.
  // The key with E closes the dialog.
  await page.keyboard.press(`${mod}+KeyE`);
  await pick.waitFor();
  const before = await picks();
  await page.keyboard.press('ArrowLeft');
  const onFile = await picks();
  await page.keyboard.press('ArrowLeft');
  const hiddenInDialog = await picks();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  const shown = await picks();
  await pick.locator('.trail-fold[aria-expanded="true"]').click();
  const byClick = `${await picks()} / ${await boxHasFocus()}`;
  await page.keyboard.press(`${mod}+KeyE`);
  await pick.waitFor({ state: 'detached' });
  const folds = [before, onFile, hiddenInDialog, shown, byClick].join(' | ');
  check(
    folds ===
      'handler.go >*Allow chain.go | >handler.go *Allow chain.go | ' +
        '>*handler.go chain.go | *handler.go >chain.go Two Three Four | ' +
        '*handler.go >chain.go / true',
    'the left and right arrows and a click on the arrow of a file hide and show its stops in the dialog, and the key with E closes the dialog',
    folds,
  );

  // The context menu of a row of the trail. Its commands for tabs are about
  // the tree the row is in: the file the user opened and the files that
  // were reached from it. The tree of handler.go holds limiter.go, and the
  // tree of chain.go holds only chain.go.
  const fileRow = (name) => trail.locator('.trail-row.file', { hasText: name });
  const stopRow = (name) =>
    trail.locator('.trail-row:not(.file)', {
      has: page.locator('.trail-go .name', { hasText: name }),
    });
  const menuLabels = async () =>
    (await page.locator('.menu-item .menu-label').allTextContents())
      .map((label) => label.trim())
      .join('|');
  // The colour of the tab of each file, or `-` for a tab without one.
  const tabColours = async (...names) => {
    const found = [];
    for (const name of names)
      found.push((await fileTab(name).getAttribute('data-colour')) ?? '-');
    return found.join();
  };
  await fileRow('handler.go').click({ button: 'right' });
  check(
    (await menuLabels()) ===
      'Close the tabs of other files|Remove from the trail|Copy path|Copy relative path' &&
      (await page.locator('.menu-swatch').count()) === 6,
    'a right-click on a row of the trail opens its menu, with a row of colours',
    await menuLabels(),
  );
  await swatch('Mark the tabs of these files green').click();
  check(
    (await tabColours('handler.go', 'limiter.go', 'chain.go')) ===
      'green,green,-',
    'a colour of that menu is given to the tabs of the files of the tree, and to no other tab',
    await tabColours('handler.go', 'limiter.go', 'chain.go'),
  );
  await fileRow('handler.go').click({ button: 'right' });
  const greenChosen = await swatch(
    'Mark the tabs of these files green',
  ).getAttribute('aria-checked');
  await swatch('No colour for the tabs of these files').click();
  check(
    greenChosen === 'true' &&
      (await tabColours('handler.go', 'limiter.go')) === '-,-',
    'the colour the tabs of the tree share is drawn as chosen, and the first button takes it away',
    `${greenChosen} / ${await tabColours('handler.go', 'limiter.go')}`,
  );

  // A stop is taken out of the trail alone. The stops under it stay.
  const chainFold = fileRow('chain.go').locator('.trail-fold');
  if ((await chainFold.getAttribute('aria-expanded')) === 'false')
    await chainFold.click();
  await stopRow('Two').click({ button: 'right' });
  const stopMenu = await menuLabels();
  await menuCommand('Remove from the trail').click();
  await stopRow('Two').waitFor({ state: 'detached' });
  check(
    stopMenu.includes('Remove from the trail') &&
      (await stopRow('Three').count()) === 1 &&
      (await stopRow('Four').count()) === 1,
    'Remove from the trail takes a stop out of the trail and leaves the stops under it',
    (await stops()).join(' | '),
  );

  // Every tab that is not the tab of a file of the tree is closed.
  await fileRow('chain.go').click({ button: 'right' });
  await menuCommand('Close the tabs of other files').click();
  await fileTab('handler.go').waitFor({ state: 'detached' });
  check(
    (await tabNames()).join() === 'chain.go' &&
      (await page.locator('.file-tab.on .name').textContent()) === 'chain.go',
    'Close the tabs of other files leaves the tabs of the files of the tree, and shows one of them',
    (await tabNames()).join(),
  );
  await fileRow('chain.go').click({ button: 'right' });
  const nothingToClose = await menuCommand(
    'Close the tabs of other files',
  ).isDisabled();
  await menuCommand('Remove from the trail').click();
  await fileRow('chain.go').waitFor({ state: 'detached' });
  check(
    nothingToClose &&
      (await stopRow('Three').count()) === 0 &&
      (await fileRow('handler.go').count()) === 1 &&
      (await tabNames()).join() === 'chain.go',
    'Remove from the trail takes a file out with the stops under it, and closes no tab',
    (await stops()).join(' | '),
  );

  // A right-click where the app has no menu opens no menu, and the menu of
  // the browser is cancelled.
  const cancelled = await page.evaluate(() => {
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    });
    document.querySelector('.trail-head').dispatchEvent(event);
    return event.defaultPrevented;
  });
  await page.waitForTimeout(50);
  check(
    cancelled && (await page.locator('.menu').count()) === 0,
    'a right-click where the app has no menu is cancelled and opens no menu',
  );

  // A text field has a menu with Cut, Copy, Paste and Select all.
  await tab('Search').click();
  const findBox = page.getByLabel('Find in files');
  await findBox.fill('needle');
  await findBox.click({ button: 'right' });
  // This menu opens a moment after the click, once no other part of the
  // window has opened a menu of its own.
  await page.locator('.menu').waitFor();
  const fieldMenu = await menuLabels();
  await menuCommand('Select all').click();
  await findBox.click({ button: 'right' });
  await menuCommand('Cut').click();
  const afterCut = await findBox.inputValue();
  await page.evaluate(() => (window.__mockClipboard = 'pasted text'));
  await findBox.click({ button: 'right' });
  const cutWithNothingSelected = await menuCommand('Cut').isDisabled();
  await menuCommand('Paste').click();
  await page.waitForFunction(
    () =>
      document.querySelector('[aria-label="Find in files"]').value ===
      'pasted text',
  );
  check(
    fieldMenu === 'Cut|Copy|Paste|Select all' &&
      afterCut === '' &&
      cutWithNothingSelected,
    'a right-click on a text field opens a menu that cuts, pastes and selects its text',
    `${fieldMenu} / "${afterCut}" / ${cutWithNothingSelected}`,
  );
  await findBox.fill('');
  await tab('Trail').click();
}

// ---- tabs in the diff view
// The code of nav/chain.go is indented with tabs. The diff view draws a tab
// as wide as the source view does.
{
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('nav/chain');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.toolbar .crumb', { hasText: 'chain.go' }).waitFor();
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.diff-line').first().waitFor();
  const tabInDiff = await tabInCharacters('.diff-line');
  check(
    tabInDiff === 4,
    'a tab at the start of a line of the diff view is four characters wide',
    String(tabInDiff),
  );
}

// ---- changed words, names and imports in the diff view
// `words/gauge.go` has one commit and a change that is not committed. The
// change replaces two lines by one that is mostly the same as the second
// of them. The line `limit := 3` exists only in the committed version.
{
  await page.evaluate(() => {
    const committed = [
      'package words',
      '',
      'import "words/valve.go"',
      '',
      'func Read(level int) int {',
      '\tlimit := 3',
      '\treturn regauge(level, limit)',
      '}',
      '',
      'func regauge(value int, factor int) int {',
      '\treturn value * factor',
      '}',
      '',
    ];
    const now = [...committed];
    now.splice(5, 2, '\treturn regauge(level, 30)');
    window.__mockSetFile('words/gauge.go', now.join('\n'));
    window.__mockSetFile(
      'words/valve.go',
      ['package words', '', 'func Open() {}', ''].join('\n'),
    );
    window.__mockGitHistory = {
      ...(window.__mockGitHistory ?? {}),
      'words/gauge.go': {
        pending: true,
        commits: [
          {
            commit: 'd1'.padEnd(40, '0'),
            author: 'Ada Writer',
            time: Math.floor(Date.now() / 1000) - 86_400,
            summary: 'Add the gauge',
            text: committed.join('\n'),
          },
        ],
      },
    };
    window.__mockGitStatus = [
      ...(window.__mockGitStatus ?? []),
      { path: 'words/gauge.go', status: 'modified' },
    ];
    window.__mockEditFile('go.mod');
  });
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('words/gauge');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.toolbar .crumb', { hasText: 'gauge.go' }).waitFor();
  await page.locator('.tab.source-tab').click();
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.diff-line.added').first().waitFor();

  // The marked text of the removed rows or of the added rows, with `|`
  // between two rows. A marked part that runs across the colours of the
  // code is several elements that touch, so the texts of the elements of
  // one row are joined.
  const marksIn = (rows) =>
    rows.evaluateAll((found) =>
      found
        .map((row) =>
          [...row.querySelectorAll('.diff-word')]
            .map((part) => part.textContent)
            .join(''),
        )
        .filter((text) => text !== '')
        .join('|'),
    );
  const wordsOf = (kind) => marksIn(page.locator(`.diff-line.${kind}`));
  const wordsButton = page.getByRole('button', {
    name: 'Highlight changed words',
  });
  const added = await wordsOf('added');
  const removed = await wordsOf('removed');
  check(
    (await wordsButton.getAttribute('aria-pressed')) === 'true' &&
      added === '30' &&
      removed === 'limit := 3|\tlimit',
    'the parts of a changed line that differ are marked, in the old version and in the new one',
    `${JSON.stringify(removed)} / ${JSON.stringify(added)}`,
  );
  const colours = await page.evaluate(() => {
    const colour = (selector) =>
      getComputedStyle(document.querySelector(selector)).backgroundColor;
    return [
      colour('.diff-line.added'),
      colour('.diff-line.added .diff-word'),
      colour('.diff-line.removed'),
      colour('.diff-line.removed .diff-word'),
    ];
  });
  check(
    colours[0] !== colours[1] && colours[2] !== colours[3],
    'a marked part has another colour than the row it is in',
    JSON.stringify(colours),
  );
  await shot('diff-words');
  // With the setting "Blue and orange" the added rows are blue and the
  // removed rows are orange. The attribute the setting gives the root
  // element is set on the page itself for this look.
  const otherColours = await page.evaluate(() => {
    const root = document.documentElement;
    root.dataset.diffColours = 'blue-orange';
    const value = (name) =>
      getComputedStyle(root).getPropertyValue(name).trim();
    const colour = (selector) =>
      getComputedStyle(document.querySelector(selector)).backgroundColor;
    return [
      value('--diff-added'),
      value('--diff-removed'),
      colour('.diff-line.added'),
      colour('.diff-line.removed'),
    ];
  });
  await shot('diff-words-blue-orange');
  await page.evaluate(() => {
    document.documentElement.dataset.diffColours = 'red-green';
  });
  // The blue and the orange of the setting have one value each in the dark
  // theme and another in the light theme.
  let blueAndOrange = ['#58a6ff', '#f0883e'];
  if (scheme === 'light') blueAndOrange = ['#0969da', '#bc4c00'];
  check(
    otherColours[0] === blueAndOrange[0] &&
      otherColours[1] === blueAndOrange[1] &&
      otherColours[2] !== colours[0] &&
      otherColours[3] !== colours[2],
    'with the setting "Blue and orange" added rows are blue and removed rows are orange',
    JSON.stringify(otherColours),
  );

  // The button turns the marks off and on. The versions are read again,
  // and the view stays where it is.
  const callsBefore = await page.evaluate(() => window.__mockDiffCalls);
  await wordsButton.click();
  await page.waitForFunction(
    () => document.querySelectorAll('.diff-word').length === 0,
  );
  check(
    (await wordsButton.getAttribute('aria-pressed')) === 'false' &&
      (await page.locator('.diff-line.added').count()) === 1 &&
      (await page.evaluate(() => window.__mockDiffCalls)) === callsBefore + 1,
    'the button "Highlight changed words" turns the marks off and leaves the changed lines',
    String(await page.locator('.diff-word').count()),
  );
  await wordsButton.click();
  await page.locator('.diff-word').first().waitFor();

  // Two columns: the old parts are on the left and the new ones on the
  // right.
  await page.getByRole('button', { name: 'Split' }).click();
  await page.locator('.diff-pane[data-column="new"] .diff-word').waitFor();
  const inColumn = (column) =>
    marksIn(page.locator(`.diff-pane[data-column="${column}"] .diff-line`));
  check(
    (await inColumn('new')) === '30' &&
      (await inColumn('old')) === 'limit := 3|\tlimit',
    'in two columns each version has its own marked parts',
    `${JSON.stringify(await inColumn('old'))} / ${JSON.stringify(await inColumn('new'))}`,
  );

  // The middle of the first place of `word` in the code of the first row
  // that `selector` matches, in pixels of the window.
  const diffPoint = (selector, word) =>
    page.evaluate(
      ([selector, word]) => {
        const holder = document.querySelector(`${selector} .source-text`);
        const at = holder.textContent.indexOf(word);
        const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
        let before = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (at < before + node.data.length) {
            const range = new Range();
            range.setStart(node, at - before);
            range.setEnd(node, at - before + 1);
            const box = range.getBoundingClientRect();
            return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
          }
          before += node.data.length;
        }
        return null;
      },
      [selector, word],
    );
  const newPane = '.diff-pane[data-column="new"]';
  const oldPane = '.diff-pane[data-column="old"]';
  const panel = page.locator('.inspector.source-panel');

  // A right click on a name of the new version, which is the file on
  // disk, offers the commands of the source view.
  const callPlace = await diffPoint(`${newPane} .diff-line.added`, 'regauge');
  await page.mouse.click(callPlace.x, callPlace.y, { button: 'right' });
  await menuCommand('Find references').waitFor();
  const offered = await page.locator('.menu-label').allTextContents();
  check(
    offered.some((label) => label.trim() === 'Go to definition') &&
      offered.some((label) => label.trim() === 'Find references') &&
      !offered.some((label) => label.trim() === 'Go to declaration'),
    'a right click on a name in the diff view offers its definition and its references',
    offered.join(' | '),
  );
  await menuCommand('Find references').click();
  await panel.locator('.symbol-panel h3', { hasText: 'regauge' }).waitFor();
  await panel.locator('.ref-row').first().waitFor();
  const definitionRows = await panel.locator('.nav-row').allInnerTexts();
  check(
    (await panel.locator('.sp-toggle').first().textContent()).includes(
      'References',
    ) &&
      definitionRows.some((text) => text.includes('gauge.go:9')) &&
      (await panel.locator('.ref-row').count()) === 2 &&
      (await page.locator('.diff-line').count()) > 0,
    'the panel beside the diff view lists the definition and the references of the name',
    definitionRows.join(' | ').replace(/\s+/g, ' '),
  );

  // A click on the heading "Discussion" closes that section to its
  // heading, and the references take the height it had.
  const talkHeading = panel.locator('.sp-toggle', { hasText: 'Discussion' });
  const refsSection = panel.locator('.sp-section').first();
  const refsHeightBefore = (await refsSection.boundingBox()).height;
  await talkHeading.click();
  await page.waitForFunction(
    () => !document.querySelector('.source-panel .sp-body.scope'),
  );
  const refsHeightClosed = (await refsSection.boundingBox()).height;
  check(
    (await talkHeading.getAttribute('aria-expanded')) === 'false' &&
      (await panel.locator('.sp-split').count()) === 0 &&
      (await panel.locator('.ref-row').count()) === 2 &&
      refsHeightClosed > refsHeightBefore + 40,
    'a click on the heading of the discussion beside the diff view closes it, and the references take its height',
    `references: ${Math.round(refsHeightBefore)} px, then ${Math.round(refsHeightClosed)} px`,
  );
  await talkHeading.click();
  await panel.locator('.sp-body.scope').waitFor();
  check(
    (await talkHeading.getAttribute('aria-expanded')) === 'true' &&
      (await panel.locator('.sp-split').count()) === 1 &&
      Math.abs((await refsSection.boundingBox()).height - refsHeightBefore) < 2,
    'a second click opens the discussion again, with the heights as they were',
    String(Math.round((await refsSection.boundingBox()).height)),
  );
  const usesNew = await page.locator(`${newPane} .diff-use`).allTextContents();
  check(
    JSON.stringify(usesNew) === '["regauge","regauge"]' &&
      (await page.locator(`${oldPane} .diff-use`).count()) === 0,
    'the uses of the selected name are marked in the version it was selected in',
    JSON.stringify(usesNew),
  );
  await shot('diff-names');

  // A reference in the file on screen is shown in the diff view, which
  // stays on screen.
  await panel.locator('.ref-row').last().click();
  await page.locator(`${newPane} .diff-line[class*="flash-"]`).waitFor();
  const flashed = await page
    .locator(`${newPane} .diff-line[class*="flash-"] .source-text`)
    .allTextContents();
  check(
    JSON.stringify(flashed) ===
      '["func regauge(value int, factor int) int {"]' &&
      (await page.locator('.source').count()) === 0,
    'a click on a reference in the file on screen shows its line in the diff view',
    JSON.stringify(flashed),
  );

  // A click on a name of the old version, which is in a commit. `limit`
  // is a local variable that only that version has.
  const limitUse = await diffPoint(`${oldPane} .diff-line.removed`, 'limit');
  await page.mouse.click(limitUse.x, limitUse.y);
  await panel.locator('.symbol-panel h3', { hasText: 'limit' }).waitFor();
  await panel.locator('.ref-row').first().waitFor();
  const limitText = (await panel.locator('.symbol-panel').innerText()).replace(
    /\s+/g,
    ' ',
  );
  const usesOld = await page.locator(`${oldPane} .diff-use`).allTextContents();
  check(
    limitText.includes('Selected in an earlier version of the file') &&
      limitText.includes('gauge.go:6') &&
      JSON.stringify(usesOld) === '["limit","limit"]' &&
      (await page.locator(`${newPane} .diff-use`).count()) === 0,
    'a click on a name of the old version looks the name up in that version',
    `${limitText.slice(0, 200)} / ${JSON.stringify(usesOld)}`,
  );
  await panel.locator('.ref-row').last().click();
  await page.locator(`${oldPane} .diff-line[class*="flash-"]`).waitFor();
  const flashedOld = await page
    .locator(`${oldPane} .diff-line[class*="flash-"] .source-text`)
    .allTextContents();
  check(
    JSON.stringify(flashedOld) === '["\\treturn regauge(level, limit)"]' &&
      (await page.locator('.source').count()) === 0,
    'a use of a local variable of the old version is shown in the old version',
    JSON.stringify(flashedOld),
  );

  // Escape leaves no name selected.
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => document.querySelectorAll('.diff-use').length === 0,
  );
  const refsHeading = panel.locator('.sp-toggle', { hasText: 'References' });
  check(
    (await panel.locator('.symbol-panel').count()) === 0 &&
      (await refsHeading.getAttribute('aria-expanded')) === 'false' &&
      (await talkHeading.getAttribute('aria-expanded')) === 'true',
    'Escape leaves no name selected, and the references are closed to their heading again',
    String(await panel.locator('.symbol-panel').count()),
  );

  // The discussion can be closed while the references have nothing to
  // show, and the button that discusses the changes of the file opens it
  // again.
  await talkHeading.click();
  await page.waitForFunction(
    () => !document.querySelector('.source-panel .sp-body'),
  );
  const closedAlone =
    (await panel.locator('.sp-section').count()) === 2 &&
    (await refsHeading.getAttribute('aria-expanded')) === 'false' &&
    (await talkHeading.getAttribute('aria-expanded')) === 'false';
  await page
    .getByRole('button', { name: 'Discuss the changes of this file' })
    .first()
    .click();
  await panel.locator('.sp-body.scope .ask').waitFor();
  check(
    closedAlone && (await talkHeading.getAttribute('aria-expanded')) === 'true',
    'the discussion beside the diff view closes to its heading, and "Discuss the changes of this file" opens it again',
    `closed alone: ${closedAlone}`,
  );

  // A local variable of a version in a commit is given up when that
  // version leaves the screen.
  const limitAgain = await diffPoint(`${oldPane} .diff-line.removed`, 'limit');
  await page.mouse.click(limitAgain.x, limitAgain.y);
  await panel.locator('.symbol-panel h3', { hasText: 'limit' }).waitFor();
  await page.getByRole('button', { name: 'Single' }).click();
  await page.locator('.diff-pane[data-column="both"]').waitFor();
  check(
    (await panel.locator('.symbol-panel h3', { hasText: 'limit' }).count()) ===
      1,
    'the selected name stays selected when the layout of the diff view changes',
    '',
  );
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.source-line').first().waitFor();
  check(
    (await page.locator('.symbol-panel h3').count()) === 0,
    'a name of a committed version is no longer selected when the diff view is left',
    String(await page.locator('.symbol-panel h3').count()),
  );

  // "Go to file" on the path of an import, in the diff view.
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.diff-fold, .diff-line').first().waitFor();
  await page.getByRole('button', { name: 'Whole file' }).click();
  const importRow = page.locator('.diff-line', { hasText: 'words/valve.go' });
  await importRow.waitFor();
  await importRow.locator('.tk-string').first().waitFor();
  const importBox = await importRow.locator('.tk-string').first().boundingBox();
  await page.mouse.click(
    importBox.x + importBox.width / 2,
    importBox.y + importBox.height / 2,
    { button: 'right' },
  );
  await menuCommand('Go to file').click();
  await page.locator('.toolbar .crumb', { hasText: 'valve.go' }).waitFor();
  check(
    (await page.locator('.file-tab.on', { hasText: 'valve.go' }).count()) === 1,
    '"Go to file" on an import in the diff view opens the file it names',
    await page.locator('.file-tab.on').innerText(),
  );
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('words/gauge');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.toolbar .crumb', { hasText: 'gauge.go' }).waitFor();
  await page.getByRole('button', { name: 'Changes only' }).click();
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.source-line').first().waitFor();
}

// ---- "Go to file" on an include, in the source view
// `inc/pump.cpp` includes a header of the workspace by its path, a header
// that two folders have, and a header of the system.
{
  await page.evaluate(() => {
    window.__mockSetFile(
      'inc/pump.cpp',
      [
        '#include "inc/valve.h"',
        '#include "dial.h"',
        '#include <vector>',
        '',
        'void run() {}',
        '',
      ].join('\n'),
    );
    window.__mockSetFile('inc/valve.h', 'struct Valve {};\n');
    window.__mockSetFile('rig/dial.h', 'struct Dial {};\n');
    window.__mockSetFile('bench/dial.h', 'struct Dial {};\n');
    window.__mockEditFile('go.mod');
  });
  const openPump = async () => {
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill('inc/pump');
    await page.locator('.quick-row').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.toolbar .crumb', { hasText: 'pump.cpp' }).waitFor();
    await page.locator('.tab.source-tab').click();
    await page.locator('.source-line[data-line="3"]').waitFor();
  };
  // Opens the context menu on the path of the include on line `line`.
  const menuOnInclude = async (line) => {
    const holder = page.locator(
      `.source-line[data-line="${line}"] .source-text`,
    );
    const box = await holder.boundingBox();
    const width = await holder.evaluate((element) => {
      const range = new Range();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().width;
    });
    // Three characters before the end of the line is inside the path.
    const character = width / (await holder.innerText()).length;
    await page.mouse.click(
      box.x + width - 3 * character,
      box.y + box.height / 2,
      { button: 'right' },
    );
  };
  await openPump();
  await menuOnInclude(1);
  await menuCommand('Go to file').waitFor();
  const onInclude = await page.locator('.menu-label').allTextContents();
  await menuCommand('Go to file').click();
  await page.locator('.toolbar .crumb', { hasText: 'valve.h' }).waitFor();
  check(
    onInclude[0].trim() === 'Go to file' &&
      (await page.locator('.file-tab.on', { hasText: 'valve.h' }).count()) ===
        1,
    'a right click on the path of an include offers "Go to file", which opens the header',
    onInclude.join(' | '),
  );

  // A header that two folders have: a menu lists both, and a click on one
  // opens it.
  await openPump();
  await menuOnInclude(2);
  await menuCommand('Go to file').click();
  await menuCommand('bench/dial.h').waitFor();
  const candidates = await page.locator('.menu-label').allTextContents();
  await menuCommand('bench/dial.h').click();
  await page.locator('.toolbar .crumb', { hasText: 'dial.h' }).waitFor();
  check(
    candidates
      .map((label) => label.trim())
      .sort()
      .join(' ') === 'bench/dial.h rig/dial.h' &&
      (await page.locator('.toolbar').innerText()).includes('bench'),
    'when several files fit an include, a menu lists them and a click opens one',
    candidates.join(' | '),
  );

  // A header that is not in the folder.
  await openPump();
  await menuOnInclude(3);
  await menuCommand('Go to file').click();
  const none = page.locator('.toast', {
    hasText: 'No file in this folder is named vector.',
  });
  await none.waitFor();
  check(
    (await page.locator('.file-tab.on', { hasText: 'pump.cpp' }).count()) === 1,
    'an include of a header outside the folder says that no file fits',
    await none.innerText(),
  );
}

// ---- what a selected text stands for, in a file that is read as a whole
{
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('go.mod');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.toolbar .crumb', { hasText: 'go.mod' }).waitFor();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await page
    .locator('.source-line[data-line="3"] .source-text', { hasText: '1.23' })
    .waitFor();
  check(
    (await page.locator('.source').getAttribute('data-reader')) === null,
    'go.mod is shown by the reader for whole files',
  );
  await menuOnText(3, '23');
  await page.locator('.menu-item', { hasText: 'Inspect “23”' }).click();
  await page.locator('.inspect').waitFor();
  check(
    (await inspected('Number', 'Hexadecimal')) === '0x17',
    'a selected number of a small file can be inspected in other notations',
    String(await inspected('Number', 'Hexadecimal')),
  );
  await page.getByRole('button', { name: 'Copy Hexadecimal' }).click();
  await page.locator('.inspect-copy', { hasText: 'Copied' }).waitFor();
  check(
    !canReadClipboard || (await clipboard()) === '0x17',
    'the button of a value copies the value',
  );
  // A press outside the box closes it.
  await page.mouse.click(700, 500);
  check(
    (await page.locator('.inspect').count()) === 0,
    'a press outside the box closes it',
  );
  // Text that stands for nothing else gets no such command.
  await menuOnText(1, 'module');
  check(
    (await page.locator('.menu-item', { hasText: 'Inspect' }).count()) === 0,
    'text that is only text has no command to inspect it',
  );
  await page.keyboard.press('Escape');
}

// ---- the margin lines of the code views
// Each row of the setting "Margin columns" draws a line after that many
// characters of code. go.mod is on screen in the source view.
{
  // Where the line of the first view matching `sizer` is drawn, and where
  // the character after `column` characters of a line begins. `at` says
  // which of the lines is meant, counted from 0.
  const marginAt = (sizer, column, at = 0) =>
    page.evaluate(
      ([sizer, column, at]) => {
        const view = document.querySelector(sizer);
        const style = getComputedStyle(view);
        if (style.backgroundImage === 'none') return null;
        const text = [...view.querySelectorAll('.source-text')].find(
          (one) =>
            one.textContent.length > column && !one.textContent.includes('\t'),
        );
        const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
        let left = column;
        let character = null;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (left < node.data.length) {
            const range = new Range();
            range.setStart(node, left);
            range.setEnd(node, left + 1);
            character = range.getBoundingClientRect().left;
            break;
          }
          left -= node.data.length;
        }
        return {
          line:
            view.getBoundingClientRect().left +
            parseFloat(style.backgroundPositionX.split(',')[at]),
          character,
          elements: view.querySelectorAll('*').length,
          period: style.backgroundSize.split(',')[at].trim().split(' ')[1],
        };
      },
      [sizer, column, at],
    );
  const dialog = page.locator('.dialog.settings');
  const openMargins = async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await dialog.getByRole('tab', { name: 'Source code', exact: true }).click();
  };
  const closeSettings = async () => {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  };
  // The row of a margin in the settings, counted from 1.
  const marginRow = (number) =>
    dialog.getByRole('group', { name: `Margin ${number}`, exact: true });
  const fillColumn = async (number, value) => {
    const column = marginRow(number).getByLabel('Column', { exact: true });
    await column.fill(value);
    await column.blur();
  };
  const setMargin = async (value) => {
    await openMargins();
    await fillColumn(1, value);
    await closeSettings();
  };
  check(
    (await marginAt('.source .source-sizer', 10)) === null,
    'no margin line is drawn until the setting names a column',
  );
  const before = await page.locator('.source .source-sizer *').count();
  await setMargin('10');
  let at = await marginAt('.source .source-sizer', 10);
  check(
    at && Math.abs(at.line - at.character) <= 1 && at.elements === before,
    'the margin line of the source view is drawn after that many characters, and adds no element',
    JSON.stringify({ at, before }),
  );
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.diff-line').first().waitFor();
  at = await marginAt('.diff-sizer', 10);
  check(
    at && Math.abs(at.line - at.character) <= 1,
    'the margin line of the diff view is drawn after that many characters',
    JSON.stringify(at),
  );
  // The same button shows the text of the file again.
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.source-line').first().waitFor();

  // Two more margins, each with a style and a colour of its own.
  await openMargins();
  const add = dialog.getByRole('button', { name: 'Add another margin' });
  check(
    (await marginRow(1)
      .getByRole('button', { name: /^Remove/ })
      .count()) === 0,
    'the only margin of the settings has no button that removes it',
  );
  await add.click();
  await fillColumn(2, '14');
  await marginRow(2).getByRole('button', { name: 'Broken' }).click();
  await marginRow(2).getByRole('button', { name: 'Red' }).click();
  await add.click();
  await fillColumn(3, '18');
  await marginRow(3).getByRole('button', { name: 'Dotted' }).click();
  await marginRow(3).getByRole('button', { name: 'Blue' }).click();
  await shot('settings-margins');
  check(
    await add.isDisabled(),
    'no margin can be added when there are three of them',
  );
  const saved = await page.evaluate(() => window.__mockSettings().margins);
  check(
    JSON.stringify(saved) ===
      JSON.stringify([
        { column: 10, style: 'solid', colour: null },
        { column: 14, style: 'broken', colour: 'red' },
        { column: 18, style: 'dotted', colour: 'blue' },
      ]),
    'each margin is saved with its column, its style and its colour',
    JSON.stringify(saved),
  );
  await closeSettings();
  const three = [];
  for (const [index, column] of [10, 14, 18].entries())
    three.push(await marginAt('.source .source-sizer', column, index));
  check(
    three.every((one) => one && Math.abs(one.line - one.character) <= 1) &&
      new Set(three.map((one) => one.period)).size === 3 &&
      three[2].elements === before,
    'three margin lines are drawn, each after its own number of characters and in its own style',
    JSON.stringify(three),
  );
  const colours = await page.evaluate(() => {
    const view = document.querySelector('.source .source-sizer');
    const probe = document.createElement('i');
    view.append(probe);
    const drawn = getComputedStyle(view).backgroundImage;
    const found = ['--shell-border', '--tab-red', '--tab-blue'].map((name) => {
      probe.style.color = `var(${name})`;
      return drawn.indexOf(getComputedStyle(probe).color);
    });
    probe.remove();
    return found;
  });
  check(
    colours[0] >= 0 && colours[0] < colours[1] && colours[1] < colours[2],
    'each margin line has the colour that was chosen for it',
    colours.join(),
  );
  await shot('margins');

  // Removing the first margin leaves the other two as they were.
  await openMargins();
  await marginRow(1).getByRole('button', { name: 'Remove margin 1' }).click();
  const left = await page.evaluate(() => window.__mockSettings().margins);
  check(
    left.map((margin) => margin.column).join() === '14,18' &&
      (await add.isEnabled()),
    'a margin can be removed, and another one added in its place',
    JSON.stringify(left),
  );
  await marginRow(2).getByRole('button', { name: 'Remove margin 2' }).click();
  await closeSettings();
  await setMargin('');
  check(
    (await marginAt('.source .source-sizer', 10)) === null,
    'an empty setting takes the margin line away',
  );
}

// ---- a file on screen that changes on disk
// go.mod is on screen in the source view.
{
  const counts = () =>
    page.evaluate(() => ({
      reads: window.__mockReads ?? 0,
      atOnce: window.__mockReadsAtOnce ?? 0,
      lists: window.__mockThreadLists ?? 0,
    }));
  const original = await page.evaluate(() => window.__mockFileText('go.mod'));
  const scoped = await page.evaluate(() => window.__mockScopedPaths());

  // The file is reported as changed, and has the bytes it had.
  let before = await counts();
  await page.evaluate(() => window.__mockEditFile('go.mod'));
  await page.waitForTimeout(300);
  let after = await counts();
  check(
    after.reads === before.reads,
    'a file that is reported as changed and has the same bytes is not read again',
    JSON.stringify({ before, after }),
  );
  check(
    !scoped.includes('go.mod') && after.lists === before.lists,
    'the discussions are not read again for a file that none of them is about a part of',
    JSON.stringify({ before, after, scoped }),
  );

  // The file changes four times while the first read of it is running.
  await page.evaluate(() => {
    window.__mockReadDelay = 200;
    window.__mockReadsAtOnce = 0;
  });
  before = await counts();
  for (let change = 1; change <= 4; change++) {
    await page.evaluate((text) => {
      window.__mockSetFile('go.mod', text);
      window.__mockEditFile('go.mod');
    }, `${original}// change ${change}\n`);
    await page.waitForTimeout(30);
  }
  await page
    .locator('.source .source-text', { hasText: '// change 4' })
    .waitFor();
  await page.waitForTimeout(300);
  after = await counts();
  check(
    after.atOnce === 1 && after.reads - before.reads === 2,
    'a file that changes while it is being read is read once more afterwards, and never twice at the same time',
    JSON.stringify({ before, after }),
  );
  await page.evaluate((text) => {
    window.__mockReadDelay = 0;
    window.__mockSetFile('go.mod', text);
    window.__mockEditFile('go.mod');
  }, original);
  await page
    .locator('.source .source-text', { hasText: '// change 4' })
    .waitFor({ state: 'detached' });

  // The numbers of the lines end at the same place, whatever their number
  // of digits. The file is given twelve lines for this.
  await page.evaluate(() => {
    window.__mockSetFile(
      'go.mod',
      Array.from({ length: 12 }, (_, at) => `// line ${at + 1}`).join('\n'),
    );
    window.__mockEditFile('go.mod');
  });
  await page.locator('.source .source-line[data-line="12"]').waitFor();
  const ends = await page.evaluate(() =>
    [9, 10].map((line) => {
      const number = document.querySelector(
        `.source .source-line[data-line="${line}"] .source-num`,
      );
      const range = new Range();
      range.selectNodeContents(number);
      return {
        end: range.getBoundingClientRect().right,
        start: range.getBoundingClientRect().left,
        box: number.getBoundingClientRect().left,
      };
    }),
  );
  check(
    Math.abs(ends[0].end - ends[1].end) < 0.5 &&
      ends[1].start >= ends[1].box - 0.5,
    'line numbers with one and with two digits end at the same place, inside their column',
    JSON.stringify(ends),
  );
  await page.evaluate((text) => {
    window.__mockSetFile('go.mod', text);
    window.__mockEditFile('go.mod');
  }, original);
  await page
    .locator('.source .source-line[data-line="12"]')
    .waitFor({ state: 'detached' });
}

// ---- the place of the caret, in the bottom right corner of the source view
// go.mod is on screen in the source view. Its text is
// "module example.com/shop", an empty line and "go 1.23".
{
  const place = page.locator('.source-frame .source-place');
  const said = async () => (await place.innerText()).trim();
  // Where the first file tab is.
  const tabBox = () =>
    page.evaluate(() => {
      const box = document.querySelector('.file-tab').getBoundingClientRect();
      return [box.left, box.width].map(Math.round).join(' ');
    });
  const tabBefore = await tabBox();
  check(
    (await place.count()) === 0,
    'the source view gives no place while it draws no caret',
  );

  // A click behind the end of the third line puts the caret there: 24
  // bytes of the first line, 1 of the second and 7 of the third are in
  // front of it.
  const third = await page
    .locator('.source-line[data-line="3"] .source-text')
    .boundingBox();
  await page.mouse.click(third.x + third.width + 6, third.y + 10);
  await page.locator('.source-field').waitFor();
  await place.waitFor();
  const clicked = await said();
  check(
    clicked === '3:8 · 32',
    'a click in the code shows the line, the column and the byte of the caret',
    clicked,
  );
  // The numbers are in the bottom right corner of the view, are smaller
  // than the code, let the code under them show, and do not take the
  // pointer. The row of file tabs is as it was.
  const look = await page.evaluate(() => {
    const frame = document
      .querySelector('.source-frame')
      .getBoundingClientRect();
    const made = document.querySelector('.source-place');
    const box = made.getBoundingClientRect();
    const style = getComputedStyle(made);
    // The browser gives a colour that is partly see-through as
    // "rgba(r, g, b, a)" or as "color(srgb r g b / a)".
    const alpha =
      /^rgba\(.*,\s*([\d.]+)\)$/.exec(style.backgroundColor) ??
      /\/\s*([\d.]+)\)$/.exec(style.backgroundColor);
    return {
      fromRight: Math.round(frame.right - box.right),
      fromBottom: Math.round(frame.bottom - box.bottom),
      pointer: style.pointerEvents,
      seeThrough: alpha != null && Number(alpha[1]) < 1,
      smaller:
        parseFloat(style.fontSize) <
        parseFloat(
          getComputedStyle(document.querySelector('.source')).fontSize,
        ),
    };
  });
  check(
    look.fromRight >= 0 &&
      look.fromRight <= 30 &&
      look.fromBottom >= 0 &&
      look.fromBottom <= 24 &&
      look.pointer === 'none' &&
      look.seeThrough &&
      look.smaller &&
      (await tabBox()) === tabBefore,
    'the place of the caret is small and see-through in the bottom right corner of the source view, takes no pointer, and leaves the file tabs as they are',
    JSON.stringify(look),
  );

  // A typed character of two bytes moves the caret by one column and by
  // two bytes. Taking it back moves the caret back.
  await page.keyboard.type('\u00e9');
  await page.waitForFunction(() =>
    document.querySelector('.source-place').textContent.includes('3:9'),
  );
  const typed = await said();
  await page.keyboard.press(`${mod}+z`);
  await page.waitForFunction(() =>
    document.querySelector('.source-place').textContent.includes('3:8'),
  );
  const takenBack = await said();
  check(
    typed === '3:9 · 34' && takenBack === '3:8 · 32',
    'typing moves the place of the caret, by the bytes of what was typed',
    `${typed} / ${takenBack}`,
  );

  // The caret is moved to the first line with the arrow keys.
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Home');
  await page.waitForFunction(() =>
    document.querySelector('.source-place').textContent.includes('1:1'),
  );
  check(
    (await said()) === '1:1 · 0',
    'the place of the caret follows the arrow keys',
    await said(),
  );

  // The diff view gives no place.
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.diff-line').first().waitFor();
  check(
    (await page.locator('.source-place').count()) === 0,
    'the diff view gives no place of a caret',
  );
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.source-line').first().waitFor();
}

// ---- the terminal
// The mock runs no shell. Its stand-in writes a prompt, shows what is typed
// and knows a few commands (see src/lib/ipc/mock-terminal.ts).
{
  // The lines the shown terminal draws that are not empty, last ones last.
  const drawn = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.term-holder .xterm-rows > div')]
        .map((row) => row.textContent.trimEnd())
        .filter((text) => text),
    );
  const draws = (text) =>
    page.waitForFunction(
      (text) =>
        document
          .querySelector('.term-holder .xterm-rows')
          ?.textContent.includes(text),
      text,
    );
  // What the mock knows about its terminals.
  const shells = () =>
    page.evaluate(() =>
      window.__mockTerminals.map((one) => ({
        cols: one.cols,
        rows: one.rows,
        written: one.written,
        sent: one.sent,
        acked: one.acked,
        ended: one.ended,
      })),
    );
  const focused = () =>
    page.evaluate(() => !!document.activeElement?.closest('.term-holder'));
  const enter = async (text) => {
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  };
  if (await page.locator('.dock-panel').count())
    await page.getByRole('button', { name: 'Hide the panel' }).click();

  await page.keyboard.press('Control+Backquote');
  await draws('$');
  check(
    (await page
      .getByRole('tab', { name: 'Terminal' })
      .getAttribute('aria-selected')) === 'true' && (await focused()),
    'Control with ` opens the panel on its Terminal tab, with a terminal that has the keyboard focus',
  );
  let all = await shells();
  const size = await page.evaluate(() => {
    const screen = document.querySelector('.term-holder .xterm-screen');
    const place = document.querySelector('.term-place');
    return {
      screen: screen.getBoundingClientRect().toJSON(),
      place: place.getBoundingClientRect().toJSON(),
    };
  });
  const cell = {
    width: size.screen.width / all[0].cols,
    height: size.screen.height / all[0].rows,
  };
  check(
    all.length === 1 &&
      size.screen.right <= size.place.right &&
      size.screen.bottom <= size.place.bottom &&
      size.place.right - size.screen.right < 14 + 10 + cell.width &&
      size.place.bottom - size.screen.bottom < cell.height,
    'the shell is started with as many columns and rows as fit the panel',
    JSON.stringify({ shell: all[0], size }),
  );
  await enter('echo hello there');
  await draws('hello there');
  check(
    (await shells())[0].written === 'echo hello there\r',
    'what is typed in the terminal is given to the shell',
    JSON.stringify((await shells())[0].written),
  );

  // The panel is made taller: the shell is told the new size.
  {
    const box = await dockBox();
    const across = box.x + 300;
    await page.mouse.move(across, box.y);
    await page.mouse.down();
    await page.mouse.move(across, box.y - 120, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(
      (rows) => window.__mockTerminals[0].rows > rows,
      all[0].rows,
    );
    await enter('size');
    const now = (await shells())[0];
    await draws(`${now.cols} columns, ${now.rows} rows`);
    check(
      now.rows > all[0].rows && now.cols === all[0].cols,
      'a taller panel gives the terminal more rows, and the shell is told',
      JSON.stringify(now),
    );
  }

  // The panel is dragged while the shell is slow to take a new size. One
  // size is sent at a time, and the shell ends with the size of the
  // drawing.
  {
    await page.evaluate(() => {
      window.__mockResizeDelay = 120;
      window.__mockResizesAtOnce = 0;
    });
    const box = await dockBox();
    const across = box.x + 300;
    await page.mouse.move(across, box.y);
    await page.mouse.down();
    for (const up of [-30, 40, 80, 20, 60]) {
      await page.mouse.move(across, box.y + up);
      await page.waitForTimeout(40);
    }
    await page.mouse.up();
    await page.waitForTimeout(600);
    const result = await page.evaluate(() => ({
      atOnce: window.__mockResizesAtOnce,
      shell: window.__mockTerminals[0].rows,
      drawn: document.querySelectorAll('.term-holder .xterm-rows > div').length,
    }));
    await page.evaluate(() => (window.__mockResizeDelay = 0));
    check(
      result.atOnce === 1 && result.shell === result.drawn,
      'while the panel is dragged, one size is sent to the shell at a time, and the last one is the size of the drawing',
      JSON.stringify(result),
    );
    check(
      (await page
        .locator('.term-holder .xterm-rows')
        .evaluate((rows) => getComputedStyle(rows).fontVariantLigatures)) ===
        'none',
      'the terminal draws its characters one by one, and joins no two into one sign',
    );
  }

  // The row of tabs keeps its place, and the terminal goes on while the
  // jobs are shown.
  const tabsAt = await page.locator('.dock-tabs').boundingBox();
  await page.getByRole('tab', { name: /^Jobs/ }).click();
  check(
    (await page.locator('.dock-panel .dock').count()) === 1 &&
      (await page.locator('.term-holder').count()) === 0 &&
      (await page.getByRole('button', { name: 'New terminal' }).count()) ===
        0 &&
      JSON.stringify(await page.locator('.dock-tabs').boundingBox()) ===
        JSON.stringify(tabsAt),
    'the Jobs tab shows the job panel under the same row of tabs',
  );
  await page.getByRole('tab', { name: 'Terminal' }).click();
  await draws('hello there');
  check(
    (await shells()).length === 1 && (await focused()),
    'the Terminal tab shows the same terminal again, with what it had drawn',
  );

  // A second terminal, and the list of the two.
  check(
    (await page.locator('.term-dock .job-row').count()) === 0,
    'one terminal has no list',
  );
  await page.getByRole('button', { name: 'New terminal' }).click();
  await page.locator('.term-dock .job-row').nth(1).waitFor();
  await page.waitForFunction(() => window.__mockTerminals.length === 2);
  await draws('$');
  check(
    (await page.locator('.term-dock .job-row .name').allTextContents()).join(
      ',',
    ) === 'mock,mock 2' &&
      (await page.locator('.term-dock .job-row.on').textContent()).includes(
        'mock 2',
      ) &&
      !(await drawn()).join('\n').includes('hello there'),
    'a second terminal is listed with a name of its own and is the one shown',
    JSON.stringify(await drawn()),
  );
  all = await shells();
  check(
    all[1].cols < all[0].cols,
    'the second terminal is started at the width that is left beside the list',
    JSON.stringify(all),
  );

  // A program that prints without end is held back until its output is
  // drawn, and all of it arrives.
  await enter('flood 20000');
  await draws('line 20000 of the flood');
  all = await shells();
  check(
    all[1].sent > 400000 && all[1].sent - all[1].acked < 5000,
    'the panel acknowledges the output it has drawn',
    JSON.stringify(all[1]),
  );
  const kept = await page.evaluate(
    () => document.querySelectorAll('.term-holder .xterm-rows > div').length,
  );
  check(
    kept === all[1].rows,
    'only the rows on screen are in the page, whatever was printed',
    String(kept),
  );

  // The list chooses the terminal.
  await page.locator('.term-dock .job-pick', { hasText: /^mock$/ }).click();
  await draws('hello there');
  check(
    (await focused()) && !(await drawn()).join('\n').includes('of the flood'),
    'a click in the list shows the other terminal and gives it the focus',
  );
  await page.waitForFunction(
    () => window.__mockTerminals[0].cols === window.__mockTerminals[1].cols,
  );

  // Paste from the menu.
  await page.evaluate(() => (window.__mockClipboard = 'echo pasted text'));
  await page.locator('.term-place').click({ button: 'right' });
  check(
    (await page.locator('.menu-item').allTextContents()).join(',') ===
      'Copy,Paste,Select all,Clear,New terminal,End this terminal',
    'the menu of a terminal has its commands',
    (await page.locator('.menu-item').allTextContents()).join(','),
  );
  await page.locator('.menu-item', { hasText: 'Paste' }).click();
  await draws('echo pasted text');
  check(
    (await shells())[0].written.endsWith('echo pasted text'),
    'Paste gives the text of the clipboard to the shell',
  );
  await page.keyboard.press('Enter');

  // A shell that ends takes its terminal with it.
  await enter('exit');
  await page.waitForFunction(() => window.__mockTerminals[0].ended);
  await draws('line 20000 of the flood');
  check(
    (await page.locator('.term-dock .job-row').count()) === 0 &&
      (await page.locator('.toast.error').count()) === 0,
    'after exit the terminal is gone, the other one is shown, and nothing is reported',
  );
  await enter('exit 3');
  await page.locator('.toast', { hasText: 'exit code 3' }).waitFor();
  check(
    (await page.locator('.dock-panel').count()) === 0,
    'an exit code other than 0 is reported, and the panel closes with its last terminal',
  );
  await page
    .locator('.toast', { hasText: 'exit code 3' })
    .locator('button')
    .click();

  // Opening the panel again starts a new terminal.
  await page.keyboard.press('Control+Backquote');
  await page.waitForFunction(() => window.__mockTerminals.length === 3);
  await draws('$');
  check(await focused(), 'showing the terminal again starts a new shell');
  await page.keyboard.press('Control+Backquote');
  check(
    (await page.locator('.dock-panel').count()) === 0 &&
      !(await shells())[2].ended,
    'Control with ` hides the panel while the terminal has the focus, and the shell goes on',
  );
  await page.keyboard.press(`${mod}+Shift+Y`);
  await draws('$');
  await page.getByRole('button', { name: 'End this terminal' }).click();
  await page.waitForFunction(() => window.__mockTerminals[2].ended);
  check(
    (await page.locator('.dock-panel').count()) === 0 &&
      (await page.locator('.toast.error').count()) === 0,
    'ending the last terminal closes the panel and reports nothing',
  );

  // A shell that cannot be started.
  await page.evaluate(
    () => (window.__mockTerminalFails = 'The shell could not be started.'),
  );
  await page.keyboard.press('Control+Backquote');
  await page
    .locator('.toast', { hasText: 'The shell could not be started.' })
    .waitFor();
  check(
    (await page.locator('.dock-panel').count()) === 0 &&
      (await shells()).length === 3,
    'a shell that cannot be started is reported, and no terminal is left',
  );
  await page
    .locator('.toast', { hasText: 'The shell could not be started.' })
    .locator('button')
    .click();
}

// ---- Back to a diff, finding text in a diff, and conflict markers
// Two files are added. `mend/work.go` has two changes that are not
// committed, at line 10 and at line 250, with a call of `Mend` beside the
// second one. Line 280, which is the same in both versions, calls `Mend`
// with `Part10`. `mend/tool.go` defines `Mend`.
{
  await page.evaluate(() => {
    const before = ['package mend', ''];
    for (let i = 3; i <= 300; i++) before.push(`const Part${i} = ${i}`);
    before[279] = 'var early = Mend(Part10)';
    const after = [...before];
    after[9] = 'const Part10 = 1000';
    after[249] = 'var mended = Mend(250)';
    const text = (lines) => lines.join('\n') + '\n';
    window.__mockSetFile('mend/work.go', text(after));
    window.__mockSetFile(
      'mend/tool.go',
      'package mend\n\nfunc Mend(n int) int {\n\treturn n\n}\n',
    );
    window.__mockGitHistory = {
      ...window.__mockGitHistory,
      'mend/work.go': {
        pending: true,
        commits: [
          {
            commit: 'e1'.padEnd(40, '0'),
            author: 'Ada Writer',
            time: 1_700_000_000,
            summary: 'Add the parts',
            text: text(before),
          },
        ],
      },
    };
    window.__mockGitStatus = [{ path: 'mend/work.go', status: 'modified' }];
    window.__mockEditFile('go.mod');
    window.dispatchEvent(new Event('focus'));
  });
  await page.getByRole('tab', { name: 'Commits' }).click();
  const backToCommits = page.getByRole('button', {
    name: 'Back to the commits',
  });
  if (await backToCommits.count()) await backToCommits.click();
  await page.getByText('Uncommitted changes', { exact: true }).first().click();
  const changed = page
    .locator('.changes-tree .row')
    .filter({ has: page.getByText('work.go', { exact: true }) });
  await changed.click();
  await page.locator('.diff-line.added').first().waitFor();

  // How far the diff is scrolled, whichever element scrolls.
  const diffTop = () =>
    page.evaluate(() =>
      Math.max(
        document.querySelector('.diff-scroll')?.scrollTop ?? 0,
        document.querySelector('.diff-pane')?.scrollTop ?? 0,
      ),
    );
  const mended = page.locator('.diff-line.added', { hasText: 'Mend(250)' });
  for (const layout of ['Single', 'Split']) {
    await page.getByRole('button', { name: 'Whole file' }).click();
    await page.getByRole('button', { name: layout, exact: true }).click();
    await page.getByRole('button', { name: 'Previous change' }).click();
    await page.getByRole('button', { name: 'Next change' }).click();
    await mended.waitFor();
    await page.waitForTimeout(200);
    const left = await diffTop();
    // The name `Mend` in the row, under which the menu is opened.
    const at = await mended.locator('.source-text').evaluate((holder) => {
      const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const from = node.data.indexOf('Mend');
        if (from < 0) continue;
        const range = new Range();
        range.setStart(node, from);
        range.setEnd(node, from + 4);
        const box = range.getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      }
      return null;
    });
    await page.mouse.click(at.x, at.y, { button: 'right' });
    await menuCommand('Go to definition').click();
    await page.locator('.source-line', { hasText: 'func Mend' }).waitFor();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await mended.waitFor();
    const highlighted = await page
      .locator('.diff-line.added[class*="flash-"]')
      .first()
      .textContent({ timeout: 5000 });
    check(
      highlighted.includes('Mend(250)'),
      `Back to a diff highlights the row the user came from (${layout})`,
      highlighted,
    );
    await page.waitForTimeout(200);
    const back = await diffTop();
    check(
      left > 1000 && Math.abs(back - left) <= 1,
      `Back from a definition shows the diff scrolled as it was (${layout})`,
      `${left} / ${back}`,
    );
  }

  // The ticks for the uses of a selected name, in one column and in two.
  // Clicks the first place of `word` in the row `row`.
  const clickWord = async (row, word) => {
    const at = await row.locator('.source-text').evaluate((holder, word) => {
      const start = holder.textContent.indexOf(word);
      const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
      let before = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (start < before + node.data.length) {
          const range = new Range();
          range.setStart(node, start - before);
          range.setEnd(node, start - before + 1);
          const box = range.getBoundingClientRect();
          return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
        }
        before += node.data.length;
      }
      return null;
    }, word);
    await page.mouse.click(at.x, at.y);
  };
  const useTicks = page.locator('.diff-tick.use');
  // The labels of the ticks, from the top down. The tick of the line the
  // name was selected on has a `*` after its label.
  const useLabels = () =>
    useTicks.evaluateAll((ticks) =>
      ticks
        .map((one) => {
          const label = one.getAttribute('aria-label');
          return one.classList.contains('selected') ? `${label}*` : label;
        })
        .join(),
    );
  // How far the first tick is from the right edge of a column, in pixels.
  const fromEdge = async (column) => {
    const tick = await useTicks.first().boundingBox();
    const pane = await page
      .locator(`.diff-pane[data-column="${column}"]`)
      .boundingBox();
    return Math.round(pane.x + pane.width - tick.x - tick.width);
  };
  const cut = page.locator('.diff-line.removed', { hasText: 'const Part10 ' });
  await page.getByRole('button', { name: 'Changes only' }).click();
  await page.getByRole('button', { name: 'Single', exact: true }).click();
  await page.getByRole('button', { name: 'Previous change' }).click();
  await clickWord(mended, 'Mend');
  await useTicks.first().waitFor();
  const inOne = await useLabels();
  const edgeInOne = await fromEdge('both');
  check(
    inOne === 'Go to the use on line 250*,Go to the use on line 280' &&
      edgeInOne === 42,
    'in one column each use of the selected name has a tick, also a use on a folded line',
    `${inOne} / ${edgeInOne}`,
  );
  await clickWord(cut, 'Part10');
  await page.waitForFunction(
    () => document.querySelectorAll('.diff-tick.use').length === 1,
  );
  const removedInOne = await useLabels();
  check(
    removedInOne === 'Go to the use on line 10*',
    'in one column a name of the old version has ticks only on removed lines, where it is marked',
    removedInOne,
  );

  await page.getByRole('button', { name: 'Split', exact: true }).click();
  await page.locator('.diff-pane[data-column="old"]').waitFor();
  await clickWord(cut, 'Part10');
  await useTicks.nth(1).waitFor();
  const inOld = await useLabels();
  const edgeInOld = await fromEdge('old');
  check(
    inOld === 'Go to the use on line 10*,Go to the use on line 280' &&
      edgeInOld === 16,
    'in two columns the ticks of a name of the old version are at the edge of the left column',
    `${inOld} / ${edgeInOld}`,
  );
  await shot('12q-diff-use-ticks-old');
  await clickWord(mended, 'Mend');
  await page
    .getByRole('button', { name: 'Go to the use on line 250' })
    .waitFor();
  const inNew = await useLabels();
  const edgeInNew = await fromEdge('new');
  check(
    inNew === 'Go to the use on line 250*,Go to the use on line 280' &&
      edgeInNew === 42,
    'in two columns the ticks of a name of the new version are at the edge of the right column',
    `${inNew} / ${edgeInNew}`,
  );
  await shot('12q-diff-use-ticks-new');
  const early = page.locator('.diff-pane[data-column="new"] .diff-line', {
    hasText: 'var early',
  });
  const wasFolded = (await early.count()) === 0;
  await useTicks.last().click();
  await early.waitFor();
  check(
    wasFolded &&
      (await early.getAttribute('class')).includes('flash-') &&
      (await early.locator('.diff-use').innerText()) === 'Mend' &&
      (await useTicks.count()) === 2,
    'a click on a tick opens the fold of its line, and the name stays selected',
    `${wasFolded} / ${await early.getAttribute('class')}`,
  );
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.diff-use'));
  check(
    (await useTicks.count()) === 0,
    'Escape removes the ticks with the marks',
  );

  // Finding text in the diff, in one column and in two.
  const box = page.getByLabel('Find in this diff');
  const count = page.locator('.diff .find-count');
  const current = page.locator('.diff-find.current');
  for (const layout of ['Single', 'Split']) {
    await page.getByRole('button', { name: 'Changes only' }).click();
    await page.getByRole('button', { name: layout, exact: true }).click();
    await page.keyboard.press(`${mod}+f`);
    await box.fill('Part10 ');
    await count.filter({ hasText: '1 of 2' }).waitFor();
    const firstRemoved = await current
      .first()
      .locator('xpath=ancestor::*[@data-row]')
      .getAttribute('class')
      .then((name) => name.includes('removed'));
    await box.press('Enter');
    await count.filter({ hasText: '2 of 2' }).waitFor();
    // The place can be several elements, one for each colour of the code.
    const second = await page
      .locator('.diff-line.added .diff-find.current')
      .allTextContents();
    check(
      firstRemoved && second.join('') === 'Part10 ',
      `the search of a diff goes from the removed line to the added line (${layout})`,
      `${firstRemoved} / ${second.join('|')}`,
    );
    await shot(`12r-diff-find-${layout.toLowerCase()}`);
    // Line 150 is folded away. The search opens its fold.
    const foldsBefore = await page.locator('.diff-fold').count();
    await box.fill('Part150');
    await count.filter({ hasText: '1 of 1' }).waitFor();
    await current.waitFor();
    check(
      (await page.locator('.diff-fold').count()) < foldsBefore &&
        (await current.innerText()) === 'Part150' &&
        (await page.locator('.diff-tick.found').count()) === 1,
      `a place on a folded line is shown, and it has a tick (${layout})`,
    );
    await box.press('Escape');
    await box.waitFor({ state: 'detached' });
    check(
      (await page.locator('.diff-find').count()) === 0,
      `Escape closes the search of a diff and removes its marks (${layout})`,
    );
  }

  // The Vim keys `/`, `n` and `N`.
  await page.evaluate(() => window.__mockSettingsChanged({ vimKeys: true }));
  await page.locator('.diff-line').first().click();
  await page.keyboard.press('/');
  await box.fill('Part25');
  await count.filter({ hasText: / of 1\d$/ }).waitFor();
  const start = await count.innerText();
  await box.press('Enter');
  const leftBox = await box.evaluate((one) => one !== document.activeElement);
  await page.keyboard.press('n');
  const next = await count.innerText();
  await page.keyboard.press('Shift+N');
  check(
    leftBox && next !== start && (await count.innerText()) === start,
    'the Vim keys /, n and N search a diff',
    `${leftBox} / ${start} / ${next} / ${await count.innerText()}`,
  );
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.__mockSettingsChanged({ vimKeys: false }));

  // The search of the sidebar finds text in the changed lines. A click on a
  // line that was found opens the change of its file at that line.
  await page.locator('.file-tab', { hasText: 'tool.go' }).click();
  await page.locator('.source-line').first().waitFor();
  await page
    .getByRole('button', { name: 'Find files or changed text' })
    .click();
  const sideBox = page.locator('.side-search input');
  const sideCount = page.locator('.side-search .muted');
  await sideBox.fill('work');
  const byName = await sideCount.innerText();
  await page.getByRole('button', { name: 'Text in files' }).click();
  await sideBox.fill('Part150');
  await page.getByText('No changed line has this text.').waitFor();
  await sideBox.fill('PART10 ');
  const hitRows = page.locator('.changes-tree .row:has(.hit-line)');
  await hitRows.nth(1).waitFor();
  const hitLines = (
    await hitRows.locator('.hit-line').allTextContents()
  ).join();
  await shot('12t-changed-text');
  await sideBox.fill('mended');
  await page.locator('.changes-tree mark', { hasText: 'mended' }).waitFor();
  const oneHit = await sideCount.innerText();
  await hitRows.first().click();
  const pointed = page.locator('.diff-line.added .diff-find.current');
  await pointed.waitFor();
  check(
    byName === '1' &&
      hitLines === '−10,+10' &&
      oneHit === '1' &&
      (await pointed.innerText()) === 'mended' &&
      (await pointed.evaluate((mark) => {
        const { top } = mark.getBoundingClientRect();
        return top > 0 && top < window.innerHeight;
      })),
    'the search of a change finds text in its changed lines only, and a click shows the line in the diff',
    `${byName} / ${hitLines} / ${oneHit}`,
  );
  // When the same tab is shown again, it does not go to that line again.
  await page.locator('.file-tab', { hasText: 'tool.go' }).click();
  await page.locator('.source-line').first().waitFor();
  await page.locator('.file-tab:has(.where)', { hasText: 'work.go' }).click();
  await page.locator('.diff-line.added').first().waitFor();
  await page.waitForTimeout(200);
  check(
    (await page.locator('.diff-find.current').count()) === 0,
    'a line that was found is marked only when it was chosen',
  );
  await page.getByRole('button', { name: 'File name' }).click();
  await page.getByRole('button', { name: 'Close the search' }).click();

  // The changes in the tab of the file itself. A click on a line number goes
  // to that line in the text of the same file. Back shows the changes again
  // where they were, and Forward shows the text again.
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('mend/work.go');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page
    .locator('.file-tab.on:not(:has(.where))', { hasText: 'work.go' })
    .waitFor();
  await page.locator('.tab.source-tab').click();
  await page.locator('.source-line').first().waitFor();
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.getByRole('button', { name: 'Whole file' }).click();
  await page.getByRole('button', { name: 'Next change' }).click();
  await page.getByRole('button', { name: 'Next change' }).click();
  await mended.waitFor();
  await page.waitForTimeout(200);
  const ownLeft = await diffTop();
  await mended.locator('.diff-num.to-line').click();
  await page.locator('.source-line[data-line="250"]').waitFor();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await mended.waitFor();
  await page.waitForTimeout(200);
  const ownBack = await diffTop();
  await page.getByRole('button', { name: 'Forward', exact: true }).click();
  await page.locator('.source-line[data-line="250"]').waitFor();
  check(
    ownLeft > 1000 &&
      Math.abs(ownBack - ownLeft) <= 1 &&
      (await page.locator('.diff').count()) === 0,
    'Back and Forward go between the changes of a file and its text',
    `${ownLeft} / ${ownBack}`,
  );

  // Conflict markers in the text of a file.
  await page.evaluate(() => {
    const lines = ['package mend', ''];
    for (let i = 3; i <= 200; i++) lines.push(`const Part${i} = ${i}`);
    lines.splice(
      100,
      0,
      '<<<<<<< HEAD',
      'const Mine = 1',
      '=======',
      'const Theirs = 2',
      '>>>>>>> other',
    );
    window.__mockSetFile('mend/clash.go', lines.join('\n') + '\n');
  });
  await page.keyboard.press(`${mod}+KeyP`);
  await page.locator('.dialog.quick .input').fill('mend/clash.go');
  await page.locator('.quick-row').first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.file-tab.on', { hasText: 'clash.go' }).waitFor();
  await page.locator('.tab.source-tab').click();
  const conflictTick = page.locator('.source-tick.conflict');
  await conflictTick.waitFor();
  await conflictTick.click();
  await page.locator('.source-line.conflict').first().waitFor();
  const markers = await page
    .locator('.source-line.conflict')
    .evaluateAll((rows) => rows.map((one) => one.dataset.line).join());
  check(
    markers === '101,103,105' && (await conflictTick.count()) === 1,
    'the conflict markers of a file are highlighted, and the conflict has a tick',
    markers,
  );
  await shot('12s-conflict');
}

// ---- the context menu of the code: the selection stays in sight, and the
// menu has Cut, Copy and Paste
{
  await page.evaluate(() => {
    window.__mockSetFile(
      'mend/menu.go',
      'package mend\n\nfunc Menu() int {\n\treturn 1\n}\n',
    );
    const lines = [];
    for (let at = 1; at <= 45_000; at++)
      lines.push(`func m${at}() int { return ${at} } // one line of many`);
    window.__mockSetFile('mend/menu-big.go', lines.join('\n') + '\n');
    navigator.clipboard.writeText = async (text) => {
      window.__copied = text;
    };
  });
  const openFile = async (path) => {
    await page.keyboard.press(`${mod}+KeyP`);
    await page.locator('.dialog.quick .input').fill(path);
    await page.locator('.quick-row').first().waitFor();
    await page.keyboard.press('Enter');
    const name = path.split('/').pop();
    await page.locator('.file-tab.on', { hasText: name }).waitFor();
    await page.locator('.tab.source-tab').click();
    await page.locator('.source-line[data-line="3"]').waitFor();
  };
  const codeLine = (line) =>
    page.locator(`.source-line[data-line="${line}"] .source-text`);
  // The middle of `word` in line `line`, in pixels of the window.
  const wordAt = (line, word) =>
    codeLine(line).evaluate((holder, word) => {
      const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.data.indexOf(word);
        if (at < 0) continue;
        const range = new Range();
        range.setStart(node, at);
        range.setEnd(node, at + word.length);
        const box = range.getBoundingClientRect();
        const y = box.top + box.height / 2;
        return { x: box.left + box.width / 2, y, left: box.left };
      }
      return null;
    }, word);
  const menuItem = (label) =>
    page.locator('.menu .menu-item', {
      has: page.locator('.menu-label', { hasText: new RegExp(`^${label}$`) }),
    });

  await openFile('mend/menu.go');
  // Line 3 and line 4 are selected with the pointer, and the menu opens on
  // them.
  const from = await wordAt(3, 'func');
  const to = await wordAt(4, '1');
  await page.mouse.move(from.x - 12, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x + 4, to.y, { steps: 6 });
  await page.mouse.up();
  const selected = await page.evaluate(() => getSelection().toString());
  await page.mouse.click(to.x - 30, to.y, { button: 'right' });
  await menuItem('Copy').waitFor();
  const drawn = await page.evaluate(() => {
    const mark = CSS.highlights?.get('menu-selection');
    return mark ? [...mark].map((range) => range.toString()).join('') : null;
  });
  const labels = await page.locator('.menu .menu-label').allTextContents();
  await shot('12u-menu-keeps-selection');
  await page.keyboard.press('Escape');
  await page.locator('.menu').waitFor({ state: 'detached' });
  const after = await page.evaluate(() => getSelection().toString());
  check(
    selected.includes('Menu()') &&
      drawn?.includes('func Menu() int {') &&
      drawn.includes('return 1') &&
      after === selected &&
      labels.slice(-3).join() === 'Cut,Copy,Paste',
    'the selection is drawn while the menu is open, and is selected again after Escape',
    `${JSON.stringify(selected)} / ${JSON.stringify(drawn)} / ${JSON.stringify(after)} / ${labels.join()}`,
  );

  // Paste is disabled while the clipboard holds no text. With text, it puts
  // the text where the user right-clicked.
  await page.evaluate(() => (window.__mockClipboard = ''));
  const word = await wordAt(1, 'mend');
  await page.mouse.click(word.x - 14, word.y, { button: 'right' });
  await menuItem('Paste').waitFor();
  await page.waitForTimeout(100);
  const pasteOff = await menuItem('Paste').isDisabled();
  await page.keyboard.press('Escape');
  await page.evaluate(() => (window.__mockClipboard = 'PASTED'));
  await page.mouse.click(word.x - 14, word.y, { button: 'right' });
  await page
    .locator('.menu .menu-item:not(:disabled)', { hasText: 'Paste' })
    .click();
  await codeLine(1).filter({ hasText: 'PASTED' }).waitFor();
  check(
    pasteOff && (await codeLine(1).textContent()) === 'package PASTEDmend',
    'Paste is disabled without text on the clipboard, and puts the text where the user right-clicked',
    `${pasteOff} / ${await codeLine(1).textContent()}`,
  );

  // Cut copies the selected word and removes it.
  const name = await wordAt(3, 'Menu');
  await page.mouse.dblclick(name.x, name.y);
  await page.mouse.click(name.x, name.y, { button: 'right' });
  await menuItem('Cut').click();
  await codeLine(3).filter({ hasText: 'func () int {' }).waitFor();
  check(
    (await page.evaluate(() => window.__copied)) === 'Menu',
    'Cut in the menu copies the selected code and removes it',
    await page.evaluate(() => window.__copied),
  );

  // The same in a file too large to be read as one text.
  await openFile('mend/menu-big.go');
  await page.locator('.source[data-reader="chunks"]').waitFor();
  const bigName = await wordAt(2, 'm2');
  await page.mouse.dblclick(bigName.x, bigName.y);
  await page.mouse.click(bigName.x, bigName.y, { button: 'right' });
  await menuItem('Cut').click();
  await codeLine(2)
    .filter({ hasText: /^func \(\) int/ })
    .waitFor();
  // The pointer is in front of `int`, so the text goes there.
  const bigInt = await wordAt(2, 'int');
  await page.mouse.click(bigInt.left + 1, bigInt.y, { button: 'right' });
  await page
    .locator('.menu .menu-item:not(:disabled)', { hasText: 'Paste' })
    .click();
  await codeLine(2).filter({ hasText: 'PASTED' }).waitFor();
  check(
    (await page.evaluate(() => window.__copied)) === 'm2' &&
      (await codeLine(2).textContent()).startsWith('func () PASTEDint'),
    'Cut and Paste work in the menu of a large file',
    await codeLine(2).textContent(),
  );

  // A file that cannot be changed, such as a log, has no Paste, and a
  // right-click on its empty space opens no menu.
  await page.evaluate(() =>
    window.__mockSetFile(
      'mend/menu.log',
      Array.from({ length: 20 }, (_, at) => `line ${at + 1}`).join('\n'),
    ),
  );
  await openFile('mend/menu.log');
  await page.getByRole('button', { name: 'Treat this file as a log' }).click();
  await page.locator('.source[data-reader="chunks"]').waitFor();
  await page.locator('.source-line[data-line="3"]').waitFor();
  const logLine = await codeLine(3).boundingBox();
  await page.mouse.click(logLine.x + logLine.width - 4, logLine.y + 5, {
    button: 'right',
  });
  await page.waitForTimeout(150);
  check(
    (await page.locator('.menu').count()) === 0,
    'a right-click on empty space of a log opens no menu',
  );
}

// ---- folders on remote machines
{
  await page.evaluate(() => sessionStorage.removeItem('mockLastWorkspace'));
  await page.goto(base);
  const openRemote = page.getByRole('button', { name: 'Open remote folder…' });
  await openRemote.click();
  const dialog = page.locator('.dialog.remote');
  const rows = dialog.locator('.remote-row .name');
  await rows.nth(1).waitFor();
  const machineNames = (await rows.allTextContents()).join('|');
  await shot('20-remote-machines');
  await dialog.getByLabel('Machine').fill('LAB');
  const fitting = (await rows.allTextContents()).join('|');
  await rows.first().click();
  await dialog.locator('.warn-box').waitFor();
  const refused = await dialog.locator('.warn-box').innerText();
  check(
    machineNames === 'build-server|lab' &&
      fitting === 'lab' &&
      refused.includes('Operation timed out') &&
      (await dialog.getByLabel('Machine').count()) === 1,
    'the dialog lists the machines of the ssh config, and says why one cannot be reached',
    `${machineNames} / ${fitting} / ${refused}`,
  );

  // `ssh` asks for a password. A wrong one goes back to the machines.
  const question = page.locator('.remote-question-scrim');
  const connect = async (password) => {
    await page.evaluate(() => (window.__mockRemoteAsks = true));
    await dialog.getByLabel('Machine').fill('build-server');
    await page.keyboard.press('Enter');
    await question.waitFor();
    await question.getByLabel('Answer').fill(password);
    await page.keyboard.press('Enter');
    await question.waitFor({ state: 'detached' });
  };
  await connect('wrong');
  await dialog.getByText('Permission denied').waitFor();
  await connect('sesame');
  const path = dialog.getByLabel('Path');
  await path.waitFor();
  await shot('20-remote-folders');
  const home = `${await path.inputValue()}: ${(await rows.allTextContents()).join('|')}`;
  // A folder with many folders gets its rows in steps.
  await path.fill('/srv');
  await dialog.getByRole('button', { name: 'Go to this path' }).click();
  await rows.filter({ hasText: 'site-0' }).first().waitFor();
  const firstRows = await rows.count();
  await dialog.locator('.remote-list').evaluate((list) => {
    list.scrollTop = list.scrollHeight;
  });
  await page.waitForFunction(
    (before) => document.querySelectorAll('.remote-row').length > before,
    firstRows,
  );
  const moreRows = await rows.count();
  await path.fill('/no/such');
  await page.keyboard.press('Enter');
  await dialog.getByText('Could not open that folder.').waitFor();
  await path.fill('/home/ada');
  await page.keyboard.press('Enter');
  await rows.filter({ hasText: /^shop$/ }).click();
  await rows.filter({ hasText: /^internal$/ }).waitFor();
  check(
    home === '/home/ada: ..|notes|shop|.config' &&
      firstRows === 101 &&
      moreRows > firstRows,
    'a password is asked for, and folders of the remote machine are listed',
    `${home} / ${firstRows}, ${moreRows}`,
  );
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
  const machine = page.locator('.title-machine');
  await machine.waitFor();
  const bar = page.locator('.remote-bar');
  check(
    (await machine.innerText()).trim() === 'build-server' &&
      (await page.locator('.titlebar .ws').innerText()) === 'shop' &&
      (await bar.count()) === 0 &&
      (await page.evaluate(() => window.__mockDismissed ?? [])).join() === '',
    'a remote folder opens with the name of its machine in the title bar',
    await machine.innerText(),
  );

  // The bar about the connection has a row of its own and covers nothing.
  const status = (state) =>
    page.evaluate((state) => window.__mockRemoteStatus(state), state);
  const topOfTree = () =>
    page
      .locator('.sidebar')
      .evaluate((side) => side.getBoundingClientRect().top);
  const before = await topOfTree();
  await status({ state: 'reconnecting' });
  await bar.waitFor();
  const waiting = await bar.innerText();
  const barBox = await bar.boundingBox();
  const pushed = (await topOfTree()) - before;
  await shot('20-remote-reconnecting');
  await status({ state: 'needsUser', why: 'Permission denied (publickey).' });
  const needs = await bar.innerText();
  await shot('20-remote-needs-user');
  await bar.getByRole('button', { name: 'Connect' }).click();
  await bar.waitFor({ state: 'detached' });
  check(
    waiting.includes('Reconnecting to build-server') &&
      barBox.height === 28 &&
      pushed === 28 &&
      needs.includes('Permission denied') &&
      (await topOfTree()) === before,
    'a thin bar says what happens to the connection, and its button connects again',
    `${waiting} / ${barBox.height}, ${pushed} / ${needs}`,
  );
  await status({ state: 'ended', why: 'frame 3 is missing' });
  const gone = await bar.innerText();
  await shot('20-remote-gone');
  // Another window connects to the machine again. The folder of this window
  // is still not open there.
  await status({ state: 'connected', survives: true });
  check(
    gone.includes('The connection to build-server is gone') &&
      !gone.includes('frame 3') &&
      (await bar.innerText()) === gone,
    'a connection that is gone is named without its technical reason, and the button stays until the folder is open',
    gone,
  );
  await bar.getByRole('button', { name: 'Open the folder again' }).click();
  await bar.waitFor({ state: 'detached' });
  await status({ state: 'connected', survives: false });
  const note = await bar.innerText();
  await bar.getByRole('button', { name: 'Hide this note' }).click();
  check(
    note.includes('enable-linger') &&
      (await bar.count()) === 0 &&
      (await machine.count()) === 1,
    'a folder whose machine lost everything is opened again, and a machine that keeps nothing is named',
    note,
  );

  // The file manager of this computer cannot show a file of that machine.
  await page.locator('.tree .row', { hasText: 'go.mod' }).first().click();
  await page.locator('.file-tab').first().click({ button: 'right' });
  await page.locator('.menu').waitFor();
  const fileMenu = await page.locator('.menu').innerText();
  await page.keyboard.press('Escape');
  check(
    fileMenu.includes('Copy path') && !fileMenu.includes('Reveal'),
    'the menu of a remote file has no commands that need it on this computer',
    fileMenu,
  );
}

// ---- reloading the window
{
  await page.evaluate(() =>
    sessionStorage.setItem('mockLastWorkspace', '/mock/shop'),
  );
  await page.goto(base);
  await row('go.mod').click();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await page.locator('.source-line').first().waitFor();
  // A page that was loaded again does not have this mark.
  const mark = () => page.evaluate(() => (window.__before = true));
  const isSamePage = () => page.evaluate(() => window.__before === true);
  const reloaded = () =>
    page.waitForFunction(
      () => !window.__before && document.querySelector('.tree .row'),
    );
  const prompt = page.locator('.dialog', { hasText: 'Reload this window?' });

  await mark();
  await page.keyboard.press('Control+Shift+R');
  await reloaded();
  check(
    (await page.locator('.titlebar .ws').textContent()) === 'shop' &&
      (await prompt.count()) === 0,
    'with nothing to lose, the window reloads at once and opens its folder',
  );

  // An open terminal is named in a question, and Cancel changes nothing.
  await mark();
  await page.keyboard.press('Control+Backquote');
  await page.locator('.term-holder').first().waitFor();
  await page.keyboard.press('Control+Shift+R');
  await prompt.waitFor();
  const asked = await prompt.innerText();
  await shot('reload-question');
  await prompt.getByRole('button', { name: 'Cancel' }).click();
  await prompt.waitFor({ state: 'detached' });
  check(
    asked.includes('The open terminal is closed.') && (await isSamePage()),
    'a reload that would close a terminal asks first, also from inside the terminal',
    asked,
  );
  await page.keyboard.press('Control+Shift+R');
  await prompt.getByRole('button', { name: 'Reload' }).click();
  await reloaded();

  // Changes that are not saved are asked about, as everywhere else.
  await row('go.mod').click();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await page.locator('.source-line[data-line="1"] .source-text').click();
  await page.keyboard.type('x');
  await page.locator('.source-field').waitFor();
  await mark();
  await page.keyboard.press('Control+Shift+R');
  const unsaved = page.locator('.dialog', { hasText: 'Save the changes to' });
  await unsaved.waitFor();
  await unsaved.getByRole('button', { name: 'Cancel' }).click();
  await unsaved.waitFor({ state: 'detached' });
  const kept = await isSamePage();
  await page.keyboard.press('Control+Shift+R');
  await unsaved.getByRole('button', { name: 'Do not save' }).click();
  await reloaded();
  check(kept, 'a reload asks about changes that are not saved');
  await page.evaluate(() => sessionStorage.removeItem('mockLastWorkspace'));
}

check(errors.length === 0, 'the page logged no errors', errors.join(' | '));
await browser.close();
server.close();
if (failed) {
  console.error(`${failed} check(s) failed. Screenshots are in ${out}`);
  process.exit(1);
}
console.log(
  `All interface checks pass in ${engineName}. Screenshots are in ${out}`,
);
