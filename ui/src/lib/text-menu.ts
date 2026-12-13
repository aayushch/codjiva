// The context menu for text that has no menu of its own.
//
// The webview's own context menu never opens in the app (see
// ContextMenu.svelte). Its commands for text would be missing, so
// ContextMenu.svelte asks `textMenuAt` for them after a right-click that no
// component opened a menu for.
//   - On a text field the menu has Cut, Copy, Paste and Select all.
//   - On text that is selected in the window the menu has Copy.
//   - Anywhere else there is no menu.

import { api } from './ipc';
import { app, type MenuItem } from './state/app.svelte';

// What `fieldCommands` needs to know about a text field.
export type FieldState = {
  // False for a field whose text the user cannot change (`readonly`).
  editable: boolean;
  // True for a field that shows dots in place of its text, which is a
  // field for a password or a key.
  hidden: boolean;
  // True when some of the text of the field is selected.
  hasSelection: boolean;
};

export type FieldCommand = {
  command: 'cut' | 'copy' | 'paste' | 'selectAll';
  label: string;
  disabled: boolean;
};

// The commands of the menu of a text field, from top to bottom.
//   - Cut needs selected text and a field that can be changed.
//   - Copy needs selected text.
//   - Cut and Copy are disabled for a field that hides its text, so that a
//     password or a key cannot be read from the clipboard.
//   - Paste needs a field that can be changed.
export function fieldCommands(field: FieldState): FieldCommand[] {
  const canCopy = field.hasSelection && !field.hidden;
  return [
    { command: 'cut', label: 'Cut', disabled: !canCopy || !field.editable },
    { command: 'copy', label: 'Copy', disabled: !canCopy },
    { command: 'paste', label: 'Paste', disabled: !field.editable },
    { command: 'selectAll', label: 'Select all', disabled: false },
  ];
}

type TextField = HTMLInputElement | HTMLTextAreaElement;

// The `type` of each kind of `<input>` that holds text the user types.
const TEXT_INPUTS: readonly string[] = [
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
];

// `target` as a text field, or null when it is not one.
function fieldOf(target: EventTarget | null): TextField | null {
  if (target instanceof HTMLTextAreaElement) return target;
  if (target instanceof HTMLInputElement && TEXT_INPUTS.includes(target.type))
    return target;
  return null;
}

// True when some of the text of `field` is selected. An `<input>` for an
// e-mail address or a number does not say what is selected: its
// `selectionStart` is null. Such a field counts as having no selection.
function hasSelection(field: TextField): boolean {
  const { selectionStart, selectionEnd } = field;
  if (selectionStart == null || selectionEnd == null) return false;
  return selectionEnd > selectionStart;
}

// Runs one command of the menu on `field`.
//
// The field is given the keyboard focus first, because the menu had the
// focus while it was open. The field still has the selection it had before
// the menu opened.
//
// Cut, Copy and Paste go through `document.execCommand`, so that the field
// tells the app about the change as it does for typed text, and so that
// the user can undo it. Paste reads the clipboard through the backend
// (`api.clipboardText`), because the webview asks the user for permission
// when a page reads the clipboard itself.
async function run(command: FieldCommand['command'], field: TextField) {
  if (command === 'paste') {
    let text: string;
    try {
      text = await api.clipboardText();
    } catch (error) {
      app.fail(error);
      return;
    }
    field.focus();
    document.execCommand('insertText', false, text);
    return;
  }
  field.focus();
  if (command === 'selectAll') field.select();
  else document.execCommand(command);
}

// The text that is selected in the window, when the point (`x`, `y`) of
// the window is on that text. Null when no text is selected, and when the
// point is beside the selected text.
//
// The selection is drawn as one box for each line of it, and the point is
// on the text when it is inside one of those boxes.
function selectionAt(x: number, y: number): string | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return null;
  for (let at = 0; at < selection.rangeCount; at++)
    for (const box of selection.getRangeAt(at).getClientRects()) {
      const inside =
        x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
      if (inside) return selection.toString() || null;
    }
  return null;
}

// The commands of the context menu for a right-click on `target`, at the
// point (`x`, `y`) of the window. Null when there is nothing to offer there
// (see the top of this file).
export function textMenuAt(
  target: EventTarget | null,
  x: number,
  y: number,
): MenuItem[] | null {
  const field = fieldOf(target);
  if (field) {
    const commands = fieldCommands({
      editable: !field.readOnly,
      hidden: field.type === 'password',
      hasSelection: hasSelection(field),
    });
    return commands.map(({ command, label, disabled }) => ({
      label,
      disabled,
      action: () => void run(command, field),
    }));
  }
  const selected = selectionAt(x, y);
  if (!selected) return null;
  return [
    {
      label: 'Copy',
      action: () => void navigator.clipboard.writeText(selected),
    },
  ];
}
