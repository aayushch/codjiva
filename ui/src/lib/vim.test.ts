import { describe, expect, it } from 'vitest';
import { NO_KEYS, vimKey, type VimCommand, type VimStep } from './vim';

// Types the keys one after the other and gives what the last one did.
function type(...keys: string[]): VimStep {
  let step: VimStep = { pending: NO_KEYS, command: null, used: false };
  for (const key of keys) step = vimKey(step.pending, key);
  return step;
}
const commandOf = (...keys: string[]): VimCommand | null =>
  type(...keys).command;

describe('vimKey', () => {
  it('moves one line with j and k, and as many lines as the number in front', () => {
    expect(commandOf('j')).toEqual({ kind: 'down', lines: 1 });
    expect(commandOf('k')).toEqual({ kind: 'up', lines: 1 });
    expect(commandOf('1', '2', 'j')).toEqual({ kind: 'down', lines: 12 });
    expect(commandOf('3', '0', 'k')).toEqual({ kind: 'up', lines: 30 });
  });

  it('goes to the first line with gg, to the last with G, and to a numbered line with either', () => {
    expect(commandOf('g', 'g')).toEqual({ kind: 'firstLine' });
    expect(commandOf('G')).toEqual({ kind: 'lastLine' });
    expect(commandOf('4', '2', 'G')).toEqual({ kind: 'line', line: 42 });
    expect(commandOf('4', '2', 'g', 'g')).toEqual({ kind: 'line', line: 42 });
  });

  it('keeps the keys typed so far while Shift is pressed for the next one', () => {
    expect(commandOf('7', 'Shift', 'G')).toEqual({ kind: 'line', line: 7 });
    expect(type('7', 'Shift').used).toBe(false);
  });

  it('moves half a page with Control and d or u', () => {
    expect(vimKey(NO_KEYS, 'd', true).command).toEqual({
      kind: 'halfPageDown',
    });
    expect(vimKey(NO_KEYS, 'u', true).command).toEqual({ kind: 'halfPageUp' });
  });

  it('leaves every other key with Control to the app', () => {
    for (const key of ['f', 'p', 'o', 'j', 'g'])
      expect(vimKey(NO_KEYS, key, true)).toEqual({
        pending: NO_KEYS,
        command: null,
        used: false,
      });
  });

  it('opens the search and "Go to line", and steps through the matches', () => {
    expect(commandOf('/')).toEqual({ kind: 'find' });
    expect(commandOf(':')).toEqual({ kind: 'goToLine' });
    expect(commandOf('n')).toEqual({ kind: 'findNext', forward: true });
    expect(commandOf('N')).toEqual({ kind: 'findNext', forward: false });
  });

  it('sets and follows bookmarks with m', () => {
    expect(commandOf('m', 'm')).toEqual({ kind: 'toggleBookmark' });
    expect(commandOf('m', 'n')).toEqual({ kind: 'bookmark', forward: true });
    expect(commandOf('m', 'p')).toEqual({ kind: 'bookmark', forward: false });
  });

  it('scrolls the line of the cursor to a place of the view with z', () => {
    expect(commandOf('z', 't')).toEqual({ kind: 'scroll', to: 'top' });
    expect(commandOf('z', 'z')).toEqual({ kind: 'scroll', to: 'middle' });
    expect(commandOf('z', 'b')).toEqual({ kind: 'scroll', to: 'bottom' });
  });

  it('uses up the first key of a command of two keys, and a second key that completes nothing', () => {
    expect(type('m')).toEqual({
      pending: { count: '', prefix: 'm' },
      command: null,
      used: true,
    });
    expect(type('m', 'f')).toEqual({
      pending: NO_KEYS,
      command: null,
      used: true,
    });
    // The next key starts a new command.
    expect(commandOf('m', 'f', 'j')).toEqual({ kind: 'down', lines: 1 });
  });

  it('leaves the keys that change text, and a first 0, to the app', () => {
    for (const key of ['i', 'a', 'o', 'x', 'd', 'u', '0', ' '])
      expect(type(key), key).toEqual({
        pending: NO_KEYS,
        command: null,
        used: false,
      });
  });

  it('drops the keys typed so far on Escape, and on a key that is no command', () => {
    expect(commandOf('5', 'Escape', 'j')).toEqual({ kind: 'down', lines: 1 });
    expect(type('5', 'Escape').used).toBe(false);
    expect(commandOf('5', 'x', 'j')).toEqual({ kind: 'down', lines: 1 });
    expect(commandOf('g', 'Escape', 'g')).toBeNull();
  });

  it('ignores the digits of a count after the seventh', () => {
    expect(commandOf(...'123456789', 'G')).toEqual({
      kind: 'line',
      line: 1234567,
    });
  });

  it('gives the digits in front of a key of the editor on to it', () => {
    const first = vimKey(NO_KEYS, '3');
    expect(vimKey(first.pending, 'd')).toEqual({
      pending: NO_KEYS,
      command: null,
      used: false,
      count: '3',
    });
  });

  it('goes to the first, the middle and the last line in view', () => {
    const at = (key: string) => vimKey(NO_KEYS, key).command;
    expect(at('H')).toEqual({ kind: 'inView', at: 'top' });
    expect(at('M')).toEqual({ kind: 'inView', at: 'middle' });
    expect(at('L')).toEqual({ kind: 'inView', at: 'bottom' });
  });
});
