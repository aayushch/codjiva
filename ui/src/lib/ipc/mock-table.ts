// The table of the log view in the mock backend (see mock-logs.ts for the
// rest of the log view). It does in the window what `records.rs` and
// `table.rs` do in the core, for the files of the mock workspace.

import { jsPattern, type MockSyntax } from './mock-logs';
import type {
  ColumnStats,
  FieldInfo,
  LogFields,
  LogSpan,
  TableColumn,
  TableFilter,
  TableInfo,
  TablePage,
  TableRecord,
  TableView,
} from './types';

type Toml = { [key: string]: unknown };

// How the lines of one log are divided into fields: the columns, whether
// the first line names them, and the values a line has in the columns.
type Records = {
  columns: TableColumn[];
  header: boolean;
  cells: (line: string) => string[];
};

// The pairs of a line in the logfmt notation, as `logfmt_pairs` of the
// core reads them.
function logfmtPairs(line: string): [string, string][] {
  const pairs: [string, string][] = [];
  for (const found of line.matchAll(
    /([^\s=]+)(?:=(?:"((?:[^"\\]|\\.)*)"|(\S*)))?/g,
  ))
    pairs.push([
      found[1],
      found[2] != null ? found[2].replace(/\\(.)/g, '$1') : (found[3] ?? ''),
    ]);
  return pairs;
}

// The fields of a line that are divided by `delimiter`, with fields in
// double quotes as `split_delimited` of the core reads them.
function splitDelimited(line: string, delimiter: string): string[] {
  const fields: string[] = [];
  let at = 0;
  for (;;) {
    let value = '';
    if (line[at] === '"') {
      at++;
      while (at < line.length) {
        if (line[at] === '"') {
          if (line[at + 1] === '"') at++;
          else break;
        }
        value += line[at++];
      }
      at++;
      while (at < line.length && line[at] !== delimiter) at++;
    } else {
      const end = line.indexOf(delimiter, at);
      value = line.slice(at, end < 0 ? line.length : end);
      at = end < 0 ? line.length : end;
    }
    fields.push(value);
    if (at >= line.length) break;
    at++;
  }
  return fields;
}

// The value of the field `name` of a JSON object as a text.
function jsonField(value: unknown, name: string): string {
  const object = value as Record<string, unknown> | null;
  let found = object?.[name];
  if (found === undefined)
    found = name
      .split('.')
      .reduce<unknown>(
        (at, key) => (at as Record<string, unknown> | null)?.[key],
        object,
      );
  if (found == null) return '';
  return typeof found === 'string' ? found : JSON.stringify(found);
}

const parsed = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

// Reads the `record` part of a syntax, as `Records::parse` and
// `learn_columns` of the core do. `lines` are the lines of the file.
function recordsOf(record: Toml, lines: string[]): Records {
  const kind = (record.kind as string | undefined) ?? 'regex';
  const types = new Map<string, TableColumn['type']>();
  for (const field of (record.field as Toml[] | undefined) ?? [])
    types.set(
      String(field.name),
      (field.type as TableColumn['type'] | undefined) ?? 'auto',
    );
  const named = (names: string[]): TableColumn[] =>
    names.map((name) => ({ name, type: types.get(name) ?? 'auto' }));
  const listed = record.columns as string[] | undefined;
  const sample = lines.slice(0, 200);
  if (kind === 'json') {
    const names = new Set<string>();
    for (const line of sample)
      for (const key of Object.keys((parsed(line) as object) ?? {}))
        names.add(key);
    const columns = named(listed ?? [...names]);
    return {
      columns,
      header: false,
      cells: (line) => {
        const value = parsed(line);
        return columns.map((column) => jsonField(value, column.name));
      },
    };
  }
  if (kind === 'logfmt') {
    const names = new Set<string>();
    for (const line of sample)
      for (const [key] of logfmtPairs(line)) names.add(key);
    const columns = named(listed ?? [...names]);
    return {
      columns,
      header: false,
      cells: (line) => {
        const pairs = new Map(logfmtPairs(line).reverse());
        return columns.map((column) => pairs.get(column.name) ?? '');
      },
    };
  }
  if (kind === 'delimited') {
    const written = (record.delimiter as string | undefined) ?? ',';
    const delimiter = written === '\\t' ? '\t' : written;
    const header = record.header === true;
    const first = splitDelimited(lines[0] ?? '', delimiter);
    const columns = named(
      listed ?? (header ? first : first.map((_, at) => `column ${at + 1}`)),
    );
    return {
      columns,
      header,
      cells: (line) => {
        const fields = splitDelimited(line, delimiter);
        return columns.map((_, at) => fields[at] ?? '');
      },
    };
  }
  const written =
    (record.patterns as string[] | undefined) ??
    (record.pattern != null ? [String(record.pattern)] : []);
  const patterns = written.map((one) => {
    const made = jsPattern(one);
    return new RegExp(made.source, made.flags.replace(/[dg]/g, ''));
  });
  const names: string[] = [];
  for (const pattern of patterns)
    for (const found of pattern.source.matchAll(/\(\?<(\w+)>/g))
      if (!names.includes(found[1])) names.push(found[1]);
  const columns = named(listed ?? names);
  return {
    columns,
    header: false,
    cells: (line) => {
      for (const pattern of patterns) {
        const found = pattern.exec(line);
        if (found)
          return columns.map((column) => found.groups?.[column.name] ?? '');
      }
      return columns.map(() => '');
    },
  };
}

// What a value is compared as: a number, a text, or nothing. As
// `Records::key_of` of the core.
function keyOf(column: TableColumn | undefined, value: string) {
  const text = value.trim();
  if (text === '') return null;
  if (column?.type === 'text') return text;
  const number =
    column?.type === 'time'
      ? Date.parse(text.includes('T') ? text : text.replace(' ', 'T') + 'Z')
      : Number(text);
  return Number.isFinite(number) ? number : text;
}

// Compares two keys: numbers come before texts.
function compareKeys(a: number | string, b: number | string): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string')
    return a < b ? -1 : a > b ? 1 : 0;
  return typeof a === 'number' ? -1 : 1;
}

function letsThrough(
  records: Records,
  filter: TableFilter,
  value: string,
): boolean {
  switch (filter.op) {
    case 'is':
      return value === filter.value;
    case 'isNot':
      return value !== filter.value;
    case 'contains':
    case 'excludes':
      return (
        value.toLowerCase().includes(filter.value.toLowerCase()) ===
        (filter.op === 'contains')
      );
    default: {
      const column = records.columns[filter.column];
      const [mine, other] = [keyOf(column, value), keyOf(column, filter.value)];
      if (mine == null || other == null || typeof mine !== typeof other)
        return false;
      const order = compareKeys(mine, other);
      return filter.op === 'greater' ? order > 0 : order < 0;
    }
  }
}

// One open table: the file as it was, its records, and for each row the
// index of its first line and of the line after its last.
type Open = {
  lines: string[];
  records: Records;
  rows: [number, number][];
};

// The table commands of the mock backend. `file` gives the lines of a
// mock file, and `syntax` reads a syntax by its id.
export function tableMock(deps: {
  file: (relPath: string) => { stamp: string; lines: string[] } | null;
  syntax: (id: string) => MockSyntax;
}) {
  const tables = new Map<string, Open>();
  // The mock file at `relPath`, the syntax `syntax`, its records, and the
  // first line of every entry of the file.
  const entriesOf = (relPath: string, syntax: string) => {
    const rules = deps.syntax(syntax);
    if (!rules.record)
      throw {
        code: 'no_record',
        message:
          'This syntax does not say how the lines of the log are divided into fields. Add a "record" part to it.',
      };
    const file = deps.file(relPath);
    if (!file)
      throw { code: 'not_found', message: 'Could not read that file.' };
    const records = recordsOf(rules.record as Toml, file.lines);
    const entries = file.lines.filter(
      (line, index) =>
        !(records.header && index === 0) &&
        (!rules.start || rules.start.test(line)),
    );
    return { file, rules, records, entries };
  };
  const opened = (relPath: string): Open => {
    const table = tables.get(relPath);
    if (!table)
      throw { code: 'no_table', message: 'Open the table of this file first.' };
    return table;
  };
  // The rows the view shows, as indexes into `table.rows`, in order.
  const shownBy = (table: Open, view: TableView): number[] => {
    const search = view.search.toLowerCase();
    const cells = table.rows.map(([first]) =>
      table.records.cells(table.lines[first]),
    );
    const shown = table.rows
      .map((_, row) => row)
      .filter(
        (row) =>
          table.lines[table.rows[row][0]].toLowerCase().includes(search) &&
          view.filters.every((filter) =>
            letsThrough(table.records, filter, cells[row][filter.column] ?? ''),
          ),
      );
    const sort = view.sort;
    if (!sort) return shown;
    const column = table.records.columns[sort.column];
    const keys = cells.map((row) => keyOf(column, row[sort.column] ?? ''));
    return shown.sort((a, b) => {
      const [x, y] = [keys[a], keys[b]];
      if (x == null || y == null)
        return x == null ? (y == null ? a - b : 1) : -1;
      return (sort.descending ? compareKeys(y, x) : compareKeys(x, y)) || a - b;
    });
  };
  return {
    async tableOpen(
      relPath: string,
      _stamp: string,
      syntax: string,
    ): Promise<TableInfo> {
      const rules = deps.syntax(syntax);
      if (!rules.record)
        throw {
          code: 'no_record',
          message:
            'This syntax does not say how the lines of the log are divided into fields. Add a "record" part to it.',
        };
      const file = deps.file(relPath);
      if (!file)
        throw { code: 'not_found', message: 'Could not read that file.' };
      const records = recordsOf(rules.record as Toml, file.lines);
      const starts: number[] = [];
      file.lines.forEach((line, index) => {
        if (!rules.start || rules.start.test(line)) starts.push(index);
      });
      if (records.header) starts.shift();
      const rows = starts.map((first, at): [number, number] => [
        first,
        starts[at + 1] ?? file.lines.length,
      ]);
      tables.set(relPath, { lines: file.lines, records, rows });
      return {
        stamp: file.stamp,
        version: rules.version,
        rows: rows.length,
        lines: file.lines.length,
        columns: records.columns,
        problems: [],
      };
    },
    async tableRows(
      relPath: string,
      view: TableView,
      first: number,
      count: number,
    ): Promise<TablePage> {
      const table = opened(relPath);
      const shown = shownBy(table, view);
      return {
        total: shown.length,
        rows: shown.slice(first, first + count).map((row) => {
          const [from, to] = table.rows[row];
          return {
            row,
            line: from + 1,
            more: to - from - 1,
            cells: table.records.cells(table.lines[from]),
          };
        }),
        done: true,
      };
    },
    async tableStats(
      relPath: string,
      view: TableView,
      column: number,
    ): Promise<ColumnStats> {
      const table = opened(relPath);
      const counts = new Map<string, number>();
      const numbers: number[] = [];
      let missing = 0;
      for (const row of shownBy(table, view)) {
        const value =
          table.records.cells(table.lines[table.rows[row][0]])[column] ?? '';
        const key = keyOf(table.records.columns[column], value);
        if (key == null) {
          missing++;
          continue;
        }
        if (typeof key === 'number') numbers.push(key);
        counts.set(value, (counts.get(value) ?? 0) + 1);
      }
      numbers.sort((a, b) => a - b);
      const at = (share: number) =>
        numbers[
          Math.min(
            numbers.length,
            Math.max(1, Math.ceil(share * numbers.length)),
          ) - 1
        ];
      const top = [...counts].sort(
        (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
      );
      return {
        count: top.reduce((sum, [, count]) => sum + count, 0),
        missing,
        distinct: counts.size,
        top: top.slice(0, 12),
        numbers: numbers.length
          ? {
              count: numbers.length,
              min: numbers[0],
              max: numbers[numbers.length - 1],
              mean: numbers.reduce((sum, one) => sum + one, 0) / numbers.length,
              p50: at(0.5),
              p95: at(0.95),
              p99: at(0.99),
            }
          : null,
        done: true,
      };
    },
    // The mock counts the fields of every entry for every call, where
    // the core reads only the lines that were added.
    async logFields(
      relPath: string,
      _stamp: string,
      syntax: string,
    ): Promise<LogFields> {
      const { file, rules, records, entries } = entriesOf(relPath, syntax);
      const fields = records.columns.map((column, at): FieldInfo => {
        const counts = new Map<string, number>();
        const numbers: number[] = [];
        let missing = 0;
        for (const line of entries) {
          const value = records.cells(line)[at] ?? '';
          const key = keyOf(column, value);
          if (key == null) {
            missing++;
            continue;
          }
          if (typeof key === 'number') numbers.push(key);
          counts.set(value, (counts.get(value) ?? 0) + 1);
        }
        const top = [...counts].sort(
          (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
        );
        const many = counts.size > 10_000;
        return {
          name: column.name,
          type: column.type,
          count: entries.length - missing,
          missing,
          distinct: many ? null : counts.size,
          top: many ? [] : top.slice(0, 12),
          numbers: numbers.length
            ? {
                count: numbers.length,
                min: Math.min(...numbers),
                max: Math.max(...numbers),
                mean:
                  numbers.reduce((sum, one) => sum + one, 0) / numbers.length,
              }
            : null,
        };
      });
      return {
        stamp: file.stamp,
        version: rules.version,
        lines: file.lines.length,
        entries: entries.length,
        fields,
        problems: [],
        done: true,
      };
    },
    // The times are read from the first field of the type 'time', or
    // from the first field whose value in the first entry reads as a
    // point in time.
    async logSpan(
      relPath: string,
      _stamp: string,
      syntax: string,
    ): Promise<LogSpan> {
      const { records, entries } = entriesOf(relPath, syntax);
      const none = {
        field: null,
        first: null,
        last: null,
        firstMs: null,
        lastMs: null,
      };
      if (!entries.length) return none;
      const timeOf = (value: string) => {
        const key = keyOf({ name: '', type: 'time' }, value);
        return typeof key === 'number' ? key : null;
      };
      const first = records.cells(entries[0]);
      const typed = records.columns.findIndex((one) => one.type === 'time');
      const at =
        typed >= 0 ? typed : first.findIndex((one) => timeOf(one) != null);
      if (at < 0) return none;
      const last = records.cells(entries[entries.length - 1]);
      return {
        field: records.columns[at].name,
        first: first[at] || null,
        last: last[at] || null,
        firstMs: timeOf(first[at] ?? ''),
        lastMs: timeOf(last[at] ?? ''),
      };
    },
    async tableRecord(relPath: string, row: number): Promise<TableRecord> {
      const table = opened(relPath);
      const found = table.rows[row];
      if (!found)
        throw { code: 'no_row', message: 'The table has no such row.' };
      return {
        line: found[0] + 1,
        text: table.lines.slice(found[0], found[1]).join('\n'),
      };
    },
  };
}
