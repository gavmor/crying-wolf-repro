import fs from "node:fs";
import readline from "node:readline";

/** Read a JSONL file into an array, skipping blank lines. */
export async function loadJsonl<T>(path: string): Promise<T[]> {
  const rows: T[] = [];
  const rl = readline.createInterface({
    input: fs.createReadStream(path, "utf8"),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (line.trim()) rows.push(JSON.parse(line) as T);
  }
  return rows;
}
