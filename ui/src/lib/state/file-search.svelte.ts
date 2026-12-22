// The search box above a list of changed files. `changes.fileSearch` is the
// one of the Commits tab of the sidebar, and `branches.fileSearch` the one of
// the Branches tab.
//
// The box does one of two things, and the user switches between them
// (`mode`).
//   - `name`: the list is cut down to the files whose path holds every word
//     of the box.
//   - `text`: the list is cut down to the files that hold the text of the
//     box in a line the change added or removed. Each of those lines is
//     listed below its file. Git compares the files for this, and the Rust
//     side searches what git prints (`git_change_search.rs`).
//
// When a search for text runs. `want` starts one a moment after the last
// change of the text, so that typing a word does not start a search for each
// letter. What the search before it found stays on screen until the new
// answer is there. The Rust side runs one search at a time, and stops the one
// that is running when another one starts.

import {
  api,
  type ChangeHit,
  type ChangeTarget,
  type GitChangedFile,
} from '$lib/ipc';
import { matchingFiles } from '$lib/changes';

// How long after the last change of the text a search starts, in
// milliseconds. It is the time the Search tab waits (`TYPING_PAUSE` in
// search.svelte.ts).
const TYPING_PAUSE = 250;

const NO_HITS: ReadonlyMap<string, ChangeHit[]> = new Map();

export type FileSearchMode = 'name' | 'text';

export class FileSearch {
  mode = $state<FileSearchMode>('name');
  // The text in the box.
  query = $state('');
  // The places the last search for text found, by the path of their file.
  hits = $state.raw<ReadonlyMap<string, ChangeHit[]>>(NO_HITS);
  // How many places there are, and whether the search stopped at its limit.
  private total = $state(0);
  private truncated = $state(false);
  // True from the moment a search is wanted until its answer is there.
  running = $state(false);
  // Why the search failed, or null.
  problem = $state<string | null>(null);

  // What is searched, or null while nothing is.
  private wanted: { target: ChangeTarget; text: string } | null = null;
  // Counts the changes of `wanted`, so that an answer for an earlier one is
  // dropped.
  private asked = 0;
  // True while the Rust side searches for `wanted`, and true when the list
  // of files was read again meanwhile. The same search then runs once more
  // after the answer.
  private inFlight = false;
  private again = false;
  // The timer that starts the search, or null while none is set.
  private timer: ReturnType<typeof setTimeout> | null = null;

  // True while the list is cut down to the files that hold a text.
  get byText(): boolean {
    return this.mode === 'text' && this.query !== '';
  }

  // The files of `files` that stay in the list.
  filesOf(files: GitChangedFile[]): GitChangedFile[] {
    if (this.mode === 'name') return matchingFiles(files, this.query);
    if (!this.query) return files;
    return files.filter((file) => this.hits.has(file.path));
  }

  // What the list says when `filesOf` leaves no file.
  get emptyNote(): string {
    if (this.mode === 'name') return 'No file has these words.';
    if (this.problem) return this.problem;
    if (this.running) return 'Searching…';
    return 'No changed line has this text.';
  }

  // The number beside the box, or an empty text while there is none: how
  // many files have the words, or how many places hold the text. A plus sign
  // follows when the search stopped at its limit.
  countOf(files: GitChangedFile[]): string {
    if (!this.query.trim()) return '';
    if (this.mode === 'name') return `${this.filesOf(files).length}`;
    if (this.problem || (this.running && !this.total)) return '';
    return `${this.total}${this.truncated ? '+' : ''}`;
  }

  // Asks for the places that hold the text of the box in the lines `target`
  // changed. The component that draws the list calls this whenever the text,
  // the change on screen or the list of its files is another one. `target`
  // is null when nothing is to be searched for.
  want(target: ChangeTarget | null) {
    if (!target || !this.byText) return this.stop();
    const before = this.wanted;
    const sameTarget =
      JSON.stringify(before?.target) === JSON.stringify(target);
    const sameSearch = sameTarget && before?.text === this.query;
    if (sameSearch && this.inFlight) {
      this.again = true;
      return;
    }
    // The search is about to start and will see the new state of the files.
    if (sameSearch && this.timer) return;
    if (!sameTarget) this.forgetHits();
    if (!sameSearch) {
      this.asked++;
      this.wanted = { target, text: this.query };
      this.inFlight = false;
      this.again = false;
      this.running = true;
    }
    this.runSoon();
  }

  private runSoon() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, TYPING_PAUSE);
  }

  private async run() {
    const wanted = this.wanted;
    if (!wanted) return;
    const ticket = this.asked;
    this.inFlight = true;
    try {
      const found = await api.gitChangeSearch(wanted.target, wanted.text);
      if (ticket !== this.asked) return;
      const byPath = new Map<string, ChangeHit[]>();
      for (const hit of found.hits) {
        const ofFile = byPath.get(hit.path);
        if (ofFile) ofFile.push(hit);
        else byPath.set(hit.path, [hit]);
      }
      this.hits = byPath;
      this.total = found.hits.length;
      this.truncated = found.truncated;
      this.problem = null;
    } catch (error: any) {
      if (ticket !== this.asked) return;
      this.forgetHits();
      this.problem = error?.message ?? String(error);
    }
    this.inFlight = false;
    this.running = false;
    if (!this.again) return;
    this.again = false;
    this.runSoon();
  }

  // Ends the search for text and forgets what it found.
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // A search for an empty text only stops the one that is running.
    if (this.inFlight && this.wanted)
      api.gitChangeSearch(this.wanted.target, '').catch(() => {});
    this.asked++;
    this.wanted = null;
    this.inFlight = false;
    this.again = false;
    this.running = false;
    this.forgetHits();
  }

  private forgetHits() {
    this.hits = NO_HITS;
    this.total = 0;
    this.truncated = false;
    this.problem = null;
  }

  // Empties the box. `mode` stays as the user chose it.
  clear() {
    this.query = '';
    this.stop();
  }

  // Forgets everything. Called when another folder is opened.
  reset() {
    this.clear();
    this.mode = 'name';
  }
}
