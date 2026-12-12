// The Web Worker that colours the chunks of large files, for
// LargeSourceView.svelte. highlight-blocks.ts starts it. It is a worker of
// its own, apart from the one that colours whole files
// (highlight.worker.ts), because colouring one chunk of a large file can
// take seconds, and a file that SourceView.svelte shows must not wait for
// that.
//
// The messages it takes:
//   - { kind: 'open', session, language } starts a session of
//     `BlockColours` (highlight-core.ts) for a file. It has no answer.
//   - { kind: 'blocks', id, session, first, texts, wanted } asks for chunks
//     of that file. The answer is { id, blocks }, with what
//     `BlockColours.colour` returns.
//   - { kind: 'text', id, session, block, text, from } asks for the
//     colours of text the user changed. The answer is { id, lines }, with
//     what `BlockColours.colourText` returns.
//   - { kind: 'close', session } ends a session. It has no answer.
// `id` is the number of the message that an answer belongs to.

import { BlockColours } from './highlight-core';

type Message =
  | { kind: 'open'; session: number; language: string }
  | {
      kind: 'blocks';
      id: number;
      session: number;
      first: number;
      texts: string[];
      wanted: boolean[];
    }
  | {
      kind: 'text';
      id: number;
      session: number;
      block: number;
      text: string;
      from: number;
    }
  | { kind: 'close'; session: number };

const blocks = new BlockColours();

self.onmessage = async (event: MessageEvent<Message>) => {
  const message = event.data;
  if (message.kind === 'open') {
    blocks.open(message.session, message.language);
  } else if (message.kind === 'close') {
    blocks.close(message.session);
  } else if (message.kind === 'text') {
    const lines = await blocks.colourText(
      message.session,
      message.block,
      message.text,
      message.from,
    );
    self.postMessage({ id: message.id, lines });
  } else {
    const result = await blocks.colour(
      message.session,
      message.first,
      message.texts,
      message.wanted,
    );
    self.postMessage({ id: message.id, blocks: result });
  }
};
