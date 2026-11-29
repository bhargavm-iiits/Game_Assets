// Name normalisation, titles, slugs and tokens shared by import, search and related assets.

/** Lowercase, strip accents, turn underscores/hyphens/punctuation into spaces, collapse whitespace. */
export function normalize(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/([a-z])([0-9])/g, '$1 $2')
    .replace(/[_\-\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokens(input: string): string[] {
  const n = normalize(input);
  return n ? n.split(' ') : [];
}

/** Terms that never count as a meaningful match on their own. */
export const GENERIC_TERMS = new Set([
  'plant', 'plants', 'model', 'models', 'asset', 'assets', 'the', 'a', 'an', 'and', 'of', 'with', 'for',
  'low', 'high', 'poly', 'lowpoly', 'free', 'final', 'new', 'v', 'version', '3d', 'mesh', 'object', 'scene', 'leaf', 'tree',
]);

export function meaningfulTokens(input: string): string[] {
  return tokens(input).filter((t) => !GENERIC_TERMS.has(t) && !/^\d+$/.test(t) && t.length > 1);
}

export function slugify(input: string): string {
  const s = normalize(input).replace(/ /g, '-');
  return s || 'asset';
}

const SMALL = new Set(['a', 'an', 'and', 'of', 'the', 'in', 'on', 'with', 'for', 'to']);

function titleCase(words: string[]): string {
  return words
    .map((w, i) => {
      if (/^[A-Z0-9]{2,}$/.test(w)) return w; // keep acronyms like NPK
      const lw = w.toLowerCase();
      if (i > 0 && SMALL.has(lw)) return lw;
      return lw.charAt(0).toUpperCase() + lw.slice(1);
    })
    .join(' ');
}

/**
 * Derive a human-readable title from a model file basename.
 * Handles generator names like "Meshy_AI_Single_Soybean_Pod_20261112_image-to-3d-texture".
 */
export function titleFromBasename(base: string): string {
  let b = base;
  b = b.replace(/^Meshy[_ ]AI[_ ]/i, '');
  b = b.replace(/[_ -]?image[-_]to[-_]3d[-_]texture$/i, '');
  b = b.replace(/[_ -]\d{6,}$/g, '');
  b = b.replace(/[_ -]\d{6,}(?=[_ -])/g, '');
  b = b.replace(/([a-z])([A-Z])/g, '$1 $2');
  const words = b.split(/[_\-\s.]+/).filter(Boolean);
  return titleCase(words) || base;
}