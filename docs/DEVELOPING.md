# Developing Codjiva

## Building from source

You need Rust (stable), a C compiler, Node.js 22 and, on Linux, the system packages Tauri lists plus
`libdbus-1-dev`. The C compiler builds the parsers that code navigation reads source files with.

```sh
cd ui
npm ci
npx tauri dev            # run the app
cd .. && scripts/build.sh   # build an installer for this system
```

`scripts/build.sh` passes its arguments on to `tauri build`. It leaves out the signed bundles for the app's
updater unless the signing key is in the environment, so that anyone can build the app.

## Tests

```sh
cargo test --workspace                   # the core, the builder and the app shell
cd ui && npm run check && npm test       # the interface: types and unit tests
cd ui && npm run build && npm run e2e    # the interface in a real browser, with a stand-in backend
cd ui && npm run e2e -- --browser webkit # the same in WebKit; `--scheme light` runs it in the light theme
cd runtime/test && npm ci && npm test    # the runtime: frames, self-test, three browser engines
scripts/selfcheck.sh                     # the real app window touring itself (macOS)
```

`scripts/selfcheck.sh` can also run real jobs with a real agent on a copy of a fixture; see the comments at
the top of the script and [`fixtures/README.md`](../fixtures/README.md).

## Formatting

The code is formatted by tools, with lines of at most 80 columns: Prettier for JavaScript, TypeScript, Svelte
and CSS, and rustfmt for Rust. ESLint looks for mistakes in the JavaScript, TypeScript and Svelte code.

```sh
npm ci                # once, at the top of the repository: installs Prettier and ESLint
npm run format        # formats every file and wraps comments that are too wide
npm run style         # what CI runs: is everything formatted, lint, and the width of lines
```

`.editorconfig` gives editors the same indentation and width. A long string, a web address and the markup of
a Svelte file may be wider than 80 columns; `scripts/line-width.mjs` lists the cases. The test data in
`fixtures/` and the example film in `runtime/reference/` are not formatted.

## Where things are

| Folder | |
|---|---|
| `runtime/` | The JavaScript that every artifact carries: the drawing parts, the film engine, the self-test. |
| `crates/codjiva-build/` | Turns an agent's source files into one HTML page, after checking them. |
| `crates/codjiva-core/` | Workspaces, agents, jobs, artifacts and the write guard. No user interface. |
| `crates/codjiva-nav/` | Code navigation for the Source view: where a name is defined and where it is used. |
| `crates/codjiva-session/` | One open folder with everything that runs for it. The app and the helper both use it. |
| `crates/codjiva-remote/` | The connection to a remote machine: ssh, messages that survive a lost connection, what is sent first. |
| `crates/codjiva-helper/` | The program the app starts on a remote machine. |
| `ui/` | The Svelte interface and, in `ui/src-tauri/`, the Tauri shell. |
| `resources/` | Prompts, schemas, agent definitions, the queries of code navigation, fonts and the theme. |
| `fixtures/` | Small workspaces for testing, and sessions recorded from real agent runs. |
| `scripts/` | Scripts for testing, for the landing page, and for formatting. |
| `landing/` | The project's web page. `scripts/landing.sh` builds its live examples, and a workflow publishes it to GitHub Pages. |

### Remote folders

A window that shows a folder on a remote machine passes the commands of the interface on to the helper there
(`invoke` in `ui/src/lib/ipc/tauri.ts`). A new command has to be added to `crates/codjiva-helper/src/commands.rs`
as well, or to the list `HERE` in `tauri.ts` when it is about the user's own computer. A test fails when it is
in neither.

Only a release downloads the helper. For your own build, `scripts/build-helper.sh <target> <folder>` makes it.
Put `codjiva-helper-<target>` into the folder `helpers` of the app's settings folder. A debug build also takes
`target/debug/codjiva-helper` for a machine of the same kind as yours. On a Mac, a Linux helper can be built in
Docker with an `ubuntu:22.04` image.

More: [adding or changing an agent](AGENTS.md), and
[adding a language to code navigation](../resources/nav/README.md).

## Releases and updates

1. `scripts/set-version.sh 0.2.0`, then commit.
2. `git tag v0.2.0 && git push --tags`.
3. The `Release` workflow builds the installers for macOS (Apple silicon and Intel), Windows and Linux and
   attaches them to a draft release named after the tag, with the updater bundles, the helpers for remote
   machines and `latest.json` next to them. An app from a draft cannot download its helpers before the draft
   is published, so put them into the `helpers` folder by hand to try it. Publish the draft when the files look right.

An installed copy of Codjiva reads that `latest.json` a few seconds after it starts and every two hours. When
the release is newer, the title bar offers the update; the app downloads it, checks its signature, installs it
and asks for a restart. **Settings › Updates** has a button to check at once, and a switch that turns the
automatic check off.

The updater bundles are signed with a minisign key. Its public half is in `ui/src-tauri/tauri.conf.json`. The
private half and its password must be in the repository secrets `TAURI_SIGNING_PRIVATE_KEY` and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, or the release build fails. Keep the key safe: an app that is already
installed accepts only updates signed with it. On Linux the updater works for the AppImage only.
