// Tests de la logique sensible : ce qui décide quoi supprimer et combien de place est libérée.
// Lancer avec : npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seedStatus, applySuggestions, titleKey, markDuplicates } from '../lib/suggest.js';
import { planEpisodeDeletion } from '../lib/episodes.js';
import { annotate, deletePaths } from '../lib/files.js';
import { WebDav } from '../lib/webdav.js';
import { newFileName, Optimizer } from '../lib/optimizer.js';
import { mergeConfig, normalizeConfig, maskConfig } from '../lib/settings.js';

const GB = 2 ** 30;
const DAY = 86400000;

// ---------------------------------------------------------------- Seed / suggestions

const rules = [{ tracker: 'c411', minDays: 10, minRatio: 2 }, { tracker: '', minDays: 7, minRatio: 1 }];

test('seed : la règle du tracker prime sur la règle par défaut', () => {
  const s = seedStatus({ trackers: ['tk.c411.org'], seedingDays: 8, ratio: 0.5 }, rules);
  assert.equal(s.ok, false);
  assert.equal(s.remainingDays, 2);
  assert.equal(s.rule, 'c411');
});

test('seed : le ratio minimum suffit même si la durée n\'est pas atteinte', () => {
  assert.equal(seedStatus({ trackers: ['autre.org'], seedingDays: 1, ratio: 1.2 }, rules).ok, true);
});

const item = (over = {}) => ({
  key: 'k', kind: 'series', title: 'Test', size: 10 * GB, watch: 'never', ageDays: 60,
  added: new Date(Date.now() - 60 * DAY).toISOString(), jellyfin: { total: 10, played: 0 },
  torrents: [{ trackers: ['x.org'], seedingDays: 30, ratio: 1.5, inactiveDays: 40, uploaded: 1 }],
  ratio: 1.5, arr: { app: 'sonarr', monitored: true }, ...over,
});

test('suggestion : jamais regardé depuis longtemps → suggéré, avec des raisons', () => {
  const [it] = applySuggestions([item()], {}, rules);
  assert.equal(it.suggestDelete, true);
  assert.ok(it.suggest.reasons.some((r) => /Jamais regardé/.test(r.label)));
  assert.ok(it.suggest.reasons.some((r) => /inactif/.test(r.label)));
});

test('suggestion : jamais suggéré tant que le seed minimum n\'est pas atteint', () => {
  const [it] = applySuggestions([item({ torrents: [{ trackers: ['x.org'], seedingDays: 2, ratio: 0.1, inactiveDays: 0 }] })], {}, rules);
  assert.equal(it.suggestDelete, false);
  assert.equal(it.suggest.blocked, true);
  assert.equal(it.seedRemaining, 5);
});

test('suggestion : un contenu ignoré n\'est plus suggéré', () => {
  const [it] = applySuggestions([item()], {}, rules, new Set(['k']));
  assert.equal(it.suggestDelete, false);
  assert.equal(it.suggest.ignored, true);
});

test('suggestion : en cours de visionnage → raison de garder', () => {
  const [it] = applySuggestions([item({ watch: 'partial', jellyfin: { total: 10, played: 3, lastPlayed: new Date(Date.now() - 2 * DAY).toISOString() } })], {}, rules);
  assert.equal(it.suggestDelete, false);
  assert.ok(it.suggest.keep.some((k) => /En cours/.test(k.label)));
});

test('doublons : un film Radarr et un torrent isolé du même film', () => {
  assert.equal(titleKey('Le.Grand.Film.2019.MULTi.1080p'), 'le grand film|2019');
  assert.equal(titleKey('Une.Serie.S01E02.1080p'), null);
  const items = [
    { kind: 'movie', title: 'Le Grand Film', year: 2019, size: 10 * GB },
    { kind: 'torrent', title: 'Le.Grand.Film.2019.2160p.REMUX', size: 60 * GB },
  ];
  markDuplicates(items);
  assert.equal(items[0].duplicates.length, 1);
  assert.equal(items[1].duplicates.length, 1);
});

// ---------------------------------------------------------------- Épisodes et packs

const detail = (hardlinks = true) => ({
  hardlinks,
  seasons: [{ season: 1, episodes: [1, 2, 3].map((n) => ({ fileId: n, size: GB, episodeIds: [n], code: `S01E0${n}`, torrents: n < 3 ? ['pack'] : ['solo'] })) }],
  torrents: {
    pack: { hash: 'pack', videoCount: 2, fileIds: [1, 2], size: 2 * GB },
    solo: { hash: 'solo', videoCount: 1, fileIds: [3], size: GB },
    orphan: { hash: 'orphan', videoCount: 1, fileIds: [], size: 3 * GB },
  },
  orphans: [{ hash: 'orphan', size: 3 * GB }],
});

test('épisodes : un épisode d\'un pack qui reste en seed ne libère rien (hardlinks)', () => {
  const p = planEpisodeDeletion(detail(), [1]);
  assert.equal(p.freed, 0);
  assert.equal(p.removeTorrents.length, 0);
  assert.equal(p.keptTorrents[0].hash, 'pack');
});

test('épisodes : tout le pack supprimé → pack retiré et place libérée', () => {
  const p = planEpisodeDeletion(detail(), [1, 2]);
  assert.equal(p.freed, 2 * GB);
  assert.deepEqual(p.removeTorrents.map((t) => t.hash), ['pack']);
});

test('épisodes : torrent seul et orphelin libèrent leur taille', () => {
  const p = planEpisodeDeletion(detail(), [3], ['orphan']);
  assert.equal(p.freed, 4 * GB);
});

test('épisodes : sans hardlinks, supprimer un épisode libère toujours sa taille', () => {
  assert.equal(planEpisodeDeletion(detail(false), [1]).freed, GB);
});

// ---------------------------------------------------------------- Explorateur de fichiers

const index = {
  managed: [{ path: '/Seedbox/SERIES/Silo (2023)', label: 'Silo', key: 'sonarr:1' }],
  protectedRoots: ['/Seedbox/SERIES', '/Seedbox'],
  jf: new Map(),
};

test('fichiers : statut géré / mixte / non géré', () => {
  assert.equal(annotate({ path: '/Seedbox/SERIES/Silo (2023)/S01E01.mkv', name: 'S01E01.mkv' }, index).status, 'managed');
  assert.equal(annotate({ path: '/Seedbox/SERIES', name: 'SERIES' }, index).status, 'mixed');
  const u = annotate({ path: '/Seedbox/SERIES/South Park', name: 'South Park' }, index);
  assert.equal(u.status, 'unmanaged');
  assert.equal(u.deletable, true);
});

test('fichiers : impossible de supprimer un contenu géré ou un dossier racine', async () => {
  const deleted = [];
  const dav = { delete: async (p) => deleted.push(p) };
  const r = await deletePaths(dav, ['/Seedbox/SERIES', '/Seedbox/SERIES/Silo (2023)', '/', '/Seedbox/SERIES/South Park'], index, { dryRun: false, log: () => {} });
  assert.deepEqual(deleted, ['/Seedbox/SERIES/South Park']);
  assert.deepEqual(r.map((x) => x.ok), [false, false, false, true]);
});

test('fichiers : le mode simulation ne supprime rien', async () => {
  const deleted = [];
  await deletePaths({ delete: async (p) => deleted.push(p) }, ['/Seedbox/SERIES/South Park'], index, { dryRun: true, log: () => {} });
  assert.equal(deleted.length, 0);
});

// ---------------------------------------------------------------- Chemins, noms, plage horaire, réglages

test('WebDAV : correspondance des chemins (préfixe le plus long)', () => {
  const d = new WebDav({ url: 'https://x/dav', pathMap: [{ from: '/downloads', to: '/A' }, { from: '/downloads/complete', to: '/Seedbox' }] });
  assert.equal(d.toDav('/downloads/complete/FILMS/x.mkv'), '/Seedbox/FILMS/x.mkv');
  assert.equal(d.toDav('/downloads/other'), '/A/other');
  assert.equal(d.toDav('/downloads/completed'), '/A/completed');
});

test('nom du fichier réencodé', () => {
  assert.equal(newFileName('Show - S01E01 - WEBDL-1080p x264.mp4'), 'Show - S01E01 - WEBDL-1080p x265.mkv');
  assert.equal(newFileName('Film.2020.1080p.H.264-GRP.mkv', 'AV1'), 'Film.2020.1080p.AV1-GRP.mkv');
});

test('plage horaire d\'encodage, y compris à cheval sur minuit', () => {
  const o = new Optimizer({ services: {}, webdav: null, ff: { ok: true, encoders: [] }, encoding: { schedule: { enabled: true, start: '23:00', end: '07:00' } }, root: '.', log: () => {} });
  const at = (h, m = 0) => new Date(2026, 0, 1, h, m);
  assert.equal(o.inWindow(at(23, 30)), true);
  assert.equal(o.inWindow(at(3)), true);
  assert.equal(o.inWindow(at(7)), false);
  assert.equal(o.inWindow(at(15)), false);
  o.setEncoding({ schedule: { enabled: false } });
  assert.equal(o.inWindow(at(15)), true);
});

test('réglages : un secret laissé vide garde l\'ancienne valeur et n\'est jamais renvoyé', () => {
  const current = normalizeConfig({ sonarr: { url: 'https://s', apiKey: 'SECRET' } });
  const next = mergeConfig(current, { sonarr: { url: 'https://s2', apiKey: '' } });
  assert.equal(next.sonarr.apiKey, 'SECRET');
  assert.equal(next.sonarr.url, 'https://s2');
  const masked = maskConfig(next);
  assert.equal(masked.sonarr.apiKey, '');
  assert.equal(masked.secretsSet['sonarr.apiKey'], true);
});

test('réglages : il reste toujours une règle de seed par défaut', () => {
  const next = mergeConfig(normalizeConfig({}), { seedRules: [{ tracker: 'c411', minDays: 5 }] });
  assert.ok(next.seedRules.some((r) => !r.tracker));
});
