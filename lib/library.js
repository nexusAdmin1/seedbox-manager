// Croise Transmission, Sonarr, Radarr et Jellyfin pour produire une liste de
// "contenus" (une série, un film, ou un torrent isolé) avec taille, ratio,
// statut de visionnage et potentiel d'optimisation.

// Codecs vidéo "anciens" qu'un réencodage H.265/AV1 réduit fortement (~50 %).
import { applySuggestions, markDuplicates } from './suggest.js';
import { StreamingService, streamingSummary } from './streaming.js';

const providerIds = (p = {}) => ({ tmdb: p.Tmdb || p.tmdb || null, tvdb: p.Tvdb || p.tvdb || null, imdb: p.Imdb || p.imdb || null });

const OLD_CODECS = new Set(['h264', 'avc', 'mpeg2video', 'mpeg4', 'vc1', 'msmpeg4v3', 'wmv3', 'xvid', 'divx']);
const REENCODE_SAVING = 0.5;

export function normalize(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const baseName = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop();
const dirName = (p) => String(p || '').replace(/[\\/][^\\/]*$/, '');
const titleNoYear = (t) => normalize(String(t || '').replace(/\(\d{4}\)\s*$/, ''));

function videoInfo(mediaSources, runTimeTicks) {
  const src = mediaSources?.[0];
  if (!src) return null;
  const v = (src.MediaStreams || []).find((s) => s.Type === 'Video');
  const range = `${v?.VideoRangeType || ''} ${v?.VideoRange || ''}`;
  return {
    size: src.Size || 0,
    codec: (v?.Codec || 'inconnu').toLowerCase(),
    height: v?.Height || 0,
    hdr: /dovi|dolby/i.test(range) ? 'DV' : /hdr|hlg/i.test(range) ? 'HDR' : null,
    duration: (src.RunTimeTicks || runTimeTicks || 0) / 1e7,
  };
}

function addVideo(acc, info) {
  if (!info) return;
  acc.codecs[info.codec] = (acc.codecs[info.codec] || 0) + info.size;
  if (OLD_CODECS.has(info.codec)) {
    acc.optimizable += info.size;
    acc.optDuration += info.duration;
  }
  if (info.height) acc.maxHeight = Math.max(acc.maxHeight, info.height);
  // 4K : candidats à la réduction en 1080p (hors Dolby Vision)
  if (info.height > 1080 && info.hdr !== 'DV') { acc.uhdBytes += info.size; acc.uhdDuration += info.duration; }
  if (info.hdr) acc.hdr = acc.hdr === 'DV' ? 'DV' : info.hdr;
}

const emptyVideo = () => ({ codecs: {}, optimizable: 0, optDuration: 0, maxHeight: 0, uhdBytes: 0, uhdDuration: 0, hdr: null });

// opts : { suggest, seedRules, ignored } (voir suggest.js)
export async function buildOverview(svc, opts = {}) {
  const errors = {};
  const safe = async (name, fn, fallback) => {
    if (!svc[name]) return fallback;
    try { return await fn(); } catch (e) { errors[name] = e.message; return fallback; }
  };

  const [torrents, space, series, movies, sonarrMap, radarrMap, jfSeries, jfMovies, jfEpisodes] =
    await Promise.all([
      safe('transmission', () => svc.transmission.torrents(), []),
      safe('transmission', () => svc.transmission.freeSpace(), null),
      safe('sonarr', () => svc.sonarr.items(), []),
      safe('radarr', () => svc.radarr.items(), []),
      safe('sonarr', () => svc.sonarr.downloadMap(), {}),
      safe('radarr', () => svc.radarr.downloadMap(), {}),
      safe('jellyfin', () => svc.jellyfin.series(), []),
      safe('jellyfin', () => svc.jellyfin.movies(), []),
      safe('jellyfin', () => svc.jellyfin.episodes(), []),
    ]);

  // --- Agrégats Jellyfin par série (à partir des épisodes)
  const epBySeries = {};
  for (const ep of jfEpisodes) {
    const a = (epBySeries[ep.SeriesId] ||= { total: 0, played: 0, lastPlayed: null, video: emptyVideo() });
    a.total++;
    if (ep.UserData?.Played || ep.UserData?.PlaybackPositionTicks > 0) a.played++;
    const lp = ep.UserData?.LastPlayedDate;
    if (lp && (!a.lastPlayed || lp > a.lastPlayed)) a.lastPlayed = lp;
    addVideo(a.video, videoInfo(ep.MediaSources, ep.RunTimeTicks));
  }

  const jfSeriesByFolder = new Map();
  const jfSeriesByName = new Map();
  const jfSeriesById = new Map();
  for (const s of jfSeries) {
    const agg = epBySeries[s.Id] || { total: 0, played: 0, lastPlayed: null, video: emptyVideo() };
    const info = { jellyfinId: s.Id, name: s.Name, ids: providerIds(s.ProviderIds), ...agg };
    if (s.Path) jfSeriesByFolder.set(normalize(baseName(s.Path)), info);
    jfSeriesByName.set(titleNoYear(s.Name), info);
    jfSeriesById.set(s.Id, info);
  }
  // Nom de fichier (sans extension) -> infos Jellyfin, pour rattacher les torrents
  // déposés hors Sonarr/Radarr dont le titre diffère de celui de Jellyfin.
  const jfByFile = new Map();
  const stripExt = (n) => String(n || '').replace(/\.[a-z0-9]{2,4}$/i, '');
  for (const ep of jfEpisodes) {
    const info = jfSeriesById.get(ep.SeriesId);
    if (info && ep.Path) jfByFile.set(normalize(stripExt(baseName(ep.Path))), info);
  }

  // Dossiers / fichiers connus de Jellyfin, pour l'explorateur (contenus hors Sonarr/Radarr)
  const jellyfinFolders = [];
  for (const s of jfSeries) {
    const a = epBySeries[s.Id];
    if (s.Path) jellyfinFolders.push({ id: s.Id, name: baseName(s.Path), title: s.Name, played: a?.played || 0, total: a?.total || 0, lastPlayed: a?.lastPlayed || null });
  }

  const jfMovieByFolder = new Map();
  const jfMovieByName = new Map();
  for (const m of jfMovies) {
    const video = emptyVideo();
    addVideo(video, videoInfo(m.MediaSources, m.RunTimeTicks));
    const info = {
      jellyfinId: m.Id, name: m.Name, total: 1, ids: providerIds(m.ProviderIds),
      played: m.UserData?.Played || m.UserData?.PlaybackPositionTicks > 0 ? 1 : 0,
      lastPlayed: m.UserData?.LastPlayedDate || null, video,
    };
    if (m.Path) {
      jellyfinFolders.push({ id: m.Id, name: baseName(dirName(m.Path)), file: baseName(m.Path), title: m.Name, played: info.played, total: 1, lastPlayed: info.lastPlayed });
      jfMovieByFolder.set(normalize(baseName(dirName(m.Path))), info);
      jfByFile.set(normalize(stripExt(baseName(m.Path))), info);
    }
    jfMovieByName.set(titleNoYear(m.Name), info);
  }

  // --- Contenus issus de Sonarr / Radarr
  const items = [];
  const byArr = { sonarr: new Map(), radarr: new Map() };

  for (const s of series) {
    const it = {
      key: `sonarr:${s.id}`, kind: 'series', title: s.title, year: s.year,
      arr: { app: 'sonarr', id: s.id, monitored: s.monitored, path: s.path },
      libSize: s.statistics?.sizeOnDisk || 0,
      episodeFiles: s.statistics?.episodeFileCount ?? null,
      ids: { tmdb: s.tmdbId || null, tvdb: s.tvdbId || null, imdb: s.imdbId || null },
      arrPoster: (s.images || []).find((x) => x.coverType === 'poster')?.remoteUrl || null,
      seriesStatus: s.status || null,
      added: s.added || null,
      torrents: [],
      jellyfin: jfSeriesByFolder.get(normalize(baseName(s.path))) || jfSeriesByName.get(titleNoYear(s.title)) || null,
    };
    byArr.sonarr.set(s.id, it);
    items.push(it);
  }
  for (const m of movies) {
    const size = m.sizeOnDisk ?? m.movieFile?.size ?? 0;
    const it = {
      key: `radarr:${m.id}`, kind: 'movie', title: m.title, year: m.year,
      arr: { app: 'radarr', id: m.id, monitored: m.monitored, path: m.path },
      libSize: size,
      libFileSize: m.movieFile?.size || (m.hasFile ? size : 0),
      ids: { tmdb: m.tmdbId || null, tvdb: null, imdb: m.imdbId || null },
      arrPoster: (m.images || []).find((x) => x.coverType === 'poster')?.remoteUrl || null,
      added: m.added || null,
      torrents: [],
      jellyfin: jfMovieByFolder.get(normalize(baseName(m.path))) || jfMovieByName.get(titleNoYear(m.title)) || null,
    };
    byArr.radarr.set(m.id, it);
    items.push(it);
  }

  // Index des titres pour rattacher par nom les torrents absents de l'historique
  const titleIndex = items
    .map((it) => ({ it, t: titleNoYear(it.title) }))
    .filter((x) => x.t.length >= 3)
    .sort((a, b) => b.t.length - a.t.length);
  const matchByName = (name) => {
    const n = normalize(name);
    return titleIndex.find(({ t }) => n === t || n.startsWith(t + ' '))?.it || null;
  };

  // --- Rattachement des torrents
  for (const t of torrents) {
    const hash = t.hashString.toLowerCase();
    const tor = {
      hash, name: t.name,
      size: t.sizeWhenDone || t.totalSize || 0,
      ratio: t.uploadRatio < 0 ? 0 : t.uploadRatio,
      uploaded: t.uploadedEver || 0,
      added: t.addedDate ? new Date(t.addedDate * 1000).toISOString() : null,
      seedingDays: Math.round((t.secondsSeeding || 0) / 86400),
      progress: t.percentDone,
      dir: t.downloadDir,
      labels: t.labels || [],
      trackers: [...new Set((t.trackers || []).map((x) => { try { return new URL(x.announce).hostname; } catch { return null; } }).filter(Boolean))],
      // Dernière activité (envoi ou réception) : un torrent inactif ne rapporte plus de ratio
      inactiveDays: Math.max(0, Math.floor((Date.now() / 1000 - (t.activityDate || t.doneDate || t.addedDate || 0)) / 86400)),
    };
    let owner = null;
    if (sonarrMap[hash]) owner = byArr.sonarr.get(sonarrMap[hash]);
    if (!owner && radarrMap[hash]) owner = byArr.radarr.get(radarrMap[hash]);
    if (!owner) owner = matchByName(t.name);
    if (owner) {
      owner.torrents.push(tor);
    } else {
      const n = normalize(t.name);
      const jf = jfByFile.get(normalize(stripExt(t.name)))
        || jfMovieByFolder.get(n) || jfSeriesByFolder.get(n)
        || [...jfSeriesByName.entries(), ...jfMovieByName.entries()]
          .filter(([k]) => k.length >= 3 && (n === k || n.startsWith(k + ' ')))
          .sort((a, b) => b[0].length - a[0].length)[0]?.[1] || null;
      items.push({
        key: `torrent:${hash}`, kind: 'torrent', title: t.name, year: null,
        arr: null, libSize: 0, added: tor.added, torrents: [tor], jellyfin: jf,
      });
    }
  }

  // --- Envoi récent de chaque torrent (historique tenu par l'app)
  if (opts.uploads) {
    const all = items.flatMap((it) => it.torrents);
    opts.uploads.record(all.map((t) => ({ hash: t.hash, uploaded: t.uploaded })));
    for (const t of all) {
      const r = opts.uploads.recent(t.hash, t.uploaded, 7);
      t.up7d = r.bytes;
      t.upDays = r.days;
    }
  }

  // --- Calculs finaux par contenu
  const now = Date.now();
  for (const it of items) {
    it.torrentSize = it.torrents.reduce((s, t) => s + t.size, 0);
    // Sonarr/Radarr importent en général par hardlink : le torrent et le fichier
    // de la bibliothèque partagent les mêmes octets. On prend donc le max, pas la somme.
    it.size = Math.max(it.libSize, it.torrentSize);
    it.extraBytes = 0;
    // Films : un torrent dont la taille ne correspond pas au fichier de la bibliothèque
    // est une autre version (ancienne release remplacée par Radarr…). Ses données ne
    // sont pas partagées avec la bibliothèque : elles occupent de la place EN PLUS.
    if (it.kind === 'movie' && it.libFileSize && it.torrents.length) {
      let linked = false;
      for (const t of [...it.torrents].sort((a, b) => Math.abs(a.size - it.libFileSize) - Math.abs(b.size - it.libFileSize))) {
        const same = !linked && t.size >= it.libFileSize * 0.97 && t.size <= it.libFileSize * 1.1 + 300 * 2 ** 20;
        if (same) linked = true;
        t.unlinked = !same;
      }
      it.extraBytes = it.torrents.filter((t) => t.unlinked).reduce((s, t) => s + t.size, 0);
      it.size = it.libSize + it.extraBytes;
    }
    it.ratio = it.torrents.length ? Math.min(...it.torrents.map((t) => t.ratio)) : null;
    it.seedingDays = it.torrents.length ? Math.min(...it.torrents.map((t) => t.seedingDays)) : null;
    // Envoyé sur 7 jours (null tant que l'historique n'existe pas)
    const known = it.torrents.filter((t) => t.up7d != null);
    it.up7d = known.length ? known.reduce((s, t) => s + t.up7d, 0) : null;
    it.upDays = known.length ? Math.min(...known.map((t) => t.upDays)) : 0;
    if (!it.added && it.torrents.length) it.added = it.torrents.map((t) => t.added).sort()[0];

    const jf = it.jellyfin;
    if (!jf || !jf.total) it.watch = 'unknown';
    else if (jf.played === 0) it.watch = 'never';
    else if (jf.played >= jf.total) it.watch = 'watched';
    else it.watch = 'partial';

    const v = jf?.video;
    it.codecs = v ? Object.keys(v.codecs).sort((a, b) => v.codecs[b] - v.codecs[a]) : [];
    it.maxHeight = v?.maxHeight || 0;
    // Octets / durée en codec ancien : base des estimations par profil d'encodage
    it.optBytes = v?.optimizable || 0;
    it.optDuration = Math.round(v?.optDuration || 0);
    it.estSaving = Math.round(it.optBytes * REENCODE_SAVING);
    it.uhdBytes = v?.uhdBytes || 0;
    it.uhdDuration = Math.round(v?.uhdDuration || 0);
    it.hdr = v?.hdr || null;
    it.lastPlayed = jf?.lastPlayed || null;
    it.trackers = [...new Set(it.torrents.flatMap((t) => t.trackers))];
    // Taille moyenne par épisode (séries)
    const nEp = it.episodeFiles || (it.kind === 'series' ? jf?.total : 0);
    it.perEpisode = it.kind === 'series' && nEp ? Math.round(it.size / nEp) : null;

    const ageDays = it.added ? (now - Date.parse(it.added)) / 86400000 : 0;
    it.ageDays = Math.round(ageDays);
    if (it.jellyfin) delete it.jellyfin.video;
  }

  // Séries / films suivis par Sonarr/Radarr mais sans aucun fichier : rien à libérer
  const visible = items.filter((it) => it.size > 0 || it.torrents.length);
  visible.sort((a, b) => b.size - a.size);
  markDuplicates(visible);

  // Plateformes de streaming (depuis le cache TMDB ; la mise à jour se fait à part)
  const providerCount = new Map();
  for (const it of visible) {
    if (!it.ids?.tmdb && it.jellyfin?.ids) it.ids = { ...it.jellyfin.ids, ...Object.fromEntries(Object.entries(it.ids || {}).filter(([, v]) => v)) };
    it.streamRef = StreamingService.refFor(it);
    it.streaming = opts.streaming?.enabled ? streamingSummary(opts.streaming.lookup(it.streamRef), opts.mine || []) : null;
    for (const n of it.streaming?.flatrate || []) providerCount.set(n, (providerCount.get(n) || 0) + 1);
  }
  applySuggestions(visible, opts.suggest, opts.seedRules, opts.ignored);

  // Trackers rencontrés (pour régler les règles de seed)
  const trackerCount = new Map();
  for (const it of visible) for (const t of it.torrents) for (const h of t.trackers) trackerCount.set(h, (trackerCount.get(h) || 0) + 1);

  const used = visible.reduce((s, it) => s + it.size, 0);
  return {
    hiddenEmpty: items.length - visible.length,
    generatedAt: new Date().toISOString(),
    errors,
    space,
    used,
    jellyfinFolders,
    providers: [...providerCount.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
    trackers: [...trackerCount.entries()].sort((a, b) => b[1] - a[1]).map(([host, count]) => ({ host, count })),
    items: visible,
  };
}

// Supprime une liste de contenus. options : { torrents: bool, library: bool }
export async function deleteItems(svc, items, options, { dryRun, log }) {
  const results = [];
  for (const it of items) {
    const r = { key: it.key, title: it.title, steps: [], ok: true };
    const step = async (label, fn) => {
      if (dryRun) { r.steps.push(`[simulation] ${label}`); return; }
      try { await fn(); r.steps.push(label); } catch (e) { r.ok = false; r.steps.push(`ÉCHEC ${label} : ${e.message}`); }
    };

    // Seulement les torrents d'anciennes versions : le film reste dans la bibliothèque
    if (options.onlyUnlinked) {
      const extra = it.torrents.filter((t) => t.unlinked);
      if (!extra.length) r.steps.push('Aucun torrent en double');
      else await step(`${extra.length} torrent(s) d'une autre version supprimé(s) avec leurs données (le film est conservé)`,
        () => svc.transmission.remove(extra.map((t) => t.hash), true));
      results.push(r);
      log(r);
      continue;
    }

    if (options.torrents && it.torrents.length) {
      if (!svc.transmission) { r.ok = false; r.steps.push('Transmission non configuré'); }
      else await step(`${it.torrents.length} torrent(s) + données supprimés de Transmission`,
        () => svc.transmission.remove(it.torrents.map((t) => t.hash), true));
    }
    if (options.library && it.arr) {
      const client = svc[it.arr.app];
      const name = it.arr.app === 'sonarr' ? 'Sonarr' : 'Radarr';
      if (!client) { r.ok = false; r.steps.push(`${name} non configuré`); }
      else await step(`supprimé de ${name} avec ses fichiers (et exclu des imports)`, () => client.remove(it.arr.id));
    }
    results.push(r);
    log(r);
  }
  if (!dryRun && svc.jellyfin) {
    try { await svc.jellyfin.refreshLibrary(); } catch { /* pas bloquant */ }
  }
  return results;
}
