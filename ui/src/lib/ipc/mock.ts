// An in-memory Api for running the interface in a plain browser, without the
// desktop app. `npm run dev` opened in a browser uses it, and so do the
// end-to-end tests. It holds one small made-up workspace.

import stepthroughVisual from '../../../../runtime/reference/stepthrough/visual.json';
import lanesView from '../../../../runtime/reference/views/lanes/view.json';
import mapView from '../../../../runtime/reference/views/map/view.json';
import schemaView from '../../../../runtime/reference/views/schema/view.json';
import structureView from '../../../../runtime/reference/views/structure/view.json';
import { reanchored } from '../bookmarks';
import { FIND_LIMIT, findMatches } from '../find';
import { linesOf } from '../highlight-core';
import { globList } from '../search';
import { jsPattern, logsMock, parseSyntax } from './mock-logs';
import { tableMock } from './mock-table';
import { formatMock } from './mock-format';
import { lspMock } from './mock-lsp';
import { terminalMock } from './mock-terminal';
import type {
  AgentInfo,
  Api,
  ApiProvider,
  AppError,
  ArtifactDetail,
  ArtifactSummary,
  ChangeHit,
  ChangeHits,
  AskEvent,
  AskRequest,
  Changes,
  Chapter,
  ChunkMatches,
  CommandEnded,
  CommandStatus,
  FileChanged,
  FileChunk,
  FileContent,
  FileInfo,
  FileKind,
  FindSummary,
  FollowedLines,
  RemoteQuestion,
  RemoteStatus,
  WorkspaceInfo,
  GitBranch,
  GitChange,
  GitChangedFile,
  GitEntry,
  GitHunk,
  GitLogEntry,
  GitSide,
  GitStatus,
  GitWords,
  JobEvent,
  Join,
  LinesInfo,
  NavKind,
  NavLookup,
  NavReference,
  NavSpan,
  NavTarget,
  Outline,
  Part,
  Port,
  Relocated,
  Scope,
  ScopeCandidates,
  Settings,
  StoreStatus,
  SyntaxDraft,
  TextHit,
  Thread,
  TreeEntry,
  ValidateRequest,
  ValidationReport,
  ViewSuggestion,
  WorkspaceSession,
} from './types';

const GO_HANDLER = `package orders

import (
	"context"
	"errors"
)

// maxBatch is the most orders one flush may carry.
const maxBatch = 50

var ErrQueueFull = errors.New("orders: queue full")

type Handler struct {
	queue   []Order
	limiter *Limiter
	store   Store
}

// Submit validates an order and queues it. It flushes when the batch is full.
func (h *Handler) Submit(ctx context.Context, o Order) error {
	if err := o.Validate(); err != nil {
		return err
	}
	if !h.limiter.Allow(o.Customer) {
		return ErrQueueFull
	}
	h.queue = append(h.queue, o)
	if len(h.queue) >= maxBatch {
		return h.Flush(ctx)
	}
	return nil
}

func (h *Handler) Flush(ctx context.Context) error {
	batch := h.queue
	h.queue = nil
	return h.store.WriteBatch(ctx, batch)
}
`;

// The files of the mock workspace that its ignore file leaves out. The tree
// lists them only when it asks for ignored entries. They are in no other
// list. `debug.log` is a long log file, which the end-to-end test opens to
// see that the source view shows a file of many lines.
const IGNORED_FILES: Record<string, string> = {
  'bin/shop': '',
  'debug.log': '',
};
// How many lines the mock's `debug.log` has. At 20 pixels a line that is
// more than the tallest page a browser scrolls, so the test also covers a
// file whose scroll bar stands for more pixels than it has.
const LOG_LINES = 2_000_000;
// The text of line `number` of `debug.log`, counted from 1. Every 1000th
// line reports an error.
const logLine = (number: number) =>
  number % 1000 === 0
    ? `2026-01-05 10:00:00 ERROR orders batch ${number / 1000} was refused`
    : `2026-01-05 10:00:00 INFO  orders line ${number} accepted`;
// The lines `from` to `to` of `debug.log`, counted from 0 and without `to`,
// as one text. The whole file is never made as one text.
function logText(from: number, to: number) {
  let text = '';
  for (let at = from; at < Math.min(to, LOG_LINES); at++)
    text += logLine(at + 1) + '\n';
  return text;
}
// The text of a file of the mock workspace that can be opened, or null. A
// file of IGNORED_FILES other than `debug.log` cannot be opened.
const mockText = (relPath: string): string | null =>
  relPath === 'debug.log' ? logText(0, 200) : (FILES[relPath] ?? null);
// A file of the mock workspace of more characters than this is a large
// file: `fileRead` gives only its start. It is the 2 MiB of the core.
const MOCK_LARGE_FROM = 2 * 1024 * 1024;
// How many lines a chunk of a mock file has. The core makes chunks of at
// most 2 MiB. The lines of `debug.log` are about 50 characters long, so
// its chunks are about that size.
const MOCK_CHUNK_LINES = 40_000;
// A file of the mock workspace as LargeSourceView.svelte reads it.
//   - `lines` is how many lines it has, and `bytes` its size.
//   - `stamp` stays the same while the file is only added to at its end,
//     and is another text once the file changed in any other way (see
//     `stampOf`). The end-to-end test changes files by writing to FILES.
//   - `text(chunk)` is the text of a chunk.
//   - `bounds(chunk)` is the place in the file at which a chunk starts and
//     the place after its end. The mock counts characters where the core
//     counts bytes. `debug.log` has no places: both are 0.
//   - `matches(chunk, query, matchCase)` are the places `query` stands at
//     in a chunk, at most FIND_LIMIT.
type Chunked = {
  lines: number;
  bytes: number;
  stamp: string;
  text: (chunk: number) => string;
  bounds: (chunk: number) => [number, number];
  matches: (chunk: number, query: string, matchCase: boolean) => NavSpan[];
};
// The lines of the mock file that was read in chunks last, so that its
// text is split into lines once. `starts[k]` is the place in the text at
// which line `k` starts, counted from 0, and the last entry is the length
// of the text.
let splitFile: { text: string; lines: string[]; starts: number[] } | null =
  null;
// For each file that was read in chunks: the text it had then, and the
// number its stamp is made of.
const mockStamps = new Map<string, { text: string; number: number }>();
let lastMockStamp = 0;
// The stamp of the file at `relPath`, whose text is `text`. A file whose
// text starts with the text it had the last time was only added to, and
// keeps its stamp. Any other file gets a new one.
function stampOf(relPath: string, text: string): string {
  const known = mockStamps.get(relPath);
  const number =
    known && text.startsWith(known.text) ? known.number : ++lastMockStamp;
  mockStamps.set(relPath, { text, number });
  return `mock-${number}`;
}
// The file at `relPath` for LargeSourceView.svelte, or null when the mock
// workspace has no such file. `debug.log` is never made as one text.
function chunkedOf(relPath: string): Chunked | null {
  const log = relPath === 'debug.log';
  const text = log ? '' : FILES[relPath];
  if (text == null) return null;
  if (!log && splitFile?.text !== text) {
    const split = linesOf(text);
    const starts = [0];
    for (const line of split)
      starts.push(
        Math.min(text.length, starts[starts.length - 1] + line.length + 1),
      );
    splitFile = { text, lines: split, starts };
  }
  const lines = log ? LOG_LINES : splitFile!.lines.length;
  // The lines of a chunk, without their line feeds.
  const linesOfChunk = (chunk: number) => {
    const from = chunk * MOCK_CHUNK_LINES;
    const to = Math.min(lines, from + MOCK_CHUNK_LINES);
    if (!log) return splitFile!.lines.slice(from, to);
    const made = [];
    for (let at = from; at < to; at++) made.push(logLine(at + 1));
    return made;
  };
  return {
    lines,
    bytes: log ? LOG_LINES * 50 : text.length,
    stamp: log ? 'log' : stampOf(relPath, text),
    text(chunk) {
      const part = linesOfChunk(chunk);
      const last = (chunk + 1) * MOCK_CHUNK_LINES >= lines;
      const feed = part.length && (log || !last || text.endsWith('\n'));
      return part.join('\n') + (feed ? '\n' : '');
    },
    bounds(chunk) {
      if (log) return [0, 0];
      const from = Math.min(lines, chunk * MOCK_CHUNK_LINES);
      const to = Math.min(lines, from + MOCK_CHUNK_LINES);
      return [splitFile!.starts[from], splitFile!.starts[to]];
    },
    matches(chunk, query, matchCase) {
      const from = chunk * MOCK_CHUNK_LINES;
      return findMatches(linesOfChunk(chunk), query, matchCase).map(
        (match) => ({ ...match, line: match.line + from }),
      );
    },
  };
}
// Chunk `chunk` of the mock file at `relPath`, as `fileChunk` answers it.
// With `from` inside the chunk, the text starts at that place.
function chunkPart(relPath: string, chunk: number, from?: number): FileChunk {
  const file = chunkedOf(relPath);
  if (!file) throw fail('not_found', 'Could not read that file.');
  const [start, end] = file.bounds(chunk);
  const part = from != null && from >= start && from <= end && end > 0;
  const whole = file.text(chunk);
  const text = part ? whole.slice(from - start) : whole;
  const first = part ? from : start;
  const feed = text.lastIndexOf('\n');
  return {
    stamp: file.stamp,
    chunk,
    text,
    cut: [],
    start: first,
    end,
    tail: text.endsWith('\n') ? end : feed < 0 ? first : first + feed + 1,
  };
}
// The files `gitCompareBranches` listed last, for `gitChangeSearch`.
let mockCompared: GitChangedFile[] = [];
// The results of the searches of `fileFind`, by the file, its stamp, its
// size and what was searched for.
const mockFinds = new Map<string, FindSummary>();
// How many lines a text has, counted as `linesOf` counts them.
const lineCount = (text: string) =>
  text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
const FILES: Record<string, string> = {
  'README.md':
    '# shop\n\nA made-up workspace for trying the Codjiva interface in a browser.\n',
  'go.mod': 'module example.com/shop\n\ngo 1.23\n',
  'internal/orders/handler.go': GO_HANDLER,
  'internal/orders/handler_test.go':
    'package orders\n\nimport "testing"\n\nfunc TestSubmit(t *testing.T) {}\n',
  'internal/orders/limiter.go':
    'package orders\n\ntype Limiter struct{ perCustomer int }\n\nfunc (l *Limiter) Allow(customer string) bool { return true }\n',
  'internal/orders/store.go':
    'package orders\n\nimport "context"\n\ntype Store interface {\n\tWriteBatch(ctx context.Context, batch []Order) error\n}\n',
  'internal/billing/ledger.py':
    'class Ledger:\n    def insert(self, row):\n        self.rows.append(row)\n',
  'web/src/cart.ts':
    'export function checkout(cart: Cart): Promise<Receipt> {\n  return post("/checkout", cart);\n}\n',
  'web/src/api.ts':
    'export async function post<T>(path: string, body: unknown): Promise<T> {\n  throw new Error("not implemented");\n}\n',
  Makefile: 'build:\n\tgo build ./...\n',
};

const LANGS: Record<string, [string, string]> = {
  go: ['Go', 'go'],
  py: ['Python', 'python'],
  ts: ['TypeScript', 'typescript'],
  md: ['Markdown', 'markdown'],
  h: ['C++', 'cpp'],
  cpp: ['C++', 'cpp'],
  mod: ['Go module', ''],
};
// A PNG picture that is 2 pixels wide and 1 pixel high.
const MOCK_PICTURE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEklEQVR4nGP8z8Dwn4GBgYEJAA4MAgFkU6uKAAAAAElFTkSuQmCC';
const langOf = (name: string): [string | null, string] => {
  if (name === 'Makefile') return ['Makefile', 'makefile'];
  const found = LANGS[name.split('.').pop() ?? ''];
  return found ? [found[0], found[1]] : [null, ''];
};

const fail = (code: string, message: string): AppError => ({ code, message });

const DEFAULT_SETTINGS: Settings = {
  agent: null,
  models: {},
  effort: 'auto',
  apiBaseUrls: {},
  agentPaths: {},
  maxFixIterations: 3,
  remoteKeepHours: 3,
  agentCustomizations: false,
  filmLength: 'standard',
  soundOnByDefault: false,
  basePlaybackSpeed: 0.6,
  externalEditorCommand: 'code -g {file}:{line}',
  maxCompanionFiles: 12,
  companionIgnore: ['vendor/', 'third_party/', 'node_modules/'],
  theme: 'system',
  codeFontSize: 13,
  maxBudgetUsd: null,
  layout: {
    sidebarOpen: true,
    sidebarWidth: 280,
    inspectorOpen: true,
    inspectorWidth: 320,
    dockHeight: null,
    libraryOpen: true,
    libraryHeight: null,
    stepPanelHeight: null,
    sourcePanelWidth: 380,
    sourceSplit: 40,
    sourceSwapped: false,
    sourceOutline: false,
    diffSplit: false,
    diffWholeFile: false,
    diffIgnoreWhitespace: false,
    diffWords: true,
    showWhitespace: false,
    showLineEndings: false,
    wrapLogLines: false,
  },
  checkForUpdates: true,
  vimKeys: false,
  showIgnoredFiles: false,
  diffScrollAsOne: true,
  diffColours: 'red-green',
  lineEnding: 'git',
  detectIndent: true,
  indentWith: 'spaces',
  tabSize: 4,
  trimTrailingWhitespace: false,
  marginColumn: 0,
  formatOnSave: [],
  formatters: {},
};

// A small stand-in for the desktop app's pattern matching. It knows the three
// forms the interface itself writes and the usual hand-written ones: a pattern
// that ends with a slash is a folder, a pattern that starts with a slash or has
// a slash inside is tied to the workspace root, and `*` stands for any
// characters within one name.
function ignoreMatches(patterns: string[], path: string): boolean {
  const escape = (text: string) =>
    text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return patterns.some((raw) => {
    const pattern = raw.trim();
    if (!pattern || pattern.startsWith('#')) return false;
    const folder = pattern.endsWith('/');
    const body = pattern.replace(/^\/|\/$/g, '');
    const rooted = pattern.startsWith('/') || body.includes('/');
    return new RegExp(
      `${rooted ? '^' : '(^|/)'}${escape(body)}${folder ? '/' : '(/|$)'}`,
    ).test(path);
  });
}

// The API providers of the mock, with the same rules as the real app for what
// each one needs.
const PROVIDERS: Pick<
  ApiProvider,
  'id' | 'name' | 'envVars' | 'defaultModel' | 'defaultBaseUrl' | 'keyOptional'
>[] = [
  {
    id: 'api-anthropic',
    name: 'Anthropic API',
    envVars: ['ANTHROPIC_API_KEY'],
    defaultModel: 'claude-opus-5-5',
    defaultBaseUrl: 'https://api.anthropic.com',
    keyOptional: false,
  },
  {
    id: 'api-openai',
    name: 'OpenAI API',
    envVars: ['OPENAI_API_KEY'],
    defaultModel: null,
    defaultBaseUrl: 'https://api.openai.com/v1',
    keyOptional: false,
  },
  {
    id: 'api-google',
    name: 'Google Gemini API',
    envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    defaultModel: null,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    keyOptional: false,
  },
  {
    id: 'api-compatible',
    name: 'OpenAI-compatible endpoint',
    envVars: [],
    defaultModel: null,
    defaultBaseUrl: null,
    keyOptional: true,
  },
];
// Keys typed into the mock's Settings. They live only in this page.
const savedKeys = new Map<string, string>();
function providerStatus(spec: (typeof PROVIDERS)[number]): ApiProvider {
  const model = settings.models[spec.id]?.trim() || spec.defaultModel;
  const baseUrl = settings.apiBaseUrls[spec.id]?.trim() || spec.defaultBaseUrl;
  const keySource = savedKeys.has(spec.id) ? ('saved' as const) : null;
  let note = '';
  if (!baseUrl) note = "Enter the endpoint's address in Settings.";
  else if (!keySource && !spec.keyOptional)
    note = `Add an API key in Settings, or set ${spec.envVars[0]} before starting the app.`;
  else if (!model) note = 'Choose a model in Settings.';
  return { ...spec, keySource, model, baseUrl, ok: note === '', note };
}

// The artifacts the made-up workspace has. A mock job adds to this list.
let artifacts: ArtifactSummary[] = [];
// What a mock job recorded about a version besides its summary, by "<artifact
// id>/<version>".
const extras = new Map<
  string,
  {
    feedback?: string;
    chapters?: Chapter[];
    durationSec?: number;
    companions?: { path: string; why: string }[];
    form?: 'visual' | 'film';
    parts?: Part[];
    joins?: Join[];
    scope?: Scope;
    // The runtime the version was built with. A version without it was
    // built with the runtime `mockDetail` names.
    runtimeVersion?: string;
  }
>();

// The discussions of the made-up workspace, the one that was added to last
// first. A mock question adds to this list.
let threads: Thread[] = [];

// Gives the artifacts and the discussions that name the file or folder
// `from`, or something inside it, the path under `to`, and returns how many
// of each that were. The app also gives such an artifact another id. The
// mock leaves the ids as they are.
function mockRelocate(from: string, to: string): Relocated {
  const names = (path: string) => path === from || path.startsWith(from + '/');
  const now = (path: string) => {
    if (!names(path)) return path;
    return to + path.slice(from.length);
  };
  let moved = 0;
  artifacts = artifacts.map((artifact) => {
    const scoped = artifact.scope != null && names(artifact.scope.path);
    const named =
      scoped || artifact.subject.some(names) || artifact.sources.some(names);
    if (!named) return artifact;
    moved++;
    const after = {
      ...artifact,
      subject: artifact.subject.map(now),
      sources: artifact.sources.map(now),
      staleSources: artifact.staleSources.map(now),
    };
    if (artifact.scope)
      after.scope = { ...artifact.scope, path: now(artifact.scope.path) };
    return after;
  });
  let talked = 0;
  threads = threads.map((thread) => {
    const scoped = thread.scope != null && names(thread.scope.path);
    if (!scoped && !names(thread.path)) return thread;
    talked++;
    const after = { ...thread, path: now(thread.path) };
    if (thread.scope)
      after.scope = { ...thread.scope, path: now(thread.scope.path) };
    return after;
  });
  return { artifacts: moved, threads: talked, ids: {}, kept: [] };
}
let mockAsksStarted = 0;

// The scope for lines `start` to `end` of the file at `path`, with the
// definition `symbol` when it is anchored to one. The id is made from the
// name or the lines alone, so the same selection always gives the same scope.
function mockScope(
  path: string,
  start: number,
  end: number,
  symbol?: string,
): Scope {
  return {
    id: symbol
      ? symbol.replace(/[^a-z0-9]+/gi, '_').toLowerCase()
      : `l${start}_${end}`,
    path,
    symbol,
    startLine: start,
    endLine: end,
    textHash: 'sha256:mock',
  };
}

// The definitions of the file at `path` that have a body, each with its name
// and its first and last line, counted from 1. A definition starts at a line
// that begins with `func` or `type` and ends at the next line that is a
// closing brace alone, which is how the made-up files are written.
function mockExtents(path: string) {
  const lines = (FILES[path] ?? '').split('\n');
  const found: { name: string; first: number; last: number }[] = [];
  lines.forEach((text, row) => {
    const head = text.match(
      /^(?:func\s*(?:\(\w+\s+\*?(\w+)\)\s*)?|type\s+)(\w+)/,
    );
    if (!head) return;
    const close = lines.findIndex((line, at) => at >= row && line === '}');
    if (close < 0) return;
    found.push({
      name: head[1] ? `${head[1]}.${head[2]}` : head[2],
      first: row + 1,
      last: close + 1,
    });
  });
  return found;
}

// The ports a mock artifact records, by the name of its file. The handler sends
// batches to the store, so the two can be joined into a pipeline.
function mockPorts(subject: string): Port[] {
  const port = (
    id: string,
    symbol: string,
    line: number,
    carries: string,
  ): Port => ({
    id,
    dir: id.startsWith('in:') ? 'in' : 'out',
    symbol,
    ref: `${subject}:${line}`,
    carries,
    kind: 'call',
    anchor: null,
  });
  if (subject.endsWith('handler.go'))
    return [
      port('in:Handler.Submit', 'Submit(o Order)', 20, 'one order'),
      port('out:Store.WriteBatch', 'Store.WriteBatch', 30, 'a batch of orders'),
    ];
  if (subject.endsWith('store.go'))
    return [
      port(
        'in:Store.WriteBatch',
        'WriteBatch(orders []Order)',
        5,
        'a batch of orders',
      ),
    ];
  return [];
}

// The outline a mock Animate job reports.
const MOCK_OUTLINE: Outline = {
  schemaVersion: 1,
  title: 'How an order moves through the handler',
  chapters: [
    {
      id: 'overview',
      title: 'The assembly line',
      summary: 'One order runs the whole path, from Submit to the store.',
      beats: [{ what: 'an order enters' }],
    },
    {
      id: 'queue',
      title: '2 · Queueing',
      summary: 'Orders wait in the queue until a batch is full.',
      beats: [{ what: 'the queue fills' }],
    },
    {
      id: 'flush',
      title: '3 · Flush',
      summary: 'A full batch is written to the store in one call.',
      beats: [{ what: 'the batch leaves' }],
    },
  ],
};
const validateListeners = new Set<(request: ValidateRequest) => void>();
// Self-tests the mock has asked the window to run, by token.
const pendingValidations = new Map<
  string,
  (report: ValidationReport) => void
>();
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// The visual.json of the reference step-through, which every mock
// step-through shows.
const STEPTHROUGH_DEFINITION =
  stepthroughVisual as unknown as ArtifactDetail['definition'];

// The view.json of each reference view, which a mock view of that name
// shows.
const VIEW_DEFINITIONS: Record<string, ArtifactDetail['definition']> = {
  schema: schemaView as unknown as ArtifactDetail['definition'],
  lanes: lanesView as unknown as ArtifactDetail['definition'],
  structure: structureView as unknown as ArtifactDetail['definition'],
  map: mapView as unknown as ArtifactDetail['definition'],
};

const mockDetail = (
  summary: ArtifactSummary,
  version: number,
): ArtifactDetail => ({
  manifest: {
    artifactId: summary.id,
    version,
    kind: summary.kind,
    title: summary.title,
    subject: summary.subject,
    companions: [
      { path: 'internal/orders/store.go', why: 'receives the flushed batch' },
    ],
    sources: Object.fromEntries(
      summary.sources.map((path) => [path, 'sha256:mock']),
    ),
    instructions:
      summary.versions.find((v) => v.version === version)?.instructions ?? '',
    agent: {
      kind: 'mock',
      version: null,
      model: 'mock-model',
      sessionId: null,
    },
    promptVersion: '1.0.0',
    // The runtime a version was built with, unless its job recorded another
    // one in `extras`, which is spread over this object below.
    runtimeVersion: '1.5.0',
    validation: { passed: true, iterations: 1, errors: 0, warnings: 1 },
    createdAt:
      summary.versions.find((v) => v.version === version)?.createdAt ?? '',
    costUsd: 0.42,
    ...Object.fromEntries(
      Object.entries(extras.get(`${summary.id}/${version}`) ?? {}).filter(
        ([, value]) => value !== undefined,
      ),
    ),
  },
  // A mock step-through shows the reference step-through, so its definition
  // is that step-through's visual.json, with the detail of every state. A
  // mock view has the view.json of the reference view of its name.
  definition:
    summary.kind === 'stepthrough'
      ? STEPTHROUGH_DEFINITION
      : (VIEW_DEFINITIONS[summary.kind] ?? mockDefinition(summary)),
  model: {
    unit: { primary: 'order' },
    modes: [
      {
        name: 'batching',
        trigger: 'len(queue) >= maxBatch',
        ref: 'internal/orders/handler.go:28',
      },
    ],
    limits: [
      {
        name: 'maxBatch',
        scope: 'per handler',
        effect: 'flush the queue',
        ref: 'internal/orders/handler.go:9',
      },
    ],
    omitted: [{ what: 'logging', why: 'not part of the flow' }],
  },
  validation: {
    ok: true,
    issues: [
      {
        check: 'packet-size',
        severity: 'warning',
        message: 'Packets of kind "tally" are drawn at different sizes.',
      },
    ],
  },
  bytes: 212_000,
});

// The definition of every mock artifact that is not a step-through: two nodes
// of the reference visual, and the chapters of the reference film.
const mockDefinition = (
  summary: ArtifactSummary,
): ArtifactDetail['definition'] => ({
  title: summary.title,
  layers: { data: [], control: [], errors: [], labels: [] },
  nodes: [
    {
      id: 'submit',
      label: 'Submit()',
      role: 'Entry point. Refuses, de-duplicates and asks the limiter about each order',
      refs: [{ path: 'internal/orders/handler.go', line: 20, end: 26 }],
      select: ['submit'],
      inputs: ['o: the order', 'h.mode: the load mode'],
      outputs: ['Outcome: what was done with the order'],
      transitions: [
        { when: 'the order is valid', to: 'flush' },
        { when: 'h.mode is ModeStopped', to: 'the caller, with ErrOverloaded' },
      ],
      edgeCases: [
        {
          text: "An order with a repeated ID is counted as a duplicate before the limiter is asked, so it does not use up the customer's rate.",
          example: 'two orders with the ID 7',
          refs: [{ path: 'internal/orders/handler.go', line: 22 }],
        },
      ],
    },
    {
      id: 'flush',
      label: 'flushLocked()',
      role: 'Writes the batch to the Store, and keeps it in memory if the write fails',
      refs: [
        { path: 'internal/orders/handler.go', line: 34 },
        { path: 'internal/orders/store.go', line: 5 },
      ],
      rationale: {
        text: 'After a failed write the batch stays in memory, so the next flush writes it again and no order is lost. See `flushLocked`.',
        basis: 'stated',
        refs: [{ path: 'internal/orders/handler.go', line: 33 }],
      },
      select: ['flush'],
    },
  ],
  // The chapters of the reference film, which the mock shows for every
  // film, with the two rationales the inspector lists for it.
  scenes: [
    { id: 'overview', title: 'How an order moves', bubbles: [] },
    {
      id: 'routing',
      title: '2 · Routing',
      bubbles: [
        {
          kicker: 'ROUTING · PRIORITY',
          html: 'A priority order is written at once.',
          rationale: {
            text: 'A priority order whose write fails is taken out of `seen` again, so the client may submit the same order once more.',
            basis: 'inferred',
            refs: [{ path: 'internal/orders/handler.go', line: 20 }],
          },
        },
      ],
    },
    { id: 'budget', title: '3 · The budget', bubbles: [] },
    {
      id: 'flush',
      title: '4 · The flush',
      bubbles: [
        {
          kicker: 'FLUSH · flushLocked()',
          html: 'The tick writes the whole batch.',
          rationale: {
            text: 'After a failed write the batch stays in memory, so the next flush writes it again and no order is lost.',
            basis: 'stated',
            refs: [{ path: 'internal/orders/handler.go', line: 33 }],
          },
        },
      ],
    },
  ],
});

let settings: Settings = { ...DEFAULT_SETTINGS };
let store: StoreStatus = {
  git: 'not_ignored',
  gitignoreChoice: null,
  askAboutGitignore: true,
};
let opened = false;
// The path of the open workspace, and what was open in each workspace when it
// was last used, by that path. Both last until the page is loaded again.
let openedRoot = '';
const sessions = new Map<string, WorkspaceSession>();
const fsListeners = new Set<(changes: Changes) => void>();
// How many calls of `artifactList` have not answered yet.
let mockListsUnderWay = 0;
// The source files of each mock artifact that `__mockEditFile` changed
// after the artifact's current version was made, by the artifact's id.
// `artifactCheck` reads them to say whether the artifact is stale.
const mockEdited = new Map<string, Set<string>>();
// The handlers of `onFileChanged`, the files the interface said are logs
// (`logFilesSet`), and the files it follows (`fileWatch`).
const fileListeners = new Set<(changed: FileChanged) => void>();
// The handlers of `onSyntaxChanged`, and the log commands of the mock
// (see mock-logs.ts).
const syntaxListeners = new Set<() => void>();
// A mock file for the filter and the table of the log view: its stamp
// and its lines. `debug.log` is never made as one text, so it has none.
function logFile(relPath: string) {
  const text = relPath === 'debug.log' ? undefined : FILES[relPath];
  if (text == null) return null;
  return {
    stamp: stampOf(relPath, text),
    lines: text === '' ? [] : linesOf(text),
  };
}
const logs = logsMock({
  chunk: chunkPart,
  file: logFile,
  lines: (relPath) => {
    const text = relPath === 'debug.log' ? undefined : FILES[relPath];
    return text ? linesOf(text) : [];
  },
  fullPath: (relPath) => `/mock/shop/${relPath}`,
  changed: () => syntaxListeners.forEach((handler) => handler()),
});
let mockLogFiles = new Set<string>();
// The mock commands whose output the log view follows, by the path of
// their file, and the handlers of `onLogCommandEnded`.
const mockCommands = new Map<string, CommandStatus>();
const commandListeners = new Set<(ended: CommandEnded) => void>();
let mockCommandsStarted = 0;
// The syntax the mock agent writes for every log (see `syntaxGenerate`).
const MOCK_SYNTAX = `name = "Agent log"
start = '^\\d{4}-'

[[rule]]
name = "error"
match = '\\bERROR\\b'
paint = "line"
style = "error"

[[rule]]
name = "request"
match = 'req=(?P<id>[0-9a-f]+)'
paint = "id"
style = "purple"

[record]
kind = "regex"
pattern = '^(?P<time>\\S+ \\S+) (?P<level>\\w+)\\s+(?P<message>.*)$'
`;
// What the mock agent does for `syntaxGenerate` and `syntaxRefine`: it
// waits a moment, and answers `text` as the syntax it wrote. The numbers
// of the answer are counted from `lines`, the lines of the log.
//   - With `window.__mockSyntaxPoor` set, the answer says that one
//     thing does not fit and that the agent was sent back once.
//   - With `window.__mockSyntaxSlow` set, the agent takes ten seconds,
//     so that the end-to-end test can cancel it.
// `window.__mockSyntaxAsks` counts the calls.
async function mockAgentWrites(
  text: string,
  lines: string[],
  askId: string,
  onEvent: (event: AskEvent) => void,
): Promise<SyntaxDraft> {
  (window as any).__mockSyntaxAsks =
    ((window as any).__mockSyntaxAsks ?? 0) + 1;
  let cancelled = false;
  cancelledJobs.set(askId, () => {
    cancelled = true;
  });
  onEvent({ type: 'started', agent: 'Mock Agent', continues: false });
  const steps = (window as any).__mockSyntaxSlow ? 100 : 2;
  for (let step = 0; step < steps && !cancelled; step++) await sleep(100);
  cancelledJobs.delete(askId);
  if (cancelled) throw fail('cancelled', 'Writing the syntax was cancelled.');
  const poor = !!(window as any).__mockSyntaxPoor;
  if (poor)
    onEvent({
      type: 'notice',
      text:
        'The syntax does not fit the log yet, so the agent is asked to ' +
        'put it right.',
    });
  onEvent({ type: 'text', text });
  const syntax = parseSyntax(text);
  const entries = lines.filter(
    (line) => !syntax.start || syntax.start.test(line),
  );
  const { source, flags } = jsPattern(String(syntax.record?.pattern ?? ''));
  const record = new RegExp(source, flags.replace(/[dg]/g, ''));
  // A rule has the flag `g`, so it is searched from the start of each
  // line.
  const matches = (pattern: RegExp, line: string) => {
    pattern.lastIndex = 0;
    return pattern.test(line);
  };
  return {
    text,
    name: syntax.name,
    paints: syntax.paints,
    problems: poor
      ? [`The rule "panic" matches none of ${lines.length} lines.`]
      : [],
    tried: lines.length,
    coloured: lines.filter((line) =>
      syntax.rules.some((rule) => matches(rule.pattern, line)),
    ).length,
    entries: entries.length,
    divided: syntax.record
      ? entries.filter((line) => record.test(line)).length
      : 0,
    corrected: poor,
  };
}
const mockFollowed = new Set<string>();
// How to stop each running mock job, by job id.
const cancelledJobs = new Map<string, () => void>();
// How many mock jobs have been started. The count is part of each job's id, so
// that two jobs started in the same millisecond get different ids.
let mockJobsStarted = 0;

// Code navigation over the made-up workspace. It stands in for the core's
// navigation and is much simpler: a definition is a name after a keyword
// such as `func`, `type` or `class`, a use is the same word anywhere in a
// file with the same ending, and nothing is known about scopes. That is
// enough for the interface's own behaviour to be tried and tested.
const KEYWORD = 'func(?:\\s*\\([^)]*\\))?|type|class|def|function|const|var';
const DEFINED = new RegExp(`\\b(${KEYWORD})\\s+([A-Za-z_]\\w*)`, 'g');
const KINDS: Record<string, NavKind> = {
  type: 'struct',
  class: 'class',
  const: 'constant',
  var: 'variable',
};
const endingOf = (path: string) => path.split('.').pop() ?? '';
// The endings of the files that have an outline in the mock workspace.
const OUTLINED = new Set(['go', 'py', 'ts', 'js', 'rs', 'c', 'h', 'cpp']);
// What the stand-in agent answers when it is asked which kind of artifact
// suits a file: an order of the six kinds that depends only on the file's
// ending, so that a test knows it. `suggestions` holds the answers given so
// far, by path.
const SUGGESTED: Record<string, FileKind[]> = {
  go: ['visual', 'film', 'lanes', 'stepthrough', 'schema', 'structure'],
  py: ['schema', 'visual', 'structure', 'film', 'lanes', 'stepthrough'],
  ts: ['lanes', 'visual', 'film', 'schema', 'stepthrough', 'structure'],
};
const suggestions = new Map<string, ViewSuggestion>();
// The text of the file at `path` as lines.
const fileLines = (path: string) => (FILES[path] ?? '').split('\n');

// A regular expression that matches the paths that one glob pattern of a
// search matches. It follows the rules of `file_filter` in `search.rs` of
// the crate codjiva-nav, which the desktop app uses.
//   - `*` and `?` stand for characters inside one name of the path.
//   - `**` stands for any number of folders.
//   - `{go,rs}` stands for `go` or `rs`, and `[abc]` for one of `a`, `b`
//     and `c`.
//   - The pattern matches at any depth, unless it starts with `./` or `/`.
//   - A pattern that matches a folder matches every file below it.
//   - Capital and small letters count as the same.
// Throws the error `bad_glob` when braces or brackets are not closed.
function globRegExp(pattern: string): RegExp {
  const bad = (reason: string) =>
    fail(
      'bad_glob',
      `The file pattern "${pattern}" cannot be read: ${reason}.`,
    );
  const fromRoot = /^\.?\//.test(pattern);
  const named = pattern.replace(/^\.?\//, '').replace(/\/+$/, '');
  let source = '';
  let open = 0;
  for (let at = 0; at < named.length; at++) {
    const character = named[at];
    if (named.startsWith('**/', at)) {
      source += '(?:.*/)?';
      at += 2;
    } else if (named.startsWith('**', at)) {
      source += '.*';
      at += 1;
    } else if (character === '*') source += '[^/]*';
    else if (character === '?') source += '[^/]';
    else if (character === '{') {
      source += '(?:';
      open++;
    } else if (character === '}') {
      if (!open) throw bad('unopened alternate group');
      source += ')';
      open--;
    } else if (character === ',' && open) source += '|';
    else if (character === '[') {
      const end = named.indexOf(']', at + 1);
      if (end < 0) throw bad('unclosed character class');
      const inside = named.slice(at + 1, end).replace(/[\\[]/g, '\\$&');
      source += `[${inside.replace(/^!/, '^')}]`;
      at = end;
    } else source += character.replace(/[.+^$()|\\\]]/g, '\\$&');
  }
  if (open) throw bad('unclosed alternate group');
  // A pattern with nothing after `./` is the root, which every path is in.
  if (!named) return /^/;
  return new RegExp(`^${fromRoot ? '' : '(?:.*/)?'}${source}(?:/.*)?$`, 'i');
}
// Every definition named `name` in files with the same ending as `from`,
// those of `from` itself first. With `name` null, every definition there is.
function definitionsIn(from: string, name: string | null): NavTarget[] {
  const found: NavTarget[] = [];
  for (const path of Object.keys(FILES)) {
    if (name !== null && endingOf(path) !== endingOf(from)) continue;
    fileLines(path).forEach((text, row) => {
      for (const match of text.matchAll(DEFINED)) {
        if (name !== null && match[2] !== name) continue;
        const column = match.index + match[0].length - match[2].length;
        found.push({
          path,
          line: row + 1,
          column,
          endColumn: column + match[2].length,
          kind:
            KINDS[match[1]] ?? (match[1].includes('(') ? 'method' : 'function'),
          container: null,
          declaration: false,
          group: path === from ? 'file' : 'folder',
          text,
        });
      }
    });
  }
  return found.sort(
    (a, b) => Number(a.path !== from) - Number(b.path !== from),
  );
}
// Every place where `name` stands as a whole word in the file at `path`.
function usesIn(path: string, name: string): NavReference[] {
  const word = new RegExp(`(?<![\\w$])${name}(?![\\w$])`, 'g');
  return fileLines(path).flatMap((text, row) =>
    Array.from(text.matchAll(word), (match) => ({
      path,
      line: row + 1,
      column: match.index,
      endColumn: match.index + name.length,
      role: 'use' as const,
      text,
    })),
  );
}
// The word at a place of a file, with its columns, or null.
function wordIn(path: string, line: number, column: number) {
  const text = fileLines(path)[line - 1] ?? '';
  let start = column;
  let end = column;
  while (start > 0 && /\w/.test(text[start - 1])) start--;
  while (end < text.length && /\w/.test(text[end])) end++;
  return start === end || /\d/.test(text[start])
    ? null
    : { name: text.slice(start, end), column: start, endColumn: end };
}

// The history of a file of the mock workspace: its commits, newest first,
// each with the text the file had after it, and whether the file has
// changes that are not committed.
//
// The end-to-end test gives a file a history by putting it in
// `window.__mockGitHistory` under the path of the file. Every other file
// has one commit, which created it with the text it has now.
type MockHistory = {
  pending: boolean;
  commits: {
    commit: string;
    author: string;
    time: number;
    summary: string;
    text: string;
  }[];
};
function mockHistoryOf(path: string): MockHistory {
  const given = (window as any).__mockGitHistory?.[path];
  if (given) return given;
  return {
    pending: false,
    commits: [
      {
        commit: '9dbe5110c0ffee00000000000000000000000001',
        author: 'Ada Writer',
        time: Math.floor(Date.now() / 1000) - 8 * 86_400,
        summary: 'Add ' + path.split('/').pop(),
        text: FILES[path] ?? '',
      },
    ],
  };
}

// The start of the code a new discussion is about, as the desktop app
// keeps it with the discussion: at most 1,000 characters of the selected
// lines, or of the file for a discussion about a whole file. A discussion
// about a visual or about a change has none.
function mockExcerpt(request: AskRequest): string | undefined {
  const scope = request.scope;
  if (scope) {
    const lines = (FILES[scope.path] ?? '').split('\n');
    const code = lines.slice(scope.startLine - 1, scope.endLine).join('\n');
    return code.slice(0, 1000);
  }
  if (request.file) return (FILES[request.path] ?? '').slice(0, 1000);
  return undefined;
}

// A commit of the mock workspace that the end-to-end test describes file by
// file, by putting it in `window.__mockGitCommits` under its full hash.
// Each file has the text it had before the commit, `oldText`, and the text
// it had after it, `newText`. A file the commit added has no `oldText`, and
// a file it deleted has no `newText`.
type MockCommit = {
  author: string;
  time: number;
  summary: string;
  body: string;
  files: {
    path: string;
    from?: string;
    status: GitStatus;
    oldText?: string;
    newText?: string;
  }[];
};
const mockCommitOf = (hash: string): MockCommit | undefined =>
  (window as any).__mockGitCommits?.[hash];

// The entry of a list of changed files for the file at `path` of the mock
// workspace.
function mockChangedFile(
  path: string,
  status: GitStatus,
  old: GitSide | null,
  next: GitSide | null,
  from: string | null = null,
): GitChangedFile {
  return {
    path,
    from,
    status,
    old,
    new: next,
    file: path in FILES ? path : null,
    highlighter: langOf(path.split('/').pop()!)[1],
  };
}

// A branch of the mock workspace.
//   - `name` is the name the interface shows, such as `main` or
//     `origin/main`, and `remote` is true for a remote-tracking branch.
//   - `commit`, `time`, `author` and `summary` describe its newest commit.
//   - `files` holds the files the branch has otherwise than the mock
//     workspace has them, by path: the text the file has on the branch, or
//     null for a file the branch does not have. Every file that is not in
//     `files` is on the branch as it is in the mock workspace.
//   - `split` describes the commit at which the branch parted from every
//     other branch: its hash, and its files in the form of `files`. A
//     branch without `split` parted at the newest commit of the branch it
//     is compared with.
type MockBranch = {
  name: string;
  remote?: boolean;
  commit: string;
  time: number;
  author: string;
  summary: string;
  files?: Record<string, string | null>;
  split?: { commit: string; files: Record<string, string | null> };
};

// The branches of the mock workspace, in the order `gitBranches` lists
// them. The end-to-end test gives the workspace other branches by putting
// them in `window.__mockBranches`. Otherwise there are three.
//   - `main` has the files of the mock workspace.
//   - `batch-limit` changes one file, adds one and does not have one.
//   - `origin/main` is at the commit of `main`.
function mockBranches(): MockBranch[] {
  const given: MockBranch[] | undefined = (window as any).__mockBranches;
  if (given) return given;
  const now = Math.floor(Date.now() / 1000);
  const main = {
    commit: 'ba5e' + '0'.repeat(35) + '1',
    time: now - 2 * 86_400,
    author: 'Ada Writer',
    summary: 'Refuse an order when the batch is full',
  };
  return [
    { name: 'main', ...main },
    {
      name: 'batch-limit',
      commit: 'ba5e' + '0'.repeat(35) + '2',
      time: now - 3600,
      author: 'Ben Reader',
      summary: 'Limit the orders of one customer',
      files: {
        'internal/orders/limiter.go': (
          FILES['internal/orders/limiter.go'] ?? ''
        ).replace('return true', 'return l.perCustomer > 0'),
        'internal/orders/quota.go':
          'package orders\n\nconst DefaultQuota = 20\n',
        Makefile: null,
      },
    },
    { name: 'origin/main', remote: true, ...main },
  ];
}

// The full name git has for the mock branch `branch`.
const mockRefname = (branch: MockBranch) =>
  (branch.remote ? 'refs/remotes/' : 'refs/heads/') + branch.name;

// The text the file at `path` has on the mock branch `branch`, or null
// when the branch does not have the file.
function mockBranchText(branch: MockBranch, path: string): string | null {
  if (branch.files && path in branch.files) return branch.files[path];
  return FILES[path] ?? null;
}

// The text the file at `path` had at the commit at which the mock branch
// `branch` parted from the others (`MockBranch.split`), or null when that
// commit did not have the file. The branch must have a `split`.
function mockSplitText(branch: MockBranch, path: string): string | null {
  const files = branch.split?.files ?? {};
  if (path in files) return files[path];
  return FILES[path] ?? null;
}

// The text of one version of a file of the mock workspace: the file
// itself for the version on disk, and the text the history has for a
// commit. `HEAD` is the newest commit, and a hash with `^` is the commit
// before that one. A commit in `window.__mockGitCommits` has the two texts
// of each of its files, so they are taken from there. The newest commit of
// a mock branch has the texts of that branch (see `mockBranchText`).
function mockVersionText(side: GitSide): string {
  if (side.commit == null) return FILES[side.path] ?? '';
  const branch = mockBranches().find((one) => one.commit === side.commit);
  if (branch) return mockBranchText(branch, side.path) ?? '';
  const parted = mockBranches().find(
    (one) => one.split?.commit === side.commit,
  );
  if (parted) return mockSplitText(parted, side.path) ?? '';
  const commits = mockHistoryOf(side.path).commits;
  if (side.commit === 'HEAD') return commits[0]?.text ?? '';
  const before = side.commit.endsWith('^');
  const hash = side.commit.replace(/\^$/, '');
  const described = mockCommitOf(hash)?.files.find(
    (file) => (before ? (file.from ?? file.path) : file.path) === side.path,
  );
  if (described) return (before ? described.oldText : described.newText) ?? '';
  const at = commits.findIndex((commit) => commit.commit === hash);
  return commits[at + (before ? 1 : 0)]?.text ?? '';
}
const mockVersionLines = (side: GitSide) => mockVersionText(side).split('\n');

// What the mock backend knows about the name at a place of one version of
// a file, or null when there is no name there. It is a stand-in for
// `nav_lookup_version` of the desktop app.
//   - A name that the version gives a value with `:=` counts as a local
//     variable when the version is one in a commit. The answer then has
//     the basis `scope`, and its one definition is the line with `:=` in
//     that version.
//   - Every other name has the basis `name`, and its definitions are the
//     ones in the files of the mock workspace as they are now.
// The uses in the same file are always places in the version.
function mockLookupIn(
  side: GitSide,
  line: number,
  column: number,
): NavLookup | null {
  const lines = mockVersionLines(side);
  const text = lines[line - 1] ?? '';
  let start = column;
  let end = column;
  while (start > 0 && /\w/.test(text[start - 1])) start--;
  while (end < text.length && /\w/.test(text[end])) end++;
  if (start === end || /\d/.test(text[start])) return null;
  const name = text.slice(start, end);
  const word = new RegExp(`(?<![\\w$])${name}(?![\\w$])`, 'g');
  const occurrences = lines.flatMap((one, row) =>
    Array.from(one.matchAll(word), (match) => ({
      line: row + 1,
      column: match.index,
      endColumn: match.index + name.length,
    })),
  );
  const assigned = new RegExp(`(?<![\\w$])${name}\\s*:=`);
  const madeAt = lines.findIndex((one) => assigned.test(one));
  const local = side.commit != null && madeAt >= 0;
  let definitions = definitionsIn(side.path, name);
  if (local) {
    const at = lines[madeAt].search(assigned);
    definitions = [
      {
        path: side.path,
        line: madeAt + 1,
        column: at,
        endColumn: at + name.length,
        kind: 'variable',
        container: null,
        declaration: false,
        group: 'scope',
        text: lines[madeAt],
      },
    ];
  }
  const here = definitions.filter((one) => one.path === side.path).length;
  return {
    name,
    line,
    column: start,
    endColumn: end,
    basis: local ? 'scope' : 'name',
    role: 'use',
    occurrences,
    definitions,
    likely: here || definitions.length,
    typeName: null,
    types: [],
    certain: definitions.length === 1,
    indexing: false,
  };
}

// The parts of the changed lines that differ between two texts, as
// `GitWords` describes them. It is a stand-in for word_diff.rs of the
// core and follows its main rules.
//   - A run of changed lines with lines in one version only has no parts.
//   - Each line is cut into words, runs of white space and single other
//     characters. The pieces of the old lines are compared with the pieces
//     of the new lines by a table of the longest common run, which is
//     enough for the short files of the mock workspace.
//   - A run whose two versions share no word has no parts.
//   - With `ignoreWhitespace`, white space is not compared.
function mockWords(
  oldText: string,
  newText: string,
  hunks: GitHunk[],
  ignoreWhitespace: boolean,
): GitWords {
  type Piece = { line: number; start: number; end: number; text: string };
  const linesOf = (text: string) => text.replace(/\n$/, '').split('\n');
  const piecesOf = (lines: string[], first: number, count: number) => {
    const pieces: Piece[] = [];
    for (let at = 0; at < count; at++) {
      const line = (lines[first - 1 + at] ?? '').replace(/\r$/, '');
      for (const match of line.matchAll(/[\p{L}\p{N}_]+|\s+|[^]/gu))
        pieces.push({
          line: first + at,
          start: match.index,
          end: match.index + match[0].length,
          text: match[0],
        });
    }
    return pieces;
  };
  const isSpace = (piece: Piece) => /^\s/.test(piece.text);
  const isWord = (piece: Piece) => /^[\p{L}\p{N}_]/u.test(piece.text);
  const words: GitWords = { old: [], new: [] };
  const oldLines = linesOf(oldText);
  const newLines = linesOf(newText);
  for (const hunk of hunks) {
    if (!hunk.oldLines || !hunk.newLines) continue;
    const all = [
      piecesOf(oldLines, hunk.oldStart, hunk.oldLines),
      piecesOf(newLines, hunk.newStart, hunk.newLines),
    ];
    const [a, b] = all.map((pieces) =>
      pieces.filter((piece) => !ignoreWhitespace || !isSpace(piece)),
    );
    const longest = Array.from({ length: a.length + 1 }, () =>
      new Array<number>(b.length + 1).fill(0),
    );
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        longest[i][j] =
          a[i].text === b[j].text
            ? longest[i + 1][j + 1] + 1
            : Math.max(longest[i + 1][j], longest[i][j + 1]);
    const same = [new Set<Piece>(), new Set<Piece>()];
    let sharesWord = false;
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i].text === b[j].text) {
        same[0].add(a[i]);
        same[1].add(b[j]);
        if (isWord(a[i])) sharesWord = true;
        i++;
        j++;
      } else if (longest[i + 1][j] >= longest[i][j + 1]) i++;
      else j++;
    }
    if (!sharesWord) continue;
    [words.old, words.new].forEach((out, side) => {
      let open: Piece | null = null;
      const close = () => {
        if (open) out.push(open.line, open.start, open.end);
        open = null;
      };
      for (const piece of all[side]) {
        const skipped = ignoreWhitespace && isSpace(piece);
        const sameLine = open?.line === piece.line;
        if (skipped && sameLine) continue;
        if (skipped || same[side].has(piece)) close();
        else if (open && sameLine) open.end = piece.end;
        else {
          close();
          open = { ...piece };
        }
      }
      close();
    });
  }
  return words;
}

// The runs of lines that differ between two texts, in the form git gives
// them. The lines the texts share at their start and at their end are set
// aside first. The lines between are compared with a table of the longest
// common run of lines, which is enough for the short files of the mock
// workspace. With `ignoreWhitespace`, each line is compared without its
// spaces, tabs and carriage returns, as `git diff -w` compares them.
function mockHunks(
  oldText: string,
  newText: string,
  ignoreWhitespace = false,
): GitHunk[] {
  const keyOf = (line: string) =>
    ignoreWhitespace ? line.replace(/\s/g, '') : line;
  const linesOf = (text: string) =>
    text === '' ? [] : text.replace(/\n$/, '').split('\n').map(keyOf);
  const a = linesOf(oldText);
  const b = linesOf(newText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  // `longest[i][j]` is the length of the longest run of lines that the
  // parts from line `i` of the old text and from line `j` of the new text
  // have in common.
  const longest = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      longest[i][j] =
        a[head + i] === b[head + j]
          ? longest[i + 1][j + 1] + 1
          : Math.max(longest[i + 1][j], longest[i][j + 1]);
  const hunks: GitHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[head + i] === b[head + j]) {
      i++;
      j++;
      continue;
    }
    const fromOld = i;
    const fromNew = j;
    while (i < n || j < m) {
      if (i < n && j < m && a[head + i] === b[head + j]) break;
      if (j >= m || (i < n && longest[i + 1][j] >= longest[i][j + 1])) i++;
      else j++;
    }
    const oldLines = i - fromOld;
    const newLines = j - fromNew;
    hunks.push({
      oldStart: head + fromOld + (oldLines ? 1 : 0),
      oldLines,
      newStart: head + fromNew + (newLines ? 1 : 0),
      newLines,
    });
  }
  return hunks;
}

// The folders of the remote machine of the mock, by their paths.
const MOCK_FOLDERS: Record<string, string[]> = {
  '/': ['home', 'srv'],
  '/home': ['ada'],
  '/home/ada': ['notes', 'shop', '.config'],
  '/home/ada/shop': ['cmd', 'internal'],
  '/srv': Array.from({ length: 350 }, (_, n) => `site-${n}`),
};
// The handlers of the interface for what a connection says, and what waits
// for the answer to the question on screen.
let remoteStatus: (status: RemoteStatus) => void = () => {};
let remoteAsked: (question: RemoteQuestion) => void = () => {};
let mockAnswer: ((answer: string | null) => void) | null = null;

export const mockApi: Api = {
  async appInfo() {
    return {
      name: 'Codjiva',
      version: '0.1.0',
      platform: 'browser',
      runtimeVersion: '1.0.0',
      dotDir: '.codjiva',
    };
  },
  async pickFolder() {
    return '/mock/shop';
  },
  async workspaceOpen(path) {
    opened = true;
    openedRoot = path;
    const info: WorkspaceInfo = {
      root: path,
      name: path.split('/').filter(Boolean).pop() ?? path,
      store,
    };
    const there = /^ssh:\/\/([^/]+)(\/.*)$/.exec(path);
    if (!there) return info;
    const survives = !(window as any).__mockRemoteEnds;
    return {
      ...info,
      root: there[2],
      machine: decodeURIComponent(there[1]),
      address: path,
      status: { state: 'connected', survives },
    };
  },
  async workspaceClose() {
    opened = false;
  },
  // The mock has two machines. `lab` cannot be reached. `build-server` asks
  // for a password first when the end-to-end test has set
  // `window.__mockRemoteAsks`, and accepts only "sesame". The folders there
  // are the ones of MOCK_FOLDERS.
  async remoteMachines() {
    return ['build-server', 'lab'];
  },
  async remoteFolders(machine, path) {
    const w = window as any;
    if (machine === 'lab')
      throw {
        code: 'remote_unreachable',
        message: 'Could not connect to the remote machine.',
        detail: 'ssh: connect to host lab port 22: Operation timed out',
      };
    if (w.__mockRemoteAsks) {
      const answer = await new Promise<string | null>((done) => {
        mockAnswer = done;
        remoteAsked({
          token: 'q1',
          text: "ada@build-server's password: ",
          kind: '',
        });
      });
      w.__mockRemoteAsks = false;
      if (answer !== 'sesame')
        throw {
          code: 'remote_refused',
          message: 'Could not connect to the remote machine.',
          detail: 'ada@build-server: Permission denied (password).',
        };
    }
    const wanted = path ?? '/home/ada';
    const names = MOCK_FOLDERS[wanted];
    if (!names) throw fail('not_found', 'Could not open that folder.');
    const parent = wanted.slice(0, wanted.lastIndexOf('/')) || '/';
    return {
      path: wanted,
      address: `ssh://${machine}${wanted}`,
      parent: wanted === '/' ? null : parent,
      names,
    };
  },
  async remoteDismiss(machine) {
    const w = window as any;
    w.__mockDismissed = [...(w.__mockDismissed ?? []), machine];
  },
  async remoteReconnect() {
    remoteStatus({ state: 'connected', survives: true });
  },
  async remoteAnswer(_token, answer) {
    mockAnswer?.(answer);
  },
  // The end-to-end test changes the state of the connection with
  // `window.__mockRemoteStatus`.
  async onRemoteStatus(handler) {
    remoteStatus = handler;
    (window as any).__mockRemoteStatus = handler;
    return () => {};
  },
  async onRemoteAsked(handler) {
    remoteAsked = handler;
    return () => {};
  },
  async onRemoteAskDropped() {
    return () => {};
  },
  async onRemoteMissed(handler) {
    (window as any).__mockRemoteMissed = handler;
    return () => {};
  },
  async onMenuOpenRemote() {
    return () => {};
  },
  // The browser has one window. The end-to-end test names a folder in
  // `window.__mockOtherWindow` to stand for a folder that another window
  // has open, and reads in `window.__mockFocused` which folders the app
  // brought the window of to the front.
  async workspaceFocus(path) {
    const w = window as any;
    if (w.__mockOtherWindow !== path) return false;
    w.__mockFocused = [...(w.__mockFocused ?? []), path];
    return true;
  },
  // `window.__mockNewWindows` counts the windows the interface asked for.
  async windowNew() {
    const w = window as any;
    w.__mockNewWindows = (w.__mockNewWindows ?? 0) + 1;
  },
  async workspaceSessionGet() {
    return (
      sessions.get(openedRoot) ?? {
        openFiles: [],
        selected: null,
        bookmarks: {},
        pins: {},
        pinnedThreads: [],
        logFiles: [],
        trail: null,
      }
    );
  },
  async workspaceSessionSet(session) {
    sessions.set(openedRoot, session);
  },
  async workspaceRecent() {
    return [
      { path: '/mock/shop', name: 'shop', openedAt: '2026-11-14T10:00:00Z' },
      {
        path: '/mock/ledger-service',
        name: 'ledger-service',
        openedAt: '2026-11-12T16:20:00Z',
      },
    ];
  },
  // No folder is opened again at the start, unless the end-to-end test has
  // put the path of one in the browser's session storage under
  // `mockLastWorkspace`. The storage is used because the test loads the page
  // again to start the app, and that clears everything else.
  async workspaceLast() {
    return sessionStorage.getItem('mockLastWorkspace');
  },
  async treeChildren(relPath, showIgnored) {
    if (!opened) throw fail('no_workspace', 'Open a folder first.');
    const prefix = relPath ? relPath + '/' : '';
    const seen = new Map<string, TreeEntry>();
    const add = (files: Record<string, string>, ignored: boolean) => {
      for (const path of Object.keys(files)) {
        // As in the app, the folder of the app itself is not listed.
        if (path.startsWith('.codjiva/')) continue;
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const name = rest.split('/')[0];
        const isDir = rest.includes('/');
        if (seen.has(name)) continue;
        seen.set(name, {
          name,
          relPath: prefix + name,
          kind: isDir ? 'dir' : 'file',
          lang: isDir ? null : langOf(name)[0],
          size: isDir ? null : files[path].length,
          ignored,
        });
      }
    };
    add(FILES, false);
    if (showIgnored) add(IGNORED_FILES, true);
    return [...seen.values()].sort(
      (a, b) =>
        Number(a.kind === 'file') - Number(b.kind === 'file') ||
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    );
  },
  // The end-to-end test can make the answer late, so that a click on a file
  // tab is still loading while the test does something else: with a number in
  // `window.__mockInfoDelay`, the answer comes that many milliseconds later.
  async fileInfo(relPath): Promise<FileInfo> {
    const delay = (window as any).__mockInfoDelay;
    if (delay) await sleep(delay);
    const text = mockText(relPath);
    if (text == null) throw fail('not_found', 'Could not read that file.');
    const name = relPath.split('/').pop()!;
    const [lang, highlighter] = langOf(name);
    return {
      relPath,
      name,
      lang,
      highlighter,
      bytes: text.length,
      lines: relPath === 'debug.log' ? LOG_LINES : lineCount(text),
      // As in the core, the hash of a file is the stamp `fileRead` gives
      // for the same text. A file the end-to-end test named in
      // `window.__mockNotEditable` stands for a file with bytes that are
      // not text, so it has another hash than its text has.
      hash:
        mockStampOf(text) +
        ((window as any).__mockNotEditable?.[relPath] ? ':bytes' : ''),
      binary: false,
    };
  },
  // The calls of LargeSourceView.svelte (see `chunkedOf`).
  async fileOpen(relPath): Promise<LinesInfo> {
    const file = chunkedOf(relPath);
    if (!file) throw fail('not_found', 'Could not read that file.');
    const chunks = [];
    for (let first = 0; first < file.lines; first += MOCK_CHUNK_LINES)
      chunks.push(first);
    return {
      relPath,
      highlighter: langOf(relPath.split('/').pop()!)[1],
      bytes: file.bytes,
      lines: file.lines,
      stamp: file.stamp,
      chunks: chunks.length ? chunks : [0],
      finalFeed: relPath === 'debug.log' || FILES[relPath].endsWith('\n'),
    };
  },
  // The end-to-end test reads how many times each chunk was read in
  // `window.__mockChunkReads`, under "path:chunk" for a whole chunk and
  // under "path:chunk:from" for a chunk that was read from a later place.
  async fileChunk(relPath, chunk, _stamp, from): Promise<FileChunk> {
    const answer = chunkPart(relPath, chunk, from);
    const part = from != null && answer.start === from;
    const reads = ((window as any).__mockChunkReads ??= {});
    const key = `${relPath}:${chunk}${part ? ':from' : ''}`;
    reads[key] = (reads[key] ?? 0) + 1;
    return answer;
  },
  ...logs,
  ...tableMock({ file: logFile, syntax: logs.syntaxNow }),
  ...terminalMock(),
  ...lspMock,
  ...formatMock,
  // The mock has no gzip. A mock file whose name ends with `.gz` holds
  // plain text, and "unpacking" it copies that text.
  async logUnpack(relPath) {
    const text = FILES[relPath];
    if (text == null || !relPath.endsWith('.gz'))
      throw fail(
        'not_gzip',
        'Only a file whose name ends with .gz can be unpacked.',
      );
    const name = relPath.split('/').pop()!.slice(0, -3);
    const made = `.codjiva/logs/0000aaaa-${name}`;
    FILES[made] = text;
    return made;
  },
  // The mock runs nothing. The file of a mock command holds one line
  // that names the command, and the end-to-end test adds lines to it
  // with `window.__mockSetFile`. A mock command runs until it is stopped.
  async logCommandStart(command, dir) {
    if (!command.trim()) throw fail('bad_request', 'Type a command first.');
    const program = command.trim().split(/\s+/)[0];
    const made = `.codjiva/logs/cmd-${++mockCommandsStarted}-${program}.log`;
    FILES[made] = `started ${command.trim()} in ${dir || 'the top folder'}\n`;
    mockCommands.set(made, {
      command: command.trim(),
      running: true,
      code: null,
    });
    return made;
  },
  async logCommandStatus(relPath) {
    return mockCommands.get(relPath) ?? null;
  },
  async logCommandStop(relPath) {
    const status = mockCommands.get(relPath);
    if (!status?.running) return;
    mockCommands.set(relPath, { ...status, running: false });
    commandListeners.forEach((handler) => handler({ relPath, code: null }));
  },
  async onLogCommandEnded(handler) {
    commandListeners.add(handler);
    return () => commandListeners.delete(handler);
  },
  // The mock orders the lines of the files by the first 19 characters of
  // each line, which hold its time in the mock logs. A line that does
  // not start with a year has the time of the line before it.
  async logMerge(relPaths) {
    if (relPaths.length < 2)
      throw fail('bad_request', 'Choose at least two logs.');
    const names = relPaths.map((path) => path.split('/').pop()!);
    const width = Math.max(...names.map((name) => name.length));
    const lines = relPaths.flatMap((path, at) => {
      let time = '';
      return (logFile(path)?.lines ?? []).map((line) => {
        if (/^\d{4}-/.test(line)) time = line.slice(0, 19);
        return { time, text: `${names[at].padEnd(width)} | ${line}` };
      });
    });
    lines.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
    const made = `.codjiva/logs/merged-${++mockCommandsStarted}.log`;
    FILES[made] = lines.map((line) => line.text + '\n').join('');
    return made;
  },
  // The mock sends every line of the file as the sample.
  async syntaxSample(relPath) {
    const file = logFile(relPath);
    if (!file) throw fail('not_found', 'Could not read that file.');
    const text =
      `The file has ${file.lines.length} lines.\n\n` +
      `Lines 1 to ${file.lines.length}:\n${file.lines.join('\n')}\n`;
    return { lines: file.lines.length, bytes: text.length, text };
  },
  // The mock agent always writes the syntax `MOCK_SYNTAX`, whatever the
  // file holds, and the numbers of the answer are counted from the lines
  // of the file (see `mockAgentWrites`).
  async syntaxGenerate(relPath, askId, onEvent) {
    const file = logFile(relPath);
    if (!file) throw fail('not_found', 'Could not read that file.');
    return mockAgentWrites(MOCK_SYNTAX, file.lines, askId, onEvent);
  },
  // The mock agent changes a syntax in one way, whatever it is asked: it
  // adds a rule that gives lines with the word WARN the style `warn`,
  // with what it was asked as a comment above the rule. The rule is named
  // "refined" with the number of this call, so that no two rules it adds
  // have one name. The rule is put in front of the `[record]` part, or at
  // the end of a text without one. Each call is added to the list
  // `window.__mockSyntaxRefines`, for the end-to-end test.
  async syntaxRefine(relPath, text, request, askId, onEvent) {
    const file = relPath == null ? null : logFile(relPath);
    if (relPath != null && !file)
      throw fail('not_found', 'Could not read that file.');
    const calls = ((window as any).__mockSyntaxRefines ??= []);
    calls.push({ relPath, text, request });
    const rule =
      `# ${request.trim()}\n[[rule]]\nname = "refined ${calls.length}"\n` +
      `match = '\\bWARN\\b'\npaint = "line"\nstyle = "warn"\n`;
    const at = text.indexOf('[record]');
    const changed =
      at < 0
        ? `${text.trimEnd()}\n\n${rule}`
        : `${text.slice(0, at)}${rule}\n${text.slice(at)}`;
    return mockAgentWrites(changed, file?.lines ?? [], askId, onEvent);
  },
  // The whole file is looked through for every new search, as the core
  // does, and the result is kept for the same search of the same file.
  async fileFind(relPath, query, matchCase): Promise<FindSummary> {
    const file = chunkedOf(relPath);
    if (!file) throw fail('not_found', 'Could not read that file.');
    const key = `${relPath}\n${file.stamp}\n${file.bytes}\n${matchCase}\n${query}`;
    const kept = mockFinds.get(key);
    if (kept) return kept;
    const summary: FindSummary = {
      stamp: file.stamp,
      total: 0,
      capped: false,
      superseded: false,
      chunks: [],
      ticks: [],
    };
    let marked = -1;
    for (let chunk = 0; chunk * MOCK_CHUNK_LINES < file.lines; chunk++) {
      const found = file.matches(chunk, query, matchCase);
      if (!found.length) continue;
      summary.capped ||= found.length === FIND_LIMIT;
      found.forEach((match, at) => {
        const part = Math.floor(((match.line - 1) * 2000) / file.lines);
        if (part === marked) return;
        marked = part;
        summary.ticks.push({ line: match.line, index: summary.total + at });
      });
      summary.chunks.push([chunk, found.length]);
      summary.total += found.length;
    }
    mockFinds.set(key, summary);
    return summary;
  },
  async fileFindChunk(relPath, query, matchCase, chunk): Promise<ChunkMatches> {
    const file = chunkedOf(relPath);
    if (!file) throw fail('not_found', 'Could not read that file.');
    return {
      stamp: file.stamp,
      matches: file.matches(chunk, query, matchCase),
    };
  },
  // The mock has no clipboard of the system to give a file to. It notes
  // which file was copied in `window.__mockCopied`, which the end-to-end
  // test reads.
  async fileCopy(relPath) {
    const file = chunkedOf(relPath);
    if (!file) throw fail('not_found', 'Could not read that file.');
    (window as any).__mockCopied = relPath;
    return file.bytes;
  },
  async logFilesSet(relPaths) {
    mockLogFiles = new Set(relPaths);
  },
  async fileWatch(relPath, on) {
    if (on) mockFollowed.add(relPath);
    else mockFollowed.delete(relPath);
  },
  // What happened to a mock file since it was read in chunks last. As in
  // the core, a file that was written over is not read again here: its
  // stamp stays the one of its old text until `fileOpen` is called.
  async fileFollow(relPath, stamp): Promise<FollowedLines> {
    const text = FILES[relPath];
    const known = mockStamps.get(relPath);
    if (text == null) return { state: 'gone', info: null };
    if (!known || `mock-${known.number}` !== stamp)
      return { state: 'unknown', info: null };
    if (text === known.text) return { state: 'same', info: null };
    if (!text.startsWith(known.text)) return { state: 'rewritten', info: null };
    return { state: 'grew', info: await this.fileOpen(relPath) };
  },
  async fileAnchor(relPath, marks) {
    const text = mockText(relPath);
    if (text == null) throw fail('not_found', 'Could not read that file.');
    return reanchored(marks, linesOf(text));
  },
  // An SVG file of the mock workspace is its own text. Every other image is
  // one picture of 2 by 1 pixels.
  async fileImage(relPath) {
    const text = FILES[relPath];
    if (text == null) throw fail('not_found', 'Could not read that file.');
    if (relPath.endsWith('.svg'))
      return {
        relPath,
        dataUrl: `data:image/svg+xml;base64,${btoa(text)}`,
        bytes: text.length,
      };
    return { relPath, dataUrl: MOCK_PICTURE, bytes: 70 };
  },
  // A file of more than MOCK_LARGE_FROM characters, and the long log, is
  // answered as the core answers a file of more than 2 MiB: with its start
  // and `truncated` true.
  // The end-to-end test names the files that have no stamp, and so cannot
  // be changed, in `window.__mockNotEditable`, a map from a path to true.
  // The end-to-end test can make the answer late: with a number in
  // `window.__mockReadDelay`, the file is read at once and answered that
  // many milliseconds later. The test is told that the file was read
  // through `window.__mockOnRead`, a function it sets, which is called
  // once. The test reads how many reads were made in `window.__mockReads`,
  // and how many ran at the same time at most in
  // `window.__mockReadsAtOnce`.
  async fileRead(relPath): Promise<FileContent> {
    const text = FILES[relPath];
    const large = relPath === 'debug.log' || text?.length > MOCK_LARGE_FROM;
    const w = window as any;
    if (w.__mockOnRead) {
      const told = w.__mockOnRead;
      w.__mockOnRead = null;
      told(relPath);
    }
    w.__mockReads = (w.__mockReads ?? 0) + 1;
    w.__mockReadsRunning = (w.__mockReadsRunning ?? 0) + 1;
    w.__mockReadsAtOnce = Math.max(
      w.__mockReadsAtOnce ?? 0,
      w.__mockReadsRunning,
    );
    if (w.__mockReadDelay) await sleep(w.__mockReadDelay);
    w.__mockReadsRunning--;
    if (text == null && !large)
      throw fail('not_found', 'Could not read that file.');
    return {
      relPath,
      text: large ? chunkedOf(relPath)!.text(0) : text,
      truncated: large,
      highlighter: langOf(relPath.split('/').pop()!)[1],
      stamp:
        large || (window as any).__mockNotEditable?.[relPath]
          ? null
          : mockStampOf(text),
    };
  },
  // A save changes the file of the mock workspace and reports the change a
  // moment later, as the watcher of the app does. The end-to-end test
  // reads the saves that were made in `window.__mockSaves`.
  async fileSave(relPath, text, base) {
    const before = FILES[relPath];
    if (base != null && (before == null || mockStampOf(before) !== base))
      throw fail(
        'changed_on_disk',
        'This file changed on disk since it was read.',
      );
    FILES[relPath] = text;
    const w = window as any;
    (w.__mockSaves ??= []).push({ relPath, text });
    setTimeout(() => w.__mockEditFile(relPath), 30);
    return { stamp: mockStampOf(text) };
  },
  // A save of a large file from pieces, as the core does it: the lines of
  // the pieces of the file are taken from the text the mock file has, and
  // the file is not written when it has another stamp or another size
  // than the pieces were made for. The end-to-end test reads the saves in
  // `window.__mockSaves`, as for `fileSave`. With a number in
  // `window.__mockSaveDelay`, the answer comes that many milliseconds
  // later.
  async fileSavePieces(relPath, pieces, stamp, bytes) {
    const before = FILES[relPath];
    const known = before == null ? null : chunkedOf(relPath);
    if (!known || known.stamp !== stamp || before.length !== bytes)
      throw fail(
        'changed_on_disk',
        'This file changed on disk since it was read.',
      );
    const w = window as any;
    if (w.__mockSaveDelay) await sleep(w.__mockSaveDelay);
    // Every line of the file with its line break, as it is in the text.
    const lines = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let text = '';
    for (const piece of pieces) {
      if (piece.kind === 'text') {
        text += piece.text;
        continue;
      }
      let part = lines.slice(piece.first, piece.first + piece.lines).join('');
      if (piece.bare) part = part.replace(/\r?\n$/, '');
      text += part;
    }
    FILES[relPath] = text;
    (w.__mockSaves ??= []).push({ relPath, text });
    setTimeout(() => w.__mockEditFile(relPath), 30);
    return this.fileOpen(relPath);
  },
  // Git says nothing about the line break of a file, unless the end-to-end
  // test has put 'lf' or 'crlf' in `window.__mockGitLineEnding`.
  async gitLineEnding() {
    return (window as any).__mockGitLineEnding ?? null;
  },
  // Every line of a file of the mock workspace was last changed by one
  // commit, made eight days ago. The user is its author on the odd lines.
  // The files under `nav/`, which the end-to-end test adds, are not tracked.
  // Git reports no changes, unless the end-to-end test has put a list of
  // them in `window.__mockGitStatus`. The test reads how many times git
  // was asked in `window.__mockGitAsks`.
  async gitStatus() {
    const w = window as any;
    w.__mockGitAsks = (w.__mockGitAsks ?? 0) + 1;
    return w.__mockGitStatus ?? [];
  },
  // The changes of a file of the mock workspace (see `mockHistoryOf`).
  async gitFileHistory(relPath) {
    if (!(relPath in FILES)) return null;
    const history = mockHistoryOf(relPath);
    const side = (commit: string | null) => ({ commit, path: relPath });
    const changes: GitChange[] = history.commits.map((commit, at) => ({
      commit: commit.commit,
      author: commit.author,
      time: commit.time,
      summary: commit.summary,
      old: at < history.commits.length - 1 ? side(commit.commit + '^') : null,
      new: side(commit.commit),
    }));
    if (history.pending)
      changes.unshift({
        commit: null,
        author: '',
        time: 0,
        summary: '',
        old: history.commits.length ? side('HEAD') : null,
        new: side(null),
      });
    return { changes, more: false };
  },
  // `window.__mockDiffCalls` counts the calls, so that the end-to-end
  // test can tell whether the versions were read again.
  async gitFileDiff(old, next, ignoreWhitespace, words) {
    (window as any).__mockDiffCalls =
      ((window as any).__mockDiffCalls ?? 0) + 1;
    await sleep((window as any).__mockDiffDelay ?? 0);
    const oldText = old ? mockVersionText(old) : '';
    const newText = next ? mockVersionText(next) : '';
    const hunks = mockHunks(oldText, newText, ignoreWhitespace);
    let parts: GitWords | null = null;
    if (words) parts = mockWords(oldText, newText, hunks, !!ignoreWhitespace);
    return {
      oldText,
      newText,
      hunks,
      binary: false,
      tooLarge: false,
      words: parts,
    };
  },
  // The files of a commit of the mock workspace.
  //   - A commit the end-to-end test described in `window.__mockGitCommits`
  //     has the files given there.
  //   - Any other commit has every file whose history (see `mockHistoryOf`)
  //     holds it. The oldest commit of a file added the file, and every
  //     other commit modified it.
  async gitCommitChanges(commit) {
    const side = (hash: string, path: string) => ({ commit: hash, path });
    const described = mockCommitOf(commit);
    if (described)
      return {
        commit,
        author: described.author,
        time: described.time,
        summary: described.summary,
        body: described.body,
        files: described.files.map((file) =>
          mockChangedFile(
            file.path,
            file.status,
            file.oldText == null
              ? null
              : side(commit + '^', file.from ?? file.path),
            file.newText == null ? null : side(commit, file.path),
            file.from ?? null,
          ),
        ),
      };
    let found: MockHistory['commits'][number] | null = null;
    const files: GitChangedFile[] = [];
    for (const path of Object.keys(FILES).sort()) {
      const commits = mockHistoryOf(path).commits;
      const at = commits.findIndex((one) => one.commit === commit);
      if (at < 0) continue;
      found ??= commits[at];
      const first = at === commits.length - 1;
      files.push(
        mockChangedFile(
          path,
          first ? 'added' : 'modified',
          first ? null : side(commit + '^', path),
          side(commit, path),
        ),
      );
    }
    if (!found) throw fail('no_such_commit', 'Git could not read that commit.');
    return {
      commit,
      author: found.author,
      time: found.time,
      // The summary of such a commit names one file, so the summary of the
      // blame of the mock workspace is used, which names none.
      summary:
        files.length > 1
          ? 'Refuse an order when the batch is full'
          : found.summary,
      body: '',
      files,
    };
  },
  // The files git reports as changed (see `gitStatus`), each compared with
  // its newest commit. An entry of `window.__mockGitStatus` can name the
  // earlier path of a renamed file as `from`.
  // Searches the lines that differ between the two versions of each file of
  // the change. A comparison is searched in the files `gitCompareBranches`
  // listed last.
  async gitChangeSearch(target, text): Promise<ChangeHits> {
    let files = mockCompared;
    if (target.kind === 'commit')
      files = (await this.gitCommitChanges(target.commit)).files;
    if (target.kind === 'uncommitted')
      files = (await this.gitUncommittedChanges())?.files ?? [];
    const hits: ChangeHit[] = [];
    const add = (
      path: string,
      lines: string[],
      first: number,
      count: number,
      removed: boolean,
    ) => {
      const part = lines.slice(first - 1, first - 1 + count);
      for (const found of findMatches(part, text, false)) {
        const code = part[found.line - 1];
        const line = first + found.line - 1;
        const { column, endColumn } = found;
        const textColumn = column;
        hits.push({
          path,
          line,
          column,
          endColumn,
          text: code,
          textColumn,
          removed,
        });
      }
    };
    for (const file of files) {
      const old = file.old ? mockVersionText(file.old) : '';
      const next = file.new ? mockVersionText(file.new) : '';
      for (const hunk of mockHunks(old, next)) {
        const { oldStart, oldLines, newStart, newLines } = hunk;
        add(file.path, old.split('\n'), oldStart, oldLines, true);
        add(file.path, next.split('\n'), newStart, newLines, false);
      }
    }
    return { hits, truncated: false };
  },
  async gitUncommittedChanges() {
    const entries: (GitEntry & { from?: string })[] =
      (window as any).__mockGitStatus ?? [];
    return {
      commit: null,
      author: '',
      time: 0,
      summary: '',
      body: '',
      files: entries
        .filter((entry) => !entry.path.endsWith('/'))
        .map((entry) =>
          mockChangedFile(
            entry.path,
            entry.status,
            entry.status === 'added' || entry.status === 'untracked'
              ? null
              : { commit: 'HEAD', path: entry.from ?? entry.path },
            entry.status === 'deleted'
              ? null
              : { commit: null, path: entry.path },
            entry.from ?? null,
          ),
        )
        .sort((a, b) => (a.path < b.path ? -1 : 1)),
    };
  },
  // The commits of the mock workspace, newest first.
  //   - When the end-to-end test has put a list in `window.__mockGitLog`,
  //     that list is used.
  //   - Otherwise every commit of every file's history (see
  //     `mockHistoryOf`) is listed once. The commit that every file without
  //     a history of its own has is given the summary of the mock blame.
  async gitLog(skip, limit) {
    const given: GitLogEntry[] | undefined = (window as any).__mockGitLog;
    let commits = given;
    if (!commits) {
      const found = new Map<string, GitLogEntry>();
      for (const path of Object.keys(FILES))
        for (const one of mockHistoryOf(path).commits)
          if (!found.has(one.commit))
            found.set(one.commit, {
              commit: one.commit,
              author: one.author,
              time: one.time,
              summary: one.commit.startsWith('9dbe511')
                ? 'Refuse an order when the batch is full'
                : one.summary,
              merge: false,
            });
      commits = [...found.values()].sort((a, b) => b.time - a.time);
    }
    return {
      branch: (window as any).__mockGitBranch ?? 'main',
      commits: commits.slice(skip, skip + limit),
      more: commits.length > skip + limit,
    };
  },
  // The branch of the mock workspace is `main`, unless the end-to-end test
  // has put another name in `window.__mockGitBranch`.
  async gitBranch() {
    return (window as any).__mockGitBranch ?? 'main';
  },
  // The commit that is checked out is the first one of the history the
  // end-to-end test has put in `window.__mockGitLog`, so another history
  // stands for a commit that was made.
  async gitHead() {
    return (window as any).__mockGitLog?.[0]?.commit ?? 'a'.repeat(40);
  },
  // The branches of the mock workspace (see `mockBranches`). The branch
  // that is checked out is the local branch with the name `gitBranch`
  // gives, and it is listed first.
  async gitBranches() {
    const current = (window as any).__mockGitBranch ?? 'main';
    const branches: GitBranch[] = mockBranches().map((branch) => ({
      refname: mockRefname(branch),
      name: branch.name,
      remote: !!branch.remote,
      current: !branch.remote && branch.name === current,
      commit: branch.commit,
      time: branch.time,
      author: branch.author,
      summary: branch.summary,
    }));
    const rank = (branch: GitBranch) => {
      if (branch.current) return 0;
      return branch.remote ? 2 : 1;
    };
    return branches.sort((a, b) => rank(a) - rank(b));
  },
  // The files whose text differs between two mock branches, or that only
  // one of the two has. With `sinceSplit`, the old version of every file
  // is the one of the commit at which the branch `head` parted
  // (`MockBranch.split`). A branch without `split` parted at the newest
  // commit of `base`, so the answer is then the same as without
  // `sinceSplit`.
  async gitCompareBranches(base, head, sinceSplit) {
    const branches = mockBranches();
    const old = branches.find((one) => mockRefname(one) === base);
    const next = branches.find((one) => mockRefname(one) === head);
    if (!old || !next)
      throw fail(
        'no_such_branch',
        'Git has no branch with that name any more.',
      );
    const parted = sinceSplit ? next.split : undefined;
    const from = parted?.commit ?? old.commit;
    const textBefore = (path: string) => {
      if (parted) return mockSplitText(next, path);
      return mockBranchText(old, path);
    };
    const paths = new Set([
      ...Object.keys(FILES),
      ...Object.keys(old.files ?? {}),
      ...Object.keys(next.files ?? {}),
      ...Object.keys(parted?.files ?? {}),
    ]);
    const files: GitChangedFile[] = [];
    for (const path of [...paths].sort()) {
      const before = textBefore(path);
      const after = mockBranchText(next, path);
      if (before === after) continue;
      let status: GitStatus = 'modified';
      if (before == null) status = 'added';
      if (after == null) status = 'deleted';
      files.push(
        mockChangedFile(
          path,
          status,
          before == null ? null : { commit: from, path },
          after == null ? null : { commit: next.commit, path },
        ),
      );
    }
    mockCompared = files;
    const tip = (branch: MockBranch) => ({
      refname: mockRefname(branch),
      name: branch.name,
      commit: branch.commit,
    });
    return {
      base: tip(old),
      head: tip(next),
      sinceSplit: !!sinceSplit,
      from,
      files,
    };
  },
  // Makes the mock branch `refname` the one that is checked out. The files
  // of the mock workspace stay as they are.
  //   - A remote-tracking branch such as `origin/topic` checks out the
  //     branch `topic`, as `git switch --track` makes one. The list of
  //     branches shows it only when the end-to-end test also adds `topic`
  //     to `window.__mockBranches`.
  //   - When the mock workspace already has a local branch of that name,
  //     the switch fails with the words git prints in that case.
  //   - The end-to-end test makes the switch fail by putting the text git
  //     would print in `window.__mockSwitchFails`.
  //   - It makes the switch take time by putting milliseconds in
  //     `window.__mockSwitchDelay`.
  //   - It reads the branches that were switched to in
  //     `window.__mockSwitches`.
  async gitSwitchBranch(refname) {
    const w = window as any;
    const branch = mockBranches().find((one) => mockRefname(one) === refname);
    if (!branch)
      throw fail(
        'no_such_branch',
        'Git has no branch with that name any more.',
      );
    await sleep(w.__mockSwitchDelay ?? 0);
    if (w.__mockSwitchFails)
      throw {
        ...fail('switch_failed', `Git did not switch to ${branch.name}.`),
        detail: w.__mockSwitchFails,
      };
    let name = branch.name;
    if (branch.remote) {
      name = branch.name.split('/').slice(1).join('/');
      const taken = mockBranches().some(
        (one) => !one.remote && one.name === name,
      );
      if (taken)
        throw {
          ...fail('switch_failed', `Git did not switch to ${branch.name}.`),
          detail: `fatal: a branch named '${name}' already exists`,
        };
    }
    w.__mockSwitches = [...(w.__mockSwitches ?? []), refname];
    w.__mockGitBranch = name;
  },
  async gitBlame(relPath, line) {
    if (!(relPath in FILES) || relPath.startsWith('nav/')) return null;
    return {
      committed: true,
      commit: '9dbe5110c0ffee00000000000000000000000001',
      author: 'Ada Writer',
      byUser: line % 2 === 1,
      time: Math.floor(Date.now() / 1000) - 8 * 86_400,
      summary: 'Refuse an order when the batch is full',
      body: 'The batch holds at most 64 orders.\nA full batch is flushed first.',
    };
  },
  // With `window.__mockNavServer` set, the answer is as it is when a
  // language server named the definition: the basis is `server`, and
  // only the first definition is given. A server has the text on screen,
  // so the definitions in the clicked file are then as many lines
  // further down as `shown` is below `line`. `window.__mockNavShown` is
  // the `shown` of the last call.
  async navLookup(
    relPath,
    line,
    column,
    _declaration,
    shown,
  ): Promise<NavLookup | null> {
    (window as any).__mockNavShown = shown ?? null;
    const word = wordIn(relPath, line, column);
    if (!word) return null;
    const byServer = !!(window as any).__mockNavServer;
    let definitions = definitionsIn(relPath, word.name);
    if (byServer) {
      const down = (shown?.line ?? line) - line;
      definitions = definitions.slice(0, 1).map((one) => {
        if (one.path !== relPath) return one;
        return { ...one, line: one.line + down };
      });
    }
    // The definitions in the clicked file are the likely ones when there
    // are any. Otherwise all are equally likely.
    const here = definitions.filter((one) => one.path === relPath).length;
    // The type of a name that the clicked line builds, as `Meter` for
    // `meter` in `meter := &Meter{}`.
    const built = new RegExp(`\\b${word.name}\\s*:=\\s*&?([A-Z]\\w*)`);
    const typeName = fileLines(relPath)[line - 1]?.match(built)?.[1] ?? null;
    const types = typeName ? definitionsIn(relPath, typeName) : [];
    return {
      name: word.name,
      line,
      column: word.column,
      endColumn: word.endColumn,
      basis: byServer ? 'server' : 'name',
      role: 'use',
      occurrences: usesIn(relPath, word.name),
      definitions,
      likely: here || definitions.length,
      typeName: types.length ? typeName : null,
      types,
      certain: definitions.length === 1,
      indexing: false,
    };
  },
  // With `window.__mockNavServer` set, the references are reported as
  // the ones a language server named.
  async navReferences(relPath, line, column, onEvent) {
    const server = !!(window as any).__mockNavServer;
    const word = wordIn(relPath, line, column);
    const paths = [
      relPath,
      ...Object.keys(FILES).filter(
        (path) => path !== relPath && endingOf(path) === endingOf(relPath),
      ),
    ];
    const found = word ? paths.map((path) => usesIn(path, word.name)) : [];
    const references = found.flat();
    // The answer comes a moment later, as it does from the core.
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (references.length) onEvent({ type: 'found', references, server });
    onEvent({
      type: 'done',
      total: references.length,
      files: found.filter((of) => of.length).length,
      exact: false,
      truncated: false,
      server,
    });
  },
  // A name in one version of a file, as the diff view asks for it. The
  // answer never has the basis `server`. See `mockLookupIn` for the name
  // that counts as a local variable.
  async navLookupVersion(side, line, column): Promise<NavLookup | null> {
    return mockLookupIn(side, line, column);
  },
  async navReferencesVersion(side, line, column, onEvent) {
    const lookup = mockLookupIn(side, line, column);
    const local = lookup?.basis === 'scope';
    let found: NavReference[][] = [];
    if (lookup && local) {
      found = [
        lookup.occurrences.map((span) => ({
          ...span,
          path: side.path,
          role: 'use' as const,
          text: mockVersionLines(side)[span.line - 1] ?? '',
        })),
      ];
    } else if (lookup) {
      const paths = [
        side.path,
        ...Object.keys(FILES).filter(
          (path) =>
            path !== side.path && endingOf(path) === endingOf(side.path),
        ),
      ];
      found = paths.map((path) => usesIn(path, lookup.name));
    }
    const references = found.flat();
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (references.length)
      onEvent({ type: 'found', references, server: false });
    onEvent({
      type: 'done',
      total: references.length,
      files: found.filter((of) => of.length).length,
      exact: local,
      truncated: false,
      server: false,
    });
  },
  // The files of the mock workspace that an import names. `./` and `../`
  // at the start of the import are left out first.
  //   - A file with that path in the folder of the file that imports is
  //     the only answer when there is one.
  //   - Otherwise the answer is every file whose path ends with the
  //     import as it is written, with or without the ending of the file.
  // The file that imports is never in the answer.
  async navImport(relPath, specifier) {
    const clean = specifier.replace(/^(?:\.\.?\/)+/, '');
    if (!clean) return [];
    const folder = relPath.split('/').slice(0, -1).join('/');
    const beside = folder ? `${folder}/${clean}` : clean;
    if (beside in FILES && beside !== relPath) return [beside];
    const stem = (path: string) => path.replace(/\.[^./]+$/, '');
    const fits = (path: string, end: string) =>
      path === end || path.endsWith(`/${end}`);
    return Object.keys(FILES).filter(
      (path) =>
        path !== relPath && (fits(path, clean) || fits(stem(path), clean)),
    );
  },
  async navCancel() {},
  // The outline of a file of the mock workspace, for a file whose ending
  // is one of `OUTLINED`. It is a stand-in for the parser of the core.
  //   - The definitions are the ones `definitionsIn` finds in the file.
  //   - A definition whose line is indented is inside the definition
  //     before it that is not indented.
  //   - A definition ends at the next line that is a closing brace with
  //     the same indentation. Without such a line it ends at the last line
  //     with text before the next definition that is not indented more.
  async navOutline(relPath) {
    if (!(relPath in FILES) || !OUTLINED.has(endingOf(relPath))) return null;
    const lines = fileLines(relPath);
    const indent = (text: string) => text.length - text.trimStart().length;
    const found = definitionsIn(relPath, null)
      .filter((one) => one.path === relPath)
      .sort((a, b) => a.line - b.line || a.column - b.column);
    return found.map((one, at) => {
      const own = indent(one.text);
      const closing = lines.findIndex(
        (text, row) =>
          row >= one.line && text.trimEnd() === ' '.repeat(own) + '}',
      );
      const next = found.find(
        (other, i) => i > at && indent(other.text) <= own,
      );
      let last =
        closing >= 0 ? closing + 1 : (next?.line ?? lines.length + 1) - 1;
      if (next && last >= next.line) last = next.line - 1;
      while (last > one.line && !lines[last - 1].trim()) last--;
      return {
        name: one.text.slice(one.column, one.endColumn),
        kind: one.kind,
        container: null,
        declaration: false,
        line: one.line,
        column: one.column,
        endColumn: one.endColumn,
        firstLine: one.line,
        lastLine: last,
        depth: own > 0 ? 1 : 0,
      };
    });
  },
  async navSymbols(query, limit = 50) {
    const wanted = query.trim().toLowerCase();
    if (!wanted) return [];
    return definitionsIn('', null)
      .map((target) => ({
        ...target,
        name: target.text.slice(target.column, target.endColumn),
      }))
      .filter((hit) => hit.name.toLowerCase().includes(wanted))
      .slice(0, limit);
  },
  async navRefresh() {},
  // Searches the files of the mock workspace, in the order of their paths,
  // one line at a time, as the core does. With glob patterns in
  // `query.include`, only the files they match are searched. A file that a
  // pattern of `query.exclude` matches is not searched. The answer comes a
  // moment later. The search stops at 2000 matches.
  async textSearch(query, onEvent) {
    const source = query.regex
      ? query.text
      : query.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let pattern: RegExp;
    try {
      pattern = new RegExp(
        query.wholeWord ? `\\b(?:${source})\\b` : source,
        query.matchCase ? 'g' : 'gi',
      );
    } catch (error: any) {
      // The browser's message ends with the mistake, after the last colon.
      const reason = String(error?.message ?? error)
        .split(': ')
        .pop();
      throw fail(
        'bad_pattern',
        `That regular expression cannot be read: ${reason}.`,
      );
    }
    const include = globList(query.include).map(globRegExp);
    const exclude = globList(query.exclude).map(globRegExp);
    const searched = (path: string) =>
      (!include.length || include.some((glob) => glob.test(path))) &&
      !exclude.some((glob) => glob.test(path));
    const limit = 2000;
    const hits: TextHit[] = [];
    let files = 0;
    for (const path of Object.keys(FILES).sort().filter(searched)) {
      const before = hits.length;
      fileLines(path).forEach((text, index) => {
        for (const match of text.matchAll(pattern)) {
          if (!match[0] || hits.length >= limit) continue;
          hits.push({
            path,
            line: index + 1,
            column: match.index,
            endColumn: match.index + match[0].length,
            text,
            textColumn: match.index,
          });
        }
      });
      if (hits.length > before) files++;
    }
    await sleep(30);
    if (hits.length) onEvent({ type: 'found', hits });
    onEvent({
      type: 'done',
      total: hits.length,
      files,
      truncated: hits.length >= limit,
    });
  },
  async textSearchCancel() {},
  async suggestCached(relPath) {
    return suggestions.get(relPath) ?? null;
  },
  async suggestViews(relPath): Promise<ViewSuggestion> {
    if (FILES[relPath] == null)
      throw fail('not_found', 'Could not read that file.');
    // The answer comes a moment later, as it does from an agent.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const name = relPath.split('/').pop()!;
    const order = SUGGESTED[endingOf(relPath)] ?? SUGGESTED.go;
    const made: ViewSuggestion = {
      path: relPath,
      ranked: order.map((kind, place) => ({
        kind,
        reason:
          place === 0
            ? `The stand-in agent puts this first for ${name}.`
            : `Shows less of ${name} than the kinds above it.`,
      })),
      agent: 'Mock Agent',
      model: 'small',
      createdAt: new Date().toISOString(),
      sourceHash: 'sha256:mock',
    };
    suggestions.set(relPath, made);
    return made;
  },
  async filesSearch(query, limit = 50) {
    const needle = query.toLowerCase().replace(/\s+/g, '');
    if (!needle) return [];
    const matches = (path: string) => {
      let at = 0;
      for (const c of path.toLowerCase()) if (c === needle[at]) at++;
      return at === needle.length;
    };
    return Object.keys(FILES)
      .filter(matches)
      .slice(0, limit)
      .map((relPath) => ({ relPath, name: relPath.split('/').pop()! }));
  },
  async filesNamed(names) {
    const wanted = names.map((name) => name.toLowerCase());
    return Object.keys(FILES)
      .filter((path) => wanted.includes(path.split('/').pop()!.toLowerCase()))
      .sort();
  },
  async watchDirs() {},
  async storeEnsure() {
    return store;
  },
  async gitignoreAdd() {
    store = {
      git: 'ignored',
      gitignoreChoice: 'added',
      askAboutGitignore: false,
    };
    return store;
  },
  async gitignoreKeepTracked() {
    store = {
      git: 'not_ignored',
      gitignoreChoice: 'tracked',
      askAboutGitignore: false,
    };
    return store;
  },
  async gitignoreStopAsking() {
    store = { ...store, askAboutGitignore: false };
    return store;
  },
  async settingsGet() {
    return settings;
  },
  async settingsSet(next) {
    settings = { ...next };
    return settings;
  },
  // The end-to-end test calls `window.__mockSettingsChanged(change)` as
  // the app does when another window saved the settings. `change` holds
  // the settings that window changed.
  async onSettingsChanged(handler) {
    (window as any).__mockSettingsChanged = (change: Partial<Settings>) => {
      settings = { ...settings, ...change };
      handler(settings);
    };
    return () => {};
  },
  async openExternal() {},
  async reveal() {},
  // As the app does, the mock makes an empty file and overwrites nothing.
  async fileCreate(dir, name) {
    if (name.includes('/'))
      throw fail('bad_name', `“${name}” cannot be the name of a file.`);
    const folder = dir.replace(/\/$/, '');
    const created = folder ? `${folder}/${name}` : name;
    const taken = Object.keys(FILES).some(
      (path) => path === created || path.startsWith(created + '/'),
    );
    if (taken) throw fail('exists', `${created} already exists.`);
    FILES[created] = '';
    return created;
  },
  // As the app does, the mock moves a file, or a folder with the files in
  // it, overwrites nothing, and gives the artifacts and the discussions of
  // what was moved its new path.
  async entryMove(relPath, toDir) {
    const from = relPath.replace(/\/$/, '');
    const name = from.split('/').pop() ?? from;
    const dir = toDir.replace(/\/$/, '');
    const to = dir ? `${dir}/${name}` : name;
    const nothing = { artifacts: 0, threads: 0, ids: {}, kept: [] };
    if (to === from) return { path: to, followed: nothing, problem: null };
    const taken = Object.keys(FILES).some(
      (path) => path === to || path.startsWith(to + '/'),
    );
    if (taken)
      throw fail('exists', `${to} already exists, so nothing was moved.`);
    for (const path of Object.keys(FILES)) {
      const inside = path === from || path.startsWith(from + '/');
      if (!inside) continue;
      FILES[to + path.slice(from.length)] = FILES[path];
      delete FILES[path];
    }
    return { path: to, followed: mockRelocate(from, to), problem: null };
  },
  // The mock does not keep what a file held when an artifact was made of
  // it. It gives every file that has the name of the file that is gone.
  async artifactFileCandidates(path) {
    if (path.endsWith('/') || FILES[path] != null) return [];
    const name = path.split('/').pop();
    return Object.keys(FILES)
      .filter((file) => file.split('/').pop() === name)
      .sort();
  },
  async artifactLocate(from, to) {
    const gone = from.replace(/\/$/, '');
    const isThere = (path: string) =>
      Object.keys(FILES).some(
        (file) => file === path || file.startsWith(path + '/'),
      );
    if (isThere(gone)) throw fail('still_there', `${gone} is still there.`);
    if (!isThere(to)) throw fail('not_found', `There is no ${to}.`);
    return mockRelocate(gone, to);
  },
  // The end-to-end test puts the path the user is to have chosen into
  // `window.__mockPicked`.
  async pickInWorkspace() {
    return (window as any).__mockPicked ?? null;
  },
  // `window.__mockTrashed` lists what the interface moved to the trash.
  async entryTrash(relPath) {
    const gone = relPath.replace(/\/$/, '');
    for (const path of Object.keys(FILES))
      if (path === gone || path.startsWith(gone + '/')) delete FILES[path];
    const w = window as any;
    w.__mockTrashed = [...(w.__mockTrashed ?? []), gone];
  },
  async setFullscreen() {},
  async setWindowTheme() {},
  async agentsDetect() {
    const mock: AgentInfo = {
      id: 'mock',
      name: 'Mock Agent',
      kind: 'replay',
      path: null,
      version: '1.0',
      ok: true,
      note: 'A stand-in for an agent, for trying the interface in a browser.',
      supportsResume: true,
      readsGit: true,
      verified: true,
      plainArgs: ['--plain'],
      plainNote: 'your own instruction files and plugins',
    };
    const providers: AgentInfo[] = PROVIDERS.map(providerStatus).map((p) => ({
      id: p.id,
      name: p.name,
      kind: 'api',
      path: null,
      version: p.model,
      ok: p.ok,
      note: p.note,
      supportsResume: true,
      readsGit: false,
      verified: true,
    }));
    return [mock, ...providers];
  },
  async apiProviders() {
    return PROVIDERS.map(providerStatus);
  },
  async apiKeySet(providerId, key) {
    if (!key.trim()) throw fail('key_empty', 'Type or paste a key first.');
    savedKeys.set(providerId, key.trim());
  },
  async apiKeyClear(providerId) {
    savedKeys.delete(providerId);
  },
  // The mock accepts any key except one that starts with "bad", so both
  // outcomes can be tried.
  async apiCheck(providerId) {
    const status = providerStatus(PROVIDERS.find((p) => p.id === providerId)!);
    if (!status.ok)
      throw fail(
        'provider_not_ready',
        `${status.name} is not set up. ${status.note}`,
      );
    if (savedKeys.get(providerId)?.startsWith('bad'))
      throw fail(
        'api_key_rejected',
        `${status.name} rejected the API key. Check the key in Settings.`,
      );
    return status.model ?? '';
  },
  async companionsSuggest(relPath) {
    const dir = relPath.includes('/')
      ? relPath.slice(0, relPath.lastIndexOf('/'))
      : '';
    return [
      { path: `${dir}/store.go`, why: 'imported by this file', score: 10 },
      {
        path: `${dir}/handler_test.go`,
        why: 'its test · uses `Handler`',
        score: 13,
      },
      { path: `${dir}/limiter.go`, why: 'uses `Handler`, `Submit`', score: 5 },
      {
        path: 'vendor/github.com/acme/retry/retry.go',
        why: 'imported by this file',
        score: 10,
      },
      {
        path: 'lib/acme/metrics/counter.go',
        why: 'imported by store.go',
        score: 5,
      },
    ]
      .filter(
        (s) =>
          s.path !== relPath &&
          !ignoreMatches(settings.companionIgnore, s.path),
      )
      .sort((a, b) => b.score - a.score);
  },
  // The mock cannot tell a broken pattern from a good one. It reports a pattern
  // as broken when it holds the character range `[z-a]`, which the desktop app
  // also rejects, so the message for a broken pattern can be tried.
  async companionsIgnoreCheck(patterns, paths) {
    const files = [
      ...Object.keys(FILES),
      'vendor/github.com/acme/retry/retry.go',
      'lib/acme/metrics/counter.go',
      'lib/acme/metrics/gauge.go',
      'lib/acme/trace/span.go',
    ];
    const matched = files.filter((file) => ignoreMatches(patterns, file));
    return {
      matched: matched.length,
      examples: matched.slice(0, 5),
      matchedPaths: paths.filter((path) => ignoreMatches(patterns, path)),
      invalid: patterns.filter((pattern) => pattern.includes('[z-a]')),
    };
  },
  // Proposes the one join the mock's ports allow: the handler's out port to the
  // store's in port.
  async composePropose(artifactIds) {
    const parts = artifactIds
      .map((id) => artifacts.find((a) => a.id === id))
      .filter((a) => a != null)
      .map((a) => ({
        artifactId: a.id,
        version: a.currentVersion,
        title: a.title,
        subject: a.subject,
        ports: a.ports,
      }));
    const joins: Join[] = [];
    for (const from of parts)
      for (const to of parts) {
        if (
          from.artifactId === to.artifactId ||
          from.subject[0] === to.subject[0]
        )
          continue;
        for (const out of from.ports.filter((p) => p.dir === 'out'))
          for (const into of to.ports.filter((p) => p.dir === 'in')) {
            const last = (symbol: string) =>
              symbol.split('(')[0].split('.').pop();
            if (last(out.symbol) === last(into.symbol)) {
              joins.push({
                fromArtifact: from.artifactId,
                fromPort: out.id,
                toArtifact: to.artifactId,
                toPort: into.id,
                symbol: into.symbol,
                kind: out.kind,
                carries: out.carries,
                reason: `\`${out.symbol}\` and \`${into.symbol}\` end in the same name.`,
                strength: 'name',
              });
            }
          }
      }
    return { parts, joins };
  },
  // The made-up workspace's folders are small, except `web`, which stands for a
  // large one.
  async folderInfo(relPath) {
    const dir = relPath.replace(/\/+$/, '');
    const files =
      dir === 'internal/orders'
        ? ['handler.go', 'handler_test.go', 'limiter.go', 'store.go'].map(
            (name) => `${dir}/${name}`,
          )
        : [`${dir}/main.go`];
    const estimatedTokens = dir === 'web' ? 120_000 : files.length * 900;
    return {
      relPath: dir,
      name: dir.split('/').pop() ?? dir,
      files,
      bytes: estimatedTokens * 4,
      estimatedTokens,
      large: estimatedTokens >= 80_000,
      tooLarge: false,
    };
  },
  // A browser page cannot take a picture of a sandboxed frame, so the mock has
  // none to give.
  async feedbackCapture() {
    return null;
  },
  // A made-up estimate. It grows with the length of a film and with the
  // number of companion files, so the interface can be seen to follow both.
  // The end-to-end test sets `window.__mockEstimateSamples` to make the
  // estimate say that it was corrected with that many earlier jobs.
  async jobEstimate(request) {
    const typical =
      request.kind === 'feedback'
        ? 60
        : request.kind === 'visualise'
          ? 200
          : request.kind === 'stepthrough'
            ? 320
            : request.kind === 'view'
              ? 160
              : (request.kind === 'compose' ? 60 : 240) +
                (request.kind === 'compose' && !request.film
                  ? 0
                  : 2 * (request.lengthSeconds ?? 180)) +
                30 * (request.companions?.length ?? 0);
    return {
      lowSeconds: Math.round(typical * 0.6),
      highSeconds: Math.round(typical * 1.5),
      typicalSeconds: typical,
      samples: (window as any).__mockEstimateSamples ?? 0,
    };
  },
  // Plays a made-up job: the phases and log lines of a real one, then a
  // self-test of a bundled reference page in the window's hidden frame, then a
  // result. A Visualise job shows the reference visual, an Animate job the
  // reference film, and a feedback job adds a version to the artifact it names.
  async jobStart(request, onEvent) {
    const jobId = `mock-${Date.now()}-${++mockJobsStarted}`;
    (window as any).__mockLastRequest = request;
    const base =
      request.kind === 'feedback'
        ? artifacts.find((a) => a.id === request.artifactId)
        : undefined;
    if (request.kind === 'feedback' && !base)
      throw fail('not_found', 'That version of the artifact does not exist.');
    const partArtifacts = (request.parts ?? [])
      .map((partId) => artifacts.find((a) => a.id === partId))
      .filter((a) => a != null);
    const subject =
      base?.subject[0] ??
      request.subject[0] ??
      partArtifacts[0]?.subject[0] ??
      '';
    const kind =
      base?.kind ??
      (request.kind === 'compose'
        ? 'pipeline'
        : request.kind === 'animate'
          ? 'film'
          : request.kind === 'stepthrough'
            ? 'stepthrough'
            : request.kind === 'view'
              ? (request.view ?? 'schema')
              : 'visual');
    const form =
      request.kind === 'compose'
        ? request.film
          ? ('film' as const)
          : ('visual' as const)
        : extras.get(`${base?.id}/${request.baseVersion}`)?.form;
    const scope = base?.scope ?? request.scope;
    const id =
      base?.id ??
      `${kind}-` +
        subject.replace(/[^a-z0-9]+/gi, '_').toLowerCase() +
        (scope ? `-${scope.id}` : '') +
        '-mock01';
    const existing = artifacts.find((a) => a.id === id);
    const version = (existing?.versions.length ?? 0) + 1;
    const dir = `.codjiva/artifacts/${id}/v${version}`;
    let cancelled = false;
    cancelledJobs.set(jobId, () => {
      cancelled = true;
    });
    const emit = (event: JobEvent) => {
      if (!cancelled) onEvent(event);
    };
    const phase = (
      name: string,
      extra: { chapter?: number; of?: number } = {},
    ): JobEvent => ({ type: 'phase', phase: name, detail: null, ...extra });
    const tool = (text: string): JobEvent => ({
      type: 'log',
      level: 'tool',
      text,
    });
    (async () => {
      const head: [number, JobEvent][] = [
        [
          80,
          {
            type: 'started',
            jobId,
            artifactId: id,
            version,
            agent: 'Mock Agent',
          },
        ],
      ];
      const body: [number, JobEvent][] =
        request.kind === 'feedback'
          ? [
              [80, phase('revising')],
              [
                200,
                tool(
                  `Read ${dir}/src/${kind === 'film' ? 'film.json' : 'visual.json'}`,
                ),
              ],
              [
                250,
                tool(
                  `Edit ${dir}/src/${kind === 'film' ? 'film.json' : 'visual.json'}`,
                ),
              ],
            ]
          : request.kind === 'compose'
            ? [
                [80, phase('reading')],
                ...partArtifacts.map((part): [number, JobEvent] => [
                  80,
                  tool(
                    `Read .codjiva/artifacts/${part.id}/v${part.currentVersion}/model.json`,
                  ),
                ]),
                [150, phase('joining')],
                [150, tool(`Read ${partArtifacts[0]?.subject[0] ?? ''}`)],
                [150, phase('drawing')],
                [250, tool(`Write ${dir}/src/plant.js`)],
                [150, phase('annotating')],
                [200, tool(`Write ${dir}/src/visual.json`)],
              ]
            : request.kind === 'animate'
              ? [
                  [80, phase('reading')],
                  [120, tool(`Read ${subject}`)],
                  ...(request.companions ?? []).map(
                    (path): [number, JobEvent] => [60, tool(`Read ${path}`)],
                  ),
                  [120, phase('analysing')],
                  [150, tool(`Write ${dir}/model.json`)],
                  [120, phase('outline')],
                  [
                    150,
                    {
                      type: 'outline',
                      outline: request.outline ?? MOCK_OUTLINE,
                    },
                  ],
                  [150, phase('drawing')],
                  [200, tool(`Write ${dir}/src/plant.js`)],
                  [200, phase('chapter', { chapter: 1, of: 3 })],
                  [300, phase('chapter', { chapter: 2, of: 3 })],
                  [300, phase('chapter', { chapter: 3, of: 3 })],
                  [200, tool(`Write ${dir}/src/film.json`)],
                ]
              : request.kind === 'view'
                ? [
                    [80, phase('reading')],
                    [150, tool(`Read ${subject}`)],
                    [150, phase('analysing')],
                    [200, tool(`Write ${dir}/model.json`)],
                    [150, phase('annotating')],
                    [250, tool(`Write ${dir}/src/view.json`)],
                  ]
                : request.kind === 'stepthrough'
                  ? [
                      [80, phase('reading')],
                      [150, tool(`Read ${subject}`)],
                      [150, phase('analysing')],
                      [200, tool(`Write ${dir}/model.json`)],
                      [150, phase('drawing')],
                      [250, tool(`Write ${dir}/src/plant.js`)],
                      [150, phase('stepping')],
                      [250, tool(`Write ${dir}/src/sim.js`)],
                      [150, phase('annotating')],
                      [200, tool(`Write ${dir}/src/visual.json`)],
                    ]
                  : [
                      [80, phase('reading')],
                      [150, tool(`Read ${subject}`)],
                      [150, tool('Read internal/orders/store.go')],
                      [150, phase('analysing')],
                      [200, tool(`Write ${dir}/model.json`)],
                      [150, phase('drawing')],
                      [250, tool(`Write ${dir}/src/plant.js`)],
                      [150, phase('annotating')],
                      [200, tool(`Write ${dir}/src/visual.json`)],
                    ];
      const tail: [number, JobEvent][] = [
        [
          100,
          {
            type: 'usage',
            costUsd: 0.42,
            inputTokens: 51200,
            outputTokens: 9800,
          },
        ],
        [100, { type: 'guard', violations: [] }],
        [100, phase('building')],
        [150, phase('validating')],
      ];
      for (const [wait, event] of [...head, ...body, ...tail]) {
        await sleep(wait);
        if (cancelled) {
          onEvent({ type: 'cancelled' });
          return;
        }
        emit(event);
      }
      const token = `${jobId}-check`;
      const report = await new Promise<
        ValidationReport & { chapters?: Chapter[] }
      >((done) => {
        pendingValidations.set(token, done);
        validateListeners.forEach((listener) =>
          listener({ token, artifactId: id, version }),
        );
        // Without a window to answer, the mock job still ends.
        setTimeout(() => done({ ok: true, issues: [] }), 20000);
      });
      if (cancelled) {
        onEvent({ type: 'cancelled' });
        return;
      }
      const errors = report.issues.filter((i) => i.severity === 'error').length;
      const warnings = report.issues.filter(
        (i) => i.severity === 'warning',
      ).length;
      emit({ type: 'validation', report, iteration: 0 });
      const previous = existing?.versions.find(
        (v) => v.version === (request.baseVersion ?? existing.currentVersion),
      );
      const entry = {
        version,
        createdAt: new Date().toISOString(),
        passed: errors === 0,
        errors,
        warnings,
        instructions:
          request.kind === 'feedback'
            ? (previous?.instructions ?? '')
            : (request.instructions ?? ''),
        agent: 'mock',
        model: 'mock-model',
        parent: request.baseVersion ?? (version > 1 ? version - 1 : null),
      };
      extras.set(`${id}/${version}`, {
        feedback: request.feedback?.text,
        chapters: report.chapters,
        durationSec: report.duration ?? undefined,
        // A feedback version is made from the same files as the version it
        // changes.
        companions:
          request.kind === 'animate'
            ? (request.companions ?? []).map((path) => ({
                path,
                why: 'chosen in the Animate dialog',
              }))
            : extras.get(`${id}/${request.baseVersion}`)?.companions,
        form,
        // A pipeline names each part by a short key made from its file's name.
        parts:
          request.kind === 'compose'
            ? partArtifacts.map((part) => ({
                key: (part.subject[0].split('/').pop() ?? 'part').split('.')[0],
                artifact: part.id,
                version: part.currentVersion,
              }))
            : extras.get(`${id}/${request.baseVersion}`)?.parts,
        joins:
          request.kind === 'compose'
            ? request.joins
            : extras.get(`${id}/${request.baseVersion}`)?.joins,
        scope,
        // The end-to-end test sets `window.__mockRuntime` to make the version
        // look as if an older app had built it.
        runtimeVersion: (window as any).__mockRuntime,
      });
      const recorded = extras.get(`${id}/${version}`);
      // A new version is made from the files as they are now, so the
      // artifact is not stale.
      mockEdited.delete(id);
      if (existing) {
        existing.versions.push(entry);
        existing.currentVersion = version;
        existing.stale = false;
        existing.staleSources = [];
      } else
        artifacts.push({
          id,
          kind,
          title: scope
            ? `${scope.symbol ?? `lines ${scope.startLine}–${scope.endLine}`} · ${subject.split('/').pop()}`
            : kind === 'pipeline'
              ? 'Orders: from the handler to the store'
              : kind === 'film'
                ? 'How an order moves through the orders Handler'
                : kind in VIEW_DEFINITIONS
                  ? (VIEW_DEFINITIONS[kind]?.title ?? kind)
                  : kind === 'stepthrough'
                    ? `Limiter.Allow · ${subject.split('/').pop()}`
                    : `Handler.Submit · ${subject.split('/').pop()}`,
          subject:
            kind === 'pipeline'
              ? partArtifacts.map((part) => part.subject[0])
              : [subject],
          currentVersion: version,
          versions: [entry],
          sources:
            kind === 'pipeline'
              ? partArtifacts.flatMap((part) => part.sources)
              : [subject, 'internal/orders/store.go'],
          stale: false,
          staleSources: [],
          durationSec: kind === 'film' ? (report.duration ?? 270) : null,
          ports: kind === 'pipeline' ? [] : mockPorts(subject),
          form: recorded?.form,
          parts: kind === 'pipeline' ? recorded?.parts : undefined,
          scope,
          scopeNow: scope && {
            startLine: scope.startLine,
            endLine: scope.endLine,
            state: 'same',
          },
        });
      emit({
        type: 'result',
        artifactId: id,
        version,
        passed: errors === 0,
        errors,
        warnings,
      });
    })();
    return jobId;
  },
  async jobCancel(jobId) {
    cancelledJobs.get(jobId)?.();
  },
  async jobValidated(token, report) {
    pendingValidations.get(token)?.(report);
    pendingValidations.delete(token);
  },
  // The end-to-end test reads how many times the artifacts were asked for
  // in `__mockArtifactLists`, and the largest number of such calls that
  // were under way at one time in `__mockArtifactListsAtOnce`. It sets
  // `__mockArtifactListDelay` to the milliseconds an answer takes.
  async artifactList() {
    const w = window as any;
    w.__mockArtifactLists = (w.__mockArtifactLists ?? 0) + 1;
    mockListsUnderWay++;
    w.__mockArtifactListsAtOnce = Math.max(
      w.__mockArtifactListsAtOnce ?? 0,
      mockListsUnderWay,
    );
    if (w.__mockArtifactListDelay)
      await new Promise((done) => setTimeout(done, w.__mockArtifactListDelay));
    mockListsUnderWay--;
    return artifacts.map((a) => ({ ...a, versions: [...a.versions] }));
  },
  // As in the app, an artifact is stale only once it was checked. The
  // end-to-end test reads how many checks were asked for in
  // `__mockArtifactChecks`.
  async artifactCheck(id) {
    const w = window as any;
    w.__mockArtifactChecks = (w.__mockArtifactChecks ?? 0) + 1;
    const artifact = artifacts.find((a) => a.id === id);
    if (!artifact) throw fail('not_found', 'That artifact does not exist.');
    const edited = mockEdited.get(id) ?? new Set<string>();
    artifact.staleSources = artifact.sources.filter((s) => edited.has(s));
    artifact.stale = artifact.staleSources.length > 0;
    return { ...artifact, versions: [...artifact.versions] };
  },
  async artifactDetail(id, version) {
    const summary = artifacts.find((a) => a.id === id);
    if (!summary) throw fail('not_found', 'That artifact does not exist.');
    return mockDetail(summary, version ?? summary.currentVersion);
  },
  async artifactSetCurrent(id, version) {
    const summary = artifacts.find((a) => a.id === id);
    if (summary) summary.currentVersion = version;
  },
  async artifactDelete(id) {
    artifacts = artifacts.filter((a) => a.id !== id);
  },
  // Adds a version that is a copy of `version` and records the current
  // runtime. The end-to-end test sets `window.__mockRebuildFails` to try the
  // case that the new page does not pass its checks.
  async artifactRebuild(id, version) {
    const summary = artifacts.find((a) => a.id === id);
    const from = summary?.versions.find((v) => v.version === version);
    if (!summary || !from)
      throw fail('not_found', 'That version of the artifact does not exist.');
    await sleep(200);
    if ((window as any).__mockRebuildFails)
      throw fail(
        'rebuild_failed',
        'The page that the current runtime builds from this version does not pass the checks, so the version was left as it is. Regenerate it to get one that does.',
      );
    const made = summary.versions.length + 1;
    summary.versions.push({
      ...from,
      version: made,
      createdAt: new Date().toISOString(),
      parent: version,
    });
    summary.currentVersion = made;
    extras.set(`${id}/${made}`, {
      ...extras.get(`${id}/${version}`),
      feedback: undefined,
      runtimeVersion: '1.5.0',
    });
    return made;
  },
  // The end-to-end test reads how many times the discussions were asked
  // for in `window.__mockThreadLists`.
  async threadList() {
    (window as any).__mockThreadLists =
      ((window as any).__mockThreadLists ?? 0) + 1;
    return threads.map((thread) => ({
      ...thread,
      messages: [...thread.messages],
    }));
  },
  // Plays a made-up question: the agent reads the file and answers a moment
  // later. The answer names a line of the file, and one that does not
  // exist, which is not among its `refs`.
  //   - A question about a visual gets a note on the first part of the
  //     visual, and a question with the word "flag" in it a flag on the
  //     second part as well.
  //   - A question about a film gets a note at the moment the film is at.
  //   - A question with the word "fail" in it is refused, as it is when the
  //     agent reports an error.
  //   - A question with the word "elsewhere" in it gets an answer that also
  //     names a line of another file, `internal/orders/store.go:6`, which is
  //     among its `refs`.
  async threadAsk(request, askId, onEvent) {
    (window as any).__mockLastAsk = request;
    const number = ++mockAsksStarted;
    let cancelled = false;
    cancelledJobs.set(askId, () => {
      cancelled = true;
    });
    const existing = threads.find((one) => one.id === request.threadId);
    // The change the question is about, when it is about one. The mock
    // agent can read git unless the end-to-end test sets
    // `window.__mockNoGit`.
    const change = existing?.change ?? request.change;
    if (change && (window as any).__mockNoGit)
      throw fail(
        'agent_without_git',
        'Mock Agent cannot read git history yet, so it cannot answer a ' +
          'question about a change. Choose another agent in Settings.',
      );
    const path = change
      ? ''
      : (existing?.path ?? request.scope?.path ?? request.path);
    // Every discussion about one commit continues the same conversation.
    const sameCommit =
      !!change?.commit &&
      threads.some((one) => one.change?.commit === change.commit);
    onEvent({
      type: 'started',
      agent: 'Mock Agent',
      continues: !!existing || !!request.about.artifactId || sameCommit,
    });
    await sleep(150);
    onEvent({ type: 'text', text: 'I will read the code first.' });
    onEvent(
      change
        ? { type: 'tool', name: 'Bash', summary: 'git show --stat' }
        : { type: 'tool', name: 'Read', summary: path },
    );
    // With `window.__mockAskStream` set to a number, the answer streams in
    // that many steps, 60 ms apart, each a paragraph longer than the one
    // before. The end-to-end test uses it to scroll while text arrives.
    const steps = (window as any).__mockAskStream ?? 0;
    for (let step = 1; step <= steps && !cancelled; step++) {
      await sleep(60);
      onEvent({
        type: 'text',
        text: Array.from(
          { length: step },
          (_, at) => `Paragraph ${at + 1} of a long answer.`,
        ).join('\n\n'),
      });
    }
    await sleep((window as any).__mockAskDelay ?? 250);
    if (cancelled) throw fail('cancelled', 'The question was cancelled.');
    if (/\bfail\b/i.test(request.text))
      throw fail('ask_failed', 'Mock Agent reported an error: Not logged in');
    const shown = artifacts.find((a) => a.id === request.about.artifactId);
    const scope = existing?.scope ?? request.scope;
    const what = scope
      ? (scope.symbol ?? `Lines ${scope.startLine} to ${scope.endLine}`)
      : (path.split('/').pop() ?? path);
    const place =
      FILES[path] != null ? `${path}:20` : 'internal/orders/handler.go:20';
    // The answer about a change names the change, the file when it is
    // about one, and the selected lines when there are any.
    const selected = request.about.lines;
    const changeText = change
      ? (change.commit
          ? `The commit ${change.commit.slice(0, 7)}`
          : change.old && change.new?.commit
            ? 'The difference between the two versions'
            : 'What is not committed') +
        (change.path ? ` changes ${change.path.split('/').pop()}` : '') +
        (change.path ? '.' : ' changes several files.') +
        (selected
          ? ` You selected ${selected.text.split('\n').length} lines.`
          : '')
      : '';
    const other = 'internal/orders/store.go:6';
    const elsewhere = !change && /\belsewhere\b/i.test(request.text);
    const text = change
      ? changeText
      : `${what} queues the order and flushes when the batch is full, see \`${place}\`.\n\n` +
        '- It refuses an order that is not valid.\n' +
        `- It asks \`limiter\` first, which is not at \`${path}:9000\`.` +
        (elsewhere ? `\n\nThe batch is written through \`${other}\`.` : '');
    onEvent({ type: 'text', text });
    const nodes = shown
      ? (mockDetail(shown, shown.currentVersion).definition?.nodes ?? [])
      : [];
    const isFilm = shown?.kind === 'film' || shown?.form === 'film';
    const thread: Thread = existing ?? {
      id: `t-mock-${number}`,
      title: request.text.trim().split('\n')[0].slice(0, 80),
      path,
      scope: request.scope,
      artifactId:
        request.scope || change || request.file
          ? undefined
          : request.about.artifactId,
      change: request.scope ? undefined : change,
      excerpt: mockExcerpt(request),
      createdAt: new Date().toISOString(),
      updatedAt: '',
      messages: [],
      scopeNow: request.scope && {
        startLine: request.scope.startLine,
        endLine: request.scope.endLine,
        state: 'same',
      },
    };
    const noteId = (n: number) =>
      `${thread.id}-${thread.messages.length / 2 + 1}-${n}`;
    const notes: NonNullable<Thread['messages'][number]['notes']> = [];
    if (shown && isFilm)
      notes.push({
        id: noteId(1),
        artifactId: shown.id,
        time: request.about.time ?? 5,
        kind: 'note',
        text: 'This is the moment the batch is written.',
      });
    else if (shown && nodes[0]) {
      notes.push({
        id: noteId(1),
        artifactId: shown.id,
        part: nodes[0].id,
        kind: 'note',
        text: `${nodes[0].label} is where the order comes in.`,
      });
      if (/\bflag\b/i.test(request.text) && nodes[1])
        notes.push({
          id: noteId(2),
          artifactId: shown.id,
          part: nodes[1].id,
          kind: 'flag',
          text: `${nodes[1].label} keeps the batch when the write fails.`,
        });
    }
    const now = new Date().toISOString();
    thread.messages = [
      ...thread.messages,
      {
        role: 'user',
        text: request.text.trim(),
        createdAt: now,
        author: 'Mock User',
        about: request.about,
      },
      {
        role: 'agent',
        text,
        createdAt: now,
        author: 'Mock Agent',
        model: 'mock-model',
        refs: change
          ? []
          : [
              { text: place, path: place.split(':')[0], line: 20 },
              ...(elsewhere
                ? [{ text: other, path: other.split(':')[0], line: 6 }]
                : []),
            ],
        notes,
      },
    ];
    thread.updatedAt = now;
    threads = [thread, ...threads.filter((one) => one.id !== thread.id)];
    return { ...thread, messages: [...thread.messages] };
  },
  async threadDelete(id) {
    threads = threads.filter((one) => one.id !== id);
  },
  async scopeForSelection(relPath, startLine, endLine) {
    const lines = (FILES[relPath] ?? '').split('\n');
    const blank = (line: number) => !(lines[line - 1] ?? '').trim();
    let first = Math.min(Math.max(1, startLine), lines.length);
    let last = Math.min(Math.max(first, endLine), lines.length);
    while (first < last && blank(first)) first++;
    while (last > first && blank(last)) last--;
    if (FILES[relPath] == null || blank(first))
      throw fail('bad_request', 'Select at least one line of code first.');
    const around = mockExtents(relPath)
      .filter((one) => one.first <= first && one.last >= last)
      .sort((a, b) => a.last - a.first - (b.last - b.first))[0];
    const found: ScopeCandidates = {
      lines: mockScope(relPath, first, last),
      symbol:
        around && mockScope(relPath, around.first, around.last, around.name),
      exact: !!around && around.first === first && around.last === last,
    };
    return found;
  },
  async artifactExport(_id, _version, suggestedName) {
    return `/mock/exports/${suggestedName}`;
  },
  async artifactOpenInBrowser() {},
  async artifactReveal() {},
  async guardRevert(violations) {
    return violations.map((v) => ({
      path: v.path,
      reverted: v.tracked,
      note: v.tracked
        ? 'Restored to the last committed content.'
        : 'This file is new. Delete it yourself if you do not want it.',
    }));
  },
  async onValidateRequest(handler) {
    validateListeners.add(handler);
    return () => validateListeners.delete(handler);
  },
  async onFsChanged(handler) {
    fsListeners.add(handler);
    return () => fsListeners.delete(handler);
  },
  async onFileChanged(handler) {
    fileListeners.add(handler);
    return () => fileListeners.delete(handler);
  },
  async onSyntaxChanged(handler) {
    syntaxListeners.add(handler);
    return () => syntaxListeners.delete(handler);
  },
  // The end-to-end test reads what the app was told in
  // `window.__mockUnsaved`, and calls `window.__mockQuit()` as the app
  // does when the user closes the window with changes that are not
  // saved. `window.__mockQuit(lost)` asks with the sentence `lost`.
  // `window.__mockQuitted` counts the times the interface answered that
  // the window may be closed, and `window.__mockKept` the times it
  // answered that the changes must be kept.
  async unsavedSet(unsaved) {
    (window as any).__mockUnsaved = unsaved;
  },
  async onUnsavedAsked(handler) {
    (window as any).__mockQuit = (lost?: string) =>
      handler({ token: 'mock-ask', lost: lost ?? null });
    return () => {};
  },
  async unsavedSettled(_token, goOn) {
    const w = window as any;
    if (goOn) w.__mockQuitted = (w.__mockQuitted ?? 0) + 1;
    else w.__mockKept = (w.__mockKept ?? 0) + 1;
  },
  // The browser has no other window. The end-to-end test sets
  // `window.__mockOthersKeep` to true to stand for another window whose
  // user answered "Cancel", and reads in `window.__mockOthersAsked` the
  // sentences the other windows were asked with.
  async unsavedSettleOthers(lost) {
    const w = window as any;
    w.__mockOthersAsked = [...(w.__mockOthersAsked ?? []), lost];
    return w.__mockOthersKeep !== true;
  },
  // The browser has no menu bar, so the handler is never called.
  async onMenuOpenFolder() {
    return () => {};
  },
  // The end-to-end test server serves the built reference pages under this
  // path. A mock film shows the reference film, a mock step-through the
  // reference step-through, a mock pipeline the reference pipeline, and
  // every other mock artifact the reference visual.
  artifactUrl(path) {
    if (path.startsWith('artifact/film-'))
      return '/__artifact/reference/film.html';
    if (path.startsWith('artifact/stepthrough-'))
      return '/__artifact/reference/stepthrough.html';
    // A mock view shows the reference view of the same name.
    const view = Object.keys(VIEW_DEFINITIONS).find((name) =>
      path.startsWith(`artifact/${name}-`),
    );
    if (view) return `/__artifact/reference/view-${view}.html`;
    if (path.startsWith('artifact/pipeline-'))
      return '/__artifact/reference/pipeline.html';
    return path.startsWith('artifact/')
      ? '/__artifact/reference/visual.html'
      : `/__artifact/${path}.html`;
  },
  // No newer version exists unless the page has put one in
  // `window.__mockUpdate`, as the end-to-end test does. The test reads
  // `window.__mockInstalled` to see that the version was installed.
  async updateCheck() {
    await sleep(150);
    const found = (window as any).__mockUpdate;
    return found ? { installEndsApp: false, ...found } : null;
  },
  async updateDownload(onProgress) {
    for (const percent of [20, 55, 90, 100]) {
      await sleep(120);
      onProgress(percent);
    }
  },
  async updateInstall() {
    (window as any).__mockInstalled = true;
  },
  async relaunch() {
    (window as any).__mockRelaunched = true;
  },
  async openReleases() {
    (window as any).__mockOpenedReleases = true;
  },
  // The mock opens no browser. The end-to-end test reads the address
  // that was asked for last from `window.__mockOpenedAddress`.
  async openWebAddress(address) {
    (window as any).__mockOpenedAddress = address;
  },
};

// The stamp the mock gives a file with this text: its length and a
// number worked out from its characters. Texts that differ have, in
// practice, different stamps.
function mockStampOf(text: string): string {
  let sum = 0;
  for (let i = 0; i < text.length; i++)
    sum = (Math.imul(sum, 31) + text.charCodeAt(i)) | 0;
  return `mock:${text.length}:${sum}`;
}

// The paths of the files of the mock workspace as they were when a change
// was last reported, or when the page was loaded, joined by line breaks.
let mockReported = Object.keys(FILES).sort().join('\n');

// Lets the end-to-end test simulate an edit to a source file of a mock
// artifact: the next check of the artifact finds it stale, and the
// interface is told the file changed.
if (typeof window !== 'undefined') {
  (window as any).__mockEditFile = (relPath: string) => {
    for (const artifact of artifacts) {
      if (!artifact.sources.includes(relPath)) continue;
      const edited = mockEdited.get(artifact.id) ?? new Set<string>();
      mockEdited.set(artifact.id, edited.add(relPath));
    }
    const dir = relPath.includes('/')
      ? relPath.slice(0, relPath.lastIndexOf('/'))
      : '';
    // As in the app, a change of a file the user treats as a log is not
    // reported with the changes of the folders. It is reported to the
    // view that follows the file, if one does. The end-to-end test reads
    // how many changes of folders were reported in `__mockFsReports`.
    // As the core does within a second, the mock looks at the watched
    // files when a file changed.
    logs.watchesLook();
    if (mockLogFiles.has(relPath) && FILES[relPath] != null) {
      if (mockFollowed.has(relPath))
        fileListeners.forEach((listener) => listener({ relPath, gone: false }));
      return;
    }
    (window as any).__mockFsReports =
      ((window as any).__mockFsReports ?? 0) + 1;
    // As in the app, the report says whether a file was added or removed
    // since the last report, or whether only the content of files changed.
    // The end-to-end test adds and removes files with `__mockSetFile` and
    // `__mockDeleteFile` and then calls this function for one file.
    const names = Object.keys(FILES).sort().join('\n');
    const entriesChanged = names !== mockReported;
    mockReported = names;
    fsListeners.forEach((listener) =>
      listener({
        dirs: [dir],
        paths: [relPath],
        entriesChanged,
        git: !relPath.endsWith('.ignored'),
      }),
    );
  };
  // The end-to-end test sets `window.__mockUpdate` to offer a newer version,
  // and reads `window.__mockRelaunched` to see that a restart was asked for.
  // Lets the end-to-end test simulate that a file was deleted, and read the
  // settings that were last saved.
  // Lets the end-to-end test give a file other text, for example a long one.
  // How many files have a watch, for the end-to-end test.
  (window as any).__mockWatched = async () => (await logs.watchesList()).length;
  (window as any).__mockSetFile = (relPath: string, text: string) => {
    FILES[relPath] = text;
  };
  // Lets the end-to-end test read the text of a file, and the paths of the
  // files that have a discussion about a part of them.
  (window as any).__mockFileText = (relPath: string) => FILES[relPath];
  (window as any).__mockScopedPaths = () =>
    threads.filter((thread) => thread.scope).map((thread) => thread.path);
  (window as any).__mockDeleteFile = (relPath: string) => {
    delete FILES[relPath];
  };
  (window as any).__mockSettings = () => settings;
}
