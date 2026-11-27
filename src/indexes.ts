import { EigenvalueDecomposition, Matrix } from "ml-matrix";
import type { CatalogueLabels } from "./catalogue.ts";
import { indexToMonth, monthToIndex } from "./catalogue.ts";
import { type MonthlyIndicators, type MonthlySeriesPoint, SELECTED_5_KEYS } from "./types.ts";

// ---------- Normal PDF / CDF & Univariate Probit (IRLS) ----------

export function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

export function normCdf(x: number): number {
  // Abramowitz & Stegun 7.1.26 (max error < 1.5e-7)
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = 1 - poly * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

export interface ProbitFit {
  alpha: number;
  beta: number;
}

export function fitUnivariateProbit(
  xs: readonly number[],
  ys: readonly (0 | 1)[],
  maxIter = 30,
): ProbitFit | null {
  const n = xs.length;
  if (n < 12) return null;
  let pos = 0;
  for (let i = 0; i < n; i++) pos += ys[i];
  if (pos === 0 || pos === n) return null;
  let alpha = 0;
  let beta = 0;
  const eps = 1e-12;
  for (let iter = 0; iter < maxIter; iter++) {
    let g0 = 0;
    let g1 = 0;
    let h00 = 1e-6; // tiny ridge for near-separable early samples
    let h01 = 0;
    let h11 = 1e-6;
    for (let i = 0; i < n; i++) {
      const eta = Math.max(-8, Math.min(8, alpha + beta * xs[i]));
      const p = Math.max(eps, Math.min(1 - eps, normCdf(eta)));
      const phi = normPdf(eta);
      const denom = p * (1 - p);
      const r = ((ys[i] - p) * phi) / denom;
      const w = (phi * phi) / denom;
      g0 += r;
      g1 += r * xs[i];
      h00 += w;
      h01 += w * xs[i];
      h11 += w * xs[i] * xs[i];
    }
    const det = h00 * h11 - h01 * h01;
    if (Math.abs(det) < 1e-14) break;
    const dAlpha = (h11 * g0 - h01 * g1) / det;
    const dBeta = (-h01 * g0 + h00 * g1) / det;
    alpha += dAlpha;
    beta += dBeta;
    if (Math.abs(dAlpha) + Math.abs(dBeta) < 1e-8) break;
  }
  return { alpha, beta };
}

export function predictProbit(fit: ProbitFit, x: number): number {
  return normCdf(fit.alpha + fit.beta * x);
}

/** Display rescaling from Figure 2: s_t = 1 / (1 + exp(-20 * (p_t - 0.25))) */
export function toDisplayBubbleSignal(pHat: number, c = 0.25, kappa = 20): number {
  return 1 / (1 + Math.exp(-kappa * (pHat - c)));
}

// ---------- DFM: 1-Factor AR(2) + One-Sided Sherman–Morrison Kalman Filter ----------

function extractLeadingEigenvector(cov: number[][]): number[] {
  // Exact eigendecomposition (ml-matrix) replaces the 30-iteration power
  // iteration: identical to ~1e-15 on the pipeline's correlated covariance
  // matrices, and exact where the top eigenvalues are near-degenerate
  // (power iteration converges slowly there).
  const evd = new EigenvalueDecomposition(new Matrix(cov));
  let best = 0;
  let bestVal = -Infinity;
  evd.realEigenvalues.forEach((v, i) => {
    if (v > bestVal) {
      bestVal = v;
      best = i;
    }
  });
  let v = evd.eigenvectorMatrix.getColumn(best);
  // Fix sign indeterminacy: positive sum of loadings
  if (v.reduce((a, b) => a + b, 0) < 0) v = v.map((x) => -x);
  return v;
}

function fitAr2(f: readonly (number | null)[]): { a1: number; a2: number; q: number } {
  let s11 = 1e-6;
  let s12 = 0;
  let s22 = 1e-6;
  let sy1 = 0;
  let sy2 = 0;
  const triples: [number, number, number][] = [];
  for (let t = 2; t < f.length; t++) {
    const ft = f[t];
    const f1 = f[t - 1];
    const f2 = f[t - 2];
    if (ft === null || f1 === null || f2 === null) continue;
    triples.push([ft, f1, f2]);
    s11 += f1 * f1;
    s12 += f1 * f2;
    s22 += f2 * f2;
    sy1 += ft * f1;
    sy2 += ft * f2;
  }
  if (triples.length < 6) return { a1: 0.5, a2: 0.1, q: 1.0 };
  const det = s11 * s22 - s12 * s12;
  let a1 = (s22 * sy1 - s12 * sy2) / det;
  let a2 = (-s12 * sy1 + s11 * sy2) / det;
  // Enforce AR(2) stationarity triangle: a2 > -1, a1 + a2 < 1, a2 - a1 < 1
  if (a2 <= -0.99 || a1 + a2 >= 0.99 || a2 - a1 >= 0.99) {
    a1 = Math.max(-0.9, Math.min(0.9, a1));
    a2 = Math.max(-0.9, Math.min(0.95 - Math.abs(a1), a2));
  }
  let rss = 0;
  for (const [ft, f1, f2] of triples) {
    const e = ft - a1 * f1 - a2 * f2;
    rss += e * e;
  }
  const q = Math.max(rss / Math.max(triples.length - 2, 1), 1e-4);
  return { a1, a2, q };
}

function estimateDfmOneSided(historyZ: readonly (number[] | null)[]): number | null {
  const valid = historyZ.filter((z): z is number[] => z !== null);
  const nObs = valid.length;
  const k = SELECTED_5_KEYS.length;
  if (nObs < 12) return null;
  // 1. Sample covariance of observed z_t up to t
  const mean = new Array<number>(k).fill(0);
  for (const z of valid) for (let j = 0; j < k; j++) mean[j] += z[j] / nObs;
  const cov = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  for (const z of valid) {
    for (let i = 0; i < k; i++) {
      const di = z[i] - mean[i];
      for (let j = 0; j < k; j++) cov[i][j] += (di * (z[j] - mean[j])) / (nObs - 1);
    }
  }
  // 2. Factor loadings lambda (scaled to unit factor variance) & idiosyncratic R
  const eig = extractLeadingEigenvector(cov);
  const rawF: (number | null)[] = historyZ.map((z) => {
    if (!z) return null;
    let dot = 0;
    for (let j = 0; j < k; j++) dot += eig[j] * (z[j] - mean[j]);
    return dot;
  });
  const validF = rawF.filter((x): x is number => x !== null);
  const fStd =
    Math.sqrt(validF.reduce((a, x) => a + x * x, 0) / Math.max(validF.length - 1, 1)) || 1;
  const lambda = eig.map((x) => x * fStd);
  const normF = rawF.map((x) => (x === null ? null : x / fStd));
  const R = new Array<number>(k).fill(0);
  for (let t = 0; t < historyZ.length; t++) {
    const z = historyZ[t];
    const ft = normF[t];
    if (!z || ft === null) continue;
    for (let j = 0; j < k; j++) {
      const u = z[j] - mean[j] - lambda[j] * ft;
      R[j] += u * u;
    }
  }
  for (let j = 0; j < k; j++) R[j] = Math.max(R[j] / Math.max(nObs - 1, 1), 1e-3);
  // 3. AR(2) state transition parameters
  const { a1, a2, q } = fitAr2(normF);
  // 4. One-sided Kalman filter from s = 0 .. t using exact Sherman–Morrison updates
  const v = lambda.map((l, j) => l / R[j]);
  const d = lambda.reduce((acc, l, j) => acc + l * v[j], 0);
  let s0 = 0; // f_{t|t}
  let s1 = 0; // f_{t-1|t}
  let p00 = 1;
  let p01 = 0;
  let p10 = 0;
  let p11 = 1;
  for (let t = 0; t < historyZ.length; t++) {
    // Predict: s_{t|t-1} = A s_{t-1|t-1}, P_{t|t-1} = A P A' + Q
    const ps0 = a1 * s0 + a2 * s1;
    const ps1 = s0;
    const np00 = a1 * a1 * p00 + a1 * a2 * (p01 + p10) + a2 * a2 * p11 + q;
    const np01 = a1 * p00 + a2 * p10;
    const np10 = a1 * p00 + a2 * p01;
    const np11 = p00;
    const z = historyZ[t];
    if (!z) {
      // Missing month (e.g., 1962 archive gap): predict only
      s0 = ps0;
      s1 = ps1;
      p00 = np00;
      p01 = np01;
      p10 = np10;
      p11 = np11;
      continue;
    }
    // Measurement update via Sherman–Morrison:
    // K = (1 / (1 + np00 * d)) * [np00, np10]' * v'
    let alpha = 0;
    for (let j = 0; j < k; j++) {
      alpha += v[j] * (z[j] - mean[j] - lambda[j] * ps0);
    }
    const denom = 1 + np00 * d;
    s0 = ps0 + (np00 / denom) * alpha;
    s1 = ps1 + (np10 / denom) * alpha;
    p00 = np00 / denom;
    p01 = np01 / denom;
    p10 = np10 / denom;
    p11 = np11 - (d * np10 * np01) / denom;
  }
  return s0;
}

// ---------- Master Recursive Index Builder ----------

export function buildRecursiveIndexes(
  monthly: readonly MonthlyIndicators[],
  labels: CatalogueLabels,
  catalogueEndMonth = "2013-12",
): MonthlySeriesPoint[] {
  const byMonth = new Map(monthly.map((m) => [m.month, m]));
  const startIdx = monthToIndex(monthly[0].month);
  const endIdx = monthToIndex(monthly[monthly.length - 1].month);
  const catEndIdx = monthToIndex(catalogueEndMonth);
  const k = SELECTED_5_KEYS.length;
  const zHistoryForEr: number[][] = Array.from({ length: k }, () => []);
  const zHistoryForDfm: (number[] | null)[] = [];
  // Expanding labeled history (strictly s < t, eligible months up to catalogueEndMonth)
  const labeledZ: number[][] = [];
  const labeledY: (0 | 1)[] = [];
  const labeledEr: number[] = [];
  const labeledPrf3: number[] = [];
  const labeledDfm: number[] = [];
  let frozenPrf3Phi: number[] | null = null;
  let frozenProbitEr: ProbitFit | null = null;
  let frozenProbitPrf3: ProbitFit | null = null;
  let frozenProbitDfm: ProbitFit | null = null;
  const series: MonthlySeriesPoint[] = [];
  for (let idx = startIdx; idx <= endIdx; idx++) {
    const month = indexToMonth(idx);
    const ind = byMonth.get(month) ?? null;
    const { y, eligible, blockId } = labels.getLabel(month);
    let zVec: number[] | null = null;
    if (ind) {
      const vals = SELECTED_5_KEYS.map((key) => ind.zScores[key]);
      if (vals.every((v): v is number => v !== null)) {
        zVec = vals;
      }
    }
    zHistoryForDfm.push(zVec);
    let er: number | null = null;
    let prf3: number | null = null;
    let dfm: number | null = null;
    if (zVec) {
      // 1. ER: equal-weighted average of recursive ranks (Eq. 7)
      let rankSum = 0;
      for (let j = 0; j < k; j++) {
        const hist = zHistoryForEr[j];
        hist.push(zVec[j]);
        let leCount = 0;
        for (let s = 0; s < hist.length; s++) {
          if (hist[s] <= zVec[j]) leCount++;
        }
        rankSum += leCount / hist.length;
      }
      er = rankSum / k;
      // 2. 3PRF: Pass 1 over eligible s < t (frozen after 2013-12), Pass 2 cross-section at t
      let phi: number[] | null = null;
      if (idx > catEndIdx && frozenPrf3Phi) {
        phi = frozenPrf3Phi;
      } else if (labeledZ.length >= 12) {
        let n1 = 0;
        let n0 = 0;
        const sum1 = new Array<number>(k).fill(0);
        const sum0 = new Array<number>(k).fill(0);
        for (let s = 0; s < labeledZ.length; s++) {
          if (labeledY[s] === 1) {
            n1++;
            for (let j = 0; j < k; j++) sum1[j] += labeledZ[s][j];
          } else {
            n0++;
            for (let j = 0; j < k; j++) sum0[j] += labeledZ[s][j];
          }
        }
        if (n1 > 0 && n0 > 0) {
          phi = Array.from({ length: k }, (_, j) => sum1[j] / n1 - sum0[j] / n0);
          if (idx <= catEndIdx) frozenPrf3Phi = phi;
        }
      }
      if (phi) {
        const meanPhi = phi.reduce((a, b) => a + b, 0) / k;
        const meanZ = zVec.reduce((a, b) => a + b, 0) / k;
        let num = 0;
        let den = 0;
        for (let j = 0; j < k; j++) {
          const dp = phi[j] - meanPhi;
          num += dp * (zVec[j] - meanZ);
          den += dp * dp;
        }
        if (den > 1e-12) prf3 = num / den;
      }
      // 3. DFM: one-sided recursive Kalman filter (continues updating post-2013)
      dfm = estimateDfmOneSided(zHistoryForDfm);
    }
    // Recursive univariate probits fitted strictly on s < t (frozen after 2013-12)
    // NOTE (spec as written): each probit is fitted on the tail of labeledY aligned
    // to that index's own history length, because an index can be null in months
    // where the others are not. Preserved verbatim from the spec.
    const fitEr: ProbitFit | null =
      idx > catEndIdx
        ? frozenProbitEr
        : fitUnivariateProbit(labeledEr, labeledY.slice(labeledY.length - labeledEr.length));
    const fitPrf3: ProbitFit | null =
      idx > catEndIdx
        ? frozenProbitPrf3
        : fitUnivariateProbit(labeledPrf3, labeledY.slice(labeledY.length - labeledPrf3.length));
    const fitDfm: ProbitFit | null =
      idx > catEndIdx
        ? frozenProbitDfm
        : fitUnivariateProbit(labeledDfm, labeledY.slice(labeledY.length - labeledDfm.length));
    if (idx <= catEndIdx) {
      if (fitEr) frozenProbitEr = fitEr;
      if (fitPrf3) frozenProbitPrf3 = fitPrf3;
      if (fitDfm) frozenProbitDfm = fitDfm;
    }
    const pEr = er !== null && fitEr ? predictProbit(fitEr, er) : null;
    const pPrf3 = prf3 !== null && fitPrf3 ? predictProbit(fitPrf3, prf3) : null;
    const pDfm = dfm !== null && fitDfm ? predictProbit(fitDfm, dfm) : null;
    series.push({ month, y, eligible, blockId, indicators: ind, er, prf3, dfm, pEr, pPrf3, pDfm });
    // Update labeled training histories AFTER scoring month t (strict causality)
    if (zVec && eligible && y !== null && idx <= catEndIdx) {
      labeledZ.push(zVec);
      labeledY.push(y);
      if (er !== null) labeledEr.push(er);
      if (prf3 !== null) labeledPrf3.push(prf3);
      if (dfm !== null) labeledDfm.push(dfm);
    }
  }
  return series;
}
