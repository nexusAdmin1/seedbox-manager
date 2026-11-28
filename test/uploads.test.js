import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UploadHistory } from '../lib/uploads.js';
import { applySuggestions } from '../lib/suggest.js';

const GB = 2 ** 30;
const DAY = 86400000;
const t0 = Date.UTC(2026, 0, 1);

test('historique : envoi sur 7 jours, un relevé par heure au plus', () => {
  const h = new UploadHistory(null);
  h.record([{ hash: 'a', uploaded: 10 * GB }], t0);
  h.record([{ hash: 'a', uploaded: 11 * GB }], t0 + 10 * 60000); // < 1 h : ignoré
  assert.equal(h.data.a.length, 1);
  for (let d = 1; d <= 10; d++) h.record([{ hash: 'a', uploaded: (10 + d) * GB }], t0 + d * DAY);
  const r = h.recent('a', 20 * GB, 7, t0 + 10 * DAY);
  assert.equal(r.bytes, 7 * GB);
  assert.equal(r.days, 7);
});

test('historique : fenêtre plus courte tant qu\'il manque des jours', () => {
  const h = new UploadHistory(null);
  h.record([{ hash: 'a', uploaded: 0 }], t0);
  const r = h.recent('a', 2 * GB, 7, t0 + 2 * DAY);
  assert.equal(r.bytes, 2 * GB);
  assert.equal(r.days, 2);
  assert.equal(new UploadHistory(null).recent('x', 5, 7).bytes, null);
});

test('historique : les torrents disparus sont oubliés', () => {
  const h = new UploadHistory(null);
  h.record([{ hash: 'a', uploaded: 1 }, { hash: 'b', uploaded: 1 }], t0);
  h.record([{ hash: 'a', uploaded: 2 }], t0 + 2 * 3600000);
  assert.deepEqual(Object.keys(h.data), ['a']);
});

const movie = (torrent, over = {}) => ({
  key: 'k', kind: 'movie', title: 'X', size: 10 * GB, watch: 'never', ageDays: 60,
  added: new Date(Date.now() - 60 * DAY).toISOString(), jellyfin: { total: 1, played: 0 },
  torrents: [{ trackers: [], seedingDays: 30, ratio: 2, inactiveDays: 0, uploaded: GB, ...torrent }],
  ratio: torrent.ratio ?? 2, ...over,
});
const rules = [{ tracker: '', minDays: 7, minRatio: 1 }];

test('optimisation bloquée : seed minimum pas atteint (ratio < 1)', () => {
  const [it] = applySuggestions([movie({ seedingDays: 2, ratio: 0.4 })], {}, rules);
  assert.equal(it.optimizeBlock.code, 'seed');
});

test('optimisation bloquée : le torrent envoie encore beaucoup', () => {
  const it = movie({ ratio: 6 }, { up7d: 3 * GB, upDays: 7 });
  applySuggestions([it], {}, rules);
  assert.equal(it.optimizeBlock.code, 'earning');
  assert.ok(it.suggest.keep.some((k) => /Rapporte encore/.test(k.label)));
});

test('optimisation permise : seed terminé et plus rien envoyé', () => {
  const it = movie({ ratio: 6, inactiveDays: 40 }, { up7d: 0, upDays: 7 });
  applySuggestions([it], {}, rules);
  assert.equal(it.optimizeBlock, null);
  assert.ok(it.suggest.reasons.some((r) => /Plus rien envoyé|Rien envoyé/.test(r.label)));
});

test('seuil réglable : 5 Go envoyés ne protègent plus si le seuil est à 10 Go', () => {
  const it = movie({ ratio: 6 }, { up7d: 5 * GB, upDays: 7 });
  applySuggestions([it], { protectUpGB: 10 }, rules);
  assert.equal(it.optimizeBlock, null);
});

test('sans historique : protégé seulement si le torrent envoie beaucoup en moyenne', () => {
  const busy = movie({ ratio: 6, uploaded: 60 * GB, seedingDays: 30, inactiveDays: 0 });
  const quiet = movie({ ratio: 0.3, uploaded: 0.6 * GB, seedingDays: 60, inactiveDays: 1 });
  applySuggestions([busy, quiet], {}, rules);
  assert.equal(busy.optimizeBlock?.code, 'earning');
  assert.equal(quiet.optimizeBlock, null);
});

test('optimisation forcée : seuls les contenus explicitement cochés passent', async () => {
  const { Optimizer } = await import('../lib/optimizer.js');
  const svc = { transmission: { torrentFiles: async () => [{ files: [{ path: '/d/a.mkv', size: 10 }] }] } };
  const o = new Optimizer({ services: svc, webdav: null, ff: { ok: true, encoders: ['libx265'] }, encoding: {}, root: '.', queueFile: 'nope', log: () => {} });
  o.save = async () => {};
  o.kick = () => {};
  const items = ['a', 'b'].map((k) => ({ key: k, title: k, arr: null, torrents: [{ hash: k }], optimizeBlock: { label: 'Rapporte encore du ratio' } }));
  const added = await o.enqueue(items, 'x265-balanced', { forceKeys: ['b'] });
  assert.deepEqual(added.map((j) => j.key), ['b']);
  assert.deepEqual(o.lastSkipped.map((s) => s.title), ['a']);
});
