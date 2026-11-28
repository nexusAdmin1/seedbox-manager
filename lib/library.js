// Croise Transmission, Sonarr, Radarr et Jellyfin pour produire une liste de
// "contenus" (une série, un film, ou un torrent isolé) avec taille, ratio,
// statut de visionnage et potentiel d'optimisation.

// Codecs vidéo "anciens" qu'un réencodage H.265/AV1 réduit fortement (~50 %).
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
  return {
    size: src.Size || 0,
    codec: (v?.Codec || 'inconnu').toLowerCase(),
    height: v?.Height || 0,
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
}

const emptyVideo = () => ({ codecs: {}, optimizable: 0, optDuration: 0, maxHeight: 0 });

export async function buildOverview(svc) {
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
    const info = { jellyfinId: s.Id, name: s.Name, ...agg };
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

  const jfMovieByFolder = new Map();
  const jfMovieByName = new Map();
  for (const m of jfMovies) {
    const video = emptyVideo();
    addVideo(video, videoInfo(m.MediaSources, m.RunTimeTicks));
    const info = {
      jellyfinId: m.Id, name: m.Name, total: 1,
      played: m.UserData?.Played || m.UserData?.PlaybackPositionTicks > 0 ? 1 : 0,
      lastPlayed: m.UserData?.LastPlayedDate || null, video,
    };
    if (m.Path) {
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

  // --- Calculs finaux par contenu
  const now = Date.now();
  for (const it of items) {
    it.torrentSize = it.torrents.reduce((s, t) => s + t.size, 0);
    // Sonarr/Radarr importent en général par hardlink : le torrent et le fichier
    // de la bibliothèque partagent les mêmes octets. On prend donc le max, pas la somme.
    it.size = Math.max(it.libSize, it.torrentSize);
    it.ratio = it.torrents.length ? Math.min(...it.torrents.map((t) => t.ratio)) : null;
    it.seedingDays = it.torrents.length ? Math.min(...it.torrents.map((t) => t.seedingDays)) : null;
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

    const ageDays = it.added ? (now - Date.parse(it.added)) / 86400000 : 0;
    it.ageDays = Math.round(ageDays);
    it.suggestDelete = it.watch === 'never' && ageDays > 30;
    if (it.jellyfin) delete it.jellyfin.video;
  }

  // Séries / films suivis par Sonarr/Radarr mais sans aucun fichier : rien à libérer
  const visible = items.filter((it) => it.size > 0 || it.torrents.length);
  visible.sort((a, b) => b.size - a.size);

  const used = visible.reduce((s, it) => s + it.size, 0);
  return {
    hiddenEmpty: items.length - visible.length,
    generatedAt: new Date().toISOString(),
    errors,
    space,
    used,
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
