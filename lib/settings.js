// Lecture / écriture de config.json depuis l'app, tests de connexion
// et détection automatique de la correspondance des chemins WebDAV.

import { Transmission, Arr, Jellyfin } from './clients.js';
import { WebDav } from './webdav.js';
import { DEFAULT_PRESET } from './presets.js';
import { DEFAULT_SUGGEST } from './suggest.js';
import { Tmdb } from './streaming.js';

export const DEFAULT_CONFIG = {
  port: 8787,
  quotaTB: 3,
  dryRun: true,
  transmission: { url: '', username: '', password: '' },
  sonarr: { url: '', apiKey: '' },
  radarr: { url: '', apiKey: '' },
  jellyfin: { url: '', apiKey: '', user: '' },
  webdav: { url: '', username: '', password: '', pathMap: [] },
  encoding: {
    workDir: '', presetId: DEFAULT_PRESET, minSavingPct: 20,
    // Plage horaire d'encodage (ex. la nuit) : en dehors, la file attend
    schedule: { enabled: false, start: '01:00', end: '08:00' },
  },
  // Seuils des suggestions de suppression (rien n'est jamais supprimé automatiquement)
  suggest: { ...DEFAULT_SUGGEST },
  // Disponibilité en streaming via TMDB (clé gratuite sur themoviedb.org)
  streaming: { tmdbKey: '', country: 'FR', mine: [] },
  // Seed minimum par tracker (tracker vide = règle par défaut)
  seedRules: [{ tracker: '', minDays: 7, minRatio: 1 }],
};

// Champs jamais renvoyés au navigateur
export const SECRETS = [
  ['transmission', 'password'], ['sonarr', 'apiKey'], ['radarr', 'apiKey'],
  ['jellyfin', 'apiKey'], ['webdav', 'password'], ['streaming', 'tmdbKey'],
];

const clone = (o) => JSON.parse(JSON.stringify(o));

// Complète une config (éventuellement ancienne ou partielle) avec les valeurs par défaut
export function normalizeConfig(cfg = {}) {
  const out = clone(DEFAULT_CONFIG);
  for (const [k, v] of Object.entries(cfg)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object') out[k] = { ...out[k], ...v };
    else out[k] = v;
  }
  if (!Array.isArray(out.webdav.pathMap)) out.webdav.pathMap = [];
  if (!Array.isArray(out.seedRules)) out.seedRules = clone(DEFAULT_CONFIG.seedRules);
  out.encoding.schedule = { ...DEFAULT_CONFIG.encoding.schedule, ...(out.encoding.schedule || {}) };
  return out;
}

// Version envoyée au navigateur : secrets remplacés par un indicateur "déjà renseigné"
export function maskConfig(cfg) {
  const out = clone(cfg);
  out.secretsSet = {};
  for (const [s, k] of SECRETS) {
    out.secretsSet[`${s}.${k}`] = !!cfg[s]?.[k];
    if (out[s]) out[s][k] = '';
  }
  return out;
}

// Fusionne ce qu'envoie le navigateur : un secret laissé vide garde l'ancienne valeur
export function mergeConfig(current, incoming) {
  const next = normalizeConfig({ ...current, ...pick(incoming) });
  for (const [s, k] of SECRETS) {
    if (!incoming?.[s]?.[k]) next[s][k] = current?.[s]?.[k] || '';
  }
  for (const s of ['transmission', 'sonarr', 'radarr', 'jellyfin', 'webdav']) {
    next[s].url = String(next[s].url || '').trim();
    if (next[s].url && !/^https?:\/\//i.test(next[s].url)) throw new Error(`${s} : l'adresse doit commencer par http:// ou https://`);
  }
  next.webdav.pathMap = (next.webdav.pathMap || [])
    .map((m) => ({ from: String(m.from || '').trim(), to: String(m.to || '').trim() }))
    .filter((m) => m.from && m.to);
  next.quotaTB = Number(next.quotaTB) || 3;
  const mine = next.streaming?.mine;
  next.streaming = {
    tmdbKey: String(next.streaming?.tmdbKey || '').trim(),
    country: (String(next.streaming?.country || 'FR').trim().toUpperCase().slice(0, 2)) || 'FR',
    mine: (Array.isArray(mine) ? mine : String(mine || '').split(',')).map((x) => String(x).trim()).filter(Boolean),
  };
  next.seedRules = (next.seedRules || [])
    .map((r) => ({ tracker: String(r.tracker || '').trim(), minDays: Math.max(0, Number(r.minDays) || 0), minRatio: Math.max(0, Number(r.minRatio) || 0) }))
    .filter((r, i, arr) => arr.findIndex((x) => x.tracker === r.tracker) === i);
  if (!next.seedRules.some((r) => !r.tracker)) next.seedRules.push({ tracker: '', minDays: 7, minRatio: 1 });
  for (const k of Object.keys(DEFAULT_CONFIG.suggest)) {
    const v = Number(next.suggest[k]);
    next.suggest[k] = Number.isFinite(v) && v >= 0 ? v : DEFAULT_CONFIG.suggest[k];
  }
  const hhmm = (v, d) => (/^\d{1,2}:\d{2}$/.test(String(v || '')) ? String(v).padStart(5, '0') : d);
  next.encoding.schedule = {
    enabled: !!next.encoding.schedule?.enabled,
    start: hhmm(next.encoding.schedule?.start, '01:00'),
    end: hhmm(next.encoding.schedule?.end, '08:00'),
  };
  next.encoding.minSavingPct = Math.min(90, Math.max(0, Number(next.encoding.minSavingPct) || 20));
  next.dryRun = !!next.dryRun;
  return next;
}

function pick(incoming = {}) {
  const keys = Object.keys(DEFAULT_CONFIG);
  return Object.fromEntries(Object.entries(incoming).filter(([k]) => keys.includes(k)));
}

const has = (c, ...keys) => c && keys.every((k) => c[k]);

export function buildServices(cfg) {
  return {
    transmission: has(cfg.transmission, 'url') ? new Transmission(cfg.transmission) : null,
    sonarr: has(cfg.sonarr, 'url', 'apiKey') ? new Arr('sonarr', cfg.sonarr) : null,
    radarr: has(cfg.radarr, 'url', 'apiKey') ? new Arr('radarr', cfg.radarr) : null,
    jellyfin: has(cfg.jellyfin, 'url', 'apiKey') ? new Jellyfin(cfg.jellyfin) : null,
  };
}

export function buildWebDav(cfg) {
  return has(cfg.webdav, 'url') ? new WebDav(cfg.webdav) : null;
}

const withTimeout = (p, ms = 15000) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error('pas de réponse (délai dépassé)')), ms)),
]);

// Teste un service avec la config fournie. Retourne { ok, message }.
export async function testService(name, cfg) {
  try {
    const msg = await withTimeout((async () => {
      switch (name) {
        case 'transmission': {
          if (!cfg.transmission.url) throw new Error('adresse manquante');
          const t = new Transmission(cfg.transmission);
          const s = await t.call('session-get', { fields: ['version', 'download-dir'] });
          return `Transmission ${s.version} · dossier ${s['download-dir']}`;
        }
        case 'sonarr':
        case 'radarr': {
          if (!cfg[name].url || !cfg[name].apiKey) throw new Error('adresse ou clé API manquante');
          const a = new Arr(name, cfg[name]);
          const s = await a.req('/system/status');
          const roots = await a.rootFolders();
          return `${s.appName || name} ${s.version} · ${roots.length} dossier(s) racine : ${roots.join(', ')}`;
        }
        case 'jellyfin': {
          if (!cfg.jellyfin.url || !cfg.jellyfin.apiKey) throw new Error('adresse ou clé API manquante');
          const j = new Jellyfin(cfg.jellyfin);
          const info = await j.req('/System/Info');
          const users = await j.req('/Users');
          const uid = await j.userId();
          const u = users.find((x) => x.Id === uid);
          return `Jellyfin ${info.Version} · utilisateur « ${u?.Name} »${cfg.jellyfin.user ? '' : ' (choisi automatiquement)'}`;
        }
        case 'streaming': {
          if (!cfg.streaming.tmdbKey) throw new Error('clé API TMDB manquante');
          const names = await new Tmdb(cfg.streaming).regionProviders();
          return `TMDB OK · ${names.length} plateformes en ${cfg.streaming.country} (ex. ${names.slice(0, 6).join(', ')})`;
        }
        case 'webdav': {
          if (!cfg.webdav.url) throw new Error('adresse manquante');
          const d = new WebDav(cfg.webdav);
          const dirs = await d.listDirs('/');
          return `Connecté · dossiers à la racine : ${dirs.join(', ') || '(aucun)'}`;
        }
        default:
          throw new Error('service inconnu');
      }
    })());
    return { ok: true, message: msg };
  } catch (e) {
    return { ok: false, message: describeError(e) };
  }
}

// Messages compréhensibles pour les erreurs réseau courantes
function describeError(e) {
  const code = e.code || e.cause?.code || e.cause?.errors?.[0]?.code;
  const known = {
    ECONNREFUSED: 'connexion refusée : vérifie l\'adresse et le port',
    ENOTFOUND: 'serveur introuvable : vérifie le nom de domaine',
    EAI_AGAIN: 'serveur introuvable (DNS) : vérifie ta connexion internet',
    ETIMEDOUT: 'pas de réponse du serveur : vérifie l\'adresse et le port',
    ECONNRESET: 'connexion coupée par le serveur : http au lieu de https ?',
    CERT_HAS_EXPIRED: 'certificat HTTPS expiré',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'certificat HTTPS auto-signé non accepté',
    ERR_SSL_WRONG_VERSION_NUMBER: 'mauvais protocole : essaie http:// au lieu de https://',
  };
  if (code && known[code]) return known[code];
  if (e.cause?.message === 'bad port') return 'port invalide ou interdit : vérifie l\'adresse';
  if (/Unexpected token|JSON/.test(e.message)) return 'réponse inattendue : l\'adresse ne pointe pas vers le bon service ?';
  return code ? `${e.message} (${code})` : e.message;
}

// Cherche dans WebDAV les dossiers racine de Sonarr/Radarr (et le dossier de
// téléchargement de Transmission) pour proposer la correspondance des chemins.
export async function detectPathMap(cfg) {
  if (!cfg.webdav.url) throw new Error('Renseigne d\'abord WebDAV');
  const dav = new WebDav({ ...cfg.webdav, pathMap: [] });
  const svc = buildServices(cfg);

  const samples = [];
  const arrRoots = [];
  for (const k of ['sonarr', 'radarr']) {
    if (svc[k]) { try { const roots = await svc[k].rootFolders(); samples.push(...roots); arrRoots.push(...roots); } catch { /* ignore */ } }
  }
  if (svc.transmission) {
    try { samples.push((await svc.transmission.call('session-get', { fields: ['download-dir'] }))['download-dir']); } catch { /* ignore */ }
  }
  const clean = (p) => '/' + String(p).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const wanted = [...new Set(samples.filter(Boolean).map(clean))];
  if (!wanted.length) throw new Error('Aucun chemin à rechercher : configure Sonarr, Radarr ou Transmission d\'abord');

  // Parcours en largeur de WebDAV (4 niveaux max, requêtes en parallèle par lots),
  // arrêté dès que tous les dossiers recherchés ont été vus.
  // Les dossiers racine Sonarr/Radarr doivent être trouvés ; celui de Transmission est facultatif.
  const wantedNames = new Set((arrRoots.length ? arrRoots : wanted).map((w) => String(w).split('/').filter(Boolean).pop()).filter(Boolean));
  const seenNames = new Set();
  const dirs = [];
  let frontier = ['/'];
  let requests = 0;
  for (let depth = 0; depth < 4 && frontier.length && requests < 80; depth++) {
    const next = [];
    for (let i = 0; i < frontier.length && requests < 80; i += 8) {
      const batch = frontier.slice(i, i + 8);
      requests += batch.length;
      const results = await Promise.all(batch.map((d) => dav.listDirs(d).catch(() => [])));
      for (const children of results) {
        dirs.push(...children);
        next.push(...children);
        for (const c of children) seenNames.add(c.split('/').pop());
      }
    }
    // Tous les dossiers recherchés (sauf peut-être celui de Transmission) sont trouvés : inutile d'aller plus loin
    const missing = [...wantedNames].filter((n) => !seenNames.has(n));
    if (!missing.length) break;
    frontier = next;
  }

  const seg = (p) => p.split('/').filter(Boolean);
  const votes = new Map();
  const found = [];
  for (const w of wanted) {
    const ws = seg(w);
    let best = null;
    for (const d of dirs) {
      const ds = seg(d);
      let n = 0;
      while (n < ws.length && n < ds.length && ws[ws.length - 1 - n] === ds[ds.length - 1 - n]) n++;
      if (n > 0 && (!best || n > best.n)) best = { n, d, ds };
    }
    if (!best) { found.push({ path: w, dav: null }); continue; }
    const from = '/' + ws.slice(0, ws.length - best.n).join('/');
    const to = '/' + best.ds.slice(0, best.ds.length - best.n).join('/');
    found.push({ path: w, dav: best.d });
    if (from !== to) {
      const key = `${from}\u0000${to}`;
      votes.set(key, (votes.get(key) || 0) + 1);
    }
  }
  const pathMap = [...votes.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => { const [from, to] = k.split('\u0000'); return { from, to }; })
    // un même préfixe "from" ne doit apparaître qu'une fois
    .filter((m, i, arr) => arr.findIndex((x) => x.from === m.from) === i);

  return { pathMap, found, scanned: dirs.length };
}
