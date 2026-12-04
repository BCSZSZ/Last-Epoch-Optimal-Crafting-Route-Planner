import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { catalogForInputModel } from './input-model';
import { clearFinitePolicyCache, solveCompactProfile } from './finite-policy';
import type { PlanRequest } from './types';

const source = JSON.parse(readFileSync(new URL('../../research/fixtures/finite48-three-profiles-99.json', import.meta.url), 'utf8')).rows[0].request as PlanRequest;
const catalog = catalogForInputModel(source.inputModel);
const request = { ...source, modelId: catalog.model.modelId, initialFp: 8 };
const hooks = { stopped: () => false, includeSteps: false };

beforeEach(clearFinitePolicyCache);
describe('exact finite solver cache recovery', () => {
  it('resumes completed FP layers after interruption with identical probabilities, costs and decisions', async () => {
    const expected = await solveCompactProfile(request, catalog, 'NORMAL', hooks);
    clearFinitePolicyCache();
    let stopped = false;
    const partial = await solveCompactProfile(request, catalog, 'NORMAL', { ...hooks, stopped: () => stopped,
      checkpoint: (_, fp) => { if (fp === 4) stopped = true; },
    });
    expect(partial).toBeNull();
    const layers: number[] = [];
    const actual = await solveCompactProfile(request, catalog, 'NORMAL', { ...hooks, checkpoint: (_, fp) => layers.push(fp) });
    expect(layers).toEqual([5, 6, 7, 8]);
    expect(actual).toEqual(expected);
  }, 30000);

  it('keeps completed normal results when ice times out, and reuses the ice graph and layers', async () => {
    const normal = await solveCompactProfile(request, catalog, 'NORMAL', hooks);
    let stopped = false;
    expect(await solveCompactProfile(request, catalog, 'ICE', { ...hooks, stopped: () => stopped,
      checkpoint: (_, fp) => { if (fp === 2) stopped = true; },
    })).toBeNull();
    // A cache hit must need no additional numerical work, even with no time left.
    expect(await solveCompactProfile(request, catalog, 'NORMAL', { ...hooks, stopped: () => true })).toEqual(normal);
    const layers: number[] = [];
    const ice = await solveCompactProfile(request, catalog, 'ICE', { ...hooks, checkpoint: (_, fp) => layers.push(fp) });
    expect(ice?.status).toBe('COMPLETE');
    expect(layers).toEqual([3, 4, 5, 6, 7, 8]);
  }, 30000);

  it('discards interrupted graph construction without evicting the other graph family', async () => {
    const blood = await solveCompactProfile(request, catalog, 'BLOOD', hooks);
    expect(await solveCompactProfile(request, catalog, 'NORMAL', { ...hooks, stopped: () => true })).toBeNull();
    expect(await solveCompactProfile(request, catalog, 'BLOOD', { ...hooks, stopped: () => true })).toEqual(blood);
    const normal = await solveCompactProfile(request, catalog, 'NORMAL', hooks);
    expect(normal?.status).toBe('COMPLETE');
    clearFinitePolicyCache();
    expect(await solveCompactProfile(request, catalog, 'NORMAL', hooks)).toEqual(normal);
  }, 30000);

  it('extends a completed solution and still exports smaller balances correctly', async () => {
    await solveCompactProfile({ ...request, initialFp: 4 }, catalog, 'NORMAL', hooks);
    const layers: number[] = [];
    const extended = await solveCompactProfile(request, catalog, 'NORMAL', { ...hooks, checkpoint: (_, fp) => layers.push(fp) });
    expect(layers).toEqual([5, 6, 7, 8]);
    const smaller = await solveCompactProfile({ ...request, initialFp: 3 }, catalog, 'NORMAL', hooks);
    expect(smaller?.decisions.every(d => d.fp.every(fp => fp <= 3))).toBe(true);
    clearFinitePolicyCache();
    expect(await solveCompactProfile(request, catalog, 'NORMAL', hooks)).toEqual(extended);
  }, 30000);
});
