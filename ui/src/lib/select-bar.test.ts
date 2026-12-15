import { describe, expect, it } from 'vitest';
import { BAR_GAP, BAR_HEIGHT, selectBarPlace } from './select-bar';

describe('the place of the bar for selected lines', () => {
  // The code is 600 pixels tall and ends 400 pixels from the right edge of
  // a window that is 1400 pixels wide.
  const code = { top: 100, right: 1000, bottom: 700 };

  it('is at the right edge of the code, level with the first line', () => {
    expect(selectBarPlace(code, 320, 1400)).toEqual({
      right: 400 + BAR_GAP,
      top: 320,
    });
  });

  it('leaves room for a scroll bar at the right edge of the code', () => {
    expect(selectBarPlace(code, 320, 1400, 15).right).toBe(415 + BAR_GAP);
  });

  it('stays at the upper edge when the first line is above the view', () => {
    expect(selectBarPlace(code, 40, 1400).top).toBe(104);
    expect(selectBarPlace(code, null, 1400).top).toBe(104);
  });

  it('stays inside the code when the first line is at its lower edge', () => {
    expect(selectBarPlace(code, 695, 1400).top).toBe(700 - BAR_HEIGHT - 4);
  });

  it('keeps to the upper edge of a view that is lower than the bar', () => {
    expect(
      selectBarPlace({ top: 100, right: 1000, bottom: 120 }, 110, 1400),
    ).toEqual({ right: 400 + BAR_GAP, top: 104 });
  });
});
