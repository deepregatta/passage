// Runs a departure comparison in a Web Worker, so the page keeps painting,
// shows the count and answers taps while 21 departures are routed and audited.
//
// - The Worker runs the whole action (scanAction.js) on its own copy of the
//   page's pinned forecast runs (pinnedForecast.js): only the draft, a few
//   parameters and the run catalogue go in; the comparison and the routes come
//   back. Tiles never cross: the Worker reads them from the shared cache.
// - Cancel ends the Worker at once (terminate); the next comparison starts a
//   new one. The comparison yields only microtasks, so a "stop" message would
//   be read after it had finished.
// - Where a Worker cannot start (no Worker, a constructor that throws, no
//   "ready" in time) the page runs the same action itself, as it always did,
//   and remembers that for the rest of the visit.
// - A finished comparison can be refined once (runRefineJob). Its inputs stay
//   on the thread that ran it (the Worker, or this page in the fallback) and
//   never cross: the refinement reuses those very objects. They are released by
//   the next comparison, by the end of that Worker (Stop, a crash, leaving the
//   planner during a run) and by the refinement itself.
// - With the fine routing index on, the same Worker searches where a computed
//   route between two ends is routed (runAreaJob, lent to routingAreas.js), so
//   that the download quote and Compute never hold up the page; its result stays
//   there too, for the comparison of those ends.
import { forecastStore } from './forecastStore.js';
import { pinnedCatalogue } from './pinnedForecast.js';
import { runRefineAction, runScanAction } from './scanAction.js';
import { RefineUnavailableError, rebuildError } from './scanMessages.js';
import { registerAreaWorker } from './routingAreas.js';

export const SCAN_FAILED = 'The comparison could not finish. Try again.';
const READY_TIMEOUT_MS = 15_000;

export class ScanCancelledError extends Error {
  code = 'scan-cancelled';
  constructor() {
    super('Comparison stopped.');
    this.name = 'ScanCancelledError';
  }
}

const defaultWorker = () => new Worker(new URL('./scanWorker.js', import.meta.url), { type: 'module' });

/** A job whose Worker ended before it answered: a crash, or terminate (Stop, a new start). */
class WorkerLostError extends Error {
  constructor(cause) {
    super(SCAN_FAILED, { cause });
  }
}
/** The jobs each Worker still owes an answer, by their failure callback: ending the Worker fails them. */
const owed = new Map();

let worker = null;
let ready = null;
let unavailable = false;
let nextId = 1;
// The comparison that can still be refined: {id, worker} when its inputs are in
// that Worker, {id, context} when this page ran it. One at a time. Every change
// goes through setRefinable, which tells subscribers (the planner re-renders).
let refinable = null;
let refinableVersion = 0;
const refinableListeners = new Set();
function setRefinable(next, { force = false } = {}) {
  if (next === refinable && !force) return;
  refinable = next;
  refinableVersion += 1;
  for (const listener of [...refinableListeners]) listener();
}

/** Subscribe to changes of which comparison can be refined (useSyncExternalStore's subscribe). */
export function subscribeRefinable(listener) {
  refinableListeners.add(listener);
  return () => refinableListeners.delete(listener);
}

/** A number that changes whenever which comparison can be refined changes (useSyncExternalStore's snapshot). */
export const refinableSnapshot = () => refinableVersion;

/** Forget the Worker, the fallback decision and any refinable comparison. Tests only. */
export function resetScanWorker() {
  worker?.terminate();
  worker = null;
  ready = null;
  unavailable = false;
  setRefinable(null, { force: true });
}

function discard(w) {
  w.terminate();
  const jobs = owed.get(w);
  owed.delete(w);
  for (const fail of jobs ?? []) fail(new WorkerLostError('the Worker ended'));
  if (refinable?.worker === w) setRefinable(null);
  if (worker === w) {
    worker = null;
    ready = null;
  }
}

/** Whether the comparison `scanId` can still be refined here: its inputs are still held. */
export function refineHeld(scanId) {
  if (scanId == null || refinable?.id !== scanId) return false;
  return refinable.context != null || (refinable.worker != null && refinable.worker === worker);
}

/** The running Worker, a new one, or null where none can start. */
function startWorker(createWorker) {
  if (ready) return ready;
  let w;
  try {
    w = createWorker();
  } catch {
    unavailable = true;
    return Promise.resolve(null);
  }
  worker = w;
  ready = new Promise((resolve) => {
    const done = (value) => {
      clearTimeout(timer);
      w.removeEventListener('message', onMessage);
      w.removeEventListener('error', onFail);
      resolve(value);
    };
    const onMessage = (event) => {
      if (event.data?.type !== 'ready') return;
      // A Worker that fails later, even between jobs, is dropped with whatever it held.
      w.addEventListener('error', () => discard(w));
      done(w);
    };
    const onFail = () => {
      unavailable = true;
      discard(w);
      done(null);
    };
    const timer = setTimeout(onFail, READY_TIMEOUT_MS);
    w.addEventListener('message', onMessage);
    w.addEventListener('error', onFail);
  });
  return ready;
}

const canUseWorker = (store) => !unavailable && globalThis.__deepweatherScanInPage !== true
  && typeof store?.describe === 'function' && typeof store.manifestFor === 'function';

async function runInPage(request, { store, onProgress, signal }) {
  let context = null;
  const out = await runScanAction(request, { store, onProgress, keepContext: (kept) => { context = kept; } });
  if (signal?.aborted) throw new ScanCancelledError();
  const id = nextId++;
  if (context) setRefinable({ id, context });
  return { ...out, scanId: id };
}

/** Post one job to the Worker and settle with its answer; Cancel ends the Worker. */
function postJob(w, message, { onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const { id } = message;
    const cleanup = () => {
      w.removeEventListener('message', onMessage);
      w.removeEventListener('error', onCrash);
      w.removeEventListener('messageerror', onCrash);
      signal?.removeEventListener('abort', onAbort);
      owed.get(w)?.delete(onGone);
    };
    // The Worker was ended for another job's sake (Stop) or by a new start.
    const onGone = (error) => {
      cleanup();
      reject(error);
    };
    const onMessage = ({ data }) => {
      if (data?.id !== id) return;
      if (data.type === 'progress') onProgress(data.step);
      else if (data.type === 'done') { cleanup(); resolve(data.out); }
      else if (data.type === 'error') { cleanup(); reject(rebuildError(data.error)); }
    };
    const onCrash = (event) => {
      cleanup();
      discard(w);
      reject(new WorkerLostError(event?.message ?? event));
    };
    const onAbort = () => {
      cleanup();
      discard(w);
      reject(new ScanCancelledError());
    };
    w.addEventListener('message', onMessage);
    w.addEventListener('error', onCrash);
    w.addEventListener('messageerror', onCrash);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (!owed.has(w)) owed.set(w, new Set());
    owed.get(w).add(onGone);
    w.postMessage(message);
  });
}

/**
 * Run one comparison (see runScanAction for `request` and the result).
 * Rejects with ScanCancelledError when `signal` aborts.
 * @param {Parameters<typeof runScanAction>[0]} request
 * @param {{ store?: any, onProgress?: (step: string) => void, signal?: AbortSignal, createWorker?: () => Worker }} [options]
 * @returns {ReturnType<typeof runScanAction>}
 */
export async function runScanJob(request, { store = forecastStore(), onProgress = () => {}, signal, createWorker } = {}) {
  // A new comparison replaces the one that could be refined, whatever happens to it.
  setRefinable(null);
  if (signal?.aborted) throw new ScanCancelledError();
  const make = createWorker ?? (typeof Worker === 'function' ? defaultWorker : null);
  const w = make && canUseWorker(store) ? await startWorker(make) : null;
  if (signal?.aborted) throw new ScanCancelledError();
  if (!w) return runInPage(request, { store, onProgress, signal });
  // Pinned here, on the page's store, inside the caller's withFreshForecast: the Worker gets these runs and no others.
  await store.init();
  if (signal?.aborted) throw new ScanCancelledError();
  const catalogue = pinnedCatalogue(store);
  const id = nextId++;
  const out = await postJob(w, { type: 'scan', id, request, catalogue, nowMs: Date.now() }, { onProgress, signal });
  // The Worker keeps this comparison's inputs for one refinement, while it lives.
  if (worker === w) setRefinable({ id, worker: w });
  return { ...out, scanId: id };
}

/**
 * Release the inputs held for refining the comparison `scanId`, when it can no
 * longer be refined (it was dropped, the planner was left, its forecast was
 * replaced). They are the comparison's whole working set: its pinned store with
 * decoded tiles, routing grids, current grid and records. A Worker is told to drop
 * them; nothing happens for another comparison's id.
 * @param {number | null | undefined} scanId
 */
export function releaseRefinable(scanId) {
  if (scanId == null || refinable?.id !== scanId) return;
  const held = refinable;
  setRefinable(null);
  if (held.worker && held.worker === worker) held.worker.postMessage({ type: 'release', scanId });
}

/**
 * Refine the comparison `scanId` once, on the very inputs it ran with (see
 * runRefineAction for the result). Rejects with RefineUnavailableError when those
 * inputs are no longer held, without starting anything, and with
 * ScanCancelledError when `signal` aborts (which ends the Worker, and with it the
 * inputs). The caller checks first that the forecast runs and limits are still
 * the comparison's: a refinement never reads anything new, so it would refine an
 * outdated comparison.
 * @param {number} scanId  the `scanId` runScanJob resolved with
 * @param {{ onProgress?: (step: string) => void, signal?: AbortSignal }} [options]
 * @returns {ReturnType<typeof runRefineAction>}
 */
export async function runRefineJob(scanId, { onProgress = () => {}, signal } = {}) {
  if (signal?.aborted) throw new ScanCancelledError();
  if (!refineHeld(scanId)) throw new RefineUnavailableError();
  const held = refinable;
  setRefinable(null); // one refinement per comparison, whatever its outcome
  if (held.context) {
    const out = await runRefineAction(held.context, { onProgress });
    if (signal?.aborted) throw new ScanCancelledError();
    return out;
  }
  return postJob(held.worker, { type: 'refine', id: nextId++, scanId }, { onProgress, signal });
}

/** An area request a newer one replaced before it started: it was for ends no longer marked. */
export class AreaSupersededError extends Error {
  code = 'area-superseded';
  constructor() {
    super('A newer pair of ends replaced this one.');
    this.name = 'AreaSupersededError';
  }
}

// One area search at a time in the Worker; a search cannot be stopped once begun (it runs to its
// end, and is kept for its ends). Of the quotes' asks waiting behind it only the newest is kept: one
// for ends replaced while it waited never starts. An ask Compute needs is never dropped, and runs
// first: Compute cannot do without the area of the ends it was pressed for.
let areaRunning = false;
let areaWaiting = null;
const areaNeeded = [];

/**
 * Search the area between two ends (routingAreas.js routingArea) in the scan Worker. Resolves with
 * its areaSummary, or with null when no Worker can answer (none can start, it crashed or was ended):
 * the caller then searches on the page. Rejects with the search's own error (as rebuilt from the
 * Worker), or, for an ask not `needed`, with AreaSupersededError when a newer one replaced it
 * before it started.
 * @param {{ lat: number, lon: number }} start
 * @param {{ lat: number, lon: number }} finish
 * @param {{ createWorker?: () => Worker, needed?: boolean }} [options]
 * @returns {Promise<object | null>}
 */
export function runAreaJob(start, finish, { createWorker, needed = false } = {}) {
  return new Promise((resolve, reject) => {
    const job = { start, finish, createWorker, resolve, reject };
    if (needed) {
      areaNeeded.push(job);
    } else {
      areaWaiting?.reject(new AreaSupersededError());
      areaWaiting = job;
    }
    void nextAreaJob();
  });
}

async function nextAreaJob() {
  if (areaRunning || (!areaNeeded.length && !areaWaiting)) return;
  let job = areaNeeded.shift();
  if (!job) {
    job = areaWaiting;
    areaWaiting = null;
  }
  areaRunning = true;
  try {
    job.resolve(await areaInWorker(job));
  } catch (error) {
    job.reject(error);
  } finally {
    areaRunning = false;
    void nextAreaJob();
  }
}

async function areaInWorker({ start, finish, createWorker }) {
  const make = createWorker ?? (typeof Worker === 'function' ? defaultWorker : null);
  const w = make && !unavailable ? await startWorker(make) : null;
  if (!w) return null;
  try {
    return await postJob(w, { type: 'area', id: nextId++, start, finish }, { onProgress: () => {} });
  } catch (error) {
    if (error instanceof WorkerLostError) return null;
    throw error;
  }
}

/** Whether the area search can be lent a Worker now (the page's own fallback rules for the scan). */
export const areaWorkerUsable = () => !unavailable && globalThis.__deepweatherScanInPage !== true && typeof Worker === 'function';

registerAreaWorker({ usable: areaWorkerUsable, run: (start, finish, options) => runAreaJob(start, finish, options) });

/** Forget a waiting area ask and the running one's turn (tests). */
export function resetAreaJobsForTests() {
  areaWaiting = null;
  areaNeeded.length = 0;
  areaRunning = false;
}
