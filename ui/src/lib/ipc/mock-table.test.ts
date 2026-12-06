import { describe, expect, it } from 'vitest';
import { parseSyntax } from './mock-logs';
import { tableMock } from './mock-table';

const SYNTAX = `
name = "Shop log"
start = '^\\d{4}-'

[record]
pattern = '^(?P<time>\\S+ \\S+) (?P<level>\\w+)\\s+(?P<took>\\d+)ms (?P<message>.*)$'

[[record.field]]
name = "time"
type = "time"

[[record.field]]
name = "took"
type = "number"
`;

const LINES = [
  '2026-12-05 10:00:00 INFO  12ms started',
  '2026-12-05 10:00:01 WARN  900ms disk is nearly full',
  '2026-12-05 10:00:02 ERROR 7ms write failed',
  '\tat write (store.go:12)',
  '2026-12-05 10:00:03 INFO  100ms fine again',
];

// The table commands of the mock over one file, `shop.log`, with the
// syntax above.
function table() {
  return tableMock({
    file: (relPath) =>
      relPath === 'shop.log' ? { stamp: 's1', lines: LINES } : null,
    syntax: () => parseSyntax(SYNTAX),
  });
}

const all = { sort: null, filters: [], search: '' };

describe('the table of the mock backend', () => {
  it('has one row for each entry, with the fields of the record as columns', async () => {
    const mock = table();
    const info = await mock.tableOpen('shop.log', 's1', 'shop');
    expect(info.rows).toBe(4);
    expect(info.lines).toBe(5);
    expect(info.columns.map((column) => column.name)).toEqual([
      'time',
      'level',
      'took',
      'message',
    ]);
    const page = await mock.tableRows('shop.log', all, 0, 10);
    expect(page.total).toBe(4);
    expect(page.rows[2].cells).toEqual([
      '2026-12-05 10:00:02',
      'ERROR',
      '7',
      'write failed',
    ]);
    // The entry of two lines says that it has one more line.
    expect(page.rows[2].more).toBe(1);
    expect(page.rows[3].line).toBe(5);
  });

  it('sorts a number column by its numbers and filters by a value', async () => {
    const mock = table();
    await mock.tableOpen('shop.log', 's1', 'shop');
    const sorted = await mock.tableRows(
      'shop.log',
      { ...all, sort: { column: 2, descending: true } },
      0,
      10,
    );
    expect(sorted.rows.map((row) => row.cells[2])).toEqual([
      '900',
      '100',
      '12',
      '7',
    ]);
    const filtered = await mock.tableRows(
      'shop.log',
      { ...all, filters: [{ column: 1, op: 'is', value: 'INFO' }] },
      0,
      10,
    );
    expect(filtered.rows.map((row) => row.row)).toEqual([0, 3]);
    const slow = await mock.tableRows(
      'shop.log',
      { ...all, filters: [{ column: 2, op: 'greater', value: '50' }] },
      0,
      10,
    );
    expect(slow.total).toBe(2);
  });

  it('counts the values of a column and gives the whole text of a row', async () => {
    const mock = table();
    await mock.tableOpen('shop.log', 's1', 'shop');
    const levels = await mock.tableStats('shop.log', all, 1);
    expect(levels.count).toBe(4);
    expect(levels.distinct).toBe(3);
    expect(levels.top[0]).toEqual(['INFO', 2]);
    const took = await mock.tableStats('shop.log', all, 2);
    expect(took.numbers?.min).toBe(7);
    expect(took.numbers?.max).toBe(900);
    const record = await mock.tableRecord('shop.log', 2);
    expect(record.text).toBe(`${LINES[2]}\n${LINES[3]}`);
    expect(record.line).toBe(3);
  });

  it('refuses a file whose table was not opened', async () => {
    await expect(table().tableRows('shop.log', all, 0, 10)).rejects.toEqual(
      expect.objectContaining({ code: 'no_table' }),
    );
  });
});
