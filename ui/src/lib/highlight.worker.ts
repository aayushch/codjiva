// The Web Worker that colours source text, so that colouring a large file
// does not stop the window from scrolling or answering clicks. highlight.ts
// starts it and sends it one message per file:
//   { id, text, language }
// The worker answers with one message per file:
//   { id, lines }
// `lines` is what `colourLines` in highlight-core.ts returns for that text,
// and `id` is the number of the message it answers.

import { colourLines } from './highlight-core';

self.onmessage = async (
  event: MessageEvent<{ id: number; text: string; language: string }>,
) => {
  const { id, text, language } = event.data;
  const lines = await colourLines(text, language);
  self.postMessage({ id, lines });
};
