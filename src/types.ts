import { z } from "zod";

export const Stage1Schema = z.object({
  marketRelevant: z
    .boolean()
    .describe(
      "True if the article contains substantive discussion of financial assets, market conditions, or economic entities.",
    ),
});

export const CycleStageSchema = z.enum([
  "none",
  "early_displacement",
  "boom",
  "euphoria",
  "distress",
  "panic",
]);

export const Stage2Schema = z.object({
  assetSentiment: z.number().min(0).max(1),
  sentimentConfidence: z.number().min(0).max(1),
  speculativeNarrativeIntensity: z.number().min(0).max(1),
  intensityConfidence: z.number().min(0).max(1),
  stage: CycleStageSchema,
  probBubbleNow: z.number().gt(0).lt(1),
  probBurstWithin6m: z.number().gt(0).lt(1),
  flags: z.object({
    retailMania: z.boolean(),
    leverageOrMargin: z.boolean(),
    ipoFrenzy: z.boolean(),
    extremePriceRuns: z.boolean(),
    highTurnover: z.boolean(),
    newParadigm: z.boolean(),
    dismissalOfRisk: z.boolean(),
    regulatoryWarning: z.boolean(),
    valuationConcern: z.boolean(),
  }),
});

export type Stage2Memo = z.infer<typeof Stage2Schema>;

export interface RawArticle {
  id: string;
  title: string;
  publishedAt: string; // YYYY-MM-DD
  month: string; // YYYY-MM
  text: string;
}

export interface ScoredArticle {
  id: string;
  month: string;
  memo: Stage2Memo;
}

export const SELECTED_5_KEYS = [
  "shareHighSni",
  "shareRegulatoryWarning",
  "avgSpeculativeFlags",
  "shareValuationConcern",
  "shareBoomOrEuphoria",
] as const;

export type SelectedIndicatorKey = (typeof SELECTED_5_KEYS)[number];

export interface MonthlyRawStats {
  month: string;
  totalArticles: number;
  relevantCount: number;
  // Sufficient statistics for exact stateless-then-stateful shrinkage calculation
  sentWeightedNum: number;
  sentWeightedDen: number;
  sentMeanRaw: number;
  sentMeanCS: number;
  sentMeanUncertainty: number;
  shareHighSent: number;
  sniWeightedNum: number;
  sniWeightedDen: number;
  sniMeanRaw: number;
  sniMeanCS: number;
  sniMeanUncertainty: number;
  shareHighSni: number;
  shareNoneOrEarly: number;
  shareBoomOrEuphoria: number;
  shareDistressOrPanic: number;
  meanProbBubbleNow: number;
  meanProbBurst6m: number;
  shareRegulatoryWarning: number;
  shareValuationConcern: number;
  avgSpeculativeFlags: number;
}

export interface MonthlyIndicators {
  month: string;
  relevantCount: number;
  values: Record<string, number>; // All 14 raw monthly indicators
  zScores: Record<string, number | null>; // Rolling 240m causal z-scores
}

export interface MonthlySeriesPoint {
  month: string;
  y: 0 | 1 | null; // null after 2013-12 (unlabeled AI evaluation period)
  eligible: boolean; // false inside 24m post-window exclusion buffer
  blockId: number | null; // 0..14 merged episode block
  indicators: MonthlyIndicators | null; // null for missing archive months (e.g., 1962)
  er: number | null;
  prf3: number | null;
  dfm: number | null;
  pEr: number | null;
  pPrf3: number | null;
  pDfm: number | null;
}
