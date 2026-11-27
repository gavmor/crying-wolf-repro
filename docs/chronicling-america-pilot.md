# Chronicling America pilot — 1929 window

Date: 2026-11-26. Status: probed live against the loc.gov API; fetch path verified
end to end on one real page. Nothing downloaded at scale yet.

## Goal

Run the crying-wolf pipeline on a Chronicling America (CA) corpus as a pilot:
fetch → segment → Stage 1/2 LLM scoring → monthly sentiment → probit/AUROC
on the 1929 episode. This validates the mechanics end to end on a corpus we
can actually download, unlike the Economist archive (Gale, institutional-only)
and ProQuest Historical NYT (100-article batch exports, no bulk route).

## Corpus definition (verified live)

Search endpoint (loc.gov JSON API, no key):

```
https://www.loc.gov/collections/chronicling-america/?q=stock+market&dates=1929&fo=json
```

Counts measured 2026-11-26 from this VM:

| Query                                           | Pages |
| ----------------------------------------------- | ----- |
| `q=stock market`, `dates=1929`                  | 6,704 |
| `q=stock market`, `dates=1929-10` (crash month) | 575   |

Parameter notes (learned the hard way — the NDNP README's parameter names
do not all work on the live collections endpoint):

- `q=` works for keyword search. `qs=` / `ops=` are ignored.
- `dates=YYYY` and `dates=YYYY-MM` filter correctly.
- `start_date=` / `end_date=` are **ignored** (returned 1.3M total with
  out-of-range dates). `front_pages_only=` likewise had no effect in the
  test — do not rely on it; verify again if needed.
- Search queries with >100,000 results are too big for the API; facet down
  (by year/month, by title via `fa=number_lccn:…`).
- The API is slow from this VM (~30–60 s per search query; page fetches
  ~2–10 s) and occasionally drops connections mid-response
  (`IncompleteRead`) — retry with resume/partial handling.

## Fetch path (verified on a real page)

1. Search JSON → result `id`, e.g.
   `http://www.loc.gov/resource/sn83045462/1929-10-24/ed-1/?sp=12`
   (Evening Star, Washington D.C., Oct 24, 1929 — Black Thursday).
2. Page JSON (`?fo=json`) → `resource.fulltext_file`, a tile.loc.gov
   word-coordinates-service URL with `full_text=1`.
3. That returns JSON `{segment: {full_text: "..."}}` — one flat OCR string
   per page. Sample page: 23,167 bytes, opening
   "TRADE HELD SOUND IN SPITE OF BREAKS / Speculation, Not Actual
   Conditions, Seen Cause of Recent Market Declines."
4. Same service with `format=alto_xml` returns ALTO XML (word coordinates)
   — the raw material for layout-based segmentation.

## The page-to-article problem

CA's unit is the **page**, not the article. The OCR is one flat string:
headlines inline in ALL CAPS, no article boundaries, words split by
end-of-line hyphenation ("Con\nditions"), period OCR noise
("©ritatlve opinions"). The pipeline's `RawArticle` expects one article
with a title and text, so something must bridge page → article.

Three options, in the order to try them:

**A. Page-as-article (baseline, do first).** Treat each page's OCR as one
document. Stage 1's gate will pass most pages containing market talk.
Signal is diluted by unrelated content on the same page (ads, other news,
wire tables), biasing toward "no warning". Cheap, and it gets the whole
pipeline running end to end on the 575-page October slice.

**B. ALTO-layout segmentation.** Parse the ALTO XML (word coordinates,
TextBlock/TextLine), detect headline blocks (large font / all-caps lines)
and split into column blocks. No model cost, moderate effort, error-prone
on 1929 layouts (multi-column, continued stories, jumps).

**C. LLM segmentation.** Feed page OCR (+ block structure) to GPT-4o-mini
and ask for article splits with headlines. Best quality; cost scales with
pages. At 4o-mini rates the 575-page October slice is the right size to
learn the true cost before committing to the 6,704-page year.

Recommendation: A on Oct 1929 first, then C on the same 575 pages to
measure what segmentation buys, then decide whether to scale to the full
year.

## Pipeline mapping

- `RawArticle.id` = `lccn/date/ed/sp`, e.g. `sn83045462/1929-10-24/ed-1/sp-12`
- `month` = `YYYY-MM` from the issue date
- `title` = null at page level; headline from segmentation under B/C
- `text` = page OCR (A) or segmented article text (B/C)

## Evaluation honesty

1929 is a single episode (peak Oct 1929; the paper's window is
[peak−12, peak+6] = Oct 1928–Apr 1930). A one-episode pilot **cannot**
produce an AUROC — it validates fetch → score → monthly-sentiment, and
the test is qualitative: does sentiment turn before Oct 1929? A real
AUROC needs more episodes. CA's range (1789–1963) covers 1857, 1873,
1906, 1925 and 1929 in principle, but title availability varies by year
and must be verified per episode before promising a multi-episode run.

## Corpus caveats

- **Multi-paper, DC-skewed.** The top 50 results for 1929 "stock market"
  are dominated by the Washington Evening Star and Washington Times.
  New York financial-press coverage in CA is thin for 1929 (The Sun ends
  1916, NY Tribune 1924). No single consistent editorial voice, unlike
  the Economist design — a design difference, not a pilot blocker.
- **OCR quality** is 1929-newspaper OCR: usable, with the noise noted above.

## Next steps

1. Write the fetch script: search → pages → `data/chronam_1929.jsonl`
   (start with the 575-page October slice).

## Fetch script (2026-11-26, built after the plan above)

`src/fetch-chronam.ts` — search → page JSON → `resource.fulltext_file` →
`data/chronam_<month>.jsonl`, one `RawArticle` per page, with retries,
`--resume`, `--limit`, and `--count-only`. Smoke-tested on 3 real October
pages (Evening Star Oct 20/24/30): all 3 wrote valid `RawArticle` records,
~36–39 KB of OCR each.

Two corrections to the plan above, found while building it:

- **Fulltext JSON shape.** The live response is
  `{ "<segment-path>": { full_text, height, width } }`, not
  `{ segment: { full_text } }`. The script accepts both shapes.
- **Hit counts are unstable and larger than first measured.** The same
  `q=stock market, dates=1929-10` query returned 575 in the first probe,
  then 1,509, then 1,841, then 1,922 across runs minutes apart (and
  `dates=1929` returned 6,704, then 13,243). Treat `search.hits` as rough
  sizing only — the script
  walks pagination to completion and reports the live count per run, so
  the October slice is ~1,500–1,800 pages, not 575. That roughly triples
  the Stage 1/2 scoring cost versus the first estimate; re-price the LLM
  segmentation step (option C) on the real page count before scaling.

Also learned: a browser User-Agent header is required (a bare fetch got a
503 once); the search is slow (~30–60 s per search page) and the full
October fetch at concurrency 3 will take on the order of half an hour.

### First full run failed, script fixed (2026-11-26 ~19:00)

The first full October run died after ~22 min at search page 19 with
`HTTP 404` for `sp=19`, having collected 1,800 hits in memory and written
nothing — the search phase had no checkpoint and any fetch failure was
fatal. Cause: loc.gov's live hit count shifts between requests (page 1
said 704 total; pagination kept yielding pages past that), so the result
set shrank under pagination and the `next` link 404'd. Fix, in the
script: a 404 deep in search pagination is now end-of-results, not
fatal; search hits are checkpointed to `<out>.search.json` after every
page (with dedupe by id) and `--resume` continues from the saved next
URL; an empty search page also ends pagination. `bun run check` green
after the fix (29 tests). Relaunched ~19:15 with `--resume`; the
half-hour estimate above is now roughly an hour (search ~20 min +
~1,800 page fetches at concurrency 3).

### Parallel restart 503'd, search failures now non-fatal (2026-11-26 ~20:00)

Restarting at concurrency 10 with `--resume` died in ~90 s: resuming the
search from the checkpoint's saved next URL (`sp=15`) got HTTP 503 three
times in a row. Nothing new was written (383 records, last line verified
intact). Note the 503 came on a single search request, before any
10-wide page fetching started — so the concurrency bump didn't cause it;
loc.gov was throttling/overloaded after an hour of hammering. Fix: any
404/429/5xx on a search page, once hits exist, now ends the search
instead of killing the run, and the fetch proceeds with the hits in
hand. Relaunched after a 2-minute pause, still concurrency 10.

### Fetch complete (2026-11-26 20:53)

`data/chronam_1929-10.jsonl`: **1,199 records**, 32.4 MB, 31.0M OCR chars,
all unique ids, all Oct 1929 (Oct 1–31), 0 unparseable lines. The resumed
search reached 1,201 hits before a 404 ended it (nominal live total
1,838); 383 resumed + 816 written, 2 skipped (one 503, one dropped
connection — recoverable with `--resume`). The ~637-page tail gap stands
as a known limitation of this slice.

2. Run the page-as-article baseline (option A) through Stage 1/2.
3. Compare LLM segmentation (option C) on the same slice.
4. Then decide: scale to the full 1929 year, or add earlier episodes.

### Fetch bug: `sp` dropped, corpus was 503 distinct pages, not 1,199 (2026-11-26 ~21:20)

While preparing the hand-scored sample, a duplicate check (md5 of `text`)
found **1,199 records but only 503 distinct texts** — 297 duplicate groups,
696 extra copies. Verified live: `fetchOnePage` built the page URL from
`new URL(result.id).pathname`, which strips the query string, so the
`?sp=<n>` page selector was lost and every page in an issue returned the
issue's default page (sp=1, the front page). Live check on the Oct 24
Evening Star: no-sp URL == sp=1 URL == corpus sp-1 text (36,491 chars,
weather box), while sp=12 is a different page (21,833 chars, "TRADE HELD
SOUND"). Fix: preserve `sp` in the page URL (`?sp=<n>&fo=json`).
The bad JSONL was deleted and the fetch relaunched with `--resume`
(search checkpoint reused, all 1,199 pages re-fetched fresh, concurrency
10). **The 20:53 "fetch complete" report is retracted for this reason.**
After the re-fetch, re-run the md5 distinct-text check before any scoring.

### Hand-scored sample (2026-11-26 ~21:30)

Muse hand-scored 6 pages with the paper's Stage 1/2 rules (source corrected
to American newspaper pages): 5 genuine front pages from the pre-fix
corpus (their text is real — the default page is sp=1, verified live) plus
the Oct 24 p.12 market page, live-fetched with `sp` preserved. Full memos
in `docs/chronam-sample-scores.json`. Results: Oct 3 Watauga fails Stage 1
(it matched "stock market" on livestock "stock" + wholesale "market");
Oct 15 passes weakly on one business quote; Oct 24 front is `panic`
(probBubbleNow 0.75); Oct 24 market page is `distress` (0.8); Oct 29 is
`distress` (0.55); Oct 31 is `distress` with a relief rally (0.45). The
qualitative arc tracks the crash. Two pilot findings: page-as-article
dilution is severe (Oct 15 passes on ~5% of its text) so segmentation
(option C) is necessary, not optional; and the Stage 1/2 system prompts
still say "from The Economist" and need a Chronicling America variant.

### Re-fetch complete and verified clean (2026-11-26 22:29)

`data/chronam_1929-10.jsonl`: **1,198 records, 1,198 unique ids, 1,198
distinct texts — 0 duplicate groups, 0 extra copies.** All Oct 1929
(Oct 1–31), 31.1M OCR chars, 0 unparseable lines, 32.6 MB. 3 skipped
(all dropped connections, recoverable with `--resume`). 80 papers
represented; Evening Star 254, Washington Times 97. Spot check: the
formerly-duplicated Oct 24 p.12 is now the real "TRADE HELD SOUND"
page (21,833 chars). The corpus is valid for scoring. Next step remains
the Stage 1/2 baseline, which needs an OpenAI key.

### Skipped pages recovered; ChronAm prompts; Stage 1 batch ready (2026-11-27 morning)

- **Corpus now complete: 1,201 records, 1,201 unique ids, 1,201 distinct
  texts.** A `--resume` pass (search checkpoint reused, sp=17 404'd and
  ended the search cleanly) fetched the 3 skipped pages, 3/3 written,
  0 skipped. No tail-chasing was done: the ~637-page search tail gap
  stands.
- **ChronAm prompt variant landed in `src/llm-pipeline.ts`.** Both Stage 1
  and Stage 2 now take a `corpus` parameter (`"economist"` default, the
  paper's prompts verbatim; `"chronam"` for this pilot). The ChronAm
  prompts name Chronicling America / American newspaper pages, warn that
  one input is a whole page of mixed content with inline ALL-CAPS
  headlines and OCR noise, and explicitly exclude livestock "stock" and
  wholesale "market" (the Oct 3 Watauga false positive). The user prompt
  labels the paper as `Newspaper:` and the id as `Page:` instead of
  `Title:`. Two new tests pin this (no "Economist" in ChronAm system
  prompts; default still the Economist repro). `bun run check` green,
  31 tests.
- **Stage 1 Batch payload generated, no key needed:**
  `bun run src/write-batch.ts data/chronam_1929-10.jsonl
  data/batch_stage1_chronam.jsonl --stage 1 --corpus chronam` →
  `data/batch_stage1_chronam.jsonl`, 1,201 lines, ~7.8M input tokens
  (≈31.2M chars). At 4o-mini Batch rates that is roughly $0.60 of input
  for Stage 1; Stage 2 is generated the same way (`--stage 2`) once
  Stage 1 returns, and only runs on the pages that pass. The file is
  gitignored (it embeds the full OCR); regenerate it any time with the
  command above.
- Also fixed while here: `biome.json` now ignores `data/**` (the 4.8 MB
  search checkpoint tripped Biome's 1 MB warning), and
  `docs/chronam-sample-scores.json` is Biome-formatted.
- Still blocking the baseline run itself: the OpenAI key (live runner or
  Batch upload). When it lands, the Stage 1 batch file is ready to
  submit as-is.
