import { describe, expect, test } from "bun:test";
import {
  BUBBLE_CATALOGUE,
  buildCatalogueLabels,
  indexToMonth,
  monthToIndex,
} from "../src/catalogue.ts";

describe("month round-trip", () => {
  test("monthToIndex / indexToMonth invert each other", () => {
    for (const ym of ["1843-01", "1845-10", "1900-02", "2013-12", "2026-09"]) {
      expect(indexToMonth(monthToIndex(ym))).toBe(ym);
    }
    expect(monthToIndex("2000-01")).toBe(2000 * 12);
    expect(indexToMonth(2000 * 12)).toBe("2000-01");
    expect(indexToMonth(2000 * 12 + 11)).toBe("2000-12");
  });
});

describe("catalogue", () => {
  test("22 episodes", () => {
    expect(BUBBLE_CATALOGUE).toHaveLength(22);
    expect(BUBBLE_CATALOGUE[0].name).toBe("Railway Mania");
    expect(BUBBLE_CATALOGUE[21].name).toBe("Chinese Stock Bubble");
  });

  test("15 merged blocks", () => {
    const labels = buildCatalogueLabels();
    expect(labels.blocks).toHaveLength(15);
    // Blocks are non-overlapping, ordered, and cover every episode window.
    for (let i = 1; i < labels.blocks.length; i++) {
      expect(labels.blocks[i].startIdx).toBeGreaterThan(labels.blocks[i - 1].endIdx);
    }
    const named = labels.blocks.flatMap((b) => b.names);
    expect(named).toHaveLength(22);
    // The 1989 cluster merges UK housing + Nordic + Japanese into one block.
    const block1989 = labels.blocks.find((b) => b.names.includes("Japanese Asset Price Bubble"));
    expect(block1989?.names).toContain("UK Housing Bubble (1980/90s)");
    expect(block1989?.names).toContain("Nordic Banking Crisis (Sweden)");
    // The 2000s cluster merges US housing, Irish, Icelandic, UK housing, Chinese.
    const block2000s = labels.blocks.find((b) => b.names.includes("Dot-com"));
    expect(block2000s).toBeDefined();
    const block2006 = labels.blocks.find((b) => b.names.includes("US Housing Bubble (2000s)"));
    expect(block2006?.names).toHaveLength(5);
  });

  test("labels: bubble, normal, exclusion, post-2013 null", () => {
    const labels = buildCatalogueLabels();
    // Dot-com peak 2000-03 -> window 1999-03..2000-09 is y=1.
    expect(labels.getLabel("2000-03")).toEqual({ y: 1, eligible: true, blockId: 13 });
    expect(labels.getLabel("1999-03")).toEqual({ y: 1, eligible: true, blockId: 13 });
    expect(labels.getLabel("1999-02").y).toBe(0);
    expect(labels.getLabel("1999-02").eligible).toBe(true);
    // 24-month post-window exclusion: Dot-com window ends 2000-09, so
    // 2000-10..2002-09 are ineligible (y stays 0, eligible false).
    expect(labels.getLabel("2000-10")).toEqual({ y: 0, eligible: false, blockId: null });
    expect(labels.getLabel("2002-09").eligible).toBe(false);
    expect(labels.getLabel("2002-10").eligible).toBe(true);
    // After the catalogue end, labels are null.
    expect(labels.getLabel("2013-12").y).not.toBeNull();
    expect(labels.getLabel("2014-01")).toEqual({ y: null, eligible: false, blockId: null });
    expect(labels.getLabel("2026-09")).toEqual({ y: null, eligible: false, blockId: null });
  });

  test("bubble window is 19 months: peak - 12 .. peak + 6", () => {
    const labels = buildCatalogueLabels();
    // Railway Mania peak 1845-10 -> window 1844-10..1846-04.
    expect(labels.getLabel("1844-10").y).toBe(1);
    expect(labels.getLabel("1846-04").y).toBe(1);
    expect(labels.getLabel("1844-09").y).toBe(0);
    expect(labels.getLabel("1846-05").y).toBe(0);
  });
});
