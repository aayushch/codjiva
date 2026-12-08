// A queue that makes calls one at a time, in the order they were asked for.
//
// Why it exists. A Tauri command that is `async` in the Rust side runs on a
// thread of its own. Two such commands that are called one after the other
// can run at the same time, and the second can finish first. For some
// commands that is wrong: a folder must be open before its tree is listed,
// and of two writes of the same file the later one must be on disk at the
// end. `tauri.ts` sends those commands through one `Lane`, so the second
// call is made only when the first has answered.
//
// Calls that replace each other. A call can be given a `key`. When a call
// with a key is asked for while the last call that waits has the same key
// and has not been made yet, the waiting call is not made. The new call
// takes its place, and both callers get the answer of the new call. The
// queue therefore holds at most one waiting call of a kind in a row. This
// is for a call that writes a whole state, such as the session of the open
// folder: only the newest state has to be written.
//
// A waiting call is replaced only by the call asked for directly after it.
// With another call between the two, both are made, because the call
// between them may depend on the first.

type Waiting = {
  key: string | null;
  work: () => Promise<unknown>;
  // The two functions of the promise of every caller that waits for this
  // call.
  callers: {
    done: (value: unknown) => void;
    failed: (error: unknown) => void;
  }[];
};

export class Lane {
  // The calls that have not been made yet, oldest first.
  private waiting: Waiting[] = [];
  // True while `drain` runs.
  private busy = false;
  // The callers of `idle` that wait for the queue to be empty.
  private idlers: (() => void)[] = [];

  // Makes the call `work` when every call asked for before it has
  // answered, and returns its answer. A call that fails does not stop the
  // calls after it. With nothing waiting, `work` is called before `run`
  // returns.
  run<T>(work: () => Promise<T>, key: string | null = null): Promise<T> {
    return new Promise<T>((done, failed) => {
      const caller = { done: done as (value: unknown) => void, failed };
      const last = this.waiting[this.waiting.length - 1];
      if (key != null && last?.key === key) {
        last.work = work;
        last.callers.push(caller);
      } else {
        this.waiting.push({ key, work, callers: [caller] });
      }
      if (!this.busy) void this.drain();
    });
  }

  // Resolves when no call is running or waiting.
  idle(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise((done) => this.idlers.push(done));
  }

  // Makes the waiting calls one after the other until none is left.
  private async drain() {
    this.busy = true;
    for (let next = this.waiting.shift(); next; next = this.waiting.shift()) {
      try {
        const value = await next.work();
        for (const caller of next.callers) caller.done(value);
      } catch (error) {
        for (const caller of next.callers) caller.failed(error);
      }
    }
    this.busy = false;
    for (const done of this.idlers.splice(0)) done();
  }
}
