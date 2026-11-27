# crying-wolf-repro

A TypeScript (Bun) reproduction of the "crying wolf" bubble-detection study:
can language in _The Economist_ archive warn, in real time, that an asset-price
bubble is forming — without crying wolf at every rally?

The pipeline has two layers, exactly as specified:

1. **Embarrassingly parallel LLM extraction** (`src/llm-pipeline.ts`) — every
   archive article passes a Stage 1 binary market-relevance gate, then (only
   for passes) a Stage 2 structured extraction (sentiment, speculative-narrative
   intensity, cycle stage, bubble/burst probabilities, nine narrative flags),
   both at temperature 0 with Zod structured outputs. Results are checkpointed
   to a resumable JSONL cache, and the same prompts can be exported as OpenAI
   Batch API JSONL (50% cheaper, no rate-limit retries) via `writeBatchJsonl`.
2. **Strictly causal, deterministic econometrics** — monthly aggregation with
   exact stateless-then-stateful shrinkage (`src/indicators.ts`), rolling
   240-month (20-year) z-scores, three recursive indexes — empirical-rank (ER),
   three-pass regression filter (3PRF), and a one-factor AR(2) dynamic factor
   model with a one-sided Sherman–Morrison Kalman filter (DFM)
   (`src/indexes.ts`) — each mapped through a recursive univariate probit, then
   evaluated with LOBO AUROC, Brier score, policymaker usefulness, NSR, and
   return-predictability regressions with Newey–West HAC standard errors
   (`src/evaluate.ts`).

## Quickstart

```sh
git clone https://github.com/gavmor/crying-wolf-repro.git
cd crying-wolf-repro
bun install
cp .env.example .env   # then fill in what you use (see below)
```

### Option A — local Ollama (free, no key)

```sh
ollama pull <your-model>            # whichever model you want to run
ollama serve                     # if it isn't already running
```

Then in `.env` (or inline on the command line):

```sh
LLM_BASE_URL=http://localhost:11434/v1
LLM_MODEL=<your-model>
```

No API key is needed — any non-empty value works, and the runner fills in
`"ollama"` when no key is set. Use a low concurrency for a local model
(`--concurrency 4`); the default of 25 is tuned for the OpenAI API.

### Option B — OpenAI

Set `OPENAI_API_KEY` in `.env` and leave `LLM_BASE_URL` unset. The live
runner uses `gpt-4o-mini` by default. For the full ~796k-article archive,
prefer the Batch API instead: `bun run src/write-batch.ts <archive.jsonl>
<out.jsonl> --stage 1 --corpus economist` writes the payload with no key and
no network (split at the 50,000-request file limit), then filter the returned
`marketRelevant: true` IDs and repeat for Stage 2 — half the spend, no
rate-limit retries.

### Run the Chronicling America pilot (October 1929)

The repo ships a ready-made pilot corpus: 1,201 pages of October 1929
newspapers from the Library of Congress, fetched with `src/fetch-chronam.ts`
(see `docs/chronicling-america-pilot.md` for the full story, including the two
fetch bugs found and fixed along the way). To run the Stage 1/2 baseline on
it with Ollama:

```sh
bun run src/main.ts data/chronam_1929-10.jsonl data/llm_scores_cache.jsonl \
  --corpus chronam --concurrency 4
```

`--corpus chronam` selects the pilot prompts, which are adapted to whole
newspaper pages (mixed content, ALL-CAPS inline headlines, OCR noise) and
explicitly exclude the livestock-"stock" / wholesale-"market" false positive
found by hand-scoring (see `docs/chronam-sample-scores.json`).

Scores land in `data/llm_scores_cache.jsonl` as you go, so an interrupted run
resumes without re-scoring: just re-run the same command. The run prints a
`monthly` table (relevant count, sentiment, speculative intensity, bubble
probabilities per month) plus the full-sample diagnostics. On a one-month
pilot slice the full-sample diagnostics are `null` — AUROC needs both classes
and the z-scores need 240 months of history — and the monthly table is the
actual signal: does sentiment turn before the crash month?

### Verify a fetch before scoring it

A fetch is only complete when three numbers agree — records, unique ids, and
distinct texts (md5 of the text). Identical text under different ids means
the fetch repeated one page (that bug cost us one full re-fetch). The
`data/` files are gitignored; regenerate or re-verify them with:

```sh
bun run src/fetch-chronam.ts --month 1929-10 --resume --concurrency 10
```

## Environment

| Variable                | Default          | Meaning                                                                 |
| ----------------------- | ---------------- | ----------------------------------------------------------------------- |
| `LLM_BASE_URL`          | _(OpenAI)_       | OpenAI-compatible endpoint, e.g. `http://localhost:11434/v1` for Ollama |
| `LLM_MODEL`             | `gpt-4o-mini`    | Model name (your choice)                                                |
| `LLM_API_KEY`           | `OPENAI_API_KEY` | Overrides `OPENAI_API_KEY`; any non-empty string works for Ollama       |
| `LLM_STRUCTURED_OUTPUT` | `auto`           | `schema` \| `json` \| `auto` (see below)                                |
| `OPENAI_API_KEY`        | —                | Required when no `LLM_BASE_URL` is set                                  |

**Structured outputs.** `schema` is the OpenAI path: the SDK sends a JSON
Schema and the provider enforces it. Ollama's support for that varies by
version, so `json` uses plain JSON mode (`response_format: json_object`) plus
client-side Zod validation instead, and `auto` (the default) tries the schema
first and retries in JSON mode when the provider rejects it — with a one-line
warning so you know which mode actually ran. If a run fails with a
structured-output error, re-run with `LLM_STRUCTURED_OUTPUT=json`.

## Commands

```sh
bun install
bun run src/main.ts [archive.jsonl] [cache.jsonl] [--corpus economist|chronam] [--concurrency N]
bun run typecheck
bun run lint        # biome check
bun run format      # biome check --write
bun test
bun run check       # typecheck + lint + test
```

`bun run src/main.ts --help` prints usage with examples. With no archive file
present it exits with a clear error instead of crashing.

## Project layout

```
src/
  main.ts            CLI: extraction -> monthly indicators -> indexes -> probit -> evaluation
  llm-pipeline.ts    Stage 1/2 prompts (economist + chronam), live runner, Batch export
  fetch-chronam.ts   Chronicling America fetcher (search checkpoints, resume, distinctness-safe)
  write-batch.ts     Build a Batch API payload from a local JSONL, no key needed
  jsonl.ts           Shared JSONL reader (main.ts, write-batch.ts)
  catalogue.ts       22 bubble episodes -> 15 merged blocks, 19-month windows, 24-month exclusion
  indicators.ts      Monthly aggregation + 240-month causal z-scores
  indexes.ts         Recursive ER / 3PRF / DFM + probit probabilities
  evaluate.ts        AUROC, Brier, LOBO AUROC, NSR, policy usefulness, return regressions
  types.ts           Zod Stage 1/2 schemas, RawArticle / ScoredArticle
tests/               40 deterministic tests, no API calls (incl. an Ollama stub-server test)
docs/
  chronicling-america-pilot.md   The pilot: plan, fetch saga, hand-scored sample, status
  chronam-sample-scores.json     Six pages hand-scored against the real OCR
data/                Gitignored. Corpus JSONL, score cache, Batch payloads. See data/README.md
```

## Data format

No Economist archive data is included in this repository (it is proprietary).
Place it in `data/` (gitignored) as JSONL, one `RawArticle` per line:

```json
{ "id": "1843-001", "title": "...", "publishedAt": "1843-09-02", "month": "1843-09", "text": "..." }
```

`data/llm_scores_cache.jsonl` is created by the live runner and lets
interrupted runs resume without re-billing: one
`{id, month, relevant, memo?}` record per line.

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

## Output

`src/main.ts` prints full-sample DFM AUROC, mean LOBO AUROC, Brier score,
policymaker relative usefulness at θ = 0.8, NSR at the 90th percentile, the
latest month's DFM bubble probability plus its Figure 2 display signal, and a
`monthly` array (one row per month: totals, relevant count, sentiment and
speculative-intensity shrinkage means, boom/euphoria and distress/panic
shares, mean bubble/burst probabilities).

## Troubleshooting

- **`The OPENAI_API_KEY environment variable is missing`** — either set
  `OPENAI_API_KEY` (OpenAI path) or set `LLM_BASE_URL` to your Ollama server
  (the runner then needs no real key).
- **Ollama rejects a request / structured-output error** — re-run with
  `LLM_STRUCTURED_OUTPUT=json`. If the model still returns bad JSON, try a
  larger or newer instruct model; small models are the usual cause.
- **Slow on Ollama** — lower `--concurrency` (2–4 for one GPU, 1 for CPU);
  a 1,201-page slice is ~8M input tokens.
- **loc.gov fetch stalls or 404s mid-search** — that is the live index
  shifting under pagination, not your connection. The fetcher treats it as
  end-of-results and fetches what it has; re-run with `--resume` to recover
  skipped pages. State the search tail gap (found vs nominal hits) plainly
  instead of rounding it away.
- **A fetch "completes" suspiciously fast** — run the distinctness check
  (records vs unique ids vs distinct texts). A dropped page selector once
  returned the same front page for every page in an issue.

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

## Libraries used — and what stays hand-rolled

The numerics use FOSS libraries where one actually fits, verified to match
the hand-rolled code (max diff ~1e-14 on the synthetic series):

- **simple-statistics** (MIT, no deps): `mean` and `sampleStandardDeviation`
  for the rolling z-scores, `mean` for the Brier score. Note:
  `standardDeviation` is the _population_ std — the code uses
  `sampleStandardDeviation` (ddof = 1).
- **ml-matrix** (MIT): matrix inverse (OLS), eigendecomposition for the DFM
  loadings (replaces a 30-iteration power iteration), and the OLS algebra in
  `olsWithNeweyWest`.
- **node:util `parseArgs`** (stdlib): CLI flags in `main.ts`; unknown flags
  now fail loudly instead of being silently ignored.

What has no suitable library and stays hand-rolled, by design:

- **Recursive probit IRLS** — no maintained JS probit fitter. The one
  candidate, `@sipemu/anofox-regression` (WASM), would swap in a different
  fitter with different convergence/clamping semantics.
- **One-sided Sherman–Morrison Kalman filter** — general KF libraries
  (`kalman-filter`, `kalmanjs`) don't match the spec's rank-1 update,
  missing-month handling, and AR(2) state space.
- **Newey–West HAC standard errors** — no JS library implements them.
- **3PRF, LOBO AUROC, NSR, policy usefulness** — spec-specific evaluation.
- **Normal CDF** — the Abramowitz & Stegun 7.1.26 implementation (max error
  1.5e-7) beats simple-statistics' z-table approximation.
- **AUROC** — simple-statistics 8 has no ROC/AUC export; the Mann–Whitney
  tie rule (0.5 per tie) is pinned by tests.
