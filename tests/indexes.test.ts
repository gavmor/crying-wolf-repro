import { describe, expect, test } from "bun:test";
import { buildCatalogueLabels } from "../src/catalogue.ts";
import {
  buildRecursiveIndexes,
  fitUnivariateProbit,
  normCdf,
  normPdf,
  predictProbit,
  toDisplayBubbleSignal,
} from "../src/indexes.ts";
import type { MonthlyIndicators } from "../src/types.ts";
import { makeSyntheticSeries } from "./helpers.ts";

describe("normal pdf/cdf", () => {
  test("normPdf(0) and normCdf sanity", () => {
    expect(normPdf(0)).toBeCloseTo(1 / Math.sqrt(2 * Math.PI), 12);
    expect(normCdf(0)).toBeCloseTo(0.5, 6);
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(normCdf(-1.96)).toBeCloseTo(0.025, 3);
    expect(normCdf(8)).toBeCloseTo(1, 6);
  });
});

describe("probit", () => {
  test("fit/predict separates two groups and returns probs in (0, 1)", () => {
    const xs = Array.from({ length: 40 }, (_, i) => (i < 20 ? -1 : 1));
    const ys = Array.from({ length: 40 }, (_, i) => (i < 20 ? 0 : 1)) as (0 | 1)[];
    const fit = fitUnivariateProbit(xs, ys);
    if (fit === null) throw new Error("expected a probit fit");
    expect(predictProbit(fit, -1)).toBeLessThan(0.5);
    expect(predictProbit(fit, 1)).toBeGreaterThan(0.5);
    expect(fit.beta).toBeGreaterThan(0);
  });

  test("returns null with too few points or a single class", () => {
    expect(fitUnivariateProbit([0, 1], [0, 1])).toBeNull();
    expect(fitUnivariateProbit(Array(20).fill(0), Array(20).fill(1) as (0 | 1)[])).toBeNull();
  });
});

describe("toDisplayBubbleSignal", () => {
  test("maps p=0.25 to 0.5 and is monotone", () => {
    expect(toDisplayBubbleSignal(0.25)).toBeCloseTo(0.5, 12);
    expect(toDisplayBubbleSignal(0)).toBeLessThan(0.01);
    expect(toDisplayBubbleSignal(1)).toBeGreaterThan(0.99);
  });
});

describe("buildRecursiveIndexes on synthetic data", () => {
  test("300 months, ER in [0, 1], non-null indexes and probs in [0, 1] late in the series", () => {
    const series = makeSyntheticSeries("1995-01", 300);
    expect(series).toHaveLength(300);
    expect(series[0].month).toBe("1995-01");
    expect(series[299].month).toBe("2019-12");
    for (const pt of series) {
      if (pt.er !== null) {
        expect(pt.er).toBeGreaterThanOrEqual(0);
        expect(pt.er).toBeLessThanOrEqual(1);
      }
      // Note: the spec's predictProbit has no eta clamp, so the Abramowitz &
      // Stegun CDF can saturate to exactly 0 or 1 for extreme probit scores.
      for (const p of [pt.pEr, pt.pPrf3, pt.pDfm]) {
        if (p !== null) {
          expect(p).toBeGreaterThanOrEqual(0);
          expect(p).toBeLessThanOrEqual(1);
        }
      }
    }
    // Early months: DFM needs >= 12 observations, probit needs labelled history.
    expect(series[0].dfm).toBeNull();
    expect(series[0].pDfm).toBeNull();
    // Late in the labelled period the indexes are all present.
    const late = series.find((pt) => pt.month === "2010-06");
    if (!late) throw new Error("expected a 2010-06 point");
    expect(late.er).not.toBeNull();
    expect(late.prf3).not.toBeNull();
    expect(late.dfm).not.toBeNull();
    expect(late.pEr).not.toBeNull();
    expect(late.pPrf3).not.toBeNull();
    expect(late.pDfm).not.toBeNull();
    // Bubble months score higher on average than normal months (synthetic signal).
    const bubbleEr = series.flatMap((p) => (p.y === 1 && p.er !== null ? [p.er] : []));
    const normalEr = series.flatMap((p) => (p.y === 0 && p.er !== null ? [p.er] : []));
    const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
    expect(mean(bubbleEr)).toBeGreaterThan(mean(normalEr));
  });

  test("missing archive months produce null indicators but the series stays contiguous", () => {
    const labels = buildCatalogueLabels();
    const rows: MonthlyIndicators[] = [];
    for (let i = 0; i < 60; i++) {
      // Skip month 30 entirely (an archive gap like 1962).
      if (i === 30) continue;
      const year = 2000 + Math.floor(i / 12);
      const m = `${year}-${String((i % 12) + 1).padStart(2, "0")}`;
      const zScores: Record<string, number | null> = {};
      for (const key of [
        "shareHighSni",
        "shareRegulatoryWarning",
        "avgSpeculativeFlags",
        "shareValuationConcern",
        "shareBoomOrEuphoria",
      ]) {
        zScores[key] = 0;
      }
      rows.push({ month: m, relevantCount: 5, values: {}, zScores });
    }
    const series = buildRecursiveIndexes(rows, labels);
    expect(series).toHaveLength(60);
    expect(series[30].indicators).toBeNull();
    expect(series[30].er).toBeNull();
    expect(series[31].indicators).not.toBeNull();
  });

  test("post-2013 months are unlabeled and use frozen probits", () => {
    const series = makeSyntheticSeries("1995-01", 300);
    const post = series.find((pt) => pt.month === "2015-01");
    if (!post) throw new Error("expected a 2015-01 point");
    expect(post.y).toBeNull();
    expect(post.eligible).toBe(false);
    expect(post.pDfm).not.toBeNull();
  });
});
