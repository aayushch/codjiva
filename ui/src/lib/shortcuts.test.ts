import { describe, expect, it } from 'vitest';
import { SHORTCUT_GROUPS } from './shortcuts';

const all = SHORTCUT_GROUPS.flatMap((group) => group.shortcuts);
const find = (does: string) => all.find((one) => one.does === does)!;

describe('the list of keyboard shortcuts', () => {
  it('writes a key with Command for macOS and with Control for the other systems', () => {
    expect(find('Go to a file by its name')).toMatchObject({
      mac: ['⌘P'],
      other: ['Ctrl+P'],
    });
    expect(find('Find in files')).toMatchObject({
      mac: ['⇧⌘F'],
      other: ['Ctrl+Shift+F'],
    });
    expect(find('Show or hide the inspector')).toMatchObject({
      mac: ['⌥⌘0'],
      other: ['Ctrl+Alt+0'],
    });
  });

  it('has keys for both kinds of system on every line, and as many for one as for the other', () => {
    for (const one of all) {
      expect(one.mac.length, one.does).toBeGreaterThan(0);
      expect(one.other.length, one.does).toBe(one.mac.length);
      for (const keys of [...one.mac, ...one.other])
        expect(keys.trim(), one.does).not.toBe('');
    }
  });

  it('names each group once, and each line of a group once', () => {
    const titles = SHORTCUT_GROUPS.map((group) => group.title);
    expect(new Set(titles).size).toBe(titles.length);
    for (const group of SHORTCUT_GROUPS) {
      const lines = group.shortcuts.map((one) => one.does);
      expect(new Set(lines).size, group.title).toBe(lines.length);
    }
  });
});
