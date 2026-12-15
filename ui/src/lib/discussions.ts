// The list of every discussion of the workspace, as the dialog that finds a
// discussion shows it (DiscussionsDialog.svelte), and which files have a
// discussion, for the file tree. Kept apart from the components so it can be
// tested.

import { shortHash } from './changes';
import { isFileThread, scopeTitle } from './discuss';
import type { Thread } from './ipc';

// What a discussion is about.
//   - `part`: a part of a file, such as a function or some lines.
//   - `file`: a whole file.
//   - `visual`: a visual or a film.
//   - `change`: a change: a commit, the changes that are not committed, or
//     the difference between two versions.
export type DiscussionKind = 'part' | 'file' | 'visual' | 'change';

// One row of the list.
//   - `thread` is the discussion.
//   - `kind` says what it is about.
//   - `title` is its title, which is the start of its first question.
//   - `where` says what it is about in a few words, such as the path of
//     the file and the name of the part.
//   - `text` is everything the row can be found by, in small letters: the
//     title, `where`, and the start of the code the discussion was started
//     about (`Thread.excerpt`). The core keeps at most 1,000 characters of
//     that code (`EXCERPT_CHARS` in threads.rs), so the text of a row has a
//     bounded length whatever the size of the file.
export type DiscussionEntry = {
  thread: Thread;
  kind: DiscussionKind;
  title: string;
  where: string;
  text: string;
};

// What a discussion about a change is about, in a few words.
//   - A commit: "commit" and the start of its hash.
//   - The changes that are not committed: "uncommitted changes". These are
//     the changes without a commit whose new version is the file on disk,
//     and the changes without a commit that name no file.
//   - Anything else is the difference between two versions the user chose:
//     "two versions".
// The path of the file follows when the discussion is about one file.
function changeWhere(thread: Thread): string {
  const change = thread.change;
  if (!change) return '';
  const onDisk = change.new != null && change.new.commit == null;
  const uncommitted = !change.commit && (onDisk || !change.path);
  let what = 'two versions';
  if (change.commit) what = `commit ${shortHash(change.commit)}`;
  if (uncommitted) what = 'uncommitted changes';
  if (!change.path) return what;
  return `${change.path} · ${what}`;
}

// The kind of the discussion `thread` (see `DiscussionKind`). A discussion
// about a visual of a part of a file counts as one about that part, because
// that is where the app shows it.
export function discussionKind(thread: Thread): DiscussionKind {
  if (thread.scope) return 'part';
  if (isFileThread(thread)) return 'file';
  if (thread.change) return 'change';
  return 'visual';
}

// The rows of the list for `threads`, in the same order. `visualTitle`
// gives the title of the visual with a given id, or null when that visual
// is gone.
export function discussionEntries(
  threads: Thread[],
  visualTitle: (id: string) => string | null,
): DiscussionEntry[] {
  return threads.map((thread) => {
    const kind = discussionKind(thread);
    let where = thread.path;
    if (kind === 'part' && thread.scope)
      where = `${thread.path} · ${scopeTitle(thread.scope, thread.scopeNow)}`;
    if (kind === 'change') where = changeWhere(thread);
    if (kind === 'visual') {
      const title = visualTitle(thread.artifactId ?? '') ?? 'a visual';
      where = thread.path ? `${thread.path} · ${title}` : title;
    }
    const title = thread.title || 'Untitled discussion';
    const text = [title, where, thread.excerpt ?? ''].join('\n').toLowerCase();
    return { thread, kind, title, where, text };
  });
}

// The rows of `entries` whose text holds every word of `query`. The words
// are what the user typed, split at white space. Capital and small letters
// count as the same. An empty `query` keeps every row.
export function matchingDiscussions(
  entries: DiscussionEntry[],
  query: string,
): DiscussionEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return entries;
  return entries.filter((entry) =>
    words.every((word) => entry.text.includes(word)),
  );
}

// The paths of the files that have a discussion about the file or about a
// part of it, each with the number of those discussions. A discussion
// about a visual of the whole file, or about a change, is not counted: the
// file tree marks the files in which the user finds a discussion beside
// the code.
export function filesWithDiscussions(threads: Thread[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const thread of threads) {
    const kind = discussionKind(thread);
    if (kind !== 'part' && kind !== 'file') continue;
    const path = thread.scope?.path ?? thread.path;
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return counts;
}
