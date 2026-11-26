import type { MonthlyIndicators, MonthlyRawStats, ScoredArticle } from "./types.ts";

export function reduceMonthArticles(
  month: string,
  articles: readonly ScoredArticle[],
  totalArticles: number,
  cutoff = 0.5,
): MonthlyRawStats {
  const acc = articles.reduce(
    (s, { memo }) => {
      const f = memo.flags;
      const excessFlags =
        Number(f.retailMania) +
        Number(f.leverageOrMargin) +
        Number(f.ipoFrenzy) +
        Number(f.extremePriceRuns) +
        Number(f.highTurnover) +
        Number(f.newParadigm) +
        Number(f.dismissalOfRisk);

      s.n += 1;
      s.sentWNum += memo.sentimentConfidence * memo.assetSentiment;
      s.sentWDen += memo.sentimentConfidence;
      s.sentRaw += memo.assetSentiment;
      s.sentUnc += 1 - memo.sentimentConfidence;
      s.highSent += Number(memo.assetSentiment > cutoff);
      s.sniWNum += memo.intensityConfidence * memo.speculativeNarrativeIntensity;
      s.sniWDen += memo.intensityConfidence;
      s.sniRaw += memo.speculativeNarrativeIntensity;
      s.sniUnc += 1 - memo.intensityConfidence;
      s.highSni += Number(memo.speculativeNarrativeIntensity > cutoff);
      s.noneEarly += Number(memo.stage === "none" || memo.stage === "early_displacement");
      s.boomEuph += Number(memo.stage === "boom" || memo.stage === "euphoria");
      s.distPanic += Number(memo.stage === "distress" || memo.stage === "panic");
      s.probBubble += memo.probBubbleNow;
      s.probBurst += memo.probBurstWithin6m;
      s.regWarn += Number(f.regulatoryWarning);
      s.valConcern += Number(f.valuationConcern);
      s.flagsTotal += excessFlags;
      return s;
    },
    {
      n: 0,
      sentWNum: 0,
      sentWDen: 0,
      sentRaw: 0,
      sentUnc: 0,
      highSent: 0,
      sniWNum: 0,
      sniWDen: 0,
      sniRaw: 0,
      sniUnc: 0,
      highSni: 0,
      noneEarly: 0,
      boomEuph: 0,
      distPanic: 0,
      probBubble: 0,
      probBurst: 0,
      regWarn: 0,
      valConcern: 0,
      flagsTotal: 0,
    },
  );
  const n = Math.max(acc.n, 1);
  return {
    month,
    totalArticles,
    relevantCount: acc.n,
    sentWeightedNum: acc.sentWNum,
    sentWeightedDen: acc.sentWDen,
    sentMeanRaw: acc.sentRaw / n,
    sentMeanCS: acc.sentWNum / n,
    sentMeanUncertainty: acc.sentUnc / n,
    shareHighSent: acc.highSent / n,
    sniWeightedNum: acc.sniWNum,
    sniWeightedDen: acc.sniWDen,
    sniMeanRaw: acc.sniRaw / n,
    sniMeanCS: acc.sniWNum / n,
    sniMeanUncertainty: acc.sniUnc / n,
    shareHighSni: acc.highSni / n,
    shareNoneOrEarly: acc.noneEarly / n,
    shareBoomOrEuphoria: acc.boomEuph / n,
    shareDistressOrPanic: acc.distPanic / n,
    meanProbBubbleNow: acc.probBubble / n,
    meanProbBurst6m: acc.probBurst / n,
    shareRegulatoryWarning: acc.regWarn / n,
    shareValuationConcern: acc.valConcern / n,
    avgSpeculativeFlags: acc.flagsTotal / n,
  };
}

function meanAndStd(vals: readonly number[]): { mean: number; std: number } {
  const n = vals.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += vals[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = vals[i] - mean;
    sq += d * d;
  }
  // Sample std (ddof = 1)
  return { mean, std: Math.sqrt(sq / Math.max(n - 1, 1)) };
}

/**
 * Chronological stateful `.reduce()` across months:
 * 1. Computes trailing 240-month prior means for shrinkage averages.
 * 2. Computes all 14 raw monthly indicators.
 * 3. Standardizes each indicator against its trailing 240-month history (min 2 months).
 *
 * Shrinkage factorization (Eq. 3): x_t^s = (1/N_t) sum_a [c_a s_a + (1 - c_a) m_{t-1}]
 *   = (1/N_t) sum_a c_a s_a + m_{t-1} * (1/N_t) sum_a (1 - c_a)
 * where the first term is sentMeanCS / sniMeanCS and the second factor is
 * sentMeanUncertainty / sniMeanUncertainty, both collected statelessly above.
 */
export function buildStandardizedMonthlySeries(
  sortedMonthlyStats: readonly MonthlyRawStats[],
  windowMonths = 240,
  minHistory = 2,
): MonthlyIndicators[] {
  interface ReducerState {
    sentRawHist: number[];
    sniRawHist: number[];
    indicatorHist: Record<string, number[]>;
    output: MonthlyIndicators[];
  }
  const finalState = sortedMonthlyStats.reduce<ReducerState>(
    (state, m) => {
      const priorSentWindow = state.sentRawHist.slice(-windowMonths);
      const priorSniWindow = state.sniRawHist.slice(-windowMonths);
      const mSentPrev =
        priorSentWindow.length > 0
          ? priorSentWindow.reduce((a, b) => a + b, 0) / priorSentWindow.length
          : m.sentMeanRaw;
      const mSniPrev =
        priorSniWindow.length > 0
          ? priorSniWindow.reduce((a, b) => a + b, 0) / priorSniWindow.length
          : m.sniMeanRaw;
      const values: Record<string, number> = {
        sentWeighted: m.sentWeightedDen > 0 ? m.sentWeightedNum / m.sentWeightedDen : 0,
        sentShrinkage: m.sentMeanCS + mSentPrev * m.sentMeanUncertainty,
        shareHighSent: m.shareHighSent,
        sniWeighted: m.sniWeightedDen > 0 ? m.sniWeightedNum / m.sniWeightedDen : 0,
        sniShrinkage: m.sniMeanCS + mSniPrev * m.sniMeanUncertainty,
        shareHighSni: m.shareHighSni,
        shareNoneOrEarly: m.shareNoneOrEarly,
        shareBoomOrEuphoria: m.shareBoomOrEuphoria,
        shareDistressOrPanic: m.shareDistressOrPanic,
        meanProbBubbleNow: m.meanProbBubbleNow,
        meanProbBurst6m: m.meanProbBurst6m,
        shareRegulatoryWarning: m.shareRegulatoryWarning,
        shareValuationConcern: m.shareValuationConcern,
        avgSpeculativeFlags: m.avgSpeculativeFlags,
      };
      const zScores: Record<string, number | null> = {};
      for (const [key, val] of Object.entries(values)) {
        let hist = state.indicatorHist[key];
        if (!hist) {
          hist = [];
          state.indicatorHist[key] = hist;
        }
        if (hist.length >= minHistory) {
          const slice = hist.slice(-windowMonths);
          const { mean, std } = meanAndStd(slice);
          zScores[key] = std > 1e-12 ? (val - mean) / std : 0;
        } else {
          zScores[key] = null;
        }
        hist.push(val);
      }
      state.sentRawHist.push(m.sentMeanRaw);
      state.sniRawHist.push(m.sniMeanRaw);
      state.output.push({ month: m.month, relevantCount: m.relevantCount, values, zScores });
      return state;
    },
    { sentRawHist: [], sniRawHist: [], indicatorHist: {}, output: [] },
  );
  return finalState.output;
}
