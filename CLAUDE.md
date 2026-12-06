# Codjiva: rules for working in this repository

## The app must never freeze

This is the first design rule of the app. Think about it before building a feature, not after.

### The case to design for

A folder with 10,000 or more files, each with a film or a visual. Most files are modified in git. Hundreds of
log files are written to all the time, and a dozen of them are followed or watched. A few jobs are running.
Then the user checks out another branch: almost every artifact goes stale and hundreds of thousands of file
events arrive at once.

In that case three things must hold:

- The window keeps answering. No pause the user can feel.
- The CPU does not go into a long loop that reads or hashes files again.
- Events that wait to be handled do not grow in memory without a bound.

### What runs where

- **The main thread only draws and handles input.** A Tauri command that is not `async` runs on the main
  thread. A command that reads a file, walks a folder, runs git or waits for a lock must be `async` and do its
  work with `off_thread` (`ui/src-tauri/src/lib.rs`, `ui/src-tauri/src/logs.rs`).
- **Work that goes on for the life of a workspace has one thread of its own**, not one per file and not one
  per event. Examples: the folder watcher (`watch.rs`), the watches of log files (`log_watch.rs`).
- **The window never waits for a lock that a file read holds.** A background thread takes the lock to write
  down what it has to read, reads without the lock, and takes the lock again to store the result
  (`Inner::round` in `log_watch.rs`).
- **In the interface, a derived value or an effect never does work that grows with the number of files,
  artifacts or lines.** It asks the core and shows the answer.

### Events: queue, batch, background

- **Nothing is done per event.** Events are put in a queue. After a short wait the queue is handled as one
  batch, on a background thread (`DEBOUNCE` in `watch.rs`).
- **A batch is a set, not a list.** A file that changed a thousand times is in it once. A batch that would be
  too large is replaced by one entry that says "look at everything again".
- **The window is told once per batch**, with everything in one event. Never one event per file.
- **Files that are written to all the time are kept out of the general path.** A file the user treats as a log
  does not start tree, git, index or staleness work (`Changes::without` in `workspace_open`). Only the view
  that shows it follows it.

### Do less work

- **Work only for what is on screen.** Staleness is checked for the artifacts the user looks at. The info of a
  log is computed only for the log on screen and only while its panel is open. Lists add their rows in steps
  (`LIST_STEP` in `Library.svelte`).
- **Read only what is new.** A log that grew is read from where the last read stopped (`LineScan`,
  `log_fields`, the cursors in `log_watch.rs`). Do not read a file again from its start because it grew.
- **Ask the file system before opening a file.** Compare size and time of change first. A file that has
  neither grown nor changed is not opened.
- **Compute once, when something is built.** What can be worked out when a film or visual is built is stored
  with it and reused. It is not computed again on every check.
- **Keep one result per feature.** Each feature keeps the result for the last file it was asked about
  (`KeptFilter`, `KeptMarks`, `KeptTable`, `KeptFields`). It does not keep a result per file.

### Stop work nobody waits for

- A scan that can take long gets a ticket (`nextSearchTicket`). A later request has a greater ticket, and the
  running scan stops when it sees one.
- The interface has at most one request of a kind in flight for a file. If the file changes meanwhile, it
  remembers that and asks once more when the answer is there. It does not start a second request.

### Pace repeated work

- Work that repeats while a file grows has a least time between two runs (the info panel asks at most once a
  second; `TICK` and `REPORT_EVERY` in `log_watch.rs`; `POLL_EVERY` in `poll.rs`).
- A background thread that has a backlog gives every file a share (`ROUND_BYTES`), so one large file does not
  keep the others waiting.
- A timer does not run while there is nothing to do. The thread waits on a condition and is woken.

### Bound the memory

- Anything that is kept per distinct value, per line or per event has a bound, and says what happens beyond
  it (`VALUES_KEPT` in `log_info.rs`: a field with more distinct values is counted without its values).
- Line sets are bit sets (`LineSet`), not lists of numbers.
- A bound, a wait or a cap is a constant with a name and a comment that says why it has that value. Measure
  before choosing it, and agree on it with the user before building it in.

### At start

- Opening a workspace reads no history. Progress that was saved is loaded (`watch-progress.json`), and only
  what was added since is read.

### Measure, then build

- Propose the design first when a feature reacts to files that change, and say what it costs.
- Measure on made-up data before and after: a folder of 2,000 and of 10,000 artifacts, a log of several
  million lines. Report the numbers.
- Tests that hold this in place: `crates/codjiva-core/tests/many_artifacts.rs`, `large_repo.rs`,
  `large_file.rs`, and the real app with `STORM=1 scripts/selfcheck.sh`, which reports the longest pause of
  the window.

### Questions to answer before adding a feature

1. Which thread does each part run on? Can any part reach the main thread?
2. What happens when 100,000 events arrive in a second?
3. Does any step grow with the number of files, artifacts or lines? Is it on a path that runs per change, per
   selection or per keystroke?
4. What is kept in memory, and what bounds it?
5. What is read again that was read before?
6. What happens at start, with a year of history on disk?
