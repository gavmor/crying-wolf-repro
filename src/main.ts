import fs from "node:fs";
import readline from "node:readline";
import { buildCatalogueLabels } from "./catalogue.ts";
import {
  computeAuroc,
  computeBrierScore,
  evaluateLoboAuroc,
  evaluateNoiseToSignal,
  evaluatePolicyUsefulness,
} from "./evaluate.ts";
import { buildRecursiveIndexes, toDisplayBubbleSignal } from "./indexes.ts";
import { buildStandardizedMonthlySeries, reduceMonthArticles } from "./indicators.ts";
import { runLiveExtraction } from "./llm-pipeline.ts";
import type { RawArticle, ScoredArticle } from "./types.ts";

const USAGE = `crying-wolf-repro — reproduce the "crying wolf" bubble-detection study.

Usage:
  bun run src/main.ts [archive.jsonl] [cache.jsonl]

Arguments:
  archive.jsonl   JSONL of RawArticle records (default: ./data/economist_1843_2026.jsonl)
  cache.jsonl     Resumable LLM-score cache (default: ./data/llm_scores_cache.jsonl)

Environment:
  OPENAI_API_KEY  Required for the live gpt-4o-mini extraction (Stage 1 + Stage 2).
                  For the full archive, prefer the Batch API via writeBatchJsonl
                  (see README.md); the live runner is for smaller runs.

Options:
  --help, -h      Show this help and exit.
`;

async function loadArchiveJsonl(path: string): Promise<RawArticle[]> {
  const articles: RawArticle[] = [];
  const rl = readline.createInterface({
    input: fs.createReadStream(path, "utf8"),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (line.trim()) articles.push(JSON.parse(line) as RawArticle);
  }
  return articles;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const archivePath = args[0] ?? "./data/economist_1843_2026.jsonl";
  const cachePath = args[1] ?? "./data/llm_scores_cache.jsonl";
  if (!fs.existsSync(archivePath)) {
    console.error(
      `Error: archive file not found: ${archivePath}\n` +
        `Place the Economist archive JSONL there (one RawArticle per line), or pass a path:\n` +
        `  bun run src/main.ts <archive.jsonl> [cache.jsonl]\n` +
        `No archive data is included in this repo; see data/README.md.`,
    );
    process.exit(1);
  }
  const rawArticles = await loadArchiveJsonl(archivePath);
  const { totalByMonth, scored } = await runLiveExtraction(rawArticles, cachePath);

  // Group scored Stage-2 articles by YYYY-MM
  const grouped = new Map<string, ScoredArticle[]>();
  for (const item of scored) {
    const bucket = grouped.get(item.month);
    if (bucket) bucket.push(item);
    else grouped.set(item.month, [item]);
  }

  // Stateless per-month reduction
  const sortedMonths = [...grouped.keys()].sort();
  const monthlyRaw = sortedMonths.map((month) => {
    const bucket = grouped.get(month);
    if (!bucket) throw new Error(`No scored articles for month ${month}`);
    return reduceMonthArticles(month, bucket, totalByMonth.get(month) ?? 0);
  });

  // Stateful chronological reduction (240-month shrinkage + rolling z-scores)
  const monthlyIndicators = buildStandardizedMonthlySeries(monthlyRaw);

  // Recursive ER, 3PRF, DFM & probit probabilities
  const labels = buildCatalogueLabels(12, 6, 24, "2013-12");
  const series = buildRecursiveIndexes(monthlyIndicators, labels, "2013-12");

  // Full-sample eligible diagnostics (1843–2013)
  const eligibleDfm = series.filter(
    (p) => p.eligible && p.y !== null && p.dfm !== null && p.pDfm !== null,
  );
  const dfmPoints = eligibleDfm.flatMap((pt) =>
    pt.dfm !== null && pt.pDfm !== null && pt.y !== null
      ? [{ dfm: pt.dfm, pDfm: pt.pDfm, y: pt.y }]
      : [],
  );
  const fullAuroc = computeAuroc(
    dfmPoints.map((pt) => pt.dfm),
    dfmPoints.map((pt) => pt.y),
  );
  const brier = computeBrierScore(
    dfmPoints.map((pt) => pt.pDfm),
    dfmPoints.map((pt) => pt.y),
  );

  // Temporal LOBO AUROC across the 15 merged episode blocks
  const lobo = evaluateLoboAuroc(series, labels.blocks, "dfm");
  const loboValid = lobo.flatMap((r) => (r.auroc === null ? [] : [r.auroc]));
  const meanLoboAuroc = loboValid.reduce((s, a) => s + a, 0) / loboValid.length;

  // Policymaker usefulness & NSR
  const policy80 = evaluatePolicyUsefulness(series, "dfm", 0.8);
  const nsr90 = evaluateNoiseToSignal(series, "dfm", 0.9);

  // Latest month (e.g., 2026-09 AI evaluation)
  const latest = series[series.length - 1];
  console.log({
    fullSampleDfmAuroc: Number(fullAuroc.toFixed(3)),
    meanLoboDfmAuroc: Number(meanLoboAuroc.toFixed(3)),
    dfmBrierScore: Number(brier.toFixed(3)),
    dfmRelativeUsefulnessTheta08: Number(policy80.ur.toFixed(3)),
    dfmNsr90thPct: Number(nsr90.nsr.toFixed(3)),
    latestMonth: latest.month,
    latestDfmProb: latest.pDfm ? Number(latest.pDfm.toFixed(3)) : null,
    latestDfmDisplaySignal: latest.pDfm
      ? Number(toDisplayBubbleSignal(latest.pDfm).toFixed(3))
      : null,
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
