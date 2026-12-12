// Colours the chunks of a large file off the main thread, for
// LargeSourceView.svelte (through source-file.ts). The colouring itself is
// `BlockColours` in highlight-core.ts. The functions here send the chunks
// to a Web Worker that runs it (highlight-blocks.worker.ts) and return the
// worker's answer.
//
// Where no worker can run, the chunks are coloured on the calling thread
// instead, with the same result.
//   - The tests run in Node, which has no `Worker`.
//   - If the worker fails to start or stops with an error, every chunk
//     still waiting for it, and every later chunk, is coloured on the main
//     thread. What the worker knew of the open files is lost with it.
//     `colourBlocks` then answers null for a chunk other than chunk 0, and
//     source-file.ts reads the file from chunk 0 again.

import { BlockColours, type BlockResult } from './highlight-core';

export type { BlockResult } from './highlight-core';

// What the worker answers: chunks as `colourBlocks` returns them, or lines
// as `colourText` returns them.
type Answer = BlockResult | string[] | null;

// A question the worker has not answered yet: how to answer it on this
// thread instead, and the function that takes the answer.
type Waiting = {
  local: () => Promise<Answer>;
  resolve: (answer: Answer | Promise<Answer>) => void;
};

// The worker, started on first use. It is null when no worker can run.
let worker: Worker | null | undefined;
// The questions sent to the worker that it has not answered yet, by the
// number of their message.
const waiting = new Map<number, Waiting>();
let lastId = 0;

// The files that are coloured on this thread, because no worker can run,
// and the language of every open session.
const here = new BlockColours();
const languages = new Map<number, string>();
let lastSession = 0;

function workerOf(): Worker | null {
  if (worker !== undefined) return worker;
  if (typeof Worker === 'undefined') return (worker = null);
  try {
    worker = new Worker(
      new URL('./highlight-blocks.worker.ts', import.meta.url),
      { type: 'module' },
    );
  } catch {
    return (worker = null);
  }
  worker.onmessage = (
    event: MessageEvent<{
      id: number;
      blocks?: BlockResult | null;
      lines?: string[] | null;
    }>,
  ) => {
    const asked = waiting.get(event.data.id);
    if (!asked) return;
    waiting.delete(event.data.id);
    asked.resolve(event.data.blocks ?? event.data.lines ?? null);
  };
  worker.onerror = () => {
    worker?.terminate();
    worker = null;
    // The sessions go on on this thread, each from chunk 0.
    for (const [session, language] of languages) here.open(session, language);
    const asked = [...waiting.values()];
    waiting.clear();
    for (const one of asked) one.resolve(one.local());
  };
  return worker;
}

// Starts colouring a file in chunks and returns the number of its session,
// which `colourBlocks` and `closeColours` take. `language` is the app's id
// for the file's language.
export function openColours(language: string): number {
  const session = ++lastSession;
  languages.set(session, language);
  const thread = workerOf();
  if (thread) thread.postMessage({ kind: 'open', session, language });
  else here.open(session, language);
  return session;
}

// Ends a session of `openColours`.
export function closeColours(session: number) {
  languages.delete(session);
  if (worker) worker.postMessage({ kind: 'close', session });
  here.close(session);
}

// Colours chunks of the file of `session`. See `BlockColours.colour` in
// highlight-core.ts for the arguments and the answer.
export function colourBlocks(
  session: number,
  first: number,
  texts: string[],
  wanted: boolean[],
): Promise<BlockResult | null> {
  const local = () => here.colour(session, first, texts, wanted);
  const thread = workerOf();
  if (!thread) return local();
  return new Promise((resolve) => {
    const id = ++lastId;
    waiting.set(id, {
      local,
      resolve: (answer) => resolve(answer as Promise<BlockResult | null>),
    });
    thread.postMessage({ kind: 'blocks', id, session, first, texts, wanted });
  });
}

// Colours text the user changed in the file of `session`. See
// `BlockColours.colourText` in highlight-core.ts for the arguments and the
// answer.
export function colourText(
  session: number,
  block: number,
  text: string,
  from: number,
): Promise<string[] | null> {
  const local = () => here.colourText(session, block, text, from);
  const thread = workerOf();
  if (!thread) return local();
  return new Promise((resolve) => {
    const id = ++lastId;
    waiting.set(id, {
      local,
      resolve: (answer) => resolve(answer as Promise<string[] | null>),
    });
    thread.postMessage({ kind: 'text', id, session, block, text, from });
  });
}
