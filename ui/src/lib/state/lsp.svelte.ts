// The language servers of the user, as the interface knows them: which
// servers there are, which files a server was told about, and the errors
// and warnings (diagnostics) the servers found in those files. The core
// starts the servers and talks to them (the module `lsp` of the crate
// codjiva-core). This file decides what the core is told and when.
//
// Which files a server is told about. A file whose language has a server
// is told to that server ("opened") while SourceView.svelte shows it, and
// for as long as it has changes that are not saved. The server gets the
// text on screen, and not the text on disk, so its answers are about what
// the user sees. Large files, which LargeSourceView.svelte shows, the diff
// view and the log view tell no server anything.
//
// How a server is told of a change. `EditFile` calls `edited` after every
// change of its lines. The change is not sent at once. The lines that
// changed are added to a region (see `Region` in lib/lsp.ts), which costs
// the same however long the file is. `SEND_DELAY` milliseconds after the
// last change, the lines of the region are sent as one change. A question
// about the file (`hover`, `completion`, `settle`) sends what is waiting
// first, so that the server answers about the text on screen.
//
// One call to the core at a time. The calls for one file run one after
// the other (`LspDoc.queue`), because the server must get the changes in
// the order they were made.
//
// Diagnostics. A server makes a list of diagnostics for one version of the
// text, and the list is here some time after that version was sent. The
// user may have typed since. So each list is kept with the region of the
// lines that changed since its version, and `marksIn` gives the
// diagnostics where they are in the text now (see `movedItem` in
// lib/lsp.ts).
//   - A diagnostic above the changed lines is where it was.
//   - A diagnostic below them has moved with its line.
//   - A diagnostic on a changed line is not shown until the server has
//     looked at the line again.
// A list is replaced only by a list for the same version of the text or a
// later one.
//
// A server that was started again knows no file. The core says so with
// another `generation` of the server (see `LspServer` in ipc/types.ts),
// and every file of that server is then opened once more.

import { SvelteMap } from 'svelte/reactivity';
import { api } from '$lib/ipc';
import type {
  LspCompletions,
  LspDiagnostic,
  LspDiagnosticList,
  LspHover,
  LspReport,
  LspServer,
} from '$lib/ipc/types';
import { splitText } from '$lib/edit-text';
import {
  baseOf,
  changeOf,
  EVERYTHING,
  grown,
  itemsIn,
  movedItem,
  sameRegion,
  sorted,
  textOf,
  wholeChange,
  type Base,
  type Region,
  type Sorted,
} from '$lib/lsp';

// How long after the last change of a file the change is sent to its
// server, in milliseconds. While the user types, the server is told once
// they pause, and not for every key. Measured with every server: one
// change costs a server the same as twelve changes made 60 ms apart, so
// waiting saves messages and loses nothing but this delay.
export const SEND_DELAY = 100;

// For how many versions of a file's text the region of the lines changed
// since that version is kept. A list of diagnostics for a version that is
// no longer kept is dropped when it arrives, and the server sends a list
// for a later version afterwards. A version is added each time a change
// is sent, which is at most ten times a second, and versions older than
// the newest list are dropped. So this many are only kept while a server
// takes several seconds to answer. Every kept version costs one small
// update for each change of the text.
const VERSIONS_KEPT = 32;

// Where the lines of a file come from: `lines` is the text on screen,
// without line breaks. `EditBuffer` is one, for a file that is being
// changed, and `fileSource` makes one for a file as it was read.
export type LspSource = { readonly lines: readonly string[] };

// The lines of the text `text` of a file as it was read, as the source of
// a file that is not being changed. They are the lines an `EditBuffer`
// makes from the same text, so that the two can stand for each other
// (see `Lsp.edited`). The text is divided into lines when the lines are
// first asked for, which is only so for a file that has a server.
export function fileSource(text: string): LspSource {
  let lines: string[] | null = null;
  return {
    get lines() {
      lines ??= splitText(text).lines;
      return lines;
    },
  };
}

// The region of the lines that changed since the version `version` of a
// file's text. `region` is null while no line has.
type Since = { version: number; region: Region | null };

// One list of diagnostics of a file, with the region of the lines that
// changed since the text it was made for (`since.region`).
type Kept = Sorted & {
  version: number | null;
  more: number;
  since: Since;
};

// How a file stands with its server.
//   - `waiting`: the server is not known yet, because the installed
//     servers are still being looked for.
//   - `opening`: the core is being told about the file.
//   - `attached`: the server knows the file.
//   - `refused`: the server is not used for the file. No server is
//     installed, it failed, or the core answered that it does not use it
//     for this file.
type Link = 'waiting' | 'opening' | 'attached' | 'refused';

class LspDoc {
  link: Link = 'waiting';
  // True while SourceView.svelte shows the file.
  onScreen = false;
  // What the server of the file can do, as `lspOpen` answered.
  generation = 0;
  incremental = false;
  canHover = false;
  canComplete = false;
  triggers: string[] = [];
  // The version of the text the server has, once every call in `queue`
  // has ended.
  version = 0;
  // What is known about that text (see `Base` in lib/lsp.ts).
  private base: Base = { count: 1, lastLength: 0, tail: false };
  // The versions whose changed lines are tracked, oldest first. The last
  // one is the version the server has, and its region holds the changes
  // that are not sent yet.
  private versions: Since[] = [];
  // True when the next change to send is the whole text.
  private whole = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  // The calls to the core for this file, which run one after the other.
  private queue: Promise<unknown> = Promise.resolve();
  // Counts the calls of `open`, so that the answer to an earlier call is
  // not taken after a later one.
  private opens = 0;
  // The two lists of diagnostics (see `LspFileDiagnostics`).
  private sent: Kept | null = null;
  private asked: Kept | null = null;
  // A number that changes when the diagnostics to draw may have changed:
  // a list arrived, or the lines that changed since a list are others.
  // It does not change while the user types on in the same line.
  rev = $state(0);

  constructor(
    readonly path: string,
    readonly family: LspServer['family'],
    public source: LspSource,
    public tail: boolean,
  ) {}

  // Runs `call` after every call that was asked for before it.
  private then<Answer>(call: () => Promise<Answer>): Promise<Answer> {
    const run = this.queue.then(call, call);
    this.queue = run.catch(() => {});
    return run;
  }

  // Tells the core the file with the text it has now. The server is
  // started if it does not run.
  open() {
    clearTimeout(this.timer);
    this.link = 'opening';
    const lines = this.source.lines;
    this.base = baseOf(lines, this.tail);
    this.version = 1;
    this.forgetLists();
    this.versions = [{ version: 1, region: null }];
    this.whole = false;
    const text = textOf(lines, this.tail);
    const mine = ++this.opens;
    // The file may have been closed, or opened once more, before the
    // core answers. The answer then says nothing about how the file
    // stands now.
    const wanted = () => mine === this.opens && this.link === 'opening';
    void this.then(async () => {
      const answer = await api.lspOpen(this.path, text);
      if (!wanted()) return;
      this.generation = answer.generation;
      this.incremental = answer.incremental;
      this.canHover = answer.hover;
      this.canComplete = answer.completion;
      this.triggers = answer.triggers;
      this.link = answer.attached ? 'attached' : 'refused';
    }).catch(() => {
      if (wanted()) this.link = 'refused';
    });
  }

  // Tells the core that the file is no longer of interest.
  close() {
    clearTimeout(this.timer);
    const told = this.link === 'attached' || this.link === 'opening';
    this.link = 'refused';
    this.forgetLists();
    if (told) void this.then(() => api.lspClose(this.path)).catch(() => {});
  }

  private forgetLists() {
    const had = this.sent || this.asked;
    this.sent = null;
    this.asked = null;
    if (had) this.rev++;
  }

  // True when the server has the file or is being told about it.
  get told(): boolean {
    return this.link === 'attached' || this.link === 'opening';
  }

  // The regions that a change of the text has to be added to: the ones
  // of the kept versions and the ones of the two lists. A list keeps its
  // region after its version was dropped from `versions`.
  private tracked(): Set<Since> {
    const all = new Set(this.versions);
    if (this.sent) all.add(this.sent.since);
    if (this.asked) all.add(this.asked.since);
    return all;
  }

  // At position `at` of the lines, `removed` lines were replaced with
  // `added` lines.
  edited(at: number, removed: number, added: number) {
    if (!this.told) return;
    const shown = [this.sent?.since.region, this.asked?.since.region];
    for (const since of this.tracked())
      since.region = grown(since.region, at, removed, added);
    const moved =
      !sameRegion(shown[0] ?? null, this.sent?.since.region ?? null) ||
      !sameRegion(shown[1] ?? null, this.asked?.since.region ?? null);
    if (moved) this.rev++;
    this.sendSoon();
  }

  // The whole text is another one, for example because the file was read
  // from disk again. No diagnostic of the text before is known for it.
  replaced() {
    if (!this.told) return;
    for (const since of this.tracked()) since.region = EVERYTHING;
    this.whole = true;
    this.rev++;
    this.sendSoon();
  }

  private sendSoon() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.send(), SEND_DELAY);
  }

  // Sends the changes that are waiting, and resolves when the core has
  // them and every call before them.
  send(): Promise<unknown> {
    clearTimeout(this.timer);
    const current = this.versions[this.versions.length - 1];
    if (!this.told || !current?.region) return this.queue;
    const lines = this.source.lines;
    // A server that does not take a change as a range of the text gets
    // the whole text every time.
    let change = wholeChange(lines, this.tail);
    const asRange = this.incremental && !this.whole;
    if (asRange) change = changeOf(current.region, lines, this.base);
    this.whole = false;
    this.base = baseOf(lines, this.tail);
    this.version++;
    const version = this.version;
    this.versions.push({ version, region: null });
    if (this.versions.length > VERSIONS_KEPT) this.versions.shift();
    return this.then(() => api.lspChange(this.path, version, [change])).catch(
      () => {},
    );
  }

  // Sends what is waiting, tells the server that the file was saved, and
  // resolves when the core has both.
  saved(): Promise<unknown> {
    void this.send();
    if (!this.told) return this.queue;
    return this.then(() => api.lspSave(this.path)).catch(() => {});
  }

  // Takes the lists of a report of the core. A list that did not change
  // is null.
  take(sent: LspDiagnosticList | null, asked: LspDiagnosticList | null) {
    if (!this.told) return;
    const before = [this.sent, this.asked];
    if (sent) this.sent = this.kept(sent, this.sent);
    if (asked) this.asked = this.kept(asked, this.asked);
    if (this.sent !== before[0] || this.asked !== before[1]) this.rev++;
    // A version older than the lists that are here is not needed again:
    // a list for it would not replace them.
    const versions = [this.sent, this.asked]
      .filter((list) => list !== null)
      .map((list) => list.since.version);
    if (!versions.length) return;
    const oldest = Math.min(...versions);
    this.versions = this.versions.filter((since) => since.version >= oldest);
  }

  // The list `list` of the core as it is kept, or `now`, the list that
  // is kept so far, when `list` is not taken.
  //   - A list without a version is taken to be for the text the server
  //     has now.
  //   - A list for a version that is no longer in `versions` is not
  //     taken, and neither is one for an older version than `now`.
  private kept(list: LspDiagnosticList, now: Kept | null): Kept | null {
    const current = this.versions[this.versions.length - 1];
    let since: Since | undefined = current;
    if (list.version !== null)
      since = this.versions.find((one) => one.version === list.version);
    if (!since) return now;
    if (now && since.version < now.since.version) return now;
    return {
      ...sorted(list.items),
      version: list.version,
      more: list.more,
      since,
    };
  }

  // The diagnostics that cover a line from `first` to `last` of the text
  // on screen, both counted from 1.
  marksIn(first: number, last: number): LspDiagnostic[] {
    void this.rev;
    const found: LspDiagnostic[] = [];
    for (const list of [this.sent, this.asked])
      if (list) found.push(...itemsIn(list, list.since.region, first, last));
    return found;
  }

  // Every diagnostic of the file as it is in the text on screen. A
  // diagnostic on a line that changed since its list was made is left
  // out.
  marks(): LspDiagnostic[] {
    void this.rev;
    const found: LspDiagnostic[] = [];
    for (const list of [this.sent, this.asked]) {
      if (!list) continue;
      for (const item of list.items) {
        const now = movedItem(item, list.since.region);
        if (now) found.push(now);
      }
    }
    return found;
  }

  // How many diagnostics the core left out of the two lists because they
  // were too long.
  get more(): number {
    void this.rev;
    return (this.sent?.more ?? 0) + (this.asked?.more ?? 0);
  }
}

// The phases of a server in which a file can be opened with it.
const USABLE: LspServer['phase'][] = ['found', 'starting', 'loading', 'ready'];

class Lsp {
  // What is known about the server of every family of languages. Empty
  // while no folder is open.
  servers = $state.raw<LspServer[]>([]);
  // The files with errors or warnings, by their paths, for the file tree. A
  // file with both has `error`. A file that is no longer on screen keeps what
  // was found last. App.svelte removes a file when its tab is closed.
  readonly problems = new SvelteMap<string, 'error' | 'warning'>();
  // The files a server is or will be told about, by their paths.
  private docs = new Map<string, LspDoc>();
  // A number that changes when a file is added to `docs` or removed, so
  // that a view which asked about a file asks again.
  private count = $state(0);
  private listening = false;
  // What `show` was last called with for each file that is on screen, by the
  // path of the file. Two files are on screen while the editor area is
  // split. A file can be shown before the servers are known. It is opened
  // when they are (see `relink`).
  private screen = new Map<string, { source: LspSource; tail: boolean }>();

  // Starts listening to the core. Called once, when the app starts.
  async init() {
    if (this.listening) return;
    this.listening = true;
    await api.onLspChanged((report) => this.take(report));
  }

  // Forgets every file and asks the core about the servers of the folder
  // that is open now. Called when a folder is opened or closed. The core
  // ends the servers of the folder before by itself.
  async reset(open: boolean) {
    for (const doc of this.docs.values()) doc.link = 'refused';
    this.docs.clear();
    this.screen.clear();
    this.problems.clear();
    this.count++;
    this.servers = [];
    if (!open) return;
    try {
      this.servers = await api.lspStatus();
    } catch {
      this.servers = [];
    }
    this.relink();
  }

  // The server of the file at `path`, or null when the file is of a
  // language that has no server.
  serverOf(path: string): LspServer | null {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    if (dot < 0) return null;
    const ending = name.slice(dot + 1).toLowerCase();
    return (
      this.servers.find((server) => server.endings.includes(ending)) ?? null
    );
  }

  private take(report: LspReport) {
    for (const file of report.diagnostics) {
      const doc = this.docs.get(file.path);
      if (!doc) continue;
      doc.take(file.sent, file.asked);

      const found = new Set(doc.marks().map((mark) => mark.severity));
      if (found.has('error')) this.problems.set(file.path, 'error');
      else if (found.has('warning')) this.problems.set(file.path, 'warning');
      else this.problems.delete(file.path);
    }

    if (!report.servers) return;
    this.servers = report.servers;
    this.relink();
  }

  // Opens every file whose server can take it now and does not have it.
  //   - A file that waited for the installed servers to be found is
  //     opened when its server was found.
  //   - A file the server knew is opened again when the server has
  //     another generation, or is not running, which is so after it ended
  //     by itself. Opening the file starts the server again.
  //   - A file whose server is missing or failed is not opened.
  // A file the core refused is not asked for again, so that a refusal
  // does not lead to the same question forever.
  private relink() {
    for (const [path, { source, tail }] of [...this.screen])
      if (!this.docs.has(path)) this.show(path, source, tail);
    for (const doc of this.docs.values()) {
      const server = this.servers.find((one) => one.family === doc.family);
      if (!server || doc.link === 'opening' || doc.link === 'refused') continue;
      const usable = USABLE.includes(server.phase);
      if (doc.link === 'waiting') {
        if (usable) doc.open();
        else if (server.phase !== 'detecting') doc.link = 'refused';
        continue;
      }
      const stopped = server.phase === 'found';
      const restarted = server.generation !== doc.generation;
      if (usable && (stopped || restarted)) doc.open();
      else if (!usable) doc.close();
    }
  }

  // SourceView.svelte shows the file at `path` with the lines of
  // `source`. `tail` is true when the text ends with a line break.
  //   - A file no server was told about is opened.
  //   - A file a server knows with the lines of another `source` gets
  //     the whole text of this one.
  show(path: string, source: LspSource, tail: boolean) {
    this.screen.set(path, { source, tail });
    let doc = this.docs.get(path);
    if (!doc) {
      const server = this.serverOf(path);
      if (!server) return;
      doc = new LspDoc(path, server.family, source, tail);
      this.docs.set(path, doc);
      this.count++;
      doc.onScreen = true;
      if (USABLE.includes(server.phase)) doc.open();
      else if (server.phase !== 'detecting') doc.link = 'refused';
      return;
    }
    doc.onScreen = true;
    if (doc.source === source) return;
    doc.source = source;
    doc.tail = tail;
    doc.replaced();
  }

  // SourceView.svelte no longer shows the file at `path`. `unsaved` is
  // true when the file has changes that are not saved. Its server then
  // keeps the file, so that what it says about other files fits the text
  // the user will see again.
  hide(path: string, unsaved: boolean) {
    this.screen.delete(path);
    const doc = this.docs.get(path);
    if (!doc) return;
    doc.onScreen = false;
    if (!unsaved) this.forget(doc);
  }

  private forget(doc: LspDoc) {
    doc.close();
    this.docs.delete(doc.path);
    this.count++;
  }

  // The lines `source` of the file at `path` changed: at position `at`,
  // `removed` lines were replaced with `added` lines. `EditFile` calls
  // this after every change of its lines.
  //
  // Until its first change, a file is known with the lines it was read
  // with, which are the same lines `source` had before this change. From
  // here on `source` is where the lines of the file come from.
  edited(
    path: string,
    source: LspSource,
    tail: boolean,
    at: number,
    removed: number,
    added: number,
  ) {
    const doc = this.docs.get(path);
    if (!doc) return;
    doc.source = source;
    doc.tail = tail;
    doc.edited(at, removed, added);
  }

  // The file at `path` was saved. A file that is not on screen has no
  // unsaved changes any more, so its server need not keep it.
  saved(path: string) {
    const doc = this.docs.get(path);
    if (!doc) return;
    void doc.saved();
    if (!doc.onScreen) this.forget(doc);
  }

  // The changes of the file at `path` were dropped. `Edits.close` calls
  // this. A file on screen is shown with its text on disk next, and
  // `show` is then called with that text.
  dropped(path: string) {
    const doc = this.docs.get(path);
    if (doc && !doc.onScreen) this.forget(doc);
  }

  private attached(path: string): LspDoc | null {
    void this.count;
    const doc = this.docs.get(path);
    return doc?.link === 'attached' ? doc : null;
  }

  // Resolves when the server of the file at `path` has every change of
  // the text. The code that asks the core where a name is defined waits
  // for this first.
  async settle(path: string) {
    await this.docs.get(path)?.send();
  }

  // The diagnostics that cover a line from `first` to `last` of the file
  // at `path` as it is on screen.
  marksIn(path: string, first: number, last: number): LspDiagnostic[] {
    void this.count;
    return this.docs.get(path)?.marksIn(first, last) ?? [];
  }

  // Every diagnostic of the file at `path` as it is on screen.
  marks(path: string): LspDiagnostic[] {
    void this.count;
    return this.docs.get(path)?.marks() ?? [];
  }

  // How many diagnostics of the file at `path` the core left out.
  more(path: string): number {
    void this.count;
    return this.docs.get(path)?.more ?? 0;
  }

  // True when the server of the file at `path` says what a name is.
  canHover(path: string): boolean {
    return !!this.attached(path)?.canHover;
  }

  // True when the server of the file at `path` says what can be typed.
  canComplete(path: string): boolean {
    return !!this.attached(path)?.canComplete;
  }

  // The characters after which the server of the file at `path` wants to
  // be asked what can be typed.
  triggers(path: string): string[] {
    return this.attached(path)?.triggers ?? [];
  }

  // What the server says about the name at a place of the text on
  // screen, or null. The line is counted from 1.
  async hover(
    path: string,
    line: number,
    column: number,
  ): Promise<LspHover | null> {
    const doc = this.attached(path);
    if (!doc?.canHover) return null;
    await doc.send();
    return api.lspHover(path, line, column);
  }

  // What can be typed at a place of the text on screen (see
  // `Api.lspCompletion`).
  async completion(
    path: string,
    line: number,
    column: number,
    prefix: string,
    trigger: string | null,
  ): Promise<LspCompletions> {
    const doc = this.attached(path);
    if (!doc?.canComplete) return { items: [], more: false };
    await doc.send();
    return api.lspCompletion(path, line, column, prefix, trigger);
  }
}

export const lsp = new Lsp();
