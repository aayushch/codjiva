import {
  api,
  type FileWatches,
  type WatchSpec,
  type WatchState,
} from '$lib/ipc';

// The watches of the open workspace: patterns the app looks for in log
// files, also while a file is not on screen (see `WatchSpec` in
// ipc/types.ts).
//
// The core looks at the watched files and tells this store what it found
// (`api.onWatchesChanged`). The store holds the answer for every watched
// file, so the tab of a file, its row in the tree and the info panel of
// the log view read it without asking the core.
class Watches {
  // The watches of each watched file, by the path of the file inside the
  // workspace.
  byFile = $state.raw<Record<string, WatchState[]>>({});
  // True once `api.onWatchesChanged` has a handler.
  private listening = false;
  // Counts the watches that were made, for their ids.
  private made = 0;

  // Reads the watches of the workspace that was opened.
  async load() {
    if (!this.listening) {
      this.listening = true;
      await api.onWatchesChanged((found) => this.apply(found));
    }
    this.byFile = {};
    this.apply(await api.watchesList().catch(() => []));
  }

  // Forgets the watches of a workspace that was closed.
  clear() {
    this.byFile = {};
  }

  // Takes in the watches of the files in `found`. A file without a watch
  // is left out of `byFile`.
  private apply(found: FileWatches[]) {
    if (!found.length) return;
    const next = { ...this.byFile };
    for (const { relPath, watches } of found) {
      if (watches.length) next[relPath] = watches;
      else delete next[relPath];
    }
    this.byFile = next;
  }

  of(path: string | null): WatchState[] {
    return (path && this.byFile[path]) || [];
  }

  // How many lines the watches of the file at `path` found since the
  // user last looked at them.
  fresh(path: string): number {
    let count = 0;
    for (const watch of this.byFile[path] ?? []) count += watch.fresh;
    return count;
  }

  private specsOf(path: string): WatchSpec[] {
    return this.of(path).map(({ id, name, query, regex, matchCase }) => ({
      id,
      name,
      query,
      regex,
      matchCase,
    }));
  }

  // Adds a watch to the file at `path`. Its name is `name`, or the text
  // it looks for when `name` is empty.
  async add(
    path: string,
    watch: { name: string; query: string; regex: boolean; matchCase: boolean },
  ) {
    const id = `w${Date.now().toString(36)}${++this.made}`;
    const name = watch.name.trim() || watch.query;
    const specs = [...this.specsOf(path), { ...watch, id, name }];
    this.apply([await api.watchesSet(path, specs)]);
  }

  async remove(path: string, id: string) {
    const specs = this.specsOf(path).filter((one) => one.id !== id);
    this.apply([await api.watchesSet(path, specs)]);
  }

  // Says that the user has looked at the watch `id` of the file at
  // `path`.
  async seen(path: string, id: string) {
    const now = await api.watchSeen(path, id);
    if (now) this.apply([now]);
  }
}

export const watches = new Watches();
