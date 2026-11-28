// Détail d'une série, épisode par épisode : fichier, taille, codec, visionnage
// Jellyfin et torrent d'origine. Suppression épisode par épisode.

const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|ts|m2ts|wmv|mov)$/i;
const baseName = (p) => String(p || '').replace(/\\/g, '/').split('/').pop();

const pad = (n) => String(n).padStart(2, '0');

export async function seriesDetail(svc, item) {
  const sonarr = svc.sonarr;
  if (!sonarr || item.arr?.app !== 'sonarr') throw new Error('Détail par épisode disponible uniquement pour les séries gérées par Sonarr');
  const id = item.arr.id;

  const [episodes, files, history, hardlinks, jfEpisodes] = await Promise.all([
    sonarr.episodes(id),
    sonarr.episodeFiles(id),
    sonarr.seriesHistory(id),
    sonarr.usesHardlinks(),
    item.jellyfin?.jellyfinId && svc.jellyfin
      ? svc.jellyfin.episodesOfSeries(item.jellyfin.jellyfinId).catch(() => [])
      : [],
  ]);

  // Torrents de la série encore présents dans Transmission, avec leurs fichiers vidéo
  const torrentInfo = new Map(item.torrents.map((t) => [t.hash, { ...t, videos: [] }]));
  if (svc.transmission && torrentInfo.size) {
    try {
      for (const t of await svc.transmission.torrentFiles([...torrentInfo.keys()])) {
        const info = torrentInfo.get(t.hash);
        if (info) info.videos = t.files.filter((f) => VIDEO_EXT.test(f.path) && !/sample/i.test(baseName(f.path)));
      }
    } catch { /* Transmission indisponible : on fera sans */ }
  }

  // épisode -> torrents, d'après l'historique Sonarr (puis par nom de fichier d'origine)
  const epTorrents = new Map();
  for (const h of history) {
    const hash = h.downloadId?.toLowerCase();
    if (!hash || !h.episodeId || !torrentInfo.has(hash)) continue;
    if (!epTorrents.has(h.episodeId)) epTorrents.set(h.episodeId, new Set());
    epTorrents.get(h.episodeId).add(hash);
  }
  const byOriginalName = new Map();
  for (const t of torrentInfo.values()) for (const v of t.videos) byOriginalName.set(baseName(v.path).toLowerCase(), t.hash);

  const jfByNum = new Map();
  for (const e of jfEpisodes) jfByNum.set(`${e.ParentIndexNumber}:${e.IndexNumber}`, e);

  const filesById = new Map(files.map((f) => [f.id, f]));
  const rows = [];
  for (const ep of episodes) {
    if (!ep.hasFile || !ep.episodeFileId) continue;
    const f = filesById.get(ep.episodeFileId);
    if (!f) continue;
    // Un fichier peut contenir plusieurs épisodes (S01E01E02) : une seule ligne par fichier
    const existing = rows.find((r) => r.fileId === f.id);
    if (existing) {
      existing.episodeIds.push(ep.id);
      existing.code += `-E${pad(ep.episodeNumber)}`;
      continue;
    }
    const hashes = new Set(epTorrents.get(ep.id) || []);
    const orig = baseName(f.originalFilePath || f.sceneName || '').toLowerCase();
    if (!hashes.size && orig) {
      const h = byOriginalName.get(orig) || byOriginalName.get(`${orig}.mkv`);
      if (h) hashes.add(h);
    }
    const jf = jfByNum.get(`${ep.seasonNumber}:${ep.episodeNumber}`);
    const ud = jf?.UserData;
    rows.push({
      fileId: f.id,
      episodeIds: [ep.id],
      season: ep.seasonNumber,
      code: `S${pad(ep.seasonNumber)}E${pad(ep.episodeNumber)}`,
      title: ep.title,
      airDate: ep.airDateUtc || null,
      path: f.path,
      size: f.size || 0,
      codec: f.mediaInfo?.videoCodec || null,
      quality: f.quality?.quality?.name || null,
      watch: !jf ? 'unknown' : ud?.Played ? 'watched' : ud?.PlaybackPositionTicks > 0 ? 'partial' : 'never',
      lastPlayed: ud?.LastPlayedDate || null,
      torrents: [...hashes],
    });
  }

  rows.sort((a, b) => a.season - b.season || a.code.localeCompare(b.code));

  // Complément : relier par le code SxxEyy des fichiers du torrent (torrents renommés,
  // titre en VF, historique Sonarr incomplet…)
  const rowByCode = new Map(rows.map((r) => [r.code.slice(0, 6), r]));
  for (const t of torrentInfo.values()) {
    for (const v of t.videos) {
      const m = /S(\d{1,2})E(\d{1,3})/i.exec(baseName(v.path));
      const r = m && rowByCode.get(`S${pad(+m[1])}E${pad(+m[2])}`);
      if (r && !r.torrents.includes(t.hash)) r.torrents.push(t.hash);
    }
  }

  const torrents = Object.fromEntries([...torrentInfo.values()].map((t) => [t.hash, {
    hash: t.hash, name: t.name, ratio: t.ratio, seedingDays: t.seedingDays, size: t.size,
    videoCount: t.videos.length,
    // épisodes de ce torrent présents dans la bibliothèque
    fileIds: rows.filter((r) => r.torrents.includes(t.hash)).map((r) => r.fileId),
  }]));

  const seasons = [];
  for (const r of rows) {
    let s = seasons.find((x) => x.season === r.season);
    if (!s) seasons.push(s = { season: r.season, episodes: [], size: 0, watched: 0 });
    s.episodes.push(r);
    s.size += r.size;
    if (r.watch === 'watched') s.watched++;
  }

  // Torrents de la série dont aucun épisode n'est dans la bibliothèque
  const orphans = Object.values(torrents).filter((t) => !t.fileIds.length);

  return { key: item.key, title: item.title, hardlinks, seasons, torrents, orphans };
}

// Calcule ce que libère réellement la suppression d'un ensemble de fichiers :
// avec des hardlinks, un épisode encore présent dans un torrent qui continue de
// seeder (pack saison partiellement supprimé) ne libère rien.
export function planEpisodeDeletion(detail, fileIds, orphanHashes = []) {
  const wanted = new Set(fileIds);
  const rows = detail.seasons.flatMap((s) => s.episodes).filter((r) => wanted.has(r.fileId));
  const removeTorrents = [];
  const keptTorrents = [];
  for (const t of Object.values(detail.torrents)) {
    const touched = t.fileIds.filter((id) => wanted.has(id));
    if (!touched.length) continue;
    // Le torrent ne contient que des épisodes supprimés : on le retire avec ses données
    const allGone = t.fileIds.every((id) => wanted.has(id)) && t.videoCount <= t.fileIds.length;
    (allGone ? removeTorrents : keptTorrents).push(t);
  }
  const kept = new Set(keptTorrents.map((t) => t.hash));
  let freed = 0;
  // Torrents orphelins choisis : rien dans la bibliothèque, tout est libéré
  for (const h of orphanHashes) {
    const t = detail.orphans.find((o) => o.hash === h);
    if (t) { removeTorrents.push(t); freed += t.size; }
  }
  for (const r of rows) {
    if (!detail.hardlinks || !r.torrents.some((h) => kept.has(h))) freed += r.size;
  }
  return { rows, removeTorrents, keptTorrents, freed };
}

export async function deleteEpisodes(svc, detail, fileIds, orphanHashes, { dryRun, log }) {
  const plan = planEpisodeDeletion(detail, fileIds, orphanHashes);
  const steps = [];
  let ok = true;
  const step = async (label, fn) => {
    if (dryRun) { steps.push(`[simulation] ${label}`); return; }
    try { await fn(); steps.push(label); } catch (e) { ok = false; steps.push(`ÉCHEC ${label} : ${e.message}`); }
  };

  for (const r of plan.rows) {
    await step(`${r.code} supprimé (${r.title || 'sans titre'})`, () => svc.sonarr.deleteEpisodeFile(r.fileId));
  }
  const epIds = plan.rows.flatMap((r) => r.episodeIds);
  if (epIds.length) await step(`${epIds.length} épisode(s) plus surveillé(s) par Sonarr (pas de retéléchargement)`, () => svc.sonarr.unmonitorEpisodes(epIds));
  if (plan.removeTorrents.length && svc.transmission) {
    await step(`${plan.removeTorrents.length} torrent(s) retiré(s) de Transmission avec leurs données`,
      () => svc.transmission.remove(plan.removeTorrents.map((t) => t.hash), true));
  }
  for (const t of plan.keptTorrents) {
    steps.push(`Torrent conservé (il contient d'autres épisodes) : ${t.name}${detail.hardlinks ? ' — ses copies occupent encore la place jusqu\'à sa suppression' : ''}`);
  }
  if (!dryRun) await svc.jellyfin?.refreshLibrary().catch(() => {});
  const result = { key: detail.key, title: detail.title, ok, steps, freed: plan.freed, dryRun };
  log(result);
  return result;
}
