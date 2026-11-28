import http from 'node:http';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOverview, deleteItems } from './lib/library.js';
import { mockServices, MockDav } from './lib/mock.js';
import { detect } from './lib/ffmpeg.js';
import { Optimizer } from './lib/optimizer.js';
import { seriesDetail, deleteEpisodes } from './lib/episodes.js';
import {
  normalizeConfig, maskConfig, mergeConfig, buildServices, buildWebDav, testService, detectPathMap,
} from './lib/settings.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(ROOT, 'config.json');
const LOG_PATH = join(ROOT, 'deletions.log');

// --mock : données fictives pour découvrir l'app sans seedbox
const mock = process.argv.includes('--mock');
let configured = mock || existsSync(CONFIG_PATH);
let config = normalizeConfig(mock
  ? { dryRun: false, encoding: { workDir: join(ROOT, 'demo-work') } }
  : configured ? JSON.parse(await readFile(CONFIG_PATH, 'utf8')) : {});

const ff = await detect(config.encoding);
let services = mock ? mockServices() : buildServices(config);
let webdav = mock ? new MockDav(join(ROOT, 'demo-seedbox'), ff.ffmpeg) : buildWebDav(config);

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

let cache = null;
let cacheAt = 0;
async function overview(force) {
  if (!force && cache && Date.now() - cacheAt < 60_000) return cache;
  cache = await buildOverview(services);
  cacheAt = Date.now();
  return cache;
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
  cache = null;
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
        quotaBytes: (config.quotaTB || 3) * 1e12,
        services: { ...Object.fromEntries(Object.entries(services).map(([k, v]) => [k, !!v])), webdav: !!webdav },
        ffmpeg: ff.ok,
      });
    }

    if (url.pathname === '/api/overview') {
      if (!configured) return send(res, 200, { items: [], errors: {}, used: 0, space: null, generatedAt: null });
      return send(res, 200, await overview(url.searchParams.has('refresh')));
    }

    if (url.pathname === '/api/delete' && req.method === 'POST') {
      const { keys, torrents = true, library = true } = await readBody(req);
      const data = await overview(false);
      const items = data.items.filter((it) => keys.includes(it.key));
      const results = await deleteItems(services, items, { torrents, library }, {
        dryRun: config.dryRun,
        log: (r) => logLine(`SUPPRESSION\t${r.ok ? 'OK' : 'ERREUR'}\t${r.title}\t${r.steps.join(' | ')}`),
      });
      cache = null;
      return send(res, 200, { dryRun: config.dryRun, results });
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
          const added = await optimizer.enqueue(data.items.filter((it) => body.keys.includes(it.key)), body.presetId);
          return send(res, 200, { added: added.length });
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

const port = config.port || 8787;
server.listen(port, '127.0.0.1', () => {
  console.log(`\nSeedbox Manager : http://localhost:${port}`);
  if (mock) console.log('  Mode DÉMO : données fictives, rien n\'est envoyé nulle part.');
  else if (!configured) console.log('  Première utilisation : ouvre l\'adresse ci-dessus, l\'écran de réglages s\'affiche.');
  else if (config.dryRun) console.log('  Mode SIMULATION : aucune suppression réelle (bascule dans l\'app).');
  if (!ff.ok) console.log('  ffmpeg introuvable : l\'optimisation est désactivée (voir README).');
  console.log();
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`\nLe port ${port} est déjà utilisé : l'app tourne peut-être déjà, ou change "port" dans config.json.\n`);
  else console.error(e);
  process.exit(1);
});
