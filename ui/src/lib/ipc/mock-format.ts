// The formatters of the mock backend. The mock starts no program. It has
// stand-ins that change a text by a few fixed rules, which is enough for
// formatting on a save, formatting with the keys and the Formatters
// section of the settings to be used and tested in a browser.
//
// Which formatters are installed.
//   - Go has `gofmt`, which cannot format a part of a file.
//   - Python has `ruff` and `black`, which both can.
//   - C and C++, Rust, TypeScript and JavaScript, and Svelte have none.
//
// What a stand-in does to a line it formats.
//   - The spaces and tabs at the end of the line are removed.
//   - `=` and `:=` between two letters or digits get a space on each
//     side, so `x:=1` becomes `x := 1`.
//   - In a Go file, every two spaces at the start of the line become one
//     tab.
// The number of lines stays the same.
//
// When a stand-in fails. A text with a line that holds `@@` is not
// formatted. The error names the stand-in and the line, as the error of a
// real formatter does.
//
// For the end-to-end test.
//   - `window.__mockFormat` lists every call of `formatText`: the path,
//     the lines that were asked for, and the formatter that ran.
//   - With `window.__mockFormatSlow` set to a number, `formatText` answers
//     after that many milliseconds.

import type { Api, FormatHunk, Formatter, FormatterFamily } from './types';

const installed = (name: string, ranges: boolean): Formatter => ({
  name,
  program: `/usr/local/bin/${name}`,
  version: `${name} 1.0.0 (mock)`,
  ranges,
});

const FAMILIES: FormatterFamily[] = [
  {
    family: 'cpp',
    label: 'C and C++',
    endings: ['c', 'h', 'cc', 'cpp', 'cxx', 'hh', 'hpp', 'hxx'],
    formatters: [],
  },
  { family: 'rust', label: 'Rust', endings: ['rs'], formatters: [] },
  {
    family: 'go',
    label: 'Go',
    endings: ['go'],
    formatters: [installed('gofmt', false)],
  },
  {
    family: 'script',
    label: 'TypeScript and JavaScript',
    endings: ['ts', 'mts', 'cts', 'tsx', 'js', 'mjs', 'cjs', 'jsx'],
    formatters: [],
  },
  {
    family: 'python',
    label: 'Python',
    endings: ['py', 'pyi'],
    formatters: [installed('ruff', true), installed('black', true)],
  },
  {
    family: 'svelte',
    label: 'Svelte',
    endings: ['svelte'],
    formatters: [],
  },
];

// What the stand-in was asked, for the end-to-end test.
type Asked = {
  path: string;
  lines: { first: number; last: number } | null;
  formatter: string;
};
function asked(): Asked[] {
  const state = window as any;
  return (state.__mockFormat ??= []);
}

// The line `line` as a stand-in formats it. `tabs` is true for a Go file.
function formatted(line: string, tabs: boolean): string {
  let text = line.replace(/[ \t]+$/, '').replace(/(\w)(:?=)(\w)/g, '$1 $2 $3');
  if (!tabs) return text;
  const indent = /^( {2})+/.exec(text)?.[0] ?? '';
  text = '\t'.repeat(indent.length / 2) + text.slice(indent.length);
  return text;
}

export const formatMock: Pick<Api, 'formatStatus' | 'formatText'> = {
  async formatStatus() {
    return FAMILIES;
  },
  async formatText(relPath, text, lines, formatter) {
    const wait = Number((window as any).__mockFormatSlow ?? 0);
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    const ending = relPath.split('.').pop()?.toLowerCase() ?? '';
    const family = FAMILIES.find((one) => one.endings.includes(ending));
    const found =
      family?.formatters.find((one) => one.name === formatter) ??
      family?.formatters[0];
    if (!family || !found)
      throw {
        code: 'no_formatter',
        message: family
          ? `No formatter for ${family.label} is installed.`
          : 'There is no formatter for this kind of file.',
      };
    asked().push({ path: relPath, lines, formatter: found.name });
    const old = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
    const broken = old.findIndex((line) => line.includes('@@'));
    if (broken >= 0)
      throw {
        code: 'format_failed',
        message: `${found.name}: ${relPath}:${broken + 1}:1: expected declaration`,
      };
    // The lines to format, as positions in `old`.
    let from = 0;
    let to = old.length - 1;
    if (lines && found.ranges) {
      from = lines.first - 1;
      to = Math.min(lines.last - 1, to);
    }
    const hunks: FormatHunk[] = [];
    for (let at = from; at <= to; at++) {
      const line = formatted(old[at], family.family === 'go');
      if (line === old[at]) continue;
      const last = hunks[hunks.length - 1];
      // A changed line right below a changed line is part of the same
      // change.
      if (last && last.at + last.removed === at) {
        last.removed++;
        last.added.push(line);
      } else hunks.push({ at, removed: 1, added: [line] });
    }
    return {
      formatter: found.name,
      hunks,
      whole: !!lines && !found.ranges,
    };
  },
};
