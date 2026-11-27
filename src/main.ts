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
  bun run src/main.ts [archive.jsonl] [cache.jsonl] [--corpus economist|chronam] [--concurrency N]

Arguments:
  archive.jsonl   JSONL of RawArticle records (default: ./data/economist_1843_2026.jsonl)
  cache.jsonl     Resumable LLM-score cache (default: ./data/llm_scores_cache.jsonl)

Options:
  --corpus economist|chronam   Which prompts to use (default: economist). chronam is
                               the Chronicling America pilot: whole newspaper pages,
                               not single articles.
  --concurrency N              Live-extraction workers (default: 25; use fewer for Ollama)
  --help, -h                   Show this help and exit.

Environment:
  LLM_BASE_URL      OpenAI-compatible endpoint, e.g. http://localhost:11434/v1 for Ollama.
                    Unset = OpenAI.
  LLM_MODEL         Model name, e.g. qwen2.5:14b. Default gpt-4o-mini.
  LLM_API_KEY       Overrides OPENAI_API_KEY. Any non-empty string works for Ollama.
  LLM_STRUCTURED_OUTPUT
                    schema | json | auto (default auto). Ollama versions vary in
                    structured-output support; auto retries in JSON mode when the
                    provider rejects a JSON Schema.
  OPENAI_API_KEY    Required for the live gpt-4o-mini extraction (Stage 1 + Stage 2)
                    when no LLM_BASE_URL is set. For the full archive, prefer the
                    Batch API via writeBatchJsonl (see README.md); the live runner
                    is for smaller runs and local models.

Examples:
  # OpenAI (default)
  bun run src/main.ts data/chronam_1929-10.jsonl data/llm_scores_cache.jsonl --corpus chronam
  # Local Ollama
  LLM_BASE_URL=http://localhost:11434/v1 LLM_MODEL=qwen2.5:14b bun run src/main.ts \\
    data/chronam_1929-10.jsonl data/llm_scores_cache.jsonl --corpus chronam --concurrency 4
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
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const flag = (name: string, fallback: string) => {
    const i = rawArgs.indexOf(name);
    return i >= 0 && rawArgs[i + 1] ? rawArgs[i + 1] : fallback;
  };
  const corpus = flag("--corpus", "economist");
  if (corpus !== "economist" && corpus !== "chronam") {
    console.error(`Error: --corpus must be economist or chronam, got ${corpus}`);
    process.exit(1);
  }
  const concurrency = Number(flag("--concurrency", "25"));
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    console.error(`Error: --concurrency must be a positive integer, got ${concurrency}`);
    process.exit(1);
  }
  const positionals: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === undefined) continue;
    if (a === "--corpus" || a === "--concurrency") {
      i++; // skip the flag's value
      continue;
    }
    if (a.startsWith("--")) continue;
    positionals.push(a);
  }
  const archivePath = positionals[0] ?? "./data/economist_1843_2026.jsonl";
  const cachePath = positionals[1] ?? "./data/llm_scores_cache.jsonl";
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
  if (rawArticles.length === 0) {
    console.error(`Error: no articles in ${archivePath}`);
    process.exit(1);
  }
  const { totalByMonth, scored } = await runLiveExtraction(
    rawArticles,
    cachePath,
    concurrency,
    corpus as "economist" | "chronam",
  );
  if (scored.length === 0) {
    console.error(
      `No articles passed Stage 1 (scored ${rawArticles.length} articles, ` +
        `0 relevant). Nothing to evaluate — check the model and prompts, ` +
        `or try LLM_STRUCTURED_OUTPUT=json. Cache: ${cachePath}`,
    );
    process.exit(1);
  }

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
  // Full-sample diagnostics are meaningless on a one-month pilot slice
  // (AUROC needs both classes; z-scores need 240 months of history), so
  // report null instead of NaN. The monthly table below is the pilot's
  // actual signal: does sentiment turn before the crash month?
  const finite = (n: number) => (Number.isFinite(n) ? Number(n.toFixed(3)) : null);
  const monthly = monthlyIndicators.map((m) => ({
    month: m.month,
    total: totalByMonth.get(m.month) ?? 0,
    relevant: m.relevantCount,
    sentShrinkage: finite(m.values.sentShrinkage ?? 0),
    sniShrinkage: finite(m.values.sniShrinkage ?? 0),
    shareHighSni: finite(m.values.shareHighSni ?? 0),
    shareBoomOrEuphoria: finite(m.values.shareBoomOrEuphoria ?? 0),
    shareDistressOrPanic: finite(m.values.shareDistressOrPanic ?? 0),
    meanProbBubbleNow: finite(m.values.meanProbBubbleNow ?? 0),
    meanProbBurst6m: finite(m.values.meanProbBurst6m ?? 0),
  }));
  // NSR / policy usefulness count classified points; on a slice too short
  // for any classification they return a degenerate 0, not a measurement.
  const classified = nsr90.tp + nsr90.fp + nsr90.fn + nsr90.tn;
  console.log({
    fullSampleDfmAuroc: dfmPoints.length > 0 ? finite(fullAuroc) : null,
    meanLoboDfmAuroc: loboValid.length > 0 ? finite(meanLoboAuroc) : null,
    dfmBrierScore: dfmPoints.length > 0 ? finite(brier) : null,
    dfmRelativeUsefulnessTheta08: classified > 0 ? finite(policy80.ur) : null,
    dfmNsr90thPct: classified > 0 ? finite(nsr90.nsr) : null,
    latestMonth: latest.month,
    latestDfmProb: latest.pDfm ? Number(latest.pDfm.toFixed(3)) : null,
    latestDfmDisplaySignal: latest.pDfm
      ? Number(toDisplayBubbleSignal(latest.pDfm).toFixed(3))
      : null,
    monthly,
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
