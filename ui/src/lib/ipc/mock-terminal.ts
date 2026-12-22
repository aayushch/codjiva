// The terminals of the mock backend. A mock terminal runs no shell. It is
// a small stand-in that writes a prompt, shows what is typed, and knows a
// few commands, which is enough for the terminal panel to be used and
// tested in a browser.
//
// What the stand-in does with a line the user ended with Enter.
//   - `echo <text>` prints the text.
//   - `size` prints the columns and rows of the terminal.
//   - `flood <n>` prints `n` numbered lines as fast as the window draws
//     them (see "Holding back" below).
//   - `exit` and `exit <code>` end the stand-in with that exit code.
//   - `fail` ends the stand-in with the exit code 1.
//   - Anything else prints that the command was not found.
// Backspace removes the last character of the line, and Control+C drops
// the line.
//
// Holding back. The real backend stops reading from a shell while more
// than 100,000 bytes of its output are not acknowledged with
// `terminalAck`, and reads again below 5,000. `flood` keeps to the same
// rule, so the test can see that the panel acknowledges what it draws.
//
// For the end-to-end test. `window.__mockTerminals` lists every terminal
// that was opened: its number, its size, the text that was written to it,
// how many bytes it sent and how many were acknowledged, and whether it
// has ended. With `window.__mockTerminalFails` set to a text, the next
// `terminalOpen` fails with that text as its message. `clipboardText`
// answers `window.__mockClipboard`, and `clipboardHasText` says whether it
// holds text.

import type { Api, AppError, TerminalOutput } from './types';

// The numbers of the real backend (`HIGH_WATER` and `LOW_WATER` in
// crates/codjiva-core/src/terminal.rs).
const HIGH_WATER = 100_000;
const LOW_WATER = 5_000;
// How many lines `flood` prints in one piece.
const FLOOD_LINES = 200;

type MockTerminal = {
  id: number;
  cols: number;
  rows: number;
  written: string;
  sent: number;
  acked: number;
  ended: boolean;
  // The line the user is typing.
  line: string;
  onOutput: (output: TerminalOutput) => void;
  // Runs when bytes were acknowledged. `flood` waits here.
  onAck: (() => void) | null;
};

const PROMPT = '$ ';
const encoder = new TextEncoder();

type Methods = Pick<
  Api,
  | 'terminalOpen'
  | 'terminalAck'
  | 'terminalWrite'
  | 'terminalResize'
  | 'terminalClose'
  | 'clipboardText'
  | 'clipboardHasText'
>;

export function terminalMock(): Methods {
  const terminals: MockTerminal[] = [];
  (window as any).__mockTerminals = terminals;
  const find = (id: number) =>
    terminals.find((terminal) => terminal.id === id && !terminal.ended);

  function print(terminal: MockTerminal, text: string) {
    if (terminal.ended) return;
    const data = encoder.encode(text);
    terminal.sent += data.length;
    terminal.onOutput({ data });
  }
  function end(terminal: MockTerminal, code: number | null) {
    if (terminal.ended) return;
    terminal.ended = true;
    terminal.onOutput({ exit: code });
  }
  // Prints `count` numbered lines, FLOOD_LINES at a time, and then the
  // prompt. It waits while too many bytes are not acknowledged.
  function flood(terminal: MockTerminal, count: number) {
    let next = 1;
    let held = false;
    const step = () => {
      if (terminal.ended) return;
      const waiting = terminal.sent - terminal.acked;
      if (held ? waiting >= LOW_WATER : waiting > HIGH_WATER) {
        held = true;
        terminal.onAck = step;
        return;
      }
      held = false;
      terminal.onAck = null;
      let text = '';
      for (let n = 0; n < FLOOD_LINES && next <= count; n++, next++)
        text += `line ${next} of the flood\r\n`;
      if (next > count) return print(terminal, text + PROMPT);
      print(terminal, text);
      setTimeout(step, 0);
    };
    step();
  }
  function run(terminal: MockTerminal, line: string) {
    const [command, ...rest] = line.trim().split(/\s+/);
    const argument = rest.join(' ');
    if (command === 'exit') return end(terminal, Number(argument) || 0);
    if (command === 'fail') return end(terminal, 1);
    if (command === 'flood') {
      print(terminal, '\r\n');
      return flood(terminal, Number(argument) || 1000);
    }
    let said = '';
    if (command === 'echo') said = `${argument}\r\n`;
    else if (command === 'size')
      said = `${terminal.cols} columns, ${terminal.rows} rows\r\n`;
    else if (command) said = `mock: command not found: ${command}\r\n`;
    print(terminal, `\r\n${said}${PROMPT}`);
  }
  function type(terminal: MockTerminal, char: string) {
    if (char === '\r') {
      const line = terminal.line;
      terminal.line = '';
      run(terminal, line);
    } else if (char === '\x7f') {
      if (!terminal.line) return;
      terminal.line = terminal.line.slice(0, -1);
      print(terminal, '\b \b');
    } else if (char === '\x03') {
      terminal.line = '';
      print(terminal, `^C\r\n${PROMPT}`);
    } else if (char >= ' ') {
      terminal.line += char;
      print(terminal, char);
    }
  }

  return {
    async terminalOpen(cols, rows, onOutput) {
      const fails = (window as any).__mockTerminalFails;
      if (fails) {
        (window as any).__mockTerminalFails = null;
        const error: AppError = { code: 'terminal_failed', message: fails };
        throw error;
      }
      const terminal: MockTerminal = {
        id: terminals.length + 1,
        cols,
        rows,
        written: '',
        sent: 0,
        acked: 0,
        ended: false,
        line: '',
        onOutput,
        onAck: null,
      };
      terminals.push(terminal);
      // The first output comes after the answer, as it does from a shell.
      setTimeout(() => print(terminal, `mock shell\r\n${PROMPT}`), 0);
      return { id: terminal.id, shell: 'mock' };
    },
    async terminalAck(id, bytes) {
      const terminal = find(id);
      if (!terminal) return;
      terminal.acked += bytes;
      terminal.onAck?.();
    },
    async terminalWrite(id, data) {
      const terminal = find(id);
      if (!terminal) return;
      terminal.written += data;
      for (const char of data) type(terminal, char);
    },
    // With a number of milliseconds in `window.__mockResizeDelay`, the
    // answer takes that long. The end-to-end test reads how many of these
    // calls ran at the same time at most in `window.__mockResizesAtOnce`.
    async terminalResize(id, cols, rows) {
      const w = window as any;
      w.__mockResizesRunning = (w.__mockResizesRunning ?? 0) + 1;
      w.__mockResizesAtOnce = Math.max(
        w.__mockResizesAtOnce ?? 0,
        w.__mockResizesRunning,
      );
      if (w.__mockResizeDelay)
        await new Promise((done) => setTimeout(done, w.__mockResizeDelay));
      w.__mockResizesRunning--;
      const terminal = find(id);
      if (terminal) Object.assign(terminal, { cols, rows });
    },
    async terminalClose(id) {
      const terminal = find(id);
      // The real backend ends the shell with a signal, so the end has no
      // exit code.
      if (terminal) setTimeout(() => end(terminal, null), 0);
    },
    async clipboardText() {
      return (window as any).__mockClipboard ?? '';
    },
    async clipboardHasText() {
      return !!(window as any).__mockClipboard;
    },
  };
}
