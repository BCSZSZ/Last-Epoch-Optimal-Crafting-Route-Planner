import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface Timing { temperature: string; milliseconds: number; digest: string; profiles: { profile: string; states: number; probability: number }[] }
interface RecordRow { version: string; trial: number; caseId: string; runs: Timing[] }
const script = fileURLToPath(import.meta.url), repo = resolve(dirname(script), '..');
if (process.argv[2] === '--worker') {
  const root = resolve(process.argv[3]), caseId = process.argv[4];
  const { plan } = await import(pathToFileURL(join(root, 'src/core/planner.ts')).href);
  const { catalogForInputModel } = await import(pathToFileURL(join(root, 'src/core/input-model.ts')).href);
  const { compileDraft, emptyDraft } = await import(pathToFileURL(join(root, 'src/core/draft.ts')).href);
  const fixture = JSON.parse(readFileSync(join(root, 'research/fixtures/finite48-three-profiles-99.json'), 'utf8')).rows[0].request;
  const request = caseId === 'C001' ? { ...fixture, modelId: catalogForInputModel(fixture.inputModel).model.modelId, initialFp: 44 } :
    compileDraft({ ...emptyDraft(), slots: {
      prefix1: { tier: 1, id: null }, prefix2: { tier: 0, id: null }, suffix1: { tier: 7, id: null }, suffix2: { tier: 7, id: null }, sealed: { tier: 0, id: null },
    }, counts: [{ desired: 2 }, { desired: 0 }] }).scenarios[0].request;
  const runs = [];
  for (const temperature of ['cold', 'warm']) {
    const start = performance.now();
    // Freeze only the planner's budget clock, so both versions finish the same
    // exact work. Wall timing remains performance.now(), including presentation.
    const report = await plan(request, { now: () => 0 });
    const milliseconds = performance.now() - start;
    assert.equal(report.searchStatus, 'COMPLETE');
    runs.push({ temperature, milliseconds, digest: createHash('sha256').update(JSON.stringify(report.finiteProfiles, (key, value) => key === 'strategyId' ? undefined : value)).digest('hex'),
      profiles: report.finiteProfiles.profiles.map((p: { fpType: string; states: number; estimate: number }) => ({ profile: p.fpType, states: p.states, probability: p.estimate })) });
  }
  console.log(JSON.stringify({ caseId, runs }));
} else {
  const baseline = process.argv[2];
  if (!baseline) throw new Error('Usage: node --import tsx scripts/benchmark_exact_solver.ts <baseline checkout> [trials=3]');
  const trials = Number(process.argv[3] ?? 3), records: RecordRow[] = [];
  for (let trial = 0; trial < trials; trial++) for (const caseId of ['C001', 'anonymous-7710']) {
    // Alternate order to reduce systematic timing bias. No parallel CPU work.
    for (const version of trial % 2 ? ['optimized', 'baseline'] : ['baseline', 'optimized']) {
      const child = spawnSync(process.execPath, ['--import', 'tsx', script, '--worker', version === 'baseline' ? resolve(baseline) : repo, caseId], {
        cwd: repo, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 ** 2,
      });
      if (child.status !== 0) throw new Error(child.stderr || String(child.error));
      const record: RecordRow = { version, trial, ...JSON.parse(child.stdout) }; records.push(record);
      console.log(JSON.stringify(record));
    }
  }
  const summary = [];
  const median = (xs: number[]) => { const sorted = [...xs].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]; };
  for (const caseId of ['C001', 'anonymous-7710']) for (const temperature of ['cold', 'warm']) {
    const rows = records.filter(r => r.caseId === caseId);
    const digests = new Set(rows.flatMap(r => r.runs.filter((s: { temperature: string }) => s.temperature === temperature).map((s: { digest: string }) => s.digest)));
    assert.equal(digests.size, 1, `${caseId}/${temperature}: exact profile export changed`);
    const times = (version: string) => rows.filter(r => r.version === version).flatMap(r => r.runs.filter((s: { temperature: string }) => s.temperature === temperature).map((s: { milliseconds: number }) => s.milliseconds));
    const baselineMs = median(times('baseline')), optimizedMs = median(times('optimized'));
    summary.push({ caseId, temperature, baselineMs, optimizedMs, speedup: baselineMs / optimizedMs, bitIdenticalExport: true });
  }
  const output = { node: process.version, cpu: cpus()[0]?.model, platform: process.platform, trials, records, summary,
    qualification: 'Sequential isolated Node processes; cold includes planning and export but excludes module loading. Warm repeats the same request. Both versions finish all three exact profiles with the budget clock frozen. Profile exports must match byte for byte after omitting strategyId, which includes the versioned implementation hash. Not a browser or low-end device benchmark.' };
  writeFileSync(join(repo, 'research/exact-solver-performance.json'), JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ summary }));
}
