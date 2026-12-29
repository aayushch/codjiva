// The Api implementation used inside the desktop app: every method calls one
// Tauri command.

import { Channel, invoke as send, type InvokeArgs } from '@tauri-apps/api/core';
import type { EventCallback } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open, save } from '@tauri-apps/plugin-dialog';
import type {
  Api,
  AppInfo,
  AskEvent,
  CommandEnded,
  Changes,
  FileChanged,
  JobEvent,
  LspReport,
  RemoteQuestion,
  RemoteStatus,
  NavRefsEvent,
  Settings,
  TerminalOpened,
  TextSearchEvent,
  UnsavedAsk,
  ValidateRequest,
  WorkspaceInfo,
  FileWatches,
} from './types';
import type { Update } from '@tauri-apps/plugin-updater';
import { Lane } from './lane';

// The commands that are called one at a time, in the order the interface
// asked for them (see lane.ts). The Rust side runs each of them on a thread
// of its own (`off_main` and `off_thread` in src-tauri/src/lib.rs), so
// without this two of them could run at the same time and finish in either
// order. What they answer and what they leave on disk depends on that
// order: `tree_children` lists a folder of the workspace that
// `workspace_open` opened, and `workspace_session_set` writes the file
// that `workspace_session_get` reads.
//
// `unsaved_settled` is in the list so that the app closes the window, or
// ends, after the calls that were asked for before it, such as the last
// `workspace_session_set`.
const IN_ORDER = new Set([
  'artifact_delete',
  'artifact_detail',
  'artifact_export',
  'artifact_open_in_browser',
  'artifact_reveal',
  'artifact_set_current',
  'compose_propose',
  'file_filter_row',
  'file_image',
  'file_watch',
  'files_named',
  'files_search',
  'gitignore_add',
  'gitignore_keep_tracked',
  'gitignore_stop_asking',
  'guard_revert',
  'nav_symbols',
  'open_external',
  'reveal',
  'settings_set',
  'store_ensure',
  'suggest_cached',
  'syntax_associations',
  'syntax_associations_set',
  'syntax_delete',
  'syntax_list',
  'syntax_of',
  'syntax_save',
  'syntax_text',
  'thread_delete',
  'tree_children',
  'unsaved_settled',
  'workspace_close',
  'workspace_last',
  'workspace_open',
  'workspace_recent',
  'workspace_session_get',
  'workspace_session_set',
]);
// The commands of IN_ORDER that write a whole state. Of several calls of
// one of them that wait in a row, only the last one is made (see lane.ts).
const NEWEST_ONLY = new Set(['settings_set', 'workspace_session_set']);
const lane = new Lane();

// The commands that are about this computer and not about the open folder,
// and the ones for which the Rust side itself asks the remote machine. They
// are never passed on to a remote machine.
const HERE = new Set([
  'api_check',
  'api_key_clear',
  'api_key_set',
  'api_providers',
  'app_info',
  'artifact_export',
  'artifact_open_in_browser',
  'artifact_reveal',
  'clipboard_has_text',
  'clipboard_text',
  'feedback_capture',
  'file_copy',
  'open_external',
  'remote_answer',
  'remote_dismiss',
  'remote_folders',
  'remote_machines',
  'remote_reconnect',
  'reveal',
  'settings_get',
  'settings_set',
  'syntax_associations',
  'syntax_associations_set',
  'syntax_check',
  'syntax_delete',
  'syntax_list',
  'syntax_save',
  'syntax_text',
  'unsaved_set',
  'unsaved_settle_others',
  'unsaved_settled',
  'window_new',
  'workspace_close',
  'workspace_focus',
  'workspace_last',
  'workspace_open',
  'workspace_recent',
  'workspace_relative',
  'workspace_session_get',
  'workspace_session_set',
]);
// True while the open folder is on a remote machine.
let there = false;

// Calls a command of the Rust side. While the open folder is on a remote
// machine, a command that is not in HERE is passed on to that machine. It has
// the same name and the same arguments there, and what it reports comes
// through the same channel.
function route<T>(command: string, args?: InvokeArgs): Promise<T> {
  if (!there || HERE.has(command) || command.startsWith('selfcheck_'))
    return send<T>(command, args);
  const { onEvent, onOutput, ...rest } = (args ?? {}) as Record<
    string,
    unknown
  >;
  return send<T>('remote_call', {
    command,
    args: rest,
    onEvent: onEvent ?? onOutput ?? null,
  });
}

// Calls a command. A command of IN_ORDER is called when the commands of
// IN_ORDER asked for before it have answered. Every other command is called
// at once.
function invoke<T>(command: string, args?: InvokeArgs): Promise<T> {
  if (!IN_ORDER.has(command)) return route<T>(command, args);
  return lane.run(
    () => route<T>(command, args),
    NEWEST_ONLY.has(command) ? command : null,
  );
}

// Calls `handler` for the event `event` when the Rust side sends it to this
// window, or to all windows. The app can have several windows, and an
// event about a folder is sent only to the window that shows the folder
// (`windows::tell` in src-tauri/src/windows.rs). Returns a function that
// stops the calls.
function listen<T>(event: string, handler: EventCallback<T>) {
  return getCurrentWebviewWindow().listen<T>(event, handler);
}

let platform = '';
// The update the last `updateCheck` found, which `updateInstall` installs.
let foundUpdate: Update | null = null;
const RELEASES = 'https://github.com/aayushch/codjiva/releases/latest';

export const tauriApi: Api = {
  async appInfo() {
    const info = await invoke<AppInfo>('app_info');
    platform = info.platform;
    return info;
  },
  async pickFolder() {
    const picked = await open({
      directory: true,
      multiple: false,
      title: 'Open folder',
    });
    return typeof picked === 'string' ? picked : null;
  },
  async workspaceOpen(path) {
    const info = await invoke<WorkspaceInfo>('workspace_open', { path });
    there = info.machine != null;
    return info;
  },
  workspaceFocus: (path) => invoke('workspace_focus', { path }),
  windowNew: () => invoke('window_new'),
  async workspaceClose() {
    await invoke('workspace_close');
    there = false;
  },
  remoteMachines: () => invoke('remote_machines'),
  remoteFolders: (machine, path) => invoke('remote_folders', { machine, path }),
  remoteDismiss: (machine) => invoke('remote_dismiss', { machine }),
  remoteReconnect: () => invoke('remote_reconnect'),
  remoteAnswer: (token, answer) => invoke('remote_answer', { token, answer }),
  async onRemoteStatus(handler) {
    return listen<RemoteStatus>('remote-status', (event) =>
      handler(event.payload),
    );
  },
  async onRemoteAsked(handler) {
    return listen<RemoteQuestion>('remote-asked', (event) =>
      handler(event.payload),
    );
  },
  async onRemoteAskDropped(handler) {
    return listen<string>('remote-ask-dropped', (event) =>
      handler(event.payload),
    );
  },
  async onRemoteMissed(handler) {
    return listen('missed', () => handler());
  },
  async onMenuOpenRemote(handler) {
    return listen('menu-open-remote', () => handler());
  },
  workspaceRecent: () => invoke('workspace_recent'),
  workspaceLast: () => invoke('workspace_last'),
  workspaceSessionGet: () => invoke('workspace_session_get'),
  workspaceSessionSet: (session) =>
    invoke('workspace_session_set', { session }),
  treeChildren: (relPath, showIgnored) =>
    invoke('tree_children', { relPath, showIgnored }),
  fileInfo: (relPath) => invoke('file_info', { relPath }),
  fileRead: (relPath) => invoke('file_read', { relPath }),
  fileSave: (relPath, text, base) =>
    invoke('file_save', { relPath, text, base }),
  fileSavePieces: (relPath, pieces, stamp, bytes) =>
    invoke('file_save_pieces', { relPath, pieces, stamp, bytes }),
  gitLineEnding: (relPath) => invoke('git_line_ending', { relPath }),
  fileOpen: (relPath) => invoke('file_open', { relPath }),
  fileChunk: (relPath, chunk, stamp, from) =>
    invoke('file_chunk', { relPath, chunk, stamp, from }),
  fileFind: (relPath, query, matchCase, ticket, stamp) =>
    invoke('file_find', { relPath, query, matchCase, ticket, stamp }),
  fileFindChunk: (relPath, query, matchCase, chunk, stamp) =>
    invoke('file_find_chunk', { relPath, query, matchCase, chunk, stamp }),
  fileAnchor: (relPath, marks) => invoke('file_anchor', { relPath, marks }),
  logFilesSet: (relPaths) => invoke('log_files_set', { relPaths }),
  fileWatch: (relPath, on) => invoke('file_watch', { relPath, on }),
  fileFollow: (relPath, stamp) => invoke('file_follow', { relPath, stamp }),
  syntaxList: () => invoke('syntax_list'),
  syntaxText: (id) => invoke('syntax_text', { id }),
  syntaxCheck: (text) => invoke('syntax_check', { text }),
  syntaxSave: (id, text) => invoke('syntax_save', { id, text }),
  syntaxDelete: (id) => invoke('syntax_delete', { id }),
  syntaxAssociations: () => invoke('syntax_associations'),
  syntaxAssociationsSet: (list) => invoke('syntax_associations_set', { list }),
  syntaxOf: (relPath, coloured) => invoke('syntax_of', { relPath, coloured }),
  logUnpack: (relPath) => invoke('log_unpack', { relPath }),
  logCommandStart: (command, dir) =>
    invoke('log_command_start', { command, dir }),
  logCommandStatus: (relPath) => invoke('log_command_status', { relPath }),
  logCommandStop: (relPath) => invoke('log_command_stop', { relPath }),
  async onLogCommandEnded(handler) {
    return listen<CommandEnded>('log-command-ended', (event) =>
      handler(event.payload),
    );
  },
  logMerge: (relPaths) => invoke('log_merge', { relPaths }),
  // The Rust side sends what the shell prints as raw bytes, which arrive
  // as an ArrayBuffer, and the end of the shell as the object
  // `{ exit }` (see `terminal_open` in src-tauri/src/terminal.rs).
  async terminalOpen(cols, rows, onOutput) {
    const channel = new Channel<ArrayBuffer | { exit: number | null }>();
    channel.onmessage = (message) =>
      onOutput(
        message instanceof ArrayBuffer
          ? { data: new Uint8Array(message) }
          : { exit: message.exit },
      );
    return invoke<TerminalOpened>('terminal_open', {
      cols,
      rows,
      onOutput: channel,
    });
  },
  terminalAck: (id, bytes) => invoke('terminal_ack', { id, bytes }),
  terminalWrite: (id, data, binary) =>
    invoke('terminal_write', { id, data, binary }),
  terminalResize: (id, cols, rows) =>
    invoke('terminal_resize', { id, cols, rows }),
  terminalClose: (id) => invoke('terminal_close', { id }),
  clipboardText: () => invoke('clipboard_text'),
  clipboardHasText: () => invoke('clipboard_has_text'),
  syntaxSample: (relPath) => invoke('syntax_sample', { relPath }),
  async syntaxGenerate(relPath, askId, onEvent) {
    const channel = new Channel<AskEvent>();
    channel.onmessage = onEvent;
    return invoke('syntax_generate', { relPath, askId, onEvent: channel });
  },
  async syntaxRefine(relPath, text, request, askId, onEvent) {
    const channel = new Channel<AskEvent>();
    channel.onmessage = onEvent;
    return invoke('syntax_refine', {
      relPath,
      change: { text, request },
      askId,
      onEvent: channel,
    });
  },
  filePaint: (relPath, chunk, stamp, syntax, from, carried) =>
    invoke('file_paint', { relPath, chunk, stamp, syntax, from, carried }),
  fileFilter: (relPath, stamp, spec, ticket, syntax) =>
    invoke('file_filter', { relPath, stamp, spec, ticket, syntax }),
  fileFilterRows: (relPath, stamp, spec, first, count, syntax) =>
    invoke('file_filter_rows', {
      relPath,
      stamp,
      spec,
      first,
      count,
      syntax,
    }),
  fileFilterRow: (relPath, spec, line) =>
    invoke('file_filter_row', { relPath, spec, line }),
  fileMarks: (relPath, stamp, syntax, ticket) =>
    invoke('file_marks', { relPath, stamp, syntax, ticket }),
  logFields: (relPath, stamp, syntax, ticket) =>
    invoke('log_fields', { relPath, stamp, syntax, ticket }),
  logSpan: (relPath, stamp, syntax) =>
    invoke('log_span', { relPath, stamp, syntax }),
  watchesList: () => invoke('watches_list'),
  watchesSet: (relPath, specs) => invoke('watches_set', { relPath, specs }),
  watchSeen: (relPath, id) => invoke('watch_seen', { relPath, id }),
  async onWatchesChanged(handler) {
    return listen<FileWatches[]>('log-watches-changed', (event) =>
      handler(event.payload),
    );
  },
  tableOpen: (relPath, stamp, syntax) =>
    invoke('table_open', { relPath, stamp, syntax }),
  tableRows: (relPath, view, first, count, ticket) =>
    invoke('table_rows', { relPath, view, first, count, ticket }),
  tableStats: (relPath, view, column, ticket) =>
    invoke('table_stats', { relPath, view, column, ticket }),
  tableRecord: (relPath, row) => invoke('table_record', { relPath, row }),
  fileCopy: (relPath) => invoke('file_copy', { relPath }),
  fileImage: (relPath) => invoke('file_image', { relPath }),
  filesSearch: (query, limit) => invoke('files_search', { query, limit }),
  filesNamed: (names) => invoke('files_named', { names }),
  watchDirs: (dirs) => invoke('watch_dirs', { dirs }),
  storeEnsure: () => invoke('store_ensure'),
  gitignoreAdd: () => invoke('gitignore_add'),
  gitignoreKeepTracked: () => invoke('gitignore_keep_tracked'),
  gitignoreStopAsking: () => invoke('gitignore_stop_asking'),
  settingsGet: () => invoke('settings_get'),
  settingsSet: (settings) => invoke('settings_set', { settings }),
  openExternal: (relPath, line) => invoke('open_external', { relPath, line }),
  reveal: (relPath) => invoke('reveal', { relPath }),
  fileCreate: (dir, name) => invoke('file_create', { dir, name }),
  entryMove: (relPath, toDir) => invoke('entry_move', { relPath, toDir }),
  artifactFileCandidates: (path) =>
    invoke('artifact_file_candidates', { path }),
  artifactLocate: (from, to) => invoke('artifact_locate', { from, to }),
  async pickInWorkspace(folder) {
    let title = 'Choose the file';
    if (folder) title = 'Choose the folder';
    const picked = await open({ directory: folder, multiple: false, title });
    if (typeof picked !== 'string') return null;
    return invoke<string>('workspace_relative', { path: picked });
  },
  entryTrash: (relPath) => invoke('entry_trash', { relPath }),
  setFullscreen: (on) => getCurrentWindow().setFullscreen(on),
  setWindowTheme: (theme) => getCurrentWindow().setTheme(theme),
  agentsDetect: (refresh) => invoke('agents_detect', { refresh }),
  apiProviders: () => invoke('api_providers'),
  apiKeySet: (providerId, key) => invoke('api_key_set', { providerId, key }),
  apiKeyClear: (providerId) => invoke('api_key_clear', { providerId }),
  apiCheck: (providerId) => invoke('api_check', { providerId }),
  companionsSuggest: (relPath) => invoke('companions_suggest', { relPath }),
  companionsIgnoreCheck: (patterns, paths) =>
    invoke('companions_ignore_check', { patterns, paths }),
  folderInfo: (relPath) => invoke('folder_info', { relPath }),
  composePropose: (artifactIds) => invoke('compose_propose', { artifactIds }),
  feedbackCapture: (rect) => invoke('feedback_capture', { rect }),
  async jobStart(request, onEvent) {
    const channel = new Channel<JobEvent>();
    channel.onmessage = onEvent;
    return invoke<string>('job_start', { request, onEvent: channel });
  },
  jobEstimate: (request) => invoke('job_estimate', { request }),
  jobCancel: (jobId) => invoke('job_cancel', { jobId }),
  jobValidated: (token, report) => invoke('job_validated', { token, report }),
  artifactList: () => invoke('artifact_list'),
  artifactCheck: (id) => invoke('artifact_check', { id }),
  artifactDetail: (id, version) => invoke('artifact_detail', { id, version }),
  artifactSetCurrent: (id, version) =>
    invoke('artifact_set_current', { id, version }),
  artifactDelete: (id) => invoke('artifact_delete', { id }),
  async artifactExport(id, version, suggestedName) {
    const destPath = await save({
      title: 'Export HTML',
      defaultPath: suggestedName,
      filters: [{ name: 'HTML', extensions: ['html'] }],
    });
    if (!destPath) return null;
    await invoke('artifact_export', { id, version, destPath });
    return destPath;
  },
  artifactOpenInBrowser: (id, version) =>
    invoke('artifact_open_in_browser', { id, version }),
  artifactReveal: (id, version) => invoke('artifact_reveal', { id, version }),
  guardRevert: (violations) => invoke('guard_revert', { violations }),
  gitBlame: (relPath, line) => invoke('git_blame', { relPath, line }),
  gitStatus: () => invoke('git_status'),
  gitFileHistory: (relPath) => invoke('git_file_history', { relPath }),
  gitFileDiff: (old, next, ignoreWhitespace, words) =>
    invoke('git_file_diff', { old, new: next, ignoreWhitespace, words }),
  gitCommitChanges: (commit) => invoke('git_commit_changes', { commit }),
  gitUncommittedChanges: () => invoke('git_uncommitted_changes'),
  gitChangeSearch: (target, text) =>
    invoke('git_change_search', { target, text }),
  gitLog: (skip, limit) => invoke('git_log', { skip, limit }),
  gitBranch: () => invoke('git_branch'),
  gitHead: () => invoke('git_head'),
  gitBranches: () => invoke('git_branches'),
  gitCompareBranches: (base, head, sinceSplit) =>
    invoke('git_compare_branches', { base, head, sinceSplit }),
  gitSwitchBranch: (refname) => invoke('git_switch_branch', { refname }),
  navLookup: (relPath, line, column, declaration, shown) =>
    invoke('nav_lookup', { relPath, line, column, declaration, shown }),
  async navReferences(relPath, line, column, onEvent, shown) {
    const channel = new Channel<NavRefsEvent>();
    channel.onmessage = onEvent;
    await invoke('nav_references', {
      relPath,
      line,
      column,
      shown,
      onEvent: channel,
    });
  },
  navLookupVersion: (side, line, column, declaration) =>
    invoke('nav_lookup_version', { side, line, column, declaration }),
  async navReferencesVersion(side, line, column, onEvent) {
    const channel = new Channel<NavRefsEvent>();
    channel.onmessage = onEvent;
    await invoke('nav_references_version', {
      side,
      line,
      column,
      onEvent: channel,
    });
  },
  navImport: (relPath, specifier) =>
    invoke('nav_import', { relPath, specifier }),
  lspStatus: () => invoke('lsp_status'),
  lspOpen: (relPath, text) => invoke('lsp_open', { relPath, text }),
  lspChange: (relPath, version, changes) =>
    invoke('lsp_change', { relPath, version, changes }),
  lspSave: (relPath) => invoke('lsp_save', { relPath }),
  lspClose: (relPath) => invoke('lsp_close', { relPath }),
  lspHover: (relPath, line, column) =>
    invoke('lsp_hover', { relPath, line, column }),
  lspCompletion: (relPath, line, column, prefix, trigger) =>
    invoke('lsp_completion', { relPath, line, column, prefix, trigger }),
  onLspChanged: (handler) =>
    listen<LspReport>('lsp-changed', (event) => handler(event.payload)),
  formatStatus: () => invoke('format_status'),
  formatText: (relPath, text, lines, formatter) =>
    invoke('format_text', {
      relPath,
      text,
      firstLine: lines?.first ?? null,
      lastLine: lines?.last ?? null,
      formatter,
    }),
  navCancel: () => invoke('nav_cancel'),
  navOutline: (relPath) => invoke('nav_outline', { relPath }),
  navSymbols: (query, limit) => invoke('nav_symbols', { query, limit }),
  navRefresh: () => invoke('nav_refresh'),
  async textSearch(query, onEvent) {
    const channel = new Channel<TextSearchEvent>();
    channel.onmessage = onEvent;
    await invoke('text_search', { query, onEvent: channel });
  },
  textSearchCancel: () => invoke('text_search_cancel'),
  suggestCached: (relPath) => invoke('suggest_cached', { relPath }),
  suggestViews: (relPath) => invoke('suggest_views', { relPath }),
  threadList: () => invoke('thread_list'),
  async threadAsk(request, askId, onEvent) {
    const channel = new Channel<AskEvent>();
    channel.onmessage = onEvent;
    return invoke('thread_ask', { request, askId, onEvent: channel });
  },
  threadDelete: (id) => invoke('thread_delete', { id }),
  scopeForSelection: (relPath, startLine, endLine) =>
    invoke('scope_for_selection', { relPath, startLine, endLine }),
  artifactRebuild: (id, version) => invoke('artifact_rebuild', { id, version }),
  async onValidateRequest(handler) {
    return listen<ValidateRequest>('validate-request', (event) =>
      handler(event.payload),
    );
  },
  async onFsChanged(handler) {
    return listen<Changes>('fs-changed', (event) => handler(event.payload));
  },
  async onFileChanged(handler) {
    return listen<FileChanged>('file-changed', (event) =>
      handler(event.payload),
    );
  },
  async onSyntaxChanged(handler) {
    return listen('syntax-changed', () => handler());
  },
  unsavedSet: (unsaved) => invoke('unsaved_set', { unsaved }),
  async onUnsavedAsked(handler) {
    return listen<UnsavedAsk>('unsaved-asked', (event) =>
      handler(event.payload),
    );
  },
  unsavedSettled: (token, goOn) => invoke('unsaved_settled', { token, goOn }),
  unsavedSettleOthers: (lost) => invoke('unsaved_settle_others', { lost }),
  async onSettingsChanged(handler) {
    return listen<Settings>('settings-changed', (event) =>
      handler(event.payload),
    );
  },
  async onMenuOpenFolder(handler) {
    return listen('menu-open-folder', () => handler());
  },
  // On Windows a custom scheme is reached through an http address on a reserved
  // host name; on macOS and Linux the scheme is used directly.
  artifactUrl(path) {
    return platform === 'windows'
      ? `http://codjiva.localhost/${path}`
      : `codjiva://localhost/${path}`;
  },
  // The updater and the two plugins below are loaded when they are first
  // needed, so they are not part of the app's start-up.
  async updateCheck() {
    const { check } = await import('@tauri-apps/plugin-updater');
    foundUpdate = await check();
    if (!foundUpdate) return null;
    return {
      version: foundUpdate.version,
      notes: foundUpdate.body ?? null,
      // On Windows the updater starts the installer and ends the app.
      installEndsApp: platform === 'windows',
    };
  },
  async updateDownload(onProgress) {
    if (!foundUpdate) throw new Error('There is no update to install.');
    let total = 0;
    let received = 0;
    await foundUpdate.download((event) => {
      if (event.event === 'Started') {
        total = event.data.contentLength ?? 0;
      } else if (event.event === 'Progress') {
        received += event.data.chunkLength;
        if (total > 0) {
          onProgress(Math.min(100, Math.round((received / total) * 100)));
        }
      } else if (event.event === 'Finished') {
        onProgress(100);
      }
    });
  },
  async updateInstall() {
    if (!foundUpdate) throw new Error('There is no update to install.');
    await foundUpdate.install();
  },
  // The app is restarted after the commands of IN_ORDER that were asked
  // for before, so that what they write is on disk.
  async relaunch() {
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await lane.idle();
    await relaunch();
  },
  async openReleases() {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(RELEASES);
  },
  async openWebAddress(address) {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(address);
  },
};
