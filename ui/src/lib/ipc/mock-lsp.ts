// The language server of the mock backend. The mock starts no program. It
// is a small stand-in that knows the files the interface opens with
// `lspOpen` and answers for them by a few fixed rules, which is enough for
// the squiggles, the hover card and the completion list to be used and
// tested in a browser.
//
// Which files it serves. Files whose name ends with `.go`, as the server
// for Go. Every other family of languages has no server.
//
// The diagnostics of a file, worked out from the text the stand-in was
// told with `lspOpen` and `lspChange`.
//   - The word `nope` is an error: "undefined: nope".
//   - The word `unusedThing` is a warning: "declared and not used:
//     unusedThing".
//   - A line that ends with `=` is an error at the end of that line:
//     "expected expression". Its range is empty, as the range of an
//     error about something that is missing is with a real server.
// They are reported a moment after the text changed, for the version of
// the text they were worked out from.
//
// Hover. The stand-in answers in the forms the server for Go answers in.
//   - For a word that a line of the file defines with `func`, `type`,
//     `var` or `const`, it answers with that line as a block of Go code.
//     When the line above is a comment, three more parts follow the
//     block: a line of dashes, the text of the comment, another line of
//     dashes, and a link to the page of the word on pkg.go.dev.
//   - For any other word it answers with the word alone, on one line and
//     not in a block of code.
//
// Completion. The stand-in answers with the words of the file that start
// with the typed letters, without the word that is being typed. The
// words that start with exactly those letters are first, in front of the
// ones that differ in capital and small letters. After a `.`, and after
// the letters typed behind a `.`, it answers with three methods. In a
// comment, which is the text of a line after `//`, it answers with
// nothing, as a real server does.
//
// For the end-to-end test.
//   - `window.__mockLsp` lists what the stand-in was told: the files that
//     were opened with their text, every change, and the files that were
//     saved and closed.
//   - `window.__mockLspText(path)` returns the text the stand-in has of
//     a file after the changes it was told, or null for a file it does
//     not know.
//   - With `window.__mockLspMissing` set, no server is installed.
//   - With `window.__mockLspSlow` set to a number, a hover and a
//     completion are answered after that many milliseconds.

import type {
  Api,
  LspChange,
  LspCompletion,
  LspDiagnostic,
  LspReport,
  LspServer,
} from './types';

// One file the stand-in knows: its lines and the version of its text.
type Doc = { lines: string[]; version: number };

const docs = new Map<string, Doc>();
const listeners = new Set<(report: LspReport) => void>();
// True once a file was opened, which stands for a server that runs.
let started = false;

// What the stand-in was told, for the end-to-end test.
type Told = {
  opened: { path: string; text: string }[];
  changes: { path: string; version: number; changes: LspChange[] }[];
  saved: string[];
  closed: string[];
};
function told(): Told {
  const state = window as any;
  return (state.__mockLsp ??= {
    opened: [],
    changes: [],
    saved: [],
    closed: [],
  });
}

const missing = () => !!(window as any).__mockLspMissing;
const serves = (path: string) => path.endsWith('.go') && !missing();

// Waits as long as `window.__mockLspSlow` says.
const pause = () =>
  new Promise((resolve) =>
    setTimeout(resolve, Number((window as any).__mockLspSlow ?? 0)),
  );

function servers(): LspServer[] {
  const none = (
    family: LspServer['family'],
    label: string,
    endings: string[],
  ): LspServer => ({
    family,
    label,
    endings,
    phase: 'missing',
    server: null,
    version: null,
    path: null,
    detail: null,
    generation: 0,
  });
  const go: LspServer = {
    family: 'go',
    label: 'Go',
    endings: ['go'],
    phase: started ? 'ready' : 'found',
    server: 'gopls',
    version: 'golang.org/x/tools/gopls v0.25.0',
    path: '/usr/local/bin/gopls',
    detail: null,
    generation: started ? 1 : 0,
  };
  return [
    none('cpp', 'C and C++', ['c', 'h', 'cc', 'cpp', 'hpp']),
    none('rust', 'Rust', ['rs']),
    missing() ? none('go', 'Go', ['go']) : go,
    none('script', 'TypeScript and JavaScript', ['ts', 'tsx', 'js', 'jsx']),
    none('python', 'Python', ['py', 'pyi']),
    none('svelte', 'Svelte', ['svelte']),
  ];
}

function report(change: LspReport) {
  for (const listener of listeners) listener(change);
}

// The diagnostics of the lines `lines`, by the rules at the top of this
// file.
function diagnosticsOf(lines: string[]): LspDiagnostic[] {
  const found: LspDiagnostic[] = [];
  const add = (
    row: number,
    column: number,
    endColumn: number,
    severity: LspDiagnostic['severity'],
    message: string,
    code: string,
  ) =>
    found.push({
      line: row + 1,
      column,
      endLine: row + 1,
      endColumn,
      severity,
      message,
      source: 'compiler',
      code,
    });
  lines.forEach((text, row) => {
    for (const match of text.matchAll(/\bnope\b/g))
      add(
        row,
        match.index,
        match.index + 4,
        'error',
        'undefined: nope',
        'UndeclaredName',
      );
    for (const match of text.matchAll(/\bunusedThing\b/g))
      add(
        row,
        match.index,
        match.index + 11,
        'warning',
        'declared and not used: unusedThing',
        'UnusedVar',
      );
    if (text.trimEnd().endsWith('='))
      add(
        row,
        text.length,
        text.length,
        'error',
        'expected expression',
        'MissingExpression',
      );
  });
  // The errors are first, as the core lists them.
  return found.sort(
    (a, b) =>
      Number(a.severity !== 'error') - Number(b.severity !== 'error') ||
      a.line - b.line ||
      a.column - b.column,
  );
}

// Reports the diagnostics of the file at `path` a moment later, for the
// version its text has now.
function diagnose(path: string) {
  const doc = docs.get(path);
  if (!doc) return;
  const version = doc.version;
  const items = diagnosticsOf(doc.lines);
  setTimeout(() => {
    if (!docs.has(path)) return;
    report({
      diagnostics: [{ path, sent: { version, items, more: 0 }, asked: null }],
      servers: null,
    });
  }, 30);
}

// The lines `lines` after `change` was made to them.
function changed(lines: string[], change: LspChange): string[] {
  if (change.line === null) return change.text.split('\n');
  const first = change.line - 1;
  const last = change.endLine - 1;
  const before = (lines[first] ?? '').slice(0, change.column);
  const after = (lines[last] ?? '').slice(change.endColumn);
  const put = (before + change.text + after).split('\n');
  return [...lines.slice(0, first), ...put, ...lines.slice(last + 1)];
}

// The word of the line `text` that the column `column` is in or directly
// after, or null.
function wordAt(text: string, column: number): string | null {
  let start = column;
  let end = column;
  while (start > 0 && /\w/.test(text[start - 1])) start--;
  while (end < text.length && /\w/.test(text[end])) end++;
  return start === end ? null : text.slice(start, end);
}

(window as any).__mockLspText = (path: string) =>
  docs.get(path)?.lines.join('\n') ?? null;

export const lspMock: Pick<
  Api,
  | 'lspStatus'
  | 'lspOpen'
  | 'lspChange'
  | 'lspSave'
  | 'lspClose'
  | 'lspHover'
  | 'lspCompletion'
  | 'onLspChanged'
> = {
  async lspStatus() {
    return servers();
  },
  async lspOpen(relPath, text) {
    const none = {
      attached: false,
      incremental: false,
      generation: 0,
      hover: false,
      completion: false,
      triggers: [],
    };
    if (!serves(relPath)) return none;
    told().opened.push({ path: relPath, text });
    docs.set(relPath, { lines: text.split('\n'), version: 1 });
    if (!started) {
      started = true;
      setTimeout(() => report({ diagnostics: [], servers: servers() }), 0);
    }
    diagnose(relPath);
    return {
      attached: true,
      incremental: true,
      generation: 1,
      hover: true,
      completion: true,
      triggers: ['.'],
    };
  },
  async lspChange(relPath, version, changes) {
    const doc = docs.get(relPath);
    if (!doc) return;
    told().changes.push({ path: relPath, version, changes });
    for (const change of changes) doc.lines = changed(doc.lines, change);
    doc.version = version;
    diagnose(relPath);
  },
  async lspSave(relPath) {
    if (docs.has(relPath)) told().saved.push(relPath);
  },
  async lspClose(relPath) {
    if (docs.delete(relPath)) told().closed.push(relPath);
  },
  async lspHover(relPath, line, column) {
    await pause();
    const doc = docs.get(relPath);
    const word = wordAt(doc?.lines[line - 1] ?? '', column);
    if (!doc || !word || word === 'nope') return null;
    const defines = new RegExp(
      `^\\s*(func|type|var|const)\\b.*(?<![\\w$])${word}(?![\\w$])`,
    );
    const at = doc.lines.findIndex((text) => defines.test(text));
    if (at < 0) return { text: word + '\n', markdown: true };
    const shown = doc.lines[at].trim().replace(/\s*\{$/, '');
    let text = '```go\n' + shown + '\n```';
    const above = (doc.lines[at - 1] ?? '').trim();
    if (above.startsWith('//')) {
      const page = `https://pkg.go.dev/example.com/edit#${word}`;
      text += '\n\n---\n\n' + above.replace(/^\/\/\s*/, '');
      text += '\n\n---\n\n[`edit.' + word + '` on pkg.go.dev](' + page + ')';
    }
    return { text, markdown: true };
  },
  async lspCompletion(relPath, line, column, prefix, trigger) {
    await pause();
    const doc = docs.get(relPath);
    if (!doc) return { items: [], more: false };
    const inComment = (doc.lines[line - 1] ?? '')
      .slice(0, column)
      .includes('//');
    if (inComment) return { items: [], more: false };
    const item = (
      label: string,
      kind: string,
      detail: string | null,
    ): LspCompletion => ({
      label,
      kind,
      detail,
      insert: label,
      column: column - prefix.length,
      endColumn: column,
      extra: [],
    });
    const before = (doc.lines[line - 1] ?? '').slice(0, column - prefix.length);
    const typed = prefix.toLowerCase();
    const fits = (word: string) => word.toLowerCase().startsWith(typed);
    if (trigger === '.' || before.endsWith('.'))
      return {
        items: ['Flush', 'Submit', 'Validate']
          .filter(fits)
          .map((name) => item(name, 'method', 'func()')),
        more: false,
      };
    const words = new Set<string>();
    // The word the user is typing is in the text too. It is not offered.
    const typedAt = column - prefix.length;
    doc.lines.forEach((text, row) => {
      for (const match of text.matchAll(/[A-Za-z_]\w*/g)) {
        const beingTyped = row === line - 1 && match.index === typedAt;
        if (!beingTyped && fits(match[0])) words.add(match[0]);
      }
    });
    // A word that starts with exactly the typed letters is in front of
    // one that differs in capital and small letters.
    const inOrder = [...words].sort(
      (a, b) =>
        Number(!a.startsWith(prefix)) - Number(!b.startsWith(prefix)) ||
        a.localeCompare(b),
    );
    const items = inOrder.map((word) => item(word, 'variable', null));
    return { items: items.slice(0, 200), more: items.length > 200 };
  },
  async onLspChanged(handler) {
    listeners.add(handler);
    return () => listeners.delete(handler);
  },
};
