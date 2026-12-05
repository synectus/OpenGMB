/** Offline answers in the documented shapes of the two Labs competitor endpoints. Deterministic; never stored as real data. */

const RIVALS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/**
 * competitors_domain: the target itself comes back first (as the real endpoint does), then ten rivals with falling shared keywords.
 * After them come a `www.` repeat of the first rival and a local name, which a mapper must drop. `limit` cuts the list like the provider does.
 */
export function fixtureCompetitorsDomain(target: string, limit: number) {
  const item = (domain: string, intersections: number, avg: number) => ({
    domain,
    avg_position: avg,
    intersections,
    full_domain_metrics: { organic: { etv: intersections * 40, count: intersections * 6 } },
  });
  const items = [
    item(target, 182, 12.5),
    ...RIVALS.map((n, i) => item(`rival-${n}.example`, 150 - i * 10, 8 + i)),
    item("www.rival-one.example", 5, 30),
    item("localhost", 4, 31),
  ].slice(0, limit);
  return { total_count: 2179, items_count: items.length, items };
}

const hash = (s: string) => [...s].reduce((a, c) => (a + c.charCodeAt(0)) % 9973, 0);

type Q = { target1: string; target2: string; intersections: boolean; limit: number };

/**
 * domain_intersection. `intersections: false`: 20 keywords every competitor shares (the site is absent) plus 5 only this competitor has.
 * `intersections: true`: 5 keywords where the site is behind at 11 to 15. A `target1` starting with `big-` reports a larger total than it returns.
 */
export function fixtureDomainIntersection(q: Q) {
  const h = hash(q.target1);
  const el = (target: string, rank: number, n: string) => ({ type: "organic", rank_group: rank, rank_absolute: rank, url: `https://${target}/${n}`, relative_url: `/${n}`, etv: Math.max(1, 300 - rank * 20) });
  const kw = (keyword: string, i: number) => ({ keyword, keyword_info: { search_volume: 900 - i * 20 }, keyword_properties: { keyword_difficulty: (i * 11) % 100 }, search_intent_info: { main_intent: i % 2 ? "informational" : "commercial" } });
  const all = q.intersections
    ? Array.from({ length: 5 }, (_, i) => ({
        keyword_data: kw(`fixture behind keyword ${i + 1}`, i),
        first_domain_serp_element: el(q.target1, 1 + ((i + h) % 10), `behind-${i + 1}`),
        second_domain_serp_element: el(q.target2, 11 + i, `own-${i + 1}`),
      }))
    : [
        ...Array.from({ length: 20 }, (_, i) => ({ keyword_data: kw(`fixture gap keyword ${i + 1}`, i), first_domain_serp_element: el(q.target1, 1 + ((i + h) % 10), `gap-${i + 1}`) })),
        ...Array.from({ length: 5 }, (_, i) => ({ keyword_data: kw(`${q.target1} only keyword ${i + 1}`, 20 + i), first_domain_serp_element: el(q.target1, 1 + ((i + h) % 10), `only-${i + 1}`) })),
      ];
  const items = all.slice(0, q.limit);
  return { total_count: q.target1.startsWith("big-") ? 500 : all.length, items_count: items.length, items };
}
