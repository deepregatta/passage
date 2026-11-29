// The area a computed route is searched on, worked out once for its ends: the download quote's box
// and Compute's window come from one search, an area is only used for its own ends, and a Worker
// that cannot answer, or a mask the page cannot read as the Worker did, leaves the page to search.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  switches: { fine: true },
  landMaskForBbox: vi.fn(),
  routingWindow: vi.fn(),
}));

vi.mock('../src/lib/fineLandSwitch.js', () => ({
  get FINE_LAND_ENABLED() { return mocks.switches.fine; },
  FINE_LAND_INDEX: '/data/land/test-index',
}));
vi.mock('../src/lib/landMask.js', () => ({ landMaskForBbox: mocks.landMaskForBbox }));
// The scan Worker's queue (scanRunner.js) is real below; nothing of the comparison runs.
vi.mock('../src/lib/forecastStore.js', () => ({ forecastStore: () => null }));
vi.mock('../src/lib/scanAction.js', () => ({ runScanAction: vi.fn(), runRefineAction: vi.fn() }));
vi.mock('@deepweather/engine', async (original) => ({
  ...await original(),
  routeBbox: (start, finish) => ({ minLat: start.lat, maxLat: finish.lat, minLon: start.lon, maxLon: finish.lon }),
  passageMaxHours: () => 48,
  snapEndsToSea: (mask, start, finish) => ({ start, finish, moved_m: { start: 0, finish: 0 }, beyond_cap: null }),
  routingWindow: mocks.routingWindow,
}));

import { areaSummary, areaWithMask, clearRoutingAreasForTests, registerAreaWorker, routingAreaFor } from '../src/lib/routingAreas.js';
import { markOutlineInstead } from '../src/lib/outlineInstead.js';
import { friendlyError } from '../src/pages/planner/plannerFeedback.js';
import { serializeError } from '../src/lib/scanMessages.js';
import { resetAreaJobsForTests, resetScanWorker, runAreaJob } from '../src/lib/scanRunner.js';

const A = [{ lat: 50, lon: -2 }, { lat: 51, lon: -1 }];
const B = [{ lat: 48, lon: -5 }, { lat: 49, lon: -4 }];
/** A fine window for `box`, as landMaskForBbox reads it: its shape is its box's. */
const fineMask = (box) => ({ kind: 'land_cells', lat0: box.minLat, lon0: box.minLon, dlat: 1 / 480, dlon: 1 / 480,
  nlat: 480, nlon: 480, fine_index_id: 'test-index', landAt: () => false, box });
const grown = (box) => ({ minLat: box.minLat - 1, maxLat: box.maxLat + 1, minLon: box.minLon - 1, maxLon: box.maxLon + 1 });
/** What the Worker answers for these ends: the area the search below finds, without its mask. */
const workerSearch = async (start, finish) => {
  const bbox = grown({ minLat: start.lat, maxLat: finish.lat, minLon: start.lon, maxLon: finish.lon });
  const { box: _box, landAt: _landAt, ...mask } = fineMask(bbox);
  return {
    bbox, maskBbox: bbox, maxHours: 68, start, finish, moved: { start_m: 0, finish_m: 0 }, wayBeyond: false, outlineInstead: false,
    mask: { kind: mask.kind, lat0: mask.lat0, lon0: mask.lon0, dlat: mask.dlat, dlon: mask.dlon, nlat: mask.nlat, nlon: mask.nlon, fineIndexId: mask.fine_index_id },
  };
};

let worker;
beforeEach(() => {
  vi.clearAllMocks();
  clearRoutingAreasForTests();
  mocks.switches.fine = true;
  mocks.landMaskForBbox.mockImplementation(async (box) => fineMask(box));
  // Every passage here rounds a headland: routed on the route box grown by 1°.
  mocks.routingWindow.mockImplementation(async ({ bbox, maskFor, maxHours }) => {
    const window = grown(bbox);
    return { bbox: window, landMask: await maskFor(window), maxHours: maxHours + 20, grownDeg: 1, wayBeyond: false };
  });
  worker = { usable: vi.fn(() => true), run: vi.fn(workerSearch) };
  registerAreaWorker(worker);
});

describe('one area for the quote and Compute', () => {
  it.each([[true], [false]])('the quote\'s box is the window Compute routes on, searched once (fine switch %s)', async (fine) => {
    mocks.switches.fine = fine;
    const quoted = await routingAreaFor(...A);
    const search = fine ? worker.run : mocks.routingWindow;
    const searchesForQuote = search.mock.calls.length;
    const computed = await areaWithMask(...A);
    expect(search).toHaveBeenCalledTimes(searchesForQuote);
    expect(searchesForQuote).toBeGreaterThan(0);
    // Only on the fine index is the search lent to the Worker; on the outline the page searches.
    expect(worker.run).toHaveBeenCalledTimes(fine ? 1 : 0);
    expect(computed.bbox).toEqual(quoted.bbox);
    expect(computed.bbox).toEqual(grown({ minLat: 50, maxLat: 51, minLon: -2, maxLon: -1 }));
    expect(computed.maxHours).toBe(68);
    expect(computed.landMask.box).toEqual(computed.bbox);
    // With the Worker, the page read only the window's mask, once.
    if (fine) expect(mocks.landMaskForBbox.mock.calls.map(([box]) => box)).toEqual([computed.bbox]);
  });

  it('never gives one pair of ends the area of another', async () => {
    let answerA;
    worker.run.mockImplementationOnce((start, finish) => new Promise((resolve) => { answerA = () => workerSearch(start, finish).then(resolve); }));
    const quoteA = routingAreaFor(...A);
    // The ends move before the Worker answers for the first pair: Compute is for the new ones.
    const computedB = await areaWithMask(...B);
    expect(worker.run.mock.calls.map(([start]) => start)).toEqual([A[0], B[0]]);
    expect(computedB.start).toEqual(B[0]);
    expect(computedB.bbox).toEqual(grown({ minLat: 48, maxLat: 49, minLon: -5, maxLon: -4 }));
    answerA();
    expect((await quoteA).start).toEqual(A[0]);
    expect((await areaWithMask(...B)).bbox).toEqual(computedB.bbox);
  });

  it('searches on the page when the Worker cannot answer (none starts, it crashed or was stopped)', async () => {
    worker.run.mockResolvedValueOnce(null);
    const area = await areaWithMask(...A);
    expect(mocks.routingWindow).toHaveBeenCalledTimes(1);
    expect(area.landMask.box).toEqual(area.bbox);
  });

  it('searches on the page when no Worker can be lent now', async () => {
    worker.usable.mockReturnValue(false);
    await areaWithMask(...A);
    expect(worker.run).not.toHaveBeenCalled();
    expect(mocks.routingWindow).toHaveBeenCalledTimes(1);
  });

  it('fails as the Worker\'s search failed, without searching again on the page, and keeps nothing', async () => {
    worker.run.mockRejectedValueOnce(new Error("Couldn't load the coastline data needed to compute a route"));
    await expect(areaWithMask(...A)).rejects.toThrow("Couldn't load the coastline data needed to compute a route");
    expect(mocks.routingWindow).not.toHaveBeenCalled();
    await areaWithMask(...A);
    expect(worker.run).toHaveBeenCalledTimes(2);
  });

  it('does not route on a mask the page reads differently from the Worker: it searches itself', async () => {
    // The page could not read the fine index just then: the outline window instead.
    mocks.landMaskForBbox.mockImplementation(async (box) => markOutlineInstead({ ...fineMask(box), kind: 'land_mask', fine_index_id: undefined }));
    const area = await areaWithMask(...A);
    expect(worker.run).toHaveBeenCalledTimes(1);
    expect(mocks.routingWindow).toHaveBeenCalledTimes(1);
    expect(area.landMask.kind).toBe('land_mask');
  });

  it('does not keep an area worked out on the outline in place of the fine index', async () => {
    worker.run.mockImplementationOnce(async (start, finish) => ({ ...await workerSearch(start, finish), outlineInstead: true }));
    await routingAreaFor(...A);
    await routingAreaFor(...A);
    expect(worker.run).toHaveBeenCalledTimes(2);
  });

  it('keeps the last four pairs of ends: a fifth pair makes the oldest be searched again', async () => {
    const pairs = [0, 1, 2, 3, 4].map((k) => [{ lat: 40 + k, lon: -2 }, { lat: 41 + k, lon: -1 }]);
    for (const pair of pairs) await routingAreaFor(...pair);
    expect(worker.run).toHaveBeenCalledTimes(5);
    for (const pair of pairs.slice(1)) await routingAreaFor(...pair);
    expect(worker.run).toHaveBeenCalledTimes(5);
    await routingAreaFor(...pairs[0]);
    expect(worker.run).toHaveBeenCalledTimes(6);
  });

  it('keeps the area apart for each setting of the fine switch', async () => {
    await routingAreaFor(...A);
    mocks.switches.fine = false;
    await routingAreaFor(...A);
    expect(worker.run).toHaveBeenCalledTimes(1);
    expect(mocks.routingWindow).toHaveBeenCalledTimes(1);
  });
});

/** A scan Worker double that answers each area ask, when told to, as workerSearch would. */
class FakeWorker {
  constructor() {
    this.listeners = {};
    this.posted = [];
    this.answered = 0;
    queueMicrotask(() => this.emit('message', { data: { type: 'ready' } }));
  }
  addEventListener(type, fn) { (this.listeners[type] ??= new Set()).add(fn); }
  removeEventListener(type, fn) { this.listeners[type]?.delete(fn); }
  emit(type, event) { for (const fn of [...(this.listeners[type] ?? [])]) fn(event); }
  postMessage(message) { this.posted.push(structuredClone(message)); }
  terminate() {}
  /** Answer the next ask the Worker was sent, once it has been sent: as the search would, or with `error`. */
  async answerNext(error = null) {
    await vi.waitFor(() => expect(this.posted.length).toBeGreaterThan(this.answered));
    const { id, start, finish } = this.posted[this.answered++];
    const data = error ? { id, type: 'error', error: serializeError(error) } : { id, type: 'done', out: await workerSearch(start, finish) };
    this.emit('message', { data: structuredClone(data) });
  }
}

describe('asks queued in the scan Worker', () => {
  // One search runs at a time there, and a quote's waiting ask for ends replaced since is dropped.
  const C = [{ lat: 46, lon: -3 }, { lat: 47, lon: -2 }];
  let fake;
  beforeEach(() => {
    resetScanWorker();
    resetAreaJobsForTests();
    fake = null;
    const createWorker = () => (fake = new FakeWorker());
    registerAreaWorker({ usable: () => true, run: (start, finish, options) => runAreaJob(start, finish, { ...options, createWorker }) });
  });

  it('Compute gets the area of its ends though a quote for other ends replaced the ask it waited on', async () => {
    const quoteC = routingAreaFor(...C); // searching
    const quoteA = routingAreaFor(...A); // waiting behind it
    const computedA = areaWithMask(...A); // on the quote's ask for A
    const quoteB = routingAreaFor(...B); // the ends moved: B's ask replaces A's
    await fake.answerNext();
    expect((await quoteC).start).toEqual(C[0]);
    // The quote for A falls back to the route box (downloadQuote.js); Compute's search still runs.
    await expect(quoteA).rejects.toMatchObject({ code: 'area-superseded' });
    await fake.answerNext();
    await fake.answerNext();
    const computed = await computedA;
    expect(computed.start).toEqual(A[0]);
    expect(computed.bbox).toEqual(grown({ minLat: 50, maxLat: 51, minLon: -2, maxLon: -1 }));
    expect((await quoteB).start).toEqual(B[0]);
    expect(fake.posted.map(({ start }) => start)).toEqual([C[0], A[0], B[0]]);
  });

  it('gives Compute the 5 nm cap failure with its code, so the alert offers Draw my route', async () => {
    const computed = areaWithMask(...A);
    const cap = Object.assign(new Error('No open water within 5 nm of the start on the detailed coastline. Mark a start at sea, or use Draw my route.'),
      { name: 'EndTooFarFromWaterError', code: 'end-too-far' });
    await fake.answerNext(cap);
    const error = await computed.catch((e) => e);
    expect(error).toMatchObject({ message: cap.message, code: 'end-too-far' });
    expect(friendlyError(error.message, null, error.code)).toMatchObject({ message: cap.message, drawOnly: true });
    // Not kept: the next ask searches again.
    const again = routingAreaFor(...A);
    await fake.answerNext();
    expect((await again).start).toEqual(A[0]);
  });
});

describe('what crosses from the Worker', () => {
  it('is the area without its land mask, and the mask\'s shape', async () => {
    const { routingArea } = await import('../src/lib/routingAreas.js');
    const summary = areaSummary(await routingArea(...A));
    expect(structuredClone(summary)).toEqual(summary);
    expect(summary).not.toHaveProperty('landMask');
    expect(summary.mask).toEqual({ kind: 'land_cells', lat0: 49, lon0: -3, dlat: 1 / 480, dlon: 1 / 480, nlat: 480, nlon: 480, fineIndexId: 'test-index' });
    expect(summary.maskBbox).toEqual(summary.bbox);
  });
});
