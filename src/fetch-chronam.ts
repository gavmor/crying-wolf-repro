/**
 * Fetch a Chronicling America (Library of Congress) slice into RawArticle JSONL.
 *
 * Implements step 1 of docs/chronicling-america-pilot.md: search the loc.gov
 * JSON API for a keyword + month, then for each hit fetch the page JSON,
 * follow resource.fulltext_file to the tile.loc.gov word-coordinates
 * service, and write one RawArticle per page (page-as-article baseline).
 *
 * Live-API facts baked in here (verified 2026-11-26 from this VM):
 * - A browser User-Agent header is required; a bare fetch once got a 503.
 * - `dates=YYYY-MM` filters correctly; `start_date`/`end_date` are ignored.
 * - Search pagination follows `pagination.next`; `c` is results per page.
 * - Page JSON lives at the https version of the result id + `?fo=json`
 *   (the http id 301-redirects; fetch follows it, but use https directly).
 * - fulltext JSON is `{ "<segment-path>": { full_text, height, width } }`
 *   — NOT `{ segment: { full_text } }` as the pilot doc first guessed.
 *   Both shapes are accepted defensively.
 * - The API is slow (~30-60 s per search page, ~1-10 s per page fetch)
 *   and occasionally drops connections — every fetch retries with backoff.
 *
 * Counts measured live 2026-11-26 differ from the pilot doc's first probe:
 * `q=stock market, dates=1929-10` returns 1,509 hits (doc said 575) and
 * `dates=1929` returns 13,243 (doc said 6,704). The script reports the
 * live count before fetching, so a stale estimate can't silently size a run.
 *
 * 2026-11-26 first full run died at search page 19 (HTTP 404) after
 * collecting 1,800 hits in memory and writing nothing. The live hit
 * count shifts between requests, so a 404 deep in pagination is now
 * treated as end-of-results, search hits are checkpointed to
 * <out>.search.json after every page, and --resume continues from it.
 *
 * Usage:
 *   bun run src/fetch-chronam.ts [--query "stock market"] [--month 1929-10]
 *     [--limit N] [--out data/chronam_1929-10.jsonl] [--concurrency 3]
 *     [--resume] [--count-only]
 *
 * Output is gitignored (see data/README.md); re-running with --resume
 * skips ids already in the output file.
 */

import fs from "node:fs";
import path from "node:path";
import type { RawArticle } from "./types.ts";

const USAGE = `fetch-chronam — fetch Chronicling America pages as RawArticle JSONL.

Usage:
  bun run src/fetch-chronam.ts [--query "stock market"] [--month 1929-10]
    [--limit N] [--out data/chronam_1929-10.jsonl] [--concurrency 3]
    [--resume] [--count-only]

Options:
  --query TEXT       Search query (default: "stock market")
  --month YYYY-MM    Month to fetch (default: 1929-10)
  --limit N          Max pages to fetch (default: 0 = all hits)
  --out FILE         Output JSONL (default: data/chronam_<month>.jsonl)
  --concurrency N    Page-fetch workers (default: 3)
  --resume           Continue from <out>.search.json / skip ids already on disk
  --count-only       Print the hit count and exit without fetching
  --help, -h         Show this help and exit.
`;

const UA =
  "crying-wolf-repro/0.1.0 (research pilot; +https://github.com/gavmor/crying-wolf-repro) Bun";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url: string, tries = 3): Promise<unknown> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return (await res.json()) as unknown;
    } catch (err) {
      lastErr = err;
      if (attempt < tries) await sleep(1000 * 2 ** (attempt - 1));
    }
  }
  throw lastErr;
}

interface SearchResult {
  id: string;
  title: string;
  date: string;
}

interface SearchPage {
  results: SearchResult[];
  pagination?: { next?: string | null };
  search?: { hits?: number };
}

/** Parse `.../resource/<lccn>/<YYYY-MM-DD>/ed-<n>/?sp=<n>` into a stable id. */
function parsePageId(resultId: string): {
  id: string;
  publishedAt: string;
  month: string;
} | null {
  const m = /\/resource\/([^/]+)\/(\d{4}-\d{2}-\d{2})\/ed-(\d+)\/\?sp=(\d+)/.exec(resultId);
  if (!m) return null;
  const [, lccn, date, ed, sp] = m;
  return {
    id: `${lccn}/${date}/ed-${ed}/sp-${Number(sp)}`,
    publishedAt: date,
    month: date.slice(0, 7),
  };
}

function extractFullText(fulltextJson: unknown): string | null {
  if (typeof fulltextJson !== "object" || fulltextJson === null) return null;
  const obj = fulltextJson as Record<string, unknown>;
  // Live shape: { "<segment-path>": { full_text } }
  for (const value of Object.values(obj)) {
    if (
      typeof value === "object" &&
      value !== null &&
      typeof (value as Record<string, unknown>).full_text === "string"
    ) {
      return (value as Record<string, unknown>).full_text as string;
    }
  }
  // Shape the pilot doc first guessed: { segment: { full_text } }
  const seg = obj.segment;
  if (
    typeof seg === "object" &&
    seg !== null &&
    typeof (seg as Record<string, unknown>).full_text === "string"
  ) {
    return (seg as Record<string, unknown>).full_text as string;
  }
  return null;
}

async function fetchOnePage(result: SearchResult): Promise<RawArticle | null> {
  const parsed = parsePageId(result.id);
  if (!parsed) {
    console.warn(`skip: unparseable result id ${result.id}`);
    return null;
  }
  // https + fo=json. Keep the ?sp=<n> page selector: dropping it makes
  // every page in an issue return the issue's default page (sp=1) — that
  // bug shipped the first full fetch (2026-11-26): 1,199 records but only
  // 503 distinct texts, each issue's front page duplicated per hit.
  // Strip any other query the search result carried (?q=...).
  const u = new URL(result.id);
  const sp = u.searchParams.get("sp");
  const pageUrl = `https://www.loc.gov${u.pathname}?${sp ? `sp=${sp}&` : ""}fo=json`;
  const pageJson = (await fetchJson(pageUrl)) as {
    resource?: { fulltext_file?: string };
  };
  const fulltextFile = pageJson.resource?.fulltext_file;
  if (!fulltextFile) {
    console.warn(`skip: no fulltext_file for ${parsed.id}`);
    return null;
  }
  const fulltextJson = await fetchJson(fulltextFile);
  const text = extractFullText(fulltextJson);
  if (!text?.trim()) {
    console.warn(`skip: empty OCR text for ${parsed.id}`);
    return null;
  }
  return {
    id: parsed.id,
    title: result.title,
    publishedAt: parsed.publishedAt,
    month: parsed.month,
    text,
  };
}

function parseArgs(argv: string[]) {
  const get = (flag: string, fallback: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  return {
    query: get("--query", "stock market"),
    month: get("--month", "1929-10"),
    limit: Number(get("--limit", "0")) || 0,
    out: get("--out", `data/chronam_${get("--month", "1929-10")}.jsonl`),
    concurrency: Number(get("--concurrency", "3")) || 3,
    resume: argv.includes("--resume"),
    countOnly: argv.includes("--count-only"),
  };
}

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const opts = parseArgs(process.argv.slice(2));
  if (opts.month && !/^\d{4}-\d{2}$/.test(opts.month)) {
    throw new Error(`--month must be YYYY-MM, got ${opts.month}`);
  }

  // 1. Search, paginating via pagination.next, collecting result ids.
  // Checkpointed to <out>.search.json after every page: the search phase
  // takes ~20 min and a failed run used to lose all of it (2026-11-26:
  // page 19 404'd after 1,800 hits, nothing on disk). --resume reloads
  // the checkpoint and continues from the saved next URL.
  const searchBase =
    "https://www.loc.gov/collections/chronicling-america/?" +
    new URLSearchParams({
      q: opts.query,
      dates: opts.month,
      fo: "json",
      c: "100",
    }).toString();
  const searchCache = `${opts.out}.search.json`;
  const results: SearchResult[] = [];
  const seenIds = new Set<string>();
  let nextUrl: string | null = searchBase;
  let totalHits: number | null = null;
  if (opts.resume && fs.existsSync(searchCache)) {
    try {
      const cached = JSON.parse(fs.readFileSync(searchCache, "utf8")) as {
        results?: SearchResult[];
        nextUrl?: string | null;
        totalHits?: number | null;
      };
      for (const r of cached.results ?? []) {
        if (!seenIds.has(r.id)) {
          seenIds.add(r.id);
          results.push(r);
        }
      }
      nextUrl = cached.nextUrl ?? null;
      totalHits = cached.totalHits ?? null;
      console.log(`resume: ${results.length} search hits loaded from ${searchCache}`);
    } catch {
      // corrupt checkpoint: start the search over
    }
  }
  while (nextUrl) {
    let page: SearchPage;
    try {
      page = (await fetchJson(nextUrl)) as SearchPage;
    } catch (err) {
      // loc.gov's live hit count shifts between requests, and the API
      // throws 503s under load; once we have hits, a failed search page
      // ends the search instead of killing the run — we fetch what we
      // have (the per-page fetch already skips individual failures).
      if (results.length > 0 && /HTTP (404|429|5\d\d)/.test(String(err))) {
        console.warn(
          `search: page failed (${String(err).slice(0, 80)}) after ${results.length} hits — proceeding with what we have`,
        );
        break;
      }
      throw err;
    }
    if (totalHits === null) totalHits = page.search?.hits ?? null;
    for (const r of page.results ?? []) {
      if (!seenIds.has(r.id)) {
        seenIds.add(r.id);
        results.push(r);
      }
    }
    console.log(`search: ${results.length}${totalHits ? ` / ${totalHits}` : ""} hits collected`);
    nextUrl = page.pagination?.next ?? null;
    fs.writeFileSync(searchCache, JSON.stringify({ results, nextUrl, totalHits }));
    if ((page.results ?? []).length === 0) break;
    if (opts.limit > 0 && results.length >= opts.limit) break;
  }
  const wanted = opts.limit > 0 ? results.slice(0, opts.limit) : results;
  console.log(
    `search complete: ${wanted.length} pages for q=${JSON.stringify(opts.query)} dates=${opts.month} (live hits: ${totalHits ?? "unknown"})`,
  );
  if (opts.countOnly) return;

  // 2. Resume: skip ids already written.
  const seen = new Set<string>();
  if (opts.resume && fs.existsSync(opts.out)) {
    for (const line of fs.readFileSync(opts.out, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        seen.add((JSON.parse(line) as RawArticle).id);
      } catch {
        // ignore a torn last line; it gets rewritten on the next append
      }
    }
    console.log(`resume: ${seen.size} ids already in ${opts.out}`);
  }

  // 3. Fetch pages with bounded concurrency, appending as we go.
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  const out = fs.createWriteStream(opts.out, {
    flags: opts.resume ? "a" : "w",
  });
  let done = 0;
  let written = 0;
  let skipped = 0;
  const queue = wanted.filter((r) => {
    const parsed = parsePageId(r.id);
    return parsed !== null && !seen.has(parsed.id);
  });
  console.log(`fetching ${queue.length} pages (concurrency ${opts.concurrency})…`);
  for (let i = 0; i < queue.length; i += opts.concurrency) {
    const batch = queue.slice(i, i + opts.concurrency);
    const articles = await Promise.all(
      batch.map((r) =>
        fetchOnePage(r).catch((err: unknown) => {
          console.warn(`skip: ${r.id} failed: ${String(err)}`);
          return null;
        }),
      ),
    );
    for (const article of articles) {
      done++;
      if (article) {
        out.write(`${JSON.stringify(article)}\n`);
        written++;
      } else {
        skipped++;
      }
    }
    if (done % 25 < opts.concurrency || i + opts.concurrency >= queue.length) {
      console.log(
        `progress: ${done}/${queue.length} fetched, ${written} written, ${skipped} skipped`,
      );
    }
    await sleep(300);
  }
  await new Promise<void>((resolve) => out.end(() => resolve()));
  console.log(
    JSON.stringify({
      out: opts.out,
      query: opts.query,
      month: opts.month,
      liveHits: totalHits,
      attempted: queue.length,
      written,
      skipped,
      resumed: seen.size,
    }),
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
