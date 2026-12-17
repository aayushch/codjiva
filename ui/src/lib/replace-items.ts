// The most items `Array.prototype.splice` is given as arguments in one call.
// An engine takes only so many arguments, about 65,000 in WebKit, and throws
// an error for more.
const SPLICE_MOST = 4096;

// Replaces `removed` items of `list` from position `at` on with the items of
// `added`. The list itself is changed, as `Array.prototype.splice` does it,
// and `added` can have any number of items. Undoing the deletion of a whole
// file puts all its lines back in one call.
export function replaceItems<T>(
  list: T[],
  at: number,
  removed: number,
  added: readonly T[],
) {
  if (added.length <= SPLICE_MOST) {
    list.splice(at, removed, ...added);
    return;
  }
  const rest = list.slice(at + removed);
  list.length = at;
  for (const item of added) list.push(item);
  for (const item of rest) list.push(item);
}
