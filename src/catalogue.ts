export interface BubbleEpisode {
  name: string;
  country: string;
  peak: string; // YYYY-MM
}

export const BUBBLE_CATALOGUE: readonly BubbleEpisode[] = [
  { name: "Railway Mania", country: "UK", peak: "1845-10" },
  { name: "Railroad/Land Boom (Panic of 1857)", country: "USA", peak: "1857-07" },
  { name: "Gilded Age Railroad Boom (Panic of 1873)", country: "USA", peak: "1872-12" },
  { name: "Australian Land Boom", country: "Australia", peak: "1888-06" },
  { name: "Baring Crisis (Argentine Boom)", country: "Argentina", peak: "1889-06" },
  { name: "UK Bicycle Mania", country: "UK", peak: "1896-05" },
  { name: "Knickerbocker Panic", country: "USA", peak: "1906-01" },
  { name: "Florida Land Boom", country: "USA", peak: "1925-09" },
  { name: "Roaring Twenties", country: "USA", peak: "1929-09" },
  { name: "Poseidon Nickel Bubble", country: "Australia", peak: "1970-02" },
  { name: "Barber Boom", country: "UK", peak: "1973-09" },
  { name: "Savings and Loan Bubble", country: "USA", peak: "1986-12" },
  { name: "UK Housing Bubble (1980/90s)", country: "UK", peak: "1989-07" },
  { name: "Nordic Banking Crisis (Sweden)", country: "Sweden", peak: "1989-12" },
  { name: "Japanese Asset Price Bubble", country: "Japan", peak: "1989-12" },
  { name: "Thai Asset Bubble", country: "Thailand", peak: "1996-06" },
  { name: "Dot-com", country: "USA", peak: "2000-03" },
  { name: "US Housing Bubble (2000s)", country: "USA", peak: "2006-04" },
  { name: "Irish Property Bubble", country: "Ireland", peak: "2007-02" },
  { name: "Icelandic Banking Bubble", country: "Iceland", peak: "2007-07" },
  { name: "UK Housing Bubble (2000s)", country: "UK", peak: "2007-09" },
  { name: "Chinese Stock Bubble", country: "China", peak: "2007-10" },
];

export function monthToIndex(ym: string): number {
  const [y, m] = ym.split("-").map(Number);
  return y * 12 + (m - 1);
}

export function indexToMonth(idx: number): string {
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return `${y}-${String(m).padStart(2, "0")}`;
}

export interface EpisodeBlock {
  blockId: number;
  names: string[];
  startIdx: number;
  endIdx: number;
}

export interface CatalogueLabels {
  blocks: EpisodeBlock[];
  getLabel: (month: string) => { y: 0 | 1 | null; eligible: boolean; blockId: number | null };
}

export function buildCatalogueLabels(
  preMonths = 12,
  postMonths = 6,
  exclusionMonths = 24,
  catalogueEndMonth = "2013-12",
): CatalogueLabels {
  const windows = BUBBLE_CATALOGUE.map((ep) => {
    const peakIdx = monthToIndex(ep.peak);
    return {
      name: ep.name,
      startIdx: peakIdx - preMonths,
      endIdx: peakIdx + postMonths,
    };
  }).sort((a, b) => a.startIdx - b.startIdx);

  // Merge overlapping windows into 15 non-overlapping blocks
  const blocks: EpisodeBlock[] = [];
  for (const w of windows) {
    const prev = blocks[blocks.length - 1];
    if (prev && w.startIdx <= prev.endIdx) {
      prev.endIdx = Math.max(prev.endIdx, w.endIdx);
      prev.names.push(w.name);
    } else {
      blocks.push({
        blockId: blocks.length,
        names: [w.name],
        startIdx: w.startIdx,
        endIdx: w.endIdx,
      });
    }
  }

  // Post-window 24-month exclusion applies to each individual episode window
  // (removing 47 of 320 bubble months -> 273 eligible bubble months).
  const excludedSet = new Set<number>();
  for (const w of windows) {
    for (let t = w.endIdx + 1; t <= w.endIdx + exclusionMonths; t++) {
      excludedSet.add(t);
    }
  }

  const endIdx = monthToIndex(catalogueEndMonth);
  return {
    blocks,
    getLabel(month: string) {
      const idx = monthToIndex(month);
      if (idx > endIdx) {
        return { y: null, eligible: false, blockId: null };
      }
      const block = blocks.find((b) => idx >= b.startIdx && idx <= b.endIdx);
      const eligible = !excludedSet.has(idx);
      return { y: block ? 1 : 0, eligible, blockId: block ? block.blockId : null };
    },
  };
}
