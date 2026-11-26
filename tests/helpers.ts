import { buildCatalogueLabels, indexToMonth, monthToIndex } from "../src/catalogue.ts";
import { buildRecursiveIndexes } from "../src/indexes.ts";
import type { MonthlyIndicators, MonthlySeriesPoint, Stage2Memo } from "../src/types.ts";

/** Deterministic LCG pseudo-random generator (seeded, no Math.random in tests). */
export function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export function makeMemo(overrides: Partial<Stage2Memo> = {}): Stage2Memo {
  return {
    assetSentiment: 0.6,
    sentimentConfidence: 0.8,
    speculativeNarrativeIntensity: 0.7,
    intensityConfidence: 0.9,
    stage: "boom",
    probBubbleNow: 0.6,
    probBurstWithin6m: 0.4,
    flags: {
      retailMania: false,
      leverageOrMargin: false,
      ipoFrenzy: false,
      extremePriceRuns: false,
      highTurnover: false,
      newParadigm: false,
      dismissalOfRisk: false,
      regulatoryWarning: false,
      valuationConcern: false,
    },
    ...overrides,
  };
}

/**
 * Build ~300 synthetic monthly indicator rows starting at `startMonth`, with the
 * five selected z-scores elevated during real catalogue bubble windows so the
 * recursive probits have signal to fit. Returns the full recursive series.
 */
export function makeSyntheticSeries(startMonth = "1995-01", months = 300): MonthlySeriesPoint[] {
  const labels = buildCatalogueLabels();
  const rng = seededRng(42);
  const rows: MonthlyIndicators[] = [];
  for (let i = 0; i < months; i++) {
    const month = indexToMonth(monthToIndex(startMonth) + i);
    const { y } = labels.getLabel(month);
    const boost = y === 1 ? 1.2 : 0;
    const zScores: Record<string, number | null> = {};
    for (const key of [
      "shareHighSni",
      "shareRegulatoryWarning",
      "avgSpeculativeFlags",
      "shareValuationConcern",
      "shareBoomOrEuphoria",
    ]) {
      zScores[key] = boost + (rng() - 0.5) * 1.6;
    }
    rows.push({ month, relevantCount: 10, values: {}, zScores });
  }
  return buildRecursiveIndexes(rows, labels);
}
