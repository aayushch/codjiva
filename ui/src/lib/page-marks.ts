// The marks the source views draw over their code, such as the places a
// search found. Each mark is a named highlight of the page (the CSS Custom
// Highlight API). The page has one set of highlights, and two source views
// can be on screen at once, so a highlight holds the ranges of both. This
// file puts them together.

// For each name of a highlight: the ranges of every view that has some. A
// view is named by an object of its own.
const held = new Map<string, Map<object, Range[]>>();

// Makes `ranges` the ranges that the view `owner` has in the highlight
// `name`. The ranges of the other view stay. `priority` says which highlight
// is drawn on top where two of them overlap.
export function setPageMark(
  owner: object,
  name: string,
  ranges: Range[],
  priority: number,
) {
  const owners = held.get(name) ?? new Map<object, Range[]>();
  held.set(name, owners);
  if (ranges.length) owners.set(owner, ranges);
  else owners.delete(owner);
  const all = [...owners.values()].flat();
  if (!all.length) return void CSS.highlights.delete(name);
  const highlight = new Highlight(...all);
  highlight.priority = priority;
  CSS.highlights.set(name, highlight);
}
