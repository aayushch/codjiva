import { describe, expect, it } from 'vitest';
import { Editor, exCommand } from './edit-keys';
import { EditBuffer } from './edit-text';

// An editor for `text`, in which the character "|" says where the caret
// is. The buffer keeps a hundred steps.
function editorOf(text: string, vim = true): Editor {
  const lines = text.split('\n');
  const line = Math.max(
    0,
    lines.findIndex((entry) => entry.includes('|')),
  );
  const col = Math.max(0, lines[line].indexOf('|'));
  return new Editor(new EditBuffer(text.replace('|', ''), 100), vim, {
    line,
    col,
  });
}

// The text of the editor with "|" where the caret is.
function shown(editor: Editor): string {
  const lines = [...editor.buffer.lines];
  const { line, col } = editor.pos;
  lines[line] = lines[line].slice(0, col) + '|' + lines[line].slice(col);
  return lines.join('\n');
}

// Presses keys of the normal mode. The keys are divided by spaces.
// "Esc" is Escape and "C-r" is Control with "r".
function press(editor: Editor, keys: string) {
  for (const key of keys.split(' ')) {
    if (key === 'Esc' && editor.mode === 'insert') editor.escape();
    else if (key === 'Esc') editor.key('Escape');
    else if (key.startsWith('C-')) editor.key(key.slice(2), true);
    else editor.key(key);
  }
}

// Types `text` as the text field of the source view does: every character
// changes the line, and a line break is the Enter key.
function type(editor: Editor, text: string) {
  for (const character of text) {
    if (character === '\n') {
      editor.newline();
      continue;
    }
    const { line, col } = editor.pos;
    const old = editor.buffer.lines[line];
    editor.setLine(old.slice(0, col) + character + old.slice(col), col + 1);
  }
}

// What the editor shows after `keys` were pressed on `text`.
function after(text: string, keys: string): string {
  const editor = editorOf(text);
  press(editor, keys);
  return shown(editor);
}

describe('a file that cannot be changed', () => {
  it('moves the caret and changes nothing', () => {
    const editor = editorOf('o|ne two');
    editor.canEdit = false;
    expect(editor.key('w')).toEqual({ used: true });
    for (const keys of ['x', 'd d', 'c w', 'i', 'o', 'p'])
      expect(
        keys
          .split(' ')
          .map((key) => editor.key(key))
          .pop(),
      ).toEqual({ used: true, ask: 'locked' });
    expect(shown(editor)).toBe('one |two');
    expect(editor.mode).toBe('normal');
  });
});

describe('what was copied', () => {
  it('can be put into another file', () => {
    press(editorOf('o|ne\ntwo'), 'y y');
    expect(after('a|b', 'p')).toBe('ab\n|one');
  });
});

describe('turning the Vim keys on and off', () => {
  it('goes to the insert mode and back to the normal mode', () => {
    const editor = editorOf('on|e');
    editor.setVim(false);
    expect(editor.mode).toBe('insert');
    editor.setLine('one!', 4);
    editor.setVim(true);
    expect(editor.mode).toBe('normal');
    // In the normal mode the caret is on the last character.
    expect(shown(editor)).toBe('one|!');
    press(editor, 'u');
    expect(shown(editor)).toBe('on|e');
  });
});

describe('moving in the normal mode', () => {
  it('moves by characters and stays inside the line', () => {
    expect(after('a|bc', 'h')).toBe('|abc');
    expect(after('a|bc', 'h h')).toBe('|abc');
    expect(after('a|bc', 'l')).toBe('ab|c');
    expect(after('a|bc', 'l l')).toBe('ab|c');
    expect(after('a|bc', 'ArrowLeft')).toBe('|abc');
    expect(after('a|bc', 'ArrowRight')).toBe('ab|c');
    expect(after('|a😀b', 'l l')).toBe('a😀|b');
    expect(after('a😀|b', 'h')).toBe('a|😀b');
  });

  it('moves by lines and keeps the column', () => {
    expect(after('abc|d\nx\nabcdef', 'j')).toBe('abcd\n|x\nabcdef');
    expect(after('abc|d\nx\nabcdef', 'j j')).toBe('abcd\nx\nabc|def');
    expect(after('abc|d\nx\nabcdef', 'j j k k')).toBe('abc|d\nx\nabcdef');
    expect(after('abc|d\nx', 'k')).toBe('abc|d\nx');
    expect(after('a|b\n\ncd', 'ArrowDown ArrowDown')).toBe('ab\n\nc|d');
  });

  it('goes to the start and the end of a line', () => {
    expect(after('  ab|c', '0')).toBe('|  abc');
    expect(after('  ab|c', '^')).toBe('  |abc');
    expect(after('  |abc', '$')).toBe('  ab|c');
    expect(after('|', '$')).toBe('|');
    // After the key $, the caret stays at the end of the lines it comes
    // to.
    expect(after('|ab\nabcdef\nabc', '$ j j')).toBe('ab\nabcdef\nab|c');
  });

  it('goes to the first and to the last line', () => {
    expect(after('  a\nb\n  c|d', 'g g')).toBe('  |a\nb\n  cd');
    expect(after('  a|b\nb\n  cd', 'G')).toBe('  ab\nb\n  |cd');
  });

  it('moves by words', () => {
    expect(after('|one two', 'w')).toBe('one |two');
    expect(after('one |two\n  three', 'w')).toBe('one two\n  |three');
    expect(after('one t|wo', 'b')).toBe('one |two');
    expect(after('one |two', 'b')).toBe('|one two');
    expect(after('|one two', 'e')).toBe('on|e two');
    expect(after('on|e two', 'e')).toBe('one tw|o');
  });
});

describe('typing with the Vim keys', () => {
  it('starts typing where the key says', () => {
    const typed = (text: string, key: string) => {
      const editor = editorOf(text);
      press(editor, key);
      expect(editor.mode).toBe('insert');
      type(editor, 'X');
      return shown(editor);
    };
    expect(typed('  a|bc', 'i')).toBe('  aX|bc');
    expect(typed('  a|bc', 'a')).toBe('  abX|c');
    expect(typed('  a|bc', 'I')).toBe('  X|abc');
    expect(typed('  a|bc', 'A')).toBe('  abcX|');
    expect(typed('|', 'a')).toBe('X|');
  });

  it('opens a line below and above with the indentation of the line', () => {
    const editor = editorOf('  a|b\nc');
    press(editor, 'o');
    type(editor, 'new');
    expect(shown(editor)).toBe('  ab\n  new|\nc');
    press(editor, 'Esc O');
    type(editor, 'up');
    expect(shown(editor)).toBe('  ab\n  up|\n  new\nc');
  });

  it('goes back to the normal mode with Escape, one character to the left', () => {
    const editor = editorOf('ab|c');
    press(editor, 'i');
    type(editor, 'XY');
    press(editor, 'Esc');
    expect(editor.mode).toBe('normal');
    expect(shown(editor)).toBe('abX|Yc');
    // At the start of a line the caret stays.
    press(editor, '0 i Esc');
    expect(shown(editor)).toBe('|abXYc');
  });

  it('takes back everything typed until Escape with one undo', () => {
    const editor = editorOf('a|b');
    press(editor, 'a');
    type(editor, 'one\ntwo three');
    press(editor, 'Esc');
    expect(shown(editor)).toBe('abone\ntwo thre|e');
    press(editor, 'u');
    expect(shown(editor)).toBe('a|b');
    expect(editor.buffer.dirty).toBe(false);
    press(editor, 'C-r');
    expect(shown(editor)).toBe('abone\ntwo thre|e');
    expect(editor.buffer.dirty).toBe(true);
  });

  it('does not take keys as commands while typing', () => {
    const editor = editorOf('a|b');
    press(editor, 'i');
    expect(editor.key('x')).toEqual({ used: false });
    expect(shown(editor)).toBe('a|b');
  });
});

describe('deleting and putting', () => {
  it('deletes the character at the caret', () => {
    expect(after('a|bc', 'x')).toBe('a|c');
    expect(after('ab|c', 'x')).toBe('a|b');
    expect(after('|', 'x')).toBe('|');
    expect(after('a|😀b', 'x')).toBe('a|b');
    expect(after('|abc', 'x x')).toBe('|c');
  });

  it('deletes a line', () => {
    expect(after('a\n  b|c\n  d', 'd d')).toBe('a\n  |d');
    expect(after('a\n  b|c', 'd d')).toBe('|a');
    expect(after('on|ly', 'd d')).toBe('|');
  });

  it('puts a deleted or copied line below and above', () => {
    expect(after('a|b\n  cd', 'd d p')).toBe('  cd\n|ab');
    expect(after('a|b\n  cd', 'y y p')).toBe('ab\n|ab\n  cd');
    expect(after('ab\n  c|d', 'y y P')).toBe('ab\n  |cd\n  cd');
    // With nothing deleted or copied, `p` does nothing.
    const empty = editorOf('a|b');
    empty.register = null;
    press(empty, 'p');
    expect(shown(empty)).toBe('a|b');
  });

  it('puts deleted characters after and in front of the caret', () => {
    expect(after('|abc', 'x p')).toBe('b|ac');
    expect(after('|abc', 'x l P')).toBe('b|ac');
    expect(after('|one two', 'd w $ p')).toBe('twoone| ');
  });

  it('deletes up to the next word', () => {
    expect(after('|one two', 'd w')).toBe('|two');
    expect(after('o|ne two', 'd w')).toBe('o|two');
    expect(after('one| two', 'd w')).toBe('one|two');
    expect(after('one |two', 'd w')).toBe('one| ');
    expect(after('|price(a)', 'd w')).toBe('|(a)');
    expect(after('|\nnext', 'd w')).toBe('|\nnext');
  });

  it('deletes the word at the caret', () => {
    expect(after('one t|wo three', 'd i w')).toBe('one | three');
    expect(after('one|  two', 'd i w')).toBe('one|two');
    expect(after('a |== b', 'd i w')).toBe('a | b');
    expect(after('|', 'd i w')).toBe('|');
  });

  it('remembers what was deleted', () => {
    const editor = editorOf('one t|wo three');
    press(editor, 'd i w');
    expect(editor.register).toEqual({ text: 'two', linewise: false });
    press(editor, 'd d');
    expect(editor.register).toEqual({ text: 'one  three', linewise: true });
  });
});

describe('changing words', () => {
  it('replaces up to the end of the word and keeps the space after it', () => {
    const editor = editorOf('one t|wo three');
    press(editor, 'c w');
    expect(editor.mode).toBe('insert');
    expect(shown(editor)).toBe('one t| three');
    type(editor, 'en');
    press(editor, 'Esc');
    expect(shown(editor)).toBe('one te|n three');
    expect(editor.register).toEqual({ text: 'wo', linewise: false });
  });

  it('replaces white space up to the next word', () => {
    const editor = editorOf('one|   two');
    press(editor, 'c w');
    expect(shown(editor)).toBe('one|two');
    expect(editor.mode).toBe('insert');
  });

  it('replaces the whole word', () => {
    const editor = editorOf('one t|wo three');
    press(editor, 'c i w');
    type(editor, 'ten');
    press(editor, 'Esc');
    expect(shown(editor)).toBe('one te|n three');
  });

  it('starts typing in an empty line', () => {
    for (const keys of ['c w', 'c i w']) {
      const editor = editorOf('|');
      press(editor, keys);
      expect(editor.mode).toBe('insert');
      type(editor, 'x');
      expect(shown(editor)).toBe('x|');
    }
  });

  it('takes the deleting and the typing back with one undo', () => {
    const editor = editorOf('one t|wo three');
    press(editor, 'c i w');
    type(editor, 'ten');
    press(editor, 'Esc u');
    expect(shown(editor)).toBe('one t|wo three');
    expect(editor.buffer.dirty).toBe(false);
  });
});

describe('undo and redo in the normal mode', () => {
  it('takes back one command at a time', () => {
    const editor = editorOf('|abc\ndef');
    press(editor, 'x j d d');
    expect(shown(editor)).toBe('|bc');
    press(editor, 'u');
    expect(shown(editor)).toBe('bc\n|def');
    press(editor, 'u');
    expect(shown(editor)).toBe('|abc\ndef');
    press(editor, 'u');
    expect(shown(editor)).toBe('|abc\ndef');
    press(editor, 'C-r C-r C-r');
    expect(shown(editor)).toBe('|bc');
  });
});

describe('keys that are not a whole command', () => {
  it('waits for the rest of a command', () => {
    const editor = editorOf('one t|wo');
    expect(editor.key('d')).toEqual({ used: true });
    expect(editor.pending).toBe('d');
    expect(editor.key('i')).toEqual({ used: true });
    expect(editor.pending).toBe('di');
    editor.key('w');
    expect(editor.pending).toBe('');
    // The caret is on the last character, the space.
    expect(shown(editor)).toBe('one| ');
  });

  it('drops a command that does not exist', () => {
    const editor = editorOf('one t|wo');
    expect(editor.key('d')).toEqual({ used: true });
    expect(editor.key('z')).toEqual({ used: true });
    expect(editor.pending).toBe('');
    expect(shown(editor)).toBe('one t|wo');
    // The key after it starts a new command.
    press(editor, 'x');
    expect(shown(editor)).toBe('one t|o');
  });

  it('drops the keys typed so far on Escape', () => {
    const editor = editorOf('a|b');
    editor.key('d');
    expect(editor.key('Escape')).toEqual({ used: true });
    expect(editor.pending).toBe('');
    expect(editor.key('Escape')).toEqual({ used: false });
    press(editor, 'd');
    expect(shown(editor)).toBe('a|b');
  });

  it('uses up every key that types a character', () => {
    const editor = editorOf('a|b');
    expect(editor.key('m')).toEqual({ used: true });
    expect(editor.key('7')).toEqual({ used: true });
    expect(editor.key('Shift')).toEqual({ used: false });
    expect(editor.key('F2')).toEqual({ used: false });
    expect(editor.key('c', true)).toEqual({ used: false });
    expect(shown(editor)).toBe('a|b');
  });

  it('asks the view for the command line and for half a page', () => {
    const editor = editorOf('a|b');
    expect(editor.key(':')).toEqual({ used: true, ask: 'command' });
    expect(editor.key('d', true)).toEqual({ used: true, ask: 'halfPageDown' });
    expect(editor.key('u', true)).toEqual({ used: true, ask: 'halfPageUp' });
  });
});

describe('the keys of the text field', () => {
  it('divides a line on Enter and keeps the indentation', () => {
    const editor = editorOf('  if a:|b', false);
    editor.newline();
    expect(shown(editor)).toBe('  if a:\n  |b');
    // In front of the indentation, only the white space before the
    // caret is copied.
    const start = editorOf(' |   x', false);
    start.newline();
    expect(shown(start)).toBe(' \n |   x');
  });

  it('joins lines on Backspace at the start and Delete at the end', () => {
    const editor = editorOf('ab\n|cd\nef', false);
    expect(editor.joinPrevious()).toBe(true);
    expect(shown(editor)).toBe('ab|cd\nef');
    expect(editor.joinNext()).toBe(true);
    expect(shown(editor)).toBe('ab|cdef');
    expect(editor.joinNext()).toBe(false);
    editor.moveTyping({ line: 0, col: 0 });
    expect(editor.joinPrevious()).toBe(false);
    expect(shown(editor)).toBe('|abcdef');
  });

  it('puts in pasted text of one line and of several lines', () => {
    const editor = editorOf('a|b', false);
    editor.insertText('XY');
    expect(shown(editor)).toBe('aXY|b');
    editor.insertText('1\r\n2\n3');
    expect(shown(editor)).toBe('aXY1\n2\n3|b');
    editor.undo();
    expect(shown(editor)).toBe('a|b');
  });

  it('adds one level of indentation on Tab', () => {
    const spaces = editorOf('a|b', false);
    spaces.tab('    ');
    expect(shown(spaces)).toBe('a   |b');
    spaces.tab('    ');
    expect(shown(spaces)).toBe('a       |b');
    const tabs = editorOf('a|b', false);
    tabs.tab('\t');
    expect(shown(tabs)).toBe('a\t|b');
  });
});

describe('editing without the Vim keys', () => {
  it('is always typing', () => {
    const editor = editorOf('a|b', false);
    expect(editor.mode).toBe('insert');
    expect(editor.key('x')).toEqual({ used: false });
    editor.escape();
    expect(editor.mode).toBe('insert');
    expect(shown(editor)).toBe('a|b');
  });

  it('takes back a word with one undo', () => {
    const editor = editorOf('|', false);
    type(editor, 'one two  three');
    expect(shown(editor)).toBe('one two  three|');
    editor.undo();
    expect(shown(editor)).toBe('one two|');
    editor.undo();
    expect(shown(editor)).toBe('one|');
    editor.undo();
    expect(shown(editor)).toBe('|');
    expect(editor.undo()).toBe(false);
    editor.redo();
    editor.redo();
    expect(shown(editor)).toBe('one two|');
  });

  it('takes back a line break by itself', () => {
    const editor = editorOf('|', false);
    type(editor, 'one\ntwo');
    editor.undo();
    expect(shown(editor)).toBe('one\n|');
    editor.undo();
    expect(shown(editor)).toBe('|');
  });

  it('takes back what was typed at one place', () => {
    const editor = editorOf('|\nx', false);
    type(editor, 'one');
    editor.moveTyping({ line: 1, col: 0 });
    type(editor, 'two');
    expect(shown(editor)).toBe('one\ntwo|x');
    editor.undo();
    expect(shown(editor)).toBe('one\n|x');
    editor.undo();
    expect(shown(editor)).toBe('|\nx');
  });
});

describe('exCommand', () => {
  it('reads the commands of the command line', () => {
    expect(exCommand('w')).toEqual({ kind: 'write' });
    expect(exCommand(' write ')).toEqual({ kind: 'write' });
    expect(exCommand('wq')).toEqual({ kind: 'writeQuit' });
    expect(exCommand('x')).toEqual({ kind: 'writeQuit' });
    expect(exCommand('q')).toEqual({ kind: 'quit', force: false });
    expect(exCommand('q!')).toEqual({ kind: 'quit', force: true });
    expect(exCommand('120')).toEqual({ kind: 'line', line: 120 });
    expect(exCommand('')).toBeNull();
    expect(exCommand('set nu')).toBeNull();
  });
});

describe('a completion the user chose', () => {
  it('replaces the typed letters and puts the caret after it', () => {
    const editor = editorOf('a\n  x.fo| + 1\nb', false);
    editor.complete(4, 6, 'format', []);
    expect(shown(editor)).toBe('a\n  x.format| + 1\nb');
  });
  it('makes a change above the caret and keeps the caret in its text', () => {
    const editor = editorOf('package a\n\nfunc f() {\n  sor|\n}', false);
    editor.complete(2, 5, 'sort.Ints', [
      {
        line: 2,
        column: 0,
        endLine: 2,
        endColumn: 0,
        text: 'import "sort"\n\n',
      },
    ]);
    expect(shown(editor)).toBe(
      'package a\nimport "sort"\n\n\nfunc f() {\n  sort.Ints|\n}',
    );
  });
  it('makes a change on the line of the caret, in front of it', () => {
    const editor = editorOf('x = pri|', false);
    editor.complete(4, 7, 'print', [
      { line: 1, column: 0, endLine: 1, endColumn: 1, text: 'value' },
    ]);
    expect(shown(editor)).toBe('value = print|');
  });
  it('makes a change below the caret without moving the caret', () => {
    const editor = editorOf('us|\nend', false);
    editor.complete(0, 2, 'use', [
      { line: 2, column: 3, endLine: 2, endColumn: 3, text: '\nlast' },
    ]);
    expect(shown(editor)).toBe('use|\nend\nlast');
  });
  it('leaves out a change for a line the text does not have', () => {
    const editor = editorOf('ab|', false);
    editor.complete(0, 2, 'abc', [
      { line: 9, column: 0, endLine: 9, endColumn: 0, text: 'x' },
    ]);
    expect(shown(editor)).toBe('abc|');
  });
  it('is one step of undo, after the step of the typed letters', () => {
    const editor = editorOf('one\n|\nend', false);
    editor.setLine('s', 1);
    editor.setLine('so', 2);
    editor.complete(0, 2, 'sort', [
      { line: 1, column: 0, endLine: 1, endColumn: 0, text: 'import\n' },
    ]);
    expect(shown(editor)).toBe('import\none\nsort|\nend');
    editor.undo();
    expect(shown(editor)).toBe('one\nso|\nend');
    editor.undo();
    expect(shown(editor)).toBe('one\n|\nend');
  });
  it('is part of the step of the insert mode with the Vim keys', () => {
    const editor = editorOf('|', true);
    press(editor, 'i');
    editor.setLine('fo', 2);
    editor.complete(0, 2, 'format', []);
    press(editor, 'Esc');
    expect(shown(editor)).toBe('forma|t');
    press(editor, 'u');
    expect(shown(editor)).toBe('|');
  });
});
