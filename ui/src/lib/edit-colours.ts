// Colours the lines of a file the user is changing, off the main thread.
// The colouring itself is `LineColours` in highlight-core.ts. `lineColours`
// starts a session of it in a Web Worker (highlight-lines.worker.ts), and
// the object it returns sends the changes of the file to that session.
//
// Where no worker can run, `LineColours` runs on the calling thread
// instead, with the same answers.
//   - The tests run in Node, which has no `Worker`.
//   - If the worker fails to start or stops with an error, the sessions
//     that were open get no more answers, so their lines keep the colours
//     they have. Sessions that are opened afterwards run on the main
//     thread.

import {
  LineColours,
  type LineAnswer,
  type LineMessage,
} from './highlight-core';

export type { LineAnswer } from './highlight-core';

// A session: one file whose lines are coloured as it changes.
//   - `edit` says that at position `at` of the lines, counted from 0,
//     `removed` lines were replaced with the lines `added`.
//   - `close` ends the session. No answer arrives after it.
export type LineSession = {
  edit(at: number, removed: number, added: string[]): void;
  close(): void;
};

// The worker, started on first use. It is null when no worker can run.
let worker: Worker | null | undefined;
// `LineColours` on this thread, for when no worker can run.
let here: LineColours | null = null;
// The function that takes the answers of each open session.
const takers = new Map<number, (answer: LineAnswer) => void>();
let lastSession = 0;

const deliver = (answer: LineAnswer) => takers.get(answer.session)?.(answer);

function workerOf(): Worker | null {
  if (worker !== undefined) return worker;
  if (typeof Worker === 'undefined') return (worker = null);
  try {
    worker = new Worker(
      new URL('./highlight-lines.worker.ts', import.meta.url),
      { type: 'module' },
    );
  } catch {
    return (worker = null);
  }
  worker.onmessage = (event: MessageEvent<LineAnswer>) => deliver(event.data);
  worker.onerror = () => {
    worker?.terminate();
    worker = null;
    takers.clear();
  };
  return worker;
}

// Starts a session for a file in `language`, the app's id for its
// language, whose lines are `lines`. Every line is coloured once, from the
// first on, and after a change the lines whose colours changed. `answer`
// is called with the coloured lines as they are ready (see `LineAnswer`).
export function lineColours(
  language: string,
  lines: string[],
  answer: (answer: LineAnswer) => void,
): LineSession {
  const session = ++lastSession;
  const thread = workerOf();
  let post: (message: LineMessage) => void;
  if (thread) post = (message) => thread.postMessage(message);
  else {
    const local = (here ??= new LineColours(deliver));
    post = (message) => local.take(message);
  }
  takers.set(session, answer);
  // The worker gets a copy of the lines with the message. `LineColours`
  // on this thread changes the list it is given, so it gets a copy too.
  post({ kind: 'open', session, language, lines: lines.slice() });
  return {
    edit: (at, removed, added) => {
      if (takers.has(session))
        post({ kind: 'edit', session, at, removed, added: added.slice() });
    },
    close: () => {
      if (!takers.delete(session)) return;
      post({ kind: 'close', session });
    },
  };
}
