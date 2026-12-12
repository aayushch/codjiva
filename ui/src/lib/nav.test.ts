import { describe, expect, it } from 'vitest';
import type { NavReference } from './ipc';
import {
  byFile,
  hasPrototypes,
  importAt,
  lineAsked,
  previewParts,
  splitPath,
  wordAt,
} from './nav';

describe('wordAt', () => {
  const line = '\treturn h.Flush(ctx), $total2';
  const word = (column: number) => {
    const found = wordAt(line, column);
    return found ? line.slice(found.start, found.end) : null;
  };

  it('finds the name the column is inside, at its start and at its end', () => {
    expect(word(line.indexOf('Flush'))).toBe('Flush');
    expect(word(line.indexOf('Flush') + 2)).toBe('Flush');
    expect(word(line.indexOf('Flush') + 5)).toBe('Flush');
    expect(word(line.indexOf('$total2') + 3)).toBe('$total2');
  });

  it('finds nothing on punctuation, on a number and outside the line', () => {
    expect(word(0)).toBeNull();
    expect(word(line.indexOf(',') + 1)).toBeNull();
    expect(wordAt('x = 42;', 5)).toBeNull();
    expect(wordAt('', 3)).toBeNull();
  });

  it('counts letters of other alphabets as part of a name', () => {
    const found = wordAt('größe = 1', 2);
    expect(found).toEqual({ start: 0, end: 5 });
  });
});

describe('previewParts', () => {
  it('cuts a line around the name and drops the indentation', () => {
    expect(previewParts('\t\treturn h.Flush(ctx)', 11, 16)).toEqual({
      before: 'return h.',
      name: 'Flush',
      after: '(ctx)',
    });
  });

  it('shows the whole line when the columns point outside it', () => {
    expect(previewParts('  a long line that was cut', 400, 405)).toEqual({
      before: 'a long line that was cut',
      name: '',
      after: '',
    });
  });
});

describe('byFile', () => {
  it('groups references and keeps the order the files came in', () => {
    const ref = (path: string, line: number): NavReference => ({
      path,
      line,
      column: 0,
      endColumn: 1,
      role: 'use',
      text: '',
    });
    const groups = byFile([ref('b.go', 4), ref('a.go', 1), ref('b.go', 9)]);
    expect(
      groups.map((g) => [g.path, g.references.map((r) => r.line)]),
    ).toEqual([
      ['b.go', [4, 9]],
      ['a.go', [1]],
    ]);
  });
});

describe('paths', () => {
  it('knows which files can have a prototype apart from a body', () => {
    expect(hasPrototypes('src/LogWriter.cpp')).toBe(true);
    expect(hasPrototypes('include/LogWriter.H')).toBe(true);
    expect(hasPrototypes('internal/orders/handler.go')).toBe(false);
    expect(hasPrototypes('Makefile')).toBe(false);
  });

  it('splits a path into its name and its folder', () => {
    expect(splitPath('internal/orders/handler.go')).toEqual({
      name: 'handler.go',
      folder: 'internal/orders',
    });
    expect(splitPath('go.mod')).toEqual({ name: 'go.mod', folder: '' });
  });
});

describe('lineAsked', () => {
  it('reads a whole number above 0 as a line', () => {
    expect(lineAsked('42', 100)).toBe(42);
    expect(lineAsked(' 7 ', null)).toBe(7);
  });

  it('gives the last line for a number past the end of the file', () => {
    expect(lineAsked('5000', 310)).toBe(310);
    expect(lineAsked('5000', null)).toBe(5000);
  });

  it('reads nothing from text that is not a line number', () => {
    for (const text of ['', '0', '12a', '-3', '1.5', 'x'])
      expect(lineAsked(text, 100), text).toBeNull();
  });
});

describe('importAt', () => {
  it('finds the path of an include in quotes and in angle brackets', () => {
    const quoted = '#include "base/Machine.h"';
    expect(importAt(quoted, 12)).toEqual({
      specifier: 'base/Machine.h',
      start: 10,
      end: 24,
    });
    expect(importAt('  #  include <plant/Valve.h>', 20)?.specifier).toBe(
      'plant/Valve.h',
    );
  });

  it('finds the path on its quotes and not outside them', () => {
    const line = '#include "Gauge.h" // the dial';
    expect(importAt(line, 9)?.specifier).toBe('Gauge.h');
    expect(importAt(line, 17)?.specifier).toBe('Gauge.h');
    expect(importAt(line, 3)).toBeNull();
    expect(importAt(line, 22)).toBeNull();
  });

  it('finds the imports of other languages', () => {
    expect(importAt("import { again } from './retry';", 25)?.specifier).toBe(
      './retry',
    );
    expect(importAt("const fs = require('../lib/disk')", 22)?.specifier).toBe(
      '../lib/disk',
    );
    expect(importAt('@import "theme.css";', 10)?.specifier).toBe('theme.css');
  });

  it('finds nothing in text in quotes that is not an import', () => {
    expect(importAt('const name = "base/Machine.h";', 16)).toBeNull();
    expect(importAt('print("#include")', 9)).toBeNull();
  });
});
