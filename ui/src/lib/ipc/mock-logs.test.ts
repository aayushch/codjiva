import { describe, expect, it } from 'vitest';
import {
  jsPattern,
  logsMock,
  miniToml,
  paintLines,
  parseSyntax,
} from './mock-logs';

const GATEWAY = `
# A comment.
name = "Gateway log"
start = '^\\d{4}-\\d\\d-\\d\\d '

[[rule]]
name = "error"
match = '\\b(ERROR|FATAL)\\b'
style = "error"

[[rule]]
name = "warning"
words = ["WARN"]
paint = "line"
style = "warn"
fill = true

[[rule]]
name = "request id"
match = 'req=(?P<id>[0-9a-f]{4})'
paint = "id"
style = "cyan"

[[rule]]
name = "time"
match = '{{iso8601}}'
paint = "match"
style = "dim"

[record]
kind = "regex"

[[record.field]]
name = "level"
`;

describe('the mock reader of syntax files', () => {
  it('reads tables, lists of tables and values', () => {
    const file = miniToml(GATEWAY);
    expect(file.name).toBe('Gateway log');
    expect((file.rule as unknown[]).length).toBe(4);
    expect(file.record).toEqual({ kind: 'regex', field: [{ name: 'level' }] });
  });

  it('rewrites a pattern for the browser', () => {
    expect(jsPattern('(?i)a(?P<x>b)')).toEqual({
      source: 'a(?<x>b)',
      flags: 'dgi',
    });
    expect(() => jsPattern('{{nothing}}')).toThrow('named patterns');
  });

  it('paints lines as the core does', () => {
    const syntax = parseSyntax(GATEWAY);
    expect(syntax.problems).toEqual([]);
    expect(syntax.paints.map((one) => one.name)).toEqual([
      'error',
      'warning',
      'request id',
      'time',
    ]);
    const painted = paintLines(
      syntax,
      [
        '2026-12-05 10:00:00 INFO  req=00ff done',
        '2026-12-05 10:00:01 WARN  slow, then ERROR',
        '\tat run (a.go:1)',
        '2026-12-05 10:00:02 INFO  fine',
        'more of the same',
      ],
      0,
    );
    expect(painted.lines).toEqual([0, 1, 1, 0, 0]);
    expect(painted.spans.slice(0, 2)).toEqual([
      [0, 0, 19, 4],
      [0, 30, 34, 3],
    ]);
    // The first lines of a chunk go on from the chunk before.
    expect(paintLines(syntax, ['\tat a', 'last'], 2).lines).toEqual([2, 2]);
  });

  it('leaves out a rule that cannot be used', () => {
    const syntax = parseSyntax(
      `[[rule]]\nname = "bad"\nmatch = '(unclosed'\nstyle = "red"\n` +
        `[[rule]]\nname = "odd"\nmatch = 'x'\nstyle = "sparkly"\n` +
        `[[rule]]\nname = "good"\nmatch = 'x'\nstyle = "#f80"\n`,
    );
    expect(syntax.paints.map((one) => one.name)).toEqual(['good']);
    expect(syntax.problems.length).toBe(2);
    expect(syntax.problems[1]).toContain('"sparkly" is not a style');
  });

  it('can use every syntax that ships with the app', async () => {
    const text =
      '2026-12-05 10:00:00 INFO  started\n' +
      '2026-12-05 10:00:02 ERROR write failed\n';
    const logs = logsMock({
      chunk: () => ({ stamp: 's', text, start: 0, tail: text.length }),
      file: () => ({ stamp: 's', lines: text.split('\n').slice(0, -1) }),
      lines: () => text.split('\n').slice(0, -1),
      fullPath: (relPath) => `/mock/${relPath}`,
      changed: () => {},
    });
    const list = await logs.syntaxList();
    expect(list.length).toBe(5);
    for (const one of list) expect(one.problems).toEqual([]);
    const painted = await logs.filePaint('a.log', 0, 's', 'levels');
    expect(painted.lines).toEqual([0, 1]);
    expect(painted.complete).toBe(2);
    expect(painted.spans[0]).toEqual([0, 0, 19, 4]);

    const spec = {
      query: 'error',
      regex: false,
      matchCase: false,
      invert: false,
      levels: [],
    };
    expect((await logs.fileFilter('a.log', 's', spec)).total).toBe(1);
    const rows = await logs.fileFilterRows('a.log', 's', spec, 0, 10, 'levels');
    expect(rows).toEqual([
      {
        line: 2,
        text: '2026-12-05 10:00:02 ERROR write failed',
        spans: [[20, 25]],
        rule: 1,
        paint: [[0, 19, 4]],
      },
    ]);
    const marks = await logs.fileMarks('a.log', 's', 'levels');
    expect([marks.errors, marks.warnings, marks.parts]).toEqual([
      1,
      0,
      [[500, 'error']],
    ]);
  });
});
