import { describe, expect, it, vi } from 'vitest';
import { closeColours, colourBlocks, openColours } from './highlight-blocks';
import { KEPT_CHUNKS, SourceFile, SourceFiles } from './source-file';
import type { SourceDeps } from './source-file';

// A file of `count` lines whose line with the index i is `line i`, in
// chunks of `size` lines, and the things a SourceFile asks for, with a
// record of what was asked.
//   - `read` has the number of every chunk that was read as a whole.
//   - `added` has the number of every chunk that was read from a later
//     place, for the lines that were added to it.
//   - `grow(more, unfinished)` adds `more` lines to the end of the file
//     and returns what the core would say of the file then. With
//     `unfinished` true, the last line of the file has only its first two
//     characters and no line feed.
//
// The place of a line in the file is counted in characters, where the
// core counts bytes.
function fileOf(
  count: number,
  size: number,
  highlighter = '',
  unfinished = false,
) {
  const read: number[] = [];
  const added: number[] = [];
  const coloured: number[] = [];
  const closed: number[] = [];
  let stamp = 'a';
  let reached = 0;
  let lines = count;
  let open = unfinished;
  // The text of the line with the index `at`, with its line feed.
  const lineOf = (at: number) =>
    open && at === lines - 1 ? 'li' : `line ${at}\n`;
  // The place at which the line with the index `to` starts.
  const placeOf = (to: number) => {
    let place = 0;
    for (let at = 0; at < to; at++) place += lineOf(at).length;
    return place;
  };
  const chunksOf = () => {
    const chunks: number[] = [];
    for (let first = 0; first < lines; first += size) chunks.push(first);
    return chunks;
  };
  const infoOf = () => ({
    relPath: 'a.go',
    highlighter,
    bytes: placeOf(lines),
    lines,
    stamp: 'a',
    chunks: chunksOf(),
    finalFeed: true,
  });
  const deps: SourceDeps = {
    async chunk(_path, chunk, _stamp, from) {
      const first = chunk * size;
      const to = Math.min(lines, first + size);
      const [start, end] = [placeOf(first), placeOf(to)];
      let text = '';
      for (let at = first; at < to; at++) text += lineOf(at);
      const part = from != null && from >= start && from <= end;
      (part ? added : read).push(chunk);
      if (part) text = text.slice(from - start);
      const begin = part ? from : start;
      const feed = text.lastIndexOf('\n');
      return {
        stamp,
        chunk,
        text,
        cut: chunk === 0 && !part ? [1] : [],
        start: begin,
        end,
        tail: text.endsWith('\n') ? end : feed < 0 ? begin : begin + feed + 1,
      };
    },
    open: () => 7,
    // A colouring that puts each line in a <b>, and that can colour a chunk
    // only when the chunk in front of it was read, as the real one does.
    async colour(_session, first, texts, wanted) {
      if (first > reached) return null;
      coloured.push(first);
      reached = Math.max(reached, first + 1);
      const lines = texts[0].trimEnd().split('\n');
      return {
        html: [wanted[0] ? lines.map((line) => `<b>${line}</b>`) : null],
        reached,
      };
    },
    close: (session) => void closed.push(session),
  };
  const file = new SourceFile(infoOf(), deps);
  return {
    file,
    read,
    added,
    coloured,
    closed,
    changeOnDisk: () => (stamp = 'b'),
    forget: () => (reached = 0),
    grow(more: number, unfinished = false) {
      lines += more;
      open = unfinished;
      return infoOf();
    },
  };
}

describe('SourceFile', () => {
  it('finds the chunk of a line', () => {
    const { file } = fileOf(25_000, 10_000);
    expect(file.chunkOf(0)).toBe(0);
    expect(file.chunkOf(9_999)).toBe(0);
    expect(file.chunkOf(10_000)).toBe(1);
    expect(file.chunkOf(24_999)).toBe(2);
    expect(file.chunkOf(99_999)).toBe(2);
    expect(file.linesOfChunk(2)).toEqual([20_000, 25_000]);
  });

  it('reads only the chunk of the lines that are asked for', async () => {
    const { file, read } = fileOf(50_000, 10_000);
    expect(file.count).toBe(50_000);
    expect(file.htmlOf(0)).toBeUndefined();
    await file.want(24_000, 24_100);
    expect(read).toEqual([2]);
    expect(file.textOf(24_001)).toBe('line 24000');
    expect(file.htmlOf(24_000)).toBe('line 24000');
    expect(file.endingOf(24_000)).toBe('lf');
    expect(file.has(24_000, 24_100)).toBe(true);
    expect(file.textOf(1)).toBeUndefined();
    // Lines that are in memory are not read again.
    await file.want(25_000, 25_100);
    expect(read).toEqual([2]);
    // Lines in two chunks read both, and a range past the end of the file
    // reads its last chunk.
    await file.want(39_990, 40_010);
    expect(read).toEqual([2, 3, 4]);
    await file.want(90_000, 90_100);
    expect(read).toEqual([2, 3, 4]);
    expect(file.textOf(50_000)).toBe('line 49999');
  });

  it('reads the chunk beside the view before the view reaches it', async () => {
    const { file, read } = fileOf(50_000, 10_000);
    // In the middle of a chunk, nothing beside it is read.
    await file.want(15_000, 15_100);
    expect(read).toEqual([1]);
    // Near the end of the chunk, the next one is read as well.
    await file.want(18_500, 18_600);
    await Promise.resolve();
    expect(read).toEqual([1, 2]);
    // Near the start of the chunk, the one before is read as well.
    await file.want(10_100, 10_200);
    await Promise.resolve();
    expect(read).toEqual([1, 2, 0]);
    // The first chunk has none before it, and the last none after it.
    await file.want(0, 100);
    await file.want(49_900, 50_000);
    await Promise.resolve();
    expect(read).toEqual([1, 2, 0, 4]);
  });

  it('names the lines of which the core gave only the start', async () => {
    const { file } = fileOf(10, 10);
    await file.want(0, 10);
    expect(file.isCut(1)).toBe(true);
    expect(file.isCut(2)).toBe(false);
  });

  it('colours a chunk after the chunks in front of it were read', async () => {
    const { file, read, coloured } = fileOf(50_000, 10_000, 'go');
    await file.settled(45_000, 45_010);
    expect(file.htmlOf(45_000)).toBe('<b>line 45000</b>');
    // The chunks 0 to 3 were given to the highlighter on the way. Chunk 4
    // is the one that is kept and coloured.
    expect(coloured).toEqual([0, 1, 2, 3, 4]);
    expect(file.has(0, 10)).toBe(false);
    // A chunk that was reached before is coloured without reading more.
    const before = read.length;
    await file.settled(25_000, 25_010);
    expect(read.length).toBe(before + 1);
    expect(coloured).toEqual([0, 1, 2, 3, 4, 2]);
    expect(file.htmlOf(25_000)).toBe('<b>line 25000</b>');
  });

  it('reads the file from its start again when the highlighter lost it', async () => {
    const { file, coloured, forget } = fileOf(30_000, 10_000, 'go');
    await file.settled(25_000, 25_010);
    forget();
    await file.settled(15_000, 15_010);
    expect(coloured).toEqual([0, 1, 2, 0, 1]);
    expect(file.htmlOf(15_000)).toBe('<b>line 15000</b>');
  });

  it('keeps a file without a grammar plain and reads nothing more', async () => {
    const { file, read, coloured } = fileOf(50_000, 10_000);
    await file.settled(45_000, 45_010);
    expect(read).toEqual([4]);
    expect(coloured).toEqual([]);
    expect(file.htmlOf(45_000)).toBe('line 45000');
  });

  it('drops the chunks that were asked for longest ago', async () => {
    const size = 10_000;
    const { file } = fileOf(20 * size, size);
    // The middle of each chunk, so that no chunk beside it is read.
    for (let chunk = 0; chunk < KEPT_CHUNKS + 2; chunk++)
      await file.want(chunk * size + 5000, chunk * size + 5001);
    expect(file.has(5000, 5001)).toBe(false);
    expect(file.has(size + 5000, size + 5001)).toBe(false);
    expect(file.has(2 * size + 5000, 2 * size + 5001)).toBe(true);
    const last = (KEPT_CHUNKS + 1) * size + 5000;
    expect(file.has(last, last + 1)).toBe(true);
  });

  it('says that it is stale when the file changed on disk', async () => {
    const { file, changeOnDisk } = fileOf(30_000, 10_000);
    let told = 0;
    file.onChange = () => told++;
    await file.want(5000, 5010);
    expect(file.stale).toBe(false);
    changeOnDisk();
    await file.want(25_000, 25_010);
    expect(file.stale).toBe(true);
    expect(file.has(25_000, 25_010)).toBe(false);
    expect(told).toBe(2);
  });
});

describe('SourceFile with the real highlighter', () => {
  // A Go file whose block comment starts in chunk 0 and ends in chunk 1.
  // Only the grammar state from the end of chunk 0 tells the highlighter
  // that the first lines of chunk 1 are a comment.
  it('colours a comment that goes on from the chunk before', async () => {
    const size = 500;
    const lines = ['package a', '/* a comment that'];
    while (lines.length < size + 2) lines.push('still the comment');
    lines.push('ends here */', 'func b() {}');
    const text = lines.map((line) => line + '\n');
    const deps: SourceDeps = {
      chunk: async (_path, chunk) => ({
        stamp: 's',
        chunk,
        text: text.slice(chunk * size, (chunk + 1) * size).join(''),
        cut: [],
        start: 0,
        end: 0,
        tail: 0,
      }),
      open: openColours,
      colour: colourBlocks,
      close: closeColours,
    };
    const file = new SourceFile(
      {
        relPath: 'a.go',
        highlighter: 'go',
        bytes: 1,
        lines: lines.length,
        stamp: 's',
        chunks: [0, size],
        finalFeed: true,
      },
      deps,
    );
    await file.settled(size, size + 4);
    expect(file.htmlOf(size)).toBe(
      '<span class="tk-comment">still the comment</span>',
    );
    expect(file.htmlOf(size + 2)).toBe(
      '<span class="tk-comment">ends here */</span>',
    );
    expect(file.htmlOf(size + 3)).toContain(
      '<span class="tk-keyword">func</span>',
    );
    file.close();
  });
});

describe('a SourceFile whose file is added to', () => {
  it('keeps its chunks and reads only the added lines', async () => {
    const { file, read, added, grow } = fileOf(25_000, 10_000);
    await file.want(24_000, 24_100);
    expect(read).toEqual([2]);
    let told = 0;
    file.onChange = () => told++;
    file.grow(grow(10));
    expect(file.count).toBe(25_010);
    expect(told).toBe(1);
    await vi.waitFor(() => expect(file.htmlOf(25_009)).toBe('line 25009'));
    expect(file.htmlOf(24_050)).toBe('line 24050');
    expect([read, added]).toEqual([[2], [2]]);
    expect(file.stale).toBe(false);
  });

  it('does nothing when the file is as long as it was', async () => {
    const { file, read, added, grow } = fileOf(25_000, 10_000);
    await file.want(24_000, 24_100);
    file.grow(grow(0));
    await Promise.resolve();
    expect([read, added]).toEqual([[2], []]);
  });

  it('reads a last line again that had no line feed', async () => {
    const { file, grow } = fileOf(15, 10, '', true);
    await file.want(10, 15);
    expect(file.htmlOf(14)).toBe('li');
    file.grow(grow(2));
    await vi.waitFor(() => expect(file.htmlOf(16)).toBe('line 16'));
    expect(file.htmlOf(13)).toBe('line 13');
    expect(file.htmlOf(14)).toBe('line 14');
    expect(file.htmlOf(15)).toBe('line 15');
    expect(file.textOf(15)).toBe('line 14');
    expect(file.endingOf(14)).toBe('lf');
  });

  it('reads a chunk that is new when its lines are asked for', async () => {
    const { file, read, added, grow } = fileOf(19, 10);
    await file.want(15, 19);
    file.grow(grow(5));
    expect(file.linesOfChunk(1)).toEqual([10, 20]);
    expect(file.chunkOf(22)).toBe(2);
    await vi.waitFor(() => expect(file.htmlOf(19)).toBe('line 19'));
    // Chunk 0 was read with chunk 1 because the lines are near it.
    expect([read, added]).toEqual([[0, 1], [1]]);
    expect(file.htmlOf(22)).toBeUndefined();
    await file.want(20, 24);
    expect(read).toEqual([0, 1, 2]);
    expect(file.htmlOf(23)).toBe('line 23');
  });

  it('does not read a chunk that is not in memory', async () => {
    const { file, read, added, grow } = fileOf(25_000, 10_000);
    await file.want(0, 100);
    file.grow(grow(10));
    await Promise.resolve();
    expect([read, added]).toEqual([[0], []]);
  });

  it('reads the lines of every addition, also of one made meanwhile', async () => {
    const { file, added, grow } = fileOf(15, 10);
    await file.want(10, 15);
    file.grow(grow(1));
    file.grow(grow(1));
    await vi.waitFor(() => expect(file.htmlOf(16)).toBe('line 16'));
    expect(added).toEqual([1, 1]);
  });

  it('shows added lines without colours until the chunk is coloured again', async () => {
    const { file, coloured, grow } = fileOf(15, 10, 'go');
    await file.settled(10, 15);
    expect(file.htmlOf(14)).toBe('<b>line 14</b>');
    // What line 17 is drawn as, every time the view is told to draw.
    const drawn: (string | undefined)[] = [];
    file.onChange = () => drawn.push(file.htmlOf(17));
    file.grow(grow(3));
    await vi.waitFor(() => expect(file.htmlOf(17)).toBe('<b>line 17</b>'));
    expect(drawn).toContain('line 17');
    expect(file.htmlOf(14)).toBe('<b>line 14</b>');
    expect(coloured.filter((chunk) => chunk === 1).length).toBe(2);
  });

  it('is stale when the file changed in another way meanwhile', async () => {
    const { file, grow, changeOnDisk } = fileOf(15, 10);
    await file.want(10, 15);
    changeOnDisk();
    file.grow(grow(1));
    await vi.waitFor(() => expect(file.stale).toBe(true));
  });
});

describe('SourceFile.startOf', () => {
  const bytesOf = (text: string) => new TextEncoder().encode(text).length;
  // A file that is not coloured and has one chunk for each text of
  // `texts`, with the places of its chunks counted in bytes.
  function textFile(texts: string[]) {
    const firstLines: number[] = [];
    const starts: number[] = [];
    let [lines, bytes] = [0, 0];
    for (const text of texts) {
      firstLines.push(lines);
      starts.push(bytes);
      lines += text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
      bytes += bytesOf(text);
    }
    const info = {
      relPath: 'a.log',
      highlighter: '',
      bytes,
      lines,
      stamp: 'a',
      chunks: firstLines,
      finalFeed: true,
    };
    return new SourceFile(info, {
      async chunk(_path, chunk) {
        const end = starts[chunk] + bytesOf(texts[chunk]);
        return {
          stamp: 'a',
          chunk,
          text: texts[chunk],
          cut: [],
          start: starts[chunk],
          end,
          tail: end,
        };
      },
      open: () => 0,
      colour: async () => null,
      close: () => {},
    });
  }

  it('gives the byte at which a line starts', async () => {
    const file = textFile(['one\nné\r\n日本\n', 'a😀b\nlast']);
    await file.want(0, 5);
    // "one\n" has 4 bytes, "né\r\n" has 5, and the third line has 7.
    expect(file.startOf(1)).toBe(0);
    expect(file.startOf(2)).toBe(4);
    expect(file.startOf(3)).toBe(9);
    // The fourth line is the first line of the second chunk.
    expect(file.startOf(4)).toBe(16);
    expect(file.startOf(5)).toBe(16 + 7);
  });

  it('gives the same byte whatever line was asked about before', async () => {
    const { file } = fileOf(25_000, 10_000);
    await file.want(0, 25_000);
    // The line with the index i is `line i` with a line feed.
    const placeOf = (line: number) => {
      let place = 0;
      for (let at = 0; at < line - 1; at++) place += `line ${at}\n`.length;
      return place;
    };
    for (const line of [9_000, 9_001, 8_990, 3, 9_999, 10_001, 24_000, 1])
      expect(file.startOf(line)).toBe(placeOf(line));
  });

  it('gives nothing while the chunk of the line is not in memory', async () => {
    const { file } = fileOf(25_000, 10_000);
    await file.want(24_000, 24_100);
    expect(file.startOf(5)).toBeNull();
    expect(file.startOf(24_001)).not.toBeNull();
  });

  it('gives nothing behind a line that may hold bytes that are not text', async () => {
    const file = textFile(['fine\nbad � here\nafter\n', 'next\nmore\n']);
    await file.want(0, 5);
    expect(file.startOf(3)).toBeNull();
    // The line itself and the lines in front of it start where they do.
    expect(file.startOf(2)).toBe(5);
    expect(file.startOf(1)).toBe(0);
    expect(file.startOf(3)).toBeNull();
    // The next chunk is counted from its own start.
    expect(file.startOf(4)).toBe(5 + 13 + 6);
    expect(file.startOf(5)).toBe(5 + 13 + 6 + 5);
  });

  it('keeps counting right after lines were added to the chunk', async () => {
    const { file, grow } = fileOf(15, 10);
    await file.want(10, 15);
    const before = file.startOf(15);
    file.grow(grow(3));
    await vi.waitFor(() => expect(file.htmlOf(17)).toBe('line 17'));
    expect(file.startOf(15)).toBe(before);
    expect(file.startOf(18)).toBe(
      before! + 'line 14\nline 15\nline 16\n'.length,
    );
  });
});

describe('SourceFiles', () => {
  it('keeps the files used last and closes the others', () => {
    const files = new SourceFiles(2);
    const [a, b, c, again] = [1, 2, 3, 4].map(() => fileOf(1, 1).file);
    const closedOf = (file: SourceFile) => {
      let closed = false;
      file.onChange = () => (closed = true);
      return () => closed;
    };
    const [aClosed, bClosed] = [closedOf(a), closedOf(b)];
    files.keep('a', a);
    files.keep('b', b);
    expect(files.get('a')).toBe(a);
    files.keep('c', c);
    // `b` was used longest ago.
    expect(files.get('b')).toBeNull();
    expect(bClosed()).toBe(true);
    expect(files.get('a')).toBe(a);
    // Another state of the same file takes the place of the kept one.
    files.keep('a', again);
    expect(aClosed()).toBe(true);
    expect(files.get('a')).toBe(again);
    files.delete('a');
    expect(files.get('a')).toBeNull();
  });
});
