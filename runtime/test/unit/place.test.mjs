// Unit tests for choosing where a film's bubble goes. `placeBubble` works on
// rectangles only, so it is tested in Node without a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRuntime } from '../load-runtime.mjs';

const { placeBubble, isPlacement, rectGap, PLACE_GAPS } = loadRuntime(
  ['00-kit.js', '55-place.js'],
  ['placeBubble', 'isPlacement', 'rectGap', 'PLACE_GAPS'],
);

// The whole sheet as the view, one bubble width, and nothing drawn.
const VIEW = [0, 0, 1920, 970];
const SIZE = { maxWidth: 420, w: 456, h: 143 };
const empty = () => ({ moving: [], label: [], shape: [], line: [] });
const boxOf = (p) => [p.x, p.y, p.w, p.h];
const touch = (a, b) =>
  a[0] < b[0] + b[2] &&
  a[0] + a[2] > b[0] &&
  a[1] < b[1] + b[3] &&
  a[1] + a[3] > b[1];

// Where the point of the tail is, along the edge of the bubble it sits on.
const tailCentre = (p) =>
  p.tail === 'u' || p.tail === 'd' ? p.x + p.tx + 11 : p.y + p.ty + 11;

test('a bubble goes next to its subject and its tail points into it', () => {
  const subject = [800, 500, 200, 120];
  const p = placeBubble({
    view: VIEW,
    subject: { box: subject, parts: [subject] },
    sizes: [SIZE],
    obstacles: empty(),
  });
  assert.equal(p.beside, true);
  assert.ok(!touch(boxOf(p), subject), 'the bubble does not lie on it');
  assert.equal(rectGap(boxOf(p), subject), PLACE_GAPS[0]);
  // With nothing in the way the bubble is above its subject, and the tail is
  // on the bottom edge, over the middle of the subject.
  assert.equal(p.tail, 'd');
  assert.equal(p.y + p.h, subject[1] - PLACE_GAPS[0]);
  assert.ok(Math.abs(tailCentre(p) - 900) <= 4);
  assert.ok(Math.abs(p.x + p.w / 2 - 900) <= 4, 'it is centred on its subject');
});

test('the bubble takes the side where it covers nothing', () => {
  const subject = [800, 500, 200, 120];
  // Labels fill the space above, below and to the left of the subject.
  const obstacles = empty();
  obstacles.label = [
    [300, 300, 700, 190],
    [300, 630, 700, 200],
    [300, 480, 490, 160],
  ];
  const p = placeBubble({
    view: VIEW,
    subject: { box: subject, parts: [subject] },
    sizes: [SIZE],
    obstacles,
  });
  assert.equal(p.tail, 'l', 'the bubble is to the right, its tail on the left');
  assert.equal(p.x, subject[0] + subject[2] + PLACE_GAPS[0]);
  assert.ok(obstacles.label.every((label) => !touch(boxOf(p), label)));
  const centre = tailCentre(p);
  assert.ok(centre >= subject[1] && centre <= subject[1] + subject[3]);
});

test('a bubble keeps clear of what moves, even at the cost of a label', () => {
  const subject = [800, 500, 200, 120];
  const obstacles = empty();
  // Something moves across the space above the subject. A label is below it.
  // The other two sides are outside the view.
  obstacles.moving = [[700, 300, 400, 180]];
  obstacles.label = [[820, 640, 160, 30]];
  const p = placeBubble({
    view: [700, 200, 400, 700],
    subject: { box: subject, parts: [subject] },
    sizes: [{ maxWidth: 340, w: 376, h: 143 }],
    obstacles,
  });
  assert.equal(p.tail, 'u', 'the bubble is below its subject');
  assert.ok(!touch(boxOf(p), obstacles.moving[0]));
});

test('touching a label costs as much as covering all of it', () => {
  const subject = [800, 500, 200, 120];
  const obstacles = empty();
  // A long label lies above the subject. The bubble could cover only its
  // end by sliding to the right. Things move to the left of the subject, to
  // its right and below it.
  obstacles.label = [[500, 400, 520, 30]];
  obstacles.moving = [
    [0, 490, 780, 400],
    [1020, 490, 900, 400],
    [780, 640, 240, 300],
  ];
  const p = placeBubble({
    view: VIEW,
    subject: { box: subject, parts: [subject] },
    sizes: [SIZE],
    obstacles,
  });
  // Every position above the subject touches the label and costs the same
  // for it, so the bubble stays centred on its subject.
  assert.equal(p.tail, 'd');
  assert.ok(Math.abs(p.x + p.w / 2 - 900) <= 4);
});

test('a bubble about several things goes next to the group', () => {
  const parts = [
    [200, 800, 180, 100],
    [420, 800, 180, 100],
    [640, 800, 180, 100],
  ];
  const group = [200, 800, 620, 100];
  const p = placeBubble({
    view: VIEW,
    subject: { box: group, parts },
    sizes: [SIZE],
    obstacles: empty(),
  });
  assert.equal(p.tail, 'd');
  assert.equal(p.y + p.h, 800 - PLACE_GAPS[0]);
  assert.ok(parts.every((part) => !touch(boxOf(p), part)));
});

test('the second bubble about the same thing stays where the first was', () => {
  const subject = [800, 500, 200, 120];
  const first = placeBubble({
    view: VIEW,
    subject: { box: subject, parts: [subject] },
    sizes: [SIZE],
    obstacles: empty(),
  });
  // The second bubble has more text and is taller. A wire now crosses the
  // space above the subject, which alone would send the bubble elsewhere.
  const obstacles = empty();
  obstacles.line = [[0, first.y + 40, 1920, 8]];
  const taller = { maxWidth: 420, w: 456, h: 171 };
  const alone = placeBubble({
    view: VIEW,
    subject: { box: subject, parts: [subject] },
    sizes: [taller],
    obstacles,
  });
  assert.notEqual(alone.tail, first.tail);
  const second = placeBubble({
    view: VIEW,
    subject: { box: subject, parts: [subject] },
    sizes: [taller],
    obstacles,
    previous: first,
  });
  assert.equal(second.tail, first.tail);
  assert.equal(second.x, first.x);
  // Both are above the subject, so their bottom edges are level.
  assert.equal(second.y + second.h, first.y + first.h);
});

test('another width is taken only when it covers noticeably less', () => {
  const subject = [800, 500, 200, 120];
  const sizes = [SIZE, { maxWidth: 340, w: 376, h: 171 }];
  const free = placeBubble({
    view: VIEW,
    subject: { box: subject, parts: [subject] },
    sizes,
    obstacles: empty(),
  });
  assert.equal(free.maxWidth, 420);
  // Only the narrow bubble fits between two machines above the subject, and
  // every other side is full.
  const obstacles = empty();
  obstacles.shape = [
    [0, 250, 700, 240],
    [1100, 250, 820, 240],
    [0, 490, 780, 480],
    [1020, 490, 900, 480],
    [780, 640, 240, 330],
  ];
  const tight = placeBubble({
    view: VIEW,
    subject: { box: subject, parts: [subject] },
    sizes,
    obstacles,
  });
  assert.equal(tight.maxWidth, 340);
  assert.equal(tight.tail, 'd');
  assert.ok(obstacles.shape.every((shape) => !touch(boxOf(tight), shape)));
});

test('a subject outside the view gets the nearest bubble, with a tail', () => {
  const subject = [1400, 200, 100, 100];
  const p = placeBubble({
    view: [0, 0, 1000, 600],
    subject: { box: subject, parts: [subject] },
    sizes: [SIZE],
    obstacles: empty(),
  });
  assert.equal(p.beside, false);
  assert.equal(p.x + p.w, 1000, 'it is at the edge of the view');
  assert.equal(p.tail, 'r', 'its tail is on the edge that faces the subject');
});

test('a bubble about something that fills the view lies on it, without a tail', () => {
  const p = placeBubble({
    view: VIEW,
    subject: { box: VIEW, parts: [VIEW] },
    sizes: [SIZE],
    obstacles: empty(),
  });
  assert.equal(p.beside, false);
  assert.equal(p.tail, null);
  assert.ok(p.x >= 0 && p.y >= 0 && p.x + p.w <= 1920 && p.y + p.h <= 970);
});

test('a bubble about nothing has no tail and covers as little as it can', () => {
  const obstacles = empty();
  obstacles.shape = [[0, 0, 1920, 600]];
  const p = placeBubble({
    view: VIEW,
    subject: null,
    sizes: [SIZE],
    obstacles,
  });
  assert.equal(p.tail, null);
  assert.equal(p.beside, false);
  assert.ok(p.y >= 600, 'it lies in the free strip at the bottom');
});

test('a bubble larger than the view is still given a position', () => {
  const p = placeBubble({
    view: [0, 0, 300, 100],
    subject: null,
    sizes: [SIZE],
    obstacles: empty(),
  });
  assert.deepEqual([p.x, p.y, p.tail], [0, 0, null]);
});

// A subject at the top of the view, with something moving on each side of it.
// A bubble about it can only go below it, with its tail on its top edge.
const TOP_SUBJECT = [800, 10, 200, 60];
const besideTopSubject = () => {
  const obstacles = empty();
  obstacles.moving = [
    [0, 0, 780, 80],
    [1020, 0, 900, 80],
  ];
  return obstacles;
};

// The width of the rationale chip, and the distance from the tail's centre to
// the left edge of the bubble.
const CHIP = 109;
const tailFromLeft = (p) => p.tx + 11;
// The chip's span along the top edge of a bubble that is `w` wide, as
// distances from the bubble's left edge.
const chipSpan = (w, end) =>
  end === 'l' ? [16, 16 + CHIP] : [w - 16 - CHIP, w - 16];
// True when the tail of `p` and the chip are at least 20 px apart.
const tailClearOfChip = (p) => {
  const span = chipSpan(p.w, p.chip === 'l' ? 'l' : 'r');
  const centre = tailFromLeft(p);
  return centre <= span[0] - 20 || centre >= span[1] + 20;
};

test('the rationale chip stays at the right end when the tail is clear of it', () => {
  const p = placeBubble({
    view: VIEW,
    subject: { box: TOP_SUBJECT, parts: [TOP_SUBJECT] },
    sizes: [SIZE],
    obstacles: besideTopSubject(),
    chip: CHIP,
  });
  // The bubble is centred below its subject, so its tail is in the middle of
  // its top edge.
  assert.equal(p.tail, 'u');
  assert.ok(Math.abs(p.x + p.w / 2 - 900) <= 4);
  assert.equal(p.chip, undefined);
  assert.ok(tailClearOfChip(p));
});

test('the rationale chip goes to the left end when the tail is at the right end', () => {
  // Something moves below the subject and to the right of its middle, so the
  // right end of the bubble is under the subject.
  const obstacles = besideTopSubject();
  obstacles.moving.push([1000, 80, 920, 400]);
  const input = {
    view: VIEW,
    subject: { box: TOP_SUBJECT, parts: [TOP_SUBJECT] },
    sizes: [SIZE],
    obstacles,
  };
  const without = placeBubble(input);
  assert.equal(without.tail, 'u');
  assert.equal(without.chip, undefined);
  const span = chipSpan(without.w, 'r');
  const centre = tailFromLeft(without);
  assert.ok(
    centre > span[0] && centre < span[1],
    'the tail is where the chip is',
  );

  const p = placeBubble(Object.assign({ chip: CHIP }, input));
  assert.equal(p.chip, 'l');
  assert.ok(tailClearOfChip(p));
  // The bubble and its tail are where they are without a chip.
  assert.deepEqual(
    [p.x, p.y, p.tail, p.tx],
    [without.x, without.y, without.tail, without.tx],
  );
});

test('on a narrow bubble the tail moves to leave room for the chip', () => {
  // The bubble is too narrow for the chip to be clear of a tail in the middle
  // of its top edge, at either end.
  const narrow = { maxWidth: 224, w: 260, h: 143 };
  const input = {
    view: VIEW,
    subject: { box: TOP_SUBJECT, parts: [TOP_SUBJECT] },
    sizes: [narrow],
    obstacles: besideTopSubject(),
  };
  const without = placeBubble(input);
  assert.equal(without.tail, 'u');
  assert.ok(Math.abs(tailFromLeft(without) - 130) <= 4);

  const p = placeBubble(Object.assign({ chip: CHIP }, input));
  assert.equal(p.tail, 'u');
  assert.equal(p.beside, true);
  assert.ok(tailClearOfChip(p));
  const tip = p.x + tailFromLeft(p);
  assert.ok(
    tip >= 800 && tip <= 1000,
    'the tail still points into the subject',
  );
});

test('a bubble with no room for tail and chip on its top edge goes elsewhere', () => {
  const tiny = { maxWidth: 124, w: 160, h: 143 };
  const subject = [800, 10, 200, 60];
  const p = placeBubble({
    view: VIEW,
    subject: { box: subject, parts: [subject] },
    sizes: [tiny],
    obstacles: empty(),
    chip: CHIP,
  });
  assert.equal(p.beside, true);
  assert.ok(
    p.tail === 'l' || p.tail === 'r',
    'the bubble is beside its subject',
  );
  assert.equal(p.chip, undefined);
});

test('only a complete position counts as a stored position', () => {
  assert.equal(
    isPlacement({ x: 1, y: 2, w: 3, h: 4, tail: 'd', tx: 20 }),
    true,
  );
  assert.equal(isPlacement({ x: 1, y: 2, w: 3, h: 4, tail: null }), true);
  assert.equal(isPlacement(null), false);
  assert.equal(isPlacement({ x: 1, y: 2 }), false);
  assert.equal(isPlacement({ x: 1, y: 2, w: 3, h: 'tall' }), false);
  assert.equal(isPlacement({ x: 1, y: 2, w: 3, h: 4, tail: 'x' }), false);
  assert.equal(
    isPlacement({ x: 1, y: 2, w: 3, h: 4, tail: 'u', tx: 20, chip: 'l' }),
    true,
  );
  assert.equal(
    isPlacement({ x: 1, y: 2, w: 3, h: 4, tail: 'u', tx: 20, chip: 'x' }),
    false,
  );
});
