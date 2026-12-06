import { describe, expect, it } from 'vitest';
import { fromNow, inspect, inspectLabel, lengthOf } from './inspect';

// The 5th of December 2026, 13:27:05.333 UTC, in a place that is five and
// a half hours ahead of UTC.
const NOW = 1_796_477_225_333;
const options = { now: NOW, offsetOf: () => 330 };

const read = (text: string) => inspect(text, options);
// The rows of the reading of `text` that has the title `title`, as an
// object from label to value.
const rowsOf = (text: string, title: string) => {
  const reading = read(text).find((one) => one.title === title);
  return reading
    ? Object.fromEntries(reading.rows.map((row) => [row.label, row.value]))
    : null;
};

describe('inspect', () => {
  it('reads a Unix time in seconds', () => {
    expect(rowsOf('1796473625', 'Unix time in seconds')).toEqual({
      'Local time': '2026-12-05 17:57:05 +05:30',
      UTC: '2026-12-05T12:27:05Z',
      'From now': '1 hour ago',
    });
  });

  it('reads a Unix time in the unit its size fits', () => {
    expect(rowsOf('1796473625333', 'Unix time in milliseconds')?.UTC).toBe(
      '2026-12-05T12:27:05.333Z',
    );
    expect(rowsOf('1796473625333123', 'Unix time in microseconds')?.UTC).toBe(
      '2026-12-05T12:27:05.333123Z',
    );
    expect(rowsOf('1796473625333123456', 'Unix time in nanoseconds')?.UTC).toBe(
      '2026-12-05T12:27:05.333123456Z',
    );
    expect(rowsOf('1796473625.25', 'Unix time in seconds')?.UTC).toBe(
      '2026-12-05T12:27:05.25Z',
    );
  });

  it('does not read a small number as a time', () => {
    expect(read('12345678').map((one) => one.title)).toEqual(['Number']);
    expect(read('99999999').map((one) => one.title)).toEqual(['Number']);
  });

  it('reads a date that names its time zone', () => {
    expect(rowsOf('2026-12-05T12:27:05.333Z', 'Date')).toEqual({
      'Unix time in seconds': '1796473625.333',
      'Unix time in milliseconds': '1796473625333',
      'Local time': '2026-12-05 17:57:05.333 +05:30',
      UTC: '2026-12-05T12:27:05.333Z',
      'From now': '1 hour ago',
    });
    expect(
      rowsOf('05/Dec/2026:14:27:05 +0200', 'Date')?.['Unix time in seconds'],
    ).toBe('1796473625');
    expect(
      rowsOf('Sat, 05 Dec 2026 12:27:05 GMT', 'Date')?.['Unix time in seconds'],
    ).toBe('1796473625');
  });

  it('reads a date without a time zone as local time', () => {
    expect(
      rowsOf('2026-12-05 17:57:05', 'Date in local time')?.[
        'Unix time in seconds'
      ],
    ).toBe('1796473625');
  });

  it('does not read a date that does not exist', () => {
    expect(read('2026-06-31 10:00:00')).toEqual([]);
    expect(read('2026-12-05 25:00:00')).toEqual([]);
  });

  it('formats JSON', () => {
    expect(rowsOf('{"a":1,"b":[true]}', 'JSON, 2 keys')).toEqual({
      Formatted: '{\n  "a": 1,\n  "b": [\n    true\n  ]\n}',
    });
    expect(read('[1]')[0].title).toBe('JSON, 1 item');
    expect(read('{not json}')).toEqual([]);
  });

  it('reads a JSON Web Token without checking its signature', () => {
    const part = (value: unknown) =>
      btoa(JSON.stringify(value))
        .replace(/=+$/, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
    const token = [
      part({ alg: 'HS256', typ: 'JWT' }),
      part({ sub: 'u-1', exp: 1796480826 }),
      'c2lnbmF0dXJl',
    ].join('.');
    const rows = rowsOf(token, 'JSON Web Token, signature not checked');
    expect(rows?.Header).toBe('{\n  "alg": "HS256",\n  "typ": "JWT"\n}');
    expect(rows?.Payload).toContain('"sub": "u-1"');
    expect(rows?.['Expires (exp)']).toBe(
      '2026-12-05 19:57:06 +05:30, in 1 hour',
    );
  });

  it('lists the parts of a URL, decoded', () => {
    expect(
      rowsOf('https://example.com:8443/a%20b/c?q=x%26y&n=1#top', 'URL'),
    ).toEqual({
      Scheme: 'https',
      Host: 'example.com',
      Port: '8443',
      Path: '/a b/c',
      '?q': 'x&y',
      '?n': '1',
      Fragment: 'top',
    });
  });

  it('decodes URL-encoded text', () => {
    expect(rowsOf('name%3Dvalue%20one', 'URL-encoded text')).toEqual({
      Decoded: 'name=value one',
    });
    expect(read('100%')).toEqual([]);
  });

  it('unescapes the characters after a backslash', () => {
    expect(
      rowsOf(
        'failed\\n\\tat run (a.js:1)\\u00e9',
        'Text with escaped characters',
      ),
    ).toEqual({ Unescaped: 'failed\n\tat run (a.js:1)é' });
  });

  it('decodes Base64 that holds text', () => {
    expect(rowsOf('aGVsbG8gd29ybGQ=', 'Base64')).toEqual({
      Text: 'hello world',
    });
    // Bytes that are not text.
    expect(read('accepted')).toEqual([]);
    expect(read('/w8AAQ==')).toEqual([]);
  });

  it('reads the version of a UUID, and its time when it has one', () => {
    expect(rowsOf('3f2b8c1e-9d4a-4c7b-8a55-0123456789ab', 'UUID')).toEqual({
      Version: '4, random',
    });
    // The first 48 bits of a version 7 are milliseconds since 1970.
    const seven = `${(1796473625333).toString(16).padStart(12, '0')}`;
    const rows = rowsOf(
      `${seven.slice(0, 8)}-${seven.slice(8)}-7abc-8def-0123456789ab`,
      'UUID',
    );
    expect(rows?.['Made at, utc']).toBe('2026-12-05T12:27:05.333Z');
    // A version 1 made at the start of 1970.
    expect(
      rowsOf('13814000-1dd2-11b2-8000-0123456789ab', 'UUID')?.['Made at, utc'],
    ).toBe('1970-01-01T00:00:00.000Z');
  });

  it('reads the time of a ULID', () => {
    // Ten characters that stand for 1796473625333 in base 32.
    let ms = 1796473625333;
    let time = '';
    for (let at = 0; at < 10; at++) {
      time = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[ms % 32] + time;
      ms = Math.floor(ms / 32);
    }
    expect(rowsOf(`${time}ABCDEFGHJKMNPQRS`, 'ULID')?.['Made at, utc']).toBe(
      '2026-12-05T12:27:05.333Z',
    );
    // 26 such characters whose time is far outside the years read.
    expect(read('7ZZZZZZZZZZZZZZZZZZZZZZZZZ')).toEqual([]);
  });

  it('shows a number in three notations and as what it often is', () => {
    expect(rowsOf('1048576', 'Number')).toEqual({
      Decimal: '1,048,576',
      Hexadecimal: '0x100000',
      Binary: '10000 00000000 00000000',
      'As a size in bytes': '1.00 MB',
      'As seconds': '12 d 3 h',
      'As milliseconds': '17 min 28 s',
    });
    expect(rowsOf('0xff', 'Number')?.Decimal).toBe('255');
    expect(rowsOf('0b1010', 'Number')?.Decimal).toBe('10');
    expect(rowsOf('404', 'Number')?.['As a status of HTTP']).toBe(
      '404 Not Found',
    );
  });

  it('leaves out the spaces around the text', () => {
    expect(read('  404\n')[0].title).toBe('Number');
    expect(read('   ')).toEqual([]);
    expect(read('plain words')).toEqual([]);
  });
});

describe('fromNow', () => {
  it('names the longest unit that fits', () => {
    expect(fromNow(NOW - 90_000, NOW)).toBe('1 minute ago');
    expect(fromNow(NOW + 3 * 86_400_000, NOW)).toBe('in 3 days');
    expect(fromNow(NOW + 500, NOW)).toBe('now');
  });
});

describe('lengthOf', () => {
  it('gives the two largest units', () => {
    expect(lengthOf(1250)).toBe('1 s 250 ms');
    expect(lengthOf(86_400_000)).toBe('1 d 0 h');
    expect(lengthOf(0)).toBe('0 ms');
  });
});

describe('inspectLabel', () => {
  it('cuts a long text and a text of several lines', () => {
    expect(inspectLabel(' 1796473625 ')).toBe('Inspect “1796473625”');
    expect(inspectLabel('a'.repeat(30))).toBe(`Inspect “${'a'.repeat(24)}…”`);
    expect(inspectLabel('{\n"a": 1}')).toBe('Inspect “{…”');
  });
});
