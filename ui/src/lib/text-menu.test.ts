import { describe, expect, it, vi } from 'vitest';

// text-menu.ts reads the app's state and the backend only when a command
// runs. `fieldCommands` needs neither.
vi.mock('./ipc', () => ({ api: {} }));
vi.mock('./state/app.svelte', () => ({ app: {} }));

import { fieldCommands } from './text-menu';

// The labels of the commands that can be chosen.
const enabled = (field: Parameters<typeof fieldCommands>[0]) =>
  fieldCommands(field)
    .filter((command) => !command.disabled)
    .map((command) => command.label);

describe('fieldCommands', () => {
  it('lists Cut, Copy, Paste and Select all, in that order', () => {
    const labels = fieldCommands({
      editable: true,
      hidden: false,
      hasSelection: true,
    }).map((command) => command.label);
    expect(labels).toEqual(['Cut', 'Copy', 'Paste', 'Select all']);
  });

  it('offers every command for selected text in a field that can be changed', () => {
    expect(
      enabled({ editable: true, hidden: false, hasSelection: true }),
    ).toEqual(['Cut', 'Copy', 'Paste', 'Select all']);
  });

  it('offers no Cut and no Copy while nothing is selected', () => {
    expect(
      enabled({ editable: true, hidden: false, hasSelection: false }),
    ).toEqual(['Paste', 'Select all']);
  });

  it('offers no Cut and no Paste in a field that cannot be changed', () => {
    expect(
      enabled({ editable: false, hidden: false, hasSelection: true }),
    ).toEqual(['Copy', 'Select all']);
  });

  it('offers no Cut and no Copy in a field that hides its text', () => {
    expect(
      enabled({ editable: true, hidden: true, hasSelection: true }),
    ).toEqual(['Paste', 'Select all']);
  });
});
