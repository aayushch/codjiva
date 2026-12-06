// Decides when git is asked for the changed files of the workspace after
// files changed on disk. `GitPace.changed` is called for every report of
// changes that names a file git does not ignore, and `run` is the function
// that asks git.
//
// Git is not asked once for every report, because a program can write to a
// file many times a second for hours.
//   - Git is asked when no report has arrived for QUIET_MS.
//   - While reports keep arriving without such a pause, git is asked every
//     FORCED_MS all the same, so that the file tree does not show old marks
//     for long.
//   - After FORCED_RUNS such asks in a row with no pause between them, the
//     reports stop having any effect. Git is then asked only when the
//     window stops being the front window (`blurred`) and when it comes to
//     the front again (`focused`). `passive` is true in that state.
//   - `focused` also ends that state. If the file is still being written
//     to, the state begins again after the next FORCED_RUNS asks.

// How long no report must arrive before git is asked.
export const QUIET_MS = 1000;
// How long reports may keep arriving before git is asked all the same.
export const FORCED_MS = 3000;
// How many asks in a row without a pause make the reports have no effect.
export const FORCED_RUNS = 5;

export class GitPace {
  // True while reports of changes do not make git be asked.
  passive = false;
  // The timer that fires when no report has arrived for QUIET_MS.
  private quiet: ReturnType<typeof setTimeout> | null = null;
  // The timer that fires when reports have kept arriving for FORCED_MS.
  private forced: ReturnType<typeof setTimeout> | null = null;
  // How many times in a row the `forced` timer has fired with no pause of
  // QUIET_MS between two of them.
  private forcedRuns = 0;

  constructor(private run: () => void) {}

  // Called for a report of changes that names a file git does not ignore.
  changed() {
    if (this.passive) return;
    if (this.quiet) clearTimeout(this.quiet);
    this.quiet = setTimeout(() => {
      this.stop();
      this.run();
    }, QUIET_MS);
    this.forced ??= setTimeout(() => {
      this.forced = null;
      this.forcedRuns++;
      if (this.forcedRuns >= FORCED_RUNS) {
        this.stop();
        this.passive = true;
      }
      this.run();
    }, FORCED_MS);
  }

  // Called when the window comes to the front. Git is asked at once.
  focused() {
    this.stop();
    this.passive = false;
    this.run();
  }

  // Called when the window stops being the front window.
  blurred() {
    if (this.passive) this.run();
  }

  // Forgets the reports that have arrived, for example when another folder
  // is opened. Git is not asked.
  reset() {
    this.stop();
    this.passive = false;
  }

  // Stops both timers and starts counting the asks in a row from zero.
  private stop() {
    if (this.quiet) clearTimeout(this.quiet);
    if (this.forced) clearTimeout(this.forced);
    this.quiet = null;
    this.forced = null;
    this.forcedRuns = 0;
  }
}
