import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOverview, deleteItems } from './lib/library.js';
import { mockServices, MockDav } from './lib/mock.js';
import { detect } from './lib/ffmpeg.js';
import { Optimizer } from './lib/optimizer.js';
import { seriesDetail, deleteEpisodes } from './lib/episodes.js';
import { buildIndex, listFolder, folderSize, deletePaths, scanUnmanaged } from './lib/files.js';
import { Tmdb, StreamingService, streamingSummary, parseName } from './lib/streaming.js';
import { MockTmdb } from './lib/mock.js';
import { PosterService, demoPoster } from './lib/posters.js';
import { UploadHistory } from './lib/uploads.js';
import {
  normalizeConfig, maskConfig, mergeConfig, buildServices, buildWebDav, testService, detectPathMap,
} from './lib/settings.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(ROOT, 'config.json');
const LOG_PATH = join(ROOT, 'deletions.log');

// --mock : données fictives pour découvrir l'app sans seedbox
const mock = process.argv.includes('--mock');
const openBrowser = process.argv.includes('--open');
const PREFS_PATH = join(ROOT, mock ? 'demo-prefs.json' : 'prefs.json');
let configured = mock || existsSync(CONFIG_PATH);
let config = normalizeConfig(mock
  ? { dryRun: false, encoding: { workDir: join(ROOT, 'demo-work') } }
  : configured ? JSON.parse(await readFile(CONFIG_PATH, 'utf8')) : {});

const ff = await detect(config.encoding);
let services = mock ? mockServices() : buildServices(config);
let webdav = mock ? new MockDav(join(ROOT, 'demo-seedbox'), ff.ffmpeg) : buildWebDav(config);

// Disponibilité en streaming (TMDB) : le cache survit aux changements de réglages
const streaming = new StreamingService({ tmdb: null, cachePath: join(ROOT, mock ? 'demo-streaming.json' : 'streaming-cache.json') });
const setTmdb = () => {
  streaming.tmdb = mock ? new MockTmdb() : config.streaming?.tmdbKey ? new Tmdb(config.streaming) : null;
};
setTmdb();
await streaming.load();

// Historique d'envoi des torrents (pour savoir lesquels rapportent encore du ratio)
const uploads = new UploadHistory(join(ROOT, mock ? 'demo-uploads.json' : 'upload-history.json'));
await uploads.load();

// Affiches (cache disque local)
const posters = new PosterService({ dir: join(ROOT, mock ? 'demo-posters' : 'posters') });
const setPosterSources = () => {
  posters.streaming = streaming;
  posters.jellyfin = !mock && config.jellyfin?.url && config.jellyfin?.apiKey
    ? { url: String(config.jellyfin.url).replace(/\/+$/, ''), apiKey: config.jellyfin.apiKey } : null;
};
setPosterSources();

const logLine = (line) => appendFile(LOG_PATH, `${new Date().toISOString()}\t${line}\n`).catch(() => {});
const optimizer = new Optimizer({
  services, webdav, ff,
  encoding: config.encoding,
  dryRun: config.dryRun,
  root: ROOT,
  queueFile: mock ? 'demo-queue.json' : 'queue.json',
  statsFile: mock ? 'demo-stats.json' : 'stats.json',
  log: (l) => logLine(`ENCODAGE\t${l}`),
});
await optimizer.init();

// Préférences de l'utilisateur : suggestions qu'il a choisi d'ignorer
let prefs = { ignored: [] };
try { if (existsSync(PREFS_PATH)) prefs = { ignored: [], ...JSON.parse(await readFile(PREFS_PATH, 'utf8')) }; } catch { /* fichier abîmé : on repart de zéro */ }
const savePrefs = () => writeFile(PREFS_PATH, JSON.stringify(prefs, null, 1)).catch(() => {});

let cache = null;
let cacheAt = 0;
async function overview(force) {
  if (!force && cache && Date.now() - cacheAt < 60_000) return cache;
  cache = await buildOverview(services, {
    suggest: config.suggest, seedRules: config.seedRules, ignored: new Set(prefs.ignored),
    streaming, mine: config.streaming?.mine || [], uploads,
  });
  cacheAt = Date.now();
  return cache;
}

// Dossiers racine de Sonarr / Radarr et dossier de téléchargement : jamais supprimables
let rootsCache = { at: 0, list: [] };
async function rootFolders() {
  if (Date.now() - rootsCache.at < 300_000) return rootsCache.list;
  const list = [];
  for (const k of ['sonarr', 'radarr']) {
    try { if (services[k]?.rootFolders) list.push(...(await services[k].rootFolders())); } catch { /* ignore */ }
  }
  try {
    if (services.transmission?.call) list.push((await services.transmission.call('session-get', { fields: ['download-dir'] }))['download-dir']);
    else if (services.transmission?.freeSpace) list.push((await services.transmission.freeSpace()).path);
  } catch { /* ignore */ }
  rootsCache = { at: Date.now(), list };
  return list;
}

// Applique une nouvelle config sans redémarrer l'app
async function applyConfig(next) {
  config = next;
  if (!mock) {
    await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2));
    configured = true;
    services = buildServices(config);
    webdav = buildWebDav(config);
    optimizer.svc = services;
    optimizer.dav = webdav;
  }
  optimizer.setEncoding(config.encoding);
  optimizer.dryRun = config.dryRun;
  // Changer de pays invalide le cache de streaming
  if (streaming.tmdb?.country && streaming.tmdb.country !== (config.streaming?.country || 'FR')) streaming.cache = { providers: {}, ids: {} };
  setTmdb();
  setPosterSources();
  cache = null;
  rootsCache.at = 0;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readBody(req) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 1e6) throw new Error('Requête trop grosse');
  }
  return data ? JSON.parse(data) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const isApi = url.pathname.startsWith('/api/');

    // Toute action qui modifie quelque chose doit venir de la page elle-même
    // (un site tiers ne peut pas ajouter cet en-tête sans autorisation CORS).
    if (isApi && req.method === 'POST' && req.headers['x-requested-by'] !== 'seedbox-manager') {
      return send(res, 403, { error: 'Interdit' });
    }

    if (url.pathname === '/api/status') {
      return send(res, 200, {
        mock,
        configured,
        dryRun: config.dryRun,
        minScore: config.suggest?.minScore ?? 2,
        quotaBytes: (config.quotaTB || 3) * 2 ** 40,
        services: { ...Object.fromEntries(Object.entries(services).map(([k, v]) => [k, !!v])), webdav: !!webdav },
        ffmpeg: ff.ok,
        streaming: streaming.enabled,
        country: config.streaming?.country || 'FR',
      });
    }

    // Espace disque en direct (léger : interrogé chaque minute par la page)
    if (url.pathname === '/api/space') {
      try { return send(res, 200, services.transmission ? await services.transmission.freeSpace() : null); } catch (e) { return send(res, 200, null); }
    }

    if (url.pathname === '/api/overview') {
      if (!configured) return send(res, 200, { items: [], errors: {}, used: 0, space: null, generatedAt: null });
      return send(res, 200, await overview(url.searchParams.has('refresh')));
    }

    if (url.pathname === '/api/delete' && req.method === 'POST') {
      const { keys, torrents = true, library = true, onlyUnlinked = false } = await readBody(req);
      const data = await overview(false);
      const items = data.items.filter((it) => keys.includes(it.key));
      const results = await deleteItems(services, items, { torrents, library, onlyUnlinked }, {
        dryRun: config.dryRun,
        log: (r) => logLine(`SUPPRESSION\t${r.ok ? 'OK' : 'ERREUR'}\t${r.title}\t${r.steps.join(' | ')}`),
      });
      cache = null;
      return send(res, 200, { dryRun: config.dryRun, results });
    }

    // ---------------------------------------------------------- Suggestions / suivi

    // Ne plus suggérer un contenu (ou le suggérer de nouveau)
    if (url.pathname === '/api/suggest/ignore' && req.method === 'POST') {
      const { keys = [], ignore = true } = await readBody(req);
      const set = new Set(prefs.ignored);
      keys.forEach((k) => (ignore ? set.add(k) : set.delete(k)));
      prefs.ignored = [...set];
      await savePrefs();
      cache = null;
      return send(res, 200, { ok: true, ignored: prefs.ignored.length });
    }

    // Arrêter / reprendre le suivi dans Sonarr / Radarr (ne supprime rien)
    if (url.pathname === '/api/monitor' && req.method === 'POST') {
      const { keys = [], monitored = false } = await readBody(req);
      const data = await overview(false);
      const results = [];
      for (const app of ['sonarr', 'radarr']) {
        const items = data.items.filter((i) => keys.includes(i.key) && i.arr?.app === app);
        if (!items.length) continue;
        const name = app === 'sonarr' ? 'Sonarr' : 'Radarr';
        const label = `${items.length} ${app === 'sonarr' ? 'série(s)' : 'film(s)'} ${monitored ? 'de nouveau suivi(s)' : 'plus suivi(s)'} dans ${name}`;
        if (config.dryRun) { results.push({ ok: true, title: name, steps: [`[simulation] ${label}`] }); continue; }
        try {
          await services[app].setMonitored(items.map((i) => i.arr.id), monitored);
          results.push({ ok: true, title: name, steps: [label] });
          logLine(`SUIVI\t${monitored ? 'ON' : 'OFF'}\t${items.map((i) => i.title).join(', ')}`);
        } catch (e) {
          results.push({ ok: false, title: name, steps: [`ÉCHEC ${label} : ${e.message}`] });
        }
      }
      if (!config.dryRun) cache = null;
      return send(res, 200, { dryRun: config.dryRun, results });
    }

    // ---------------------------------------------------------- Affiches

    if (url.pathname === '/api/poster' && req.method === 'GET') {
      const q = url.searchParams;
      const sendImg = (img) => {
        res.writeHead(200, { 'Content-Type': img.type, 'Cache-Control': 'private, max-age=604800' });
        res.end(img.buf);
      };
      let title = q.get('q') || '';
      let sources = [];
      if (q.get('key')) {
        const it = (await overview(false)).items.find((i) => i.key === q.get('key'));
        if (!it) return send(res, 404, { error: 'Introuvable' });
        title = it.title;
        const ref = it.streamRef;
        sources = [
          it.jellyfin?.jellyfinId && { jf: it.jellyfin.jellyfinId },
          ref?.tmdb ? { tmdb: `${ref.type}:${ref.tmdb}` } : ref ? { ref } : null,
          it.arrPoster && { url: it.arrPoster },
        ];
      } else if (/^[a-f0-9]{32}$/i.test(q.get('jf') || '')) {
        sources = [{ jf: q.get('jf') }];
      }
      if (title && !q.get('key')) {
        const p = parseName(title);
        if (p?.type) sources.push({ ref: { type: p.type, title: p.title, year: p.year } });
      }
      if (mock) return sendImg({ buf: demoPoster(title || 'Démo'), type: 'image/svg+xml' });
      const img = await posters.get(sources);
      return img ? sendImg(img) : send(res, 404, { error: 'Pas d\'affiche' });
    }

    // ---------------------------------------------------------- Streaming

    // Complète le cache TMDB pour les contenus de la liste (appelé par la page après chargement)
    if (url.pathname === '/api/streaming/refresh' && req.method === 'POST') {
      if (!streaming.enabled) return send(res, 200, { enabled: false, updated: 0 });
      const data = await overview(false);
      const r = await streaming.refresh(data.items.map((i) => i.streamRef));
      if (r.updated) cache = null;
      return send(res, 200, { enabled: true, ...r });
    }

    // ---------------------------------------------------------- Explorateur de fichiers

    if (url.pathname.startsWith('/api/files')) {
      if (!webdav) return send(res, 400, { error: 'WebDAV non configuré : renseigne-le dans les Réglages.' });
      const index = buildIndex(webdav, await overview(false), await rootFolders());
      if (url.pathname === '/api/files' && req.method === 'GET') {
        return send(res, 200, await withStreaming(await listFolder(webdav, url.searchParams.get('path') || '/', index)));
      }
      // Disponibilité en streaming des éléments non gérés (recherche TMDB par nom)
      const withStreaming = async (result) => {
        if (!streaming.enabled) return result;
        const targets = result.entries.filter((e) => e.status === 'unmanaged');
        const refs = targets.map((e) => { const p = parseName(e.name); return p ? { type: p.type, title: p.title, year: p.year } : null; });
        await streaming.refresh(refs, { max: 150 });
        targets.forEach((e, i) => { e.streaming = refs[i] ? streamingSummary(streaming.lookup(refs[i]), config.streaming?.mine || []) : null; });
        return result;
      };
      if (url.pathname === '/api/files/unmanaged' && req.method === 'GET') {
        return send(res, 200, await withStreaming(await scanUnmanaged(webdav, index)));
      }
      if (url.pathname === '/api/files/size' && req.method === 'GET') {
        return send(res, 200, await folderSize(webdav, url.searchParams.get('path') || '/'));
      }
      if (url.pathname === '/api/files/delete' && req.method === 'POST') {
        const { paths = [] } = await readBody(req);
        const results = await deletePaths(webdav, paths, index, {
          dryRun: config.dryRun,
          log: (r) => logLine(`SUPPRESSION FICHIER\t${r.ok ? 'OK' : 'ERREUR'}\t${r.title}\t${r.steps.join(' | ')}`),
        });
        return send(res, 200, { dryRun: config.dryRun, results });
      }
      return send(res, 404, { error: 'Introuvable' });
    }

    // ---------------------------------------------------------- Épisodes

    if (url.pathname === '/api/series/episodes' && req.method === 'GET') {
      const data = await overview(false);
      const item = data.items.find((i) => i.key === url.searchParams.get('key'));
      if (!item) return send(res, 404, { error: 'Série introuvable : actualise la liste' });
      return send(res, 200, await seriesDetail(services, item));
    }

    if (url.pathname === '/api/episodes/delete' && req.method === 'POST') {
      const body = await readBody(req);
      const data = await overview(false);
      const results = [];
      for (const { key, fileIds = [], orphanHashes = [] } of body.series || []) {
        const item = data.items.find((i) => i.key === key);
        if (!item || (!fileIds.length && !orphanHashes.length)) continue;
        // Détail recalculé au moment de supprimer, pour agir sur l'état réel
        const detail = await seriesDetail(services, item);
        results.push(await deleteEpisodes(services, detail, fileIds, orphanHashes, {
          dryRun: config.dryRun,
          log: (r) => logLine(`SUPPRESSION ÉPISODES\t${r.ok ? 'OK' : 'ERREUR'}\t${r.title}\t${r.steps.join(' | ')}`),
        }));
      }
      if (!config.dryRun) cache = null;
      return send(res, 200, { dryRun: config.dryRun, results });
    }

    // ---------------------------------------------------------- Réglages

    if (url.pathname === '/api/config' && req.method === 'GET') {
      return send(res, 200, { mock, configured, config: maskConfig(config), encoders: ff.encoders, ffmpeg: ff.ok });
    }

    if (url.pathname === '/api/config' && req.method === 'POST') {
      const body = await readBody(req);
      const next = mergeConfig(config, body.config);
      const portChanged = next.port !== config.port;
      if (next.dryRun !== config.dryRun) logLine(`MODE\t${next.dryRun ? 'Simulation' : 'Réel'}`);
      await applyConfig(next);
      return send(res, 200, { ok: true, portChanged, config: maskConfig(config) });
    }

    // Bascule rapide Simulation / Réel depuis l'en-tête
    if (url.pathname === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      if (typeof body.dryRun === 'boolean' && body.dryRun !== config.dryRun) {
        await applyConfig({ ...config, dryRun: body.dryRun });
        logLine(`MODE\t${body.dryRun ? 'Simulation' : 'Réel'}`);
      }
      return send(res, 200, { dryRun: config.dryRun });
    }

    if (url.pathname === '/api/config/test' && req.method === 'POST') {
      const body = await readBody(req);
      const draft = mergeConfig(config, body.config);
      return send(res, 200, await testService(body.service, draft));
    }

    if (url.pathname === '/api/config/detect-paths' && req.method === 'POST') {
      const body = await readBody(req);
      const draft = mergeConfig(config, body.config);
      try {
        return send(res, 200, { ok: true, ...(await detectPathMap(draft)) });
      } catch (e) {
        return send(res, 200, { ok: false, message: e.message });
      }
    }

    // ---------------------------------------------------------- Encodage

    if (url.pathname.startsWith('/api/optimize')) {
      if (url.pathname === '/api/optimize/status') return send(res, 200, optimizer.status());
      if (req.method !== 'POST') return send(res, 405, { error: 'Méthode non autorisée' });
      const body = await readBody(req);
      switch (url.pathname) {
        case '/api/optimize': {
          const data = await overview(false);
          const added = await optimizer.enqueue(data.items.filter((it) => body.keys.includes(it.key)), body.presetId, { downscale: !!body.downscale, includeHdr: !!body.includeHdr, forceKeys: Array.isArray(body.forceKeys) ? body.forceKeys : [] });
          return send(res, 200, { added: added.length, skipped: optimizer.lastSkipped || [] });
        }
        case '/api/optimize/cancel': optimizer.cancel(body.id); break;
        case '/api/optimize/remove': optimizer.remove(body.id); break;
        case '/api/optimize/clear': optimizer.clearFinished(); break;
        case '/api/optimize/pause': optimizer.setPaused(body.paused); break;
        default: return send(res, 404, { error: 'Introuvable' });
      }
      return send(res, 200, optimizer.status());
    }

    if (isApi) return send(res, 404, { error: 'Introuvable' });

    // ---------------------------------------------------------- Fichiers statiques
    const file = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const path = join(ROOT, 'public', file);
    if (!path.startsWith(join(ROOT, 'public')) || !existsSync(path)) return send(res, 404, 'Introuvable', 'text/plain');
    return send(res, 200, await readFile(path), MIME[extname(path)] || 'application/octet-stream');
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
});

const portArg = process.argv.find((a) => a.startsWith('--port='));
const port = Number(portArg?.split('=')[1]) || Number(process.env.PORT) || config.port || 8787;
server.listen(port, '127.0.0.1', () => {
  console.log(`\nSeedbox Manager : http://localhost:${port}`);
  if (mock) console.log('  Mode DÉMO : données fictives, rien n\'est envoyé nulle part.');
  else if (!configured) console.log('  Première utilisation : ouvre l\'adresse ci-dessus, l\'écran de réglages s\'affiche.');
  else if (config.dryRun) console.log('  Mode SIMULATION : aucune suppression réelle (bascule dans l\'app).');
  if (!ff.ok) console.log('  ffmpeg introuvable : l\'optimisation est désactivée (voir README).');
  console.log();
  if (openBrowser) {
    const u = `http://localhost:${port}`;
    const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', u]] : process.platform === 'darwin' ? ['open', [u]] : ['xdg-open', [u]];
    spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`\nLe port ${port} est déjà utilisé : l'app tourne peut-être déjà, ou change "port" dans config.json.\n`);
  else console.error(e);
  process.exit(1);
});
