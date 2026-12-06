// The log view of the mock backend: line syntaxes in the window, with no
// core. The end-to-end tests and `npm run dev` in a browser use it.
//
// The core reads syntax files with a TOML library and matches lines with
// the `regex` crate. The mock reads the small part of TOML that syntax
// files use (`miniToml`) and matches with the regular expressions of the
// browser. The two notations for patterns differ in a few places, and
// `jsPattern` rewrites those. A pattern the browser cannot read is
// reported as a problem of its rule, as the core reports it.

import access from '../../../../resources/syntax/access.toml?raw';
import jsonLines from '../../../../resources/syntax/json-lines.toml?raw';
import levels from '../../../../resources/syntax/levels.toml?raw';
import logfmt from '../../../../resources/syntax/logfmt.toml?raw';
import syslog from '../../../../resources/syntax/syslog.toml?raw';
import { linesOf } from '../highlight-core';
import { MARK_PARTS } from '../line-paint';
import type {
  FileWatches,
  FilterRow,
  FilterSpec,
  FilterSummary,
  LogMarks,
  WatchSpec,
  WatchState,
} from './types';
import type {
  Association,
  Paint,
  PaintedChunk,
  SyntaxCheck,
  SyntaxInfo,
  SyntaxOf,
  SyntaxText,
} from './types';

// The syntaxes that ship with the app, by their id.
const BUNDLED: Record<string, string> = {
  levels,
  access,
  'json-lines': jsonLines,
  logfmt,
  syslog,
};

// The patterns that `{{name}}` stands for, as in NAMED of syntax.rs.
const NAMED: Record<string, string> = {
  iso8601: String.raw`\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?`,
  date: String.raw`\d{4}-\d\d-\d\d`,
  time: String.raw`\d\d:\d\d:\d\d(?:[.,]\d+)?`,
  syslog_time: String.raw`[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d`,
  clf_time: String.raw`\d\d/[A-Z][a-z]{2}/\d{4}:\d\d:\d\d:\d\d [+-]\d{4}`,
  ipv4: String.raw`(?:\d{1,3}\.){3}\d{1,3}`,
  ip: String.raw`(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9A-Fa-f:]*:[0-9A-Fa-f:.]+)`,
  uuid: String.raw`[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}`,
  hex: String.raw`[0-9A-Fa-f]+`,
  int: String.raw`[+-]?\d+`,
  number: String.raw`[+-]?\d+(?:\.\d+)?`,
  word: String.raw`\S+`,
  level: String.raw`(?:TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|ERR|CRIT(?:ICAL)?|FATAL|PANIC)`,
  quoted: String.raw`"(?:[^"\\]|\\.)*"`,
};

type Toml = { [key: string]: TomlValue };
type TomlValue = string | number | boolean | string[] | Toml | Toml[];

// One value of the part of TOML the mock reads: a text in single or
// double quotes, a list of such texts, true, false, or a number.
function tomlValue(text: string): TomlValue {
  const one = (raw: string): string => {
    const value = raw.trim();
    if (value.startsWith("'")) return value.slice(1, -1);
    if (value.startsWith('"')) return JSON.parse(value) as string;
    throw new Error(`"${value}" is not a text`);
  };
  if (text.startsWith('[')) {
    const inner = text.slice(1, text.lastIndexOf(']')).trim();
    const parts = inner.match(/'[^']*'|"(?:[^"\\]|\\.)*"/g) ?? [];
    return parts.map(one);
  }
  if (text === 'true' || text === 'false') return text === 'true';
  if (/^[+-]?\d+(\.\d+)?$/.test(text)) return Number(text);
  return one(text);
}

// Reads the part of TOML that syntax files use: comments, `key = value`
// lines, `[table]` headers and `[[list of tables]]` headers, where the
// name of a header may have dots. Throws for a line it cannot read.
export function miniToml(text: string): Toml {
  const root: Toml = {};
  let table = root;
  // The table that the dotted `path` names, made when it is not there.
  // With `list` true, a new table is added to the list of that name.
  const open = (path: string, list: boolean): Toml => {
    const names = path.split('.').map((name) => name.trim());
    let at = root;
    names.forEach((name, index) => {
      const last = index === names.length - 1;
      const found = at[name];
      if (last && list) {
        const tables = (Array.isArray(found) ? found : []) as Toml[];
        at[name] = tables;
        tables.push((at = {}));
      } else if (Array.isArray(found)) at = found[found.length - 1] as Toml;
      else at = (at[name] = (found as Toml) ?? {}) as Toml;
    });
    return at;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const lists = /^\[\[(.+)\]\]$/.exec(line);
    const single = /^\[(.+)\]$/.exec(line);
    if (lists) table = open(lists[1], true);
    else if (single) table = open(single[1], false);
    else {
      const equals = line.indexOf('=');
      if (equals < 0) throw new Error(`"${line}" is not "key = value"`);
      // A comment after a value starts with " #" outside of quotes. The
      // mock leaves out only a comment after a closing quote or bracket.
      const value = line
        .slice(equals + 1)
        .trim()
        .replace(/(['"\]])\s+#.*$/, '$1');
      table[line.slice(0, equals).trim()] = tomlValue(value);
    }
  }
  return root;
}

// `pattern` in the notation of the browser, and the flags it needs.
// `{{name}}` becomes its pattern, `(?P<name>` becomes `(?<name>`, and
// `(?i)` at the start becomes the flag "i". Throws for a `{{name}}` that
// is not known.
export function jsPattern(pattern: string): { source: string; flags: string } {
  let source = pattern.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
    if (!NAMED[name])
      throw new Error(`"{{${name}}}" is not one of the named patterns`);
    return `(?:${NAMED[name]})`;
  });
  let flags = 'dg';
  if (source.startsWith('(?i)')) {
    source = source.slice(4);
    flags += 'i';
  }
  return { source: source.replace(/\(\?P</g, '(?<'), flags };
}

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A rule that can be used: its pattern, and what of a line it paints.
// `group` is the name of the group whose text is painted, "" for every
// place the pattern matches, and null for the whole line.
type Rule = { pattern: RegExp; group: string | null };

// A syntax that was read from its text, for the mock.
export type MockSyntax = {
  name: string;
  paints: Paint[];
  problems: string[];
  rules: Rule[];
  start: RegExp | null;
  record: Toml | null;
  version: string;
};

const STYLES = new Set(
  (
    'error warn info debug trace dim ' +
    'red orange yellow green cyan blue purple pink'
  ).split(' '),
);

// Reads `text` as a syntax, as `Syntax::parse` of the core does. Throws
// when the text cannot be read at all. A rule that cannot be used is left
// out and named in `problems`.
export function parseSyntax(text: string): MockSyntax {
  const file = miniToml(text);
  const problems: string[] = [];
  const paints: Paint[] = [];
  const rules: Rule[] = [];
  for (const rule of (file.rule as Toml[] | undefined) ?? []) {
    const name = String(rule.name ?? '');
    const left = (why: string) =>
      problems.push(`The rule "${name}" is left out: ${why}.`);
    let pattern: RegExp;
    try {
      const words = rule.words as string[] | undefined;
      const made = words
        ? {
            source: `\\b(?:${words.map(escapeRegExp).join('|')})\\b`,
            flags: 'dg',
          }
        : jsPattern(String(rule.match ?? ''));
      if (!words && rule.match == null)
        throw new Error('it has neither "match" nor "words"');
      pattern = new RegExp(made.source, made.flags);
    } catch (error) {
      left(error instanceof Error ? error.message : String(error));
      continue;
    }
    const style = String(rule.style ?? '');
    if (!STYLES.has(style) && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(style)) {
      left(`"${style}" is not a style`);
      continue;
    }
    const target = (rule.paint as string | undefined) ?? 'line';
    const group = target === 'line' ? null : target === 'match' ? '' : target;
    if (group && !new RegExp(`\\(\\?<${group}>`).test(pattern.source)) {
      left(`its pattern has no group named "${group}"`);
      continue;
    }
    paints.push({
      name,
      style,
      bold: rule.bold === true,
      italic: rule.italic === true,
      underline: rule.underline === true,
      fill: rule.fill === true,
      line: group === null,
    });
    rules.push({ pattern, group });
  }
  let start: RegExp | null = null;
  if (typeof file.start === 'string') {
    try {
      const made = jsPattern(file.start);
      start = new RegExp(made.source, made.flags.replace(/[dg]/g, ''));
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      problems.push(`"start" is left out: ${why}.`);
    }
  }
  let hash = 0;
  for (let at = 0; at < text.length; at++)
    hash = (hash * 31 + text.charCodeAt(at)) | 0;
  return {
    name: typeof file.name === 'string' ? file.name : '',
    paints,
    problems,
    rules,
    start,
    record: (file.record as Toml | undefined) ?? null,
    version: `mock-${text.length}-${hash}`,
  };
}

// What the rules of `syntax` match in `lines`, as `Syntax::paint` of the
// core answers it. `carried` is the rule of the entry of the log that the
// first lines go on with, or 0.
export function paintLines(
  syntax: MockSyntax,
  lines: string[],
  carried: number,
): { lines: number[]; spans: [number, number, number, number][] } {
  const rows: number[] = [];
  const spans: [number, number, number, number][] = [];
  let current = carried;
  lines.forEach((raw, at) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const matched = syntax.rules.map((rule) => {
      rule.pattern.lastIndex = 0;
      return rule.pattern.test(line);
    });
    if (!syntax.start || syntax.start.test(line)) {
      const first = syntax.rules.findIndex(
        (rule, number) => rule.group === null && matched[number],
      );
      current = first + 1;
    }
    rows.push(current);
    // The places of this line that are taken, in the order of the rules.
    const taken: [number, number, number][] = [];
    syntax.rules.forEach((rule, number) => {
      if (rule.group === null || !matched[number]) return;
      rule.pattern.lastIndex = 0;
      for (const found of line.matchAll(rule.pattern)) {
        const place = rule.group
          ? found.indices?.groups?.[rule.group]
          : found.indices?.[0];
        if (!place) continue;
        // The parts of the place that no earlier rule has taken.
        let free: [number, number][] = [[place[0], place[1]]];
        for (const [from, to] of taken)
          free = free.flatMap(([start, end]): [number, number][] =>
            to <= start || from >= end
              ? [[start, end]]
              : [
                  [start, Math.max(start, from)],
                  [Math.min(end, to), end],
                ],
          );
        for (const [start, end] of free)
          if (start < end) taken.push([start, end, number + 1]);
      }
    });
    taken.sort((a, b) => a[0] - b[0]);
    for (const [start, end, rule] of taken) spans.push([at, start, end, rule]);
  });
  return { lines: rows, spans };
}

// What the mock needs of the rest of mock.ts.
//   - `chunk` gives a chunk of a mock file as `fileChunk` answers it,
//     without counting the read.
//   - `file` gives a mock file for the filter: its stamp, its lines
//     without their line feeds, and whether the last line has no line
//     feed yet. Null for a file the mock workspace does not have.
//   - `lines` gives the lines of a mock file as they are now, and none
//     for a file the mock workspace does not have. Unlike `file`, it does
//     not count as a reading of the file: the view that follows the file
//     is still told afterwards that the file has grown. The watches use
//     it, because the core reads a watched file apart from the view.
//   - `fullPath` is the path of a file of the mock workspace as the list
//     of associations names it.
//   - `changed` tells the handlers of `onSyntaxChanged`.
export type LogMockDeps = {
  chunk: (
    relPath: string,
    chunk: number,
    from?: number,
  ) => { stamp: string; text: string; start: number; tail: number };
  file: (relPath: string) => { stamp: string; lines: string[] } | null;
  lines: (relPath: string) => string[];
  fullPath: (relPath: string) => string;
  changed: () => void;
};

// The pattern that finds what the filter `spec` looks for in a line.
// Throws the error of the core for a pattern the browser cannot read.
function filterPattern(spec: FilterSpec): RegExp {
  try {
    const made = spec.regex
      ? jsPattern(spec.query)
      : { source: escapeRegExp(spec.query), flags: 'dg' };
    const flags = made.flags.replace('i', '') + (spec.matchCase ? '' : 'i');
    return new RegExp(made.source, flags);
  } catch (error) {
    throw {
      code: 'bad_filter',
      message: 'This pattern cannot be read.',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

// True when the glob `pattern` matches `text`. "*" stands for any
// characters but "/", and "**" for any characters.
function globMatches(pattern: string, text: string): boolean {
  const source = pattern
    .split('**')
    .map((part) => part.split('*').map(escapeRegExp).join('[^/]*'))
    .join('.*');
  return new RegExp(`^${source}$`).test(text);
}

// The log commands of the mock backend. The files of the user and the
// list of associations are kept in memory, and are empty when the page is
// loaded.
export function logsMock(deps: LogMockDeps) {
  const own = new Map<string, string>();
  let associations: Association[] = [];
  const textOf = (id: string): [string, boolean] => {
    const mine = own.get(id);
    if (mine != null) return [mine, false];
    if (BUNDLED[id] != null) return [BUNDLED[id], true];
    throw { code: 'no_such_syntax', message: 'There is no such syntax.' };
  };
  const read = (text: string): MockSyntax => {
    try {
      return parseSyntax(text);
    } catch (error) {
      throw {
        code: 'bad_syntax',
        message: 'This syntax file cannot be read.',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  };
  // The id of the syntax `fileFilter` was last given for each file. A
  // filter with `levels` needs the syntax, and `fileFilterRow` is not
  // given it, as the core keeps the filter it was asked for last.
  const filterSyntax = new Map<string, string | undefined>();
  // The indexes of the lines of the mock file at `relPath` that the
  // filter `spec` shows, and the file. The mock reads the whole file for
  // every call, where the core reads only what was added.
  const shownBy = (relPath: string, spec: FilterSpec, syntax?: string) => {
    const pattern = filterPattern(spec);
    const file = deps.file(relPath);
    if (!file)
      throw { code: 'not_found', message: 'Could not read that file.' };
    const levels = spec.levels ?? [];
    if (levels.length && !syntax)
      throw {
        code: 'bad_filter',
        message:
          'Choose a syntax for this file to show only its errors or its warnings.',
      };
    // The kind of each line, for a filter with `levels`.
    const rules = levels.length && syntax ? read(textOf(syntax)[0]) : null;
    const kinds = rules
      ? paintLines(rules, file.lines, 0).lines.map(
          (rule) => rules.paints[rule - 1]?.style,
        )
      : null;
    const shown: number[] = [];
    file.lines.forEach((line, index) => {
      pattern.lastIndex = 0;
      const text = spec.query === '' || pattern.test(line) !== spec.invert;
      const level = !kinds || levels.includes(kinds[index] as 'error' | 'warn');
      if (text && level) shown.push(index);
    });
    return { file, pattern, shown };
  };
  // The watches of the mock files, by the path of their file. For each
  // watch the mock keeps how many lines the file had when the watch was
  // made or the user last looked at it (`since`): a matching line after
  // those counts as new. What a watch found is counted from the lines of
  // the file whenever it is asked for.
  const watched = new Map<string, { spec: WatchSpec; since: number }[]>();
  const watchListeners = new Set<(found: FileWatches[]) => void>();
  const watchesOf = (relPath: string): FileWatches => {
    const lines = deps.lines(relPath);
    const watches = (watched.get(relPath) ?? []).map(
      ({ spec, since }): WatchState => {
        const found = { total: 0, fresh: 0, lastLine: null, lastText: null };
        const state: WatchState = {
          ...spec,
          ...found,
          reading: false,
          problem: null,
        };
        if (spec.query === '')
          return { ...state, problem: 'This watch has no text to look for.' };
        let pattern: RegExp;
        try {
          pattern = filterPattern({
            query: spec.query,
            regex: spec.regex,
            matchCase: spec.matchCase,
            invert: false,
            levels: [],
          });
        } catch (error) {
          const { message, detail } = error as {
            message: string;
            detail?: string;
          };
          return { ...state, problem: `${message} ${detail ?? ''}`.trim() };
        }
        lines.forEach((line, index) => {
          pattern.lastIndex = 0;
          if (!pattern.test(line)) return;
          state.total++;
          if (index >= since) state.fresh++;
          state.lastLine = index + 1;
          state.lastText = line.slice(0, 300);
        });
        return state;
      },
    );
    return { relPath, watches };
  };
  // What the handlers of `onWatchesChanged` were last told of each file.
  const watchesTold = new Map<string, string>();
  return {
    // The syntax `id` as it is now, for the other parts of the mock.
    syntaxNow: (id: string) => read(textOf(id)[0]),
    async fileFilter(
      relPath: string,
      _stamp: string,
      spec: FilterSpec,
      _ticket?: number,
      syntax?: string,
    ): Promise<FilterSummary> {
      filterSyntax.set(relPath, syntax);
      const { file, shown } = shownBy(relPath, spec, syntax);
      return {
        stamp: file.stamp,
        total: shown.length,
        lines: file.lines.length,
        done: true,
      };
    },
    async fileFilterRows(
      relPath: string,
      _stamp: string,
      spec: FilterSpec,
      first: number,
      count: number,
      syntax?: string,
    ): Promise<FilterRow[]> {
      const { file, pattern, shown } = shownBy(
        relPath,
        spec,
        filterSyntax.get(relPath),
      );
      const rules = syntax ? read(textOf(syntax)[0]) : null;
      return shown.slice(first, first + count).map((index) => {
        const text = file.lines[index];
        const spans: [number, number][] = [];
        // `matchAll` starts where the pattern stopped the last time.
        pattern.lastIndex = 0;
        if (!spec.invert && spec.query !== '')
          for (const found of text.matchAll(pattern))
            if (found[0] !== '')
              spans.push([found.index, found.index + found[0].length]);
        const painted = rules ? paintLines(rules, [text], 0) : null;
        return {
          line: index + 1,
          text,
          spans,
          rule: painted?.lines[0] ?? 0,
          paint: (painted?.spans ?? []).map(
            ([, start, end, rule]): [number, number, number] => [
              start,
              end,
              rule,
            ],
          ),
        };
      });
    },
    async fileFilterRow(
      relPath: string,
      spec: FilterSpec,
      line: number,
    ): Promise<number | null> {
      const { shown } = shownBy(relPath, spec, filterSyntax.get(relPath));
      const row = shown.findIndex((index) => index >= line - 1);
      return row < 0 ? shown.length : row;
    },
    async fileMarks(
      relPath: string,
      _stamp: string,
      syntax: string,
    ): Promise<LogMarks> {
      const rules = read(textOf(syntax)[0]);
      const file = deps.file(relPath);
      if (!file)
        throw { code: 'not_found', message: 'Could not read that file.' };
      const painted = paintLines(rules, file.lines, 0).lines;
      const kinds = painted.map((rule) => rules.paints[rule - 1]?.style);
      const count = kinds.length;
      const startOf = (part: number) => Math.ceil((part * count) / MARK_PARTS);
      const parts: [number, 'error' | 'warn'][] = [];
      for (let part = 0; part < MARK_PARTS; part++) {
        const within = kinds.slice(startOf(part), startOf(part + 1));
        if (within.includes('error')) parts.push([part, 'error']);
        else if (within.includes('warn')) parts.push([part, 'warn']);
      }
      return {
        stamp: file.stamp,
        version: rules.version,
        errors: kinds.filter((kind) => kind === 'error').length,
        warnings: kinds.filter((kind) => kind === 'warn').length,
        parts,
        rules: rules.paints.map(
          (_, at) => painted.filter((rule) => rule === at + 1).length,
        ),
        lastError: kinds.lastIndexOf('error') + 1 || null,
        lastWarning: kinds.lastIndexOf('warn') + 1 || null,
        done: true,
      };
    },
    async watchesList(): Promise<FileWatches[]> {
      return [...watched.keys()].map(watchesOf);
    },
    // A watch that is new, or that looks for another thing than before,
    // counts no line the file has now as new.
    async watchesSet(
      relPath: string,
      specs: WatchSpec[],
    ): Promise<FileWatches> {
      const before = watched.get(relPath) ?? [];
      const lines = deps.lines(relPath).length;
      const now = specs.map((spec) => {
        const kept = before.find(
          (one) =>
            one.spec.id === spec.id &&
            one.spec.query === spec.query &&
            one.spec.regex === spec.regex &&
            one.spec.matchCase === spec.matchCase,
        );
        return { spec, since: kept ? kept.since : lines };
      });
      if (now.length) watched.set(relPath, now);
      else watched.delete(relPath);
      const state = watchesOf(relPath);
      watchesTold.set(relPath, JSON.stringify(state));
      return state;
    },
    async watchSeen(relPath: string, id: string): Promise<FileWatches | null> {
      const watch = watched.get(relPath)?.find((one) => one.spec.id === id);
      if (!watch) return null;
      watch.since = deps.lines(relPath).length;
      const state = watchesOf(relPath);
      watchesTold.set(relPath, JSON.stringify(state));
      return state;
    },
    async onWatchesChanged(
      handler: (found: FileWatches[]) => void,
    ): Promise<() => void> {
      watchListeners.add(handler);
      return () => watchListeners.delete(handler);
    },
    // Tells the handlers of `onWatchesChanged` of every file whose
    // watches found something since they were last told. The mock calls
    // this when a mock file changed, where the core looks at the watched
    // files once a second.
    watchesLook() {
      const found: FileWatches[] = [];
      for (const relPath of watched.keys()) {
        const state = watchesOf(relPath);
        const text = JSON.stringify(state);
        if (watchesTold.get(relPath) === text) continue;
        watchesTold.set(relPath, text);
        found.push(state);
      }
      if (found.length) watchListeners.forEach((handler) => handler(found));
    },
    async syntaxList(): Promise<SyntaxInfo[]> {
      const ids = [...new Set([...Object.keys(BUNDLED), ...own.keys()])];
      return ids
        .map((id) => {
          const [text, builtin] = textOf(id);
          const syntax = read(text);
          return {
            id,
            name: syntax.name || id,
            builtin,
            ships: BUNDLED[id] != null,
            paints: syntax.paints,
            problems: syntax.problems,
            hasRecord: !!syntax.record,
            version: syntax.version,
          };
        })
        .sort((a, b) =>
          a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
        );
    },
    async syntaxText(id: string): Promise<SyntaxText> {
      const [text, builtin] = textOf(id);
      return { text, builtin };
    },
    async syntaxCheck(text: string): Promise<SyntaxCheck> {
      const syntax = read(text);
      return {
        name: syntax.name,
        paints: syntax.paints,
        problems: syntax.problems,
      };
    },
    async syntaxSave(id: string | null, text: string): Promise<string> {
      const syntax = read(text);
      let made = id;
      if (!made) {
        const base =
          syntax.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '') || 'syntax';
        made = base;
        for (let number = 2; own.has(made) || BUNDLED[made] != null; number++)
          made = `${base}-${number}`;
      }
      own.set(made, text);
      deps.changed();
      return made;
    },
    async syntaxDelete(id: string): Promise<void> {
      own.delete(id);
      if (BUNDLED[id] == null)
        associations = associations.filter((one) => one.syntax !== id);
      deps.changed();
    },
    async syntaxAssociations(): Promise<Association[]> {
      return associations.map((one) => ({ ...one }));
    },
    async syntaxAssociationsSet(list: Association[]): Promise<void> {
      associations = list.map((one) => ({ ...one }));
      deps.changed();
    },
    async syntaxOf(relPath: string, coloured: boolean): Promise<SyntaxOf> {
      const path = deps.fullPath(relPath);
      const name = relPath.split('/').pop()!;
      const usable = associations.filter((one) => one.force || !coloured);
      const found =
        usable.find((one) => one.pattern === path) ??
        usable.find((one) =>
          globMatches(one.pattern, one.pattern.includes('/') ? relPath : name),
        );
      return { path, association: found ? { ...found } : null };
    },
    async filePaint(
      relPath: string,
      chunk: number,
      _stamp: string,
      syntax: string,
      from?: number,
      carried?: number,
    ): Promise<PaintedChunk> {
      const rules = read(textOf(syntax)[0]);
      const part = deps.chunk(relPath, chunk, from);
      const partly = from != null && part.start === from;
      // The mock paints the first lines of a chunk as lines that start
      // an entry. The core looks at the chunks in front of them.
      const lines = part.text === '' ? [] : linesOf(part.text);
      const painted = paintLines(rules, lines, partly ? (carried ?? 0) : 0);
      const unfinished = part.text !== '' && !part.text.endsWith('\n');
      return {
        stamp: part.stamp,
        version: rules.version,
        chunk,
        start: part.start,
        tail: part.tail,
        complete: lines.length - (unfinished ? 1 : 0),
        ...painted,
      };
    },
  };
}
