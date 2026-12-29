# Codjiva

Codjiva is a code editor built from the ground up to **draw code as well as edit it**. You open a folder and
work on its files as in any editor. For any file, an AI agent you already use reads the code and draws how it
works.

[![The Codjiva window. The source of a Go file is on screen. The Visuals menu opens and Film is chosen. The film then plays: an order moves through the machines of a Go order handler, and a caption explains each step.](docs/images/film.gif)](https://aayushch.github.io/codjiva/#demo)

*Codjiva playing a film it made from [one Go file](fixtures/go-orders/internal/orders/handler.go). This
recording is silent. [The project's web page](https://aayushch.github.io/codjiva/#demo) plays the same film
with sound.*

Everything Codjiva draws is plain HTML, saved in a `.codjiva/` folder inside your project. An exported artifact
is one file that opens in any browser, offline. Codjiva runs on macOS, Windows and Linux.

**[Download](https://github.com/aayushch/codjiva/releases/latest)** ·
**[Live example](https://aayushch.github.io/codjiva/#demo)** · **[Guide](docs/GUIDE.md)**

## Core features

### Editing

The **Source** view is the editor. Type in it and save with ⌘S (Ctrl+S).

- **Any size of file.** A file over 2 MiB is read and saved in pieces and is never loaded whole.
- **Vim keys**, if you like.
- **Follow names.** Definitions and references for eight languages are built in and need no other program.
  Codjiva also works with the language servers and formatters you have installed.
- **Git.** What changed in each file and on each line, the commits of the branch, and the diff between any
  two versions of a file.
- **A terminal**, find in files, an outline of the file, and several windows with one folder each.
- **Folders on remote machines** over ssh, with the agents, terminals and logs running there.

More in the [guide](docs/GUIDE.md#editing-a-file).

### Visuals

Your agent draws these from the code, and Codjiva tests each one before you see it.

| | |
|---|---|
| **Blueprint** | A still picture of a file or a folder that you can explore. Click a part to see its code. |
| **Film** | A short narrated film that follows one piece of work through a file and the files around it. |
| **Step-through** | The states of a file, which you run on your own input, one step at a time. |
| **Schema** | The data shapes of a file, and the code that reads and writes each field. |
| **Lanes** | Who talks to whom, in time order, one message at a time. |
| **Structure** | A data structure in memory. Type operations and step through what each one does. |
| **Map** | A folder level by level, down to single functions. |
| **Compose** | The pictures of several files joined into one pipeline, where their code meets. |

- **Select code** in the editor to draw or discuss only that function or type.
- **Ask** the agent that drew a picture. Its answer names the lines of code it relies on, and it can put
  notes on the picture.
- **Stale marks.** A picture is marked stale when you change the code it was drawn from. Nothing is drawn
  again until you ask.

### Logs

A log file of any size opens in a view of its own.

![The log view. The lines of a made-up log are coloured by their level. The panel on the right counts the errors and warnings, lists two watches and shows the most frequent values of each field.](docs/images/log-view.png)

- **Syntax.** A small file of rules colours the lines and divides them into fields. Five ship with the app.
  Your agent can write one for your own log, and change it when you say what is wrong.
- **Filter.** By text or pattern, or to the errors and warnings with one click.
- **Table.** Each entry is a row and each field a column. Sort, filter, and move the columns.
- **Info.** Where the errors are, and the most frequent values of each field.
- **Watches.** A text to look for in a log, also while it is not on screen. The file gets a dot when a new
  line holds it.
- **Follow** a growing file or the output of a command, and **merge** several logs by time.

![The same log as a table, with a column for each key of its lines.](docs/images/log-table.png)

More in the [guide](docs/GUIDE.md#logs).

## What you need

Editing needs nothing else. To draw and to answer questions, Codjiva needs one of these:

| | How Codjiva uses it |
|---|---|
| **Claude Code** | The `claude` program, signed in. This is the best tested path. |
| **Cursor Agent** | The `cursor-agent` program, signed in. Tested with a real run. |
| **Codex CLI** | The `codex` program, signed in. Tested with a real run. |
| **Gemini CLI, Antigravity CLI, Pi** | Supported by definition files that have not yet been confirmed against the real programs. Settings marks them so. |
| **An API key** | For Anthropic, OpenAI, Google Gemini, or any server that speaks the OpenAI chat format (OpenRouter, Ollama, LM Studio). Codjiva then talks to the provider itself and no agent program is needed. |

Open **Settings** (the sliders icon in the title bar, or Cmd/Ctrl+,) to see which agents were found and to add
a key.

## Quick start

1. **Open a folder** and select a file. The **Source** view shows its text, and you edit it there.
2. Click **Blueprint** on its card. Say what the picture should show, or leave that empty. A blueprint takes
   about three minutes, and the job panel shows what the agent is doing.
3. **Click a part** to see its role, its code and its edge cases.
4. Click **Film**, or choose another view from the **Visuals** button. **Which view fits this file?** lets
   your agent say which one suits the file.
5. Write what should change under the picture, or open the **Ask** tab and ask about it.

The [guide](docs/GUIDE.md) describes each of these, editing, parts of a file, versions and settings.

## Your project and your privacy

- Codjiva saves the files you edit. Everything else it writes goes inside `<your project>/.codjiva/`.
- After every agent run it compares the project with a snapshot taken before. A file that changed outside
  `.codjiva/` is listed, with a button that restores it.
- A picture is shown in a sandboxed frame that cannot reach the app, your files or the network.
- Your code goes only to the agent or provider you chose.
- API keys are kept in the credential store of the operating system, never in a file.
- No telemetry and no account. The only request of its own is the one to GitHub for a new release, which
  can be switched off.

Details: [what it does to your project](docs/GUIDE.md#what-it-does-to-your-project).

## Building from source

You need Rust (stable), a C compiler, Node.js 22 and, on Linux, the system packages Tauri lists plus
`libdbus-1-dev`.

```sh
cd ui
npm ci
npx tauri dev            # run the app
cd .. && scripts/build.sh   # build an installer for this system
```

Tests, formatting, releases and the layout of the repository are in [docs/DEVELOPING.md](docs/DEVELOPING.md).
See also [adding or changing an agent](docs/AGENTS.md) and
[adding a language to code navigation](resources/nav/README.md).

## Contributing

Read the [contributing guide](.github/CONTRIBUTING.md) before you open an issue or a pull request. Everyone who
takes part is expected to follow the [code of conduct](.github/CODE_OF_CONDUCT.md). To report a security
problem, follow the [security policy](.github/SECURITY.md) and do not open a public issue.

## Licence

Codjiva is licensed under the [Apache License, Version 2.0](LICENSE). The bundled JetBrains Mono typeface is
licensed under the SIL Open Font License; see [NOTICE](NOTICE).
