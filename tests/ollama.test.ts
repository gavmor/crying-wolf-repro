import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJsonWithSchema, resolveLlmConfig, runLiveExtraction } from "../src/llm-pipeline.ts";
import { type RawArticle, Stage1Schema, type Stage2Memo } from "../src/types.ts";

const STAGE2_MEMO: Stage2Memo = {
  assetSentiment: 0.6,
  sentimentConfidence: 0.8,
  speculativeNarrativeIntensity: 0.5,
  intensityConfidence: 0.7,
  stage: "distress",
  probBubbleNow: 0.7,
  probBurstWithin6m: 0.6,
  flags: {
    retailMania: false,
    leverageOrMargin: true,
    ipoFrenzy: false,
    extremePriceRuns: true,
    highTurnover: true,
    newParadigm: false,
    dismissalOfRisk: false,
    regulatoryWarning: false,
    valuationConcern: true,
  },
};

describe("resolveLlmConfig", () => {
  test("defaults: OpenAI, gpt-4o-mini, auto structured output", () => {
    const c = resolveLlmConfig({});
    expect(c.baseURL).toBeUndefined();
    expect(c.model).toBe("gpt-4o-mini");
    expect(c.structuredOutput).toBe("auto");
    expect(c.apiKey).toBeUndefined();
  });

  test("Ollama env: base URL + model, placeholder key, auto mode", () => {
    const c = resolveLlmConfig({
      LLM_BASE_URL: "http://localhost:11434/v1",
      LLM_MODEL: "qwen2.5:14b",
    });
    expect(c.baseURL).toBe("http://localhost:11434/v1");
    expect(c.model).toBe("qwen2.5:14b");
    expect(c.apiKey).toBe("ollama");
    expect(c.structuredOutput).toBe("auto");
  });

  test("LLM_STRUCTURED_OUTPUT: json honored, unknown values fall back to auto", () => {
    expect(resolveLlmConfig({ LLM_STRUCTURED_OUTPUT: "json" }).structuredOutput).toBe("json");
    expect(resolveLlmConfig({ LLM_STRUCTURED_OUTPUT: "schema" }).structuredOutput).toBe("schema");
    expect(resolveLlmConfig({ LLM_STRUCTURED_OUTPUT: "bogus" }).structuredOutput).toBe("auto");
  });

  test("LLM_API_KEY wins over OPENAI_API_KEY", () => {
    const c = resolveLlmConfig({ LLM_API_KEY: "llm-key", OPENAI_API_KEY: "openai-key" });
    expect(c.apiKey).toBe("llm-key");
    expect(resolveLlmConfig({ OPENAI_API_KEY: "openai-key" }).apiKey).toBe("openai-key");
  });
});

describe("parseJsonWithSchema", () => {
  test("valid JSON matching the schema parses", () => {
    expect(parseJsonWithSchema('{"marketRelevant": true}', Stage1Schema)).toEqual({
      marketRelevant: true,
    });
  });

  test("non-JSON throws a readable error", () => {
    expect(() => parseJsonWithSchema("not json", Stage1Schema)).toThrow("non-JSON");
  });

  test("JSON failing the schema throws", () => {
    expect(() => parseJsonWithSchema('{"marketRelevant": "yes"}', Stage1Schema)).toThrow(
      "schema validation",
    );
  });
});

/** Minimal OpenAI-compatible stub: answers /v1/chat/completions with canned
 *  Stage 1 / Stage 2 JSON, keyed by the requested response_format name.
 *  `rejectSchema` mimics a provider without structured-output support. */
function startStub(rejectSchema: boolean) {
  let stage1Calls = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const body = (await req.json()) as Record<string, unknown>;
      const rf = body.response_format as Record<string, unknown> | undefined;
      if (rejectSchema && rf?.type === "json_schema") {
        return new Response(
          JSON.stringify({ error: { message: "json_schema not supported", type: "invalid" } }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      const schema = rf?.json_schema as Record<string, unknown> | undefined;
      const name = (schema?.name as string | undefined) ?? "";
      // Stage is carried by the schema name in schema mode, but the JSON-mode
      // retry has no schema name — key off the system prompt instead
      // ("classifying" = Stage 1, "coding" = Stage 2), which is stable in both.
      const messages = body.messages as { role: string; content: string }[];
      const system = messages[0]?.content ?? "";
      const isStage2 = name === "stage2_bubble_record" || system.includes("coding");
      let content: string;
      if (isStage2) {
        content = JSON.stringify(STAGE2_MEMO);
      } else {
        // Stage 1: first article relevant, second not.
        stage1Calls += 1;
        content = JSON.stringify({ marketRelevant: stage1Calls === 1 });
      }
      return new Response(
        JSON.stringify({
          id: "stub-1",
          object: "chat.completion",
          created: 0,
          model: "stub-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content, refusal: null },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    },
  });
  return server;
}

const ARTICLES: RawArticle[] = [
  { id: "s1", title: "Market boom", publishedAt: "1929-10-24", month: "1929-10", text: "Stocks." },
  { id: "s2", title: "Local fair", publishedAt: "1929-10-25", month: "1929-10", text: "Sheep." },
];

const ENV_KEYS = [
  "LLM_BASE_URL",
  "LLM_MODEL",
  "LLM_API_KEY",
  "LLM_STRUCTURED_OUTPUT",
  "OPENAI_API_KEY",
];
let savedEnv: Record<string, string | undefined> = {};

function setStubEnv(port: number) {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.LLM_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.LLM_MODEL = "stub-model";
  process.env.LLM_API_KEY = "test";
  delete process.env.LLM_STRUCTURED_OUTPUT;
  delete process.env.OPENAI_API_KEY;
}

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("runLiveExtraction against an OpenAI-compatible stub (no network)", () => {
  test("schema mode: one relevant article scored, one gated out, cache written", async () => {
    const server = startStub(false);
    const port = server.port;
    if (port === undefined) throw new Error("stub server got no port");
    try {
      setStubEnv(port);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crying-wolf-ollama-"));
      const cache = path.join(dir, "cache.jsonl");
      const { totalByMonth, scored } = await runLiveExtraction(ARTICLES, cache, 1, "chronam");
      expect(totalByMonth.get("1929-10")).toBe(2);
      expect(scored).toHaveLength(1);
      expect(scored[0].id).toBe("s1");
      expect(scored[0].memo).toEqual(STAGE2_MEMO);
      const lines = fs.readFileSync(cache, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]).relevant).toBe(true);
      expect(JSON.parse(lines[1]).relevant).toBe(false);
      // Resume: a second run reuses the cache and makes no new calls.
      const again = await runLiveExtraction(ARTICLES, cache, 1, "chronam");
      expect(again.scored).toHaveLength(1);
      expect(fs.readFileSync(cache, "utf8").trim().split("\n")).toHaveLength(2);
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      server.stop();
    }
  });

  test("auto mode falls back to JSON mode when the provider rejects json_schema", async () => {
    const server = startStub(true);
    const port = server.port;
    if (port === undefined) throw new Error("stub server got no port");
    try {
      setStubEnv(port);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crying-wolf-ollama-fallback-"));
      const cache = path.join(dir, "cache.jsonl");
      const { scored } = await runLiveExtraction(ARTICLES, cache, 1, "chronam");
      expect(scored).toHaveLength(1);
      expect(scored[0].id).toBe("s1");
      expect(scored[0].memo).toEqual(STAGE2_MEMO);
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      server.stop();
    }
  });
});
