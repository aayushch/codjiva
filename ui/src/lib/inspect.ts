// Reads a piece of selected text as the things it may stand for: a Unix
// time, a date, JSON, a JSON Web Token, a URL, encoded text, an identifier
// with a time in it, or a number. `inspect` returns one `Reading` for each
// that fits. InspectPopover.svelte shows the readings, and the source views
// offer the command "Inspect" for a selection that has at least one.
//
// Nothing here asks the network or the core. Every reading is worked out
// from the text alone.

// One way to read the text.
//   - `title` says what the text was read as.
//   - `rows` are the values of that reading. Each has a `label` and a
//     `value`, and the popover lets the user copy the value. A value may
//     have several lines.
export type Reading = {
  title: string;
  rows: { label: string; value: string }[];
};

// What `inspect` needs to know of the moment and the place it runs in.
//   - `now` is the present time in milliseconds since the start of 1970.
//   - `offsetOf` gives how many minutes local time is ahead of UTC at the
//     time `ms`, in milliseconds since the start of 1970. It is negative
//     west of Greenwich.
export type InspectOptions = {
  now: number;
  offsetOf: (ms: number) => number;
};

const HERE: InspectOptions = {
  get now() {
    return Date.now();
  },
  offsetOf: (ms) => -new Date(ms).getTimezoneOffset(),
};

// A moment: `ms` is in milliseconds since the start of 1970, and `fraction`
// is the digits of the part of a second as the text gave them, which may be
// more than three, or empty.
type Moment = { ms: number; fraction: string };

const two = (value: number) => String(value).padStart(2, '0');

// The date and the time of `moment` as a clock that is `offset` minutes
// ahead of UTC shows them, such as "2026-12-05 18:57:05.333 +05:30".
function clock(moment: Moment, offset: number): string {
  const at = new Date(moment.ms + offset * 60_000);
  const sign = offset < 0 ? '-' : '+';
  const ahead = Math.abs(offset);
  return (
    `${at.getUTCFullYear()}-${two(at.getUTCMonth() + 1)}-` +
    `${two(at.getUTCDate())} ${two(at.getUTCHours())}:` +
    `${two(at.getUTCMinutes())}:${two(at.getUTCSeconds())}` +
    `${moment.fraction ? '.' + moment.fraction : ''} ` +
    `${sign}${two(Math.floor(ahead / 60))}:${two(ahead % 60)}`
  );
}

// The same moment in UTC, such as "2026-12-05T13:27:05.333Z".
function utc(moment: Moment): string {
  const at = new Date(moment.ms);
  return (
    `${at.getUTCFullYear()}-${two(at.getUTCMonth() + 1)}-` +
    `${two(at.getUTCDate())}T${two(at.getUTCHours())}:` +
    `${two(at.getUTCMinutes())}:${two(at.getUTCSeconds())}` +
    `${moment.fraction ? '.' + moment.fraction : ''}Z`
  );
}

const SPANS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86_400_000],
  ['month', 30 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
];

// How far `ms` is from `now`, in words such as "3 hours ago" or "in 2
// days". The longest unit that fits at least once is used. Less than a
// second either way is "now".
export function fromNow(ms: number, now: number): string {
  const apart = ms - now;
  const span = SPANS.find(([, length]) => Math.abs(apart) >= length);
  if (!span) return 'now';
  return new Intl.RelativeTimeFormat('en', { numeric: 'always' }).format(
    Math.trunc(apart / span[1]),
    span[0],
  );
}

// The rows every reading of a moment has.
const momentRows = (moment: Moment, options: InspectOptions) => [
  {
    label: 'Local time',
    value: clock(moment, options.offsetOf(moment.ms)),
  },
  { label: 'UTC', value: utc(moment) },
  { label: 'From now', value: fromNow(moment.ms, options.now) },
];

// The units a Unix time is written in. A Unix time counts from the start
// of 1970. `below` is the first count that is too large for the unit, and
// `digits` is how many of the last digits are the part of a second.
const UNIX_UNITS: { name: string; below: bigint; digits: number }[] = [
  { name: 'seconds', below: 10n ** 11n, digits: 0 },
  { name: 'milliseconds', below: 10n ** 14n, digits: 3 },
  { name: 'microseconds', below: 10n ** 17n, digits: 6 },
  { name: 'nanoseconds', below: 10n ** 20n, digits: 9 },
];
// The smallest count of seconds that is read as a Unix time: a day in
// March 1973. A smaller number is far more often a plain number.
const UNIX_FROM = 10n ** 8n;

// Reads `text` as a Unix time.
//   - A whole number is read in the unit its size fits: seconds up to 11
//     digits, then milliseconds, microseconds and nanoseconds.
//   - A number with a point is read as seconds.
// Null for anything else, and for a count of seconds before March 1973.
function unixTime(text: string, options: InspectOptions): Reading | null {
  const parts = /^(\d{9,19})(?:\.(\d{1,9}))?$/.exec(text);
  if (!parts) return null;
  const count = BigInt(parts[1]);
  const unit = parts[2]
    ? UNIX_UNITS[0]
    : UNIX_UNITS.find((one) => count < one.below);
  if (!unit || count >= unit.below) return null;
  const whole = parts[1].slice(0, parts[1].length - unit.digits);
  if (!whole || BigInt(whole) < UNIX_FROM) return null;
  const fraction = parts[2] ?? parts[1].slice(parts[1].length - unit.digits);
  const moment = {
    ms: Number(whole) * 1000 + Number(fraction.padEnd(3, '0').slice(0, 3)),
    fraction,
  };
  return {
    title: `Unix time in ${unit.name}`,
    rows: momentRows(moment, options),
  };
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

// How many minutes ahead of UTC the zone `zone` is: "Z", "GMT", "UTC", or
// hours and minutes with a sign, such as "+05:30" and "-0800".
function zoneMinutes(zone: string): number {
  const parts = /^([+-])(\d\d):?(\d\d)$/.exec(zone);
  if (!parts) return 0;
  const minutes = Number(parts[2]) * 60 + Number(parts[3]);
  return parts[1] === '-' ? -minutes : minutes;
}

// The fields of a date that was read from text. `month` counts from 1.
// `zone` is null for a date that names no time zone.
type DateFields = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  fraction: string;
  zone: string | null;
};

// The three notations of a date that `dateFields` reads. Each is put
// together from a pattern for the date, one for the time and one for the
// time zone.
const ISO_DATE = new RegExp(
  String.raw`^(\d{4})-(\d\d)-(\d\d)[T ]` +
    String.raw`(\d\d):(\d\d)(?::(\d\d)(?:[.,](\d{1,9}))?)?` +
    String.raw`\s*(Z|[+-]\d\d:?\d\d)?$`,
);
const LOG_DATE = new RegExp(
  String.raw`^(\d\d)/([A-Z][a-z]{2})/(\d{4}):` +
    String.raw`(\d\d):(\d\d):(\d\d) ([+-]\d{4})$`,
);
const MAIL_DATE = new RegExp(
  String.raw`^(?:[A-Z][a-z]{2}, )?(\d{1,2}) ([A-Z][a-z]{2}) (\d{4}) ` +
    String.raw`(\d\d):(\d\d):(\d\d) (GMT|UTC|[+-]\d{4})$`,
);

// The fields of the date `text` is written as, or null. Three notations
// are read:
//   - ISO 8601, with "T" or a space between the date and the time, such
//     as "2026-12-05T13:27:05.333Z" and "2026-12-05 13:27:05";
//   - the notation of web server logs, "05/Dec/2026:13:27:05 +0000";
//   - the notation of mail and HTTP, "Sat, 05 Dec 2026 13:27:05 GMT".
function dateFields(text: string): DateFields | null {
  const iso = ISO_DATE.exec(text);
  if (iso)
    return {
      year: Number(iso[1]),
      month: Number(iso[2]),
      day: Number(iso[3]),
      hour: Number(iso[4]),
      minute: Number(iso[5]),
      second: Number(iso[6] ?? 0),
      fraction: iso[7] ?? '',
      zone: iso[8] ?? null,
    };
  const log = LOG_DATE.exec(text);
  const mail = MAIL_DATE.exec(text);
  const named = log ?? mail;
  if (!named) return null;
  return {
    year: Number(named[3]),
    month: MONTHS.indexOf(named[2]) + 1,
    day: Number(named[1]),
    hour: Number(named[4]),
    minute: Number(named[5]),
    second: Number(named[6]),
    fraction: '',
    zone: named[7],
  };
}

// Reads `text` as a date with a time (see `dateFields`). A date that names
// no time zone is taken as local time. Null for text that is not such a
// date, and for a date that does not exist, such as the 31st of June.
function dateText(text: string, options: InspectOptions): Reading | null {
  const fields = dateFields(text);
  if (!fields) return null;
  const { year, month, day, hour, minute, second } = fields;
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const back = new Date(asUtc);
  if (
    month < 1 ||
    back.getUTCDate() !== day ||
    back.getUTCMonth() !== month - 1 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return null;
  // For local time, the offset is the one that holds at that local time.
  // It is read at the moment the first guess gives, which is right except
  // within the hours around a change of the clocks.
  const offset =
    fields.zone === null
      ? options.offsetOf(asUtc - options.offsetOf(asUtc) * 60_000)
      : zoneMinutes(fields.zone);
  const ms =
    asUtc -
    offset * 60_000 +
    Number(fields.fraction.padEnd(3, '0').slice(0, 3));
  const moment = { ms, fraction: fields.fraction };
  const seconds = Math.floor(ms / 1000);
  return {
    title: fields.zone === null ? 'Date in local time' : 'Date',
    rows: [
      {
        label: 'Unix time in seconds',
        value: `${seconds}${fields.fraction ? '.' + fields.fraction : ''}`,
      },
      { label: 'Unix time in milliseconds', value: String(ms) },
      ...momentRows(moment, options),
    ],
  };
}

// `value` as JSON over several lines, indented by two spaces.
const pretty = (value: unknown) => JSON.stringify(value, null, 2);

// Reads `text` as a JSON object or a JSON array. Null for anything else.
function jsonText(text: string): Reading | null {
  if (!/^[[{]/.test(text)) return null;
  try {
    const value = JSON.parse(text);
    const size = Array.isArray(value)
      ? `${value.length} ${value.length === 1 ? 'item' : 'items'}`
      : `${Object.keys(value).length} ${
          Object.keys(value).length === 1 ? 'key' : 'keys'
        }`;
    return {
      title: `JSON, ${size}`,
      rows: [{ label: 'Formatted', value: pretty(value) }],
    };
  } catch {
    return null;
  }
}

// The text that `encoded` holds as Base64, in the usual alphabet or in the
// one for URLs, with or without "=" at its end. Null when `encoded` is not
// Base64 or the bytes it holds are not UTF-8 text.
function fromBase64(encoded: string): string | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) return null;
  const bare = encoded.replace(/=+$/, '');
  if (bare.length % 4 === 1) return null;
  const usual = bare.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const bytes = Uint8Array.from(
      atob(usual.padEnd(Math.ceil(usual.length / 4) * 4, '=')),
      (char) => char.charCodeAt(0),
    );
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

// The claims of a JSON Web Token that hold a Unix time in seconds, and what
// each means.
const TOKEN_TIMES: [string, string][] = [
  ['exp', 'Expires (exp)'],
  ['iat', 'Issued (iat)'],
  ['nbf', 'Not valid before (nbf)'],
];

// Reads `text` as a JSON Web Token: three parts with a point between them,
// of which the first two are JSON in Base64. The signature, which is the
// third part, is not checked. Null for anything else.
function webToken(text: string, options: InspectOptions): Reading | null {
  const parts = /^([\w-]+)\.([\w-]+)\.[\w-]*$/.exec(text);
  if (!parts) return null;
  try {
    const header = JSON.parse(fromBase64(parts[1]) ?? '');
    const payload = JSON.parse(fromBase64(parts[2]) ?? '');
    if (typeof header?.alg !== 'string' || typeof payload !== 'object')
      return null;
    const rows = [
      { label: 'Header', value: pretty(header) },
      { label: 'Payload', value: pretty(payload) },
    ];
    for (const [claim, label] of TOKEN_TIMES) {
      if (typeof payload?.[claim] !== 'number') continue;
      const moment = { ms: payload[claim] * 1000, fraction: '' };
      rows.push({
        label,
        value:
          `${clock(moment, options.offsetOf(moment.ms))}, ` +
          fromNow(moment.ms, options.now),
      });
    }
    return { title: 'JSON Web Token, signature not checked', rows };
  } catch {
    return null;
  }
}

// `text` with every "%" and two hexadecimal digits replaced by the
// character they stand for. Null when they are not valid UTF-8.
function unpercent(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

// Reads `text` as a URL with a scheme and "//", and lists its parts. The
// parts are shown decoded. Null for anything else.
function urlText(text: string): Reading | null {
  if (!/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const rows = [
    { label: 'Scheme', value: url.protocol.replace(/:$/, '') },
    { label: 'Host', value: url.hostname },
  ];
  if (url.port) rows.push({ label: 'Port', value: url.port });
  if (url.pathname && url.pathname !== '/')
    rows.push({
      label: 'Path',
      value: unpercent(url.pathname) ?? url.pathname,
    });
  for (const [name, value] of url.searchParams)
    rows.push({ label: `?${name}`, value });
  if (url.hash)
    rows.push({
      label: 'Fragment',
      value: unpercent(url.hash.slice(1)) ?? url.hash.slice(1),
    });
  return { title: 'URL', rows };
}

// Reads `text` as text in which some characters are written as "%" and two
// hexadecimal digits. Null when it has no such character.
function percentText(text: string): Reading | null {
  if (!/%[0-9A-Fa-f]{2}/.test(text)) return null;
  const decoded = unpercent(text);
  if (decoded === null || decoded === text) return null;
  return {
    title: 'URL-encoded text',
    rows: [{ label: 'Decoded', value: decoded }],
  };
}

// What stands for each character after a backslash.
const ESCAPES: Record<string, string> = {
  n: '\n',
  t: '\t',
  r: '\r',
  '"': '"',
  "'": "'",
  '\\': '\\',
  '/': '/',
};
const ESCAPE = /\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[ntr"'\\/])/g;

// Reads `text` as text with characters written after a backslash, as they
// are in a string of a program: "\n", "\t", "\"", "é" and the like. A
// log often holds a stack trace this way. Null when it has none.
function escapedText(text: string): Reading | null {
  if (!text.match(ESCAPE)) return null;
  const plain = text.replace(ESCAPE, (_, code: string) =>
    code.length > 1
      ? String.fromCharCode(parseInt(code.slice(1), 16))
      : ESCAPES[code],
  );
  return {
    title: 'Text with escaped characters',
    rows: [{ label: 'Unescaped', value: plain }],
  };
}

// True for a control character other than a tab, a line feed and a
// carriage return.
function isControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127
  );
}

// Reads `text` as Base64 that holds text. Null when `text` is shorter than
// eight characters, is a number, or holds bytes that are not text one can
// read: bytes that are not UTF-8, or control characters other than a tab
// and the ends of lines.
function base64Text(text: string): Reading | null {
  if (text.length < 8 || /^\d+$/.test(text)) return null;
  const decoded = fromBase64(text);
  if (!decoded || [...decoded].some(isControl)) return null;
  return { title: 'Base64', rows: [{ label: 'Text', value: decoded }] };
}

// What each version of a UUID is made from.
const UUID_KINDS: Record<string, string> = {
  '1': '1, made from a time and a network address',
  '3': '3, made from a name with MD5',
  '4': '4, random',
  '5': '5, made from a name with SHA-1',
  '6': '6, made from a time, ordered by it',
  '7': '7, made from a time, ordered by it',
  '8': '8, custom',
};
// The milliseconds from the start of the calendar a UUID of version 1 or 6
// counts from, the 15th of October 1582, to the start of 1970.
const UUID_EPOCH_MS = 12_219_292_800_000n;

// A UUID. Its groups are the first eight digits, the next four, the
// digit of the version, and the three digits after it.
const UUID = new RegExp(
  '^([0-9a-f]{8})-([0-9a-f]{4})-([1-8])([0-9a-f]{3})' +
    '-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  'i',
);

// Reads `text` as a UUID, and gives the time it was made at when its
// version keeps one (1, 6 and 7). Null for anything else.
function uuidText(text: string, options: InspectOptions): Reading | null {
  const parts = UUID.exec(text);
  if (!parts) return null;
  const [, first, second, version, third] = parts;
  const rows = [{ label: 'Version', value: UUID_KINDS[version] }];
  // Versions 1 and 6 count steps of 100 nanoseconds, in 60 bits that the
  // two versions keep in a different order.
  const steps =
    version === '1'
      ? BigInt(`0x${third}${second}${first}`)
      : version === '6'
        ? BigInt(`0x${first}${second}${third}`)
        : null;
  const ms =
    steps !== null
      ? Number(steps / 10_000n - UUID_EPOCH_MS)
      : version === '7'
        ? parseInt(first + second, 16)
        : null;
  if (ms !== null)
    rows.push(
      ...momentRows(
        { ms, fraction: String(ms % 1000).padStart(3, '0') },
        options,
      ).map((row) => ({
        ...row,
        label: `Made at, ${row.label.toLowerCase()}`,
      })),
    );
  return { title: 'UUID', rows };
}

// The 32 characters a ULID is written with, in the order of their values.
const ULID_DIGITS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// A ULID is read as one only when the time in it is between March 1973 and
// the year 2100, in milliseconds since the start of 1970. Other text of 26
// such characters is far more often a word or a key.
const ULID_FROM_MS = 10 ** 11;
const ULID_TO_MS = 4_102_444_800_000;

// Reads `text` as a ULID: 26 characters, of which the first ten are the
// time it was made at. Null for anything else.
function ulidText(text: string, options: InspectOptions): Reading | null {
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(text)) return null;
  let ms = 0;
  for (const digit of text.slice(0, 10).toUpperCase())
    ms = ms * 32 + ULID_DIGITS.indexOf(digit);
  if (ms < ULID_FROM_MS || ms > ULID_TO_MS) return null;
  const moment = { ms, fraction: String(ms % 1000).padStart(3, '0') };
  return {
    title: 'ULID',
    rows: momentRows(moment, options).map((row) => ({
      ...row,
      label: `Made at, ${row.label.toLowerCase()}`,
    })),
  };
}

// What the status codes of HTTP mean.
const HTTP_STATUS: Record<number, string> = {
  100: 'Continue',
  101: 'Switching Protocols',
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  206: 'Partial Content',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  411: 'Length Required',
  412: 'Precondition Failed',
  413: 'Content Too Large',
  414: 'URI Too Long',
  415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable',
  418: "I'm a teapot",
  422: 'Unprocessable Content',
  425: 'Too Early',
  426: 'Upgrade Required',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  431: 'Request Header Fields Too Large',
  451: 'Unavailable For Legal Reasons',
  499: 'Client Closed Request',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
  505: 'HTTP Version Not Supported',
  507: 'Insufficient Storage',
  511: 'Network Authentication Required',
};

const SIZES = ['KB', 'MB', 'GB', 'TB', 'PB', 'EB'];

// `bytes` as a size with two decimals, such as "1.50 MB". A unit is 1024
// of the unit below it, as everywhere in the app.
function sizeOf(bytes: number): string {
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < SIZES.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(2)} ${SIZES[unit]}`;
}

const LENGTHS: [string, number][] = [
  ['d', 86_400_000],
  ['h', 3_600_000],
  ['min', 60_000],
  ['s', 1000],
  ['ms', 1],
];

// `ms` milliseconds as a length of time in its two largest units, such as
// "1 d 2 h", "3 min 5 s" and "1 s 250 ms".
export function lengthOf(ms: number): string {
  const first = LENGTHS.findIndex(([, length]) => ms >= length);
  if (first < 0) return '0 ms';
  const parts = [];
  let rest = ms;
  for (const [name, length] of LENGTHS.slice(first, first + 2)) {
    parts.push(`${Math.floor(rest / length)} ${name}`);
    rest %= length;
  }
  return parts.join(' ');
}

// `digits` with a space after every `size` of them, counted from the
// right.
const grouped = (digits: string, size: number, mark: string) =>
  digits.replace(new RegExp(`\\B(?=(.{${size}})+$)`, 'g'), mark);

// Reads `text` as a whole number: decimal, hexadecimal after "0x", or
// binary after "0b". The number is shown in all three notations, and as
// what a number of its size often is: a size in bytes, a length of time,
// a status code of HTTP. Null for anything else, and for a number of more
// than 64 bits.
function numberText(text: string): Reading | null {
  const parts = /^(?:0x([0-9a-f]{1,16})|0b([01]{1,64})|(\d{1,20}))$/i.exec(
    text,
  );
  if (!parts) return null;
  const value = parts[1]
    ? BigInt(`0x${parts[1]}`)
    : parts[2]
      ? BigInt(`0b${parts[2]}`)
      : BigInt(parts[3]);
  if (value >= 2n ** 64n) return null;
  const rows = [
    { label: 'Decimal', value: grouped(value.toString(), 3, ',') },
    { label: 'Hexadecimal', value: `0x${value.toString(16).toUpperCase()}` },
    { label: 'Binary', value: grouped(value.toString(2), 8, ' ') },
  ];
  const plain = Number(value);
  if (value >= 1024n)
    rows.push({ label: 'As a size in bytes', value: sizeOf(plain) });
  if (value >= 60n && value < 10n ** 12n)
    rows.push({ label: 'As seconds', value: lengthOf(plain * 1000) });
  if (value >= 1000n && value < 10n ** 15n)
    rows.push({ label: 'As milliseconds', value: lengthOf(plain) });
  if (parts[3] && HTTP_STATUS[plain])
    rows.push({
      label: 'As a status of HTTP',
      value: `${plain} ${HTTP_STATUS[plain]}`,
    });
  return { title: 'Number', rows };
}

// Every reading of `text` that fits, with spaces around the text left out.
// The list is empty when none fits.
//
// Text with escaped characters is not offered for JSON, because the
// formatted JSON shows the same characters.
export function inspect(
  text: string,
  options: InspectOptions = HERE,
): Reading[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const json = jsonText(trimmed);
  const readings = [
    unixTime(trimmed, options),
    dateText(trimmed, options),
    webToken(trimmed, options),
    json,
    urlText(trimmed),
    percentText(trimmed),
    json ? null : escapedText(trimmed),
    base64Text(trimmed),
    uuidText(trimmed, options),
    ulidText(trimmed, options),
    numberText(trimmed),
  ];
  return readings.filter((reading) => reading !== null);
}

// The start of `text` for the label of a command, with "…" when the text
// is longer than `INSPECT_LABEL_CHARS` characters or has several lines.
const INSPECT_LABEL_CHARS = 24;
export function inspectLabel(text: string): string {
  const line = text.trim().split('\n')[0];
  const cut = line.length > INSPECT_LABEL_CHARS || line !== text.trim();
  return `Inspect “${line.slice(0, INSPECT_LABEL_CHARS)}${cut ? '…' : ''}”`;
}
