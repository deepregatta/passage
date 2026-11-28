// The outline windows landMaskForBbox gave in place of a fine one, because the fine routing index
// could not be read just then (a stall, a failed or mismatched file): a later route may read the
// fine one, so nothing worked out on such a window is kept (routingAreas.js).
const masks = new WeakSet();

/** Mark `mask` as the outline given in place of the fine index. */
export function markOutlineInstead(mask) {
  masks.add(mask);
  return mask;
}

/** Whether `mask` is an outline window given in place of the fine index. */
export function usedOutlineInstead(mask) {
  return masks.has(mask);
}
