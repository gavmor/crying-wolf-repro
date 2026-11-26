import fs from "node:fs";
import readline from "node:readline";
import OpenAI from "openai";
import { zodResponseFormat } from "openai/helpers/zod";
import {
  type RawArticle,
  type ScoredArticle,
  Stage1Schema,
  type Stage2Memo,
  Stage2Schema,
} from "./types.ts";

const MODEL = "gpt-4o-mini";

const STAGE_1_SYSTEM = `You are a financial historian classifying archive articles from The Economist. Decide whether the article contains substantive discussion of financial assets, market conditions, or economic entities. Base your judgment strictly on the article text alone.`;

const STAGE_2_SYSTEM = `You are a financial historian coding a single article from The Economist. CRITICAL RULES:

1. Base EVERY judgment exclusively on the provided article text, title, and publication date.
2. Strictly ignore any knowledge of events occurring after the publication date.
3. Report market conditions and flags ONLY when stated explicitly in the text.
4. For probBubbleNow and probBurstWithin6m (a decline >= 25% within 6 months): report values near 0.5 when ambiguous, and NEVER output 0 or 1.
5. Calibrate speculativeNarrativeIntensity (0 = purely descriptive/analytical, 0.5 = balanced speculative framing with risks/fundamentals, 1 = inevitable price rises, "new era", dismissal of risk, tales of overnight retail fortunes) against ordinary financial journalism.
6. Assign stage using observable text features only: none, early_displacement, boom, euphoria, distress, or panic.`;

function formatArticlePrompt(article: RawArticle): string {
  return `Title: ${article.title}\nPublication Date: ${article.publishedAt}\n\n${article.text}`;
}

/**
 * Generates OpenAI Batch API JSONL payloads for Stage 1 or Stage 2 (50% cheaper, ideal for 796k articles).
 */
export function writeBatchJsonl(
  articles: readonly RawArticle[],
  stage: 1 | 2,
  outPath: string,
): void {
  const stream = fs.createWriteStream(outPath, { encoding: "utf8" });
  const responseFormat =
    stage === 1
      ? zodResponseFormat(Stage1Schema, "stage1_market_relevance")
      : zodResponseFormat(Stage2Schema, "stage2_bubble_record");
  for (const article of articles) {
    const body = {
      model: MODEL,
      temperature: 0,
      messages: [
        { role: "system", content: stage === 1 ? STAGE_1_SYSTEM : STAGE_2_SYSTEM },
        { role: "user", content: formatArticlePrompt(article) },
      ],
      response_format: responseFormat,
    };
    const line = JSON.stringify({
      custom_id: `${article.month}::${article.id}`,
      method: "POST",
      url: "/v1/chat/completions",
      body,
    });
    stream.write(`${line}\n`);
  }
  stream.end();
}

/**
 * Live bounded-concurrency two-stage runner with resumable JSONL disk caching.
 */
export async function runLiveExtraction(
  articles: readonly RawArticle[],
  cachePath: string,
  concurrency = 25,
): Promise<{ totalByMonth: Map<string, number>; scored: ScoredArticle[] }> {
  const client = new OpenAI();
  const cached = new Map<string, { relevant: boolean; memo?: Stage2Memo }>();
  if (fs.existsSync(cachePath)) {
    const rl = readline.createInterface({
      input: fs.createReadStream(cachePath, "utf8"),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line.trim()) continue;
      const row = JSON.parse(line) as {
        id: string;
        month: string;
        relevant: boolean;
        memo?: Stage2Memo;
      };
      cached.set(row.id, { relevant: row.relevant, memo: row.memo });
    }
  }
  const outStream = fs.createWriteStream(cachePath, { flags: "a", encoding: "utf8" });
  const totalByMonth = new Map<string, number>();
  const scored: ScoredArticle[] = [];
  for (const a of articles) {
    totalByMonth.set(a.month, (totalByMonth.get(a.month) ?? 0) + 1);
  }
  let cursor = 0;
  async function worker() {
    while (cursor < articles.length) {
      const article = articles[cursor++];
      const hit = cached.get(article.id);
      if (hit) {
        if (hit.relevant && hit.memo) {
          scored.push({ id: article.id, month: article.month, memo: hit.memo });
        }
        continue;
      }
      const userPrompt = formatArticlePrompt(article);
      // Stage 1: binary market relevance filter
      const s1 = await client.beta.chat.completions.parse({
        model: MODEL,
        temperature: 0,
        messages: [
          { role: "system", content: STAGE_1_SYSTEM },
          { role: "user", content: userPrompt },
        ],
        response_format: zodResponseFormat(Stage1Schema, "stage1_market_relevance"),
      });
      const relevant = s1.choices[0]?.message.parsed?.marketRelevant ?? false;
      if (!relevant) {
        outStream.write(
          `${JSON.stringify({ id: article.id, month: article.month, relevant: false })}\n`,
        );
        continue;
      }
      // Stage 2: structured record extraction (only for Stage 1 passes)
      const s2 = await client.beta.chat.completions.parse({
        model: MODEL,
        temperature: 0,
        messages: [
          { role: "system", content: STAGE_2_SYSTEM },
          { role: "user", content: userPrompt },
        ],
        response_format: zodResponseFormat(Stage2Schema, "stage2_bubble_record"),
      });
      const memo = s2.choices[0]?.message.parsed;
      if (!memo) throw new Error(`Failed Stage 2 parse for article ${article.id}`);
      outStream.write(
        `${JSON.stringify({ id: article.id, month: article.month, relevant: true, memo })}\n`,
      );
      scored.push({ id: article.id, month: article.month, memo });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  await new Promise<void>((resolve) => outStream.end(resolve));
  return { totalByMonth, scored };
}
