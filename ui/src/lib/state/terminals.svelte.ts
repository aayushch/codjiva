// The terminals of the terminal panel (TerminalPanel.svelte, the tab
// "Terminal" of the panel at the bottom of the window).
//
// A terminal is two things that this file connects.
//   - A shell that the backend runs in the folder of the workspace
//     (`terminalOpen` and the other terminal calls of the backend).
//   - A drawing of what the shell prints, made by the library xterm.js
//     (`Terminal` of '@xterm/xterm'). It reads the control codes of a
//     terminal, keeps the lines that scrolled away, and turns keys into
//     the text a shell expects.
//
// A terminal lives as long as its shell, whether the panel shows it or
// not. Its drawing is kept in an element of its own (`holder`), which
// TerminalPanel.svelte puts into the panel while the terminal is shown and
// takes out again otherwise. So the user can close the panel, or look at
// the jobs, and find the terminal as it was.
//
// xterm.js is about 350 kB of script. It is loaded when the first terminal
// is made (`add`), not when the app starts.
//
// When a terminal starts. `add` makes the terminal and its drawing. The
// shell is started when the panel shows the terminal for the first time
// (`attach`), because only then is it known how many columns and rows fit
// the panel, and a shell should start at the right size.
//
// When a terminal ends.
//   - The user closes it (`close`). The backend ends the shell.
//   - The shell ends by itself, for example after `exit`. The terminal is
//     removed. An exit code other than 0 is said in a notice.
//   - Another folder is opened or the folder is closed (`reset`). The
//     backend has ended every shell by then.

import type { ITheme, Terminal } from '@xterm/xterm';
import { api, type TerminalOutput } from '$lib/ipc';
import { app, codeFontSize } from './app.svelte';

// How many lines that scrolled out of view a terminal keeps. It is the
// number of VS Code's terminal (`terminal.integrated.scrollback`) and the
// one xterm.js starts with.
const SCROLLBACK = 1000;
// The interface tells the backend how many bytes it has drawn once this
// many are drawn and not told yet, and not after every piece, so that a
// key and its echo do not cost a call each. It is the number of VS Code's
// terminal (`CharCountAckSize`). It must not be greater than the number
// below which the backend reads again (5,000, `LOW_WATER` in
// crates/codjiva-core/src/terminal.rs): what is drawn and not told yet
// counts as not drawn there.
const ACK_SIZE = 5000;
// The width in pixels xterm.js keeps free at the right edge for its scroll
// bar (`DEFAULT_SCROLL_BAR_WIDTH` in its source). `fit` leaves it out of
// the width it gives to the columns.
const SCROLL_BAR_WIDTH = 14;
// The least contrast between a text colour and the background. A program
// that asks for a colour with less gets a lighter or a darker one, so that
// for example dark blue on the dark background stays readable. It is the
// number of VS Code's terminal
// (`terminal.integrated.minimumContrastRatio`).
const MIN_CONTRAST = 4.5;

// The sixteen colours programs ask for by number, for the dark and for the
// light theme. They are the colours of VS Code's terminal
// (`terminalColorRegistry.ts`).
const ANSI: Record<'dark' | 'light', ITheme> = {
  dark: {
    black: '#000000',
    red: '#cd3131',
    green: '#0dbc79',
    yellow: '#e5e510',
    blue: '#2472c8',
    magenta: '#bc3fbc',
    cyan: '#11a8cd',
    white: '#e5e5e5',
    brightBlack: '#666666',
    brightRed: '#f14c4c',
    brightGreen: '#23d18b',
    brightYellow: '#f5f543',
    brightBlue: '#3b8eea',
    brightMagenta: '#d670d6',
    brightCyan: '#29b8db',
    brightWhite: '#e5e5e5',
  },
  light: {
    black: '#000000',
    red: '#cd3131',
    green: '#107c10',
    yellow: '#949800',
    blue: '#0451a5',
    magenta: '#bc05bc',
    cyan: '#0598bc',
    white: '#555555',
    brightBlack: '#666666',
    brightRed: '#f14c4c',
    brightGreen: '#14ce14',
    brightYellow: '#b5ba00',
    brightBlue: '#3b8eea',
    brightMagenta: '#d670d6',
    brightCyan: '#29b8db',
    brightWhite: '#a5a5a5',
  },
};

// The colours of a terminal: the background of the panel, the text colour
// and the main colour of the app's theme, read from the style sheet, and
// the sixteen numbered colours. The selection is the main colour at 35%,
// as a selection is everywhere in the app.
function themeNow(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => style.getPropertyValue(name).trim();
  const main = token('--main');
  return {
    ...ANSI[app.theme],
    background: token('--shell-bar'),
    foreground: token('--second'),
    cursor: main,
    cursorAccent: token('--shell-bar'),
    // 0x59 of 0xff is 35%.
    selectionBackground: /^#[0-9a-f]{6}$/i.test(main) ? `${main}59` : main,
    scrollbarSliderBackground: `${token('--shell-tick')}55`,
    scrollbarSliderHoverBackground: `${token('--shell-tick')}88`,
    scrollbarSliderActiveBackground: `${token('--shell-tick')}aa`,
  };
}

export class TerminalView {
  // What the list calls the terminal: the name of its shell once the
  // shell has started, with a number when several have that name.
  title = $state('Terminal');
  constructor(
    // Tells the terminals of the list apart. It never changes.
    readonly key: number,
    // The drawing, and the element it is drawn in.
    readonly term: Terminal,
    readonly holder: HTMLDivElement,
  ) {}
}

// What this file keeps about a terminal besides what the panel shows.
type Private = {
  // The number of the shell in the backend, once it has started.
  id: number | null;
  // True once xterm.js has drawn into `holder`.
  drawn: boolean;
  // True from the moment the shell is asked for.
  started: boolean;
  // True once the user closed the terminal, or a folder change did.
  gone: boolean;
  // How many bytes were drawn and not told to the backend yet.
  drawnBytes: number;
  // The columns and rows the shell was started with or was told last.
  // Both are 0 until the shell has started.
  cols: number;
  rows: number;
  // True while `resize` is telling the shell a new size.
  resizing: boolean;
  // The writes to the shell wait for each other here, so that they reach
  // the shell in the order of the keys.
  writes: Promise<unknown>;
  // The last text the user typed. A shell that ends right after
  // Control+D was ended by the user on purpose.
  lastTyped: string;
};

class Terminals {
  // The terminals, oldest first. The list is replaced when a terminal is
  // added or removed, and not changed in place.
  list = $state.raw<TerminalView[]>([]);
  // The `key` of the terminal the panel shows. Null while `list` is empty.
  shownKey = $state<number | null>(null);
  shown = $derived(
    this.list.find((view) => view.key === this.shownKey) ?? null,
  );
  // Counts the times the shown terminal was asked to take the keyboard
  // focus. TerminalPanel.svelte focuses it whenever this number changes.
  focusAsked = $state(0);
  // How many calls of `add` are waiting for xterm.js to load.
  adding = $state(0);

  private nextKey = 1;
  private kept = new Map<number, Private>();
  // xterm.js and its style sheet, once `add` has asked for them.
  private library: Promise<typeof import('@xterm/xterm')> | null = null;
  // Counts the calls of `reset`. An `add` that waited for xterm.js while
  // the folder was changed makes no terminal.
  private resets = 0;

  // Makes a terminal, shows it in the panel and gives it the keyboard
  // focus. Its shell starts when the panel has put it on screen.
  async add() {
    const resets = this.resets;
    this.library ??= Promise.all([
      import('@xterm/xterm'),
      import('@xterm/xterm/css/xterm.css'),
    ]).then(([library]) => library);
    this.adding++;
    let Terminal: typeof import('@xterm/xterm').Terminal;
    try {
      ({ Terminal } = await this.library);
    } catch (error) {
      this.library = null;
      app.fail(error);
      return;
    } finally {
      this.adding--;
    }
    if (resets !== this.resets) return;
    const holder = document.createElement('div');
    holder.className = 'term-holder';
    const term = new Terminal({
      fontFamily: getComputedStyle(document.documentElement)
        .getPropertyValue('--mono')
        .trim(),
      fontSize: codeFontSize(app.settings?.codeFontSize),
      scrollback: SCROLLBACK,
      minimumContrastRatio: MIN_CONTRAST,
      theme: themeNow(),
    });
    const view = new TerminalView(this.nextKey++, term, holder);
    const own: Private = {
      id: null,
      drawn: false,
      started: false,
      gone: false,
      drawnBytes: 0,
      cols: 0,
      rows: 0,
      resizing: false,
      writes: Promise.resolve(),
      lastTyped: '',
    };
    this.kept.set(view.key, own);
    term.onData((data) => {
      own.lastTyped = data;
      this.write(own, data, false);
    });
    term.onBinary((data) => this.write(own, data, true));
    term.onResize(() => void this.resize(view, own));
    term.attachCustomKeyEventHandler((event) => this.onKey(view, event));
    this.list = [...this.list, view];
    this.shownKey = view.key;
    this.focusAsked++;
  }

  // Shows the terminal with this key in the panel and gives it the
  // keyboard focus.
  show(key: number) {
    this.shownKey = key;
    this.focusAsked++;
  }

  // Puts the drawing of `view` into `place`, an element of the panel that
  // is on screen, and makes it as large as `place`. The first time, the
  // drawing is made and the shell is started.
  attach(view: TerminalView, place: HTMLElement) {
    const own = this.kept.get(view.key);
    if (!own || own.gone) return;
    if (view.holder.parentElement !== place) place.replaceChildren(view.holder);
    if (!own.drawn) {
      own.drawn = true;
      view.term.open(view.holder);
    }
    this.fit(view);
    if (!own.started) {
      own.started = true;
      void this.start(view, own);
    }
  }

  // Gives the terminal as many columns and rows as fit the element its
  // drawing is in. xterm.js draws a screen of `cols` by `rows` cells of
  // one size (the element `.xterm-screen`), so the size of a cell is the
  // size of that screen divided by them. Nothing is done while the
  // drawing is not on screen, where every size is 0.
  fit(view: TerminalView) {
    const screen = view.holder.querySelector('.xterm-screen');
    const place = view.holder.parentElement;
    if (!screen || !place) return;
    const drawn = screen.getBoundingClientRect();
    const cell = {
      width: drawn.width / view.term.cols,
      height: drawn.height / view.term.rows,
    };
    if (!(cell.width > 0) || !(cell.height > 0)) return;
    const room = view.holder.getBoundingClientRect();
    const cols = Math.max(
      2,
      Math.floor((room.width - SCROLL_BAR_WIDTH) / cell.width),
    );
    const rows = Math.max(1, Math.floor(room.height / cell.height));
    if (cols !== view.term.cols || rows !== view.term.rows)
      view.term.resize(cols, rows);
  }

  // Gives every terminal the colours of the app's theme and the size of
  // the code font. TerminalPanel.svelte calls it when one of them changed,
  // and fits the shown terminal afterwards, because a new font size
  // changes how many columns and rows fit.
  restyle() {
    const theme = themeNow();
    const fontSize = codeFontSize(app.settings?.codeFontSize);
    for (const view of this.list) {
      view.term.options.theme = theme;
      if (view.term.options.fontSize !== fontSize)
        view.term.options.fontSize = fontSize;
    }
  }

  // Ends the terminal with this key and its shell (see `remove` for what
  // the panel shows afterwards).
  close(key: number) {
    const at = this.list.findIndex((view) => view.key === key);
    if (at < 0) return;
    const own = this.kept.get(key);
    if (own?.id != null) void api.terminalClose(own.id).catch(() => {});
    this.remove(key);
  }

  // Forgets every terminal without a word to the backend, which has ended
  // their shells: another folder was opened, or the folder was closed.
  reset() {
    this.resets++;
    for (const view of this.list) this.remove(view.key);
  }

  // True when the keyboard focus is in a terminal.
  hasFocus(): boolean {
    return !!document.activeElement?.closest('.term-holder');
  }

  // What the context menu of the terminal offers.
  copy(view: TerminalView) {
    const text = view.term.getSelection();
    if (text) void navigator.clipboard.writeText(text);
  }
  async paste(view: TerminalView) {
    try {
      const text = await api.clipboardText();
      if (text) view.term.paste(text);
    } catch (error) {
      app.fail(error);
    }
    view.term.focus();
  }

  // Takes the terminal with this key out of the list and frees its
  // drawing.
  //   - If the panel showed it and other terminals are left, the terminal
  //     that was next to it in the list is shown in its place.
  //   - If it was the last terminal and the panel is on its Terminal tab,
  //     the panel is closed. Opening the panel again starts a new
  //     terminal (see TerminalPanel.svelte).
  private remove(key: number) {
    const at = this.list.findIndex((view) => view.key === key);
    if (at < 0) return;
    const view = this.list[at];
    const own = this.kept.get(key);
    if (own) own.gone = true;
    this.kept.delete(key);
    this.list = this.list.filter((one) => one.key !== key);
    if (this.shownKey === key) {
      const next = this.list[Math.min(at, this.list.length - 1)];
      this.shownKey = next?.key ?? null;
      if (next) this.focusAsked++;
    }
    if (!this.list.length && app.dockTab === 'terminal') app.dockOpen = false;
    view.term.dispose();
    view.holder.remove();
  }

  // Starts the shell of `view` at the size its drawing has now.
  private async start(view: TerminalView, own: Private) {
    const { cols, rows } = view.term;
    try {
      const opened = await api.terminalOpen(cols, rows, (output) =>
        this.onOutput(view, own, output),
      );
      own.id = opened.id;
      // The user closed the terminal, or opened another folder, while the
      // shell was starting.
      if (own.gone) {
        void api.terminalClose(opened.id).catch(() => {});
        return;
      }
      this.rename(view, opened.shell);
      own.cols = cols;
      own.rows = rows;
      // The panel may have been resized while the shell was starting.
      void this.resize(view, own);
    } catch (error) {
      if (own.gone) return;
      this.remove(view.key);
      app.fail(error);
    }
  }

  // Tells the shell of `view` how many columns and rows its drawing has,
  // when the shell does not have that size yet. xterm.js asks for this
  // every time the drawing gets another size, which is once a frame while
  // the user drags the edge of the panel.
  //
  // One call to the backend runs at a time. When the drawing gets another
  // size while a call is running, no second call is started. The loop
  // looks at the drawing again when the call has answered and sends the
  // size the drawing has then. So the calls reach the shell in order, and
  // the shell ends with the size of the drawing.
  //
  // Nothing is sent before the shell has started. `start` calls this when
  // it has.
  private async resize(view: TerminalView, own: Private) {
    if (own.resizing) return;
    own.resizing = true;
    try {
      while (own.id != null && !own.gone) {
        const { cols, rows } = view.term;
        if (cols === own.cols && rows === own.rows) break;
        await api.terminalResize(own.id, cols, rows);
        own.cols = cols;
        own.rows = rows;
      }
    } catch (error) {
      if (!own.gone) app.fail(error);
    } finally {
      own.resizing = false;
    }
  }

  // Gives the terminal the name of its shell. When other terminals of the
  // list have that name, it gets the lowest number that is free: "zsh",
  // "zsh 2", "zsh 3".
  private rename(view: TerminalView, shell: string) {
    const taken = new Set(
      this.list.filter((one) => one !== view).map((one) => one.title),
    );
    let title = shell;
    for (let n = 2; taken.has(title); n++) title = `${shell} ${n}`;
    view.title = title;
  }

  private onOutput(view: TerminalView, own: Private, output: TerminalOutput) {
    if (own.gone) return;
    if ('data' in output) {
      const bytes = output.data.length;
      // xterm.js calls back when it has worked the bytes into its screen.
      view.term.write(output.data, () => {
        own.drawnBytes += bytes;
        if (own.drawnBytes < ACK_SIZE || own.id == null || own.gone) return;
        void api.terminalAck(own.id, own.drawnBytes).catch(() => {});
        own.drawnBytes = 0;
      });
      return;
    }
    // The shell has ended. As in VS Code's terminal, an exit code other
    // than 0 is said, unless the user ended the shell with Control+D.
    this.remove(view.key);
    if (output.exit !== 0 && own.lastTyped !== '\x04')
      app.notify(
        output.exit == null
          ? `The shell of the terminal "${view.title}" was ended by a signal.`
          : `The shell of the terminal "${view.title}" ended with exit code ${output.exit}.`,
        'error',
      );
  }

  // Sends `data` to the shell after every earlier write has been sent.
  // Keys the user types before the shell has started are not sent.
  private write(own: Private, data: string, binary: boolean) {
    own.writes = own.writes.then(async () => {
      if (own.id == null || own.gone) return;
      try {
        await api.terminalWrite(own.id, data, binary);
      } catch (error) {
        if (!own.gone) app.fail(error);
      }
    });
  }

  // Called by xterm.js for every key event in a terminal, before it does
  // anything with the key. Returning false makes xterm.js leave the key
  // alone: it sends nothing to the shell and does not stop the event, so
  // the event reaches the handlers of the app (`onKey` in App.svelte) and
  // what the webview does for the key, such as a paste.
  //
  // The keys that are kept from the shell, as in VS Code's terminal.
  //   - On macOS, every key with Command. They are the shortcuts of the
  //     app, and copy and paste, which the webview does itself.
  //   - Control with the key `: it shows and hides the terminal.
  //   - Outside macOS, Control+Shift+R, which reloads the window,
  //     Control+Shift+Y, which shows and hides the panel,
  //     Control+Shift+C, which copies the selection, and Control+Shift+V
  //     and Shift+Insert, which paste.
  //   - On Windows also Control+C while text is selected, which copies it
  //     and drops the selection, and Control+V, which pastes.
  // Every other key goes to the shell, including the shortcuts of the app
  // that are made with Control outside macOS, such as Control+P.
  private onKey(view: TerminalView, event: KeyboardEvent): boolean {
    const mac = app.info?.platform === 'macos';
    if (mac && event.metaKey) return false;
    if (event.ctrlKey && event.code === 'Backquote') return false;
    if (mac) return true;
    const down = event.type === 'keydown';
    const act = (what: () => void) => {
      if (down) {
        event.preventDefault();
        what();
      }
      return false;
    };
    const key = event.key.toLowerCase();
    const windows = app.info?.platform === 'windows';
    if (event.ctrlKey && event.shiftKey && !event.altKey) {
      if (key === 'r' || key === 'y') return false;
      if (key === 'c') return act(() => this.copy(view));
      if (key === 'v') return act(() => void this.paste(view));
    }
    if (event.shiftKey && !event.ctrlKey && event.key === 'Insert')
      return act(() => void this.paste(view));
    if (windows && event.ctrlKey && !event.shiftKey && !event.altKey) {
      if (key === 'c' && view.term.hasSelection())
        return act(() => {
          this.copy(view);
          view.term.clearSelection();
        });
      if (key === 'v') return act(() => void this.paste(view));
    }
    return true;
  }
}

export const terminals = new Terminals();
