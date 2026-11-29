import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, titleFromBasename, slugify } from '../../src/server/names.ts';
import { searchAssets, relatedAssets, scoreAsset, type Searchable } from '../../src/server/search.ts';

const A = (id: string, title: string, extra: Partial<Searchable> = {}): Searchable => ({ id, slug: slugify(title), title, collection: 'C', aliases: [], tags: [], groupKey: id, ...extra });
const catalog = [
  A('maize', 'Maize plant', { aliases: ['corn'] }),
  A('cr', 'Corn Common Rust'),
  A('gls', 'Corn Gray Leaf Spot'),
  A('nlb', 'Corn Northern Leaf Blight'),
  A('wc', 'Watering Can'),
  A('rust', 'Wheat Rust'),
  A('potplant', 'Potted Plant'),
];

test('normalize folds case, underscores, hyphens, punctuation and spaces', () => {
  assert.equal(normalize('  CORN  '), 'corn');
  assert.equal(normalize('corn_common-rust!!'), 'corn common rust');
  assert.equal(normalize('Gray   Leaf\tSpot (Cercospora)'), 'gray leaf spot cercospora');
});

test('titles are derived from file names, including generator names', () => {
  assert.equal(titleFromBasename('corn_gray_leaf_spot'), 'Corn Gray Leaf Spot');
  assert.equal(titleFromBasename('Meshy_AI_Single_Soybean_Pod_20261112_image-to-3d-texture'), 'Single Soybean Pod');
  assert.equal(titleFromBasename('BunsenBurner'), 'Bunsen Burner');
});

test('search for maize and corn finds the relevant models, exact matches first', () => {
  assert.deepEqual(searchAssets('maize', catalog).map((a) => a.id), ['maize']);
  const corn = searchAssets('corn', catalog).map((a) => a.id);
  assert.equal(corn[0], 'maize', 'exact alias match ranks first');
  assert.deepEqual(corn.slice(1).sort(), ['cr', 'gls', 'nlb']);
  assert.deepEqual(searchAssets('  CORN  ', catalog).map((a) => a.id), corn);
  assert.deepEqual(searchAssets('corn_gray-leaf', catalog).map((a) => a.id), ['gls']);
  assert.equal(searchAssets('Corn Common Rust', catalog)[0].id, 'cr');
  assert.equal(searchAssets('xylophone', catalog).length, 0);
});

test('empty query returns the whole library', () => {
  assert.equal(searchAssets('', catalog).length, catalog.length);
});

test('generic terms alone score low', () => {
  assert.ok(scoreAsset('plant', catalog[0]) <= 150);
});

test('related assets share meaningful tokens; generic-only matches are ignored', () => {
  const rel = relatedAssets(catalog[0], catalog).map((a) => a.id);
  assert.deepEqual(rel, ['cr', 'gls', 'nlb']);
  assert.ok(!rel.includes('maize'), 'current asset excluded');
  assert.ok(!rel.includes('potplant'), '"plant" alone is not a match');
  assert.ok(!rel.includes('wc'));
});

test('related ranks rarer shared tokens first and excludes duplicate variants', () => {
  const dup = A('cr2', 'Corn Common Rust', { groupKey: 'other' });
  const rusts = ['Apple Rust', 'Soybean Rust', 'Sugarcane Rust', 'Blueberry Rust'].map((t, i) => A('r' + i, t));
  const rel = relatedAssets(catalog[1], [...catalog, ...rusts, dup]).map((a) => a.id);
  assert.equal(rel.filter((id) => id === 'cr2').length, 0, 'same-title variant of the current asset excluded');
  assert.ok(rel.indexOf('gls') < rel.indexOf('rust'), 'corn siblings rank before rust matches');
});