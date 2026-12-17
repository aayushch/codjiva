import { describe, expect, it, vi } from 'vitest';
import { sendOnEnter } from './send-key';

// Presses a key in a box, and says whether the text was sent and whether the
// browser was kept from handling the key press itself.
function press(keys: Partial<KeyboardEvent>) {
  const send = vi.fn();
  const preventDefault = vi.fn();
  const event = { key: 'Enter', keyCode: 13, ...keys, preventDefault };
  sendOnEnter(event as unknown as KeyboardEvent, send);
  return {
    sent: send.mock.calls.length > 0,
    prevented: preventDefault.mock.calls.length > 0,
  };
}

describe('the key that sends a text to the agent', () => {
  it('sends with Enter', () => {
    expect(press({})).toEqual({ sent: true, prevented: true });
  });

  it('leaves Shift with Enter to the browser, which starts a new line', () => {
    expect(press({ shiftKey: true })).toEqual({
      sent: false,
      prevented: false,
    });
  });

  it('leaves other keys alone', () => {
    expect(press({ key: 'a', keyCode: 65 })).toEqual({
      sent: false,
      prevented: false,
    });
  });

  it('does not send when Enter accepts a word of an input method', () => {
    const left = { sent: false, prevented: false };
    expect(press({ isComposing: true })).toEqual(left);
    expect(press({ isComposing: false, keyCode: 229 })).toEqual(left);
  });

  it('does nothing while Enter is held down', () => {
    expect(press({ repeat: true })).toEqual({ sent: false, prevented: true });
  });
});
