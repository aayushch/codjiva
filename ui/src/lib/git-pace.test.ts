import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FORCED_MS, FORCED_RUNS, GitPace, QUIET_MS } from './git-pace';

describe('GitPace', () => {
  let asks = 0;
  let pace: GitPace;
  // Reports arrive every `every` milliseconds for `time` milliseconds.
  const busy = (time: number, every = 250) => {
    for (let at = 0; at < time; at += every) {
      pace.changed();
      vi.advanceTimersByTime(every);
    }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    asks = 0;
    pace = new GitPace(() => asks++);
  });
  afterEach(() => vi.useRealTimers());

  it('asks git once, a moment after the last of several reports', () => {
    busy(500);
    expect(asks).toBe(0);
    vi.advanceTimersByTime(QUIET_MS - 250 - 1);
    expect(asks).toBe(0);
    vi.advanceTimersByTime(1);
    expect(asks).toBe(1);
    vi.advanceTimersByTime(10 * FORCED_MS);
    expect(asks).toBe(1);
  });

  it('asks git now and then while the reports do not pause', () => {
    busy(FORCED_MS);
    expect(asks).toBe(1);
    busy(FORCED_MS);
    expect(asks).toBe(2);
    expect(pace.passive).toBe(false);
    // The reports pause, and git is asked once more for the last of them.
    vi.advanceTimersByTime(QUIET_MS);
    expect(asks).toBe(3);
  });

  it('stops asking for reports that never pause', () => {
    busy(FORCED_RUNS * FORCED_MS);
    expect(asks).toBe(FORCED_RUNS);
    expect(pace.passive).toBe(true);
    busy(10 * FORCED_MS);
    vi.advanceTimersByTime(10 * FORCED_MS);
    expect(asks).toBe(FORCED_RUNS);

    // Git is asked when the window leaves the front and when it returns.
    pace.blurred();
    expect(asks).toBe(FORCED_RUNS + 1);
    pace.focused();
    expect(asks).toBe(FORCED_RUNS + 2);
    expect(pace.passive).toBe(false);
    // The file is still written to, so the reports lose their effect
    // again after the same number of asks.
    busy(FORCED_RUNS * FORCED_MS);
    expect(asks).toBe(2 * FORCED_RUNS + 2);
    expect(pace.passive).toBe(true);
  });

  it('counts the asks in a row from zero after a pause', () => {
    busy((FORCED_RUNS - 1) * FORCED_MS);
    vi.advanceTimersByTime(QUIET_MS);
    expect(asks).toBe(FORCED_RUNS);
    busy((FORCED_RUNS - 1) * FORCED_MS);
    expect(pace.passive).toBe(false);
  });

  it('does not ask on leaving the front while reports have an effect', () => {
    pace.blurred();
    expect(asks).toBe(0);
    pace.changed();
    pace.reset();
    vi.advanceTimersByTime(10 * FORCED_MS);
    expect(asks).toBe(0);
  });
});
