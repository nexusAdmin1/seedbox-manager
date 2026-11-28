import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseName, StreamingService, streamingSummary } from '../lib/streaming.js';
import { applySuggestions } from '../lib/suggest.js';

test('noms de fichiers : série, film, intégrale', () => {
  assert.deepEqual(parseName('South Park S01-S21 MULTi 1080p BluRay x264-GLaDOS'), { type: 'tv', title: 'South Park', year: null });
  assert.deepEqual(parseName('The.Office.US.S03E05.1080p.WEB.mkv'), { type: 'tv', title: 'The Office US', year: null });
  assert.deepEqual(parseName('Sinners.2025.MULTi.VFF.2160p.UHD.BluRay.REMUX'), { type: 'movie', title: 'Sinners', year: 2025 });
  assert.deepEqual(parseName('House of the Dragon (2022) [imdb-tt11198330]'), { type: 'movie', title: 'House of the Dragon', year: 2022 });
  assert.equal(parseName('The Amazing World Of Gumball.2011.INTEGRALE.TRUEFRENCH.1080p').type, 'tv');
});

test('abonnements : correspondance souple des noms de plateformes', () => {
  const s = streamingSummary({ flatrate: ['Netflix', 'Disney Plus', 'Max'], free: [], link: null }, ['netflix', 'Disney']);
  assert.deepEqual(s.mine, ['Netflix', 'Disney Plus']);
});

test('suggestion : disponible sur un de mes abonnements = +2', () => {
  const base = { key: 'k', kind: 'movie', title: 'X', size: 1, watch: 'watched', ageDays: 1, torrents: [{ trackers: [], seedingDays: 99, ratio: 5, inactiveDays: 0, uploaded: 1 }], ratio: 5 };
  const [a] = applySuggestions([{ ...base, streaming: { flatrate: ['Netflix'], free: [], mine: ['Netflix'] } }]);
  const [b] = applySuggestions([{ ...base, streaming: { flatrate: ['Netflix'], free: [], mine: [] } }]);
  assert.equal(a.suggest.score - b.suggest.score, 1);
  assert.ok(a.suggest.reasons.some((r) => /ton abonnement/.test(r.label)));
});

test('cache streaming : identifiant direct, recherche, introuvable', async () => {
  const calls = [];
  const fake = {
    async providers(type, id) { calls.push(`p:${type}:${id}`); return { flatrate: id === 1 ? ['Netflix'] : [], free: [], rent: [], buy: [], link: null }; },
    async search(type, title) { calls.push(`s:${type}:${title}`); return title === 'Connu' && type === 'tv' ? 2 : null; },
    async findByTvdb() { return null; },
    async findByImdb() { return null; },
  };
  const svc = new StreamingService({ tmdb: fake, cachePath: null });
  const refs = [{ type: 'movie', tmdb: 1 }, { type: null, title: 'Connu', year: null }, { type: 'movie', title: 'Inconnu', year: 2020 }];
  const r = await svc.refresh(refs);
  assert.equal(r.updated, 3);
  assert.deepEqual(svc.lookup(refs[0]).flatrate, ['Netflix']);
  assert.equal(svc.lookup(refs[1]).tmdb, 'tv:2'); // trouvé en série après un essai en film
  assert.equal(svc.lookup(refs[2]).notFound, true);
  // Deuxième passage : tout vient du cache
  const before = calls.length;
  await svc.refresh(refs);
  assert.equal(calls.length, before);
});

test('suggestion : un contenu en cours de visionnage n\'est pas suggéré pour le seul streaming', () => {
  const [it] = applySuggestions([{
    key: 'k', kind: 'series', title: 'X', size: 1, watch: 'partial', ageDays: 50,
    jellyfin: { total: 10, played: 3, lastPlayed: new Date(Date.now() - 3 * 86400000).toISOString() },
    torrents: [{ trackers: [], seedingDays: 99, ratio: 5, inactiveDays: 0, uploaded: 1 }], ratio: 5,
    streaming: { flatrate: ['Netflix'], free: [], mine: ['Netflix'] },
  }]);
  assert.equal(it.suggestDelete, false);
});
