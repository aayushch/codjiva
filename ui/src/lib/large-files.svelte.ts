// Which files the app shows with the reader for large files.
//
// The source view has two components.
//   - SourceView.svelte reads a file as one text and holds all of it in
//     memory. It shows every file of up to LARGE_FROM_BYTES bytes.
//   - LargeSourceView.svelte reads a file in chunks, and holds only the
//     chunks near the lines on screen. It shows every larger file.
//
// SourceView.svelte opens every file first, with the one call it has always
// made (`api.fileRead`). The core answers with `truncated: true` for a file
// of more than LARGE_FROM_BYTES bytes. SourceView.svelte then adds the file
// to `largeFiles`, and App.svelte renders LargeSourceView.svelte for it
// from then on. LargeSourceView.svelte removes a file from `largeFiles`
// when the file has become small enough for SourceView.svelte.

import { SvelteSet } from 'svelte/reactivity';

// A file of more bytes than this is shown by LargeSourceView.svelte. It is
// `VIEW_LIMIT_BYTES` of the core (crates/codjiva-core/src/workspace.rs),
// the most that `api.fileRead` gives of a file.
export const LARGE_FROM_BYTES = 2 * 1024 * 1024;

// The key of a file: the folder of the workspace and the path of the file
// inside it, so that files of two workspaces with the same path are kept
// apart.
export const fileKey = (root: string, path: string) => `${root}\n${path}`;

// The keys of the files that are larger than LARGE_FROM_BYTES, as far as
// the app has seen.
export const largeFiles = new SvelteSet<string>();
