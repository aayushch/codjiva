// Checks where the runtime puts the bubbles of a film.
//
// A bubble names what it explains in its `about` field, and the runtime puts
// the bubble next to that. The self-test reports the chosen positions as
// `placements`, and the app's builder writes them into the page. This test
// covers four pages:
//
//   1. The reference film, whose bubbles use `about`. Every bubble must lie
//      next to its subject, not on it, and inside the view.
//   2. The same film with positions written into the page, as the builder
//      does. The page must show the bubbles at exactly those positions.
//   3. A film whose bubbles give `x` and `y`. The runtime must leave them
//      where they are.
//   4. A film with a bubble whose `about` names nothing. The self-test must
//      report it.
//
// The pages are checked in Chromium, Firefox and WebKit. The app's own window
// runs the self-test, and its engine is WebKit on macOS and Linux and
// Chromium on Windows.
import { chromium, firefox, webkit } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  build,
  copySources,
  openArtifact,
  out,
  referenceFilm,
  root,
  runSelfTest,
} from './lib.mjs';

let failed = 0;
// The name of the engine that is being checked. It is printed in front of
// every check.
let engineName = '';
const check = (ok, name, detail) => {
  if (!ok) failed++;
  console.log(
    (ok ? 'ok    ' : 'FAIL  ') +
      engineName +
      ': ' +
      name +
      (ok || !detail ? '' : '\n      ' + detail),
  );
};

// Shows every bubble of the film in the middle of its time on screen and
// measures it. Returns one entry for each bubble that appears:
//   - `scene`, `index`, `about`: which bubble it is.
//   - `bubble`: the bubble's box in page pixels.
//   - `view`: the box of the scene's view in page pixels.
//   - `subject`: the box around the elements that `about` names, or null when
//     `about` is not the id of a plant node.
//   - `left`, `top`: the bubble's position in world pixels.
//   - `opacity`: the bubble's opacity.
const measureBubbles = (page) =>
  page.evaluate(() => {
    const rect = (r) => [r.left, r.top, r.width, r.height];
    const cj = window.__cj;
    const found = [];
    cj.film.scenes.forEach((scene) => {
      scene.bubbles.forEach((bubble, index) => {
        const begin = scene.warp.starts[index];
        if (begin == null) return;
        cj.seek(scene.start + begin + scene.holds[index] / 2);
        const el = scene.mounted.bubbleEls[index];
        const node = (cj.registry.plant.nodes || []).find(
          (one) => one.id === bubble.about,
        );
        let subject = null;
        if (node) {
          const boxes = (node.select || [])
            .map((name) => scene.mounted.q(name))
            .filter(Boolean)
            .map((part) => part.getBoundingClientRect());
          if (boxes.length) {
            const left = Math.min(...boxes.map((b) => b.left));
            const top = Math.min(...boxes.map((b) => b.top));
            const right = Math.max(...boxes.map((b) => b.right));
            const bottom = Math.max(...boxes.map((b) => b.bottom));
            subject = [left, top, right - left, bottom - top];
          }
        }
        found.push({
          scene: scene.meta.id,
          index,
          about: bubble.about == null ? null : bubble.about,
          bubble: rect(el.getBoundingClientRect()),
          view: rect(scene.box.querySelector('.view').getBoundingClientRect()),
          subject,
          left: el.offsetLeft,
          top: el.offsetTop,
          opacity: Number(el.style.opacity),
        });
      });
    });
    return found;
  });

const touch = (a, b) =>
  a[0] < b[0] + b[2] &&
  a[0] + a[2] > b[0] &&
  a[1] < b[1] + b[3] &&
  a[1] + a[3] > b[1];
const gap = (a, b) =>
  Math.hypot(
    Math.max(b[0] - (a[0] + a[2]), a[0] - (b[0] + b[2]), 0),
    Math.max(b[1] - (a[1] + a[3]), a[1] - (b[1] + b[3]), 0),
  );
const inside = (a, b) =>
  a[0] >= b[0] - 1 &&
  a[1] >= b[1] - 1 &&
  a[0] + a[2] <= b[0] + b[2] + 1 &&
  a[1] + a[3] <= b[1] + b[3] + 1;

const builtReference = build(referenceFilm, 'placement-film');
const builtFixed = build(
  path.join(root, 'fixtures/replay/go-orders-film/turn-1/files/src'),
  'placement-fixed',
);
const unknownSources = copySources(referenceFilm, 'placement-unknown');
{
  const filmFile = path.join(unknownSources, 'film.json');
  const film = JSON.parse(readFileSync(filmFile, 'utf8'));
  film.scenes.find((scene) => scene.id === 'flush').bubbles[0].about =
    'conveyor';
  writeFileSync(filmFile, JSON.stringify(film));
}
const builtUnknown = build(unknownSources, 'placement-unknown');

for (const [name, engine] of [
  ['chromium', chromium],
  ['firefox', firefox],
  ['webkit', webkit],
]) {
  engineName = name;
  const browser = await engine.launch();

  // ------------------------------------------- 1. bubbles that name a subject
  let reported = null;
  {
    const { page, errors } = await openArtifact(browser, builtReference);
    const report = await runSelfTest(page);
    reported = report.placements;
    check(
      report.ok && !report.issues.some((i) => i.check === 'bubble-about'),
      'the reference film passes its self-test',
      JSON.stringify(report.issues.map((i) => [i.check, i.scene, i.message])),
    );
    const film = JSON.parse(
      readFileSync(path.join(referenceFilm, 'film.json'), 'utf8'),
    );
    const authored = film.scenes.flatMap((scene) =>
      scene.bubbles.map((bubble, index) => ({
        scene: scene.id,
        index,
        bubble,
      })),
    );
    check(
      authored.every((one) => one.bubble.x == null && one.bubble.y == null),
      'no bubble of the reference film gives its own position',
    );
    check(
      authored.every((one) => {
        const position = ((reported || {})[one.scene] || [])[one.index];
        return (
          position &&
          ['x', 'y', 'w', 'h'].every((key) => Number.isFinite(position[key])) &&
          position.beside === (one.bubble.about != null) &&
          (position.tail != null) === (one.bubble.about != null)
        );
      }),
      'the self-test reports a position for every bubble',
      JSON.stringify(reported),
    );

    const measured = await measureBubbles(page);
    check(
      measured.length === authored.length &&
        measured.every((one) => one.opacity > 0.95),
      'every bubble comes on screen',
    );
    const outside = measured.filter((one) => !inside(one.bubble, one.view));
    check(
      !outside.length,
      'every bubble is inside the view',
      JSON.stringify(outside),
    );
    const withSubject = measured.filter((one) => one.subject);
    const onSubject = withSubject.filter((one) =>
      touch(one.bubble, one.subject),
    );
    check(
      withSubject.length >= 5 && !onSubject.length,
      'no bubble lies on what it explains',
      JSON.stringify(onSubject),
    );
    // The bubble is at most 40 world pixels from its subject. The subject
    // includes the labels that belong to it, which the box measured here does
    // not, so the distance on the page can be about twice that.
    const far = withSubject.filter((one) => gap(one.bubble, one.subject) > 90);
    check(
      !far.length,
      'every bubble is next to what it explains',
      JSON.stringify(far),
    );
    check(!errors.length, 'the page logs no error', errors.join('\n'));
    await page.close();
  }

  // --------------------------------------- 2. positions stored in the page
  {
    // The builder writes the positions into the call of `CJ.boot`. The test
    // does the same with positions of its own: the first bubble of `routing`
    // moved, and the second one damaged.
    const stored = JSON.parse(JSON.stringify(reported || {}));
    const moved = stored.routing[0];
    moved.x += 40;
    moved.y += 24;
    stored.routing[1] = { x: 'left' };
    const file = path.join(out, 'placement-stored.html');
    const html = readFileSync(builtReference, 'utf8');
    check(html.includes('CJ.boot({'), 'the page starts the runtime once');
    writeFileSync(
      file,
      html.replace(
        'CJ.boot({',
        () => 'CJ.boot({"placements":' + JSON.stringify(stored) + ',',
      ),
    );
    const { page, errors } = await openArtifact(browser, file);
    const measured = await measureBubbles(page);
    const first = measured.find(
      (one) => one.scene === 'routing' && one.index === 0,
    );
    check(
      first && first.left === moved.x && first.top === moved.y,
      'a bubble is shown at the position stored in the page',
      JSON.stringify([first, moved]),
    );
    const kept = await page.evaluate(() => window.__cj.film.placements());
    check(
      JSON.stringify(kept.routing[0]) === JSON.stringify(moved),
      'the stored position is kept as it is',
    );
    check(
      kept.routing[1] &&
        kept.routing[1].beside === true &&
        JSON.stringify(kept.routing[1]) === JSON.stringify(reported.routing[1]),
      'a damaged stored position is worked out again',
      JSON.stringify(kept.routing[1]),
    );
    check(
      JSON.stringify(kept.budget) === JSON.stringify(reported.budget),
      'the other stored positions are unchanged',
    );
    check(!errors.length, 'the page logs no error', errors.join('\n'));
    await page.close();
  }

  // ------------------------------------ 3. bubbles with their own position
  {
    const sources = path.join(
      root,
      'fixtures/replay/go-orders-film/turn-1/files/src',
    );
    const film = JSON.parse(
      readFileSync(path.join(sources, 'film.json'), 'utf8'),
    );
    const { page, errors } = await openArtifact(browser, builtFixed);
    const report = await runSelfTest(page);
    check(
      report.placements === null,
      'a film whose bubbles give x and y has no positions to store',
      JSON.stringify(report.placements),
    );
    const styles = await page.evaluate(() =>
      window.__cj.film.scenes.flatMap((scene) =>
        scene.mounted.bubbleEls.map((el) => [
          scene.meta.id,
          el.style.left,
          el.style.top,
          el.className.match(/tail-[udlr]/)?.[0] || '',
        ]),
      ),
    );
    const expected = film.scenes.flatMap((scene) =>
      scene.bubbles.map((bubble) => [
        scene.id,
        bubble.x + 'px',
        bubble.y + 'px',
        bubble.tail ? 'tail-' + bubble.tail : '',
      ]),
    );
    check(
      JSON.stringify(styles) === JSON.stringify(expected),
      'every such bubble stays where its x and y put it',
      JSON.stringify(styles),
    );
    check(!errors.length, 'the page logs no error', errors.join('\n'));
    await page.close();
  }

  // ------------------------------------------- 4. a subject that is not drawn
  {
    const { page } = await openArtifact(browser, builtUnknown);
    const report = await runSelfTest(page);
    const issues = report.issues.filter((i) => i.check === 'bubble-about');
    check(
      issues.length === 1 &&
        issues[0].severity === 'error' &&
        issues[0].scene === 'flush' &&
        issues[0].message.includes('"conveyor"') &&
        issues[0].hint.includes('tank'),
      'the self-test reports a bubble that is about nothing that is drawn',
      JSON.stringify(issues),
    );
    const position = report.placements.flush[0];
    check(
      position && position.tail === null && position.beside === false,
      'that bubble is still given a position, without a tail',
      JSON.stringify(position),
    );
    await page.close();
  }

  await browser.close();
}
console.log(
  failed
    ? `${failed} check(s) FAILED`
    : 'Bubbles are placed next to what they explain.',
);
process.exit(failed ? 1 : 0);
