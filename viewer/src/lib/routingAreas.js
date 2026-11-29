// Where a computed route between two ends is searched (routingArea), worked out once for those
// ends and kept: the download quote under Compute reads its box, Compute and a computed comparison
// route on it. With the fine routing index on, the search runs in the scan Worker (scanRunner.js
// lends it: registerAreaWorker), so that it never holds up typing or the map; the page then
// rebuilds only the land mask the Worker routed on. Kept by the ends' exact coordinates, so an
// area is only ever used for the ends it was worked out for.
import {
  EndTooFarFromWaterError, passageMaxHours, routeBbox, routingWindow, snapEndsToSea,
} from '@deepweather/engine';
import { FINE_LAND_ENABLED } from './fineLandSwitch.js';
import { landMaskForBbox } from './landMask.js';
import { usedOutlineInstead } from './outlineInstead.js';

/**
 * Where a computed route between `start` and `finish` is searched: the ends snapped on the
 * route box's coastline window, then the route box or a larger window when the ends' water
 * runs off its edge (routingWindow), with its land mask and horizon. Compute and Scan read the
 * forecast over `bbox`; the download quote counts the same box. `start` or `finish` is null when
 * no water lies near that end (then `bbox` is the route box).
 *
 * Also `moved`, how far each end moved from the point marked to where the route starts or ends
 * (metres; the planner shows a move over END_MOVE_SHOWN_M), and `wayBeyond` when the ends'
 * water runs off the edge of every window tried (a route that fails then says the way leaves
 * the area searched: routeOnOneCurrent). On the detailed coastline an end that would move more
 * than 5 nm throws EndTooFarFromWaterError: no route is computed for it.
 *
 * `maskBbox` is the box the land mask was read for (the route box, or a larger window; it can
 * differ from `bbox` when a larger window proved the ends apart), and `outlineInstead` says that
 * a mask read was the outline given in place of the fine index, which could not be read then.
 * @param {{ lat: number, lon: number }} start
 * @param {{ lat: number, lon: number }} finish
 * @param {object} [routeBox] routeBbox(start, finish), when the caller already has it
 */
export async function routingArea(start, finish, routeBox = routeBbox(start, finish)) {
  const boxes = new WeakMap();
  let outlineInstead = false;
  const maskFor = async (box) => {
    const mask = await coastline(box);
    boxes.set(mask, box);
    if (usedOutlineInstead(mask)) outlineInstead = true;
    return mask;
  };
  const straightHours = passageMaxHours(start, finish);
  const routeBoxMask = await maskFor(routeBox);
  const snapped = snapEndsToSea(routeBoxMask, start, finish);
  const { start: snappedStart, finish: snappedFinish } = snapped;
  const moved = { start_m: snapped.moved_m.start, finish_m: snapped.moved_m.finish };
  if (!snappedStart || !snappedFinish) {
    return {
      bbox: routeBox, landMask: routeBoxMask, maskBbox: routeBox, maxHours: straightHours,
      start: snappedStart, finish: snappedFinish, moved, wayBeyond: false, outlineInstead,
    };
  }
  if (snapped.beyond_cap) throw new EndTooFarFromWaterError(snapped.beyond_cap);
  // The route box, or a larger window when the ends' water runs off its edge (round a headland
  // the box leaves out); the forecast is read over the window the route is searched on.
  const { bbox, landMask, maxHours, wayBeyond } = await routingWindow({
    bbox: routeBox, landMask: routeBoxMask, start: snappedStart, finish: snappedFinish,
    maxHours: straightHours, maskFor,
  });
  return {
    bbox, landMask, maskBbox: boxes.get(landMask), maxHours, start: snappedStart, finish: snappedFinish, moved, wayBeyond, outlineInstead,
  };
}

/** The coastline window for `box`, with the planner's message when it cannot be loaded. */
async function coastline(box) {
  try {
    return await landMaskForBbox(box);
  } catch (error) {
    throw new Error(
      error instanceof Error && /coastline|decompress/i.test(error.message)
        ? error.message
        : "Couldn't load the coastline data needed to compute a route",
      { cause: error },
    );
  }
}

/** What crosses from the Worker for an area: everything but the land mask, and the mask's shape. */
export function areaSummary(area) {
  const { landMask, ...rest } = area;
  return { ...rest, mask: landMask ? maskShape(landMask) : null };
}

const maskShape = (mask) => ({
  kind: mask.kind, lat0: mask.lat0, lon0: mask.lon0, dlat: mask.dlat, dlon: mask.dlon, nlat: mask.nlat, nlon: mask.nlon,
  fineIndexId: mask.kind === 'land_cells' ? mask.fine_index_id ?? null : null,
});
const sameShape = (a, b) => Object.keys(a).every((key) => a[key] === b[key]);

/** The Worker the page searches areas in (registerAreaWorker), or null: then each thread searches its own. */
let areaWorker = null;

/**
 * Lend the area search a Worker: `usable()` says whether one can run now, and `run(start, finish,
 * { needed })` resolves with an areaSummary, or with null when the Worker could not answer (it would
 * not start, crashed or was stopped: the page then searches itself), and rejects with the search's
 * own error. An ask not `needed` (a quote's) may instead be dropped for a newer one before it
 * starts: it rejects with an error whose code is 'area-superseded'.
 * The page registers the scan Worker (scanRunner.js); inside that Worker nothing is registered.
 * @param {{ usable: () => boolean, run: (start: object, finish: object, options?: { needed?: boolean }) => Promise<object | null> } | null} worker
 */
export function registerAreaWorker(worker) {
  areaWorker = worker;
}

const AREAS_KEPT = 4;
/** The last few areas by their ends: a promise each, forgotten when it fails. */
const areas = new Map();
// The switch too: the area on the outline and on the fine index are not the same area.
const keyOf = (start, finish) => JSON.stringify([FINE_LAND_ENABLED, start.lat, start.lon, finish.lat, finish.lon]);

/**
 * The area for these ends, searched once and kept (the last AREAS_KEPT pairs): in the Worker when
 * the fine routing index is on and one is lent, else on this thread. One searched in the Worker has
 * no `landMask` (areaWithMask adds it). An area that failed, or read the outline in place of the
 * fine index, is not kept: the next ask searches again. A quote's ask waiting in the Worker can be
 * dropped for a newer one (code 'area-superseded'); one that is `needed` (Compute's) never is.
 * @param {{ lat: number, lon: number }} start
 * @param {{ lat: number, lon: number }} finish
 * @param {{ needed?: boolean }} [options]
 */
export function routingAreaFor(start, finish, { needed = false } = {}) {
  const key = keyOf(start, finish);
  const kept = areas.get(key);
  if (kept) {
    areas.delete(key);
    areas.set(key, kept);
    return kept;
  }
  const ends = { start: { lat: start.lat, lon: start.lon }, finish: { lat: finish.lat, lon: finish.lon } };
  const worker = FINE_LAND_ENABLED && areaWorker?.usable() ? areaWorker : null;
  const area = worker
    ? worker.run(ends.start, ends.finish, { needed }).then((summary) => summary ?? routingArea(ends.start, ends.finish))
    : routingArea(ends.start, ends.finish);
  areas.set(key, area);
  if (areas.size > AREAS_KEPT) areas.delete(areas.keys().next().value);
  const forget = () => {
    if (areas.get(key) === area) areas.delete(key);
  };
  area.then((found) => { if (found.outlineInstead) forget(); }, forget);
  return area;
}

/**
 * The area for these ends with the land mask the route is searched on: the kept area
 * (routingAreaFor), its mask read again on this thread when the Worker searched it. A mask that
 * does not come out as the Worker's (this thread could not read the same coastline data just then)
 * is not used: the area is then searched again here, as when there is no Worker. When the kept ask
 * for these ends was a quote's, dropped in the Worker for newer ends, it is asked for again, as needed.
 * @param {{ lat: number, lon: number }} start
 * @param {{ lat: number, lon: number }} finish
 */
export async function areaWithMask(start, finish) {
  const area = await routingAreaFor(start, finish).catch((error) => {
    if (error?.code !== 'area-superseded') throw error;
    return routingAreaFor(start, finish, { needed: true });
  });
  if (area.landMask || !area.start || !area.finish || !area.mask) return area;
  const landMask = await coastline(area.maskBbox);
  if (sameShape(area.mask, maskShape(landMask)) && !usedOutlineInstead(landMask)) {
    const { mask: _shape, ...found } = area;
    return { ...found, landMask };
  }
  return routingArea({ lat: start.lat, lon: start.lon }, { lat: finish.lat, lon: finish.lon });
}

/** Forget the kept areas (tests). */
export function clearRoutingAreasForTests() {
  areas.clear();
}
