// Disponibilité en streaming (Netflix, Disney+, Prime Video…) via l'API TMDB,
// dont les données de diffusion proviennent de JustWatch.
// Les résultats sont mis en cache sur le disque (7 jours) pour limiter les appels.

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const TTL = 7 * 86400000;
const TTL_NOT_FOUND = 2 * 86400000;

export class Tmdb {
  constructor({ tmdbKey, country = 'FR' }) {
    this.key = String(tmdbKey || '').trim();
    this.country = (country || 'FR').toUpperCase();
  }

  async req(path, params = {}) {
    const url = new URL(`https://api.themoviedb.org/3${path}`);
    for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, v);
    const headers = { Accept: 'application/json' };
    // Jeton de lecture (long, commence par "eyJ") ou clé API v3 (32 caractères)
    if (this.key.startsWith('eyJ')) headers.Authorization = `Bearer ${this.key}`;
    else url.searchParams.set('api_key', this.key);
    const res = await fetch(url, { headers });
    if (res.status === 401) throw new Error('TMDB : clé API refusée');
    if (res.status === 404) return null;
    if (res.status === 429) throw new Error('TMDB : trop de requêtes, réessaie plus tard');
    if (!res.ok) throw new Error(`TMDB : HTTP ${res.status}`);
    return res.json();
  }

  // type : 'movie' | 'tv'
  async providers(type, id) {
    const d = await this.req(`/${type}/${id}/watch/providers`);
    const r = d?.results?.[this.country];
    const names = (list) => (list || []).sort((a, b) => a.display_priority - b.display_priority).map((p) => p.provider_name);
    return {
      flatrate: names(r?.flatrate), // inclus dans un abonnement
      free: [...names(r?.free), ...names(r?.ads)], // gratuit / avec pub
      rent: names(r?.rent),
      buy: names(r?.buy),
      link: r?.link || null,
    };
  }

  async posterPath(type, id) {
    const d = await this.req(`/${type}/${id}`, { language: 'fr-FR' });
    if (d?.poster_path) return d.poster_path;
    const en = await this.req(`/${type}/${id}`);
    return en?.poster_path || null;
  }

  async findByTvdb(tvdbId) {
    const d = await this.req(`/find/${tvdbId}`, { external_source: 'tvdb_id' });
    return d?.tv_results?.[0]?.id || null;
  }

  async findByImdb(imdbId, type) {
    const d = await this.req(`/find/${imdbId}`, { external_source: 'imdb_id' });
    return (type === 'tv' ? d?.tv_results : d?.movie_results)?.[0]?.id || null;
  }

  async search(type, title, year) {
    const d = await this.req(`/search/${type}`, {
      query: title, language: 'fr-FR',
      ...(year ? (type === 'tv' ? { first_air_date_year: year } : { year }) : {}),
    });
    return d?.results?.[0]?.id || null;
  }

  // Liste des plateformes du pays (pour proposer « mes abonnements »)
  async regionProviders() {
    const [m, t] = await Promise.all([
      this.req('/watch/providers/movie', { watch_region: this.country }),
      this.req('/watch/providers/tv', { watch_region: this.country }),
    ]);
    const all = new Map();
    for (const p of [...(m?.results || []), ...(t?.results || [])]) {
      const prio = p.display_priorities?.[this.country] ?? p.display_priority ?? 999;
      if (!all.has(p.provider_name) || all.get(p.provider_name) > prio) all.set(p.provider_name, prio);
    }
    return [...all.entries()].sort((a, b) => a[1] - b[1]).map(([name]) => name);
  }
}

// "The.Office.US.S03E05.1080p" -> { type: 'tv', title: 'The Office US' }
// "Le.Grand.Film.2019.MULTi.1080p" -> { type: 'movie', title: 'Le Grand Film', year: 2019 }
export function parseName(name) {
  let s = String(name || '').replace(/\.(mkv|mp4|avi|m4v|ts|iso|wmv)$/i, '');
  s = s.replace(/\[[^\]]*\]/g, ' ').replace(/[._]+/g, ' ');
  const ep = /^(.*?)\s+(?:S\d{1,2}(?:E\d{1,3})?|Saison\s*\d+|Season\s*\d+|INTEGRALE|COMPLETE)\b/i.exec(s);
  if (ep && ep[1].trim().length >= 2) {
    const m = /^(.*?)\s*\(?((?:19|20)\d{2})\)?\s*$/.exec(ep[1].trim());
    return { type: 'tv', title: (m ? m[1] : ep[1]).trim(), year: m ? Number(m[2]) : null };
  }
  const mv = /^(.*?)\s*\(?((?:19|20)\d{2})\)?(?:\s|$)/.exec(s);
  if (mv && mv[1].trim().length >= 2) return { type: 'movie', title: mv[1].trim(), year: Number(mv[2]) };
  const clean = s.replace(/\b(MULTi|VFF|VFI|VF2|VOSTFR|TRUEFRENCH|FRENCH|1080p|2160p|720p|UHD|BluRay|WEB(-DL)?|REMUX|HDR|DV|x26[45]|H ?26[45]|HEVC)\b.*$/i, '').trim();
  return clean.length >= 2 ? { type: null, title: clean, year: null } : null;
}

export class StreamingService {
  constructor({ tmdb, cachePath }) {
    this.tmdb = tmdb;
    this.cachePath = cachePath;
    this.cache = { providers: {}, ids: {} }; // providers['movie:123'] ; ids['search:movie:titre|2019']
    this.loaded = false;
    this.running = null;
  }

  get enabled() { return !!this.tmdb; }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    if (this.cachePath && existsSync(this.cachePath)) {
      try { this.cache = { providers: {}, ids: {}, ...JSON.parse(await readFile(this.cachePath, 'utf8')) }; } catch { /* cache abîmé */ }
    }
  }

  save() {
    if (this.cachePath) return writeFile(this.cachePath, JSON.stringify(this.cache)).catch(() => {});
  }

  // Comment retrouver le titre côté TMDB : identifiant connu, sinon recherche par nom
  static refFor(item) {
    const type = item.kind === 'series' ? 'tv' : item.kind === 'movie' ? 'movie' : null;
    const ids = item.ids || {};
    if (type && ids.tmdb) return { type, tmdb: ids.tmdb };
    if (type === 'tv' && ids.tvdb) return { type, tvdb: ids.tvdb };
    if (type && ids.imdb) return { type, imdb: ids.imdb };
    const p = parseName(item.kind === 'torrent' ? item.title : `${item.title}${item.year ? ` ${item.year}` : ''}`);
    if (!p) return null;
    return { type: type || p.type, title: p.title, year: p.year };
  }

  keyFor(ref) {
    if (ref.tmdb) return `${ref.type}:${ref.tmdb}`;
    const id = this.cache.ids[this.idKey(ref)];
    return id && !id.none ? `${id.type}:${id.tmdb}` : null;
  }

  idKey(ref) {
    if (ref.tvdb) return `tvdb:${ref.tvdb}`;
    if (ref.imdb) return `imdb:${ref.type}:${ref.imdb}`;
    return `search:${ref.type || 'any'}:${ref.title.toLowerCase()}|${ref.year || ''}`;
  }

  // Chemin de l'affiche TMDB ("/abc.jpg") pour une clé "movie:123" ou une référence
  async posterPath(refOrKey) {
    if (!this.enabled) return null;
    await this.load();
    let key = typeof refOrKey === 'string' ? refOrKey : this.keyFor(refOrKey);
    if (!key && typeof refOrKey === 'object') {
      await this.refresh([refOrKey], { max: 1 });
      key = this.keyFor(refOrKey);
    }
    if (!key || !/^(movie|tv):\d+$/.test(key)) return null;
    this.cache.posters ||= {};
    if (key in this.cache.posters) return this.cache.posters[key];
    const [type, id] = key.split(':');
    const path = await this.tmdb.posterPath(type, id).catch(() => undefined);
    if (path === undefined) return null;
    this.cache.posters[key] = path;
    this.save();
    return path;
  }

  // Lecture immédiate depuis le cache (null = pas encore connu)
  lookup(ref) {
    if (!ref) return null;
    const k = this.keyFor(ref);
    if (k === null) {
      const id = this.cache.ids[this.idKey(ref)];
      return id === null || id?.none ? { flatrate: [], free: [], rent: [], buy: [], link: null, notFound: true } : null;
    }
    const p = this.cache.providers[k];
    return p ? { ...p.data, tmdb: k } : null;
  }

  // Interroge TMDB pour toutes les références absentes ou périmées du cache
  async refresh(refs, { max = 400, concurrency = 6 } = {}) {
    if (!this.enabled) return { updated: 0, missing: 0, errors: [] };
    if (this.running) return this.running;
    this.running = (async () => {
      await this.load();
      const now = Date.now();
      const todo = [];
      const seen = new Set();
      for (const ref of refs) {
        if (!ref) continue;
        const idk = ref.tmdb ? null : this.idKey(ref);
        const cachedId = idk ? this.cache.ids[idk] : null;
        if (idk && cachedId && cachedId.none && now - cachedId.at < TTL_NOT_FOUND) continue;
        const k = this.keyFor(ref);
        const p = k && this.cache.providers[k];
        if (p && now - p.at < TTL) continue;
        const dedupe = k || idk;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        todo.push(ref);
      }
      const batch = todo.slice(0, max);
      const errors = [];
      let updated = 0;
      for (let i = 0; i < batch.length; i += concurrency) {
        await Promise.all(batch.slice(i, i + concurrency).map(async (ref) => {
          try {
            let { type } = ref;
            let id = ref.tmdb;
            if (!id) {
              const idk = this.idKey(ref);
              if (ref.tvdb) id = await this.tmdb.findByTvdb(ref.tvdb);
              else if (ref.imdb) id = await this.tmdb.findByImdb(ref.imdb, type);
              else {
                // Type inconnu (torrent isolé sans SxxEyy) : on essaie film puis série
                for (const t of type ? [type] : ['movie', 'tv']) {
                  id = await this.tmdb.search(t, ref.title, ref.year);
                  if (id) { type = t; break; }
                }
              }
              this.cache.ids[idk] = id ? { type, tmdb: id, at: Date.now() } : { none: true, at: Date.now() };
              if (!id) { updated++; return; }
            }
            this.cache.providers[`${type}:${id}`] = { at: Date.now(), data: await this.tmdb.providers(type, id) };
            updated++;
          } catch (e) {
            errors.push(e.message);
          }
        }));
        if (errors.some((m) => /clé API refusée|trop de requêtes/.test(m))) break;
      }
      if (updated) await this.save();
      return { updated, missing: Math.max(0, todo.length - batch.length), errors: [...new Set(errors)].slice(0, 3) };
    })();
    try { return await this.running; } finally { this.running = null; }
  }
}

// Plateformes où le contenu est inclus dans un abonnement, en signalant les tiens
export function streamingSummary(p, mine = []) {
  if (!p) return null;
  const my = new Set(mine.map((m) => m.toLowerCase()));
  const isMine = (n) => my.has(n.toLowerCase()) || [...my].some((m) => m.length >= 4 && n.toLowerCase().startsWith(m));
  return {
    flatrate: p.flatrate,
    free: p.free,
    mine: p.flatrate.filter(isMine),
    link: p.link,
    notFound: !!p.notFound,
    tmdb: p.tmdb || null,
  };
}
