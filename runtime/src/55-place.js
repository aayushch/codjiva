// Bubble placement for films.
//
// A bubble of a film names the thing it explains in its `about` field. The
// runtime then decides where the bubble goes: next to that thing, with the
// bubble's tail pointing at it. This file holds that decision.
//
// The first half of the file is arithmetic on rectangles and does not touch
// the page, so it can be tested in Node. `placeBubble` is its entry point. The
// second half measures a drawn scene: it finds the elements a bubble is about,
// and the boxes of everything else that is drawn. `60-film.js` calls both
// halves, in `placeSceneBubble`.
//
// Every rectangle in this file is `[x, y, width, height]` in world pixels.

// The distances that are tried between a bubble's edge and the box it points
// at. The tail reaches about 13 px out of the bubble, so at the first distance
// its tip ends just short of the box.
const PLACE_GAPS = [16, 28, 40];

// A bubble is tried every PLACE_STEP pixels along each side of the box it
// points at.
const PLACE_STEP = 8;

// Positions are compared by what the bubble would cover. The view is divided
// into square cells of PLACE_CELL pixels, and each cell has the weight of the
// most important thing drawn in it.
//
//   - `moving`: something that moves or changes while the bubble is up.
//   - `shape`: a drawn part, such as the body of a machine.
//   - `line`: a pipe, a wire or the outline of a large part.
//
// A label is counted differently. When a bubble touches a label, the cost of
// the whole label is added: `label` for each cell of the label's box, plus
// PLACE_LABEL_TOUCH. Covering half of a label therefore costs as much as
// covering all of it, so a bubble does not cover part of a label when it can
// lie clear of it.
const PLACE_CELL = 8;
const PLACE_WEIGHT = { moving: 40, label: 8, shape: 2, line: 1 };
const PLACE_LABEL_TOUCH = 120;

// The tail is an 18 px square on one edge of the bubble. TAIL_CENTRE is the
// distance from the bubble's outer edge to the tail's centre when `--tx` or
// `--ty` is 0. TAIL_MIN is the smallest `--tx` or `--ty` that keeps the tail
// clear of the bubble's rounded corner.
const TAIL_CENTRE = 11;
const TAIL_MIN = 14;

// A bubble with a rationale has a chip on its top edge (`.cj-why-chip` in
// runtime.css). The chip is at the right end of the edge, or at the left end
// when the bubble has the class `cj-why-left`. At either end, CHIP_INSET is
// the distance from the bubble's outer edge to the chip.
//
// A tail on the top edge must not lie on the chip. CHIP_CLEAR is the least
// distance, along the edge, from the tail's centre to the chip. The tail is
// about 28 px wide there, so at least 6 px stay free between tail and chip.
const CHIP_INSET = 16;
const CHIP_CLEAR = 22;

// The cost added to a position on a different side of the subject than the
// bubble before it, when both bubbles are about the same thing. It is more
// than the cost of covering a short label and less than the cost of covering
// the body of a machine. So two bubbles in a row about the same thing stay on
// one side of it, unless the second one would cover a drawn part there.
const PLACE_SIDE_CHANGE = 400;

// The cost added when a bubble takes one of its other widths. The bubble
// keeps its own width unless another one covers noticeably less.
const PLACE_OTHER_WIDTH = 80;

// The cost for each pixel between the middle of the bubble and the middle of
// the box it points at, measured along the side the bubble is on. It is
// small, so it only decides between positions that cover about the same: of
// those, the bubble takes the one that is centred on its subject.
const PLACE_OFF_CENTRE = 0.1;

// A small cost for each side of the subject, named by the edge of the bubble
// that the tail is on. It only decides between positions that cover the
// same. Of those, a bubble above its subject (tail `d`) is taken first, then
// one below it (tail `u`), then one beside it (tail `l` or `r`).
const PLACE_SIDE_COST = { d: 0, u: 2, l: 4, r: 4 };

const rectsTouch = (a, b) =>
  a[0] < b[0] + b[2] &&
  a[0] + a[2] > b[0] &&
  a[1] < b[1] + b[3] &&
  a[1] + a[3] > b[1];

// The distance between the nearest edges of two rectangles. It is 0 when they
// touch or overlap.
const rectGap = (a, b) => {
  const dx = Math.max(b[0] - (a[0] + a[2]), a[0] - (b[0] + b[2]), 0);
  const dy = Math.max(b[1] - (a[1] + a[3]), a[1] - (b[1] + b[3]), 0);
  return Math.hypot(dx, dy);
};

// The smallest rectangle that holds every rectangle of `rects`, or null when
// `rects` is empty.
const rectUnion = (rects) => {
  if (!rects.length) return null;
  const left = Math.min(...rects.map((r) => r[0]));
  const top = Math.min(...rects.map((r) => r[1]));
  const right = Math.max(...rects.map((r) => r[0] + r[2]));
  const bottom = Math.max(...rects.map((r) => r[1] + r[3]));
  return [left, top, right - left, bottom - top];
};

// Works out what a bubble covers. `view` is the area a bubble may lie in.
// `obstacles` has one list of rectangles for each key of PLACE_WEIGHT.
//
// Returns a function `cost(x, y, w, h)`: the cost of a bubble with that box
// (see PLACE_WEIGHT). A bubble that covers nothing costs 0.
const coverCost = (view, obstacles) => {
  const cells = cellCost(view, obstacles);
  const labels = (obstacles.label || []).map((box) => ({
    box,
    cost:
      PLACE_LABEL_TOUCH +
      PLACE_WEIGHT.label *
        Math.max(1, (box[2] * box[3]) / (PLACE_CELL * PLACE_CELL)),
  }));
  return (x, y, w, h) => {
    let total = cells(x, y, w, h);
    for (let i = 0; i < labels.length; i++) {
      const box = labels[i].box;
      if (
        x < box[0] + box[2] &&
        x + w > box[0] &&
        y < box[1] + box[3] &&
        y + h > box[1]
      )
        total += labels[i].cost;
    }
    return total;
  };
};

// The part of `coverCost` that is counted by cells: what moves, the shapes
// and the lines. Returns a function `cost(x, y, w, h)`: the sum of the
// weights of the cells that the rectangle touches.
const cellCost = (view, obstacles) => {
  const cols = Math.max(1, Math.ceil(view[2] / PLACE_CELL));
  const rows = Math.max(1, Math.ceil(view[3] / PLACE_CELL));
  const cells = new Float64Array(cols * rows);
  // The lightest kind is written first, so that a heavier kind drawn in the
  // same cell replaces it.
  ['line', 'shape', 'moving'].forEach((kind) => {
    const weight = PLACE_WEIGHT[kind];
    (obstacles[kind] || []).forEach((r) => {
      const c0 = Math.max(0, Math.floor((r[0] - view[0]) / PLACE_CELL));
      const c1 = Math.min(
        cols - 1,
        Math.floor((r[0] + r[2] - 0.01 - view[0]) / PLACE_CELL),
      );
      const r0 = Math.max(0, Math.floor((r[1] - view[1]) / PLACE_CELL));
      const r1 = Math.min(
        rows - 1,
        Math.floor((r[1] + r[3] - 0.01 - view[1]) / PLACE_CELL),
      );
      for (let row = r0; row <= r1; row++)
        for (let col = c0; col <= c1; col++)
          if (cells[row * cols + col] < weight)
            cells[row * cols + col] = weight;
    });
  });
  // sums[(row, col)] is the total weight of the cells above and to the left
  // of that corner, so the weight of any block of cells is four look-ups.
  const sums = new Float64Array((cols + 1) * (rows + 1));
  for (let row = 0; row < rows; row++)
    for (let col = 0; col < cols; col++)
      sums[(row + 1) * (cols + 1) + col + 1] =
        cells[row * cols + col] +
        sums[row * (cols + 1) + col + 1] +
        sums[(row + 1) * (cols + 1) + col] -
        sums[row * (cols + 1) + col];
  return (x, y, w, h) => {
    const c0 = Math.max(0, Math.floor((x - view[0]) / PLACE_CELL));
    const c1 = Math.min(cols, Math.ceil((x + w - view[0]) / PLACE_CELL));
    const r0 = Math.max(0, Math.floor((y - view[1]) / PLACE_CELL));
    const r1 = Math.min(rows, Math.ceil((y + h - view[1]) / PLACE_CELL));
    if (c1 <= c0 || r1 <= r0) return 0;
    return (
      sums[r1 * (cols + 1) + c1] -
      sums[r0 * (cols + 1) + c1] -
      sums[r1 * (cols + 1) + c0] +
      sums[r0 * (cols + 1) + c0]
    );
  };
};

// Where the tail's centre goes along an edge of the bubble that starts at
// `start` and is `length` long, so that it points into the span of the target
// that starts at `from` and is `span` long. The tail aims at the middle of the
// target and is moved only as far as needed to stay on the bubble's edge and
// inside the target. Returns the `--tx` or `--ty` value.
const tailOffset = (start, length, from, span) => {
  const least = start + TAIL_MIN + TAIL_CENTRE;
  const most = start + length - TAIL_MIN - TAIL_CENTRE - 7;
  let centre = from + span / 2;
  centre = Math.min(most, Math.max(least, centre));
  return Math.round(centre - start - TAIL_CENTRE);
};

// The end of the top edge at which the rationale chip is clear of a tail on
// that edge. `w` is the bubble's width, `chip` is the chip's width, and
// `centre` is the distance from the bubble's left edge to the tail's centre.
//   - Returns `r` when the chip is clear of the tail at the right end.
//   - Returns `l` when the chip is clear of the tail only at the left end.
//   - Returns null when the chip is too close to the tail at both ends.
const chipEnd = (w, chip, centre) => {
  if (centre + CHIP_CLEAR <= w - CHIP_INSET - chip) return 'r';
  if (centre - CHIP_CLEAR >= CHIP_INSET + chip) return 'l';
  return null;
};

// Makes room for the rationale chip next to a tail on the top edge of a
// bubble. `w` is the bubble's width, `chip` is the chip's width and `offset`
// is the `--tx` value that `tailOffset` chose. The tail must point into the
// span that starts `from` pixels from the bubble's left edge and is `span`
// long.
//
// Returns `{ offset, chip }`: the `--tx` value to use, and the end of the
// edge the chip goes to (`r` or `l`).
//   - When the chip is clear of the tail at one end, the tail stays where it
//     is.
//   - When the chip is too close to the tail at both ends, which happens on
//     a narrow bubble, the tail is moved to the nearest place that leaves one
//     end free.
//   - Returns null when no such place is on the edge and inside the span.
const tailBesideChip = (w, chip, offset, from, span) => {
  const centre = offset + TAIL_CENTRE;
  const end = chipEnd(w, chip, centre);
  if (end) return { offset, chip: end };
  const least = Math.max(TAIL_MIN + TAIL_CENTRE, from);
  const most = Math.min(w - TAIL_MIN - TAIL_CENTRE - 7, from + span);
  // The two places nearest to the tail that leave one end free: `before` is
  // to the left of a chip at the right end, and `after` is to the right of a
  // chip at the left end.
  const before = w - CHIP_INSET - chip - CHIP_CLEAR;
  const after = CHIP_INSET + chip + CHIP_CLEAR;
  const options = [];
  if (before >= least && before <= most)
    options.push({ centre: before, chip: 'r' });
  if (after >= least && after <= most)
    options.push({ centre: after, chip: 'l' });
  if (!options.length) return null;
  options.sort(
    (a, b) => Math.abs(a.centre - centre) - Math.abs(b.centre - centre),
  );
  return { offset: options[0].centre - TAIL_CENTRE, chip: options[0].chip };
};

// Chooses the position of one bubble.
//
// `input` holds:
//   - `view`: the area the bubble must lie in.
//   - `subject`: what the bubble is about, as `{ box, parts }`. `box` is the
//     rectangle around all of it. `parts` are the rectangles of the single
//     things, when the bubble is about more than one. `subject` is null for a
//     bubble that is about nothing in particular.
//   - `sizes`: the widths the bubble may take, each as `{ maxWidth, w, h }`
//     with the size the bubble has at that width. The first one is the
//     bubble's own width.
//   - `obstacles`: what is drawn in the view (see `coverCost`).
//   - `previous`: the position of the bubble before this one when that bubble
//     is about the same thing, or null.
//   - `chip`: the width of the bubble's rationale chip, or 0 for a bubble
//     without a rationale.
//
// Returns `{ x, y, w, h, maxWidth, tail, tx, ty, chip, beside }`.
//   - `x`, `y`, `w`, `h` is the bubble's box.
//   - `tail` is the edge the tail is on (`u`, `d`, `l` or `r`), or null for a
//     bubble without a tail. `tx` or `ty` places the tail on that edge.
//   - `chip` is `l` when the rationale chip goes to the left end of the top
//     edge, because the tail is where the chip usually is (see
//     `tailBesideChip`). Otherwise `chip` is left out.
//   - `beside` is true when the bubble lies next to its subject.
//
// The cases, in the order they are tried:
//   1. The bubble has a subject and fits next to it. Every position along the
//      four sides of the subject is compared, and the one that covers least
//      is taken. The bubble never lies on the subject.
//   2. The bubble has a subject but fits nowhere next to it, for example
//      because the subject fills the view. The bubble takes the position in
//      the view that covers least and is nearest to the subject, and its tail
//      is on the edge that faces the subject.
//   3. The bubble has no subject. It takes the position in the view that
//      covers least and has no tail.
const placeBubble = (input) => {
  const view = input.view;
  const subject = input.subject;
  const previous = input.previous || null;
  const chip = input.chip || 0;
  const cost = coverCost(view, input.obstacles || {});
  const inView = (x, y, w, h) =>
    x >= view[0] &&
    y >= view[1] &&
    x + w <= view[0] + view[2] &&
    y + h <= view[1] + view[3];
  let best = null;
  const offer = (candidate) => {
    if (!best || candidate.cost < best.cost) best = candidate;
  };

  if (subject) {
    const parts =
      subject.parts && subject.parts.length ? subject.parts : [subject.box];
    // The boxes a bubble is put next to: the box around the whole subject,
    // and each single part when there are several. A position next to a
    // single part costs a little more, so the bubble goes next to the whole
    // group when it can.
    const targets = [{ box: subject.box, extra: 0 }];
    if (parts.length > 1)
      parts.forEach((box) => targets.push({ box, extra: 60 }));
    const onSubject = (x, y, w, h) =>
      parts.some((part) => rectsTouch([x - 4, y - 4, w + 8, h + 8], part));

    input.sizes.forEach((size, sizeIndex) => {
      const w = size.w;
      const h = size.h;
      const widthCost = sizeIndex ? PLACE_OTHER_WIDTH : 0;
      const tryAt = (x, y, tail, target, gap) => {
        if (!inView(x, y, w, h) || onSubject(x, y, w, h)) return;
        const box = target.box;
        const along = tail === 'u' || tail === 'd';
        let offset = along
          ? tailOffset(x, w, box[0], box[2])
          : tailOffset(y, h, box[1], box[3]);
        let chipAt = null;
        if (tail === 'u' && chip) {
          // A position at which the tail cannot both point at the target and
          // leave room for the chip is not used.
          const room = tailBesideChip(w, chip, offset, box[0] - x, box[2]);
          if (!room) return;
          offset = room.offset;
          chipAt = room.chip;
        }
        const centre = (along ? x : y) + offset + TAIL_CENTRE;
        const middle = along ? x + w / 2 : y + h / 2;
        const aim = along ? box[0] + box[2] / 2 : box[1] + box[3] / 2;
        let total =
          cost(x, y, w, h) +
          widthCost +
          target.extra +
          (gap - PLACE_GAPS[0]) * 2 +
          PLACE_SIDE_COST[tail] +
          Math.abs(centre - aim) * 0.05 +
          Math.abs(middle - aim) * PLACE_OFF_CENTRE;
        if (previous && previous.tail) {
          if (previous.tail !== tail) total += PLACE_SIDE_CHANGE;
          // A bubble above its subject is compared by its bottom edge and a
          // bubble to the left of its subject by its right edge, because
          // those are the edges that stay in place when the text is longer.
          const px =
            previous.tail === 'r' ? previous.x + previous.w : previous.x;
          const py =
            previous.tail === 'd' ? previous.y + previous.h : previous.y;
          const cx = tail === 'r' ? x + w : x;
          const cy = tail === 'd' ? y + h : y;
          total += Math.hypot(cx - px, cy - py);
        }
        offer({
          x,
          y,
          w,
          h,
          maxWidth: size.maxWidth,
          tail,
          tx: along ? offset : null,
          ty: along ? null : offset,
          chip: chipAt,
          beside: true,
          cost: total,
        });
      };
      targets.forEach((target) => {
        const box = target.box;
        // The tail must be able to point into the target, so the bubble may
        // slide along a side only while one of its tail positions is still
        // over the target.
        const reach = TAIL_MIN + TAIL_CENTRE;
        const x0 = box[0] - w + reach;
        const x1 = box[0] + box[2] - reach;
        const y0 = box[1] - h + reach;
        const y1 = box[1] + box[3] - reach;
        PLACE_GAPS.forEach((gap) => {
          for (let x = Math.ceil(x0); x <= x1; x += PLACE_STEP) {
            tryAt(x, box[1] - gap - h, 'd', target, gap);
            tryAt(x, box[1] + box[3] + gap, 'u', target, gap);
          }
          for (let y = Math.ceil(y0); y <= y1; y += PLACE_STEP) {
            tryAt(box[0] + box[2] + gap, y, 'l', target, gap);
            tryAt(box[0] - gap - w, y, 'r', target, gap);
          }
        });
      });
    });
    if (best) return finishPlacement(best);
  }

  // Cases 2 and 3: every position in the view, on a grid.
  const first = input.sizes[0];
  const midX = view[0] + view[2] / 2;
  const midY = view[1] + view[3] / 2;
  for (let y = view[1]; y + first.h <= view[1] + view[3]; y += 2 * PLACE_STEP) {
    for (
      let x = view[0];
      x + first.w <= view[0] + view[2];
      x += 2 * PLACE_STEP
    ) {
      const here = [x, y, first.w, first.h];
      let total = cost(x, y, first.w, first.h);
      let tail = null;
      let offset = null;
      let chipAt = null;
      if (subject) {
        const box = subject.box;
        const lying = rectsTouch(here, box);
        total += lying ? 100000 : rectGap(here, box) * 3;
        if (!lying) {
          const dx = Math.max(box[0] - (x + first.w), x - (box[0] + box[2]));
          const dy = Math.max(box[1] - (y + first.h), y - (box[1] + box[3]));
          if (dy >= dx) {
            tail = box[1] >= y + first.h ? 'd' : 'u';
            offset = tailOffset(x, first.w, box[0], box[2]);
            if (tail === 'u' && chip) {
              // The bubble is not next to its subject here, so the tail may
              // be anywhere on the edge. On a bubble too narrow for the tail
              // and the chip side by side, the tail stays where it is and
              // lies on the chip.
              const room = tailBesideChip(first.w, chip, offset, 0, first.w);
              if (room) {
                offset = room.offset;
                chipAt = room.chip;
              }
            }
          } else {
            tail = box[0] >= x + first.w ? 'r' : 'l';
            offset = tailOffset(y, first.h, box[1], box[3]);
          }
        }
      } else {
        total +=
          Math.hypot(x + first.w / 2 - midX, y + first.h / 2 - midY) * 0.2;
      }
      const along = tail === 'u' || tail === 'd';
      offer({
        x,
        y,
        w: first.w,
        h: first.h,
        maxWidth: first.maxWidth,
        tail,
        tx: tail && along ? offset : null,
        ty: tail && !along ? offset : null,
        chip: chipAt,
        beside: false,
        cost: total,
      });
    }
  }
  // A bubble that is larger than the view fits nowhere. It is put at the
  // view's corner, and `clampBubble` shifts it as far into the view as it
  // goes.
  if (!best)
    best = {
      x: view[0],
      y: view[1],
      w: first.w,
      h: first.h,
      maxWidth: first.maxWidth,
      tail: null,
      tx: null,
      ty: null,
      beside: false,
      cost: 0,
    };
  return finishPlacement(best);
};

// The stored form of a chosen position: whole pixels, and without the cost.
const finishPlacement = (chosen) => {
  const out = {
    x: Math.round(chosen.x),
    y: Math.round(chosen.y),
    w: Math.round(chosen.w),
    h: Math.round(chosen.h),
    maxWidth: chosen.maxWidth,
    tail: chosen.tail,
    beside: chosen.beside,
  };
  if (chosen.tx != null) out.tx = chosen.tx;
  if (chosen.ty != null) out.ty = chosen.ty;
  if (chosen.chip === 'l') out.chip = 'l';
  return out;
};

// True when `value` can be used as the position of a bubble: an object with
// a box of four numbers, a tail that is one of the four edges or absent, and
// a `chip` that is `l` or absent. A page's stored positions are checked with
// it, so that a damaged entry is computed again and not applied.
const isPlacement = (value) =>
  !!value &&
  typeof value === 'object' &&
  ['x', 'y', 'w', 'h'].every((key) => Number.isFinite(value[key])) &&
  (value.tail == null || ['u', 'd', 'l', 'r'].indexOf(value.tail) >= 0) &&
  (value.chip == null || value.chip === 'l');

// ---- measuring a drawn scene

// Returns a function that converts a box in page pixels, as
// `getBoundingClientRect` gives it, into world pixels. The camera moves and
// scales the `.world` element, so the function is only valid until the scene
// is drawn again.
const worldBoxReader = (world) => {
  const frame = world.getBoundingClientRect();
  const scale = frame.width / world.offsetWidth || 1;
  return (r) => [
    (r.left - frame.left) / scale,
    (r.top - frame.top) / scale,
    r.width / scale,
    r.height / scale,
  ];
};

// Returns a function `shown(el)`: true when `el` and all of its ancestors up
// to `world` are displayed and not transparent. The answers are kept, so one
// function must not be used after the scene is drawn again.
const shownReader = (world) => {
  const known = new Map();
  const shown = (el) => {
    if (!el || el === world) return true;
    if (known.has(el)) return known.get(el);
    const style = getComputedStyle(el);
    const own =
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      Number(style.opacity) >= 0.05;
    const value = own && shown(el.parentElement);
    known.set(el, value);
    return value;
  };
  return shown;
};

// The elements of a scene's world that can be in a bubble's way: everything
// except the bubbles, the layer that dims the plant while a bubble is up, the
// background grid and the frame around the sheet.
const drawnElements = (world) =>
  Array.from(world.querySelectorAll('*')).filter(
    (el) =>
      !el.closest('.bub, .dimmer, defs, .border') &&
      !el.classList.contains('grid'),
  );

// A text that changes when the element is drawn differently: its attributes,
// and its words when it holds words directly. Two moments of a scene are
// compared by these texts to find what moves or changes between them.
const elementSignature = (el) => {
  let text = '';
  for (let i = 0; i < el.attributes.length; i++)
    text += el.attributes[i].name + '=' + el.attributes[i].value + ';';
  for (let node = el.firstChild; node; node = node.nextSibling)
    if (node.nodeType === 3) text += node.nodeValue;
  return text;
};

// True for an SVG shape that is drawn as a line only: it has no fill. Its
// bounding box says little about where it is, because a pipe with a corner
// has a box that is mostly empty.
const isOutline = (el, style) =>
  typeof el.getTotalLength === 'function' &&
  (style.fill === 'none' || style.fillOpacity === '0');

// The boxes an outline covers: one small square every few pixels along it.
const outlineBoxes = (el, world) => {
  const boxes = [];
  const matrix = el.getScreenCTM();
  if (!matrix) return boxes;
  const frame = world.getBoundingClientRect();
  const scale = frame.width / world.offsetWidth || 1;
  const length = el.getTotalLength();
  for (let d = 0; d <= length; d += 6) {
    const p = el.getPointAtLength(d).matrixTransform(matrix);
    boxes.push([
      (p.x - frame.left) / scale - 8,
      (p.y - frame.top) / scale - 8,
      16,
      16,
    ]);
  }
  return boxes;
};

const SVG_SHAPES = {
  rect: 1,
  circle: 1,
  ellipse: 1,
  path: 1,
  line: 1,
  polyline: 1,
  polygon: 1,
  image: 1,
};

// The words of an element as one box, measured from the text itself. A label
// without a background is often wider than its words.
const wordsBox = (el, toWorld) => {
  const range = document.createRange();
  range.selectNodeContents(el);
  return toWorld(range.getBoundingClientRect());
};

// Measures what is drawn in a scene's world at this moment and adds it to
// `into`, which has the lists `label`, `shape` and `line`.
//
//   - An element that holds words directly is a label. A label with a border
//     or a background covers its whole box. A bare label covers its words.
//   - An SVG shape that is only a line, and is longer than a small mark, is
//     measured along the line.
//   - Any other SVG shape covers its box. A shape larger than two fifths of
//     the sheet is a background and is left out.
const measureDrawn = (world, elements, into) => {
  const toWorld = worldBoxReader(world);
  const shown = shownReader(world);
  elements.forEach((el) => {
    const tag = el.tagName.toLowerCase();
    const svg = !!el.ownerSVGElement;
    let holdsWords = false;
    for (let node = el.firstChild; node; node = node.nextSibling)
      if (node.nodeType === 3 && node.nodeValue.trim()) holdsWords = true;
    if (!holdsWords && !(svg && SVG_SHAPES[tag])) return;
    if (!shown(el)) return;
    const box = toWorld(el.getBoundingClientRect());
    if (box[2] <= 0 && box[3] <= 0) return;
    if (holdsWords) {
      const style = getComputedStyle(el);
      const boxed =
        !svg &&
        (style.borderTopWidth !== '0px' ||
          !/^rgba\(0, 0, 0, 0\)$|^transparent$/.test(style.backgroundColor));
      into.label.push(boxed || svg ? box : wordsBox(el, toWorld));
      return;
    }
    if (box[2] * box[3] > 0.4 * STAGE_W * STAGE_H) return;
    if (isOutline(el, getComputedStyle(el)) && (box[2] > 60 || box[3] > 60))
      outlineBoxes(el, world).forEach((one) => into.line.push(one));
    else into.shape.push(box);
  });
};

// The boxes of the given elements at this moment, for those that are shown.
// An outline is measured along its line.
const boxesOf = (world, elements) => {
  const toWorld = worldBoxReader(world);
  const shown = shownReader(world);
  const boxes = [];
  elements.forEach((el) => {
    if (!shown(el)) return;
    const box = toWorld(el.getBoundingClientRect());
    if (box[2] <= 0 && box[3] <= 0) return;
    if (box[2] * box[3] > 0.4 * STAGE_W * STAGE_H) return;
    if (
      el.ownerSVGElement &&
      isOutline(el, getComputedStyle(el)) &&
      (box[2] > 60 || box[3] > 60)
    )
      outlineBoxes(el, world).forEach((one) => boxes.push(one));
    else boxes.push(box);
  });
  return boxes;
};

// Finds what the names in a bubble's `about` stand for. `mounted` is the
// scene's drawing (see `mountPlantCopy`) and `plant` is the plant.
//
// Each name is looked up in this order:
//   1. The id of one of the plant's `nodes`. The node's `select` lists the
//      elements. A node whose `select` finds no element is the fixed
//      rectangle of its `bbox`.
//   2. The name of an element, as it is passed to `c()` in the plant or in
//      the scene.
//   3. The name that a part function was given, such as the `c('gauge')` of
//      `CJ.gaugeBar(c('gauge'), ...)`. Such a part draws several elements
//      whose names start with that name.
//
// Returns one entry for each name: `{ name, els, box }`. `els` are the
// elements, and `box` is a fixed rectangle or null. A name that stands for
// nothing has no elements and no box.
const subjectParts = (mounted, plant, names) =>
  names.map((name) => {
    const node = (plant.nodes || []).find((one) => one.id === name);
    if (node) {
      const els = (node.select || [])
        .map((one) => mounted.q(one))
        .filter(Boolean);
      const fixed =
        !els.length && Array.isArray(node.bbox) ? node.bbox.slice(0, 4) : null;
      return { name, els, box: fixed };
    }
    const exact = mounted.q(name);
    if (exact) return { name, els: [exact], box: null };
    const stem = mounted.c(name);
    const els = Array.from(
      mounted.world.querySelectorAll('[class*="' + CSS.escape(stem) + '"]'),
    ).filter((el) =>
      (el.getAttribute('class') || '')
        .split(/\s+/)
        .some(
          (one) =>
            one.indexOf(stem) === 0 && /^(-|\d)/.test(one.slice(stem.length)),
        ),
    );
    return { name, els, box: null };
  });

// A label belongs to a subject when it is closer to it than this many pixels:
// the name plate above a machine, or the words inside it. The bubble is kept
// off such labels as it is kept off the subject itself.
const LABEL_BELONGS_WITHIN = 14;

// Grows `box` to take in every label of `labels` that belongs to it (see
// LABEL_BELONGS_WITHIN). Returns the grown box.
const withOwnLabels = (box, labels) =>
  rectUnion(
    [box].concat(
      labels.filter((label) => rectGap(box, label) <= LABEL_BELONGS_WITHIN),
    ),
  );
