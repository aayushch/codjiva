import { describe, expect, it } from 'vitest';
import {
  bestCounterpart,
  counterpartNames,
  counterpartWord,
} from './counterpart';

describe('counterpartNames', () => {
  it('lists the headers a source file can have, and the source files of a header', () => {
    expect(counterpartNames('src/LogWriter.cpp')).toEqual([
      'LogWriter.h',
      'LogWriter.hpp',
      'LogWriter.hh',
      'LogWriter.hxx',
    ]);
    expect(counterpartNames('include/LogWriter.H')).toEqual([
      'LogWriter.cpp',
      'LogWriter.cc',
      'LogWriter.cxx',
      'LogWriter.c',
    ]);
  });

  it('keeps the dots in front of the extension', () => {
    expect(counterpartNames('spool.index.c')[0]).toBe('spool.index.h');
  });

  it('lists nothing for a file that is neither a header nor a source file', () => {
    expect(counterpartNames('internal/orders/handler.go')).toEqual([]);
    expect(counterpartNames('Makefile')).toEqual([]);
    expect(counterpartNames('.h')).toEqual([]);
  });
});

describe('counterpartWord', () => {
  it('names the kind of file the switch goes to', () => {
    expect(counterpartWord('src/LogWriter.cpp')).toBe('header');
    expect(counterpartWord('include/LogWriter.hpp')).toBe('source file');
    expect(counterpartWord('README.md')).toBeNull();
  });
});

describe('bestCounterpart', () => {
  it('takes the file in the same folder first', () => {
    expect(
      bestCounterpart('src/sinks/FileSink.cpp', [
        'include/sinks/FileSink.h',
        'src/sinks/FileSink.hpp',
      ]),
    ).toBe('src/sinks/FileSink.hpp');
  });

  it('takes the file whose folders share the most names', () => {
    expect(
      bestCounterpart('src/mail/Parcel.cpp', [
        'include/Parcel.h',
        'include/mail/Parcel.h',
      ]),
    ).toBe('include/mail/Parcel.h');
    expect(
      bestCounterpart('inbox/include/Spool.h', [
        'outbox/src/Spool.cpp',
        'inbox/src/Spool.cpp',
      ]),
    ).toBe('inbox/src/Spool.cpp');
  });

  it('takes the earlier extension, and then the earlier path, among equal files', () => {
    expect(
      bestCounterpart('include/Spool.h', ['a/Spool.c', 'b/Spool.cpp']),
    ).toBe('b/Spool.cpp');
    expect(
      bestCounterpart('include/Spool.h', ['b/Spool.cpp', 'a/Spool.cpp']),
    ).toBe('a/Spool.cpp');
  });

  it('counts capital and small letters of the name as the same', () => {
    expect(bestCounterpart('src/spool.cpp', ['src/Spool.H'])).toBe(
      'src/Spool.H',
    );
  });

  it('finds nothing among files of another name or kind', () => {
    expect(
      bestCounterpart('src/Spool.cpp', ['src/Spool.cc', 'src/SpoolTest.h']),
    ).toBeNull();
    expect(bestCounterpart('src/Spool.cpp', [])).toBeNull();
    expect(bestCounterpart('README.md', ['README.h'])).toBeNull();
  });
});
