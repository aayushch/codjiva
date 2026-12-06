import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fileIconOf } from './file-icon';

describe('fileIconOf', () => {
  it('gives a header and a source file of C++ different marks', () => {
    expect(fileIconOf('LogWriter.cpp')).toEqual({ mark: 'C++' });
    expect(fileIconOf('LogWriter.cc')).toEqual({ mark: 'C++' });
    expect(fileIconOf('LogWriter.h')).toEqual({ mark: 'h' });
    expect(fileIconOf('LogWriter.hpp')).toEqual({ mark: 'h' });
    expect(fileIconOf('spool.c')).toEqual({ mark: 'C' });
  });

  it('names a language by a mark of one or two letters', () => {
    expect(fileIconOf('handler.go')).toEqual({ mark: 'go' });
    expect(fileIconOf('pack.py')).toEqual({ mark: 'py' });
    expect(fileIconOf('panel.tsx')).toEqual({ mark: 'ts' });
    expect(fileIconOf('package.json')).toEqual({ mark: '{}' });
  });

  it('gives a shape to a file that is not code of a language with a mark', () => {
    expect(fileIconOf('README.md')).toEqual({ shape: 'doc' });
    expect(fileIconOf('settings.yaml')).toEqual({ shape: 'config' });
    expect(fileIconOf('logo.png')).toEqual({ shape: 'image' });
    expect(fileIconOf('build.gradle')).toEqual({ shape: 'build' });
    expect(fileIconOf('parser.scala')).toEqual({ shape: 'code' });
  });

  it('counts a known whole name before the extension', () => {
    expect(fileIconOf('CMakeLists.txt')).toEqual({ shape: 'build' });
    expect(fileIconOf('notes.txt')).toEqual({ shape: 'doc' });
    expect(fileIconOf('Makefile')).toEqual({ shape: 'build' });
    expect(fileIconOf('Gemfile')).toEqual({ mark: 'rb' });
  });

  it('counts capital and small letters of the extension as the same', () => {
    expect(fileIconOf('MAIN.CPP')).toEqual({ mark: 'C++' });
    expect(fileIconOf('Photo.JPG')).toEqual({ shape: 'image' });
  });

  it('gives the plain file shape to a name that says nothing', () => {
    expect(fileIconOf('LICENSE')).toEqual({ shape: 'file' });
    expect(fileIconOf('go.mod')).toEqual({ shape: 'file' });
    expect(fileIconOf('.gitignore')).toEqual({ shape: 'file' });
    expect(fileIconOf('archive.')).toEqual({ shape: 'file' });
  });

  it('has an icon for every extension and every file name the core names', () => {
    // Each row of the two tables in lang.rs starts with an extension or a
    // file name: `("cpp", "C++", "cpp"),`.
    const table = readFileSync(
      new URL('../../../crates/codjiva-core/src/lang.rs', import.meta.url),
      'utf8',
    );
    const [extensions, names] = table
      .split('const BY_NAME')
      .map((part) =>
        [...part.matchAll(/^\s*\("([^"]+)", "[^"]+", "[^"]*"\),$/gm)].map(
          (row) => row[1],
        ),
      );
    expect(extensions.length).toBeGreaterThan(70);
    expect(names.length).toBeGreaterThan(8);
    const plain = (name: string) =>
      JSON.stringify(fileIconOf(name)) === JSON.stringify({ shape: 'file' });
    expect(extensions.filter((one) => plain(`a.${one}`))).toEqual([]);
    expect(names.filter(plain)).toEqual([]);
  });
});
