// Client WebDAV minimal (téléchargement / envoi en streaming avec progression).
// On passe par node:http(s) plutôt que fetch pour maîtriser Content-Length et la progression.

import http from 'node:http';
import https from 'node:https';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const encodePath = (p) => p.split('/').map((s) => encodeURIComponent(s)).join('/');

export class WebDav {
  constructor({ url, username, password, pathMap = [] }) {
    this.base = new URL(String(url).replace(/\/+$/, '') + '/');
    this.auth = username ? 'Basic ' + Buffer.from(`${username}:${password || ''}`).toString('base64') : null;
    // Correspondance chemins "vus par Sonarr/Transmission" -> chemins WebDAV
    this.pathMap = [...pathMap].sort((a, b) => b.from.length - a.from.length);
  }

  // Traduit un chemin distant (ex. /media/tv/Serie/S01E01.mkv) en chemin WebDAV
  toDav(path) {
    const p = String(path).replace(/\\/g, '/');
    for (const { from, to } of this.pathMap) {
      const f = from.replace(/\/+$/, '');
      if (p === f || p.startsWith(f + '/')) return (to.replace(/\/+$/, '') + p.slice(f.length)) || '/';
    }
    return p;
  }

  urlFor(davPath) {
    const rel = encodePath(davPath.replace(/^\/+/, ''));
    return new URL(rel, this.base);
  }

  request(method, davPath, { headers = {}, body, onResponse, signal } = {}) {
    const url = this.urlFor(davPath);
    const lib = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = lib.request(url, {
        method,
        headers: { ...(this.auth ? { Authorization: this.auth } : {}), ...headers },
        signal,
      }, (res) => {
        if (onResponse && res.statusCode < 300) return onResponse(res).then(() => resolve(res.statusCode), reject);
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (text.length < 1e6) text += c; });
        res.on('end', () => {
          if (res.statusCode >= 300) {
            const hint = res.statusCode === 401 ? ' (identifiants refusés)' : res.statusCode === 404 ? ' (introuvable : vérifie pathMap)' : '';
            reject(new Error(`WebDAV ${method} ${davPath} : HTTP ${res.statusCode}${hint}`));
          } else resolve(text);
        });
      });
      req.on('error', reject);
      if (body?.pipe) body.pipe(req); else req.end(body);
    });
  }

  async download(davPath, dest, onProgress, signal) {
    await this.request('GET', davPath, {
      signal,
      onResponse: async (res) => {
        const total = Number(res.headers['content-length']) || 0;
        let done = 0;
        res.on('data', (c) => { done += c.length; onProgress?.(done, total); });
        await pipeline(res, createWriteStream(dest));
      },
    });
  }

  async upload(src, davPath, onProgress, signal) {
    const { size } = await stat(src);
    const body = createReadStream(src, { highWaterMark: 1 << 20 });
    let done = 0;
    body.on('data', (c) => { done += c.length; onProgress?.(done, size); });
    await this.request('PUT', davPath, {
      signal,
      body,
      headers: { 'Content-Length': size, 'Content-Type': 'application/octet-stream' },
    });
  }

  async size(davPath) {
    const xml = await this.request('PROPFIND', davPath, {
      headers: { Depth: '0', 'Content-Type': 'application/xml' },
    });
    const m = /<(?:\w+:)?getcontentlength[^>]*>(\d+)</i.exec(xml);
    return m ? Number(m[1]) : null;
  }

  async exists(davPath) {
    try { await this.size(davPath); return true; } catch (e) { if (/HTTP 404/.test(e.message)) return false; throw e; }
  }

  async list(davPath) {
    const xml = await this.request('PROPFIND', davPath, {
      headers: { Depth: '1', 'Content-Type': 'application/xml' },
    });
    return [...xml.matchAll(/<(?:\w+:)?href>([^<]+)</gi)].map((m) => decodeURIComponent(m[1]));
  }

  // Contenu d'un dossier avec tailles. Nextcloud/ownCloud donnent aussi la taille des
  // dossiers (oc:size) ; sur un autre serveur WebDAV elle vaut null.
  async listDetailed(davPath) {
    const body = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">'
      + '<d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><oc:size/></d:prop></d:propfind>';
    const xml = await this.request('PROPFIND', davPath, {
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body,
    });
    const basePath = decodeURIComponent(this.base.pathname);
    const self = '/' + davPath.replace(/^\/+|\/+$/g, '');
    const out = [];
    for (const block of xml.split(/<(?:\w+:)?response[\s>]/i).slice(1)) {
      const href = /<(?:\w+:)?href>([^<]+)</i.exec(block)?.[1];
      if (!href) continue;
      let p = decodeURIComponent(href.replace(/^https?:\/\/[^/]+/i, ''));
      if (p.startsWith(basePath)) p = p.slice(basePath.length);
      p = '/' + p.replace(/^\/+|\/+$/g, '');
      if (p === self) continue;
      const dir = /<(?:\w+:)?collection\s*\/?>/i.test(block);
      const len = /<(?:\w+:)?getcontentlength[^>]*>(\d+)</i.exec(block)?.[1];
      const ocSize = /<(?:\w+:)?size[^>]*>(\d+)</i.exec(block)?.[1];
      const mod = /<(?:\w+:)?getlastmodified[^>]*>([^<]+)</i.exec(block)?.[1];
      out.push({
        path: p,
        name: p.split('/').pop(),
        dir,
        size: dir ? (ocSize != null ? Number(ocSize) : null) : Number(len ?? ocSize ?? 0),
        modified: mod ? new Date(mod).toISOString() : null,
      });
    }
    return out;
  }

  // Sous-dossiers directs, en chemins WebDAV relatifs ("/Seedbox/SERIES")
  async listDirs(davPath) {
    const xml = await this.request('PROPFIND', davPath, {
      headers: { Depth: '1', 'Content-Type': 'application/xml' },
    });
    const basePath = decodeURIComponent(this.base.pathname);
    const self = '/' + davPath.replace(/^\/+|\/+$/g, '');
    const out = [];
    for (const block of xml.split(/<(?:\w+:)?response[\s>]/i).slice(1)) {
      const href = /<(?:\w+:)?href>([^<]+)</i.exec(block)?.[1];
      if (!href || !/<(?:\w+:)?collection\s*\/?>/i.test(block)) continue;
      let p = decodeURIComponent(href.replace(/^https?:\/\/[^/]+/i, ''));
      if (p.startsWith(basePath)) p = p.slice(basePath.length);
      p = '/' + p.replace(/^\/+|\/+$/g, '');
      if (p !== self && p !== '/') out.push(p);
    }
    return out;
  }

  delete(davPath) {
    return this.request('DELETE', davPath);
  }

  move(fromPath, toPath) {
    return this.request('MOVE', fromPath, {
      headers: { Destination: this.urlFor(toPath).href, Overwrite: 'T' },
    });
  }
}
