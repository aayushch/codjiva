import type { FilterSpec, LogMarks, SyntaxInfo } from '$lib/ipc';

// What the log view on screen (LargeSourceView.svelte) tells the info
// panel beside it (LogInfoPanel.svelte), and what the panel can ask of the
// log view. The two components are in different parts of the window, so
// they meet in this store.

// The file the log view shows.
//   - `relPath` and `stamp` name the file as the core knows it.
//   - `lines` and `bytes` are how many lines and bytes the file has now.
//   - `syntax` is the syntax of the file, or null when it has none.
//   - `marks` says where the errors and the warnings of the file are, or
//     is null until the core has said so.
//   - `levels` are the kinds of lines the filter of the log view shows
//     alone: 'error', 'warn', both or none.
export type ShownLog = {
  relPath: string;
  stamp: string;
  lines: number;
  bytes: number;
  syntax: SyntaxInfo | null;
  marks: LogMarks | null;
  levels: FilterSpec['levels'];
};

// What the info panel can ask of the log view.
//   - `toggleLevel` turns the filter for errors, or for warnings, on and
//     off.
//   - `filter` shows only the lines that match a text or a pattern.
//   - `tableFilter` shows the table of the log with only the rows whose
//     column `column` has the value `value`.
//   - `showLine` shows line `line` of the file, counted from 1.
export type LogActions = {
  toggleLevel: (kind: 'error' | 'warn') => void;
  filter: (spec: { query: string; regex: boolean; matchCase: boolean }) => void;
  tableFilter: (column: string, value: string) => void;
  showLine: (line: number) => void;
};

class LogView {
  // The file the log view shows, or null while no log view is on screen.
  shown = $state.raw<ShownLog | null>(null);
  // Set by the log view while it is on screen.
  actions: LogActions | null = null;
}

export const logView = new LogView();
