import { describe, expect, test } from "bun:test";
import { buildStandardizedMonthlySeries, reduceMonthArticles } from "../src/indicators.ts";
import type { MonthlyRawStats } from "../src/types.ts";
import { makeMemo } from "./helpers.ts";

function makeRawStats(month: string, overrides: Partial<MonthlyRawStats> = {}): MonthlyRawStats {
  return {
    month,
    totalArticles: 10,
    relevantCount: 2,
    sentWeightedNum: 1.0,
    sentWeightedDen: 1.6,
    sentMeanRaw: 0.6,
    sentMeanCS: 0.5,
    sentMeanUncertainty: 0.2,
    shareHighSent: 0.5,
    sniWeightedNum: 1.2,
    sniWeightedDen: 1.8,
    sniMeanRaw: 0.7,
    sniMeanCS: 0.6,
    sniMeanUncertainty: 0.1,
    shareHighSni: 0.5,
    shareNoneOrEarly: 0.5,
    shareBoomOrEuphoria: 0.5,
    shareDistressOrPanic: 0,
    meanProbBubbleNow: 0.6,
    meanProbBurst6m: 0.4,
    shareRegulatoryWarning: 0,
    shareValuationConcern: 0,
    avgSpeculativeFlags: 0,
    ...overrides,
  };
}

describe("reduceMonthArticles", () => {
  test("sufficient statistics and shares", () => {
    const articles = [
      {
        id: "a",
        month: "2000-01",
        memo: makeMemo({
          assetSentiment: 0.8,
          sentimentConfidence: 1,
          speculativeNarrativeIntensity: 0.9,
          intensityConfidence: 0.5,
          stage: "euphoria",
          probBubbleNow: 0.8,
          probBurstWithin6m: 0.3,
          flags: { ...makeMemo().flags, regulatoryWarning: true, retailMania: true },
        }),
      },
      {
        id: "b",
        month: "2000-01",
        memo: makeMemo({
          assetSentiment: 0.4,
          sentimentConfidence: 0.5,
          speculativeNarrativeIntensity: 0.2,
          intensityConfidence: 1,
          stage: "none",
          probBubbleNow: 0.2,
          probBurstWithin6m: 0.1,
          flags: {
            ...makeMemo().flags,
            valuationConcern: true,
            ipoFrenzy: true,
            highTurnover: true,
          },
        }),
      },
    ];
    const stats = reduceMonthArticles("2000-01", articles, 5);
    expect(stats.relevantCount).toBe(2);
    expect(stats.totalArticles).toBe(5);
    // Confidence-weighted numerator / denominator, kept separate for shrinkage.
    expect(stats.sentWeightedNum).toBeCloseTo(1 * 0.8 + 0.5 * 0.4, 12);
    expect(stats.sentWeightedDen).toBeCloseTo(1.5, 12);
    expect(stats.sentMeanRaw).toBeCloseTo(0.6, 12);
    expect(stats.sentMeanCS).toBeCloseTo(1.0 / 2, 12); // weighted num / N, per spec
    expect(stats.sentMeanUncertainty).toBeCloseTo((0 + 0.5) / 2, 12);
    expect(stats.shareHighSent).toBeCloseTo(0.5, 12); // only 0.8 > 0.5
    expect(stats.shareHighSni).toBeCloseTo(0.5, 12); // only 0.9 > 0.5
    expect(stats.shareBoomOrEuphoria).toBeCloseTo(0.5, 12);
    expect(stats.shareNoneOrEarly).toBeCloseTo(0.5, 12);
    expect(stats.shareRegulatoryWarning).toBeCloseTo(0.5, 12);
    expect(stats.shareValuationConcern).toBeCloseTo(0.5, 12);
    expect(stats.avgSpeculativeFlags).toBeCloseTo(1.5, 12); // (1 + 2) / 2
    expect(stats.meanProbBubbleNow).toBeCloseTo(0.5, 12);
    expect(stats.meanProbBurst6m).toBeCloseTo(0.2, 12);
  });

  test("empty month yields zeros, not NaN", () => {
    const stats = reduceMonthArticles("2000-01", [], 3);
    expect(stats.relevantCount).toBe(0);
    expect(Number.isFinite(stats.sentMeanRaw)).toBe(true);
    expect(stats.shareHighSni).toBe(0);
  });
});

describe("buildStandardizedMonthlySeries", () => {
  test("shrinkage factorization uses the trailing prior mean", () => {
    // sentMeanRaw: 0.5, 0.5, 0.5, then a month with sentMeanCS 0.4 and
    // uncertainty 0.5 -> shrinkage = 0.4 + 0.5 * 0.5 = 0.65.
    const months = [
      makeRawStats("2000-01", { sentMeanRaw: 0.5 }),
      makeRawStats("2000-02", { sentMeanRaw: 0.5 }),
      makeRawStats("2000-03", { sentMeanRaw: 0.5 }),
      makeRawStats("2000-04", { sentMeanRaw: 0.9, sentMeanCS: 0.4, sentMeanUncertainty: 0.5 }),
    ];
    const out = buildStandardizedMonthlySeries(months);
    expect(out[3].values.sentShrinkage).toBeCloseTo(0.65, 12);
    // First month has no prior history: m_{t-1} falls back to its own raw mean (0.5).
    expect(out[0].values.sentShrinkage).toBeCloseTo(0.5 + 0.5 * 0.2, 12);
  });

  test("z-scores are null until 2 months of history, then causal (no lookahead)", () => {
    const base = [
      makeRawStats("2000-01", { shareHighSni: 0.1 }),
      makeRawStats("2000-02", { shareHighSni: 0.3 }),
      makeRawStats("2000-03", { shareHighSni: 0.5 }),
      makeRawStats("2000-04", { shareHighSni: 0.7 }),
    ];
    const out = buildStandardizedMonthlySeries(base);
    expect(out[0].zScores.shareHighSni).toBeNull();
    expect(out[1].zScores.shareHighSni).toBeNull();
    expect(out[2].zScores.shareHighSni).not.toBeNull();
    expect(out[3].zScores.shareHighSni).not.toBeNull();
    // Changing the LAST month must not change any earlier z-score.
    const changed = buildStandardizedMonthlySeries([
      ...base.slice(0, 3),
      makeRawStats("2000-04", { shareHighSni: 99 }),
    ]);
    for (let i = 0; i < 3; i++) {
      expect(changed[i].zScores.shareHighSni).toBe(out[i].zScores.shareHighSni);
    }
    // And the z-score at t uses only history < t: with values 0.1, 0.3 the
    // month-3 z is (0.5 - 0.2) / sample-std(0.1, 0.3).
    const expectedStd = Math.sqrt(((0.1 - 0.2) ** 2 + (0.3 - 0.2) ** 2) / 1);
    expect(out[2].zScores.shareHighSni).toBeCloseTo((0.5 - 0.2) / expectedStd, 12);
  });

  test("all 14 indicators are produced", () => {
    const out = buildStandardizedMonthlySeries([makeRawStats("2000-01")]);
    expect(Object.keys(out[0].values)).toHaveLength(14);
  });
});
