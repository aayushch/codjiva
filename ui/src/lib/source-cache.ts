// The files the source view showed last, kept in memory with their coloured
// lines, so that a file which is shown again is on screen at once.
// SourceView.svelte is the only user of the cache.
//
// Colouring a file takes up to a second (see highlight-core.ts). The cache
// holds the result, and it also holds a colouring that is still running, so
// that no file is coloured twice at the same time.
//
// The cache is never trusted to be up to date. SourceView.svelte reads the
// file from disk every time it shows it and gives the text to `keep`. `keep`
// answers with the entry of the cache only when the entry was made from the
// same text.

import { highlightLines } from './highlight';

// One file of the cache.
//   - `text` is the text of the file as it was read.
//   - `highlighter` is the app's id for the language of the file, or "" for
//     none.
//   - `truncated` is true when the file is longer than `text`.
//   - `stamp` is the stamp the file was read with (`FileContent.stamp`),
//     or null for a file that cannot be changed.
//   - `colouring` gives the lines of the file as HTML when the colouring is
//     done.
//   - `html` is null while the colouring runs, and holds what `colouring`
//     gave afterwards.
export type KeptSource = {
  text: string;
  highlighter: string;
  truncated: boolean;
  stamp: string | null;
  colouring: Promise<string[]>;
  html: string[] | null;
};

// What `keep` needs to know of a file that was read. It is a part of
// `FileContent` in ipc/types.ts.
export type SourceRead = {
  text: string;
  highlighter: string;
  truncated: boolean;
  stamp: string | null;
};

export class SourceCache {
  // The files of the cache by their key. A Map lists its entries in the
  // order they were added, and `get` and `keep` add the entry they return
  // again, so the first entry is always the one that was used longest ago.
  private files = new Map<string, KeptSource>();
  // The number of characters in the `text` of all files of the cache.
  private chars = 0;

  // `maxFiles` is the most files the cache holds, and `maxChars` is the
  // most characters the `text` of all its files has together. `colour`
  // turns a text into HTML lines.
  constructor(
    private maxFiles: number,
    private maxChars: number,
    private colour: (
      text: string,
      language: string,
    ) => Promise<string[]> = highlightLines,
  ) {}

  // The file kept under `key`, or null when there is none.
  get(key: string): KeptSource | null {
    const file = this.files.get(key);
    if (!file) return null;
    this.files.delete(key);
    this.files.set(key, file);
    return file;
  }

  // Returns the entry for the file that was read as `read`.
  //   - When the cache holds an entry under `key` that was made from the
  //     same text and the same language, that entry is returned.
  //   - Otherwise a new entry is made, its colouring is started, and it
  //     replaces the entry under `key`.
  // A text of more than `maxChars` characters gets an entry that is
  // returned and not kept.
  keep(key: string, read: SourceRead): KeptSource {
    const known = this.get(key);
    if (
      known &&
      known.text === read.text &&
      known.highlighter === read.highlighter
    ) {
      known.stamp = read.stamp;
      return known;
    }
    const file: KeptSource = {
      text: read.text,
      highlighter: read.highlighter,
      truncated: read.truncated,
      stamp: read.stamp,
      colouring: this.colour(read.text, read.highlighter),
      html: null,
    };
    file.colouring = file.colouring.then((html) => (file.html = html));
    this.delete(key);
    if (file.text.length > this.maxChars) return file;
    this.files.set(key, file);
    this.chars += file.text.length;
    // Removes the files that were used longest ago until the cache is
    // within both limits. The new file is the last entry, and it fits by
    // itself, so it is never removed here.
    for (const [oldest] of this.files) {
      if (this.files.size <= this.maxFiles && this.chars <= this.maxChars)
        break;
      this.delete(oldest);
    }
    return file;
  }

  // Removes the file kept under `key`, if there is one.
  delete(key: string) {
    const file = this.files.get(key);
    if (!file) return;
    this.files.delete(key);
    this.chars -= file.text.length;
  }
}

// The cache of the source view: at most 20 files, whose texts have at most
// four million characters together.
export const sourceCache = new SourceCache(20, 4_000_000);
