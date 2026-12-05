/** Offline answers in the documented shapes of the three Labs domain endpoints. Deterministic; never stored as real data. */

export function fixtureDomainOverview() {
  return {
    items: [
      {
        metrics: {
          organic: {
            etv: 1234.5,
            count: 180,
            pos_1: 5,
            pos_2_3: 10,
            pos_4_10: 40,
            pos_11_20: 30,
            pos_21_30: 20,
            pos_31_40: 20,
            pos_41_50: 15,
            pos_51_60: 15,
            pos_61_70: 10,
            pos_71_80: 5,
            pos_81_90: 5,
            pos_91_100: 5,
            is_new: 12,
            is_lost: 7,
          },
        },
      },
    ],
  };
}

export function fixtureRankedKeywords(target: string, limit: number) {
  const items = Array.from({ length: limit }, (_, i) => ({
    keyword_data: {
      keyword: `fixture keyword ${i + 1}`,
      keyword_info: { search_volume: 1000 - i * 5 },
      keyword_properties: { keyword_difficulty: (i * 7) % 100 },
      search_intent_info: { main_intent: i % 3 === 0 ? "transactional" : "informational" },
    },
    ranked_serp_element: { serp_item: { rank_group: (i % 20) + 1, url: `https://${target}/page-${(i % 50) + 1}`, etv: 500 - i * 4, rank_changes: { is_new: i % 10 === 0 } } },
  }));
  return { total_count: 180, items_count: items.length, items };
}

export function fixtureRelevantPages(target: string, limit: number) {
  const items = Array.from({ length: limit }, (_, i) => ({
    page_address: `https://${target}/page-${i + 1}`,
    metrics: { organic: { etv: 800 - i * 10, count: 60 - (i % 40), pos_1: i % 4, pos_2_3: i % 5 } },
  }));
  return { total_count: 75, items };
}
