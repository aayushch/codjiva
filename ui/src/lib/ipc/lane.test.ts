import { describe, expect, it } from 'vitest';
import { Lane } from './lane';

// A call whose answer the test gives when it wants to. `log` gets the name
// of the call when it is made.
function held(name: string, log: string[]) {
  let answer!: (value: string) => void;
  let fail!: (error: unknown) => void;
  const work = () => {
    log.push(name);
    return new Promise<string>((done, failed) => {
      answer = done;
      fail = failed;
    });
  };
  return {
    work,
    answer: () => answer(name),
    fail: () => fail(new Error(name)),
  };
}

// Lets the promises that are ready run.
const settle = () => new Promise((done) => setTimeout(done, 0));

describe('Lane', () => {
  it('makes a call at once when nothing waits', () => {
    const log: string[] = [];
    const lane = new Lane();
    void lane.run(held('a', log).work);
    expect(log).toEqual(['a']);
  });

  it('makes the next call only when the one before it has answered', async () => {
    const log: string[] = [];
    const lane = new Lane();
    const [a, b, c] = ['a', 'b', 'c'].map((name) => held(name, log));
    const answers: string[] = [];
    for (const call of [a, b, c])
      void lane.run(call.work).then((value) => answers.push(value));
    await settle();
    expect(log).toEqual(['a']);
    a.answer();
    await settle();
    expect(log).toEqual(['a', 'b']);
    b.answer();
    await settle();
    c.answer();
    await settle();
    expect(log).toEqual(['a', 'b', 'c']);
    expect(answers).toEqual(['a', 'b', 'c']);
  });

  it('goes on after a call that fails', async () => {
    const log: string[] = [];
    const lane = new Lane();
    const [a, b] = ['a', 'b'].map((name) => held(name, log));
    const first = lane.run(a.work);
    const second = lane.run(b.work);
    a.fail();
    await expect(first).rejects.toThrow('a');
    await settle();
    b.answer();
    await expect(second).resolves.toBe('b');
  });

  it('does not make a waiting call that the next call replaces', async () => {
    const log: string[] = [];
    const lane = new Lane();
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => held(name, log));
    const answers: string[] = [];
    const note = (value: string) => answers.push(value);
    // `a` is running. `b` waits, and `c` and then `d` take its place.
    void lane.run(a.work, 'state').then(note);
    void lane.run(b.work, 'state').then(note);
    void lane.run(c.work, 'state').then(note);
    void lane.run(d.work, 'state').then(note);
    a.answer();
    await settle();
    d.answer();
    await settle();
    expect(log).toEqual(['a', 'd']);
    // The callers of `b` and `c` get the answer of `d`.
    expect(answers).toEqual(['a', 'd', 'd', 'd']);
  });

  it('makes both calls of a kind when another call is between them', async () => {
    const log: string[] = [];
    const lane = new Lane();
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => held(name, log));
    void lane.run(a.work);
    void lane.run(b.work, 'state');
    void lane.run(c.work);
    void lane.run(d.work, 'state');
    for (const call of [a, b, c, d]) {
      await settle();
      call.answer();
    }
    await settle();
    expect(log).toEqual(['a', 'b', 'c', 'd']);
  });

  it('says when no call is running or waiting', async () => {
    const log: string[] = [];
    const lane = new Lane();
    await lane.idle();
    const [a, b] = ['a', 'b'].map((name) => held(name, log));
    void lane.run(a.work);
    void lane.run(b.work);
    let idle = false;
    void lane.idle().then(() => (idle = true));
    a.answer();
    await settle();
    expect(idle).toBe(false);
    b.answer();
    await settle();
    expect(idle).toBe(true);
  });
});
