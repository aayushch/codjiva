// The connection to the remote machine that has the open folder.
//
// The app names a folder on a remote machine by an address such as
// `ssh://build-server/home/ada/shop`, and opens it as any other folder
// (`app.openWorkspace`). The commands of the interface are then carried out
// on that machine (see ipc/tauri.ts).
//
// What the user sees of the connection:
//   - TitleBar.svelte shows the name of the machine.
//   - RemoteBar.svelte is a thin bar below the title bar while something is
//     wrong with the connection, or worth knowing about it.
//   - RemoteQuestion.svelte shows what `ssh` asks, such as a password.
//   - RemoteDialog.svelte connects to a machine and picks a folder there.

import {
  api,
  type AppError,
  type RemoteQuestion,
  type RemoteStatus,
  type WorkspaceInfo,
} from '$lib/ipc';
import { app } from './app.svelte';

class Remote {
  // What the user would type after the command `ssh` to reach the machine
  // that has the open folder. Null for a folder on this computer.
  machine = $state<string | null>(null);
  status = $state.raw<RemoteStatus | null>(null);
  // The question of `ssh` that is on screen, or null.
  question = $state.raw<RemoteQuestion | null>(null);
  // True while the button in the bar connects again.
  busy = $state(false);
  // Why the last press of that button did not help, or an empty text.
  problem = $state('');
  // True after the user closed the note that nothing goes on without the
  // connection.
  noteClosed = $state(false);

  // Starts to listen. It is called once, when the app starts.
  async init() {
    await api.onRemoteStatus((status) => this.changed(status));
    await api.onRemoteAsked((question) => (this.question = question));
    await api.onRemoteAskDropped((token) => {
      if (this.question?.token === token) this.question = null;
    });
    await api.onRemoteMissed(() => app.lookAgain());
  }

  // The folder `info` was opened in this window.
  opened(info: WorkspaceInfo) {
    this.machine = info.machine ?? null;
    this.status = info.status ?? null;
    this.problem = '';
    this.noteClosed = false;
  }

  // The window shows no folder any more.
  closed() {
    this.machine = null;
    this.status = null;
    this.problem = '';
  }

  private changed(status: RemoteStatus) {
    if (!this.machine) return;
    // Another window can connect to the machine again. The folder of this
    // window is not open there until this window opens it (see `opened`).
    if (this.status?.state === 'ended') return;
    this.status = status;
    this.problem = '';
  }

  // Gives `ssh` the answer to the question on screen. With null, the user
  // closed the question.
  answer(answer: string | null) {
    const question = this.question;
    this.question = null;
    if (question) void api.remoteAnswer(question.token, answer);
  }

  // What the button in the bar does: it connects again, with the user. When
  // what ran on the machine is gone, the folder is opened there again.
  async connect() {
    if (this.busy) return;
    this.busy = true;
    this.problem = '';
    try {
      if (this.status?.state === 'ended') await app.openRemoteAgain();
      else await api.remoteReconnect();
    } catch (error) {
      const { message, detail } = error as AppError;
      this.problem = detail || message || String(error);
    } finally {
      this.busy = false;
    }
  }
}

export const remote = new Remote();
