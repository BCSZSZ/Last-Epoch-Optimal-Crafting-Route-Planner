import { DEFAULT_INITIAL_FP } from './initial-fp';
import { boundedCostKernel } from './probability';
import { COMPACT_KERNELS, CompactGraph, FiniteStateLimit } from './finite-state';
import type { FpType } from './types';

export interface FiniteBalance { readonly fp: number; readonly p: number; readonly lo: number; readonly hi: number }
export interface CompactSolution {
  readonly values: readonly Float64Array[];
  readonly policies: readonly Int16Array[];
  readonly actualCosts: readonly Float64Array[];
  readonly successfulCosts: readonly Float64Array[];
  readonly errors: readonly number[];
  readonly costs: readonly (readonly (readonly FiniteBalance[])[])[];
  readonly maximumResidual: number;
}
export interface FiniteSolveHooks {
  /** Numeric baseline callers may omit the independent presentation rewards. */
  readonly includeSteps?: boolean;
  readonly stopped: () => boolean;
  readonly yieldControl?: () => Promise<void>;
  readonly progress?: (fp: number, states: number) => void;
  /** Publish only fully solved balance layers, including both reward vectors. */
  readonly checkpoint?: (solution: CompactSolution, maximumFp: number) => void;
}
type CostParameters = Parameters<typeof boundedCostKernel>[4];

export function compactCosts(profile: FpType, parameters: CostParameters, maximumFp = DEFAULT_INITIAL_FP): readonly (readonly (readonly FiniteBalance[])[])[] {
  return COMPACT_KERNELS.map(([upper, hope]) => Array.from({ length: maximumFp + 1 }, (_, fp) => upper ?
    boundedCostKernel(fp, upper, profile, hope, parameters).map(row => ({ fp: row.value, p: row.bounds.midpoint, lo: Math.max(0, row.bounds.lower), hi: row.bounds.upper })) :
    [{ fp, p: 1, lo: 1, hi: 1 }]));
}

/** Same-FP Bellman operator is contractive: every allowed atomic action has a
 * positive chance to consumeFP. Joint coefficients retain outward enclosures;
 * residual/rounding and lower-balance errors give an a-posteriori uniform bound
 * for both optimal values and the exported greedy policy (not residual alone).
 */
export async function solveCompactGraph(graph: CompactGraph, profile: FpType, parameters: CostParameters, hooks: FiniteSolveHooks, fixedPolicies?: readonly Int16Array[], maximumFp = DEFAULT_INITIAL_FP, previous?: CompactSolution): Promise<CompactSolution> {
  // Keep the declared state/action/edge order, but traverse contiguous arrays in
  // the repeated Bellman and reward sweeps instead of nested object iterators.
  const stateOffsets = new Int32Array(graph.states.length + 1), edgeOffsets: number[] = [0];
  const destinations: number[] = [], kernels: number[] = [], probabilities: number[] = [];
  let actionCount = 0;
  for (let s = 0; s < graph.actions.length; s++) {
    stateOffsets[s] = actionCount;
    for (const action of graph.actions[s]) {
      for (const e of action.edges) { destinations.push(e.to); kernels.push(e.kernel); probabilities.push(e.p); }
      edgeOffsets.push(destinations.length); actionCount++;
    }
  }
  stateOffsets[graph.states.length] = actionCount;
  const edgeStarts = Int32Array.from(edgeOffsets), to = Int32Array.from(destinations), kernel = Int16Array.from(kernels), p = Float64Array.from(probabilities);
  const coefficients = new Float64Array(to.length), constants = new Float64Array(actionCount), self = new Float64Array(actionCount);
  const choices = graph.actions.map(actions => actions.map((_, index) => index));
  const candidates = (s: number, fp: number): readonly number[] =>
    fixedPolicies ? (fixedPolicies[fp][s] < 0 ? [] : [fixedPolicies[fp][s]]) : choices[s];
  const n = graph.states.length, costs = compactCosts(profile, parameters, maximumFp), values: Float64Array[] = previous ? [...previous.values] : [new Float64Array(n)],
    policies: Int16Array[] = previous ? [...previous.policies] : [new Int16Array(n).fill(-1)], actualCosts: Float64Array[] = previous ? [...previous.actualCosts] : [new Float64Array(n)],
    successfulCosts: Float64Array[] = previous ? [...previous.successfulCosts] : [new Float64Array(n)], errors = previous ? [...previous.errors] : [0];
  const lower = costs.map(() => new Float64Array(n)), paid = new Float64Array(to.length);
  values[0][1] = 1; let maximumResidual = previous?.maximumResidual ?? 0;
  const check = () => { if (hooks.stopped()) throw new FiniteStateLimit('有限FP求解达到本次执行预算'); };
  for (let fp = values.length; fp <= maximumFp; fp++) {
    check(); const same = costs.map(k => k[fp].find(b => b.fp === fp)?.p ?? 0);
    for (const out of lower) out.fill(0);
    for (let k = 0; k < costs.length; k++) for (const b of costs[k][fp]) if (b.fp < fp) {
      const old = values[b.fp], out = lower[k]; for (let s = 1; s < n; s++) out[s] += b.p * old[s];
    }
    constants.fill(0); self.fill(0);
    for (let e = 0; e < to.length; e++) coefficients[e] = p[e] * same[kernel[e]];
    for (let s = 2; s < n; s++) for (let a = stateOffsets[s]; a < stateOffsets[s + 1]; a++) {
      for (let e = edgeStarts[a]; e < edgeStarts[a + 1]; e++) {
        constants[a] += p[e] * lower[kernel[e]][to[e]];
        if (to[e] === s) self[a] += coefficients[e];
      }
    }
    const v = new Float64Array(n), policy = new Int16Array(n).fill(-1); v[1] = 1; let converged = false;
    for (let it = 0; it < 512; it++) {
      if (!(it & 7)) check(); let delta = 0;
      for (let s = 2; s < n; s++) {
        let best = 0;
        const first = fixedPolicies ? stateOffsets[s] + fixedPolicies[fp][s] : stateOffsets[s];
        const end = fixedPolicies ? (fixedPolicies[fp][s] < 0 ? first : first + 1) : stateOffsets[s + 1];
        for (let a = first; a < end; a++) {
          let q = constants[a];
          for (let e = edgeStarts[a]; e < edgeStarts[a + 1]; e++) if (to[e] !== s) q += coefficients[e] * v[to[e]];
          q /= 1 - self[a]; if (q > best) best = q;
        }
        best = Math.min(1, Math.max(0, best)); delta = Math.max(delta, Math.abs(best - v[s])); v[s] = best;
      }
      if (delta < 2e-13) { converged = true; break; }
    }
    if (!converged) throw new FiniteStateLimit('同FP循环未在本次预算内收敛');
    let residual = 0;
    for (let s = 2; s < n; s++) {
      let best = 0, chosen = -1;
      const qs: number[] = [];
      for (const a of candidates(s, fp)) {
        const index = stateOffsets[s] + a;
        let q = constants[index]; for (let e = edgeStarts[index]; e < edgeStarts[index + 1]; e++) q += coefficients[e] * v[to[e]];
        qs[a] = q;
        if (q > best) { best = q; chosen = a; }
      }
      // Resolve numerically equal symmetric actions by their declared order.
      // The resulting policy residual is included in the certified error bound.
      if (fixedPolicies) chosen = fixedPolicies[fp][s] >= 0 ? fixedPolicies[fp][s] : -1;
      else if (best > 0) chosen = qs.findIndex(q => q > 0 && q >= best - 1e-12);
      policy[s] = chosen; residual = Math.max(residual, Math.abs(best - v[s]), chosen < 0 ? 0 : Math.abs(qs[chosen] - v[s]));
    }
    maximumResidual = Math.max(maximumResidual, residual);
    const kernelStats = costs.map(k => ({
      mass: k[fp].reduce((t, b) => t + b.p, 0),
      radius: k[fp].reduce((t, b) => t + Math.max(b.p - b.lo, b.hi - b.p), 0),
      sameHi: k[fp].find(b => b.fp === fp)?.hi ?? 0,
      earlierError: k[fp].reduce((t, b) => t + (b.fp < fp ? b.hi * errors[b.fp] : 0), 0),
    }));
    let bound = 0;
    for (let s = 2; s < n; s++) for (const a of candidates(s, fp)) {
      const action = graph.actions[s][a];
      let rho = 0, error = 0;
      for (const e of action.edges) {
        const k = kernelStats[e.kernel]; rho += e.hi * k.sameHi;
        error += Math.max(e.p - e.lo, e.hi - e.p) * k.mass + e.hi * (k.radius + k.earlierError);
      }
      if (rho >= 1) throw new FiniteStateLimit('当前免费回路缺少收敛证书');
      // Nonnegative finite sums: this exceeds gamma_n for all products/adds in
      // the lower-balance and atomic Bellman sums, including self elimination.
      const rounding = Number.EPSILON * (8 * fp + 16 * action.edges.length + 128) * 4;
      bound = Math.max(bound, (residual + error + rounding) / (1 - rho));
    }
    errors.push(bound); values.push(v); policies.push(policy);
    const evaluateReward = (history: readonly Float64Array[], successOnly: boolean): Float64Array => {
      const before = lower;
      for (const out of before) out.fill(0);
      for (let k = 0; k < costs.length; k++) for (const b of costs[k][fp]) {
        const out = before[k], prev = b.fp < fp ? history[b.fp] : null, success = successOnly ? values[b.fp] : null;
        for (let s = 0; s < n; s++) out[s] += b.p * ((fp - b.fp) * (success ? success[s] : 1) + (prev?.[s] ?? 0));
      }
      for (let s = 2; s < n; s++) if (policy[s] >= 0) {
        const a = stateOffsets[s] + policy[s];
        for (let e = edgeStarts[a]; e < edgeStarts[a + 1]; e++) paid[e] = p[e] * before[kernel[e]][to[e]];
      }
      const reward = new Float64Array(n);
      for (let it = 0; it < 512; it++) {
        if (!(it & 7)) check(); let delta = 0;
        for (let s = 2; s < n; s++) {
          if (policy[s] < 0) continue;
          const a = stateOffsets[s] + policy[s]; let q = 0;
          for (let e = edgeStarts[a]; e < edgeStarts[a + 1]; e++) {
            q += paid[e];
            if (to[e] !== s) q += coefficients[e] * reward[to[e]];
          }
          q /= 1 - self[a]; delta = Math.max(delta, Math.abs(q - reward[s])); reward[s] = q;
        }
        if (delta < 2e-11) return reward;
      }
      throw new FiniteStateLimit('实际FP消耗统计尚未收敛');
    };
    actualCosts.push(evaluateReward(actualCosts, false)); successfulCosts.push(evaluateReward(successfulCosts, true));
    hooks.checkpoint?.({ values: values.slice(), policies: policies.slice(), actualCosts: actualCosts.slice(), successfulCosts: successfulCosts.slice(), errors: errors.slice(), costs, maximumResidual }, fp);
    if (fp % 4 === 0) { hooks.progress?.(fp, n); await hooks.yieldControl?.(); }
  }
  return { values, policies, actualCosts, successfulCosts, errors, costs, maximumResidual };
}
