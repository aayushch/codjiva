// Updates of the app itself. One instance, `updater`, is shared by the title
// bar and the Settings dialog.
//
// The app asks the latest release on GitHub whether it is newer than the
// version that is running. If it is, the user is offered the update. When
// they accept, the app downloads the installer for this system, checks its
// signature against the public key in tauri.conf.json, and installs it. The
// new version runs after a restart.
//
// Changes that are not saved. The user can have changed files in the
// source view without saving them (see edits.svelte.ts), and the end of
// the app loses those changes. Before the step that ends the app, the user
// is therefore asked what to do with them (`AppState.settleUnsaved`): save
// them, drop them, or not go on. On macOS and Linux that step is the
// restart (`relaunch`). On Windows it is the installing itself, because
// the installer ends the app (`endsApp`).
//
// The app can have several windows, and the step ends all of them. The
// window that makes the step asks about its own changes first, and then
// lets every other window ask about theirs
// (`AppState.settleOtherWindows`). The step is not made when the user
// answers "Cancel" in any window.
//
// `status` says where this is:
//   - 'idle': no newer version is known.
//   - 'checking': the release is being asked.
//   - 'available': a newer version exists and waits for the user.
//   - 'downloading': the update is being downloaded and installed.
//   - 'ready': the update is installed and the app must be restarted.
//   - 'error': the last check or the last download failed. `error` says why.

import { api } from '$lib/ipc';
import { app } from '$lib/state/app.svelte';
import { edits } from '$lib/state/edits.svelte';

export type UpdateStatus =
  'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error';

// The app looks for an update this long after it starts, so that starting is
// not slowed down, and then at this interval while it stays open.
const FIRST_CHECK_AFTER_MS = 5000;
const CHECK_EVERY_MS = 2 * 60 * 60 * 1000;

class UpdaterState {
  status = $state<UpdateStatus>('idle');
  // The newer version on offer, and the text of its release. Both stay set
  // while the update is downloaded and installed.
  version = $state<string | null>(null);
  notes = $state<string | null>(null);
  // True when installing the version on offer ends the app at once
  // (`UpdateInfo.installEndsApp`).
  private endsApp = false;
  // How much of the download has arrived, from 0 to 100.
  progress = $state(0);
  error = $state<string | null>(null);
  // When the release was last asked, as a time in milliseconds.
  lastCheckedAt = $state<number | null>(null);
  // True after the user closed the notice in the title bar. A check that
  // finds a different version shows the notice again.
  dismissed = $state(false);

  private firstCheck: ReturnType<typeof setTimeout> | undefined;
  private laterChecks: ReturnType<typeof setInterval> | undefined;

  // The title bar shows its notice while an update waits, is being
  // installed, is ready, or has failed to install.
  noticeShown = $derived(
    !this.dismissed &&
      (this.status === 'available' ||
        this.status === 'downloading' ||
        this.status === 'ready' ||
        (this.status === 'error' && this.version !== null)),
  );

  // Starts the checks the app makes by itself. Each one is skipped while the
  // setting "Look for updates automatically" is off.
  start() {
    this.stop();
    const checkIfWanted = () => {
      if (app.settings?.checkForUpdates) void this.check();
    };
    this.firstCheck = setTimeout(() => {
      checkIfWanted();
      this.laterChecks = setInterval(checkIfWanted, CHECK_EVERY_MS);
    }, FIRST_CHECK_AFTER_MS);
  }

  stop() {
    clearTimeout(this.firstCheck);
    clearInterval(this.laterChecks);
  }

  // Asks the latest release whether it is newer. Returns true if the release
  // could be asked, whether or not it is newer. A check does nothing while
  // an update is being installed or waits for a restart.
  async check(): Promise<boolean> {
    if (this.status === 'downloading' || this.status === 'ready') return true;
    this.status = 'checking';
    this.error = null;
    try {
      const found = await api.updateCheck();
      this.lastCheckedAt = Date.now();
      if (found && found.version !== this.version) this.dismissed = false;
      this.version = found?.version ?? null;
      this.notes = found?.notes ?? null;
      this.endsApp = found?.installEndsApp ?? false;
      this.status = found ? 'available' : 'idle';
      return true;
    } catch (error) {
      this.lastCheckedAt = Date.now();
      this.version = null;
      this.status = 'error';
      this.error = messageOf(error);
      return false;
    }
  }

  // Downloads and installs the version on offer.
  //
  // When installing ends the app (`endsApp`), the user is asked about
  // changes that are not saved after the download and before the
  // installing. If they answer "Cancel", or a file cannot be saved, the
  // version is not installed and is on offer again.
  async install() {
    if (!this.version || this.status === 'downloading') return;
    this.status = 'downloading';
    this.progress = 0;
    this.error = null;
    try {
      await api.updateDownload((percent) => {
        this.progress = percent;
      });
      if (this.endsApp) {
        const lost =
          'Codjiva closes to install the update. ' +
          'Changes that are not saved are lost.';
        const goOn = await this.settleAll(lost);
        if (!goOn) return void (this.status = 'available');
      }
      await api.updateInstall();
      this.status = 'ready';
    } catch (error) {
      this.status = 'error';
      this.error = messageOf(error);
    }
  }

  // Asks about the changes that are not saved, first in this window and
  // then in every other window of the app. `lost` is the sentence of the
  // question that says what happens to the changes. Returns true when the
  // step that ends the app may go on.
  private async settleAll(lost: string): Promise<boolean> {
    if (!(await app.settleUnsaved([...edits.unsaved], lost))) return false;
    return app.settleOtherWindows(lost);
  }

  // Restarts the app, which then runs the installed update. With changes
  // that are not saved, the user is asked about them first, and the app is
  // not restarted when they answer "Cancel" or a file cannot be saved.
  async relaunch() {
    const lost =
      'Codjiva restarts to use the update. ' +
      'Changes that are not saved are lost.';
    if (!(await this.settleAll(lost))) return;
    try {
      await api.relaunch();
    } catch (error) {
      this.error = messageOf(error);
    }
  }
}

// The text of something that was thrown, which can be an Error, a string
// from the Tauri plugin, or an object with a `message`.
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : 'The update failed.';
}

export const updater = new UpdaterState();
