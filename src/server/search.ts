import { normalize, tokens, meaningfulTokens, GENERIC_TERMS } from './names.ts';

export interface Searchable {
  id: string;
  slug: string;
  title: string;
  collection: string;
  aliases: string[];
  tags: string[];
  /** Records sharing a group key are variants of one asset; only one is ever shown as related. */
  groupKey?: string;
}

/**
 * Score an asset against a query. 0 = no match.
 * Exact title match ranks first, then alias exact, then prefix, then all-token matches, then partial.
 */
export function scoreAsset(query: string, a: Searchable): number {
  const q = normalize(query);
  if (!q) return 0;
  const title = normalize(a.title);
  const aliases = a.aliases.map(normalize);
  if (title === q) return 1000;
  if (aliases.includes(q)) return 900;
  const qTokens = q.split(' ');
  const titleTokens = title.split(' ');
  const nameTokens = [...titleTokens, ...aliases.flatMap((x) => x.split(' '))];
  let score = 0;
  if (title.startsWith(q + ' ') || title.startsWith(q)) score = Math.max(score, 700);
  const tokenHit = (t: string, pool: string[]) => pool.some((p) => p === t || p.startsWith(t));
  const allInTitle = qTokens.every((t) => tokenHit(t, titleTokens));
  const allInNames = qTokens.every((t) => tokenHit(t, nameTokens));
  if (allInTitle) score = Math.max(score, 600 + exactCount(qTokens, titleTokens) * 10 - titleTokens.length);
  else if (allInNames) score = Math.max(score, 500 + exactCount(qTokens, nameTokens) * 10 - titleTokens.length);
  else if (title.includes(q)) score = Math.max(score, 300);
  if (!score) {
    const tagTokens = a.tags.flatMap((t) => tokens(t));
    if (qTokens.every((t) => tokenHit(t, [...nameTokens, ...tagTokens]))) score = 200;
  }
  // A query made only of generic terms ("plant") still matches, but lower.
  if (score && qTokens.every((t) => GENERIC_TERMS.has(t))) score = Math.min(score, 150);
  return score;
}

function exactCount(q: string[], pool: string[]): number {
  return q.filter((t) => pool.includes(t)).length;
}

export function searchAssets<T extends Searchable>(query: string, assets: T[]): T[] {
  const q = normalize(query);
  if (!q) return [...assets].sort((a, b) => a.title.localeCompare(b.title));
  return assets
    .map((a) => ({ a, s: scoreAsset(q, a) }))
    .filter((x) => x.s > 0)
    .sort((x, y) => y.s - x.s || x.a.title.localeCompare(y.a.title))
    .map((x) => x.a);
}

function nameTokenSet(a: Searchable): Set<string> {
  return new Set([...meaningfulTokens(a.title), ...a.aliases.flatMap(meaningfulTokens)]);
}

/**
 * Related assets: share at least one meaningful name/alias token with the current asset.
 * Generic terms (plant, model, asset...) never count. Shared tokens are weighted by rarity
 * (a token shared by few assets is more telling), then collection and tags break ties.
 * The current asset and duplicate variants (same group key or same normalised title) are excluded.
 */
export function relatedAssets<T extends Searchable>(current: T, all: T[]): T[] {
  const sets = new Map<string, Set<string>>();
  const df = new Map<string, number>();
  for (const a of all) {
    const s = nameTokenSet(a);
    sets.set(a.id, s);
    for (const t of s) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const n = Math.max(all.length, 2);
  const mine = sets.get(current.id) ?? nameTokenSet(current);
  const myTitle = normalize(current.title);
  const myTags = new Set(current.tags.map(normalize));
  const seenTitles = new Set<string>([myTitle]);
  const seenGroups = new Set<string>(current.groupKey ? [current.groupKey] : []);
  const scored: { a: T; s: number }[] = [];
  for (const a of all) {
    if (a.id === current.id) continue;
    const theirs = sets.get(a.id) ?? nameTokenSet(a);
    let s = 0;
    for (const t of theirs) if (mine.has(t)) s += 100 * (1 + Math.log(n / (df.get(t) ?? 1)));
    if (s === 0) continue;
    if (a.collection === current.collection) s += 2;
    s += a.tags.map(normalize).filter((t) => myTags.has(t)).length;
    scored.push({ a, s });
  }
  scored.sort((x, y) => y.s - x.s || x.a.title.localeCompare(y.a.title));
  const out: T[] = [];
  for (const { a } of scored) {
    const t = normalize(a.title);
    if (seenTitles.has(t)) continue;
    if (a.groupKey && seenGroups.has(a.groupKey)) continue;
    seenTitles.add(t);
    if (a.groupKey) seenGroups.add(a.groupKey);
    out.push(a);
  }
  return out;
}