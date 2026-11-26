import type { EpisodeBlock } from "./catalogue.ts";
import { monthToIndex } from "./catalogue.ts";
import { fitUnivariateProbit, predictProbit } from "./indexes.ts";
import type { MonthlySeriesPoint } from "./types.ts";

// ---------- AUROC & Brier ----------

export function computeAuroc(scores: readonly number[], labels: readonly (0 | 1)[]): number {
  const pos: number[] = [];
  const neg: number[] = [];
  for (let i = 0; i < scores.length; i++) {
    if (labels[i] === 1) pos.push(scores[i]);
    else neg.push(scores[i]);
  }
  if (pos.length === 0 || neg.length === 0) return NaN;
  let wins = 0;
  for (const p of pos) {
    for (const n of neg) {
      if (p > n) wins += 1;
      else if (p === n) wins += 0.5;
    }
  }
  return wins / (pos.length * neg.length);
}

export function computeBrierScore(probs: readonly number[], labels: readonly (0 | 1)[]): number {
  let sum = 0;
  for (let i = 0; i < probs.length; i++) {
    const d = probs[i] - labels[i];
    sum += d * d;
  }
  return sum / probs.length;
}

// ---------- Temporal Leave-One-Bubble-Out (LOBO) ----------

export function evaluateLoboAuroc(
  series: readonly MonthlySeriesPoint[],
  blocks: readonly EpisodeBlock[],
  indexKey: "er" | "prf3" | "dfm",
): { blockId: number; names: string[]; auroc: number | null }[] {
  return blocks.map((block) => {
    const trainX: number[] = [];
    const trainY: (0 | 1)[] = [];
    for (const pt of series) {
      const idx = monthToIndex(pt.month);
      if (idx >= block.startIdx) break;
      const x = pt[indexKey];
      if (pt.eligible && pt.y !== null && x !== null) {
        trainX.push(x);
        trainY.push(pt.y);
      }
    }
    const fit = fitUnivariateProbit(trainX, trainY);
    if (!fit) return { blockId: block.blockId, names: block.names, auroc: null };
    // Test sample: held-out block + all eligible normal months from block start to end
    const testScores: number[] = [];
    const testLabels: (0 | 1)[] = [];
    for (const pt of series) {
      const idx = monthToIndex(pt.month);
      if (idx < block.startIdx || pt.y === null || !pt.eligible) continue;
      const x = pt[indexKey];
      if (x === null) continue;
      if (pt.blockId === block.blockId || pt.y === 0) {
        testScores.push(predictProbit(fit, x));
        testLabels.push(pt.y);
      }
    }
    return {
      blockId: block.blockId,
      names: block.names,
      auroc: computeAuroc(testScores, testLabels),
    };
  });
}

// ---------- Expanding-Percentile Noise-to-Signal Ratio ----------

export function evaluateNoiseToSignal(
  series: readonly MonthlySeriesPoint[],
  indexKey: "er" | "prf3" | "dfm",
  percentile: 0.75 | 0.9 | 0.95,
): { tp: number; fp: number; fn: number; tn: number; tpr: number; fpr: number; nsr: number } {
  const history: number[] = [];
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const pt of series) {
    const x = pt[indexKey];
    if (x === null || pt.y === null) continue;
    if (pt.eligible && history.length >= 12) {
      const sorted = [...history].sort((a, b) => a - b);
      const thresh = sorted[Math.floor(percentile * (sorted.length - 1))];
      const flag = x >= thresh;
      if (flag && pt.y === 1) tp++;
      else if (flag && pt.y === 0) fp++;
      else if (!flag && pt.y === 1) fn++;
      else tn++;
    }
    history.push(x);
  }
  const tpr = tp / Math.max(tp + fn, 1);
  const fpr = fp / Math.max(fp + tn, 1);
  return { tp, fp, fn, tn, tpr, fpr, nsr: fpr / Math.max(tpr, 1e-12) };
}

// ---------- Recursive Policymaker Loss & Relative Usefulness (Eqs. 12–13) ----------

export function evaluatePolicyUsefulness(
  series: readonly MonthlySeriesPoint[],
  indexKey: "er" | "prf3" | "dfm",
  theta: number,
): { loss: number; benchmark: number; ua: number; ur: number } {
  const histX: number[] = [];
  const histY: (0 | 1)[] = [];
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const pt of series) {
    const x = pt[indexKey];
    if (!pt.eligible || pt.y === null || x === null) continue;
    if (histX.length >= 24 && histY.includes(1) && histY.includes(0)) {
      const n = histX.length;
      const n1 = histY.reduce<number>((a, b) => a + b, 0);
      const n0 = n - n1;
      const p1 = n1 / n;
      const p2 = n0 / n;
      // Grid-search recursive loss-minimizing threshold I*(theta) over observed histX
      let bestThresh = Infinity;
      let bestLoss = Math.min(theta * p1, (1 - theta) * p2);
      const candidates = [...new Set(histX)];
      for (const c of candidates) {
        let miss = 0;
        let falseAlarm = 0;
        for (let i = 0; i < n; i++) {
          const sig = histX[i] >= c;
          if (histY[i] === 1 && !sig) miss++;
          if (histY[i] === 0 && sig) falseAlarm++;
        }
        const L = theta * p1 * (miss / n1) + (1 - theta) * p2 * (falseAlarm / n0);
        if (L < bestLoss) {
          bestLoss = L;
          bestThresh = c;
        }
      }
      const signal = x >= bestThresh;
      if (pt.y === 1 && signal) tp++;
      else if (pt.y === 1 && !signal) fn++;
      else if (pt.y === 0 && signal) fp++;
      else tn++;
    }
    histX.push(x);
    histY.push(pt.y);
  }
  const total = tp + fp + fn + tn;
  const p1 = (tp + fn) / total;
  const p2 = (fp + tn) / total;
  const t1 = fn / Math.max(tp + fn, 1);
  const t2 = fp / Math.max(fp + tn, 1);
  const loss = theta * p1 * t1 + (1 - theta) * p2 * t2;
  const benchmark = Math.min(theta * p1, (1 - theta) * p2);
  const ua = benchmark - loss;
  return { loss, benchmark, ua, ur: ua / benchmark };
}

// ---------- Return Predictability: OLS + Newey–West HAC + Amihud–Hurvich + R²_OS ----------

export function invertMatrix(A: number[][]): number[][] {
  const n = A.length;
  const M = A.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let i = 0; i < n; i++) {
    let pivot = i;
    for (let r = i + 1; r < n; r++) {
      if (Math.abs(M[r][i]) > Math.abs(M[pivot][i])) pivot = r;
    }
    [M[i], M[pivot]] = [M[pivot], M[i]];
    const div = M[i][i];
    for (let c = 0; c < 2 * n; c++) M[i][c] /= div;
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const factor = M[r][i];
      for (let c = 0; c < 2 * n; c++) M[r][c] -= factor * M[i][c];
    }
  }
  return M.map((row) => row.slice(n));
}

export function olsWithNeweyWest(X: number[][], y: number[], lags: number) {
  const n = X.length;
  const p = X[0].length;
  const XtX = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const Xty = new Array<number>(p).fill(0);
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < p; a++) {
      Xty[a] += X[i][a] * y[i];
      for (let b = 0; b < p; b++) XtX[a][b] += X[i][a] * X[i][b];
    }
  }
  const invXtX = invertMatrix(XtX);
  const beta = invXtX.map((row) => row.reduce((s, v, j) => s + v * Xty[j], 0));
  const resid = y.map((yi, i) => yi - X[i].reduce((s, xij, j) => s + xij * beta[j], 0));
  // Newey–West Bartlett kernel meat matrix S
  const S = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  for (let l = 0; l <= lags; l++) {
    const w = l === 0 ? 1 : 1 - l / (lags + 1);
    for (let t = l; t < n; t++) {
      const e0 = resid[t];
      const el = resid[t - l];
      for (let a = 0; a < p; a++) {
        for (let b = 0; b < p; b++) {
          const term = e0 * el * X[t][a] * X[t - l][b];
          S[a][b] += l === 0 ? term : w * (term + e0 * el * X[t - l][a] * X[t][b]);
        }
      }
    }
  }
  // Var(beta) = (X'X)^-1 S (X'X)^-1
  const tmp = invXtX.map((row) =>
    Array.from({ length: p }, (_, b) => row.reduce((s, v, k) => s + v * S[k][b], 0)),
  );
  const cov = tmp.map((row) =>
    Array.from({ length: p }, (_, b) => row.reduce((s, v, k) => s + v * invXtX[k][b], 0)),
  );
  const se = cov.map((row, i) => Math.sqrt(Math.max(row[i], 0)));
  return { beta, se, resid };
}

export interface ReturnRegressionResult {
  horizonMonths: number;
  betaOls: number;
  seNw: number;
  betaAmihudHurvich: number;
  seAmihudHurvich: number;
  r2OutOfSample: number;
}

export function runReturnPredictability(
  indexSeries: readonly number[],
  logPrices: readonly number[],
  controls: readonly number[][], // [] per row if no controls
  horizonK: 6 | 12 | 24,
  minOosWindow = 24,
): ReturnRegressionResult {
  const nTotal = Math.min(indexSeries.length, logPrices.length) - horizonK;
  // AR(1) of predictor for Amihud–Hurvich (2004) reduced-bias correction
  const arX: number[][] = [];
  const arY: number[] = [];
  for (let t = 1; t < indexSeries.length; t++) {
    arX.push([1, indexSeries[t - 1]]);
    arY.push(indexSeries[t]);
  }
  const arFit = olsWithNeweyWest(arX, arY, 0);
  // Kendall/Marriott–Pope bias-corrected AR(1) slope: rho_c = rho_hat + (1 + 3*rho_hat)/T
  const rhoC = arFit.beta[1] + (1 + 3 * arFit.beta[1]) / arY.length;
  const meanX = indexSeries.reduce((a, b) => a + b, 0) / indexSeries.length;
  const arInnov = (t: number) => indexSeries[t + 1] - (meanX * (1 - rhoC) + rhoC * indexSeries[t]);
  const X: number[][] = [];
  const Xah: number[][] = [];
  const y: number[] = [];
  for (let t = 0; t < nTotal; t++) {
    const r = logPrices[t + horizonK] - logPrices[t];
    const row = [1, indexSeries[t], ...(controls[t] ?? [])];
    X.push(row);
    Xah.push([...row, arInnov(t)]);
    y.push(r);
  }
  const nwLags = 2 * horizonK;
  const ols = olsWithNeweyWest(X, y, nwLags);
  const ah = olsWithNeweyWest(Xah, y, nwLags);
  // Out-of-sample R² (Campbell & Thompson 2008) vs expanding historical mean
  let mseModel = 0;
  let mseBench = 0;
  for (let t = minOosWindow; t < nTotal; t++) {
    // Only use returns fully realized by month t (r_{s -> s+k} with s + k <= t)
    const trainEnd = t - horizonK + 1;
    if (trainEnd < minOosWindow) continue;
    const trX = X.slice(0, trainEnd);
    const trY = y.slice(0, trainEnd);
    const fit = olsWithNeweyWest(trX, trY, 0);
    const yHat = X[t].reduce((s, xj, j) => s + xj * fit.beta[j], 0);
    const yBar = trY.reduce((a, b) => a + b, 0) / trY.length;
    mseModel += (y[t] - yHat) ** 2;
    mseBench += (y[t] - yBar) ** 2;
  }
  return {
    horizonMonths: horizonK,
    betaOls: ols.beta[1],
    seNw: ols.se[1],
    betaAmihudHurvich: ah.beta[1],
    seAmihudHurvich: ah.se[1],
    r2OutOfSample: 1 - mseModel / Math.max(mseBench, 1e-12),
  };
}
