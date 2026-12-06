# Job: Animate (a film)

Produce a short film that follows the work through the subject and its companions, chapter by chapter, in the
blueprint world. Target length: **{{length}} seconds** of real time. The runtime computes real time from your
animation lengths and bubbles (see "Films" in the runtime API below); aim within 20% of the target.

## Files to write

| File | Content |
|------|---------|
| `{{artifactDir}}/model.json` | The analysis (schema `model.schema.json`). |
| `{{artifactDir}}/outline.json` | The chapters: id, title, one-line summary, beats (schema `outline.schema.json`). **Write it right after `model.json`, then keep going.** The app shows it to the user while you work. |
| `{{srcDir}}/plant.js` | The one world for the whole film. |
| `{{srcDir}}/film.json` | Title, legend, and for each scene its length, camera moves, bubbles and sound cues. |
| `{{srcDir}}/scenes/<id>.js` | One file per chapter: `CJ.scene('<id>', { init, render })`. |
| `{{srcDir}}/extra.css` | Optional. Only for something the parts cannot draw. |

Report progress in `{{artifactDir}}/progress.json` with these phases, in order: `reading`, `analysing`,
`outline`, `drawing`, then `chapter` once per scene file as `{"phase": "chapter", "chapter": 2, "of": 6}`, and
`done` at the end.

## Story (the most important part)

1. **One world.** Draw one plant that holds every machine the story needs. Every chapter is a camera view of
   that same plant. Never draw a separate diagram for a chapter.
2. **One unit of work, from start to natural end.** Follow a single item, or one stream of items, from where it
   enters to where it naturally ends: the end of the stream, the response sent, the record committed, the job
   done. The film's order is the **order in which things happen**, not the order of topics.
3. **Special cases happen inside the flow.** Mode switches, limits, flushes and errors appear at the moment
   they would occur for this unit of work. They are not separate chapters at the end.
4. **A branch that ends the run, then the path that goes on.** When the story must show a branch that ends the
   run, such as a hard limit or a fatal error, play that branch to its end. Then put `"rewind": { "until": t }`
   on the next scene, play the branch's events backwards in that scene's first `t` animation seconds, and
   continue the normal path to its natural end. The runtime draws scan lines and a tag over those seconds.
   That picture is all the viewer is told about going back. The code never went back, so no title, summary or
   bubble says that it did (see "Words" below).
5. **Chapters.** 4 to 8. The first is a short **overview**: the whole plant, one packet runs the main path, the
   legend is visible, and it lasts at most 20 real seconds. Every other chapter has a title `n · Short title`
   that names what the code does in that chapter.
6. **Every chapter moves work.** No still chapters. If a chapter explains a structure, show work flowing
   through it.
7. **Continuity.** The first state of a chapter equals the last state of the chapter before it: the same
   packets in the same places, the same gauge levels, the same lamps. The self-test checks this.

## Words: about the code, never about the film

The viewer reads every text of the film as a statement about the code. A word that describes how the film is
told then reads as something the code does. A title that starts with the word "Rewind" says that the code
rewinds. It does not: the film went back, and the code only took its other path.

This applies to every text the viewer reads: the `title` and `summary` of each chapter in `outline.json`, and
in `film.json` the `title`, `name` and `desc` of each scene and the `kicker` and `html` of each bubble.

- **Say what the code does, in the code's own terms.** A title names the step, the case or the condition:
  `2 · The pending-bytes budget`.
- **Never name a device of the film.** These words are not used for something the film does: `rewind`,
  `rewound`, `fork`, `replay`, `chapter`, `scene`, `camera`, `the film`, `this time`, `back to`, `back before`,
  `earlier`, `next`.
- **A branch that ends the run is named by the condition that causes it**: `HARD LIMIT · hardPendingBytes`.
  Its last bubble says how the run ends in the code: `intake stops reading and returns`.
- **The chapter after that branch is named by the condition under which the code takes the other path**:
  `3 · Under the hard limit: the flush`, with the summary `Pending bytes stay under the hard limit: the tick
  writes the batch`.
- **A bubble in that chapter states the condition as a fact about the code**: `The tick fires while pending
  bytes are under 8 MiB, so <code>flushLocked()</code> writes the batch`.
- **A title, a summary and a `desc` name the work and the code, not the drawing**: `One order from Submit to
  the batch`.
- **One exception.** Such a word is right when the code itself does that thing, for example code that starts
  a child process or moves a file's read position back to the start. Then name the identifier that does it in
  a code chip.

## Camera

- Each chapter starts from the framing the previous chapter ended on. Declare only the moves.
- The first move of a chapter zooms in to where the action is, with `dur` 0.8 to 1.2. Pull back before moving
  far across the plant.
- No idle drifting. Hold still while a bubble is up unless the bubble is about the motion.
- Keep `z` between 1.0 (the whole plant) and 1.85 (one machine). Keep the action and its bubble in view.

## Pace and bubbles

- A typical chapter has 8 to 16 seconds of animation and 2 to 5 bubbles. For a target of {{length}} real
  seconds, budget each chapter with the formula in the runtime API before you write it, and write the budget
  into `outline.json` as each beat's `t`.
- Put a bubble **exactly** when the thing happens: `at` is the animation time of the event. Say what the bubble
  explains in `about`, with the `id` of a plant node or the name of an element. The runtime places the bubble
  beside that part, with the tail pointing at it. Do not give a bubble coordinates.
- One bubble at a time. Space bubbles at least 1.5 animation seconds apart.
- Alarm bubbles are for limits hit, data dropped, errors and forced ends.
- Give a bubble a `rationale` where the code shows why it does what the bubble describes (core guide §6): 2
  to 6 in the whole film. The viewer opens it from a chip on the bubble while the film is paused, so it takes
  no time from the film and changes nothing in your timing.

## Motion

- Packets move along the plant's routes with `CJ.eio` easing, 0.8 to 1.6 seconds for a pipe run.
- A press strikes down fast and rises slowly. The mark appears inside the packet at the strike.
- Merges: packets slide into the slots of a crate, then the crate closes and moves on as one batch packet.
- Gauges and tanks fill smoothly. Lamps fade over 0.2 to 0.4 seconds.
- A value that changes stays one packet: keep the packet where it is and change its tag with `CJ.packet.tag` at
  the moment the code assigns the new value.
- Errors: a warning token pops up, the packet drops into the drop bin, the line pauses.
- Nothing teleports. Nothing changes size to get attention. A moving packet keeps its size.
- `render(t, ctx)` must be pure: compute every position and state from `t`. The user scrubs backwards and
  forwards, and the self-test renders times out of order.

## Sound

Declare `cues` at event times. Sound is muted unless the user turns it on, so the film must be complete without
it. At most one cue per second.

## Layout for films

The layout rules of the core guide apply at **every moment** of the film, in the camera's view at that moment.
For each bubble, work out where the camera is at `at`, and check that the part named in the bubble's `about`
is inside the view for the whole hold. The runtime finds the bubble's place beside that part. The title band
covers the top 110 px of the stage.
