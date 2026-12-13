// Formatting a file with the formatter program of its language: which
// formatters are installed, which one a file uses, and running it on the
// text the user is changing.
//
// The core finds the formatters and runs them (the module `format` of
// codjiva-core). This file keeps the list for the interface and makes
// the changes of a formatter in the editor.
//
// When a file is formatted.
//   - When the user saves the file on screen with Command or Control and
//     S, and the setting `formatOnSave` has the family of its language.
//     `AppState.saveFile` asks for it.
//   - When the user presses Command or Control with K and then with F in
//     the source view. `AppState.formatFile` asks for it.
// No other save formats a file.
//
// A run does not block the window: the formatter runs in the core, on a
// thread of its own, and ends at its time limit at the latest. The user
// can go on typing meanwhile. The answer is then for a text that is no
// longer in the editor, and it is dropped.

import { formatInput } from '$lib/format';
import {
  api,
  type AppError,
  type Formatter,
  type FormatterFamily,
  type Settings,
} from '$lib/ipc';
import type { EditFile } from './edits.svelte';

// How a run of a formatter ended.
//   - 'done': the formatter ran. `changed` is true when it changed a
//     line. `whole` is true when a part of the file was asked for and the
//     whole file was formatted, because the formatter cannot format a
//     part.
//   - 'none': no formatter is installed for the language of the file.
//   - 'busy': the file is being formatted already, so nothing was
//     started.
//   - 'stale': the text changed while the formatter ran, so the answer
//     was dropped and the text is as the user left it.
//   - 'failed': the formatter gave no text, and `message` says why.
export type FormatRun =
  | { how: 'done'; formatter: string; changed: boolean; whole: boolean }
  | { how: 'none'; message: string }
  | { how: 'busy' }
  | { how: 'stale'; formatter: string }
  | { how: 'failed'; message: string };

class Formats {
  // The formatters of every family of languages. Empty while no folder is
  // open and while they are being looked for.
  families = $state.raw<FormatterFamily[]>([]);
  // True while the core looks for the installed formatters.
  looking = $state(false);
  // Counts the calls of `reset`, so that the answer for a folder that is
  // no longer open is dropped.
  private count = 0;
  // The paths of the files a formatter is running for.
  private running = new Set<string>();

  // Asks the core for the formatters of the folder that is open now.
  // Called when a folder is opened or closed.
  async reset(open: boolean) {
    const count = ++this.count;
    this.families = [];
    this.looking = open;
    if (!open) return;
    let families: FormatterFamily[];
    try {
      families = await api.formatStatus();
    } catch {
      families = [];
    }
    if (count !== this.count) return;
    this.families = families;
    this.looking = false;
  }

  // The family of languages of the file at `path`, or null for a file of
  // a language that has no formatter here.
  familyOf(path: string): FormatterFamily | null {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    if (dot < 0) return null;
    const ending = name.slice(dot + 1).toLowerCase();
    return (
      this.families.find((family) => family.endings.includes(ending)) ?? null
    );
  }

  // The formatter the family `family` uses: the one the user picked in
  // the settings when it is installed, and otherwise the first one that
  // is installed. Null when none is installed.
  picked(family: FormatterFamily, settings: Settings | null): Formatter | null {
    const name = settings?.formatters?.[family.family];
    const chosen = family.formatters.find((one) => one.name === name);
    return chosen ?? family.formatters[0] ?? null;
  }

  // True when a save of the file at `path` with Command or Control and S
  // formats it first: the user turned that on for its language, and a
  // formatter for it is installed.
  onSave(path: string, settings: Settings | null): boolean {
    const family = this.familyOf(path);
    if (!family || !this.picked(family, settings)) return false;
    return !!settings?.formatOnSave?.includes(family.family);
  }

  // Runs the formatter of the language of `file` on its text, and makes
  // the lines the formatter changed in the editor, as one step that undo
  // takes back. `lines` is the first and the last line to format, counted
  // from 1, or null for the whole file.
  async run(
    file: EditFile,
    lines: { first: number; last: number } | null,
    settings: Settings | null,
  ): Promise<FormatRun> {
    const family = this.familyOf(file.path);
    if (!family)
      return {
        how: 'none',
        message: 'There is no formatter for this kind of file.',
      };
    const formatter = this.picked(family, settings);
    if (!formatter)
      return {
        how: 'none',
        message: `No formatter for ${family.label} is installed.`,
      };
    if (this.running.has(file.path)) return { how: 'busy' };
    this.running.add(file.path);
    try {
      const sent = formatInput(file.buffer.lines);
      const answer = await api.formatText(
        file.path,
        sent,
        lines,
        formatter.name,
      );
      if (formatInput(file.buffer.lines) !== sent)
        return { how: 'stale', formatter: answer.formatter };
      if (answer.hunks.length) file.format(answer.hunks);
      return {
        how: 'done',
        formatter: answer.formatter,
        changed: answer.hunks.length > 0,
        whole: answer.whole,
      };
    } catch (error) {
      const message = (error as AppError)?.message ?? String(error);
      return { how: 'failed', message };
    } finally {
      this.running.delete(file.path);
    }
  }
}

export const formats = new Formats();
