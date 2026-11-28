// Faux services pour tester l'interface sans seedbox (npm run demo).

import { mkdir, rm, rename, stat, copyFile } from 'node:fs/promises';
import { existsSync, createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname } from 'node:path';

const exec = promisify(execFile);

// Faux TMDB pour la démo : plateformes attribuées de façon stable selon l'identifiant
const PLATFORMS = [['Netflix'], ['Disney Plus'], ['Amazon Prime Video'], [], ['Canal+', 'Netflix'], [], ['Max'], [], ['Paramount Plus'], []];
export class MockTmdb {
  constructor() { this.country = 'FR'; }
  async providers(type, id) {
    const flat = PLATFORMS[Number(id) % PLATFORMS.length];
    return { flatrate: flat, free: Number(id) % 7 === 3 ? ['Pluto TV'] : [], rent: ['Apple TV'], buy: [], link: null };
  }
  async search(type, title) { return Math.abs([...title].reduce((a, c) => a * 31 + c.charCodeAt(0), 7)) % 5000 + 5000; }
  async findByTvdb(id) { return 3000 + Number(id); }
  async findByImdb() { return null; }
  async posterPath() { return null; }
  async regionProviders() { return ['Netflix', 'Disney Plus', 'Amazon Prime Video', 'Canal+', 'Max', 'Paramount Plus', 'Apple TV+']; }
}

// Faux WebDAV : un dossier local joue le rôle de la seedbox. Les vidéos absentes
// sont générées à la volée (clip H.264 de test) pour pouvoir tester l'encodage.
export class MockDav {
  constructor(root, ffmpeg) { this.root = root; this.ffmpeg = ffmpeg; }
  toDav(p) { return p; }
  local(p) { return join(this.root, ...p.split('/').filter(Boolean)); }
  async ensure(p) {
    const f = this.local(p);
    if (existsSync(f)) return f;
    await mkdir(dirname(f), { recursive: true });
    await exec(this.ffmpeg, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440',
      '-t', '8', '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '12M', '-c:a', 'aac', '-shortest', f]);
    return f;
  }
  async download(p, dest, onProgress) {
    const f = await this.ensure(p);
    const { size } = await stat(f);
    let done = 0;
    const rs = createReadStream(f);
    rs.on('data', (c) => { done += c.length; onProgress?.(done, size); });
    await pipeline(rs, createWriteStream(dest));
  }
  async upload(src, p, onProgress) {
    await mkdir(dirname(this.local(p)), { recursive: true });
    await copyFile(src, this.local(p));
    const { size } = await stat(src);
    onProgress?.(size, size);
  }
  async size(p) { return (await stat(this.local(p))).size; }
  async delete(p) {
    if (!existsSync(this.local(p))) {
      // Élément de l'arborescence fictive de l'explorateur
      (this.removed ||= new Set()).add(p);
      return;
    }
    await rm(this.local(p), { recursive: true, force: true });
  }
  async move(a, b) { await rename(this.local(a), this.local(b)); }
  async list(p) { return [p]; }

  // Arborescence fictive (contenus gérés + fichiers ajoutés à la main) pour l'explorateur
  tree() {
    const db = mockServices.db;
    const removed = (this.removed ||= new Set());
    const node = (name, size, children) => ({ name, size, children });
    const tv = db.series.map((x) => node(`${x.title} (${x.year})`, db.eps.filter((e) => e.seriesId === x.id && e.hasFile).reduce((a, e) => a + e.size, 0)));
    tv.push(node('South Park S01-S21 MULTi 1080p (import manuel)', 331 * GB), node('Gumball INTEGRALE 1080p', 57 * GB));
    const movies = db.movies.map((m) => node(`${m.title} (${m.year})`, m.sizeOnDisk));
    movies.push(node('Sinners.2025.2160p.UHD.REMUX.DV.HDR', 69 * GB), node('Kung Fu Panda Collection 1080p Remux', 57 * GB), node('Vieux film perso.avi', 1.4 * GB));
    const dl = (dir) => db.torrents.filter((t) => t.downloadDir === `/downloads/${dir}`).map((t) => node(t.name, t.sizeWhenDone));
    return node('', 0, [
      node('media', 0, [node('tv', 0, tv), node('movies', 0, movies)]),
      node('downloads', 0, [node('tv', 0, [...dl('tv'), node('Old.Show.S01E01.1080p.WEB.mkv', 2.2 * GB)]), node('movies', 0, dl('movies')), node('autobrr', 0, dl('autobrr'))]),
      node('ebooks', 12 * GB, []),
      node('MUSIC', 0, []),
      node('Logiciels', 9 * GB, []),
    ]);
  }

  async listDetailed(p) {
    const parts = p.split('/').filter(Boolean);
    let cur = this.tree();
    for (const part of parts) {
      cur = cur.children?.find((c) => c.name === part);
      if (!cur) throw new Error(`WebDAV PROPFIND ${p} : HTTP 404`);
    }
    const base = '/' + parts.join('/');
    const size = (n, path) => (n.children ? n.size + n.children.filter((c) => !this.removed.has(`${path}/${c.name}`)).reduce((a, c) => a + size(c, `${path}/${c.name}`), 0) : n.size);
    return (cur.children || [])
      .map((c) => {
        const path = `${base === '/' ? '' : base}/${c.name}`;
        return { path, name: c.name, dir: !!c.children, size: size(c, path), modified: daysAgo(rnd(1, 400)) };
      })
      .filter((e) => !this.removed.has(e.path));
  }
}

const GB = 1024 ** 3;
const rnd = (a, b) => a + Math.random() * (b - a);
const hash = (i) => (i.toString(16).padStart(8, '0') + 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6').slice(0, 40);
const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();

const SERIES = [
  ['Les Veilleurs du Nord', 2025, 'h264', 0.0], ['Station Orbitale', 2024, 'hevc', 1.0],
  ['Le Bureau des Ombres', 2025, 'h264', 0.4], ['Cuisine Sauvage', 2025, 'h264', 0.0],
  ['Marées Noires', 2024, 'h264', 0.0], ['Code Rouge', 2025, 'av1', 0.0],
  ['La Dernière Frontière', 2023, 'h264', 1.0], ['Neon District', 2025, 'h264', 0.0],
  ['Les Héritiers', 2025, 'hevc', 0.0], ['Brigade Alpine', 2024, 'h264', 0.1],
  ['Silicon Dreams', 2025, 'h264', 0.0], ['Pacte de Sang', 2025, 'h264', 0.0],
];
const MOVIES = [
  ['Horizon Perdu', 2025, 'h264', true], ['Le Grand Silence', 2024, 'hevc', false],
  ['Opération Mirage', 2025, 'h264', false], ['Les Ailes du Désert', 2023, 'h264', true],
];


const EP_TITLES = ['Le commencement', 'Retour au port', 'La nuit tombe', 'Faux semblants', 'Le pacte', 'Sous la surface',
  'Point de rupture', 'Héritage', 'La traque', 'Le choix', 'Contre-courant', 'Dernière chance', 'Révélations', 'Le prix à payer',
  'Ennemis intimes', 'L\'aube', 'Mirages', 'Le dernier mot', 'Fractures', 'Épilogue'];

function build() {
  const series = [], movies = [], torrents = [], jfSeries = [], jfMovies = [], eps = [], history = [];
  const sonarrHist = {}, radarrHist = {};
  let n = 1, epId = 1, fileId = 1;
  const TRACKERS = ['https://tracker.prive-exemple.org/announce', 'udp://tracker.public-exemple.net:1337/announce'];
  const torrent = (name, files, dir, added, extra = {}) => {
    const size = files.reduce((s, f) => s + f.size, 0);
    // Activité : la plupart des vieux torrents ne bougent plus
    const inactive = Math.random() < 0.5 ? rnd(0, 3) : rnd(10, Math.max(11, added));
    const t = { hashString: hash(n++), name, files, sizeWhenDone: size, totalSize: size, uploadRatio: rnd(0.1, 3), uploadedEver: size * rnd(0.1, 3), addedDate: (Date.now() / 1000) - added * 86400, secondsSeeding: added * 86400, activityDate: (Date.now() / 1000) - Math.min(inactive, added) * 86400, percentDone: 1, downloadDir: dir, labels: ['tv'], trackers: [{ announce: TRACKERS[n % 5 === 0 ? 1 : 0] }], ...extra };
    // Comme Transmission : un torrent d'un seul fichier porte le nom de ce fichier
    if (files.length === 1) t.name = files[0].path.split('/').pop();
    torrents.push(t);
    return t;
  };

  SERIES.forEach(([title, year, codec, watched], i) => {
    const id = i + 1, count = Math.round(rnd(6, 20)), epSize = rnd(1.2, 4) * GB, added = i === 5 ? 3 : rnd(5, 200);
    const dot = title.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ /g, '.');
    const tag = codec === 'hevc' ? 'x265' : codec === 'av1' ? 'AV1' : 'H264';
    series.push({ id, title, year, tmdbId: 1000 + id, monitored: i % 4 !== 3, status: i % 3 === 0 ? 'ended' : 'continuing', path: `/media/tv/${title} (${year})`, added: daysAgo(added) });
    jfSeries.push({ Id: `jf-s-${id}`, Name: title, Path: `/media/tv/${title} (${year})` });
    // Les séries longues sont réparties sur 2 saisons
    const perSeason = count > 10 ? Math.ceil(count / 2) : count;
    const mine = [];
    for (let k = 0; k < count; k++) {
      const season = Math.floor(k / perSeason) + 1, episode = (k % perSeason) + 1;
      const code = `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
      const played = k < Math.round(count * watched);
      const e = {
        id: epId++, seriesId: id, season, episode, title: EP_TITLES[k % EP_TITLES.length], monitored: true,
        fileId: fileId++, size: epSize * rnd(0.85, 1.15), codec, hasFile: true,
        path: `/media/tv/${title} (${year})/Season ${String(season).padStart(2, '0')}/${title} - ${code} - WEBDL-1080p ${tag === 'H264' ? 'x264' : tag}.mkv`,
        original: `${dot}.${code}.1080p.WEB-DL.${tag}-GRP.mkv`,
        played, lastPlayed: played ? daysAgo(rnd(1, 60)) : null,
      };
      eps.push(e);
      mine.push(e);
    }
    // Une série sur deux en packs de saison, l'autre en un torrent par épisode
    const seasons = [...new Set(mine.map((e) => e.season))];
    if (i % 2 === 0) {
      for (const s of seasons) {
        const list = mine.filter((e) => e.season === s);
        const name = `${dot}.S${String(s).padStart(2, '0')}.1080p.WEB-DL.${tag}-GRP`;
        const t = torrent(name, list.map((e) => ({ path: `/downloads/tv/${name}/${e.original}`, size: e.size })), '/downloads/tv', added);
        sonarrHist[t.hashString] = id;
        list.forEach((e) => history.push({ seriesId: id, episodeId: e.id, downloadId: t.hashString.toUpperCase() }));
      }
    } else {
      for (const e of mine) {
        const t = torrent(e.original.replace(/\.mkv$/, ''), [{ path: `/downloads/tv/${e.original}`, size: e.size }], '/downloads/tv', added);
        sonarrHist[t.hashString] = id;
        history.push({ seriesId: id, episodeId: e.id, downloadId: t.hashString.toUpperCase() });
      }
    }
    // Un torrent dont l'épisode n'est plus dans la bibliothèque (import raté, supprimé à la main…)
    if (i === 0) {
      const name = `${dot}.S01E99.Bonus.1080p.WEB.H264-GRP`;
      const t = torrent(name, [{ path: `/downloads/tv/${name}.mkv`, size: 2.1 * GB }], '/downloads/tv', added);
      sonarrHist[t.hashString] = id;
    }
  });

  MOVIES.forEach(([title, year, codec, watched], i) => {
    const id = i + 1, size = rnd(6, 25) * GB, added = rnd(5, 300);
    movies.push({ id, title, year, tmdbId: 2000 + id, monitored: true, hasFile: true, movieFile: { size }, path: `/media/movies/${title} (${year})`, added: daysAgo(added), sizeOnDisk: size });
    const name = `${title.replace(/ /g, '.')}.${year}.MULTi.1080p.BluRay.x264-GRP`;
    const t = torrent(name, [{ path: `/downloads/movies/${name}.mkv`, size }], '/downloads/movies', added, { uploadRatio: rnd(0.3, 5), labels: [] });
    radarrHist[t.hashString] = id;
    if (i === 0) {
      // Ancienne version remplacée par Radarr, toujours en seed : place en double
      const old = `${title.replace(/ /g, '.')}.${year}.FRENCH.720p.WEB.x264-OLD`;
      const t2 = torrent(old, [{ path: `/downloads/movies/${old}.mkv`, size: 4.2 * GB }], '/downloads/movies', added + 40, { labels: [] });
      radarrHist[t2.hashString] = id;
    }
    jfMovies.push({ Id: `jf-m-${id}`, Name: title, RunTimeTicks: 6600e7, Path: `/media/movies/${title} (${year})/${title}.mkv`, UserData: { Played: watched, LastPlayedDate: watched ? daysAgo(rnd(1, 90)) : null }, MediaSources: [{ Size: size, MediaStreams: [{ Type: 'Video', Codec: codec, Height: codec === 'hevc' ? 2160 : 1080, VideoRangeType: codec === 'hevc' ? 'HDR10' : 'SDR' }] }] });
  });

  // Torrents de ratio récupérés par autobrr, hors Sonarr/Radarr
  ['Random.Show.S02E05.1080p.WEB.h264-FREE', 'Some.Documentary.2025.2160p.WEB.H265', 'Talk.Show.2025.11.20.720p.WEB.h264', 'Les.Ailes.du.Desert.2023.MULTi.2160p.UHD.BluRay.x265-HDR'].forEach((name) => {
    const size = rnd(1, 15) * GB;
    torrent(name, [{ path: `/downloads/autobrr/${name}.mkv`, size }], '/downloads/autobrr', rnd(2, 90), { uploadRatio: rnd(0.5, 8), labels: ['autobrr'] });
  });
  return { series, movies, torrents, jfSeries, jfMovies, eps, history, sonarrHist, radarrHist };
}

export function mockServices() {
  const db = build();
  mockServices.db = db;
  const delay = (v) => new Promise((r) => setTimeout(() => r(v), 150));
  const jfEpisode = (e) => ({
    SeriesId: `jf-s-${e.seriesId}`, ParentIndexNumber: e.season, IndexNumber: e.episode, Path: e.path, RunTimeTicks: 2700e7,
    UserData: { Played: e.played, LastPlayedDate: e.lastPlayed },
    MediaSources: [{ Size: e.size, MediaStreams: [{ Type: 'Video', Codec: e.codec, Height: 1080 }] }],
  });
  const withFile = () => db.eps.filter((e) => e.hasFile);
  return {
    transmission: {
      torrents: () => delay(db.torrents),
      torrentFiles: async (hashes) => db.torrents.filter((t) => hashes.includes(t.hashString)).map((t) => ({ hash: t.hashString, files: t.files })),
      freeSpace: () => delay({ path: '/downloads', free: 0.6e12, total: 3e12 }),
      remove: async (hashes) => { db.torrents = db.torrents.filter((t) => !hashes.includes(t.hashString)); },
    },
    sonarr: {
      items: () => delay(db.series.map((s) => ({
        ...s, statistics: { sizeOnDisk: withFile().filter((e) => e.seriesId === s.id).reduce((a, e) => a + e.size, 0) },
      }))),
      downloadMap: () => delay(db.sonarrHist),
      remove: async (id) => { db.series = db.series.filter((s) => s.id !== id); db.eps = db.eps.filter((e) => e.seriesId !== id); },
      files: async (id) => withFile().filter((e) => e.seriesId === id).map((e) => ({ path: e.path, size: 30e6, codec: e.codec === 'h264' ? 'x264' : e.codec })),
      episodes: async (id) => db.eps.filter((e) => e.seriesId === id).map((e) => ({
        id: e.id, seasonNumber: e.season, episodeNumber: e.episode, title: e.title, monitored: e.monitored,
        hasFile: e.hasFile, episodeFileId: e.hasFile ? e.fileId : 0, airDateUtc: null,
      })),
      episodeFiles: async (id) => withFile().filter((e) => e.seriesId === id).map((e) => ({
        id: e.fileId, path: e.path, size: e.size, originalFilePath: e.original,
        mediaInfo: { videoCodec: e.codec === 'h264' ? 'x264' : e.codec }, quality: { quality: { name: 'WEBDL-1080p' } },
      })),
      seriesHistory: async (id) => db.history.filter((h) => h.seriesId === id),
      deleteEpisodeFile: async (fid) => { const e = db.eps.find((x) => x.fileId === fid); if (e) e.hasFile = false; },
      unmonitorEpisodes: async (ids) => { db.eps.forEach((e) => { if (ids.includes(e.id)) e.monitored = false; }); },
      usesHardlinks: async () => true,
      setMonitored: async (ids, monitored) => { db.series.forEach((x) => { if (ids.includes(x.id)) x.monitored = monitored; }); },
      rescan: async () => {},
      rootFolders: async () => ['/media/tv'],
    },
    radarr: {
      items: () => delay(db.movies),
      downloadMap: () => delay(db.radarrHist),
      remove: async (id) => { db.movies = db.movies.filter((m) => m.id !== id); },
      setMonitored: async (ids, monitored) => { db.movies.forEach((x) => { if (ids.includes(x.id)) x.monitored = monitored; }); },
      files: async (id) => {
        const m = db.movies.find((x) => x.id === id);
        const codec = MOVIES[id - 1][2] === 'h264' ? 'x264' : MOVIES[id - 1][2];
        return [{ path: `${m.path}/${m.title} (${m.year}).mkv`, size: 30e6, codec }];
      },
      rescan: async () => {},
      rootFolders: async () => ['/media/movies'],
    },
    jellyfin: {
      series: () => delay(db.jfSeries),
      movies: () => delay(db.jfMovies),
      episodes: () => delay(withFile().map(jfEpisode)),
      episodesOfSeries: async (jid) => withFile().filter((e) => `jf-s-${e.seriesId}` === jid).map(jfEpisode),
      refreshLibrary: async () => {},
    },
  };
}
