# Data (not committed)

This directory is gitignored. Place the input files here:

- `economist_1843_2026.jsonl` — the Economist archive, one `RawArticle` JSON object
  per line: `{ "id": string, "title": string, "publishedAt": "YYYY-MM-DD",
  "month": "YYYY-MM", "text": string }`.
- `chronam_1929-10.jsonl` — Chronicling America pilot slice (Oct 1929,
  page-as-article baseline), one `RawArticle` per line; written by
  `bun run src/fetch-chronam.ts` (see `docs/chronicling-america-pilot.md`).
  Public-domain OCR, no licence restriction; still gitignored with the rest
  of `data/` because it is a large derived corpus, not source.
- `llm_scores_cache.jsonl` — created/appended by the live runner
  (`runLiveExtraction`); one `{ id, month, relevant, memo? }` record per line.
  Re-running resumes from this cache instead of re-calling the API.

No Economist archive data is included in this repository (it is proprietary).
The Batch API JSONL files produced by `writeBatchJsonl` (e.g. `stage1.jsonl`,
`stage2.jsonl`) can also live here while in flight.
