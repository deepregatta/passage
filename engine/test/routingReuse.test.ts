// What the router and the window search keep with a land mask (edge land checks, sea blocks) and
// read faster (a row's sea cells in runs) must give exactly what they give worked out afresh:
// a departure comparison routes many departures on one mask, and the planner's window search
// reads windows of tens of millions of fine cells.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { routeBbox } from '../src/fetch/liveGrids.js';
import type { RegionGrid } from '../src/grids.js';
import { computeRoute, type RoutingRequest } from '../src/routing/isochrone.js';
import { decodeLandIndexTile, parseLandIndexManifest } from '../src/routing/landIndex.js';
import {
  landAtOf, seaJoinsPoints, seaRunsInRow, seaWay, seaWayInWindow, type LandCellMask, type RoutingLandMask,
} from '../src/routing/landmask.js';
import { snapEndsToSea, windowLandMask, type PackedLandMaskMetadata } from '../src/routing/landmaskPack.js';
import { routingLandMask } from '../src/routing/fineLandMask.js';
import { grownRouteBbox } from '../src/routing/routingWindow.js';
import { polarFromRelease } from '../src/routing/deepPolars.js';
import { INVENTED_POLAR_ENTRY } from '../scripts/perf/scenarios.js';

type P = { lat: number; lon: number };
const HERE = dirname(fileURLToPath(import.meta.url));
const LAND = join(HERE, '..', '..', 'viewer', 'public', 'data', 'land');
const NWEU = join(LAND, 'nweu-20260825T07Z');
const coarse = {
  bytes: new Uint8Array(gunzipSync(readFileSync(join(LAND, 'global-005.bin.gz')))),
  metadata: JSON.parse(readFileSync(join(LAND, 'global-005.json'), 'utf8')) as PackedLandMaskMetadata,
};
const manifest = parseLandIndexManifest(JSON.parse(readFileSync(join(NWEU, 'manifest.json'), 'utf8')));
const fine = {
  manifest,
  tiles: Object.fromEntries(manifest.coverage.tiles.map((id) =>
    [id, decodeLandIndexTile(new Uint8Array(gunzipSync(readFileSync(join(NWEU, `${id}.bin.gz`)))))])),
};
// The bench's invented cruiser, computed from a formula: no polar data enters this repository.
const POLAR = polarFromRelease(INVENTED_POLAR_ENTRY);
const T0 = Date.parse('2026-07-20T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** A field over `bbox` turning `turn`° an hour and varying across it: on whole degrees round it, or `exact`ly on it. */
function field(kind: RegionGrid['kind'], bbox: ReturnType<typeof routeBbox>, fromDeg: number, kt: number, turn: number, exact = false): RegionGrid {
  const hours = 60;
  const lat0 = exact ? bbox.minLat : Math.floor(bbox.minLat) - 1;
  const lon0 = exact ? bbox.minLon : Math.floor(bbox.minLon) - 1;
  const nlat = Math.ceil((bbox.maxLat + (exact ? 0 : 1) - lat0) / 0.25) + 1;
  const nlon = Math.ceil((bbox.maxLon + (exact ? 0 : 1) - lon0) / 0.25) + 1;
  const u: number[] = [];
  const v: number[] = [];
  for (let h = 0; h < hours; h++) {
    for (let i = 0; i < nlat; i++) {
      for (let j = 0; j < nlon; j++) {
        const d = ((fromDeg + turn * h + 3 * i - 2 * j) * Math.PI) / 180;
        const s = kt * (1 + 0.15 * Math.sin(h / 7 + j / 5));
        u.push(Math.round(-s * Math.sin(d) * 100) / 100);
        v.push(Math.round(-s * Math.cos(d) * 100) / 100);
      }
    }
  }
  return {
    schema_version: 1, kind, run_id: `synthetic-${kind}`, generated_at: iso(T0), lat0, lon0, dlat: 0.25, dlon: 0.25, nlat, nlon,
    time_axis: Array.from({ length: hours }, (_, h) => iso(T0 + h * 3600_000)), u_kt: u, v_kt: v, source: { mode: 'synthetic' },
  };
}

const strip = (x: unknown) => JSON.stringify(x, (key, value) => (key === 'computed_at' ? undefined : value));
const outcome = (request: RoutingRequest) => {
  try {
    return strip(computeRoute(request));
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
};

describe('departures routed on one land mask', () => {
  // Cowes to Cherbourg on the fine index (the end patches round Cowes) and Plymouth to Ouessant on the
  // outline; two wind grids, one beyond the mask and one inside it, so two graphs on the one mask
  // (the graph spans the wind's coverage within the mask), taken in turn.
  it.each([
    ['the fine index', { lat: 50.766, lon: -1.298 }, { lat: 49.645, lon: -1.62 }, (b: ReturnType<typeof routeBbox>) => routingLandMask(coarse, fine, b)],
    ['the outline', { lat: 50.33, lon: -4.14 }, { lat: 48.45, lon: -5.25 }, (b: ReturnType<typeof routeBbox>) => windowLandMask(coarse.bytes, coarse.metadata, b)],
  ])('route on %s exactly as each would on a mask of its own', (_, from: P, to: P, maskFor) => {
    const bbox = routeBbox(from, to);
    const shared = maskFor(bbox);
    const { start, finish } = snapEndsToSea(shared, from, to);
    const inside = grownRouteBbox(bbox, -0.1);
    const winds = [field('wind10m', bbox, 250, 12, 4), field('wind10m', inside, 20, 9, -3, true)];
    const current = field('surface_current', bbox, 340, 0.8, 9);
    const requests: RoutingRequest[] = [0, 1, 2, 3].map((k) => ({
      start: start!, finish: finish!, departureUtc: iso(T0 + k * 6 * 3600_000), polar: POLAR, polarScaling: 0.9 + 0.05 * k,
      windGrid: winds[k % 2]!, ...(k >= 2 ? { currentGrid: current } : {}), landMask: shared, maxHours: 48,
    }));
    const onShared = requests.map(outcome);
    const alone = requests.map((request) => outcome({ ...request, landMask: maskFor(bbox) }));
    expect(onShared).toEqual(alone);
    expect(onShared.filter((r) => r.startsWith('{')).length).toBeGreaterThan(1);
  });
});

/** The same cells as `mask`, read only through landAt: no row runs, nothing kept with `mask`. */
const cellByCell = (mask: RoutingLandMask): LandCellMask => {
  const landAt = landAtOf(mask);
  return { kind: 'land_cells', lat0: mask.lat0, lon0: mask.lon0, dlat: mask.dlat, dlon: mask.dlon, nlat: mask.nlat, nlon: mask.nlon,
    landAt, fine_index_id: mask.kind === 'land_cells' ? mask.fine_index_id : null };
};

describe('a fine window read row by row', () => {
  // Across the 0° and 50°N tile edges; past the index's east edge (10°E) in Kiel Bay and its north
  // edge (60°N) in the Oslofjord, where the outline's cells answer.
  it.each([
    [{ minLat: 49.7, maxLat: 50.3, minLon: -0.4, maxLon: 0.35 }],
    [{ minLat: 54.2, maxLat: 54.8, minLon: 9.7, maxLon: 10.6 }],
    [{ minLat: 59.6, maxLat: 60.4, minLon: 9.6, maxLon: 10.5 }],
  ])('gives each row\'s sea cells in runs, and each block\'s land, exactly as landAt reads them (%o)', (box) => {
    const mask = routingLandMask(coarse, fine, box) as LandCellMask;
    expect(mask.kind).toBe('land_cells');
    for (let i = 0; i < mask.nlat; i++) {
      const sea = new Uint8Array(mask.nlon);
      let last = -1;
      seaRunsInRow(mask, i, (j0, j1) => {
        expect(j0).toBeGreaterThan(last);
        expect(j1).toBeGreaterThanOrEqual(j0);
        sea.fill(1, j0, j1 + 1);
        last = j1;
      });
      for (let j = 0; j < mask.nlon; j++) if ((sea[j] === 1) === mask.landAt(i, j)) throw new Error(`row ${i}, column ${j}`);
    }
    // And each 8 x 8 block's land summary (the land check's quick rejection) as its cells say.
    const { size, anyLandAt } = mask.blocks!;
    for (let bi = 0; bi * size < mask.nlat; bi++) {
      for (let bj = 0; bj * size < mask.nlon; bj++) {
        let land = false;
        for (let i = bi * size; i < Math.min(mask.nlat, (bi + 1) * size); i++) {
          for (let j = bj * size; j < Math.min(mask.nlon, (bj + 1) * size); j++) land ||= mask.landAt(i, j);
        }
        if (anyLandAt(bi, bj) !== land) throw new Error(`block ${bi}, ${bj}`);
      }
    }
  });
});

describe('the window search on a window of millions of fine cells', () => {
  // Barcelona's route box grown by 1°: about 28 million cells (judged by fills over blocks).
  const barcelona = { lat: 41.3, lon: 2.3 };
  const lisbon = { lat: 38.6, lon: -9.4 };
  const box = grownRouteBbox(routeBbox(barcelona, lisbon), 1);
  const mask = routingLandMask(coarse, fine, box);
  const ends: Array<[P, P]> = [
    [{ lat: 41.3, lon: 2.3 }, { lat: 38.6, lon: -9.4 }], // the far ends: water off the window's edge
    [{ lat: 41.3, lon: 2.3 }, { lat: 40.5, lon: 1.2 }], // along one coast
    [{ lat: 41.3, lon: 2.3 }, { lat: 39.5, lon: 3.0 }], // to Mallorca's waters
    [{ lat: 37.0, lon: -2.0 }, { lat: 38.6, lon: -9.4 }],
  ];
  it('says what the same cells read one by one say, and finds the same way by sea', () => {
    expect(mask.nlat * mask.nlon).toBeGreaterThan(4_000_000);
    const answers = ends.map(([a, b]) => {
      const { start, finish } = snapEndsToSea(mask, a, b);
      return [seaWayInWindow(mask, start!, finish!), seaJoinsPoints(mask, start!, finish!, false), seaWay(mask, start!, finish!)];
    });
    const read = cellByCell(mask);
    const oneByOne = ends.map(([a, b]) => {
      const { start, finish } = snapEndsToSea(mask, a, b);
      return [seaWayInWindow(read, start!, finish!), seaJoinsPoints(read, start!, finish!, false), seaWay(read, start!, finish!)];
    });
    expect(answers).toEqual(oneByOne);
    expect(new Set(answers.map(([way]) => way))).toEqual(new Set(['beyond', 'joined']));
  });
});
