// Turns source text into one HTML string per line, coloured when the file's
// language is known and the file is small enough.
//
// Colouring a large file takes Shiki up to a second or more, in one call that
// cannot be interrupted. The app therefore runs this module in a Web Worker
// (highlight.worker.ts), and the components call `highlightLines` in
// highlight.ts, which sends the text to that worker.
//
// The colouring is done by Shiki, which reads code with the same grammars as
// Visual Studio Code. A grammar gives every piece of code a list of scopes,
// such as `storage.modifier` for `const` or `entity.name.function` for the
// name of a function. CODE_THEME below sorts those scopes into the few kinds
// of KINDS. Each piece is then written as `<span class="tk-keyword">` and so
// on, and the style sheet gives each kind its colour in the dark and in the
// light theme. A piece of no kind is written as plain text.
//
// Brackets. In a file that is coloured as a whole, the round, square and
// curly brackets of the code are coloured by how deep they are nested: a
// bracket and the bracket that closes it have the same colour, and a pair
// inside it has the next colour. See `lineToHtml`.

import type { GrammarState, HighlighterCore, ThemedToken } from 'shiki/core';
import { replaceItems } from './replace-items';

// Files above these sizes are shown as plain text: colouring them would freeze
// the window.
const HIGHLIGHT_LIMIT_BYTES = 400_000;
const HIGHLIGHT_LIMIT_LINES = 15_000;

// The kinds of code that have a colour of their own.
//   - comment: a comment.
//   - keyword: a word of the language, such as `if`, `class` or `const`.
//   - operator: an operator sign, such as `=` or `&&`.
//   - string: text in quotes.
//   - number: a number, and a fixed value such as `true` or `nullptr`.
//   - function: the name of a function where it is defined or called.
//   - type: the name of a type, a class or a namespace.
//   - param: a parameter of a function.
//   - member: a field or a property of an object.
//   - meta: a line for the compiler or the build, such as `#include`, and a
//     decorator or an annotation.
const KINDS = [
  'comment',
  'keyword',
  'operator',
  'string',
  'number',
  'function',
  'type',
  'param',
  'member',
  'meta',
] as const;
type Kind = (typeof KINDS)[number];

// Which scopes belong to which kind. A piece of code is given the kind of the
// most specific scope that matches it, as in any TextMate theme. So `=`, whose
// scope is `keyword.operator.assignment`, is an operator although `keyword` is
// listed as a keyword, and `new`, whose scope is `keyword.operator.new`, is a
// keyword again. Between two entries that are equally specific, the later one
// is used.
const SCOPES: [Kind, string[]][] = [
  ['keyword', ['keyword', 'storage', 'variable.language', 'entity.name.tag']],
  ['operator', ['keyword.operator', 'punctuation.separator.pointer-access']],
  [
    'keyword',
    [
      'keyword.operator.new',
      'keyword.operator.delete',
      'keyword.operator.expression',
      'keyword.operator.wordlike',
      'keyword.operator.sizeof',
      'keyword.operator.cast',
      'keyword.operator.alignof',
      'keyword.operator.typeid',
      'keyword.operator.noexcept',
      'keyword.operator.logical.python',
      'keyword.operator.word',
    ],
  ],
  ['string', ['string', 'markup.inline.raw', 'markup.fenced_code']],
  [
    'number',
    [
      'constant.numeric',
      'constant.language',
      'constant.character',
      'constant.other',
      'support.constant',
      'variable.other.constant',
      'variable.other.enummember',
      'keyword.other.unit',
    ],
  ],
  [
    'function',
    [
      'entity.name.function',
      'support.function',
      'meta.function-call.generic',
      'variable.function',
      'markup.heading',
    ],
  ],
  [
    'type',
    [
      'entity.name.type',
      'entity.name.class',
      'entity.name.namespace',
      'entity.name.scope-resolution',
      'entity.other.inherited-class',
      'support.type',
      'support.class',
      'storage.type.built-in',
      'storage.type.primitive',
      'keyword.type',
    ],
  ],
  ['param', ['variable.parameter']],
  [
    'member',
    [
      'variable.other.member',
      'variable.other.property',
      'variable.other.object.property',
      'support.variable.property',
      'entity.other.attribute-name',
      'support.type.property-name',
      'meta.object-literal.key',
      'variable.css',
      'variable.argument.css',
    ],
  ],
  [
    'meta',
    [
      'meta.preprocessor',
      'keyword.control.directive',
      'keyword.control.import',
      'punctuation.definition.directive',
      'entity.name.function.preprocessor',
      'entity.name.function.decorator',
      'meta.decorator',
      'meta.attribute',
      'storage.type.annotation',
      'punctuation.definition.annotation',
    ],
  ],
  ['string', ['meta.preprocessor string', 'string.quoted.other.lt-gt.include']],
  ['comment', ['comment', 'punctuation.definition.comment']],
];

// The colour Shiki reports for a piece of code of `kind`. It is never used as
// a colour: `kindOf` reads the kind back out of it.
const colourOf = (kind: Kind) => `var(--code-${kind})`;

// The font style Shiki reports for a piece that is text and not code: a
// piece inside a comment, a string or a regular expression. It is never used
// as a font style. `isText` reads it, so that a bracket in such a piece is
// not taken for a bracket of the code. The colour of a piece cannot tell
// this, because a piece inside a string can have another kind: the `\n` in
// a string is a number.
const TEXT_STYLE = 'underline';
// The bit Shiki sets in `fontStyle` for `TEXT_STYLE`.
const TEXT_STYLE_BIT = 4;
// Scopes of code that is written inside a string, such as the `${...}` of
// a template string. A piece inside them is code again.
const CODE_IN_TEXT = [
  'meta.template.expression',
  'meta.embedded',
  'meta.interpolation',
];

const CODE_THEME = {
  name: 'codjiva',
  type: 'dark' as const,
  colors: {},
  tokenColors: [
    ...SCOPES.map(([kind, scope]) => ({
      scope,
      settings: { foreground: colourOf(kind) },
    })),
    { scope: ['comment', 'string'], settings: { fontStyle: TEXT_STYLE } },
    { scope: CODE_IN_TEXT, settings: { fontStyle: '' } },
  ],
};

// The kind of a piece of code, or null for plain text.
function kindOf(token: ThemedToken): Kind | null {
  const kind = token.color?.match(/^var\(--code-([a-z]+)\)$/)?.[1];
  return KINDS.includes(kind as Kind) ? (kind as Kind) : null;
}

// True for a piece inside a comment, a string or a regular expression.
const isText = (token: ThemedToken) =>
  ((token.fontStyle ?? 0) & TEXT_STYLE_BIT) !== 0;

// The grammar of each language the app names (see lang.rs in the core crate),
// by the id the app uses for it. Each grammar is loaded when a file of that
// language is first shown. A grammar for a file that mixes languages brings
// the grammars of those languages with it: the one for Svelte also colours
// the TypeScript between `<script>` tags and the CSS between `<style>` tags.
// The test in `highlight.test.ts` compares this list with lang.rs.
export const GRAMMARS: Record<string, () => Promise<unknown>> = {
  bash: () => import('shiki/langs/bash.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  clojure: () => import('shiki/langs/clojure.mjs'),
  cmake: () => import('shiki/langs/cmake.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  dart: () => import('shiki/langs/dart.mjs'),
  dockerfile: () => import('shiki/langs/dockerfile.mjs'),
  dos: () => import('shiki/langs/bat.mjs'),
  elixir: () => import('shiki/langs/elixir.mjs'),
  erlang: () => import('shiki/langs/erlang.mjs'),
  fsharp: () => import('shiki/langs/fsharp.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  gradle: () => import('shiki/langs/groovy.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  groovy: () => import('shiki/langs/groovy.mjs'),
  haskell: () => import('shiki/langs/haskell.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  julia: () => import('shiki/langs/julia.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  less: () => import('shiki/langs/less.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  makefile: () => import('shiki/langs/makefile.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  nim: () => import('shiki/langs/nim.mjs'),
  objectivec: () => import('shiki/langs/objective-c.mjs'),
  ocaml: () => import('shiki/langs/ocaml.mjs'),
  perl: () => import('shiki/langs/perl.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  protobuf: () => import('shiki/langs/protobuf.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  r: () => import('shiki/langs/r.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  scala: () => import('shiki/langs/scala.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  svelte: () => import('shiki/langs/svelte.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  vbnet: () => import('shiki/langs/vb.mjs'),
  vue: () => import('shiki/langs/vue.mjs'),
  x86asm: () => import('shiki/langs/asm.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
};

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The brackets that are coloured as pairs. The closing bracket of a pair is
// at the same position in `CLOSING` as its opening bracket is in `OPENING`.
// `<` and `>` are not among them, because they are also the signs for less
// and greater.
const OPENING = '([{';
const CLOSING = ')]}';
// How many colours the pairs have. A pair that is nested this many pairs
// deep has the colour of the outermost pair again.
const BRACKET_COLOURS = 3;

// The brackets of a file that are open at one place in it, outermost first.
// Each entry is the position of the bracket in `OPENING`.
export type OpenBrackets = number[];

// Writes the pieces of one line as HTML. Pieces of the same kind that follow
// each other share one <span>.
//
// With `open` given, the brackets of the code are coloured as pairs. `open`
// holds the brackets that are open at the start of the line, and this
// function changes it to the brackets that are open at the end of the line.
// The caller passes the same array for each line of a file in turn.
//   - An opening bracket is written as `<span class="br1">`, `br2` or `br3`
//     by the number of brackets that are open around it, and is added to
//     `open`.
//   - A closing bracket whose opening bracket is the last of `open` gets
//     the class of that opening bracket, and the opening bracket is removed
//     from `open`.
//   - A closing bracket whose opening bracket is further up in `open` is
//     written in the same way, and the brackets that were opened after
//     that opening bracket are removed from `open` with it. They were
//     never closed.
//   - A closing bracket with no opening bracket in `open` is written as
//     the text around it is.
//   - A bracket in a comment, a string or a regular expression is written
//     as the text around it is.
export function lineToHtml(
  tokens: ThemedToken[],
  open: OpenBrackets | null = null,
): string {
  let html = '';
  // The class of the <span> that is open in `html`, or null for none.
  let span: string | null = null;
  const write = (text: string, name: string | null) => {
    if (name !== span) {
      if (span) html += '</span>';
      if (name) html += `<span class="${name}">`;
      span = name;
    }
    html += escapeHtml(text);
  };
  for (const token of tokens) {
    const kind = kindOf(token);
    const name = kind ? `tk-${kind}` : null;
    const text = token.content;
    if (!open || isText(token)) {
      write(text, name);
      continue;
    }
    // The start of the part of `text` that is not written yet.
    let from = 0;
    for (let at = 0; at < text.length; at++) {
      let depth: number;
      const opens = OPENING.indexOf(text[at]);
      if (opens >= 0) {
        depth = open.length;
        open.push(opens);
      } else {
        const closes = CLOSING.indexOf(text[at]);
        if (closes < 0) continue;
        depth = open.lastIndexOf(closes);
        if (depth < 0) continue;
        open.length = depth;
      }
      if (at > from) write(text.slice(from, at), name);
      write(text[at], `br${(depth % BRACKET_COLOURS) + 1}`);
      from = at + 1;
    }
    if (from < text.length) write(text.slice(from), name);
  }
  return span ? html + '</span>' : html;
}

// The highlighter, made on first use so that it is not part of the app's
// start-up code. `loaded` holds each language whose grammar the highlighter
// has: the app's id for the language, and the name the grammar gives itself,
// which is the name the highlighter knows it by.
let highlighter: Promise<HighlighterCore> | null = null;
const loaded = new Map<string, string>();

// Returns the highlighter with the grammar of `language` loaded, and the name
// of that grammar. A grammar file holds the grammars it builds on first and
// its own grammar last.
async function highlighterFor(
  language: string,
): Promise<[HighlighterCore, string]> {
  highlighter ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] =
      await Promise.all([
        import('shiki/core'),
        import('shiki/engine/javascript'),
      ]);
    return createHighlighterCore({
      themes: [CODE_THEME],
      langs: [],
      engine: createJavaScriptRegexEngine(),
    });
  })();
  const ready = await highlighter;
  let name = loaded.get(language);
  if (!name) {
    const grammars = ((await GRAMMARS[language]()) as { default: any[] })
      .default;
    await ready.loadLanguage(grammars);
    name = grammars[grammars.length - 1].name as string;
    loaded.set(language, name);
  }
  return [ready, name];
}

// The lines of a file's text. A trailing newline ends the last line; it does
// not start an empty one. `highlightLines` returns one HTML string for each
// of these lines, in the same order.
export function linesOf(text: string): string[] {
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
}

// Returns the file as HTML lines without colours, one string for each line
// of `linesOf`.
export function plainLines(text: string): string[] {
  return linesOf(text).map(escapeHtml);
}

// Returns the file as HTML lines. `language` is the app's id for the file's
// language, or "" for none. This does the colouring on the thread that calls
// it.
export async function colourLines(
  text: string,
  language: string,
): Promise<string[]> {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const plain = () => plainLines(text);
  if (!GRAMMARS[language] || body.length > HIGHLIGHT_LIMIT_BYTES)
    return plain();
  if (body.split('\n').length > HIGHLIGHT_LIMIT_LINES) return plain();
  try {
    const [ready, name] = await highlighterFor(language);
    const open: OpenBrackets = [];
    return ready
      .codeToTokensBase(body, { lang: name, theme: CODE_THEME.name })
      .map((line) => lineToHtml(line, open));
  } catch {
    return plain();
  }
}

// A line longer than this many characters is not coloured. Colouring it
// would take long, and such a line is data or generated code.
const COLOUR_LINE_LIMIT = 20_000;

// What `BlockColours.colour` answers.
//   - `html` has one entry for each block that was coloured: the lines of
//     the block as HTML, or null for a block whose lines were not asked
//     for.
//   - `reached` says how far the file has been read: the blocks with the
//     numbers 0 to `reached` can be coloured now.
export type BlockResult = { html: (string[] | null)[]; reached: number };

// Colours a large file a block of lines at a time. LargeSourceView.svelte
// uses it (through source-file.ts), with the chunks the file is read in as
// the blocks, because it holds only some chunks of the file in memory.
//
// Why blocks need each other. A grammar reads a file from its first line
// on, and what a line means depends on the lines before it: a line inside
// a block comment is a comment only because the comment was opened further
// up. The highlighter keeps what it knows at the end of a line as a
// "grammar state", and it can start reading at any line when it is given
// the state from the end of the line before.
//
// So this class keeps, for each file, the grammar state at the start of
// every block that was reached. A block can be coloured once the block in
// front of it was read. The blocks of a file are therefore read in order
// from block 0. A block that was read can be coloured again at any time,
// in any order.
//
// A file is known here by a number, its session, which `open` is given.
//
// The brackets of such a file are not coloured as pairs.
export class BlockColours {
  // For each open session: the language of its file, and `starts`, where
  // `starts[b]` is the grammar state at the start of block `b`. A block
  // has an entry in `starts` exactly when it can be coloured. The entry of
  // block 0 is `undefined`, because a file starts with no state.
  private sessions = new Map<
    number,
    { language: string; starts: (GrammarState | undefined)[] }
  >();

  // Starts a session for a file in `language`, the app's id for its
  // language.
  open(session: number, language: string) {
    this.sessions.set(session, { language, starts: [undefined] });
  }

  // Ends a session and forgets its grammar states.
  close(session: number) {
    this.sessions.delete(session);
  }

  // Reads the blocks `first`, `first + 1` and so on, whose texts are
  // `texts`, and returns the lines of each block for which `wanted` is
  // true as HTML.
  //
  // Returns null when the blocks cannot be coloured:
  //   - the session is not open;
  //   - the language has no grammar;
  //   - block `first` was not reached yet;
  //   - the highlighter failed.
  async colour(
    session: number,
    first: number,
    texts: string[],
    wanted: boolean[],
  ): Promise<BlockResult | null> {
    const file = this.sessions.get(session);
    if (!file || !GRAMMARS[file.language] || first >= file.starts.length)
      return null;
    try {
      const [ready, name] = await highlighterFor(file.language);
      const html: (string[] | null)[] = [];
      for (let i = 0; i < texts.length; i++) {
        const text = texts[i];
        const tokens = ready.codeToTokensBase(
          text.endsWith('\n') ? text.slice(0, -1) : text,
          {
            lang: name,
            theme: CODE_THEME.name,
            grammarState: file.starts[first + i],
            tokenizeMaxLineLength: COLOUR_LINE_LIMIT,
          },
        );
        file.starts[first + i + 1] = ready.getLastGrammarState(tokens);
        html.push(wanted[i] ? tokens.map((line) => lineToHtml(line)) : null);
      }
      return { html, reached: file.starts.length - 1 };
    } catch {
      return null;
    }
  }

  // Colours `text`, which is read as text that starts where block `block`
  // of the file starts, and returns its lines from position `from` on,
  // counted from 0, as HTML. Nothing is kept of it: the grammar states of
  // the session stay as they are.
  //
  // LargeSourceView.svelte uses it for the lines the user changed (see
  // `LargeEdit.colour` in state/large-edit.svelte.ts). `text` is then the
  // changed text from the first line of a chunk up to the last line on
  // screen.
  //
  // Returns null in the cases in which `colour` does.
  async colourText(
    session: number,
    block: number,
    text: string,
    from: number,
  ): Promise<string[] | null> {
    const file = this.sessions.get(session);
    if (!file || !GRAMMARS[file.language] || block >= file.starts.length)
      return null;
    try {
      const [ready, name] = await highlighterFor(file.language);
      const tokens = ready.codeToTokensBase(text, {
        lang: name,
        theme: CODE_THEME.name,
        grammarState: file.starts[block],
        tokenizeMaxLineLength: COLOUR_LINE_LIMIT,
      });
      return tokens.slice(from).map((line) => lineToHtml(line));
    } catch {
      return null;
    }
  }
}

// True when `colourLines` colours a file in `language` that has `chars`
// characters and `lines` lines, and false when it returns such a file
// without colours.
export function coloursFile(
  language: string,
  chars: number,
  lines: number,
): boolean {
  return (
    !!GRAMMARS[language] &&
    chars <= HIGHLIGHT_LIMIT_BYTES &&
    lines <= HIGHLIGHT_LIMIT_LINES
  );
}

// What `LineColours` is told.
//   - 'open' starts a session for a file in `language`, the app's id for
//     its language, whose lines are `lines`.
//   - 'edit' says that at position `at` of the lines, counted from 0,
//     `removed` lines were replaced with the lines `added`.
//   - 'close' ends the session.
export type LineMessage =
  | { kind: 'open'; session: number; language: string; lines: string[] }
  | {
      kind: 'edit';
      session: number;
      at: number;
      removed: number;
      added: string[];
    }
  | { kind: 'close'; session: number };

// What `LineColours` answers: the lines from position `at` on as HTML, one
// entry of `html` for each. `version` is how many 'edit' messages of the
// session had been taken when the lines were coloured, so `at` counts in
// the lines as they were after that many edits.
export type LineAnswer = {
  session: number;
  version: number;
  at: number;
  html: string[];
};

// What the code of a line leaves for the line after it: the grammar state
// at its end, and the brackets that are open there.
type LineEnd = { state: GrammarState | undefined; open: OpenBrackets };

// One file of `LineColours`.
//   - `lines` are the lines of the file as they are now.
//   - `ends[i]` is what line `i` left for line `i + 1` when it was coloured
//     last, or null when that is not known.
//   - `todo` holds the positions of the lines to colour, in rising order.
//     Every line from a line in `todo` to the next line that leaves what
//     `ends` says is coloured before a line below it is.
//   - `version` counts the 'edit' messages taken.
type LineFile = {
  language: string;
  lines: string[];
  ends: (LineEnd | null)[];
  todo: number[];
  version: number;
};

// How long `LineColours` colours lines before it lets other work run, in
// milliseconds. In the worker, other work is the next message, so a typed
// character waits at most this long before its line is coloured again. A
// line takes between 0.15 and 0.4 milliseconds, so one run colours a few
// dozen lines.
const LINE_SLICE_MS = 10;

// Colours a file that the user is changing, a line at a time, for the
// source view (through edit-colours.ts).
//
// Why a line can be coloured alone. A grammar reads a file from its first
// line on, and what a line means depends on the lines before it. The
// highlighter keeps what it knows at the end of a line as a "grammar
// state", and it can read any line when it is given the state from the end
// of the line before. The colours of brackets depend on the brackets that
// are open at the start of the line in the same way. This class keeps both
// for the end of every line (`LineEnd`).
//
// What a change costs. A changed line is coloured again from what the line
// before it left. If the changed line leaves the same for the next line as
// it did before the change, no other line is touched. Otherwise the next
// line is coloured again too, and so on, until a line leaves what it left
// before. So a typed letter usually colours one line, and a typed `/*` or
// `{` colours the lines after it as far as their colours change.
//
// A session starts with no line coloured, so all lines are coloured once,
// from the first line on.
//
// The work is done in runs of LINE_SLICE_MS. `later` is asked to call the
// next run, so that messages that arrived meanwhile are taken first. Every
// run sends the lines it coloured to `send`.
export class LineColours {
  private files = new Map<number, LineFile>();
  private running = false;

  constructor(
    private send: (answer: LineAnswer) => void,
    private later: (run: () => void) => void = (run) => setTimeout(run, 0),
  ) {}

  take(message: LineMessage) {
    if (message.kind === 'close') {
      this.files.delete(message.session);
      return;
    }
    if (message.kind === 'open') {
      this.files.set(message.session, {
        language: message.language,
        lines: message.lines,
        ends: message.lines.map(() => null),
        todo: message.lines.length ? [0] : [],
        version: 0,
      });
    } else {
      const file = this.files.get(message.session);
      if (!file) return;
      const { at, removed, added } = message;
      // What the line in front of the first line below the change left
      // for it. The last added line takes it as what it left before, so
      // that no line below is coloured again when it leaves the same.
      const left = at + removed > 0 ? file.ends[at + removed - 1] : null;
      replaceItems(file.lines, at, removed, added);
      replaceItems(
        file.ends,
        at,
        removed,
        added.map((_, i) => (i === added.length - 1 ? left : null)),
      );
      // A line below the change has a new position. A line that was
      // removed is no longer to do.
      const moved = added.length - removed;
      const todo = new Set<number>();
      for (const line of file.todo)
        if (line < at) todo.add(line);
        else if (line >= at + removed) todo.add(line + moved);
      // The first line the change left, or the line after the removed
      // ones, is coloured again.
      if (at < file.lines.length) todo.add(at);
      file.todo = [...todo].sort((a, b) => a - b);
      file.version++;
    }
    this.start();
  }

  private start() {
    if (this.running) return;
    this.running = true;
    void this.run();
  }

  // One run: colours lines of the first file that has lines to do, for
  // LINE_SLICE_MS, and asks for the next run when lines are left.
  private async run() {
    const found = [...this.files].find(([, file]) => file.todo.length);
    if (!found) {
      this.running = false;
      return;
    }
    const [session, file] = found;
    let ready: HighlighterCore;
    let name: string;
    try {
      [ready, name] = await highlighterFor(file.language);
    } catch {
      // Without a grammar the lines keep the colours they have.
      file.todo = [];
      return void this.later(() => this.run());
    }
    // Messages may have been taken while the grammar was loaded.
    if (this.files.get(session) !== file)
      return void this.later(() => this.run());
    const until = performance.now() + LINE_SLICE_MS;
    // The lines coloured in this run that follow each other, from `from`.
    let from = -1;
    let html: string[] = [];
    const flush = () => {
      if (html.length)
        this.send({ session, version: file.version, at: from, html });
      html = [];
    };
    while (file.todo.length && performance.now() < until) {
      const at = file.todo.shift()!;
      const before = at > 0 ? file.ends[at - 1] : null;
      let end: LineEnd;
      let line: string;
      try {
        const tokens = ready.codeToTokensBase(file.lines[at], {
          lang: name,
          theme: CODE_THEME.name,
          grammarState: before?.state,
          tokenizeMaxLineLength: COLOUR_LINE_LIMIT,
        });
        const open = before ? before.open.slice() : [];
        line = lineToHtml(tokens[0] ?? [], open);
        end = {
          state: ready.getLastGrammarState(tokens),
          // Most lines leave the brackets open that were open before
          // them. Such a line shares the list of the line before.
          open: before && sameOpen(before.open, open) ? before.open : open,
        };
      } catch {
        file.todo = [];
        break;
      }
      const old = file.ends[at];
      file.ends[at] = end;
      if (at !== from + html.length) {
        flush();
        from = at;
      }
      html.push(line);
      const same =
        !!old &&
        sameOpen(old.open, end.open) &&
        sameState(old.state, end.state);
      if (!same && at + 1 < file.lines.length && file.todo[0] !== at + 1)
        file.todo.unshift(at + 1);
    }
    flush();
    this.later(() => this.run());
  }
}

// True when two lists of open brackets hold the same brackets.
function sameOpen(a: OpenBrackets, b: OpenBrackets): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// True when a line that starts in grammar state `a` is read as a line that
// starts in grammar state `b`.
function sameState(
  a: GrammarState | undefined,
  b: GrammarState | undefined,
): boolean {
  const [one, two] = [
    a?.getInternalStack(CODE_THEME.name),
    b?.getInternalStack(CODE_THEME.name),
  ];
  if (!one || !two) return one === two;
  return (one as { equals(other: unknown): boolean }).equals(two);
}
