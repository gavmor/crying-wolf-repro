# crying-wolf-repro

A TypeScript (Bun) reproduction of the "crying wolf" bubble-detection study:
can language in _The Economist_ archive warn, in real time, that an asset-price
bubble is forming — without crying wolf at every rally?

## Two layers

The pipeline splits into two execution layers, exactly as specified:

1. **Embarrassingly parallel LLM extraction** (`src/llm-pipeline.ts`) — every
   archive article passes a Stage 1 binary market-relevance gate, then (only
   for passes) a Stage 2 structured extraction (sentiment, speculative-narrative
   intensity, cycle stage, bubble/burst probabilities, nine narrative flags),
   both via `gpt-4o-mini` at temperature 0 with Zod structured outputs.
   Results are checkpointed to a resumable JSONL cache, and the same prompts
   can be exported as OpenAI Batch API JSONL (50% cheaper, no rate-limit
   retries) via `writeBatchJsonl`.
2. **Strictly causal, deterministic econometrics** — monthly aggregation with
   exact stateless-then-stateful shrinkage (`src/indicators.ts`), rolling
   240-month (20-year) z-scores, three recursive indexes — empirical-rank (ER),
   three-pass regression filter (3PRF), and a one-factor AR(2) dynamic factor
   model with a one-sided Sherman–Morrison Kalman filter (DFM)
   (`src/indexes.ts`) — each mapped through a recursive univariate probit, then
   evaluated with LOBO AUROC, Brier score, policymaker usefulness, NSR, and
   return-predictability regressions with Newey–West HAC standard errors
   (`src/evaluate.ts`).

## Bubble catalogue

22 historical episodes (Table 1), each a 19-month window
[peak − 12, peak + 6], merged where windows overlap into **15 independent
blocks**, with the 24 months after each window excluded so crash commentary is
not scored as a false alarm. Labels end at 2013-12; later months are the
unlabeled AI-evaluation period, where 3PRF weights and probit parameters are
frozen (the DFM keeps updating).

The five stability-selected indicators (Table 2) are hardcoded:

`shareHighSni`, `shareRegulatoryWarning`, `avgSpeculativeFlags`,
`shareValuationConcern`, `shareBoomOrEuphoria`.

## Data format

No Economist archive data is included in this repository (it is proprietary).
Place it in `data/` (gitignored) as JSONL, one `RawArticle` per line:

```json
{ "id": "1843-001", "title": "...", "publishedAt": "1843-09-02", "month": "1843-09", "text": "..." }
```

`data/llm_scores_cache.jsonl` is created by the live runner and lets
interrupted runs resume without re-billing: one
`{id, month, relevant, memo?}` record per line.

## Commands

```sh
bun install
bun run src/main.ts [archive.jsonl] [cache.jsonl]   # defaults: data/economist_1843_2026.jsonl, data/llm_scores_cache.jsonl
bun run typecheck
bun run lint        # biome check
bun run format      # biome check --write
bun test
bun run check       # typecheck + lint + test
```

`bun run src/main.ts --help` prints usage. With no archive file present it
exits with a clear error instead of crashing.

## Environment

```sh
cp .env.example .env   # then set OPENAI_API_KEY
```

LLM calls cost money and need `OPENAI_API_KEY`. For the full ~796k-article
archive, prefer the Batch API: call `writeBatchJsonl(articles, 1,
"stage1.jsonl")`, submit it (splitting at the 50,000-request file limit),
filter the returned `marketRelevant: true` IDs, and repeat for Stage 2 —
cutting API spend in half and eliminating rate-limit retries. No key is
needed to *generate* the payload: `bun run src/write-batch.ts
<archive.jsonl> <out.jsonl> --stage 1 --corpus chronam` writes it from a
local JSONL (the Chronicling America pilot's Stage 1 payload is
`data/batch_stage1_chronam.jsonl`, 1,201 lines). The live runner
(`runLiveExtraction`, bounded concurrency 25) is for smaller runs or recent
articles.

## Output

`src/main.ts` prints full-sample DFM AUROC, mean LOBO AUROC, Brier score,
policymaker relative usefulness at θ = 0.8, NSR at the 90th percentile, and
the latest month's DFM bubble probability plus its Figure 2 display signal.

## Out of scope (explicitly)

- The **sparse-group-lasso stability selection (Table 2)** itself: the five
  selected indicators above are hardcoded. Reproducing Table 2 would need a
  proximal-gradient (ISTA/FISTA) solver for the sparse-group-lasso logistic
  objective across 200 random 7-vs-8 splits of the 15 blocks.
- The **Markov-switching Gibbs sampler (Appendix B)**.
- Prompt fidelity: the paper summarizes the scoring rubric rather than
  printing verbatim prompt text, so minor calibration differences in raw
  article scores are expected — the rolling 20-year z-scoring and recursive
  probit are designed to strip out level shifts and retain only temporal
  variation.

## Tooling

Bun + TypeScript (strict), Biome (format/lint), Lefthook
(`bunx lefthook install`: pre-commit runs Biome on staged files + typecheck;
pre-push runs `bun test`). CI (`.github/workflows/ci.yml`) runs
`bun install --frozen-lockfile`, typecheck, lint, and tests on push/PR to
`main`.
