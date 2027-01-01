// The keys of the app, as the Keyboard shortcuts section of the Settings
// dialog lists them (Settings.svelte).
//
// This file is a list for reading only. It does not make any key work. The
// components that handle the keys are named at each group below. When one
// of them gets a new key, or a key changes, the list here has to be changed
// by hand as well.

// One line of the list: what the keys do, and the keys.
export type Shortcut = {
  does: string;
  // The keys on macOS. Each entry is one combination of keys, such as `⌘P`,
  // and is drawn as one key cap. A line with two entries has one for each
  // of the two things `does` names, in the same order.
  mac: string[];
  // The keys on Windows and Linux, in the same form.
  other: string[];
};

// A group of lines with a heading. `note` is a sentence under the heading
// that says when the keys of the group work, for a group whose keys do not
// work everywhere.
export type ShortcutGroup = {
  title: string;
  note?: string;
  shortcuts: Shortcut[];
};

// A line whose keys are Command with `keys` on macOS and Control with
// `keys` elsewhere. Each entry of `keys` is the rest of one combination: a
// letter, or a letter with `⇧` or `⌥` in front of it. `⇧` is written as
// `Shift+` and `⌥` as `Alt+` outside macOS.
function command(does: string, ...keys: string[]): Shortcut {
  const spelled = (key: string) =>
    key.replace('⇧', 'Shift+').replace('⌥', 'Alt+');
  return {
    does,
    mac: keys.map((key) => {
      const letter = key.replace(/[⇧⌥]/g, '');
      return `${key.slice(0, key.length - letter.length)}⌘${letter}`;
    }),
    other: keys.map((key) => `Ctrl+${spelled(key)}`),
  };
}

// A line whose keys are the same on every system.
const same = (does: string, ...keys: string[]): Shortcut => ({
  does,
  mac: keys,
  other: keys,
});

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    // App.svelte handles these keys.
    title: 'Go to',
    shortcuts: [
      command('Go to a file by its name', 'P'),
      command('Go to a definition by its name', 'T'),
      command('Go to a line of the file on screen', 'L'),
      {
        does: 'Switch between a C or C++ header and its source file',
        mac: ['⌥O'],
        other: ['Alt+O'],
      },
      {
        does: 'Switch between the source of a file and its visual',
        mac: ['⌥V'],
        other: ['Alt+V'],
      },
      command('Find in files', '⇧F'),
      command('Open a folder', 'O'),
      {
        does: 'Reload the window',
        mac: ['⌘R'],
        other: ['Ctrl+Shift+R'],
      },
      command('Settings', ','),
    ],
  },
  {
    // App.svelte handles the keys, and Toolbar.svelte the clicks.
    title: 'Back, forward and the trail',
    shortcuts: [
      {
        does: 'Back and forward',
        mac: ['⌘[', '⌘]'],
        other: ['Alt+←', 'Alt+→'],
      },
      {
        does: 'Back and forward in the trail',
        mac: ['⌥⌘[', '⌥⌘]'],
        other: ['Alt+Shift+←', 'Alt+Shift+→'],
      },
      {
        does: 'The same, with the Back and Forward buttons',
        mac: ['⌥ click'],
        other: ['Alt+click'],
      },
      {
        does: 'Previous and next file of the trail',
        mac: ['⌥⌘↑', '⌥⌘↓'],
        other: ['Alt+Shift+↑', 'Alt+Shift+↓'],
      },
      command('List the trail and search it', 'E'),
      // Control with D is a key of the Vim keys, which scrolls half a page
      // down, so outside macOS the key has Shift as well.
      {
        does: 'List every discussion and search them',
        mac: ['⌘D'],
        other: ['Ctrl+Shift+D'],
      },
    ],
  },
  {
    // App.svelte handles these keys.
    title: 'Panels',
    shortcuts: [
      command('Show or hide the sidebar', '0'),
      command('Show the files in the sidebar', '⇧E'),
      command('Show the trail in the sidebar', '⇧T'),
      command('Show the commits in the sidebar', '⇧C'),
      command('Show the branches in the sidebar', '⇧B'),
      command('Show or hide the inspector', '⌥0'),
      command('Show or hide the job panel', '⇧Y'),
      {
        does: 'Show or hide the terminal',
        mac: ['⌃`'],
        other: ['Ctrl+`'],
      },
    ],
  },
  {
    // SourceView.svelte handles these keys and clicks.
    title: 'Source view',
    shortcuts: [
      command('Save the changes of the file', 'S'),
      {
        does: 'Format the selected lines, or the whole file',
        mac: ['⌘K ⌘F'],
        other: ['Ctrl+K Ctrl+F'],
      },
      command('Take the last change back, and make it again', 'Z', '⇧Z'),
      command('Find in the file', 'F'),
      command('Next and previous match, while the search is open', 'G', '⇧G'),
      command('Select all the code', 'A'),
      {
        does: 'Go to the definition of a name',
        mac: ['⌘ click'],
        other: ['Ctrl+click'],
      },
      {
        does: 'Go to the declaration of a name',
        mac: ['⌥⌘ click'],
        other: ['Ctrl+Alt+click'],
      },
      same('Go to the definition of the name at the caret', 'F12'),
      same('List the uses of the name at the caret', 'Shift+F12'),
      same('Next and previous bookmark', 'F2', 'Shift+F2'),
      same('Bookmark a line', 'Double click on its number'),
      {
        does: 'Pin a line',
        mac: ['⌥ double click on its number'],
        other: ['Alt+double click on its number'],
      },
      same('Close the search, or select no name', 'Esc'),
    ],
  },
  {
    // SourceView.svelte handles these keys. lib/vim.ts says which command
    // each key that moves through the file is, and lib/edit-keys.ts does
    // so for the keys that move in a line and change the text.
    title: 'Vim keys',
    note: 'These keys work in the source view while "Vim keys" above is turned on.',
    shortcuts: [
      same('Line down and line up', 'j', 'k'),
      same('Five lines down (any number, in front of j or k)', '5j'),
      {
        does: 'Half a page down and up',
        mac: ['⌃D', '⌃U'],
        other: ['Ctrl+D', 'Ctrl+U'],
      },
      same('First and last line', 'gg', 'G'),
      same('Line 42 (any line number)', '42G'),
      same('Character left and right', 'h', 'l'),
      same('First line in view, the middle one and the last', 'H', 'M', 'L'),
      same('Next word, previous word and end of the word', 'w', 'b', 'e'),
      same('The same, for words divided by spaces only', 'W', 'B', 'E'),
      same('Start of the line, its first character and its end', '0', '^', '$'),
      same('Next empty line above and below', '{', '}'),
      same('The other one of two brackets', '%'),
      same('To the next x in the line, or in front of it', 'fx', 'tx'),
      same('To the x before in the line, or after it', 'Fx', 'Tx'),
      same('Repeat that, and in the other direction', ';', ','),
      same('Type in front of the caret or after it', 'i', 'a'),
      same('Type at the start or at the end of the line', 'I', 'A'),
      same('Type on a new line below or above', 'o', 'O'),
      same('Delete the character, or the one before', 'x', 'X'),
      same('Delete the line, or the rest of it', 'dd', 'D'),
      same('Change the line, or the rest of it', 'cc', 'C'),
      same('Change the character, or replace it with x', 's', 'rx'),
      same('Copy the line', 'yy', 'Y'),
      same('Delete, change or copy up to a motion', 'dw', 'c$', 'yj'),
      same('Delete, change or copy the word at the caret', 'diw', 'ciw', 'yiw'),
      same('The same between quotes or brackets', 'di"', 'ci(', 'yi{'),
      same('The same with the quotes or brackets', 'da"', 'ca(', 'ya{'),
      same('Repeat a command (any number in front of it)', '3dd', 'd3w'),
      same('Join the line below to this one', 'J'),
      same('Indent the line more or less', '>>', '<<'),
      same('Turn a capital letter into a small one and back', '~'),
      same('Put what was copied or deleted last, after or in front', 'p', 'P'),
      same('Make the last change again', '.'),
      {
        does: 'Take the last change back, and make it again',
        mac: ['u', '⌃R'],
        other: ['u', 'Ctrl+R'],
      },
      same('Save the file, close its tab, or both', ':w', ':q', ':wq'),
      same('Close the tab without saving', ':q!'),
      same('Go to a line', ':'),
      same('Find in the file', '/'),
      same('Next and previous match', 'n', 'N'),
      same('Bookmark the line, or remove its bookmark', 'mm'),
      same('Next and previous bookmark', 'mn', 'mp'),
      same(
        'Line to the top, the middle or the bottom of the view',
        'zt',
        'zz',
        'zb',
      ),
      same(
        'Stop typing, or leave a text box, so that these keys work again',
        'Esc',
      ),
    ],
  },
  {
    // DiffView.svelte handles these keys.
    title: 'Changes of a file',
    shortcuts: [
      same('Next and previous change', 'F7', 'Shift+F7'),
      command('Find in both versions', 'F'),
      command('Next and previous match, while the search is open', 'G', '⇧G'),
      same('Find, and next and previous match, with Vim keys', '/', 'n', 'N'),
      same('Close the search, or select no name', 'Esc'),
    ],
  },
  {
    // FilmPlayer.svelte handles these keys.
    title: 'Films',
    shortcuts: [
      same('Play or pause', 'Space'),
      same('Five seconds back and forward', '←', '→'),
      same('Previous and next chapter', 'Page Up', 'Page Down'),
      same('Sound on or off', 'M'),
      same('Full screen', 'F'),
      same('Leave full screen', 'Esc'),
    ],
  },
  {
    // VisualFrame.svelte handles these keys.
    title: 'Blueprints and other visuals',
    shortcuts: [same('Full screen', 'F'), same('Leave full screen', 'Esc')],
  },
  {
    // The step-through handles these keys itself, in the frame it is shown
    // in (runtime/src/75-stepper.js).
    title: 'Step-throughs',
    note: 'These keys work after a click in the step-through.',
    shortcuts: [
      same('Previous and next step', '←', '→'),
      same('First and last step', 'Home', 'End'),
      same('Play or pause', 'Space'),
    ],
  },
  {
    // FileTree.svelte, ChangesPanel.svelte and CommitList.svelte handle
    // these keys.
    title: 'Lists of the sidebar',
    note: 'The file tree, the commits and the files of a change.',
    shortcuts: [
      same('Row above and row below', '↑', '↓'),
      same('First and last row', 'Home', 'End'),
      same('Open the row', 'Enter', 'Space'),
      same('Close and open a folder', '←', '→'),
    ],
  },
  {
    // AskPanel.svelte, FeedbackBox.svelte, InstructionsDialog.svelte,
    // AnimateDialog.svelte, ComposeDialog.svelte, OutlineDialog.svelte,
    // LogSyntaxAgent.svelte and LogSyntaxEditor.svelte handle the key that
    // sends, with `sendOnEnter` (send-key.ts).
    // App.svelte handles Escape.
    title: 'Dialogs and text boxes',
    shortcuts: [
      same('Send the text of a box, or start the job of a dialog', 'Enter'),
      same('New line in the text for the agent', 'Shift+Enter'),
      same('Close a dialog', 'Esc'),
    ],
  },
];
