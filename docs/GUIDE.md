# Using Codjiva

The [README](../README.md) has the short version. This page has the details.

- [Making and exploring a visual](#making-and-exploring-a-visual)
- [Asking about a visual](#asking-about-a-visual)
- [Logs](#logs)
- [The three panels](#the-three-panels)
- [Following names in the Source view](#following-names-in-the-source-view)
- [A part of a file](#a-part-of-a-file)
- [Versions and staleness](#versions-and-staleness)
- [Folders on remote machines](#folders-on-remote-machines)
- [What it does to your project](#what-it-does-to-your-project)
- [Settings worth knowing](#settings-worth-knowing)

## Making and exploring a visual

1. **Open a folder.** The explorer on the left lists it. Folders named in `.gitignore` are left out.
2. **Select a file.** Its card lists the six views that can be made of it. Click **Blueprint**. You can say
   what the picture should show, or leave that empty. The job panel at the bottom shows what the agent is
   doing. A blueprint takes about three minutes.
3. **Explore the blueprint.** Click a part to see its role, the lines of its code, what it reads and writes,
   where the work goes from it, and the edge cases the agent found in it. The **Source** button, the `</>`
   icon at the right end of the bar above the file, shows the file itself, and you can change it there.
4. **Film** on the card asks which companion files the agent should read, what the film should show, and how
   long it should be. Codjiva suggests companions from the file's imports, its tests and the files that use
   it. Use **Ignore always…** next to a suggestion to keep that file, or a whole folder it is in, out of the
   suggestions for good. The story outline appears while the film is being made, and you can change it. The
   film is shown as soon as it is finished, and plays at 0.75×, 1×, 1.25×, 2× or 4×.
5. **Step through.** Click **Step-through** on the card of a file. It suits a parser, a state machine,
   a validator or any other code whose behaviour depends on its input. The agent draws the states and writes
   a step function that restates the code. You then run it on the examples it chose or on your own input,
   one step at a time. The same command is in the menu that a right-click on a file opens.
6. **Schema, Lanes and Structure** are the other three views of a file. Each has a small card on the card of
   the file, and a click on it starts making it. A folder has a **Map** tab beside its **Blueprint** tab. The
   same commands are in the menu that a right-click in the explorer opens. On a map, click a box twice to see
   what is inside it.

   **Switching between them.** The **Visuals** button at the right end of the bar above the file opens a menu
   of all six: Blueprint, Film, Step-through, Schema, Lanes and Structure. Point at one to read what it is
   for, and choose one to show it. While one of them is on screen, the button has its name. ⌥V (Alt+V on
   Windows and Linux) switches between the source of the file and the one that was on screen last.

   **Not sure which one to make?** Click **Which view fits this file?** under the small cards, or choose the
   same command in the menu of the **Visuals** button.
   Your agent reads the file and ranks the six, with one sentence of reason for each. The first is marked as
   suggested on the card and in the menu, and the **Visuals** button is underlined. Point at a small card to
   read the agent's reason for that view. The answer takes a few seconds and is kept until the file changes. It only suggests: you can
   make any of the six.
7. **Feedback.** Under the inspector, write what should change. Codjiva attaches the moment of the film you are
   at and, with **Point at…**, the element you mean. A new version is made with only that change.
8. **Ask.** The inspector has an **Ask** tab beside **About**. Write a question about the picture or the code
   behind it. The agent that drew the picture answers, usually within seconds. See
   [Asking about a visual](#asking-about-a-visual).
9. **Compose.** Tick two or more artifacts in the library and click **Compose**. Codjiva proposes joins between
   their ports, and you confirm them.

To visualise a **whole folder**, hover the folder in the explorer and click the small icon on its row. Codjiva
tells you how many files and roughly how many tokens that means before you start, because a folder costs more
than a file.

**Rationale.** A blueprint or a film says what the code does. Where the code also shows why it is built that
way, the agent records that as a rationale, with the line that gives the reason. Each one is marked "Stated
in the code" when a comment or a name gives the reason, and "Inferred from the code" when the agent concluded
it from how the code works. A rationale is never drawn until you ask for it:

- In a blueprint, select a part to read its rationale in the inspector. The **Rationale** switch under Layers
  puts a **?** on every part that has one, and a click on the **?** opens it.
- In a film, a bubble that has one carries a small **rationale** chip. Clicking it pauses the film and opens
  the reason inside the bubble. The inspector lists all rationales of the film.

**How long a job takes.** Before a job starts, its dialog says how long it usually takes to make, as a range
such as "8–13 min", and the job panel repeats that next to the running clock. The first estimates come from
how long the code is, how much it branches and, for a film, the length you chose. Codjiva then notes how
long each of your jobs really took and corrects the estimate with them, separately for each agent and
model. Those notes are kept in `timings.json` in the app's settings folder. They hold numbers and the names
of the agent and the model, and no file names or code.

## Asking about a visual

The **Ask** tab of the inspector holds the discussions about the blueprint, film or view on screen.

- **Who answers.** The question goes to the agent that drew the picture and continues the conversation in
  which it was drawn, so the agent has already read the code. When that conversation cannot be continued, a
  new one is started and given the text of the discussion. This happens with an agent that cannot resume a
  conversation, with an API key, and with a picture that was made on another computer.
- **The answer** is text. A place in the code, written as `path:line`, is a link to that line when the file
  and the line exist. A place that does not exist stays plain text.
- **Notes.** An answer can put notes on parts of the picture. Each note is a numbered mark on the corner of
  its part, and a click on the mark shows its text. The picture is not made again for this. The switch
  **Notes on the blueprint** above the discussion hides the marks and keeps the notes. In a film, a note is a
  card that is shown for a few seconds at one moment of the film. A click on the note in the Ask tab goes to
  that moment and pauses.
- **Refine the blueprint from the follow-up…** under the last answer starts a job that makes a new version.
  The agent is given the discussion with your instruction. The button appears once you have asked a
  question after the version on screen was made. A picture that is made of code that has a discussion is
  made with that discussion, so until then there is nothing new to draw.
- **Several discussions.** The button with a speech bubble and a plus sign, in the heading of the panel,
  starts another discussion about the same picture. The bin button beside the name of a discussion removes
  it with its notes, on the second click.
- **One question at a time.** A second question cannot be sent until the first is answered. A question
  about a picture cannot be sent while a job is making a new version of it. **Stop** ends a question that is
  being answered.
- **Who asked.** The app has no accounts. Each question carries the `user.name` of your git configuration as
  a label, or the name of your account on the computer when git has none.

A question changes no file of your project. The agent is started with an empty folder as the only place it
may write to, and its answer is its reply.

**A picture made by an earlier version of Codjiva.** Notes are drawn by the code a picture carries inside
it, and a picture keeps the code it was built with. When a note is to be shown on a picture that was built
before notes existed, the Ask tab offers **Update it**. This builds a new version from the same source
files, without an agent. The earlier version is kept, and the new one is discarded when it does not pass
the checks at least as well.

## Logs

A log file is shown in the **log view**, which reads a file of any size in pieces and never loads it whole.

![The log view. The lines of a made-up log are coloured by their level. The panel on the right counts the errors and warnings, lists two watches and shows the most frequent values of each field.](images/log-view.png)

- **Turn it on** with the log button in the bar above a file. **Follow** keeps the last line in view while
  the file grows. A `.gz` file is unpacked with **Open as a log** in the menu of its row in the explorer.
- **A syntax** colours the lines and says how a line is divided into fields. Five ship with the app: Log
  levels, logfmt, JSON lines, syslog and Web server access log. Choose one with the syntax button of the log
  bar.
- **Your own syntax** is a small text file of rules. Write it in **Settings › Log syntax**, or let your agent
  write it: **New syntax (AI assist)…** sends the agent a part of the file, which the dialog shows first, and
  tries the answer on the file before you save it. **Refine syntax (AI assist)…** changes a syntax from one
  sentence of yours. **File associations** in the same place give every file with a certain name a syntax.
- **Errors and warnings** are counted in the log bar and have ticks beside the scroll bar. A click on a
  number shows only those lines.
- **Filter** shows only the lines that hold a text or match a pattern, or only the ones that do not.
- **Table** shows the entries as rows with one column for each field. Sort by a column, filter by a value,
  and click **Σ** to see what a column holds. Drag the name of a column to move it. This changes the view and
  not the syntax.
- **Info**, in the panel on the right, shows how large the log is and when it was written, where its errors
  are, the most frequent values of each field, and how many lines each rule colours. A click on a value
  opens the table with those entries.
- **Watches**, in the same panel, look for a text or a pattern in a log, also while another file is on
  screen. When a new line holds it, the watch says so and the file gets a dot on its tab and in the
  explorer. Add one in the panel, or select a text in the log and choose **Watch for this text**.
- **Run a command…**, in the menu of a folder in the explorer, runs a command in that folder and shows what
  it prints as a log.
- **Merge with other logs by time…** makes one log of several, in the order of their times.

A syntax of yours is kept with the app's settings, outside of your folders. Watches are kept in
`.codjiva/watches.json`.

## The three panels

The sidebar on the left, the inspector on the right and the job panel at the bottom work the same way.

- Drag a panel's inner edge to change its size.
- Drag that edge all the way to the side of the window to close the panel.
- A closed panel leaves a short grip on the edge of the window. Drag the grip into the window, or click it,
  to show the panel again.
- The sizes of the panels, and which of them are open, are remembered for the next time the app starts.
- The title bar has a button for each panel. The keys are ⌘0 for the sidebar, ⌥⌘0 for the inspector and ⇧⌘Y
  for the job panel on macOS, and the same with Ctrl in place of ⌘ elsewhere.

Beside the Source view the panel on the right has a width of its own, and it has two sections. See
[A part of a file](#a-part-of-a-file).

## Following names in the Source view

The **Source** view shows the text of a file, and the names in its code can be followed.

- Click a name to select it. Its other uses in the file are marked, and the panel on the right lists where
  the name is defined and where it is used. Click a place in a list to go there. Esc selects nothing.
- ⌘-click a name (Ctrl+click on Windows and Linux) to go to its definition. F12 does the same for the name
  the caret is on, and Shift+F12 lists its references. Where the view has no caret, as in a large file,
  they act on the name you clicked last.
- A right-click on a name offers the same commands. For C and C++ it also offers **Go to declaration**, which
  is the prototype in the header, where **Go to definition** is the function with its body.
- ⌘T (Ctrl+T) goes to a definition by its name. It is the dialog of ⌘P with a `#` in front of the text.
- ⌘L (Ctrl+L) goes to a line of the file on screen. It is the same dialog with a `:` in front of the number.
- For a C or C++ file, ⌥O (Alt+O) switches between the header and its source file. The button after the path
  in the toolbar does the same.
- **Vim keys** can be turned on in Settings under **Keyboard shortcuts**, which also lists them. They move
  through the Source view: `j` and `k`, `gg` and `G`, `:` for a line, `/`, `n` and `N` for the search, and
  `mm`, `mn` and `mp` for bookmarks. They also change the text, as described under "Editing a file" below.
- **Back** returns to the line you came from.

Codjiva reads the code itself for this and starts no other program. It knows names, scopes, what each class
derives from and the type written next to a field or a variable. It does not work out the type of every
expression, as a compiler does. That gives two kinds of answer, and the panel says which one you are looking
at:

- A parameter or a local variable is found **exactly**, with all of its uses.
- Anything else is found **by name**. Every definition with that name is a candidate, and the code around the
  name decides which candidates are likely:
  - A candidate that belongs to the owner of the name comes first. In `sink.write()` the owner is the type
    written for `sink`, whether `sink` is a local variable or a field. In a method of a C++ or Java class, a
    name with nothing in front of it can belong to that class.
  - A candidate that the owner inherits comes next: a member of a base class, of an implemented interface, of
    a struct embedded in a Go struct, or of a Rust trait the type implements.
  - Then come candidates in the same file, in a file the file imports, and in the same folder.

  The panel shows the likely candidates. The others, which only have the same name, are behind the line
  **Others with this name**. Codjiva goes straight to a definition only when one candidate is clearly the
  closest. The references of such a name are every use of that name, so two different things with one name
  are listed together.

When the code writes a type for the selected name, as in `const Reading last = ...`, the panel also lists
where that type is defined, under **Type**.

Parsed languages are C, C++, Go, Java, JavaScript, Python, Rust and TypeScript, and the code between the
`<script>` tags of Svelte and Vue files. Any other language is read as text: a definition is a name after a
keyword such as `class` or `def`, and a use is the same word. A name that is defined outside the open folder,
for example in a standard library, is not found.

## Editing a file

You can change a file in the Source view. Preview, Changes, logs and files over 2 MB are shown only.

- Click in the code and type. ⌘S (Ctrl+S) or the **Save** button in the toolbar saves. ⌘Z and ⇧⌘Z take a
  change back and make it again.
- With **Vim keys** on, the view starts in normal mode with a block caret. `h` `l` `w` `b` `e` `0` `^` `$` move
  in the line. `i` `a` `I` `A` `o` `O` start typing and Esc stops. `x` `dd` `dw` `diw` delete, `cw` `ciw`
  change, `yy` copies a line, `p` and `P` put it back, `u` and Ctrl+R undo and redo. `:w` saves, `:q` closes
  the tab, `:wq` does both and `:q!` closes without saving.
- A dot on the tab marks a file with changes that are not saved. They are kept while you look at other
  files. Closing the tab, closing the folder, quitting, and installing or restarting for an update of the
  app ask whether to save them.
- If the file changes on disk while you have changes that are not saved, your changes stay on screen and a
  bar above the code says so. The file is not saved from then on, so that the change on disk is not
  written over. Copy what you need, then choose **Load from disk** in the bar, which asks first and then
  drops your changes. Closing the tab without saving and opening the file again shows the file from disk
  too.
- Search, bookmarks, pins, the outline and the marks of discussions stay on their lines while you type. A
  name on a line you changed can be followed again once the file is saved.
- A line you added or changed shows **Not committed yet** as its last change until it has its saved text
  again.
- **Tab** puts in one level of the indentation the file uses. Settings → Source code says what it puts in
  for a file without indentation, and can switch the detection off. **Tab size** there is how wide a tab
  character is drawn.
- A file is saved with the line endings it has. For a file with both kinds, or with none, Settings →
  Source code chooses: what git is set up for, LF, or CRLF.
- With **Trim trailing whitespace on save** on in Settings → Source code, saving removes the spaces and tabs
  at the end of every line of the file, also of lines you did not change. Undo brings them back.
- A file that is not valid UTF-8 cannot be changed.

## A part of a file

A discussion or a picture can be about a part of a file: one function, one type, or any lines.

- **Select lines** in the Source view. A bar appears at the selection with **Discuss** and **Visualise**.
  When the lines lie inside a function or a type, the bar offers a choice between those lines and that
  whole definition. A right-click on the selection offers the same commands.
- **Discuss** opens a discussion about that code in the panel on the right. It works like the Ask tab.
- **Visualise** makes any of the six views of only that code. The agent still reads the whole file, and
  draws the part. The picture is shown in the panel on the right, above the discussion, and an answer can
  put notes on it.
- **Marks.** A line that starts code with a discussion has a speech bubble in the margin. The bubble is
  filled when the code also has a picture. Code that has only a picture has a small diagram there. A click
  on the mark opens that code in the panel, and its lines are tinted. With nothing open, the panel lists
  what the file has.
- **Pinned discussions.** A discussion is closed when you go to another file. A pinned discussion stays
  open, and the panel lists it beside every file. The pin button in the heading of the panel pins the
  discussion on show and takes the pin away. A click on a link in an answer that leads to another file
  pins the discussion for you, so the answer stays beside the code it sent you to. The link above a pinned
  discussion goes back to the code it is about. Pins are kept on this computer and are not written into
  the folder.
- **Two sections.** The panel shows the definitions and references of a clicked name in one section and the
  open discussion or picture in the other. Drag the line between them to give one more room. A button swaps
  them. Drag the panel's edge to make it as wide as you need, up to a narrow strip that is left for the
  code.
- **Outline.** The button at the right end of the References heading shows what the file defines, as a
  tree, in place of the references. A click on an entry goes to it, and the entry you are in is marked.
  The same button shows the references again. Files in C, C++, Go, Java, JavaScript, TypeScript, Python and
  Rust have an outline, and so has the script of a Svelte or Vue file.
- **Maximise** shows the picture in place of the code, with the inspector and its Ask tab beside it.
  The **Source** button at the right end of the toolbar returns.

Codjiva remembers the code by what it is, and not only by its line numbers.

- A part that is a whole definition is found again by its name after the file changes, also when it has
  moved.
- A part that is a range of lines is found again by its text, also when it has moved. When the text of the
  lines was edited, the panel says that the code is no longer in the file as it was, and shows where it
  used to be.
- In a language that Codjiva does not parse, a part is always a range of lines.

A picture of a part is marked stale only when the code of that part changes. A change elsewhere in the file
leaves it as it is. The library lists such a picture as `file › name`. It cannot be ticked for **Compose**.

## Versions and staleness

Every job adds a version; nothing is overwritten. The version list is in the toolbar, followed by icons that
make the artifact again, export it as one HTML file, open it in the browser and show its files. Each icon says
what it does when the pointer is over it.

**Back** and **Forward**, at the left end of the toolbar, move through the files, tabs and pipelines you have
looked at (⌘[ and ⌘] on macOS, Alt+← and Alt+→ elsewhere). A film that you return to continues
from the moment you left it, for example after you followed a link to a line of code or looked at the
source.

In the explorer, a file that has a blueprint or a film has a dot, and every folder above it has a smaller dot, so a
closed folder shows that it leads to one. Only the selected row has a coloured background. The library under the explorer lists everything that was made. Click its
heading to close it, or drag its top edge to change its height.

Codjiva records a hash of every source file an artifact was made from. When one of them changes, the artifact is
marked **stale** and the inspector names the file. Nothing is regenerated by itself: you decide when to spend an
agent run.

## Folders on remote machines

**Open remote folder…** on the welcome screen, or in the **File** menu on macOS, opens a folder on another
machine over ssh. Pick a machine from your ssh config, or type what you would type after `ssh`, and choose the
folder. The name of the machine is in the title bar. Files, git, search, logs, terminals, language servers and
agents then run on that machine, next to the code.

- **What you need.** The program `ssh` on your computer, and a machine with Linux or macOS on x86-64 or ARM.
  Codjiva uses your ssh config, keys and agents, and asks for a password in a window of its own.
- **What it installs.** Codjiva copies a program of about 6 MB to `~/.codjiva-helper` on the machine. It
  downloads that program from its own release to your computer first, so the machine needs no internet. The
  program opens no port, and ends when you close the folder.
- **Agents.** An agent has to be installed and signed in on the machine. You can sign in from the terminal
  panel. With an API key in the settings, an agent works there without an installation. The key stays on your
  computer.
- **When the connection is lost**, you can go on reading and typing. Codjiva connects again by itself, and what
  you saved meanwhile is sent then. Terminals, commands and jobs go on for three hours without you, or as long
  as you set under **Settings › Remote folders**. Some machines end everything when you are logged out, and
  Codjiva tells you when that is so.
- **What is different.** A file cannot be opened in another editor or shown in the file manager.

On a Mac, turn on **Remote Login** in the sharing settings, and full disk access for remote users if the folder
is in Documents, Desktop or Downloads. Claude Code keeps its sign-in in the Keychain, which can be locked over
ssh. `claude setup-token` makes a token that works there.

## What it does to your project

- Codjiva writes only inside `<your project>/.codjiva/`, and to a file you changed in the Source view when
  you save it. On first use it asks whether to add that folder to `.gitignore`.
- The agent is told to write only into the folder of the version it is making. Claude Code is held to that by
  its own permission rules. Other agents cannot be confined that tightly; Settings says what each one can do.
- After every agent run, Codjiva compares the whole project with a snapshot taken before the run. If a file
  outside `.codjiva/` changed, the job panel lists it, with a button that restores the files git tracks to
  their last commit. Codjiva cannot tell whether the agent or you changed a file, so the job is not stopped,
  and a blueprint or film made from a changed file is marked stale. A job that changes an already saved version
  is stopped and its result is discarded.
- Discussions are kept in `.codjiva/threads/`, one file for each, with their questions, answers and notes.
  Your teammates see them exactly when `.codjiva/` is tracked by git. Each question in such a file carries
  the name it was asked under.
- The answer to **Which view fits this file?** is kept in `.codjiva/suggestions/`. The agent is given the
  file's text for that question and draws nothing. With Claude Code it is asked with the small model, `haiku`,
  whatever model Settings names for jobs.
- Several jobs can run at the same time. Only a second job for the same blueprint, film or pipeline has to wait
  until the first has ended. Questions are asked one at a time.
- Artifacts are shown in a sandboxed frame that can run scripts and nothing else, with a policy that blocks
  every network request. An artifact cannot reach the app, your files or the internet.

## Settings worth knowing

| Setting | Default | |
|---|---|---|
| Agent | the first one found | Claude Code is used first when it is installed. |
| Model | `sonnet` for Claude Code | The model a job asks the agent for. Type another model's name to use that one. |
| Let the agent load my own setup | off | Shown for an agent that can be started without your own setup for it. With the switch off, Claude Code is started with `--safe-mode`, which keeps out your own `CLAUDE.md` files, skills, plugins, hooks and custom agents. Codex is started without the project's `AGENTS.md` files, your hooks and your plugins, Gemini CLI without your extensions, and Pi without `AGENTS.md` and `CLAUDE.md` files. Settings names the exact arguments. Turn the switch on to start the agent without them. |
| Thinking effort | Automatic | Low for a blueprint, medium for a film or a pipeline. |
| Fix rounds | 3 | How often a result that fails its checks is sent back to the agent. A round that only repairs a result that could not be built or drawn is not counted, once per job. |
| Spending limit per job | none | For agents that can enforce one. |
| Never suggest these files and folders | `vendor/`, `third_party/`, `node_modules/` | Patterns for third-party and generated code that should not be suggested as companion files. One per line, written like a line of a `.gitignore` file: `vendor/` is every folder of that name, `/internal/generated/` is that one folder, `*.pb.go` is every file with that ending. |
| Tab size | 4 | How many characters wide a tab is drawn in the Source view and in Changes: 2, 4 or 8. Also how many spaces the Tab key puts in when it indents with spaces. |
| Use the indentation of the file | on | The Tab key of the Source view puts in what the file is indented with. **Indent with** (Spaces) and the number of spaces count for a file without an indented line, and for every file when this is off. |
| Trim trailing whitespace on save | off | Saving a file in the Source view first removes the spaces and tabs at the end of every line of it. |
| Line endings | As git is set up | For a saved file that has both kinds of line ending, or none. Git is asked for `.gitattributes`, `core.autocrlf` and `core.eol`. Where git says nothing, the file gets the ending most of its lines have. A file whose lines all end the same way keeps that ending. |
| Hours to go on without you | 3 | How long terminals, commands and jobs go on on a remote machine after the connection was lost. |
| Look for updates automatically | on | Asks GitHub for the newest release shortly after the app starts and every two hours. With this off, the app looks only when you click **Check for updates**. |
| Theme | Match the system | Light or dark, for the window and for the blueprints and films shown in it. An artifact made by an earlier version stays dark until it is made again, and an exported film is dark. |
