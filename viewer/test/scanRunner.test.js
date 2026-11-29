// The page side of the scan Worker: start, progress, result, cancel, fallback.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forecastRunGone, ForecastRunGoneError } from '@deepweather/engine';
import { runRefineAction, runScanAction } from '../src/lib/scanAction.js';
import {
  AreaSupersededError, areaWorkerUsable, refinableSnapshot, refineHeld, releaseRefinable, resetAreaJobsForTests, resetScanWorker, runAreaJob, runRefineJob, runScanJob,
  SCAN_FAILED, ScanCancelledError, subscribeRefinable,
} from '../src/lib/scanRunner.js';
import { RefineUnavailableError, serializeError } from '../src/lib/scanMessages.js';

vi.mock('../src/lib/forecastStore.js', () => ({ forecastStore: () => null }));
vi.mock('../src/lib/scanAction.js', () => ({ runScanAction: vi.fn(), runRefineAction: vi.fn() }));

/** A Worker double: records what the page posts and lets the test answer. */
class FakeWorker {
  static instances = [];
  constructor({ ready = true } = {}) {
    this.listeners = {};
    this.posted = [];
    this.terminated = false;
    FakeWorker.instances.push(this);
    if (ready) queueMicrotask(() => this.emit('message', { data: { type: 'ready' } }));
  }
  addEventListener(type, fn) { (this.listeners[type] ??= new Set()).add(fn); }
  removeEventListener(type, fn) { this.listeners[type]?.delete(fn); }
  emit(type, event) { for (const fn of [...(this.listeners[type] ?? [])]) fn(event); }
  postMessage(message) { this.posted.push(structuredClone(message)); }
  terminate() { this.terminated = true; }
  reply(data) { this.emit('message', { data: structuredClone({ id: this.posted.at(-1).id, ...data }) }); }
}

const store = () => ({
  init: vi.fn(async () => {}),
  describe: () => ({ weather: { layer: 'weather', run_id: 'w1', cycle: 'c', published_at: 'p' } }),
  manifestFor: () => ({ run_id: 'w1', layer: 'weather' }),
  regionalLayerIds: () => [],
});
const REQUEST = { draft: { route: {} }, departureUtc: '2026-07-20T00:00:00Z', mode: 'compute' };
const OUT = { scan: { candidates: [], best_index: null, skipped: [] }, routes: {}, notes: [], currents: null, rerouted: true, requested: 21 };
const posted = async (worker) => vi.waitFor(() => expect(worker.posted).toHaveLength(1));

beforeEach(() => {
  FakeWorker.instances = [];
  resetScanWorker();
  resetAreaJobsForTests();
  runScanAction.mockReset().mockResolvedValue({ inPage: true });
  runRefineAction.mockReset().mockResolvedValue({ refinedInPage: true });
});
afterEach(() => {
  delete globalThis.__deepweatherScanInPage;
  vi.useRealTimers();
});

describe('runScanJob', () => {
  it('sends the request with the page\'s pinned runs and clock, forwards progress and resolves with the result', async () => {
    const pageStore = store();
    const progress = [];
    const job = runScanJob(REQUEST, { store: pageStore, createWorker: () => new FakeWorker(), onProgress: (s) => progress.push(s) });
    const [worker] = FakeWorker.instances;
    await posted(worker);
    expect(pageStore.init).toHaveBeenCalled();
    expect(worker.posted[0]).toMatchObject({ type: 'scan', request: REQUEST, catalogue: { runs: pageStore.describe(), regionalLayers: [] } });
    expect(Math.abs(worker.posted[0].nowMs - Date.now())).toBeLessThan(1000);
    worker.reply({ type: 'progress', step: 'routing departures 3/21' });
    worker.reply({ type: 'progress', step: 'scanning departures 5/21' });
    worker.reply({ type: 'done', out: OUT });
    await expect(job).resolves.toEqual({ ...OUT, scanId: expect.any(Number) });
    expect(progress).toEqual(['routing departures 3/21', 'scanning departures 5/21']);
    expect(runScanAction).not.toHaveBeenCalled();
    // the Worker stays for the next comparison
    const second = runScanJob(REQUEST, { store: store(), createWorker: () => new FakeWorker() });
    await vi.waitFor(() => expect(worker.posted).toHaveLength(2));
    worker.reply({ type: 'done', out: OUT });
    await second;
    expect(FakeWorker.instances).toHaveLength(1);
  });

  it('cancels at once by ending the Worker; the next comparison starts a new one', async () => {
    const controller = new AbortController();
    const job = runScanJob(REQUEST, { store: store(), createWorker: () => new FakeWorker(), signal: controller.signal });
    const [first] = FakeWorker.instances;
    await posted(first);
    controller.abort();
    await expect(job).rejects.toBeInstanceOf(ScanCancelledError);
    expect(first.terminated).toBe(true);
    // a late answer from the ended Worker is ignored
    first.reply({ type: 'done', out: OUT });
    const next = runScanJob(REQUEST, { store: store(), createWorker: () => new FakeWorker() });
    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
    const second = FakeWorker.instances[1];
    await posted(second);
    second.reply({ type: 'done', out: OUT });
    await expect(next).resolves.toEqual({ ...OUT, scanId: expect.any(Number) });
  });

  it('does not start when already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runScanJob(REQUEST, { store: store(), createWorker: () => new FakeWorker(), signal: controller.signal }))
      .rejects.toBeInstanceOf(ScanCancelledError);
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it('rebuilds a deleted-run failure so the page can refresh and retry', async () => {
    const job = runScanJob(REQUEST, { store: store(), createWorker: () => new FakeWorker() });
    const [worker] = FakeWorker.instances;
    await posted(worker);
    worker.reply({ type: 'error', error: serializeError(new ForecastRunGoneError('weather', 'w1')) });
    const error = await job.catch((e) => e);
    expect(forecastRunGone(error)).toMatchObject({ layer: 'weather', runId: 'w1' });
  });

  it('fails plainly, and drops the Worker, when the Worker itself crashes', async () => {
    const job = runScanJob(REQUEST, { store: store(), createWorker: () => new FakeWorker() });
    const [worker] = FakeWorker.instances;
    await posted(worker);
    worker.emit('error', { message: 'out of memory' });
    await expect(job).rejects.toThrow(SCAN_FAILED);
    expect(worker.terminated).toBe(true);
  });
});

describe('fallback: the page runs the comparison itself', () => {
  it.each([
    ['no Worker can be built', () => { throw new Error('module workers unsupported'); }],
    ['the Worker fails to load', () => {
      const worker = new FakeWorker({ ready: false });
      queueMicrotask(() => worker.emit('error', { message: 'syntax error' }));
      return worker;
    }],
  ])('when %s, and remembers it for the visit', async (_, createWorker) => {
    const progress = vi.fn();
    const pageStore = store();
    await expect(runScanJob(REQUEST, { store: pageStore, createWorker, onProgress: progress })).resolves.toEqual({ inPage: true, scanId: expect.any(Number) });
    expect(runScanAction).toHaveBeenCalledWith(REQUEST, { store: pageStore, onProgress: progress, keepContext: expect.any(Function) });
    const built = FakeWorker.instances.length;
    await runScanJob(REQUEST, { store: pageStore, createWorker: () => new FakeWorker() });
    expect(FakeWorker.instances).toHaveLength(built);
    expect(runScanAction).toHaveBeenCalledTimes(2);
  });

  it('when the Worker never says it is ready', async () => {
    vi.useFakeTimers();
    const job = runScanJob(REQUEST, { store: store(), createWorker: () => new FakeWorker({ ready: false }) });
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(job).resolves.toEqual({ inPage: true, scanId: expect.any(Number) });
    expect(FakeWorker.instances[0].terminated).toBe(true);
  });

  it('when the test hook or a store without pinned runs asks for it', async () => {
    globalThis.__deepweatherScanInPage = true;
    await runScanJob(REQUEST, { store: store(), createWorker: () => new FakeWorker() });
    delete globalThis.__deepweatherScanInPage;
    await runScanJob(REQUEST, { store: {}, createWorker: () => new FakeWorker() });
    expect(FakeWorker.instances).toHaveLength(0);
    expect(runScanAction).toHaveBeenCalledTimes(2);
  });

  it('drops an in-page result that was cancelled while it ran', async () => {
    const controller = new AbortController();
    runScanAction.mockImplementation(async () => { controller.abort(); return { inPage: true }; });
    await expect(runScanJob(REQUEST, { store: {}, signal: controller.signal })).rejects.toBeInstanceOf(ScanCancelledError);
  });
});

describe('runRefineJob: one refinement of a comparison, where its inputs are held', () => {
  const REFINED = { scan: { candidates: [], best_index: null, skipped: [] }, routes: {}, notes: [], currents: null, added: [], around: [], requested: 0 };
  /** A finished comparison in a Worker: the Worker and the id it resolved with. */
  async function scanned() {
    const job = runScanJob(REQUEST, { store: store(), createWorker: () => new FakeWorker() });
    const worker = FakeWorker.instances.at(-1);
    await vi.waitFor(() => expect(worker.posted.length).toBeGreaterThan(0));
    worker.reply({ type: 'done', out: OUT });
    const { scanId } = await job;
    return { worker, scanId };
  }

  it('asks the Worker that ran the comparison, forwards progress, and allows it once', async () => {
    const { worker, scanId } = await scanned();
    expect(refineHeld(scanId)).toBe(true);
    const progress = [];
    const job = runRefineJob(scanId, { onProgress: (step) => progress.push(step) });
    await vi.waitFor(() => expect(worker.posted).toHaveLength(2));
    expect(worker.posted[1]).toEqual({ type: 'refine', id: expect.any(Number), scanId });
    expect(refineHeld(scanId)).toBe(false); // one refinement, whatever its outcome
    worker.reply({ type: 'progress', step: 'scanning departures 2/4' });
    worker.reply({ type: 'done', out: REFINED });
    await expect(job).resolves.toEqual(REFINED);
    expect(progress).toEqual(['scanning departures 2/4']);
    await expect(runRefineJob(scanId)).rejects.toBeInstanceOf(RefineUnavailableError);
    expect(worker.posted).toHaveLength(2); // nothing posted for a refinement it cannot run
  });

  it('stops by ending the Worker, which releases the comparison\'s inputs', async () => {
    const { worker, scanId } = await scanned();
    const controller = new AbortController();
    const job = runRefineJob(scanId, { signal: controller.signal });
    await vi.waitFor(() => expect(worker.posted).toHaveLength(2));
    controller.abort();
    await expect(job).rejects.toBeInstanceOf(ScanCancelledError);
    expect(worker.terminated).toBe(true);
    await expect(runRefineJob(scanId)).rejects.toBeInstanceOf(RefineUnavailableError);
  });

  it('is unavailable, without posting, once a newer comparison has started', async () => {
    const first = await scanned();
    const next = runScanJob(REQUEST, { store: store(), createWorker: () => new FakeWorker() });
    expect(refineHeld(first.scanId)).toBe(false);
    await vi.waitFor(() => expect(first.worker.posted).toHaveLength(2));
    first.worker.reply({ type: 'done', out: OUT });
    const { scanId } = await next;
    expect(refineHeld(scanId)).toBe(true);
    await expect(runRefineJob(first.scanId)).rejects.toBeInstanceOf(RefineUnavailableError);
    expect(first.worker.posted).toHaveLength(2);
  });

  it('notices a Worker that fails between jobs: it is ended, its inputs released and subscribers told at once', async () => {
    const { worker, scanId } = await scanned();
    const told = vi.fn();
    const unsubscribe = subscribeRefinable(told);
    const version = refinableSnapshot();
    worker.emit('error', { message: 'gone' }); // no job is running
    expect(worker.terminated).toBe(true);
    expect(refineHeld(scanId)).toBe(false);
    expect(told).toHaveBeenCalledTimes(1);
    expect(refinableSnapshot()).not.toBe(version);
    unsubscribe();
    await expect(runRefineJob(scanId)).rejects.toBeInstanceOf(RefineUnavailableError);
    expect(worker.posted).toHaveLength(1);
  });

  it('releases a comparison\'s inputs on request: the Worker is told to drop them, the page drops its own', async () => {
    const { worker, scanId } = await scanned();
    releaseRefinable(scanId + 100); // another comparison: nothing happens
    expect(refineHeld(scanId)).toBe(true);
    expect(worker.posted).toHaveLength(1);
    const told = vi.fn();
    subscribeRefinable(told);
    releaseRefinable(scanId);
    expect(refineHeld(scanId)).toBe(false);
    expect(told).toHaveBeenCalledTimes(1);
    expect(worker.posted.at(-1)).toEqual({ type: 'release', scanId });
    expect(worker.terminated).toBe(false); // the Worker stays for the next comparison
    releaseRefinable(scanId); // twice: nothing more
    expect(worker.posted).toHaveLength(2);
    // in the page: the kept context is dropped
    runScanAction.mockImplementation(async (_request, { keepContext }) => { keepContext({ kept: true }); return { inPage: true }; });
    const inPage = await runScanJob(REQUEST, { store: {} });
    expect(refineHeld(inPage.scanId)).toBe(true);
    releaseRefinable(inPage.scanId);
    expect(refineHeld(inPage.scanId)).toBe(false);
    await expect(runRefineJob(inPage.scanId)).rejects.toBeInstanceOf(RefineUnavailableError);
    expect(runRefineAction).not.toHaveBeenCalled();
  });

  it('rebuilds the Worker\'s "unavailable" answer', async () => {
    const { worker, scanId } = await scanned();
    const job = runRefineJob(scanId);
    await vi.waitFor(() => expect(worker.posted).toHaveLength(2));
    worker.reply({ type: 'error', error: serializeError(new RefineUnavailableError()) });
    await expect(job).rejects.toBeInstanceOf(RefineUnavailableError);
  });

  it('refines in the page, on the context the page kept, where the comparison ran in the page', async () => {
    const context = { kept: true };
    runScanAction.mockImplementation(async (_request, { keepContext }) => { keepContext(context); return { inPage: true }; });
    const { scanId } = await runScanJob(REQUEST, { store: {} });
    expect(refineHeld(scanId)).toBe(true);
    const onProgress = vi.fn();
    await expect(runRefineJob(scanId, { onProgress })).resolves.toEqual({ refinedInPage: true });
    expect(runRefineAction).toHaveBeenCalledWith(context, { onProgress });
    await expect(runRefineJob(scanId)).rejects.toBeInstanceOf(RefineUnavailableError);
    expect(runRefineAction).toHaveBeenCalledTimes(1);
  });
});

describe('runAreaJob: the area search in the scan Worker', () => {
  const START = { lat: 50, lon: -2 };
  const FINISH = { lat: 49, lon: -3 };
  const SUMMARY = { bbox: { minLat: 48, maxLat: 51, minLon: -4, maxLon: -1 }, maxHours: 60, start: START, finish: FINISH };
  const fake = () => new FakeWorker();
  const areaPosts = (worker) => worker.posted.filter((m) => m.type === 'area');

  it('asks the Worker for these ends and resolves with what it found', async () => {
    const job = runAreaJob(START, FINISH, { createWorker: fake });
    const [worker] = FakeWorker.instances;
    await posted(worker);
    expect(worker.posted[0]).toMatchObject({ type: 'area', start: START, finish: FINISH });
    worker.reply({ type: 'done', out: SUMMARY });
    await expect(job).resolves.toEqual(SUMMARY);
  });

  it('runs one search at a time, and drops an ask replaced while it waited without starting it', async () => {
    const first = runAreaJob(START, FINISH, { createWorker: fake });
    const [worker] = FakeWorker.instances;
    await posted(worker);
    const replaced = runAreaJob({ lat: 1, lon: 1 }, { lat: 2, lon: 2 }, { createWorker: fake });
    const newest = runAreaJob({ lat: 3, lon: 3 }, { lat: 4, lon: 4 }, { createWorker: fake });
    await expect(replaced).rejects.toBeInstanceOf(AreaSupersededError);
    expect(areaPosts(worker)).toHaveLength(1);
    const firstId = worker.posted[0].id;
    worker.reply({ type: 'done', out: SUMMARY });
    await expect(first).resolves.toEqual(SUMMARY);
    await vi.waitFor(() => expect(areaPosts(worker)).toHaveLength(2));
    expect(areaPosts(worker)[1]).toMatchObject({ start: { lat: 3, lon: 3 }, finish: { lat: 4, lon: 4 } });
    // A second answer under the first ask's id is not the newest ask's.
    worker.emit('message', { data: { type: 'done', id: firstId, out: { stale: true } } });
    worker.reply({ type: 'done', out: { ...SUMMARY, start: { lat: 3, lon: 3 } } });
    await expect(newest).resolves.toMatchObject({ start: { lat: 3, lon: 3 } });
  });

  it('never drops an ask Compute needs, and runs it before a quote\'s', async () => {
    const running = runAreaJob(START, FINISH, { createWorker: fake });
    const [worker] = FakeWorker.instances;
    await posted(worker);
    const needed = runAreaJob({ lat: 1, lon: 1 }, { lat: 2, lon: 2 }, { createWorker: fake, needed: true });
    const quoted = runAreaJob({ lat: 3, lon: 3 }, { lat: 4, lon: 4 }, { createWorker: fake });
    const newest = runAreaJob({ lat: 5, lon: 5 }, { lat: 6, lon: 6 }, { createWorker: fake });
    await expect(quoted).rejects.toBeInstanceOf(AreaSupersededError);
    worker.reply({ type: 'done', out: SUMMARY });
    await expect(running).resolves.toEqual(SUMMARY);
    await vi.waitFor(() => expect(areaPosts(worker)).toHaveLength(2));
    worker.reply({ type: 'done', out: { ...SUMMARY, start: { lat: 1, lon: 1 } } });
    await expect(needed).resolves.toMatchObject({ start: { lat: 1, lon: 1 } });
    await vi.waitFor(() => expect(areaPosts(worker)).toHaveLength(3));
    worker.reply({ type: 'done', out: { ...SUMMARY, start: { lat: 5, lon: 5 } } });
    await expect(newest).resolves.toMatchObject({ start: { lat: 5, lon: 5 } });
    expect(areaPosts(worker).map(({ start }) => start.lat)).toEqual([50, 1, 5]);
  });

  it('is answered after a comparison running in the same Worker, which it leaves alone', async () => {
    const scan = runScanJob(REQUEST, { store: store(), createWorker: fake });
    const [worker] = FakeWorker.instances;
    await posted(worker);
    const scanId = worker.posted[0].id;
    const area = runAreaJob(START, FINISH, { createWorker: fake });
    await vi.waitFor(() => expect(areaPosts(worker)).toHaveLength(1));
    expect(FakeWorker.instances).toHaveLength(1);
    worker.emit('message', { data: { type: 'done', id: scanId, out: OUT } });
    await expect(scan).resolves.toMatchObject({ scan: OUT.scan });
    worker.reply({ type: 'done', out: SUMMARY });
    await expect(area).resolves.toEqual(SUMMARY);
    expect(worker.terminated).toBe(false);
  });

  it('resolves with null when the Worker never says it is ready, and lends none for the rest of the visit', async () => {
    vi.useFakeTimers();
    const job = runAreaJob(START, FINISH, { createWorker: () => new FakeWorker({ ready: false }) });
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(job).resolves.toBeNull();
    expect(FakeWorker.instances[0].terminated).toBe(true);
    expect(areaWorkerUsable()).toBe(false);
  });

  it('gives way when a comparison is stopped: the Worker ends and the page searches itself', async () => {
    const controller = new AbortController();
    const scan = runScanJob(REQUEST, { store: store(), createWorker: fake, signal: controller.signal });
    const [worker] = FakeWorker.instances;
    await posted(worker);
    const area = runAreaJob(START, FINISH, { createWorker: fake });
    await vi.waitFor(() => expect(areaPosts(worker)).toHaveLength(1));
    controller.abort();
    await expect(scan).rejects.toBeInstanceOf(ScanCancelledError);
    await expect(area).resolves.toBeNull();
    expect(worker.terminated).toBe(true);
  });

  it('resolves with null, for the page to search, when the Worker crashes or none can start', async () => {
    const crashed = runAreaJob(START, FINISH, { createWorker: fake });
    const [worker] = FakeWorker.instances;
    await posted(worker);
    worker.emit('error', { message: 'out of memory' });
    await expect(crashed).resolves.toBeNull();
    resetScanWorker();
    await expect(runAreaJob(START, FINISH, { createWorker: () => { throw new Error('module workers unsupported'); } })).resolves.toBeNull();
  });

  it('fails with the search\'s own error, as the page would have', async () => {
    const job = runAreaJob(START, FINISH, { createWorker: fake });
    const [worker] = FakeWorker.instances;
    await posted(worker);
    const cap = Object.assign(new Error('No open water within 5 nm of the start on the detailed coastline. Mark a start at sea, or use Draw my route.'),
      { name: 'EndTooFarFromWaterError', code: 'end-too-far' });
    worker.reply({ type: 'error', error: serializeError(cap) });
    const error = await job.catch((e) => e);
    expect(error).toMatchObject({ message: cap.message, code: 'end-too-far' });
    expect(worker.terminated).toBe(false);
  });
});
