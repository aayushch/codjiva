// The state of the Search tab of the sidebar, which finds text in the files
// of the workspace. One instance, `search`, is shared by the components
// that need it. SearchPanel.svelte draws the box and the list. The Rust
// side is `search.rs` of the crate codjiva-nav.
//
// When a search runs. `changed` is called after every change of the text,
// of an option or of the files to include and exclude, and starts a search
// a moment after the last change, so that typing a word does not start a
// search for each letter. `run` starts one at once, which the Enter key
// does.
//
// What the list shows while a search runs. The matches of the search
// before it stay on screen until the first matches of the new search
// arrive, or until the new search ends without any. So the list does not
// go empty between two letters.

import { api, type TextHit } from '$lib/ipc';
import { changes } from './changes.svelte';

// How long after the last change of the text a search starts, in
// milliseconds.
const TYPING_PAUSE = 250;

class SearchState {
  // The text in the box.
  query = $state('');
  // The three options beside the box. With `matchCase` off, capital and
  // small letters count as the same. With `wholeWord` on, a match is not a
  // part of a longer word. With `regex` on, the text is a regular
  // expression.
  matchCase = $state(false);
  wholeWord = $state(false);
  regex = $state(false);
  // Which files are searched, as the user typed it in the two fields below
  // the box. Each is a list of glob patterns with commas between them, such
  // as `*.go, docs`. With a pattern in `include`, only the files that a
  // pattern of `include` matches are searched. A file that a pattern of
  // `exclude` matches is not searched. `TextQuery` in lib/ipc/types.ts says
  // how a pattern is matched.
  include = $state('');
  exclude = $state('');
  // True while the two fields for `include` and `exclude` are on screen.
  // The patterns in them are used for the search also while the fields are
  // hidden.
  filesShown = $state(false);
  // The matches that were found, in the order they are listed.
  hits = $state.raw<TextHit[]>([]);
  // How far the search is. It is `idle` while the box is empty.
  status = $state<'idle' | 'running' | 'done'>('idle');
  // What the search reported when it ended: the number of matches, the
  // number of files they are in, and whether it stopped at its limit. Null
  // until a search has ended.
  outcome = $state<{
    total: number;
    files: number;
    truncated: boolean;
  } | null>(null);
  // Why the search could not run, or null. The usual reasons are a regular
  // expression that cannot be read and a glob pattern in `include` or
  // `exclude` that cannot be read.
  problem = $state<string | null>(null);
  // Counts the times the box was asked to take the keyboard focus.
  // SearchPanel.svelte focuses the box whenever this number changes.
  focusAsked = $state(0);

  // Counts the searches that were started, so that the reports of an
  // earlier search are dropped.
  private asked = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  // Opens the Search tab of the sidebar and puts the keyboard focus in the
  // box. With a `seed` that is not empty, the box gets that text and the
  // search for it starts.
  open(seed = '') {
    changes.tab = 'search';
    this.focusAsked++;
    if (seed && seed !== this.query) {
      this.query = seed;
      void this.run();
    }
  }

  // Called after the text, an option, `include` or `exclude` changed.
  // Starts a search once TYPING_PAUSE milliseconds have passed without
  // another change.
  changed() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), TYPING_PAUSE);
  }

  // Searches for the text in the box now. With an empty box, the list is
  // emptied and a running search is stopped.
  async run() {
    clearTimeout(this.timer);
    const ticket = ++this.asked;
    const text = this.query;
    this.problem = null;
    if (!text) {
      if (this.status === 'running') api.textSearchCancel().catch(() => {});
      this.hits = [];
      this.outcome = null;
      this.status = 'idle';
      return;
    }
    this.status = 'running';
    // True until this search has reported for the first time. The matches
    // of the search before it are on screen until then.
    let first = true;
    try {
      await api.textSearch(
        {
          text,
          matchCase: this.matchCase,
          wholeWord: this.wholeWord,
          regex: this.regex,
          include: this.include,
          exclude: this.exclude,
        },
        (event) => {
          if (ticket !== this.asked) return;
          if (event.type === 'found') {
            this.hits = first ? event.hits : [...this.hits, ...event.hits];
            first = false;
            return;
          }
          if (first) this.hits = [];
          this.outcome = {
            total: event.total,
            files: event.files,
            truncated: event.truncated,
          };
        },
      );
    } catch (error: any) {
      if (ticket !== this.asked) return;
      this.hits = [];
      this.outcome = null;
      this.problem = error?.message ?? String(error);
    }
    if (ticket === this.asked) this.status = 'done';
  }

  // Forgets the text, the options, the files to include and exclude, and
  // the matches. Called when another folder is opened.
  reset() {
    clearTimeout(this.timer);
    this.asked++;
    this.query = '';
    this.matchCase = false;
    this.wholeWord = false;
    this.regex = false;
    this.include = '';
    this.exclude = '';
    this.filesShown = false;
    this.hits = [];
    this.status = 'idle';
    this.outcome = null;
    this.problem = null;
  }
}

export const search = new SearchState();
