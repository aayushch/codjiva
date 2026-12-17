// The Vim keys of the source view, kept apart from the component so they
// can be tested. They work only while the setting `vimKeys` is on.
//
// Only the keys of Vim that move through a file by lines, search it and
// set bookmarks are here. The keys that move inside a line and the keys
// that change text, such as `w`, `i` and `x`, are in lib/edit-keys.ts.
//
// This file only works out which command the keys typed so far ask for.
// SourceView.svelte runs the command. It gives a key to this file first,
// and to lib/edit-keys.ts when the key is no command here.
//
// The commands. `{number}` stands for digits typed in front of the key.
//   - `j` and `k` move the line cursor one line down and up, and
//     `{number}j` and `{number}k` that many lines.
//   - Control with `d` and Control with `u` move half a page down and up.
//   - `gg` goes to the first line of the file and `G` to the last.
//     `{number}G` and `{number}gg` go to the line with that number.
//   - `:` opens "Go to line", and `/` opens the search of the file.
//   - `n` and `N` go to the next and to the previous place the search
//     found.
//   - `mm` sets a bookmark on the line of the cursor, or removes the one
//     that is there. `mn` and `mp` go to the next and to the previous
//     bookmark.
//   - `zt`, `zz` and `zb` scroll the view so that the line of the cursor is
//     at its top, in its middle or at its bottom.
//   - `H`, `M` and `L` go to the first line in view, to the one in the middle
//     and to the last one.

// The keys typed so far that are not a whole command yet.
//   - `count` holds the digits typed in front of a command, as text. It is
//     empty when no digit was typed.
//   - `prefix` is the first key of a command of two keys, or empty when
//     the next key starts a command.
export type VimPending = { count: string; prefix: '' | 'g' | 'm' | 'z' };

// The state in which no key has been typed.
export const NO_KEYS: VimPending = { count: '', prefix: '' };

// A whole command, for SourceView.svelte to run.
export type VimCommand =
  | { kind: 'down' | 'up'; lines: number }
  | { kind: 'halfPageDown' | 'halfPageUp' }
  | { kind: 'firstLine' | 'lastLine' }
  | { kind: 'line'; line: number }
  | { kind: 'goToLine' | 'find' }
  | { kind: 'findNext'; forward: boolean }
  | { kind: 'toggleBookmark' }
  | { kind: 'bookmark'; forward: boolean }
  | { kind: 'scroll'; to: 'top' | 'middle' | 'bottom' }
  | { kind: 'inView'; at: 'top' | 'middle' | 'bottom' };

// What one key does.
//   - `pending` is the state to keep for the next key.
//   - `command` is the command the key completed, or null.
//   - `used` is true when the key was a Vim key. The component then keeps
//     the key from every other handler of the app.
//   - `count` is the digits typed in front of a key that is no command of this
//     file. The component gives them to the editor with that key, as for `3dd`.
export type VimStep = {
  pending: VimPending;
  command: VimCommand | null;
  used: boolean;
  count?: string;
};

// The most digits a count can have. Further digits are ignored.
const COUNT_DIGITS = 7;

const done = (command: VimCommand): VimStep => ({
  pending: NO_KEYS,
  command,
  used: true,
});
// A key that ends the keys typed so far without a command. With `used`
// false, the key is left to the other handlers of the app.
const dropped = (used: boolean): VimStep => ({
  pending: NO_KEYS,
  command: null,
  used,
});

// Works out what the key `key` does after the keys in `pending`. `key` is
// the `key` of a keyboard event, so a capital letter is the letter typed
// with Shift. `control` is true when the Control key is held. The caller
// leaves out every key that is typed with Alt or Command held.
export function vimKey(
  pending: VimPending,
  key: string,
  control = false,
): VimStep {
  // Escape drops the keys typed so far. It is not used up here, because it
  // also closes the search and unselects a name (see SourceView.svelte).
  if (key === 'Escape') return dropped(false);
  // A key with a longer name, such as Shift, F2 or an arrow, is not a Vim
  // key. The keys typed so far are kept, because Shift is pressed in the
  // middle of a command such as `5G`.
  if (key.length !== 1) return { pending, command: null, used: false };
  if (control) {
    if (pending.prefix) return dropped(false);
    if (key === 'd') return done({ kind: 'halfPageDown' });
    if (key === 'u') return done({ kind: 'halfPageUp' });
    return dropped(false);
  }

  // The second key of a command of two keys. Any other key ends the
  // command without doing anything, and is used up as it is in Vim.
  const count = pending.count ? Number(pending.count) : null;
  if (pending.prefix === 'g') {
    if (key !== 'g') return dropped(true);
    return done(
      count == null ? { kind: 'firstLine' } : { kind: 'line', line: count },
    );
  }
  if (pending.prefix === 'm') {
    if (key === 'm') return done({ kind: 'toggleBookmark' });
    if (key === 'n') return done({ kind: 'bookmark', forward: true });
    if (key === 'p') return done({ kind: 'bookmark', forward: false });
    return dropped(true);
  }
  if (pending.prefix === 'z') {
    if (key === 't') return done({ kind: 'scroll', to: 'top' });
    if (key === 'z') return done({ kind: 'scroll', to: 'middle' });
    if (key === 'b') return done({ kind: 'scroll', to: 'bottom' });
    return dropped(true);
  }

  // A digit belongs to the count. A count does not start with 0.
  if (key >= '0' && key <= '9') {
    if (key === '0' && !pending.count) return dropped(false);
    const digits =
      pending.count.length < COUNT_DIGITS ? pending.count + key : pending.count;
    return {
      pending: { count: digits, prefix: '' },
      command: null,
      used: true,
    };
  }

  switch (key) {
    case 'j':
      return done({ kind: 'down', lines: count ?? 1 });
    case 'k':
      return done({ kind: 'up', lines: count ?? 1 });
    case 'G':
      return done(
        count == null ? { kind: 'lastLine' } : { kind: 'line', line: count },
      );
    // The count in front of `g` is kept for `gg`.
    case 'g':
      return {
        pending: { count: pending.count, prefix: 'g' },
        command: null,
        used: true,
      };
    case 'm':
    case 'z':
      return { pending: { count: '', prefix: key }, command: null, used: true };
    case ':':
      return done({ kind: 'goToLine' });
    case '/':
      return done({ kind: 'find' });
    case 'n':
      return done({ kind: 'findNext', forward: true });
    case 'N':
      return done({ kind: 'findNext', forward: false });
    case 'H':
      return done({ kind: 'inView', at: 'top' });
    case 'M':
      return done({ kind: 'inView', at: 'middle' });
    case 'L':
      return done({ kind: 'inView', at: 'bottom' });
  }
  // Any other key, such as `i`, is no command of this file.
  if (!pending.count) return dropped(false);
  return { ...dropped(false), count: pending.count };
}
