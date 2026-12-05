// Colours source text off the main thread. The colouring itself is in
// highlight-core.ts. `highlightLines` sends the text to a Web Worker that
// runs highlight-core.ts (highlight.worker.ts) and returns the worker's
// answer, so the window keeps scrolling while a large file is coloured.
//
// Where no worker can run, the text is coloured on the calling thread
// instead, with the same result.
//   - The tests run in Node, which has no `Worker`.
//   - If the worker fails to start or stops with an error, every file still
//     waiting for it, and every later file, is coloured on the main thread.

import { colourLines } from './highlight-core';

export { GRAMMARS, lineToHtml, linesOf, plainLines } from './highlight-core';

// The worker, started on first use. It is null when no worker can run.
let worker: Worker | null | undefined;
// The files sent to the worker that it has not answered yet, by the number
// of their message.
const waiting = new Map<
  number,
  {
    text: string;
    language: string;
    resolve: (lines: string[] | Promise<string[]>) => void;
  }
>();
let lastId = 0;

function workerOf(): Worker | null {
  if (worker !== undefined) return worker;
  if (typeof Worker === 'undefined') return (worker = null);
  try {
    worker = new Worker(new URL('./highlight.worker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    return (worker = null);
  }
  worker.onmessage = (event: MessageEvent<{ id: number; lines: string[] }>) => {
    const file = waiting.get(event.data.id);
    if (!file) return;
    waiting.delete(event.data.id);
    file.resolve(event.data.lines);
  };
  worker.onerror = () => {
    worker?.terminate();
    worker = null;
    const files = [...waiting.values()];
    waiting.clear();
    for (const file of files)
      file.resolve(colourLines(file.text, file.language));
  };
  return worker;
}

// Returns the file as HTML lines, one string for each line of `linesOf`.
// `language` is the app's id for the file's language, or "" for none.
export function highlightLines(
  text: string,
  language: string,
): Promise<string[]> {
  const thread = workerOf();
  if (!thread) return colourLines(text, language);
  return new Promise((resolve) => {
    const id = ++lastId;
    waiting.set(id, { text, language, resolve });
    thread.postMessage({ id, text, language });
  });
}
