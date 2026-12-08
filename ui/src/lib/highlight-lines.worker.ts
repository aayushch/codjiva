// The Web Worker that colours the lines of a file the user is changing in
// the source view. edit-colours.ts starts it. It is a worker of its own,
// apart from the one that colours whole files (highlight.worker.ts),
// because that one can be busy with one file for a second, and a typed
// character must not wait for it.
//
// It takes the messages of `LineColours` (highlight-core.ts) and posts
// that class's answers.

import { LineColours, type LineMessage } from './highlight-core';

// The next run of `LineColours` is called from a message this worker posts
// to itself. Messages are taken in the order they arrive, so a message
// from the page that came during a run is taken before the next run.
const channel = new MessageChannel();
let next: (() => void) | null = null;
channel.port1.onmessage = () => {
  const run = next;
  next = null;
  run?.();
};

const colours = new LineColours(
  (answer) => self.postMessage(answer),
  (run) => {
    next = run;
    channel.port2.postMessage(0);
  },
);

self.onmessage = (event: MessageEvent<LineMessage>) => colours.take(event.data);
