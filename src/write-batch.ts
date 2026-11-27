/**
 * Generate an OpenAI Batch API JSONL payload for Stage 1 or Stage 2 with no
 * API key and no network — the file is ready to upload once a key exists.
 *
 * Usage:
 *   bun run src/write-batch.ts <archive.jsonl> <out.jsonl> [--stage 1|2] [--corpus economist|chronam]
 *
 * Example (Chronicling America pilot, October 1929):
 *   bun run src/write-batch.ts data/chronam_1929-10.jsonl data/batch_stage1_chronam.jsonl --stage 1 --corpus chronam
 */
import fs from "node:fs";
import readline from "node:readline";
import { type CorpusKind, writeBatchJsonl } from "./llm-pipeline.ts";
import type { RawArticle } from "./types.ts";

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

function parseArgs(argv: string[]) {
  const get = (flag: string, fallback: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  const stage = Number(get("--stage", "1"));
  if (stage !== 1 && stage !== 2) throw new Error(`--stage must be 1 or 2, got ${stage}`);
  const corpus = get("--corpus", "economist") as CorpusKind;
  if (corpus !== "economist" && corpus !== "chronam")
    throw new Error(`--corpus must be economist or chronam, got ${corpus}`);
  return { archive: argv[0], out: argv[1], stage: stage as 1 | 2, corpus };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.archive || !opts.out) {
    console.error(
      "Usage: bun run src/write-batch.ts <archive.jsonl> <out.jsonl> [--stage 1|2] [--corpus economist|chronam]",
    );
    process.exit(1);
  }
  if (!fs.existsSync(opts.archive)) {
    console.error(`Error: archive file not found: ${opts.archive}`);
    process.exit(1);
  }
  const articles = await loadArchiveJsonl(opts.archive);
  writeBatchJsonl(articles, opts.stage, opts.out, opts.corpus);
  // writeBatchJsonl streams async; wait a tick for the file to flush, then verify.
  await new Promise((r) => setTimeout(r, 500));
  const lines = fs.readFileSync(opts.out, "utf8").trim().split("\n").filter(Boolean);
  const chars = articles.reduce((s, a) => s + a.text.length, 0);
  console.log(
    JSON.stringify({
      out: opts.out,
      stage: opts.stage,
      corpus: opts.corpus,
      articles: articles.length,
      batchLines: lines.length,
      inputChars: chars,
      approxInputTokens: Math.round(chars / 4),
    }),
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
