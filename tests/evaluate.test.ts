import { describe, expect, test } from "bun:test";
import { buildCatalogueLabels } from "../src/catalogue.ts";
import {
  computeAuroc,
  computeBrierScore,
  evaluateLoboAuroc,
  evaluateNoiseToSignal,
  evaluatePolicyUsefulness,
  invertMatrix,
  runReturnPredictability,
} from "../src/evaluate.ts";
import { makeSyntheticSeries, seededRng } from "./helpers.ts";

describe("computeAuroc", () => {
  test("perfect separation = 1", () => {
    expect(computeAuroc([0.9, 0.8, 0.2, 0.1], [1, 1, 0, 0])).toBe(1);
  });
  test("interleaved scores ~ 0.5", () => {
    expect(computeAuroc([0.1, 0.9, 0.2, 0.8], [1, 1, 0, 0])).toBeCloseTo(0.5, 12);
  });
  test("ties count as half a win", () => {
    expect(computeAuroc([0.5, 0.5], [1, 0])).toBe(0.5);
  });
  test("single class returns NaN", () => {
    expect(computeAuroc([0.1, 0.2], [0, 0])).toBeNaN();
  });
});

describe("computeBrierScore", () => {
  test("perfect forecasts score 0, coin-flip 0.25", () => {
    expect(computeBrierScore([1, 0], [1, 0])).toBe(0);
    expect(computeBrierScore([0.5, 0.5], [1, 0])).toBeCloseTo(0.25, 12);
  });
});

describe("invertMatrix", () => {
  test("inverts a 2x2 matrix", () => {
    const inv = invertMatrix([
      [4, 7],
      [2, 6],
    ]);
    expect(inv[0][0]).toBeCloseTo(0.6, 12);
    expect(inv[0][1]).toBeCloseTo(-0.7, 12);
    expect(inv[1][0]).toBeCloseTo(-0.2, 12);
    expect(inv[1][1]).toBeCloseTo(0.4, 12);
  });
});

describe("evaluation suite on synthetic series", () => {
  const series = makeSyntheticSeries("1995-01", 300);
  const labels = buildCatalogueLabels();

  test("LOBO AUROC smoke: 15 blocks, valid AUROCs in [0, 1]", () => {
    const lobo = evaluateLoboAuroc(series, labels.blocks, "dfm");
    expect(lobo).toHaveLength(15);
    const valid = lobo.flatMap((r) => (r.auroc === null ? [] : [r.auroc]));
    // Blocks before any labelled history (and the first block) have no fit.
    expect(valid.length).toBeGreaterThan(0);
    for (const a of valid) {
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThanOrEqual(1);
    }
    const mean = valid.reduce((s, a) => s + a, 0) / valid.length;
    expect(Number.isFinite(mean)).toBe(true);
  });

  test("NSR smoke: counts add up, NSR finite", () => {
    const nsr = evaluateNoiseToSignal(series, "dfm", 0.9);
    expect(nsr.tp + nsr.fp + nsr.fn + nsr.tn).toBeGreaterThan(0);
    expect(nsr.tpr).toBeGreaterThanOrEqual(0);
    expect(nsr.tpr).toBeLessThanOrEqual(1);
    expect(nsr.fpr).toBeGreaterThanOrEqual(0);
    expect(nsr.fpr).toBeLessThanOrEqual(1);
    expect(Number.isFinite(nsr.nsr)).toBe(true);
    expect(nsr.nsr).toBeGreaterThanOrEqual(0);
  });

  test("policy usefulness smoke: loss/benchmark/ur finite, loss <= benchmark", () => {
    const policy = evaluatePolicyUsefulness(series, "dfm", 0.8);
    expect(Number.isFinite(policy.loss)).toBe(true);
    expect(Number.isFinite(policy.benchmark)).toBe(true);
    expect(Number.isFinite(policy.ur)).toBe(true);
    expect(policy.loss).toBeLessThanOrEqual(policy.benchmark + 1e-12);
  });
});

describe("runReturnPredictability", () => {
  test("smoke: beta/se finite, R2_OS finite", () => {
    const rng = seededRng(7);
    const n = 120;
    const indexSeries = Array.from({ length: n }, (_, t) => Math.sin(t / 9) + (rng() - 0.5));
    const logPrices = [0];
    for (let t = 1; t < n + 24; t++) {
      logPrices.push(logPrices[t - 1] + 0.005 + (rng() - 0.5) * 0.02);
    }
    const controls: number[][] = Array.from({ length: n }, () => []);
    for (const k of [6, 12, 24] as const) {
      const res = runReturnPredictability(indexSeries, logPrices, controls, k);
      expect(res.horizonMonths).toBe(k);
      expect(Number.isFinite(res.betaOls)).toBe(true);
      expect(Number.isFinite(res.seNw)).toBe(true);
      expect(res.seNw).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(res.betaAmihudHurvich)).toBe(true);
      expect(Number.isFinite(res.seAmihudHurvich)).toBe(true);
      expect(Number.isFinite(res.r2OutOfSample)).toBe(true);
    }
  });
});
