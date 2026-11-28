// Affiches des séries / films. Le navigateur ne parle qu'à l'app : c'est elle qui va
// chercher l'image (Jellyfin, sinon TMDB, sinon Sonarr/Radarr) et la garde en cache
// sur le disque. Les clés API ne quittent donc jamais le serveur local.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const MAX_BYTES = 3 * 1024 * 1024;

export class PosterService {
  constructor({ dir }) {
    this.dir = dir;
    this.jellyfin = null; // client Jellyfin (images redimensionnées)
    this.streaming = null; // StreamingService (TMDB)
    this.pending = new Map();
  }

  file(id) {
    return join(this.dir, createHash('sha1').update(id).digest('hex') + '.img');
  }

  // sources : liste ordonnée de { jf } | { tmdb: 'movie:123' } | { ref } | { url }
  async get(sources) {
    for (const src of sources.filter(Boolean)) {
      const id = JSON.stringify(src);
      const f = this.file(id);
      if (existsSync(f)) {
        const buf = await readFile(f);
        if (buf.length) return { buf, type: sniff(buf) };
        continue; // déjà essayé sans succès
      }
      if (!this.pending.has(id)) {
        this.pending.set(id, this.fetchSource(src)
          .then(async (buf) => {
            await mkdir(this.dir, { recursive: true });
            await writeFile(f, buf || Buffer.alloc(0));
            return buf;
          })
          .catch(() => null)
          .finally(() => this.pending.delete(id)));
      }
      const buf = await this.pending.get(id);
      if (buf?.length) return { buf, type: sniff(buf) };
    }
    return null;
  }

  async fetchSource(src) {
    if (src.jf && this.jellyfin) {
      return this.download(`${this.jellyfin.url}/Items/${encodeURIComponent(src.jf)}/Images/Primary?fillHeight=330&quality=85`,
        { 'X-Emby-Token': this.jellyfin.apiKey });
    }
    if ((src.tmdb || src.ref) && this.streaming?.enabled) {
      const path = await this.streaming.posterPath(src.tmdb || src.ref);
      return path ? this.download(`https://image.tmdb.org/t/p/w185${path}`) : null;
    }
    if (src.url && /^https:\/\//.test(src.url)) return this.download(src.url);
    return null;
  }

  async download(url, headers = {}) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length && buf.length < MAX_BYTES ? buf : null;
  }
}

function sniff(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf.slice(0, 4).toString() === 'RIFF') return 'image/webp';
  if (buf.slice(0, 5).toString().startsWith('<svg') || buf.slice(0, 5).toString().startsWith('<?xml')) return 'image/svg+xml';
  return 'image/jpeg';
}

// Affiche de démonstration (aucun appel extérieur en mode démo)
export function demoPoster(title) {
  const h = [...String(title)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
  const words = String(title).split(/\s+/).slice(0, 4);
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const lines = words.map((w, i) => `<text x="100" y="${170 + i * 26 - words.length * 13}" font-size="22" text-anchor="middle" fill="#fff" font-family="Segoe UI, sans-serif" font-weight="600">${esc(w)}</text>`).join('');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${h},55%,38%)"/><stop offset="1" stop-color="hsl(${(h + 60) % 360},55%,18%)"/></linearGradient></defs><rect width="200" height="300" fill="url(#g)"/>${lines}</svg>`);
}
