import fs from "node:fs";
import readline from "node:readline";
import OpenAI from "openai";
import { zodResponseFormat } from "openai/helpers/zod";
import type { z } from "zod";
import {
  type RawArticle,
  type ScoredArticle,
  Stage1Schema,
  type Stage2Memo,
  Stage2Schema,
} from "./types.ts";

const MODEL = "gpt-4o-mini";

/**
 * LLM provider configuration, resolved from the environment so the same code
 * runs against OpenAI or any OpenAI-compatible endpoint (e.g. a local
 * Ollama server). No key is needed to *generate* Batch payloads; the live
 * runner is the only part that calls an LLM.
 *
 *   LLM_BASE_URL           e.g. http://localhost:11434/v1 for Ollama; unset = OpenAI
 *   LLM_MODEL              e.g. qwen2.5:14b, llama3.1:8b; default gpt-4o-mini
 *   LLM_API_KEY            overrides OPENAI_API_KEY; any non-empty string works for Ollama
 *   LLM_STRUCTURED_OUTPUT  schema | json | auto (default auto)
 *
 * Structured outputs (`schema`) are the OpenAI path: the SDK sends a JSON
 * Schema and the provider enforces it. Ollama's support for that varies by
 * version, so `json` falls back to plain JSON mode (response_format
 * json_object) plus client-side Zod validation, and `auto` tries the schema
 * first and retries in JSON mode if the provider rejects it.
 */
export type StructuredOutputMode = "schema" | "json" | "auto";

export interface LlmConfig {
  /** Undefined means the OpenAI default. */
  baseURL: string | undefined;
  apiKey: string | undefined;
  model: string;
  structuredOutput: StructuredOutputMode;
}

export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const baseURL = env.LLM_BASE_URL || undefined;
  const rawMode = (env.LLM_STRUCTURED_OUTPUT || "auto").toLowerCase();
  const structuredOutput: StructuredOutputMode =
    rawMode === "schema" || rawMode === "json" ? rawMode : "auto";
  return {
    baseURL,
    apiKey: env.LLM_API_KEY || env.OPENAI_API_KEY || (baseURL ? "ollama" : undefined),
    model: env.LLM_MODEL || MODEL,
    structuredOutput,
  };
}

/** Parse a JSON string against a Zod schema; throws a readable error on failure. */
export function parseJsonWithSchema<T>(content: string, schema: z.ZodType<T>): T {
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch {
    throw new Error(`LLM returned non-JSON output: ${content.slice(0, 200)}`);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new Error(`LLM JSON failed schema validation: ${parsed.error.message}`);
  }
  return parsed.data;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * One structured completion against the configured provider: schema mode
 * first (unless mode is "json"), with a JSON-mode retry when the provider
 * rejects structured outputs (mode "auto"). Raises on failure so a bad
 * score never silently enters the cache.
 */
export async function completeWithSchema<T>(
  client: OpenAI,
  config: LlmConfig,
  schema: z.ZodType<T>,
  schemaName: string,
  messages: { role: "system" | "user"; content: string }[],
): Promise<T> {
  if (config.structuredOutput !== "json") {
    try {
      const res = await client.beta.chat.completions.parse({
        model: config.model,
        temperature: 0,
        messages,
        response_format: zodResponseFormat(schema, schemaName),
      });
      const parsed = res.choices[0]?.message.parsed;
      if (parsed !== undefined) return parsed as T;
      // Provider answered but gave no parsed body — fall through to JSON mode.
    } catch (err) {
      if (config.structuredOutput === "schema") throw err;
      console.warn(`Structured output rejected (${errorMessage(err)}); retrying in JSON mode.`);
    }
  }
  const res = await client.chat.completions.create({
    model: config.model,
    temperature: 0,
    messages: [
      {
        role: "system",
        content: `${messages[0]?.content ?? ""}\nRespond with a single JSON object and nothing else.`,
      },
      ...messages.slice(1),
    ],
    response_format: { type: "json_object" },
  });
  const content = res.choices[0]?.message.content;
  if (!content) throw new Error("Empty completion from LLM");
  return parseJsonWithSchema(content, schema);
}

/** Which corpus the prompts describe. "economist" is the paper's canonical
 *  repro; "chronam" is the Chronicling America pilot (1929 newspaper pages).
 *  The Economist prompts are kept verbatim for repro fidelity. */
export type CorpusKind = "economist" | "chronam";

const STAGE_1_SYSTEM = `You are a financial historian classifying archive articles from The Economist. Decide whether the article contains substantive discussion of financial assets, market conditions, or economic entities. Base your judgment strictly on the article text alone.`;

const STAGE_2_SYSTEM = `You are a financial historian coding a single article from The Economist. CRITICAL RULES:

1. Base EVERY judgment exclusively on the provided article text, title, and publication date.
2. Strictly ignore any knowledge of events occurring after the publication date.
3. Report market conditions and flags ONLY when stated explicitly in the text.
4. For probBubbleNow and probBurstWithin6m (a decline >= 25% within 6 months): report values near 0.5 when ambiguous, and NEVER output 0 or 1.
5. Calibrate speculativeNarrativeIntensity (0 = purely descriptive/analytical, 0.5 = balanced speculative framing with risks/fundamentals, 1 = inevitable price rises, "new era", dismissal of risk, tales of overnight retail fortunes) against ordinary financial journalism.
6. Assign stage using observable text features only: none, early_displacement, boom, euphoria, distress, or panic.`;

// Chronicling America variants (pilot doc, hand-scored sample 2026-11-26):
// the input is one whole newspaper page, not one article — several unrelated
// items, ads and wire tables share the page, headlines sit inline in ALL
// CAPS, and the OCR carries hyphenated line breaks and misread characters.
// The Oct 3 Watauga page is the cautionary false positive: it matched the
// search on livestock "stock" plus wholesale "market" and has zero equity
// content, so those senses of the words must not pass the gate.
const STAGE_1_SYSTEM_CHRONAM = `You are a financial historian classifying pages from American newspapers (Chronicling America, Library of Congress). Each input is the OCR text of one whole newspaper page, which may contain several unrelated articles, advertisements, and wire tables alongside any market coverage. Decide whether the page contains substantive discussion of financial assets, market conditions, or economic entities. Base your judgment strictly on the page text alone, tolerating OCR noise (split words, misread characters). "Stock" meaning livestock and "market" meaning a wholesale produce market do NOT count as financial discussion.`;

const STAGE_2_SYSTEM_CHRONAM = `You are a financial historian coding one newspaper page from Chronicling America (Library of Congress), an American newspaper of its publication date. The page may contain several unrelated articles; judge the market-related material on the page, and let the confidence scores reflect how small a fragment of the page that material is. Headlines appear inline in ALL CAPS and the OCR carries hyphenated line breaks and misread characters. CRITICAL RULES:

1. Base EVERY judgment exclusively on the provided page text, newspaper, and publication date.
2. Strictly ignore any knowledge of events occurring after the publication date.
3. Report market conditions and flags ONLY when stated explicitly in the text.
4. For probBubbleNow and probBurstWithin6m (a decline >= 25% within 6 months): report values near 0.5 when ambiguous, and NEVER output 0 or 1.
5. Calibrate speculativeNarrativeIntensity (0 = purely descriptive/analytical, 0.5 = balanced speculative framing with risks/fundamentals, 1 = inevitable price rises, "new era", dismissal of risk, tales of overnight retail fortunes) against ordinary financial journalism.
6. Assign stage using observable text features only: none, early_displacement, boom, euphoria, distress, or panic.
7. "Stock" meaning livestock and "market" meaning a wholesale produce market are not financial discussion; do not score them as market content.`;

function promptsFor(corpus: CorpusKind): { stage1: string; stage2: string } {
  return corpus === "chronam"
    ? { stage1: STAGE_1_SYSTEM_CHRONAM, stage2: STAGE_2_SYSTEM_CHRONAM }
    : { stage1: STAGE_1_SYSTEM, stage2: STAGE_2_SYSTEM };
}

function formatArticlePrompt(article: RawArticle, corpus: CorpusKind = "economist"): string {
  // At page level (ChronAm) `title` is the newspaper's name, not an article
  // headline, so label it honestly — the model must not read it as the
  // headline of a single article.
  if (corpus === "chronam") {
    return `Newspaper: ${article.title}\nPage: ${article.id}\nPublication Date: ${article.publishedAt}\n\n${article.text}`;
  }
  return `Title: ${article.title}\nPublication Date: ${article.publishedAt}\n\n${article.text}`;
}

/**
 * Generates OpenAI Batch API JSONL payloads for Stage 1 or Stage 2 (50% cheaper, ideal for 796k articles).
 */
export function writeBatchJsonl(
  articles: readonly RawArticle[],
  stage: 1 | 2,
  outPath: string,
  corpus: CorpusKind = "economist",
): void {
  const prompts = promptsFor(corpus);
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
        { role: "system", content: stage === 1 ? prompts.stage1 : prompts.stage2 },
        { role: "user", content: formatArticlePrompt(article, corpus) },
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
  corpus: CorpusKind = "economist",
): Promise<{ totalByMonth: Map<string, number>; scored: ScoredArticle[] }> {
  const prompts = promptsFor(corpus);
  const config = resolveLlmConfig();
  const client = new OpenAI({ baseURL: config.baseURL, apiKey: config.apiKey });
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
      const userPrompt = formatArticlePrompt(article, corpus);
      const messages = (system: string) => [
        { role: "system" as const, content: system },
        { role: "user" as const, content: userPrompt },
      ];
      // Stage 1: binary market relevance filter
      const s1 = await completeWithSchema(
        client,
        config,
        Stage1Schema,
        "stage1_market_relevance",
        messages(prompts.stage1),
      );
      const relevant = s1.marketRelevant;
      if (!relevant) {
        outStream.write(
          `${JSON.stringify({ id: article.id, month: article.month, relevant: false })}\n`,
        );
        continue;
      }
      // Stage 2: structured record extraction (only for Stage 1 passes)
      const memo = await completeWithSchema(
        client,
        config,
        Stage2Schema,
        "stage2_bubble_record",
        messages(prompts.stage2),
      );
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
