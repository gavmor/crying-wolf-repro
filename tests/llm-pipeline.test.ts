import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeBatchJsonl } from "../src/llm-pipeline.ts";
import type { RawArticle } from "../src/types.ts";

const ARTICLES: RawArticle[] = [
  {
    id: "a1",
    title: "Railway shares soar",
    publishedAt: "1845-10-01",
    month: "1845-10",
    text: "Shares rise.",
  },
  {
    id: "a2",
    title: "Quiet trade",
    publishedAt: "1845-10-02",
    month: "1845-10",
    text: "Little news.",
  },
];

async function readJsonlLines(file: string, expected: number): Promise<Record<string, unknown>[]> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
      if (lines.length >= expected)
        return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    }
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${expected} JSONL lines in ${file}`);
}

describe("writeBatchJsonl (no network)", () => {
  test("stage 1 lines: correct custom_id, model, temperature 0, response_format", async () => {
    const out = path.join(os.tmpdir(), `crying-wolf-stage1-${Date.now()}.jsonl`);
    writeBatchJsonl(ARTICLES, 1, out);
    const lines = await readJsonlLines(out, 2);
    expect(lines).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      expect(lines[i].custom_id).toBe(`${ARTICLES[i].month}::${ARTICLES[i].id}`);
      expect(lines[i].method).toBe("POST");
      expect(lines[i].url).toBe("/v1/chat/completions");
      const body = lines[i].body as Record<string, unknown>;
      expect(body.model).toBe("gpt-4o-mini");
      expect(body.temperature).toBe(0);
      const rf = body.response_format as Record<string, unknown>;
      expect(rf.type).toBe("json_schema");
      const schema = rf.json_schema as Record<string, unknown>;
      expect(schema.name).toBe("stage1_market_relevance");
      const messages = body.messages as { role: string; content: string }[];
      expect(messages).toHaveLength(2);
      expect(messages[0].role).toBe("system");
      expect(messages[1].content).toContain(ARTICLES[i].title);
    }
    fs.unlinkSync(out);
  });

  test("stage 2 lines use the stage-2 response format", async () => {
    const out = path.join(os.tmpdir(), `crying-wolf-stage2-${Date.now()}.jsonl`);
    writeBatchJsonl(ARTICLES, 2, out);
    const lines = await readJsonlLines(out, 2);
    const body = lines[0].body as Record<string, unknown>;
    const rf = body.response_format as Record<string, unknown>;
    const schema = rf.json_schema as Record<string, unknown>;
    expect(schema.name).toBe("stage2_bubble_record");
    fs.unlinkSync(out);
  });

  test("chronam corpus: no Economist framing, newspaper/page labelled", async () => {
    const out = path.join(os.tmpdir(), `crying-wolf-chronam-${Date.now()}.jsonl`);
    writeBatchJsonl(ARTICLES, 1, out, "chronam");
    const lines = await readJsonlLines(out, 2);
    const body = lines[0].body as Record<string, unknown>;
    const messages = body.messages as { role: string; content: string }[];
    expect(messages[0].content).toContain("Chronicling America");
    expect(messages[0].content).not.toContain("Economist");
    expect(messages[1].content).toContain("Newspaper:");
    expect(messages[1].content).toContain("Page:");
    expect(messages[1].content).not.toContain("Title:");
    fs.unlinkSync(out);
  });

  test("default corpus is still the Economist repro", async () => {
    const out = path.join(os.tmpdir(), `crying-wolf-default-${Date.now()}.jsonl`);
    writeBatchJsonl(ARTICLES, 1, out);
    const lines = await readJsonlLines(out, 2);
    const body = lines[0].body as Record<string, unknown>;
    const messages = body.messages as { role: string; content: string }[];
    expect(messages[0].content).toContain("The Economist");
    expect(messages[1].content).toContain("Title:");
    fs.unlinkSync(out);
  });
});
