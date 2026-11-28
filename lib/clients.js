// Clients HTTP minimalistes pour Transmission, Sonarr/Radarr et Jellyfin.
// Aucune dépendance : on utilise le fetch natif de Node.

const trimUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

async function readJson(res, label) {
  const text = await res.text();
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403 ? ' (identifiants / clé API refusés)' : '';
    throw new Error(`${label} : HTTP ${res.status}${hint}`);
  }
  return text ? JSON.parse(text) : null;
}

// ---------------------------------------------------------------- Transmission

export class Transmission {
  constructor({ url, username, password }) {
    // Accepte ".../transmission/web/", ".../transmission/" ou ".../transmission/rpc"
    let u = trimUrl(url).replace(/\/web$/, '');
    if (!u.endsWith('/rpc')) u += '/rpc';
    this.url = u;
    this.auth = username
      ? 'Basic ' + Buffer.from(`${username}:${password || ''}`).toString('base64')
      : null;
    this.sessionId = null;
  }

  async call(method, args = {}) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const headers = { 'Content-Type': 'application/json' };
      if (this.auth) headers.Authorization = this.auth;
      if (this.sessionId) headers['X-Transmission-Session-Id'] = this.sessionId;
      const res = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ method, arguments: args }),
      });
      // Transmission répond 409 avec un jeton de session à renvoyer (protection CSRF)
      if (res.status === 409) {
        this.sessionId = res.headers.get('X-Transmission-Session-Id');
        continue;
      }
      const data = await readJson(res, 'Transmission');
      if (data.result !== 'success') throw new Error(`Transmission : ${data.result}`);
      return data.arguments;
    }
    throw new Error('Transmission : impossible d\'obtenir un jeton de session');
  }

  async torrents() {
    const { torrents } = await this.call('torrent-get', {
      fields: [
        'id', 'hashString', 'name', 'totalSize', 'sizeWhenDone', 'percentDone',
        'uploadRatio', 'uploadedEver', 'addedDate', 'doneDate', 'activityDate',
        'secondsSeeding', 'downloadDir', 'status', 'labels', 'error', 'errorString', 'trackers',
      ],
    });
    return torrents;
  }

  async remove(hashes, deleteData) {
    if (!hashes.length) return;
    await this.call('torrent-remove', { ids: hashes, 'delete-local-data': !!deleteData });
  }

  async torrentFiles(hashes) {
    const { torrents } = await this.call('torrent-get', { ids: hashes, fields: ['hashString', 'downloadDir', 'files'] });
    return torrents.map((t) => ({
      hash: t.hashString.toLowerCase(),
      files: t.files.map((f) => ({ path: `${t.downloadDir.replace(/\/+$/, '')}/${f.name}`, size: f.length })),
    }));
  }

  async freeSpace() {
    const session = await this.call('session-get', { fields: ['download-dir'] });
    const dir = session['download-dir'];
    const fs = await this.call('free-space', { path: dir });
    return { path: dir, free: fs['size-bytes'], total: fs.total_size ?? null };
  }
}

// ---------------------------------------------------------------- Sonarr / Radarr

export class Arr {
  constructor(kind, { url, apiKey }) {
    this.kind = kind; // 'sonarr' | 'radarr'
    this.url = trimUrl(url);
    this.apiKey = apiKey;
    this.resource = kind === 'sonarr' ? 'series' : 'movie';
  }

  async req(path, opts = {}) {
    const res = await fetch(`${this.url}/api/v3${path}`, {
      ...opts,
      headers: { 'X-Api-Key': this.apiKey, 'Content-Type': 'application/json' },
    });
    return readJson(res, this.kind === 'sonarr' ? 'Sonarr' : 'Radarr');
  }

  items() {
    return this.req(`/${this.resource}`);
  }

  // hash du torrent (minuscule) -> id de la série / du film
  async downloadMap() {
    const history = await this.req('/history/since?date=2000-01-01T00:00:00Z');
    const map = {};
    for (const h of history || []) {
      const id = this.kind === 'sonarr' ? h.seriesId : h.movieId;
      if (h.downloadId && id) map[h.downloadId.toLowerCase()] = id;
    }
    return map;
  }

  // Arrêter / reprendre le suivi (Sonarr : nouveaux épisodes, Radarr : recherche du film)
  setMonitored(ids, monitored) {
    const body = this.kind === 'sonarr' ? { seriesIds: ids, monitored } : { movieIds: ids, monitored };
    return this.req(`/${this.resource}/editor`, { method: 'PUT', body: JSON.stringify(body) });
  }

  // --- Niveau épisode (Sonarr uniquement)
  episodes(seriesId) {
    return this.req(`/episode?seriesId=${seriesId}`);
  }

  episodeFiles(seriesId) {
    return this.req(`/episodefile?seriesId=${seriesId}`);
  }

  async seriesHistory(seriesId) {
    try { return (await this.req(`/history/series?seriesId=${seriesId}`)) || []; } catch { return []; }
  }

  deleteEpisodeFile(fileId) {
    return this.req(`/episodefile/${fileId}`, { method: 'DELETE' });
  }

  // Ne plus surveiller ces épisodes : Sonarr ne les retéléchargera pas
  unmonitorEpisodes(episodeIds) {
    return this.req('/episode/monitor', { method: 'PUT', body: JSON.stringify({ episodeIds, monitored: false }) });
  }

  async usesHardlinks() {
    if (this._hardlinks === undefined) {
      try { this._hardlinks = !!(await this.req('/config/mediamanagement')).copyUsingHardlinks; } catch { this._hardlinks = true; }
    }
    return this._hardlinks;
  }

  async rootFolders() {
    return ((await this.req('/rootfolder')) || []).map((r) => r.path);
  }

  // Fichiers de la bibliothèque : [{ path, size, codec }]
  async files(id) {
    const list = this.kind === 'sonarr'
      ? await this.req(`/episodefile?seriesId=${id}`)
      : await this.req(`/moviefile?movieId=${id}`);
    return (list || []).map((f) => ({
      path: f.path, size: f.size, codec: f.mediaInfo?.videoCodec || null,
      height: Number(String(f.mediaInfo?.resolution || '').split('x')[1]) || 0,
      hdr: !!f.mediaInfo?.videoDynamicRangeType,
      dv: /dv|dolby/i.test(f.mediaInfo?.videoDynamicRangeType || ''),
    }));
  }

  rescan(id) {
    const body = this.kind === 'sonarr' ? { name: 'RescanSeries', seriesId: id } : { name: 'RescanMovie', movieId: id };
    return this.req('/command', { method: 'POST', body: JSON.stringify(body) });
  }

  // Supprime la série/le film, ses fichiers, et l'exclut des listes d'import
  // pour qu'il ne soit pas retéléchargé automatiquement.
  remove(id) {
    const q = this.kind === 'sonarr'
      ? 'deleteFiles=true&addImportListExclusion=true'
      : 'deleteFiles=true&addImportExclusion=true';
    return this.req(`/${this.resource}/${id}?${q}`, { method: 'DELETE' });
  }
}

// ---------------------------------------------------------------- Jellyfin

export class Jellyfin {
  constructor({ url, apiKey, user }) {
    this.url = trimUrl(url);
    this.apiKey = apiKey;
    this.userName = user;
    this._uid = null;
  }

  async req(path, opts = {}) {
    const res = await fetch(this.url + path, {
      ...opts,
      headers: {
        'X-Emby-Token': this.apiKey,
        Authorization: `MediaBrowser Client="SeedboxManager", Device="PC", DeviceId="seedbox-manager", Version="0.1", Token="${this.apiKey}"`,
      },
    });
    return readJson(res, 'Jellyfin');
  }

  userId() {
    if (!this._uid) {
      this._uid = this.req('/Users').then((users) => {
        const u = this.userName
          ? users.find((x) => x.Name.toLowerCase() === this.userName.toLowerCase())
          : users.find((x) => x.Policy?.IsAdministrator) || users[0];
        if (!u) throw new Error(`Jellyfin : utilisateur "${this.userName}" introuvable`);
        return u.Id;
      });
      this._uid.catch(() => { this._uid = null; });
    }
    return this._uid;
  }

  async items(types, fields) {
    const uid = await this.userId();
    const q = new URLSearchParams({
      Recursive: 'true',
      IncludeItemTypes: types,
      Fields: fields,
      EnableImages: 'false',
      EnableUserData: 'true',
    });
    const data = await this.req(`/Users/${uid}/Items?${q}`);
    return data.Items || [];
  }

  async episodesOfSeries(seriesJfId) {
    const uid = await this.userId();
    const q = new URLSearchParams({
      ParentId: seriesJfId, Recursive: 'true', IncludeItemTypes: 'Episode',
      Fields: 'Path,MediaSources', EnableImages: 'false', EnableUserData: 'true',
    });
    return (await this.req(`/Users/${uid}/Items?${q}`)).Items || [];
  }

  series() { return this.items('Series', 'Path,RecursiveItemCount,ProviderIds'); }
  movies() { return this.items('Movie', 'Path,MediaSources,ProviderIds'); }
  episodes() { return this.items('Episode', 'Path,MediaSources'); }

  refreshLibrary() { return this.req('/Library/Refresh', { method: 'POST' }); }
}
