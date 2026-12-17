// Which view is on screen. A view that had to wait for an answer asks before it draws, so it can't
// overwrite the one the person has moved on to (or redraw itself after an action they walked away from).
export const viewName = (hash) => (hash.match(/^#\/(\w+)/) || [])[1] || "find";

/**
 * begin("host") at the start of a render gives a check that stays true while that render is the latest
 * of the view on screen. For a view that isn't on screen it is false, and nothing else is disturbed.
 */
export function viewGuard(hash) {
  let latest = 0;
  return (name) => {
    const at = hash();
    if (viewName(at) !== name) return () => false;
    const mine = ++latest;
    return () => mine === latest && hash() === at;
  };
}
