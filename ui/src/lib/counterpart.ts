// Switching between a C or C++ header and its source file, kept apart from
// the components so it can be tested.
//
// The words in this file: the "counterpart" of a header is the source file
// that has the same name in front of the extension, and the counterpart of
// a source file is the header with that name. `src/LogWriter.cpp` and
// `include/LogWriter.h` are counterparts of each other.

// The extensions of headers and of source files. When two files are equally
// good counterparts, the one whose extension comes first in its list is
// taken.
const HEADERS = ['h', 'hpp', 'hh', 'hxx'];
const SOURCES = ['cpp', 'cc', 'cxx', 'c'];

// A path cut into the names of its folders, the name of the file in front
// of its last dot, and the extension in small letters. A file without a dot
// has an empty extension.
function partsOf(path: string): {
  folders: string[];
  stem: string;
  extension: string;
} {
  const names = path.split('/');
  const name = names.pop() ?? '';
  const dot = name.lastIndexOf('.');
  return {
    folders: names,
    stem: dot > 0 ? name.slice(0, dot) : name,
    extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : '',
  };
}

// The extensions a counterpart of the file at `path` can have. The list is
// empty for a file that is neither a header nor a source file.
function wantedExtensions(path: string): string[] {
  const { extension } = partsOf(path);
  if (HEADERS.includes(extension)) return SOURCES;
  if (SOURCES.includes(extension)) return HEADERS;
  return [];
}

// What the counterpart of the file at `path` is called in the interface:
// "source file" for a header and "header" for a source file. Null for a
// file that is neither, which has no counterpart.
export function counterpartWord(path: string): 'header' | 'source file' | null {
  const wanted = wantedExtensions(path);
  if (!wanted.length) return null;
  return wanted === HEADERS ? 'header' : 'source file';
}

// The file names a counterpart of the file at `path` can have, such as
// `LogWriter.h`, `LogWriter.hpp`, `LogWriter.hh` and `LogWriter.hxx` for
// `src/LogWriter.cpp`. The list is empty for a file that has no counterpart.
export function counterpartNames(path: string): string[] {
  const { stem } = partsOf(path);
  return wantedExtensions(path).map((extension) => `${stem}.${extension}`);
}

// How many folder names the two lists share, counted from the start of
// both, plus how many they share counted from the end of both. A folder
// name is counted once, so two equal lists share each name once.
function sharedFolders(a: string[], b: string[]): number {
  const shorter = Math.min(a.length, b.length);
  let fromStart = 0;
  while (fromStart < shorter && a[fromStart] === b[fromStart]) fromStart++;
  let fromEnd = 0;
  while (
    fromEnd < shorter - fromStart &&
    a[a.length - 1 - fromEnd] === b[b.length - 1 - fromEnd]
  )
    fromEnd++;
  return fromStart + fromEnd;
}

// The counterpart of the file at `path`, chosen from `candidates`, or null
// when none of them is one. `candidates` are paths of files of the
// workspace. A candidate counts when its file name is one of
// `counterpartNames(path)`, with capital and small letters counted as the
// same.
//
// When several candidates count, they are compared in this order.
//   - A file in the same folder as `path` is taken first.
//   - Otherwise the file whose folders share the most names with the
//     folders of `path` is taken (see `sharedFolders`). For
//     `src/mail/Parcel.cpp` that is `include/mail/Parcel.h` and not
//     `include/Parcel.h`.
//   - Of two files that share as many names, the one whose extension comes
//     first in HEADERS or SOURCES is taken.
//   - Of two files that are still equal, the one whose path comes first in
//     the alphabet is taken.
export function bestCounterpart(
  path: string,
  candidates: string[],
): string | null {
  const wanted = wantedExtensions(path);
  const mine = partsOf(path);
  const ranked = candidates
    .map((candidate) => {
      const parts = partsOf(candidate);
      return {
        candidate,
        counts:
          parts.stem.toLowerCase() === mine.stem.toLowerCase() &&
          wanted.includes(parts.extension),
        sameFolder: parts.folders.join('/') === mine.folders.join('/'),
        shared: sharedFolders(parts.folders, mine.folders),
        extension: wanted.indexOf(parts.extension),
      };
    })
    .filter((one) => one.counts)
    .sort(
      (a, b) =>
        Number(b.sameFolder) - Number(a.sameFolder) ||
        b.shared - a.shared ||
        a.extension - b.extension ||
        (a.candidate < b.candidate ? -1 : a.candidate > b.candidate ? 1 : 0),
    );
  return ranked[0]?.candidate ?? null;
}
